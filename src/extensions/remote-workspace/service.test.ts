import { beforeEach, describe, expect, it, vi } from "vitest"

const {
	authMock,
	probeAuthMock,
	verifyApiKeyMock,
	listWorkspacesMock,
	deleteWorkspaceMock,
	getQuotaUsageMock,
	createOrUpdateWorkspaceMock,
} = vi.hoisted(() => ({
	authMock: vi.fn(),
	probeAuthMock: vi.fn(),
	verifyApiKeyMock: vi.fn(),
	listWorkspacesMock: vi.fn(),
	deleteWorkspaceMock: vi.fn(),
	getQuotaUsageMock: vi.fn(),
	createOrUpdateWorkspaceMock: vi.fn(),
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

import type { BearerCredentials } from "../../auth/gateway-credentials.js"
import type { QuotaUsage, Workspace, WorkspaceStatus } from "../../sandbox/cloud/types.js"
import {
	buildTree,
	createRemoteWorkspaceService,
	mergeChats,
	type ProbeContext,
	type RemoteWorkspaceNode,
	toRow,
} from "./service.js"
import type { ExecResult, RemoteSsh } from "./sessions/remote-ssh.js"
import { stopCommand } from "./sessions/tmux.js"

const CREDS = {
	connectToken: "tok",
	expiresAt: "2030-01-01T00:00:00Z",
	wsUrl: "wss://host.example",
	host: "host.example",
}

type FakeSsh = RemoteSsh & { exec: ReturnType<typeof vi.fn> }

/** Answers every exec with the same result; tests replace exec when they need more. */
function fakeSsh(result: Partial<ExecResult> = {}): FakeSsh {
	return {
		exec: vi.fn(async () => ({ stdout: "tmux=tmux 3.4\n", stderr: "", code: 0, ...result })),
		converse: vi.fn(),
		interactiveArgv: vi.fn(),
	}
}

/** One tmux list row: name, created, activity (unix seconds), attached clients, cwd. */
function line(name: string, activity: number, attached = 0, cwd = "/home/sandbox/repo"): string {
	return `${name}\t${activity - 60}\t${activity}\t${attached}\t${cwd}`
}

function listing(...rows: string[]): string {
	return ["tmux=tmux 3.4", ...rows, ""].join("\n")
}

let ssh: FakeSsh
let probeCtx: ProbeContext

function ws(id: string, name: string, status: WorkspaceStatus = "active"): Workspace {
	return {
		id,
		name,
		createdAt: new Date("2026-01-01T00:00:00Z"),
		lastActivityAt: new Date("2026-01-01T00:00:00Z"),
		status,
	}
}

/** A service whose credentials getter hands out a new token on every call. */
function makeService(onListed?: (workspaces: Workspace[]) => Promise<void>) {
	let n = 0
	const credentials = vi.fn((): BearerCredentials => ({ token: `tok-${++n}` }))
	const service = createRemoteWorkspaceService({ credentials, endpoint: "https://api.example.com", onListed, ssh })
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
	ssh = fakeSsh()
	probeCtx = { credentials: { token: "test-key" }, endpoint: "https://api.example.com", ssh }
})

describe("toRow", () => {
	const running = {
		name: "s-1",
		cwd: "/home/sandbox/proj",
		createdAt: new Date("2026-05-01T00:00:00Z"),
		lastActivityAt: new Date("2026-05-01T01:00:00Z"),
		attachedClients: 0,
	}

	it("maps a detached tmux session onto a Disconnected row with workspace foreign keys", () => {
		expect(toRow(ws("w-1", "alpha"), running)).toEqual({
			workspaceId: "w-1",
			workspaceName: "alpha",
			sessionName: "s-1",
			cwd: "/home/sandbox/proj",
			status: "disconnected",
			clientConnected: false,
			lastActivityAt: new Date("2026-05-01T01:00:00Z"),
		})
	})

	it("maps a session with an attached client onto an Active row", () => {
		const row = toRow(ws("w-1", "alpha"), { ...running, attachedClients: 2 })
		expect(row.status).toBe("active")
		expect(row.clientConnected).toBe(true)
	})

	it("cleans escape codes from the folder", () => {
		expect(toRow(ws("w-1", "alpha"), { ...running, cwd: "/a\x1b[2J/b" }).cwd).toBe("/a/b")
	})

	it("omits an empty cwd", () => {
		expect(toRow(ws("w-1", "alpha"), { ...running, cwd: "" }).cwd).toBeUndefined()
	})
})

describe("buildTree", () => {
	it("counts running tmux sessions and nests them under their workspace", async () => {
		ssh.exec.mockResolvedValue({ stdout: listing(line("v-1", 1_700_000_000, 1)), stderr: "", code: 0 })
		const nodes = await buildTree([ws("w-1", "alpha")], probeCtx)
		expect(nodes).toHaveLength(1)
		expect(nodes[0]?.unreachable).toBe(false)
		expect(nodes[0]?.keeper).toBe("tmux")
		expect(nodes[0]?.row.sessionCount).toBe(1)
		expect(nodes[0]?.sessions.map((s) => s.sessionName)).toEqual(["v-1"])
		expect(nodes[0]?.sessions[0]?.status).toBe("active")
	})

	it("counts zero for a workspace whose tmux has no sessions", async () => {
		const nodes = await buildTree([ws("w-1", "alpha")], probeCtx)
		expect(nodes[0]?.keeper).toBe("tmux")
		expect(nodes[0]?.row.sessionCount).toBe(0)
		expect(nodes[0]?.sessions).toEqual([])
	})

	it.each([
		["missing", "tmux=none\n"],
		["older than 3.2", "tmux=tmux 3.1\n"],
	])("shows '-' and the plain keeper when tmux is %s", async (_label, stdout) => {
		ssh.exec.mockResolvedValue({ stdout, stderr: "", code: 0 })
		const nodes = await buildTree([ws("w-1", "alpha")], probeCtx)
		expect(nodes[0]?.keeper).toBe("plain")
		expect(nodes[0]?.row.sessionCount).toBe("-")
		expect(nodes[0]?.sessions).toEqual([])
		expect(nodes[0]?.unreachable).toBe(false)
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
		expect(ssh.exec).toHaveBeenCalledTimes(1)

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
			expect(inactive?.keeper).toBeUndefined()
		}
	})

	it("marks a workspace unreachable when its authentication fails", async () => {
		probeAuthMock.mockImplementation(async (id: string) => {
			if (id === "w-2") throw new Error("nope")
			return CREDS
		})
		const nodes = await buildTree([ws("w-1", "alpha"), ws("w-2", "beta")], probeCtx)
		const beta = nodes.find((n) => n.row.id === "w-2")
		expect(beta?.unreachable).toBe(true)
		expect(beta?.row.sessionCount).toBe("?")
		expect(beta?.sessions).toEqual([])
		expect(beta?.keeper).toBeUndefined()
		expect(nodes.find((n) => n.row.id === "w-1")?.unreachable).toBe(false)
	})

	it("marks a workspace unreachable when ssh fails", async () => {
		ssh.exec.mockResolvedValue({ stdout: "", stderr: "Connection closed", code: 255 })
		const nodes = await buildTree([ws("w-1", "alpha")], probeCtx)
		expect(nodes[0]?.unreachable).toBe(true)
		expect(nodes[0]?.row.sessionCount).toBe("?")
		expect(nodes[0]?.keeper).toBeUndefined()
	})

	it("marks a workspace unreachable when ssh times out", async () => {
		ssh.exec.mockRejectedValue(new Error("ssh timed out after 8000 ms"))
		const nodes = await buildTree([ws("w-1", "alpha")], probeCtx)
		expect(nodes[0]?.unreachable).toBe(true)
		expect(nodes[0]?.row.sessionCount).toBe("?")
	})

	it("lists each workspace through its own host", async () => {
		probeAuthMock.mockImplementation(async (id: string) => ({ ...CREDS, host: `${id}.example` }))
		await buildTree([ws("w-1", "alpha"), ws("w-2", "beta")], probeCtx)
		const hosts = ssh.exec.mock.calls.map((c) => (c[0] as { host: string }).host).sort()
		expect(hosts).toEqual(["w-1.example", "w-2.example"])
	})

	it("sorts sessions by last activity, newest first", async () => {
		ssh.exec.mockResolvedValue({
			stdout: listing(line("old", 1_700_000_000), line("new", 1_800_000_000), line("mid", 1_750_000_000)),
			stderr: "",
			code: 0,
		})
		const nodes = await buildTree([ws("w-1", "alpha")], probeCtx)
		expect(nodes[0]?.sessions.map((s) => s.sessionName)).toEqual(["new", "mid", "old"])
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

describe("mergeChats", () => {
	const ID_A = "01a263ff-b912-72d9-a558-a5bdb1047e9a"
	const ID_B = "01a26433-cb74-7264-8269-edf3ff5d21b8"
	const at = (minute: number) => new Date(Date.UTC(2026, 11, 11, 8, minute))
	const chat = (id: string, title: string, minute?: number) => ({
		id,
		title,
		cwd: "/home/sandbox/repo",
		...(minute === undefined ? {} : { updatedAt: at(minute) }),
	})
	const session = (name: string, minute: number, chatRef?: string) => ({
		name,
		cwd: "/home/sandbox/repo",
		createdAt: at(0),
		lastActivityAt: at(minute),
		attachedClients: 0,
		...(chatRef ? { chatRef } : {}),
	})
	const running = (...sessions: ReturnType<typeof session>[]) => ({ keeper: "tmux" as const, sessions })
	const node: RemoteWorkspaceNode = {
		row: {
			id: "w-1",
			name: "alpha",
			displayName: "alpha",
			status: "active",
			createdAt: at(0),
			lastActivityAt: at(0),
			host: undefined,
			sessionCount: 1,
		},
		sessions: [toRow(ws("w-1", "alpha"), session("old", 1))],
		unreachable: false,
	}

	it("shows a running chat once, with its title", () => {
		const merged = mergeChats(node, {
			saved: [chat(ID_A, "Fix", 1), chat(ID_B, "Plan", 2)],
			running: running(session("s-1", 5, "047e9a")),
		})
		expect(merged.sessions).toMatchObject([{ sessionName: "s-1", title: "Fix", workspaceId: "w-1" }])
		expect(merged.saved).toEqual([
			{
				workspaceId: "w-1",
				workspaceName: "alpha",
				chatId: ID_B,
				title: "Plan",
				cwd: "/home/sandbox/repo",
				lastActivityAt: at(2),
			},
		])
	})

	it("keeps a session whose chat is unknown, without a title", () => {
		const merged = mergeChats(node, { saved: [chat(ID_A, "Fix", 1)], running: running(session("s-1", 5)) })
		expect(merged.sessions).toHaveLength(1)
		expect(merged.sessions[0]?.title).toBeUndefined()
		expect(merged.saved).toHaveLength(1)
	})

	it("keeps a session whose chat is not listed", () => {
		const merged = mergeChats(node, {
			saved: [chat(ID_A, "Fix", 1)],
			running: running(session("s-1", 5, "ffffff")),
		})
		expect(merged.sessions[0]?.title).toBeUndefined()
		expect(merged.saved).toHaveLength(1)
	})

	it("does not guess when two chats share a ref", () => {
		const twin = ID_A.replace("01a2", "02b3")
		const merged = mergeChats(node, {
			saved: [chat(ID_A, "One", 1), chat(twin, "Two", 2)],
			running: running(session("s-1", 5, "047e9a")),
		})
		expect(merged.sessions[0]?.title).toBeUndefined()
		expect(merged.saved).toHaveLength(2)
	})

	it("sorts both lists newest first, and puts a missing date last", () => {
		const merged = mergeChats(node, {
			saved: [chat(ID_A, "none"), chat(ID_B, "old", 1), chat(ID_B.replace("01a2", "03c4"), "new", 9)],
			running: running(session("a", 1), session("b", 3)),
		})
		expect(merged.saved.map((c) => c.title)).toEqual(["new", "old", "none"])
		expect(merged.sessions.map((s) => s.sessionName)).toEqual(["b", "a"])
	})

	it("uses the sessions of the panel when the tmux list failed", () => {
		expect(mergeChats(node, { saved: [] }).sessions).toEqual(node.sessions)
	})

	it("has no sessions when the last one ended", () => {
		expect(mergeChats(node, { saved: [], running: running() }).sessions).toEqual([])
	})

	it("is what the service lists, without waking the workspace", async () => {
		const id = "01a263ff-b912-72d9-a558-a5bdb1047e9a"
		vi.mocked(ssh.converse).mockResolvedValue([chat(id, "Fix", 1)])
		const { signal } = new AbortController()
		const chats = await makeService().service.listChats(node, signal)
		expect(chats).toMatchObject({ sessions: [], saved: [{ chatId: id, title: "Fix" }] })
		expect(probeAuthMock).toHaveBeenCalledTimes(1)
		expect(authMock).not.toHaveBeenCalled()
		expect(createOrUpdateWorkspaceMock).not.toHaveBeenCalled()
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
		ssh.exec.mockResolvedValue({ stdout: listing(line("v-1", 1_700_000_000)), stderr: "", code: 0 })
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
		expect(ssh.exec).toHaveBeenCalledTimes(1)
		expect(ssh.exec.mock.calls[0]?.[2]).toEqual({ timeoutMs: 8_000, signal })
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
		await service.stopSession({ id: "w-1", name: "alpha", status: "active" }, "s-1")

		// verify, list, probe, rename, delete workspace, stop session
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

	it("stops a session through the waking authentication, then kills its tmux session", async () => {
		const { service } = makeService()
		const signal = new AbortController().signal
		await service.stopSession({ id: "w-1", name: "alpha", status: "active" }, "s-1", signal)
		expect(authMock).toHaveBeenCalledWith("w-1", { token: "tok-1" }, "alpha", { endpoint: "https://api.example.com" })
		expect(probeAuthMock).not.toHaveBeenCalled()
		expect(ssh.exec).toHaveBeenCalledWith(
			{ workspaceId: "w-1", workspaceName: "alpha", host: "host.example", credentials: { token: "tok-1" } },
			stopCommand("s-1"),
			{ timeoutMs: 8_000, signal },
		)
		expect(authMock.mock.invocationCallOrder[0]).toBeLessThan(ssh.exec.mock.invocationCallOrder[0] ?? 0)
	})

	it("throws when tmux cannot stop the session", async () => {
		ssh.exec.mockResolvedValue({ stdout: "", stderr: "permission denied\n", code: 1 })
		const { service } = makeService()
		await expect(service.stopSession({ id: "w-1", name: "alpha", status: "active" }, "s-1")).rejects.toThrow(
			"Could not stop session s-1: permission denied",
		)
	})

	it("throws backend errors as is", async () => {
		const error = new Error("409")
		createOrUpdateWorkspaceMock.mockRejectedValue(error)
		deleteWorkspaceMock.mockRejectedValue(error)
		authMock.mockRejectedValue(error)
		const { service } = makeService()
		await expect(service.renameWorkspace("w-1", "x")).rejects.toBe(error)
		await expect(service.deleteWorkspace("w-1")).rejects.toBe(error)
		await expect(service.stopSession({ id: "w-1", name: "a", status: "active" }, "s")).rejects.toBe(error)
		expect(ssh.exec).not.toHaveBeenCalled()
	})
})
