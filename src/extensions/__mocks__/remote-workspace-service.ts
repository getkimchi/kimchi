import type { QuotaUsage } from "../../sandbox/cloud/types.js"
import type {
	RemoteWorkspaceNode,
	RemoteWorkspaceService,
	WorkspaceChats,
	WorkspaceTarget,
} from "../remote-workspace/service.js"

export interface FakeRemoteWorkspaceServiceCall {
	method: keyof RemoteWorkspaceService
	args: unknown[]
}

export interface FakeRemoteWorkspaceServiceSeed {
	orgId?: string
	userId?: string
	/** One list per listWorkspaces call; the last one repeats. Defaults to one empty list. */
	trees?: RemoteWorkspaceNode[][]
	/** What probeWorkspace gives per workspace ID; an Error rejects. Default: the node without pending. */
	probes?: Record<string, RemoteWorkspaceNode | Error>
	/** What listChats gives. Defaults to no chats. */
	chats?: WorkspaceChats
	quota?: QuotaUsage
	/** Makes the named method reject with this error. */
	failures?: Partial<Record<keyof RemoteWorkspaceService, Error>>
}

export interface FakeRemoteWorkspaceService extends RemoteWorkspaceService {
	calls: FakeRemoteWorkspaceServiceCall[]
	/** Calls to one method, in order. */
	callsTo(method: keyof RemoteWorkspaceService): unknown[][]
}

/** In-memory RemoteWorkspaceService that records every call. */
export function createFakeRemoteWorkspaceService(
	seed: FakeRemoteWorkspaceServiceSeed = {},
): FakeRemoteWorkspaceService {
	const calls: FakeRemoteWorkspaceServiceCall[] = []
	const trees = seed.trees ?? [[]]
	let listed = 0

	const record = async <T>(method: keyof RemoteWorkspaceService, args: unknown[], value: () => T): Promise<T> => {
		calls.push({ method, args })
		const failure = seed.failures?.[method]
		if (failure) throw failure
		return value()
	}

	return {
		calls,
		callsTo: (method) => calls.filter((c) => c.method === method).map((c) => c.args),
		identity: () =>
			record("identity", [], () => ({ orgId: seed.orgId ?? "org-fake", userId: seed.userId ?? "user-fake" })),
		listWorkspaces: (signal?: AbortSignal) =>
			record("listWorkspaces", [signal], () => {
				const tree = trees[Math.min(listed, trees.length - 1)] ?? []
				listed++
				return tree
			}),
		probeWorkspace: (node: RemoteWorkspaceNode, signal?: AbortSignal) =>
			record("probeWorkspace", [node, signal], () => {
				const probe = seed.probes?.[node.row.id]
				if (probe instanceof Error) throw probe
				if (probe) return probe
				const { pending: _pending, ...settled } = node
				return settled
			}),
		listChats: (node: RemoteWorkspaceNode, signal?: AbortSignal) =>
			record("listChats", [node, signal], () => seed.chats ?? { sessions: [], saved: [] }),
		quota: (signal?: AbortSignal) => record("quota", [signal], () => seed.quota),
		renameWorkspace: (id: string, name: string) => record("renameWorkspace", [id, name], () => undefined),
		deleteWorkspace: (id: string) => record("deleteWorkspace", [id], () => undefined),
		stopSession: (target: WorkspaceTarget, sessionName: string, signal?: AbortSignal) =>
			record("stopSession", [target, sessionName, signal], () => undefined),
		wakeWorkspace: (target: WorkspaceTarget, cwd: string, signal?: AbortSignal) =>
			record("wakeWorkspace", [target, cwd, signal], () => undefined),
	}
}
