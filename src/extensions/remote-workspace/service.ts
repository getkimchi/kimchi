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
import { listRunning } from "./sessions/catalog.js"
import { type KeeperKind, TmuxKeeper } from "./sessions/keeper.js"
import { createRemoteSsh, type RemoteSsh } from "./sessions/remote-ssh.js"
import type { RunningSession } from "./sessions/tmux.js"

export interface WorkspaceTarget {
	id: string
	name: string
	status: WorkspaceStatus
}

/** A session nested under a workspace. Structurally identical to SessionRow. */
export type RemoteSessionNode = SessionRow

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
		sessions.sort((a, b) => {
			const at = a.lastActivityAt?.getTime() ?? Number.NEGATIVE_INFINITY
			const bt = b.lastActivityAt?.getTime() ?? Number.NEGATIVE_INFINITY
			return bt - at
		})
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

export function toRow(ws: Workspace, s: RunningSession): SessionRow {
	const attached = s.attachedClients > 0
	return {
		workspaceId: ws.id,
		workspaceName: ws.name,
		sessionName: s.name,
		cwd: s.cwd || undefined,
		status: attached ? "active" : "disconnected",
		clientConnected: attached,
		lastActivityAt: s.lastActivityAt,
	}
}
