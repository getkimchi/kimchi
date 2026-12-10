import type { BearerCredentials } from "../../auth/gateway-credentials.js"
import { authenticateWorkspace, authenticateWorkspaceProbe, createOrUpdateWorkspace } from "../../sandbox/cloud/auth.js"
import { verifyApiKey } from "../../sandbox/cloud/keys.js"
import { getQuotaUsage } from "../../sandbox/cloud/quota.js"
import type { QuotaUsage, Workspace, WorkspaceStatus } from "../../sandbox/cloud/types.js"
import { deleteWorkspace, LIVE_WORKSPACE_STATUSES, listWorkspaces } from "../../sandbox/cloud/workspaces.js"
import { WorkerClient } from "../../sandbox/worker/client.js"
import { deleteSession, listSessions } from "../../sandbox/worker/sessions.js"
import type { Session } from "../../sandbox/worker/types.js"
import { isVisibleSession } from "../teleport/session-filter.js"
import { sshHostAliases } from "../teleport/ssh-config/render.js"
import type { CombinedStatus, SessionRow } from "../teleport/ui/sessions-table.js"
import type { WorkspaceRow } from "../teleport/ui/workspaces-table.js"
import { assignWorkspaceSlugs } from "../teleport/workspace-slugs.js"

export interface WorkspaceTarget {
	id: string
	name: string
	status: WorkspaceStatus
}

/** A session nested under a workspace. Structurally identical to SessionRow. */
export type RemoteSessionNode = SessionRow

export interface RemoteWorkspaceNode {
	row: WorkspaceRow
	/** Visible sessions, already sorted by lastActivityAt desc. */
	sessions: RemoteSessionNode[]
	/** True when the worker could not be reached (auth/listSessions failed). */
	unreachable: boolean
}

export interface RemoteWorkspaceService {
	/** verifyApiKey once per command; caches { orgId, userId }. */
	identity(): Promise<{ orgId: string; userId: string | undefined }>
	/** listWorkspaces + buildTree. Never PUTs, never resumes. */
	listWorkspaceTree(signal?: AbortSignal): Promise<RemoteWorkspaceNode[]>
	quota(signal?: AbortSignal): Promise<QuotaUsage | undefined>
	renameWorkspace(id: string, name: string): Promise<void>
	deleteWorkspace(id: string): Promise<void>
	deleteSession(target: WorkspaceTarget, sessionName: string, signal?: AbortSignal): Promise<void>
}

export interface RemoteWorkspaceServiceDeps {
	/** Called before every backend call, so a token the main session refreshed is picked up. */
	credentials: () => BearerCredentials
	endpoint: string | undefined
	/** Runs with the raw list after each successful listing (the ssh_config sync). */
	onListed?: (workspaces: Workspace[]) => Promise<void>
}

export function createRemoteWorkspaceService(deps: RemoteWorkspaceServiceDeps): RemoteWorkspaceService {
	const { endpoint } = deps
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
			return buildTree(workspaces, { credentials: deps.credentials(), endpoint, signal })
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
		async deleteSession(target, sessionName, signal) {
			// The user picked a live session, so waking its workspace is expected here.
			const creds = await authenticateWorkspace(target.id, deps.credentials(), target.name, { endpoint })
			await deleteSession(new WorkerClient(creds), sessionName, signal)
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
}

/**
 * Fetch every running workspace's sessions in a single pass and assemble the tree.
 * Listing must never resume a workspace: workers that are not running are
 * skipped, and other workers use read-only authentication without an upsert
 * or resume.
 */
export async function buildTree(workspaces: Workspace[], ctx: ProbeContext): Promise<RemoteWorkspaceNode[]> {
	const results = await Promise.allSettled(
		workspaces.map(async (ws): Promise<SessionRow[] | undefined> => {
			// These workers are not routable; probing them would only report a false "unreachable".
			if (NOT_PROBED.has(ws.status)) return undefined

			const creds = await authenticateWorkspaceProbe(ws.id, ctx.credentials, {
				endpoint: ctx.endpoint,
			})
			const client = new WorkerClient(creds)
			const sessions = await listSessions(client, ctx.signal)
			return sessions.filter(isVisibleSession).map((s) => toRow(ws, s))
		}),
	)

	const slugMap = assignWorkspaceSlugs(workspaces)
	// The same list goes to the ssh_config sync, so these match the written Host lines.
	const aliases = sshHostAliases(workspaces)

	const nodes = workspaces.map((ws, idx): RemoteWorkspaceNode => {
		const res = results[idx]
		const sessionsListed = res?.status === "fulfilled" && res.value !== undefined
		const sessions = res?.status === "fulfilled" ? (res.value ?? []) : []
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
				sessionCount: sessionsListed ? sessions.length : "?",
				cpuMillicores: ws.cpuMillicores,
				ramBytes: ws.ramBytes,
				pvcSizeBytes: ws.pvcSizeBytes,
			},
			sessions,
			unreachable: res?.status === "rejected",
		}
	})

	nodes.sort((a, b) => {
		const at = a.row.lastActivityAt?.getTime() ?? Number.NEGATIVE_INFINITY
		const bt = b.row.lastActivityAt?.getTime() ?? Number.NEGATIVE_INFINITY
		return bt - at
	})
	return nodes
}

export function deriveStatus(s: Session): CombinedStatus {
	if (s.finishedAt) return "completed"
	if (!s.alive) return "idle"
	return s.clientConnected ? "active" : "disconnected"
}

export function toRow(ws: Workspace, s: Session): SessionRow {
	return {
		workspaceId: ws.id,
		workspaceName: ws.name,
		sessionName: s.name,
		cwd: s.cwd || undefined,
		status: deriveStatus(s),
		clientConnected: s.clientConnected,
		lastActivityAt: s.lastActivityAt ? new Date(s.lastActivityAt) : undefined,
	}
}
