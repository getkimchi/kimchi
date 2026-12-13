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
import { type ChatListing, listChats, listRunning } from "./sessions/catalog.js"
import { type KeeperKind, TmuxKeeper } from "./sessions/keeper.js"
import { createRemoteSsh, type RemoteSsh } from "./sessions/remote-ssh.js"
import { cleanRemoteText } from "./sessions/remote-text.js"
import { chatRefOf, type RunningSession } from "./sessions/tmux.js"

export interface WorkspaceTarget {
	id: string
	name: string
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
}

export interface RemoteWorkspaceService {
	/** verifyApiKey once per command; caches { orgId, userId }. */
	identity(): Promise<{ orgId: string; userId: string | undefined }>
	/** listWorkspaces + buildTree. Never PUTs, never resumes. */
	listWorkspaceTree(signal?: AbortSignal): Promise<RemoteWorkspaceNode[]>
	/** The chats of one running workspace. Never wakes it. */
	listChats(node: RemoteWorkspaceNode, signal?: AbortSignal): Promise<WorkspaceChats>
	quota(signal?: AbortSignal): Promise<QuotaUsage | undefined>
	renameWorkspace(id: string, name: string): Promise<void>
	deleteWorkspace(id: string): Promise<void>
	/** Ends the tmux session; the chat stays in the workspace's session store. */
	stopSession(target: WorkspaceTarget, sessionName: string, signal?: AbortSignal): Promise<void>
}

export interface RemoteWorkspaceServiceDeps {
	/** Called before every backend call, so a token the main session refreshed is picked up. */
	credentials: () => BearerCredentials
	endpoint: string | undefined
	/** Runs with the raw list after each successful listing (the ssh_config sync). */
	onListed?: (workspaces: Workspace[]) => Promise<void>
	/** Defaults to the system ssh through kimchi's proxy. */
	ssh?: RemoteSsh
}

export function createRemoteWorkspaceService(deps: RemoteWorkspaceServiceDeps): RemoteWorkspaceService {
	const { endpoint } = deps
	const ssh = deps.ssh ?? createRemoteSsh()
	let identity: Promise<{ orgId: string; userId: string | undefined }> | undefined

	const getIdentity = (): Promise<{ orgId: string; userId: string | undefined }> => {
		if (!identity) {
			identity = verifyApiKey(deps.credentials(), { endpoint }).then(
				(verified) => ({ orgId: verified.organizationId, userId: verified.userId }),
				(err) => {
					// A failed verify must not stick: the next command call retries.
					identity = undefined
					throw err
				},
			)
		}
		return identity
	}

	return {
		identity: getIdentity,
		async listWorkspaceTree(signal) {
			const { orgId, userId } = await getIdentity()
			// Deleted workspaces are left out, the same as the console's main list.
			const workspaces = await listWorkspaces(deps.credentials(), {
				endpoint,
				signal,
				orgId,
				userId,
				statuses: LIVE_WORKSPACE_STATUSES,
			})
			await deps.onListed?.(workspaces)
			return buildTree(workspaces, { credentials: deps.credentials(), endpoint, signal, ssh })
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
			const creds = await authenticateWorkspace(target.id, credentials, target.name, { endpoint })
			await new TmuxKeeper(ssh).stop(
				{ workspaceId: target.id, workspaceName: target.name, host: creds.host, credentials },
				sessionName,
				signal,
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

interface Listed {
	keeper: KeeperKind
	sessions: SessionRow[]
}

/**
 * List every running workspace's tmux sessions in one pass and assemble the tree.
 * Listing must never resume a workspace: workspaces that are not running are
 * skipped, and the others use read-only authentication without an upsert or
 * resume.
 */
export async function buildTree(workspaces: Workspace[], ctx: ProbeContext): Promise<RemoteWorkspaceNode[]> {
	const results = await Promise.allSettled(
		workspaces.map(async (ws): Promise<Listed | undefined> => {
			// These workers are not routable; probing them would only report a false "unreachable".
			if (NOT_PROBED.has(ws.status)) return undefined
			const listed = await listRunning({
				workspace: ws,
				credentials: ctx.credentials,
				endpoint: ctx.endpoint,
				ssh: ctx.ssh,
				signal: ctx.signal,
			})
			return { keeper: listed.keeper, sessions: listed.sessions.map((s) => toRow(ws, s)) }
		}),
	)

	const slugMap = assignWorkspaceSlugs(workspaces)
	// The same list goes to the ssh_config sync, so these match the written Host lines.
	const aliases = sshHostAliases(workspaces)

	const nodes = workspaces.map((ws, idx): RemoteWorkspaceNode => {
		const res = results[idx]
		const listed = res?.status === "fulfilled" ? res.value : undefined
		const sessions = listed?.sessions ?? []
		sessions.sort(newestFirst)
		return {
			row: {
				id: ws.id,
				name: ws.name,
				displayName: slugMap.get(ws.id) ?? ws.name,
				sshAlias: aliases.get(ws.id),
				status: ws.status,
				createdAt: ws.createdAt,
				lastActivityAt: ws.lastActivityAt,
				host: ws.host,
				sessionCount: sessionCount(listed),
				cpuMillicores: ws.cpuMillicores,
				ramBytes: ws.ramBytes,
				pvcSizeBytes: ws.pvcSizeBytes,
			},
			sessions,
			unreachable: res?.status === "rejected",
			keeper: listed?.keeper,
		}
	})

	nodes.sort((a, b) => {
		const at = a.row.lastActivityAt?.getTime() ?? Number.NEGATIVE_INFINITY
		const bt = b.row.lastActivityAt?.getTime() ?? Number.NEGATIVE_INFINITY
		return bt - at
	})
	return nodes
}

function sessionCount(listed: Listed | undefined): WorkspaceRow["sessionCount"] {
	if (!listed) return "?"
	// Without tmux nothing keeps running, so a count would mislead.
	return listed.keeper === "tmux" ? listed.sessions.length : "-"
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
	const attached = s.attachedClients > 0
	return {
		workspaceId: ws.id,
		workspaceName: ws.name,
		sessionName: s.name,
		cwd: cleanRemoteText(s.cwd) || undefined,
		status: attached ? "active" : "disconnected",
		clientConnected: attached,
		lastActivityAt: s.lastActivityAt,
	}
}
