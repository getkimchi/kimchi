import type { BearerCredentials } from "../../auth/gateway-credentials.js"
import { authenticateWorkspace, createOrUpdateWorkspace } from "../../sandbox/cloud/auth.js"
import { verifyApiKey } from "../../sandbox/cloud/keys.js"
import { getQuotaUsage } from "../../sandbox/cloud/quota.js"
import type { QuotaUsage, Workspace, WorkspaceStatus } from "../../sandbox/cloud/types.js"
import { deleteWorkspace, LIVE_WORKSPACE_STATUSES, listWorkspaces } from "../../sandbox/cloud/workspaces.js"
import { sshHostAliases } from "../teleport/ssh-config/render.js"
import type { SessionRow } from "../teleport/ui/sessions-table.js"
import type { WorkspaceRow } from "../teleport/ui/workspaces-table.js"
import { assignWorkspaceSlugs } from "../teleport/workspace-slugs.js"
import { type Identity, keptIdentity } from "./identity.js"
import { type ChatListing, listChats, listRunning } from "./sessions/catalog.js"
import { connectWorkspace } from "./sessions/connect.js"
import { type KeeperKind, TmuxKeeper } from "./sessions/keeper.js"
import { createRemoteSsh, type RemoteSsh } from "./sessions/remote-ssh.js"
import { cleanRemoteText } from "./sessions/remote-text.js"
import { chatRefOf, type RunningSession } from "./sessions/tmux.js"

export interface WorkspaceTarget {
	id: string
	/** Safe to print. */
	name: string
	/** The server's own name. Waking sends the name back, so a cleaned one would rename the workspace. */
	rawName?: string
	status: WorkspaceStatus
}

/** A running session nested under a workspace. */
export interface RemoteSessionNode extends SessionRow {
	/** The title of its chat, when kimchi knows which chat it is. */
	title?: string
}

/** A chat that does not run in tmux. */
export interface SavedChatNode {
	workspaceId: string
	workspaceName: string
	chatId: string
	title?: string
	cwd: string
	lastActivityAt?: Date
}

export interface WorkspaceChats {
	sessions: RemoteSessionNode[]
	saved: SavedChatNode[]
}

export interface RemoteWorkspaceNode {
	row: WorkspaceRow
	/** Running tmux sessions, already sorted by lastActivityAt desc. */
	sessions: RemoteSessionNode[]
	/** True when the workspace could not be reached (auth or the ssh listing failed). */
	unreachable: boolean
	/** How sessions run there; undefined when the workspace was not listed or the listing failed. */
	keeper?: KeeperKind
	/** True while kimchi asks this running workspace for its sessions. */
	pending?: boolean
}

export interface RemoteWorkspaceService {
	/** verifyApiKey once per API key and endpoint in this process; caches { orgId, userId }. */
	identity(): Promise<Identity>
	/** One list call. Running workspaces come back with pending: true; nothing is probed. Never wakes. */
	listWorkspaces(signal?: AbortSignal): Promise<RemoteWorkspaceNode[]>
	/** Probe one running workspace's tmux sessions. Never wakes. Resolves with the settled node (pending unset). */
	probeWorkspace(node: RemoteWorkspaceNode, signal?: AbortSignal): Promise<RemoteWorkspaceNode>
	/** The chats of one running workspace. Never wakes it. */
	listChats(node: RemoteWorkspaceNode, signal?: AbortSignal): Promise<WorkspaceChats>
	quota(signal?: AbortSignal): Promise<QuotaUsage | undefined>
	renameWorkspace(id: string, name: string): Promise<void>
	deleteWorkspace(id: string): Promise<void>
	/** Ends the tmux session; the chat stays in the workspace's session store. */
	stopSession(target: WorkspaceTarget, sessionName: string, signal?: AbortSignal): Promise<void>
	/** Resume the workspace and wait until it is ready. Wakes it. Rejects with a ConnectError or an abort. */
	wakeWorkspace(target: WorkspaceTarget, signal?: AbortSignal): Promise<void>
}

export interface RemoteWorkspaceServiceDeps {
	/** Called before every backend call, so a token the main session refreshed is picked up. */
	credentials: () => BearerCredentials
	endpoint: string | undefined
	/** Runs with the raw list after each successful listing (the ssh_config sync). Not awaited. */
	onListed?: (workspaces: Workspace[]) => Promise<void>
	/** Defaults to the system ssh through kimchi's proxy. */
	ssh?: RemoteSsh
	/** Defaults to the shared wake used before a session opens. */
	connect?: typeof connectWorkspace
}

/** The name to send to the server. */
export function serverName(target: WorkspaceTarget): string {
	return target.rawName ?? target.name
}

const SILENT_STEPS = { onStep: () => {}, onStepDone: () => {}, onNotice: () => {} }

export function createRemoteWorkspaceService(deps: RemoteWorkspaceServiceDeps): RemoteWorkspaceService {
	const { endpoint } = deps
	const ssh = deps.ssh ?? createRemoteSsh()
	const connect = deps.connect ?? connectWorkspace
	let identity: Promise<Identity> | undefined

	const getIdentity = (): Promise<Identity> => {
		// The service keeps its own promise too, so one run checks once even if the token is
		// refreshed while it runs. The module cache is what later runs reuse.
		if (!identity) {
			const credentials = deps.credentials()
			identity = keptIdentity(credentials.token, endpoint, () =>
				verifyApiKey(credentials, { endpoint }).then((verified) => ({
					orgId: verified.organizationId,
					userId: verified.userId,
				})),
			).catch((err) => {
				// A failed verify must not stick: the next command call retries.
				identity = undefined
				throw err
			})
		}
		return identity
	}

	return {
		identity: getIdentity,
		async listWorkspaces(signal) {
			const { orgId, userId } = await getIdentity()
			// Deleted workspaces are left out, the same as the console's main list.
			const workspaces = await listWorkspaces(deps.credentials(), {
				endpoint,
				signal,
				orgId,
				userId,
				statuses: LIVE_WORKSPACE_STATUSES,
			})
			// The sync reports its own errors; it must never delay or fail the browser.
			void deps.onListed?.(workspaces).catch(() => undefined)
			return listedNodes(workspaces)
		},
		async probeWorkspace(node, signal) {
			return probeNode(node, { credentials: deps.credentials(), endpoint, signal, ssh })
		},
		async listChats(node, signal) {
			const listing = await listChats({
				workspace: node.row,
				credentials: deps.credentials(),
				endpoint,
				ssh,
				signal,
			})
			return mergeChats(node, listing)
		},
		async quota(signal) {
			const { orgId } = await getIdentity()
			return getQuotaUsage(deps.credentials(), { endpoint, signal, orgId })
		},
		async renameWorkspace(id, name) {
			const { orgId } = await getIdentity()
			await createOrUpdateWorkspace(orgId, id, deps.credentials(), name, { endpoint })
		},
		async deleteWorkspace(id) {
			const { orgId } = await getIdentity()
			await deleteWorkspace(orgId, id, deps.credentials(), { endpoint })
		},
		async stopSession(target, sessionName, signal) {
			// The user picked a live session, so waking its workspace is expected here.
			const credentials = deps.credentials()
			const creds = await authenticateWorkspace(target.id, credentials, serverName(target), { endpoint })
			await new TmuxKeeper(ssh).stop({ workspaceName: target.name, host: creds.host, credentials }, sessionName, signal)
		},
		async wakeWorkspace(target, signal) {
			// The panel shows its own progress note, so the connect steps stay silent.
			await connect(
				{
					workspaceId: target.id,
					workspaceName: serverName(target),
					credentials: deps.credentials(),
					endpoint,
					signal,
				},
				SILENT_STEPS,
			)
		},
	}
}

const NOT_PROBED: ReadonlySet<WorkspaceStatus> = new Set([
	"starting",
	"hibernated",
	"archived",
	"deleting",
	"failed",
	"terminated",
])

export interface ProbeContext {
	credentials: BearerCredentials
	endpoint?: string
	signal?: AbortSignal
	ssh: RemoteSsh
}

/**
 * The nodes of one list call, without any ssh. Running workspaces are marked
 * pending: their sessions come from probeNode. The others are never probed:
 * they are not routable, so a probe would only report a false "unreachable".
 */
export function listedNodes(workspaces: Workspace[]): RemoteWorkspaceNode[] {
	const slugMap = assignWorkspaceSlugs(workspaces)
	// The same list goes to the ssh_config sync, so these match the written Host lines.
	const aliases = sshHostAliases(workspaces)

	const nodes = workspaces.map((ws): RemoteWorkspaceNode => {
		const name = cleanRemoteText(ws.name)
		const node: RemoteWorkspaceNode = {
			row: {
				id: ws.id,
				// User text from the API: it must not control the local terminal. The slug is already safe.
				name,
				rawName: name ? ws.name : undefined,
				displayName: slugMap.get(ws.id) ?? ws.name,
				sshAlias: aliases.get(ws.id),
				status: ws.status,
				createdAt: ws.createdAt,
				lastActivityAt: ws.lastActivityAt,
				host: ws.host,
				sessionCount: "?",
				cpuMillicores: ws.cpuMillicores,
				ramBytes: ws.ramBytes,
				pvcSizeBytes: ws.pvcSizeBytes,
			},
			sessions: [],
			unreachable: false,
		}
		return NOT_PROBED.has(ws.status) ? node : { ...node, pending: true }
	})

	nodes.sort((a, b) => {
		const at = a.row.lastActivityAt?.getTime() ?? Number.NEGATIVE_INFINITY
		const bt = b.row.lastActivityAt?.getTime() ?? Number.NEGATIVE_INFINITY
		return bt - at
	})
	return nodes
}

/** Only then can kimchi list sessions and chats without waking the workspace. */
export function isRunning(node: RemoteWorkspaceNode): boolean {
	return (node.row.status === "active" || node.row.status === "idle") && !node.unreachable
}

/**
 * List one running workspace's tmux sessions. It must never resume the
 * workspace, so it uses read-only authentication without an upsert or resume.
 * A failure settles as unreachable; only an abort rejects.
 */
export async function probeNode(node: RemoteWorkspaceNode, ctx: ProbeContext): Promise<RemoteWorkspaceNode> {
	const { pending: _pending, ...rest } = node
	try {
		const result = await listRunning({
			workspace: node.row,
			credentials: ctx.credentials,
			endpoint: ctx.endpoint,
			ssh: ctx.ssh,
			signal: ctx.signal,
		})
		const sessions = result.sessions.map((s) => toRow(node.row, s)).sort(newestFirst)
		return {
			...rest,
			// Without tmux nothing keeps running, so a count would mislead.
			row: { ...node.row, sessionCount: result.keeper === "tmux" ? sessions.length : "-" },
			sessions,
			unreachable: false,
			keeper: result.keeper,
		}
	} catch (err) {
		if (ctx.signal?.aborted) throw err
		return { ...rest, row: { ...node.row, sessionCount: "?" }, sessions: [], unreachable: true, keeper: undefined }
	}
}

function newestFirst(a: { lastActivityAt?: Date }, b: { lastActivityAt?: Date }): number {
	// Not `bt - at`: two missing dates would give NaN.
	const at = a.lastActivityAt?.getTime() ?? 0
	const bt = b.lastActivityAt?.getTime() ?? 0
	return bt - at
}

/** Every chat once: a chat that runs in tmux is a session, the others are saved. */
export function mergeChats(node: RemoteWorkspaceNode, listing: ChatListing): WorkspaceChats {
	const ws = { id: node.row.id, name: node.row.name }
	const running = listing.running?.sessions
	const linked = new Set<string>()
	const sessions = running
		? running.map((session): RemoteSessionNode => {
				const matches = listing.saved.filter((chat) => chatRefOf(chat.id) === session.chatRef)
				const chat = matches.length === 1 ? matches[0] : undefined
				if (!chat) return toRow(ws, session)
				linked.add(chat.id)
				return { ...toRow(ws, session), title: chat.title }
			})
		: [...node.sessions]
	const saved = listing.saved
		.filter((chat) => !linked.has(chat.id))
		.map(
			(chat): SavedChatNode => ({
				workspaceId: ws.id,
				workspaceName: ws.name,
				chatId: chat.id,
				title: chat.title,
				cwd: chat.cwd,
				lastActivityAt: chat.updatedAt,
			}),
		)
	return { sessions: sessions.sort(newestFirst), saved: saved.sort(newestFirst) }
}

export function toRow(ws: Pick<Workspace, "id" | "name">, s: RunningSession): SessionRow {
	return {
		workspaceId: ws.id,
		workspaceName: ws.name,
		sessionName: s.name,
		cwd: cleanRemoteText(s.cwd) || undefined,
		clientConnected: s.attachedClients > 0,
		lastActivityAt: s.lastActivityAt,
	}
}
