import { beforeEach, describe, expect, it, vi } from "vitest"

const {
	authMock,
	probeAuthMock,
	verifyApiKeyMock,
	listWorkspacesMock,
	deleteWorkspaceMock,
	getQuotaUsageMock,
	createOrUpdateWorkspaceMock,
	listSessionsMock,
	deleteSessionMock,
} = vi.hoisted(() => ({
	authMock: vi.fn(),
	probeAuthMock: vi.fn(),
	verifyApiKeyMock: vi.fn(),
	listWorkspacesMock: vi.fn(),
	deleteWorkspaceMock: vi.fn(),
	getQuotaUsageMock: vi.fn(),
	createOrUpdateWorkspaceMock: vi.fn(),
	listSessionsMock: vi.fn(),
	deleteSessionMock: vi.fn(),
}))

vi.mock("../../sandbox/cloud/auth.js", () => ({
	authenticateWorkspace: authMock,
	authenticateWorkspaceProbe: probeAuthMock,
	createOrUpdateWorkspace: createOrUpdateWorkspaceMock,
}))
vi.mock("../../sandbox/cloud/keys.js", () => ({ verifyApiKey: verifyApiKeyMock }))
vi.mock("../../sandbox/cloud/quota.js", () => ({ getQuotaUsage: getQuotaUsageMock }))
vi.mock("../../sandbox/cloud/workspaces.js", () => ({
	LIVE_WORKSPACE_STATUSES: ["ACTIVE", "SUSPENDED"],
	listWorkspaces: listWorkspacesMock,
	deleteWorkspace: deleteWorkspaceMock,
}))
vi.mock("../../sandbox/worker/client.js", () => ({
	WorkerClient: class {
		creds: { connectToken: string }
		constructor(creds: { connectToken: string }) {
			this.creds = creds
		}
	},
}))
vi.mock("../../sandbox/worker/sessions.js", () => ({
	listSessions: listSessionsMock,
	deleteSession: deleteSessionMock,
}))

import type { BearerCredentials } from "../../auth/gateway-credentials.js"
import type { QuotaUsage, Workspace, WorkspaceStatus } from "../../sandbox/cloud/types.js"
import type { Session } from "../../sandbox/worker/types.js"
import { buildTree, createRemoteWorkspaceService, deriveStatus, type ProbeContext, toRow } from "./service.js"

const CREDS = {
	connectToken: "tok",
	expiresAt: "2030-01-01T00:00:00Z",
	wsUrl: "wss://host.example",
	host: "host.example",
}

const probeCtx: ProbeContext = { credentials: { token: "test-key" }, endpoint: "https://api.example.com" }

function ws(id: string, name: string, status: WorkspaceStatus = "active"): Workspace {
	return {
		id,
		name,
		createdAt: new Date("2026-01-01T00:00:00Z"),
		lastActivityAt: new Date("2026-01-01T00:00:00Z"),
		status,
	}
}

function session(over: Partial<Session> = {}): Session {
	return {
		name: "s1",
		agentMode: "PTY",
		alive: true,
		agentRunning: false,
		clientConnected: false,
		connectedThroughBridge: false,
		startedAt: null,
		finishedAt: null,
		lastActivityAt: "2026-05-01T00:00:00Z",
		...over,
	}
}

/** A service whose credentials getter hands out a new token on every call. */
function makeService(onListed?: (workspaces: Workspace[]) => Promise<void>) {
	let n = 0
	const credentials = vi.fn((): BearerCredentials => ({ token: `tok-${++n}` }))
	const service = createRemoteWorkspaceService({ credentials, endpoint: "https://api.example.com", onListed })
	return { service, credentials }
}

beforeEach(() => {
	authMock.mockReset().mockResolvedValue(CREDS)
	probeAuthMock.mockReset().mockResolvedValue(CREDS)
	verifyApiKeyMock.mockReset().mockResolvedValue({ organizationId: "org-1", userId: "user-1" })
	listWorkspacesMock.mockReset().mockResolvedValue([])
	deleteWorkspaceMock.mockReset().mockResolvedValue(undefined)
	getQuotaUsageMock.mockReset().mockResolvedValue(undefined)
	createOrUpdateWorkspaceMock.mockReset().mockResolvedValue({ uri: "u", description: "d" })
	listSessionsMock.mockReset().mockResolvedValue([])
	deleteSessionMock.mockReset().mockResolvedValue(undefined)
})

describe("deriveStatus", () => {
	it("returns 'completed' when finishedAt is set", () => {
		expect(deriveStatus(session({ finishedAt: "2026-05-01T00:00:00Z" }))).toBe("completed")
	})
	it("returns 'idle' when not alive", () => {
		expect(deriveStatus(session({ alive: false }))).toBe("idle")
	})
	it("returns 'active' when alive and client connected", () => {
		expect(deriveStatus(session({ alive: true, clientConnected: true }))).toBe("active")
	})
	it("returns 'disconnected' when alive and no client", () => {
		expect(deriveStatus(session({ alive: true, clientConnected: false }))).toBe("disconnected")
	})
})

describe("toRow", () => {
	it("maps a session cwd onto the row", () => {
		const row = toRow(ws("w-1", "alpha"), session({ name: "s-1", cwd: "/remote/proj" }))
		expect(row.cwd).toBe("/remote/proj")
	})

	it("omits cwd when the session does not report one", () => {
		const row = toRow(ws("w-1", "alpha"), session({ name: "s-1", cwd: undefined }))
		expect(row.cwd).toBeUndefined()
	})
	it("maps a session onto a SessionRow with workspace foreign keys", () => {
		const row = toRow(ws("w-1", "alpha"), session({ name: "s-1", clientConnected: true }))
		expect(row).toMatchObject({
			workspaceId: "w-1",
			workspaceName: "alpha",
			sessionName: "s-1",
			status: "active",
			clientConnected: true,
		})
	})
})

describe("buildTree", () => {
	it("counts visible sessions and nests them under their workspace", async () => {
		listSessionsMock.mockResolvedValue([
			session({ name: "v-1", agentMode: "PTY" }),
			session({ name: "rpc", agentMode: "RPC" }), // filtered out
		])
		const nodes = await buildTree([ws("w-1", "alpha")], probeCtx)
		expect(nodes).toHaveLength(1)
		expect(nodes[0]?.unreachable).toBe(false)
		expect(nodes[0]?.row.sessionCount).toBe(1)
		expect(nodes[0]?.sessions.map((s) => s.sessionName)).toEqual(["v-1"])
	})

	it("uses read-only authentication and skips workspaces that cannot run sessions", async () => {
		const nodes = await buildTree(
			[
				ws("w-1", "alpha"),
				ws("w-2", "beta", "hibernated"),
				ws("w-3", "gamma", "archived"),
				ws("w-4", "delta", "starting"),
				ws("w-5", "eps", "failed"),
				ws("w-6", "zeta", "terminated"),
				ws("w-7", "eta", "deleting"),
			],
			probeCtx,
		)

		expect(probeAuthMock).toHaveBeenCalledTimes(1)
		expect(probeAuthMock).toHaveBeenCalledWith("w-1", probeCtx.credentials, { endpoint: probeCtx.endpoint })
		expect(authMock).not.toHaveBeenCalled()
		expect(createOrUpdateWorkspaceMock).not.toHaveBeenCalled()
		expect(listSessionsMock).toHaveBeenCalledTimes(1)

		for (const [id, status] of [
			["w-2", "hibernated"],
			["w-3", "archived"],
			["w-4", "starting"],
			["w-5", "failed"],
			["w-6", "terminated"],
			["w-7", "deleting"],
		]) {
			const inactive = nodes.find((n) => n.row.id === id)
			expect(inactive?.row.status).toBe(status)
			expect(inactive?.row.sessionCount).toBe("?")
			expect(inactive?.sessions).toEqual([])
			expect(inactive?.unreachable).toBe(false)
		}
	})

	it("marks a workspace unreachable when listing sessions fails", async () => {
		probeAuthMock.mockImplementation(async (id: string) => {
			if (id === "w-2") throw new Error("nope")
			return CREDS
		})
		const nodes = await buildTree([ws("w-1", "alpha"), ws("w-2", "beta")], probeCtx)
		const beta = nodes.find((n) => n.row.id === "w-2")
		expect(beta?.unreachable).toBe(true)
		expect(beta?.row.sessionCount).toBe("?")
		expect(beta?.sessions).toEqual([])
	})

	it("sorts sessions by last activity, newest first", async () => {
		listSessionsMock.mockResolvedValue([
			session({ name: "old", lastActivityAt: "2026-01-01T00:00:00Z" }),
			session({ name: "new", lastActivityAt: "2026-06-01T00:00:00Z" }),
			session({ name: "never", lastActivityAt: null }),
		])
		const nodes = await buildTree([ws("w-1", "alpha")], probeCtx)
		expect(nodes[0]?.sessions.map((s) => s.sessionName)).toEqual(["new", "old", "never"])
	})

	it("disambiguates workspace display names with an id-based suffix on name collisions", async () => {
		const nodes = await buildTree(
			[
				ws("23d3a753-d949-47fb-9ecf-b237256f9f54", "gemini-check"),
				ws("ac0ca279-247b-4107-b553-7662e1725f5e", "gemini-check"),
			],
			probeCtx,
		)
		expect(nodes[0]?.row.displayName).toBe("gemini-check-23d3a753")
		expect(nodes[1]?.row.displayName).toBe("gemini-check-ac0ca279")
	})

	it("sets the SSH alias that /ssh-config writes, and none without a host", async () => {
		const nodes = await buildTree([{ ...ws("w-1", "QA Test_1"), host: "h1.example" }, ws("w-2", "beta")], probeCtx)
		expect(nodes.find((n) => n.row.id === "w-1")?.row.sshAlias).toBe("kimchi-qa-test-1")
		expect(nodes.find((n) => n.row.id === "w-2")?.row.sshAlias).toBeUndefined()
	})

	it("keeps the raw name when workspace names are unique", async () => {
		const nodes = await buildTree([ws("w-1", "alpha"), ws("w-2", "beta")], probeCtx)
		expect(nodes[0]?.row.displayName).toBe("alpha")
		expect(nodes[1]?.row.displayName).toBe("beta")
	})

	it("attaches resource request fields to workspace rows", async () => {
		const nodes = await buildTree(
			[{ ...ws("w-1", "alpha"), cpuMillicores: 1500, ramBytes: 6442450944, pvcSizeBytes: 21474836480 }],
			probeCtx,
		)
		expect(nodes[0]?.row).toMatchObject({
			cpuMillicores: 1500,
			ramBytes: 6442450944,
			pvcSizeBytes: 21474836480,
		})
	})

	it("leaves resource fields undefined on workspace rows when the server omits them", async () => {
		const nodes = await buildTree([ws("w-1", "alpha")], probeCtx)
		expect(nodes[0]?.row.cpuMillicores).toBeUndefined()
		expect(nodes[0]?.row.ramBytes).toBeUndefined()
		expect(nodes[0]?.row.pvcSizeBytes).toBeUndefined()
	})

	it("returns an empty tree for no workspaces", async () => {
		await expect(buildTree([], probeCtx)).resolves.toEqual([])
		expect(probeAuthMock).not.toHaveBeenCalled()
	})
})

describe("createRemoteWorkspaceService", () => {
	it("verifies the credentials once and caches the ids", async () => {
		const { service } = makeService()
		await expect(service.identity()).resolves.toEqual({ orgId: "org-1", userId: "user-1" })
		await service.identity()
		await service.listWorkspaceTree()
		await service.quota()
		expect(verifyApiKeyMock).toHaveBeenCalledTimes(1)
		expect(verifyApiKeyMock).toHaveBeenCalledWith({ token: "tok-1" }, { endpoint: "https://api.example.com" })
	})

	it("retries the verification after a failure instead of caching the error", async () => {
		verifyApiKeyMock.mockRejectedValueOnce(new Error("offline"))
		const { service } = makeService()
		await expect(service.identity()).rejects.toThrow("offline")
		await expect(service.identity()).resolves.toEqual({ orgId: "org-1", userId: "user-1" })
		expect(verifyApiKeyMock).toHaveBeenCalledTimes(2)
	})

	it("lists with the cached ids and builds the tree without waking anything", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha"), ws("w-2", "beta", "hibernated")])
		listSessionsMock.mockResolvedValue([session({ name: "v-1" })])
		const { service } = makeService()
		const signal = new AbortController().signal

		const nodes = await service.listWorkspaceTree(signal)

		expect(listWorkspacesMock).toHaveBeenCalledWith(
			{ token: "tok-2" },
			{
				endpoint: "https://api.example.com",
				signal,
				orgId: "org-1",
				userId: "user-1",
				statuses: ["ACTIVE", "SUSPENDED"],
			},
		)
		expect(nodes.map((n) => n.row.id).sort()).toEqual(["w-1", "w-2"])
		expect(createOrUpdateWorkspaceMock).not.toHaveBeenCalled()
		expect(authMock).not.toHaveBeenCalled()
		expect(probeAuthMock).toHaveBeenCalledTimes(1)
	})

	it("hands the raw list to onListed before building the tree", async () => {
		const list = [ws("w-1", "alpha")]
		listWorkspacesMock.mockResolvedValue(list)
		const onListed = vi.fn(async () => {
			expect(probeAuthMock).not.toHaveBeenCalled()
		})
		const { service } = makeService(onListed)
		await service.listWorkspaceTree()
		expect(onListed).toHaveBeenCalledWith(list)
	})

	it("throws the list error as is", async () => {
		const error = new Error("500 down")
		listWorkspacesMock.mockRejectedValue(error)
		const { service } = makeService()
		await expect(service.listWorkspaceTree()).rejects.toBe(error)
	})

	it("reads the credentials again for every backend call", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		const { service, credentials } = makeService()
		await service.listWorkspaceTree()
		await service.renameWorkspace("w-1", "renamed")
		await service.deleteWorkspace("w-1")
		await service.deleteSession({ id: "w-1", name: "alpha", status: "active" }, "s-1")

		// verify, list, probe, rename, delete workspace, delete session
		expect(credentials).toHaveBeenCalledTimes(6)
		expect(createOrUpdateWorkspaceMock.mock.calls[0]?.[2]).toEqual({ token: "tok-4" })
		expect(deleteWorkspaceMock.mock.calls[0]?.[2]).toEqual({ token: "tok-5" })
		expect(authMock.mock.calls[0]?.[1]).toEqual({ token: "tok-6" })
	})

	it("passes the org to the quota call", async () => {
		const quota: QuotaUsage = { userUsage: { currentSandboxes: 1 } }
		getQuotaUsageMock.mockResolvedValue(quota)
		const { service } = makeService()
		const signal = new AbortController().signal
		await expect(service.quota(signal)).resolves.toBe(quota)
		expect(getQuotaUsageMock).toHaveBeenCalledWith(
			{ token: "tok-2" },
			{ endpoint: "https://api.example.com", signal, orgId: "org-1" },
		)
	})

	it("renames through the workspace upsert", async () => {
		const { service } = makeService()
		await service.renameWorkspace("w-1", "renamed")
		expect(createOrUpdateWorkspaceMock).toHaveBeenCalledWith("org-1", "w-1", { token: "tok-2" }, "renamed", {
			endpoint: "https://api.example.com",
		})
	})

	it("deletes a workspace in the verified org", async () => {
		const { service } = makeService()
		await service.deleteWorkspace("w-1")
		expect(deleteWorkspaceMock).toHaveBeenCalledWith(
			"org-1",
			"w-1",
			{ token: "tok-2" },
			{
				endpoint: "https://api.example.com",
			},
		)
	})

	it("deletes a session through the waking authentication, keeping the workspace name", async () => {
		const { service } = makeService()
		const signal = new AbortController().signal
		await service.deleteSession({ id: "w-1", name: "alpha", status: "hibernated" }, "s-1", signal)
		expect(authMock).toHaveBeenCalledWith("w-1", { token: "tok-1" }, "alpha", { endpoint: "https://api.example.com" })
		expect(deleteSessionMock).toHaveBeenCalledWith(expect.objectContaining({ creds: CREDS }), "s-1", signal)
	})

	it("throws backend errors as is", async () => {
		const error = new Error("409")
		createOrUpdateWorkspaceMock.mockRejectedValue(error)
		deleteWorkspaceMock.mockRejectedValue(error)
		authMock.mockRejectedValue(error)
		const { service } = makeService()
		await expect(service.renameWorkspace("w-1", "x")).rejects.toBe(error)
		await expect(service.deleteWorkspace("w-1")).rejects.toBe(error)
		await expect(service.deleteSession({ id: "w-1", name: "a", status: "active" }, "s")).rejects.toBe(error)
	})
})
