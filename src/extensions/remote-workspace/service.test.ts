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
import type { QuotaUsage, Workspace, WorkspaceCredentials, WorkspaceStatus } from "../../sandbox/cloud/types.js"
import { resetIdentityCache } from "./identity.js"
import {
	createRemoteWorkspaceService,
	listedNodes,
	mergeChats,
	type ProbeContext,
	probeNode,
	type RemoteWorkspaceNode,
	toRow,
} from "./service.js"
import { type ConnectCallbacks, ConnectError, type connectWorkspace } from "./sessions/connect.js"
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
	resetIdentityCache()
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
		lastActivityAt: new Date("2026-05-01T01:00:00Z"),
		attachedClients: 0,
	}

	it("maps a detached tmux session onto a row without a client with workspace foreign keys", () => {
		expect(toRow(ws("w-1", "alpha"), running)).toEqual({
			workspaceId: "w-1",
			workspaceName: "alpha",
			sessionName: "s-1",
			cwd: "/home/sandbox/proj",
			clientConnected: false,
			lastActivityAt: new Date("2026-05-01T01:00:00Z"),
		})
	})

	it("maps a session with an attached client onto a connected row", () => {
		const row = toRow(ws("w-1", "alpha"), { ...running, attachedClients: 2 })
		expect(row.clientConnected).toBe(true)
	})

	it("cleans escape codes from the folder", () => {
		expect(toRow(ws("w-1", "alpha"), { ...running, cwd: "/a\x1b[2J/b" }).cwd).toBe("/a/b")
	})

	it("omits an empty cwd", () => {
		expect(toRow(ws("w-1", "alpha"), { ...running, cwd: "" }).cwd).toBeUndefined()
	})
})

/** One node as the list call gives it, then probed: what the browser shows after the probe settles. */
async function probed(workspace: Workspace): Promise<RemoteWorkspaceNode> {
	const [node] = listedNodes([workspace])
	if (!node) throw new Error("no node")
	return probeNode(node, probeCtx)
}

describe("listedNodes", () => {
	it("marks running workspaces pending, without any ssh or probe call", () => {
		const nodes = listedNodes([ws("w-1", "alpha"), ws("w-2", "beta", "idle")])
		for (const node of nodes) {
			expect(node.pending).toBe(true)
			expect(node.row.sessionCount).toBe("?")
			expect(node.sessions).toEqual([])
			expect(node.unreachable).toBe(false)
			expect(node.keeper).toBeUndefined()
		}
		expect(probeAuthMock).not.toHaveBeenCalled()
		expect(ssh.exec).not.toHaveBeenCalled()
	})

	it("does not mark workspaces that cannot run sessions, and contacts none", () => {
		const nodes = listedNodes([
			ws("w-2", "beta", "hibernated"),
			ws("w-3", "gamma", "archived"),
			ws("w-4", "delta", "starting"),
			ws("w-5", "eps", "failed"),
			ws("w-6", "zeta", "terminated"),
			ws("w-7", "eta", "deleting"),
		])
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
			expect(inactive?.pending).toBeUndefined()
		}
		expect(probeAuthMock).not.toHaveBeenCalled()
		expect(ssh.exec).not.toHaveBeenCalled()
	})

	it("sorts workspaces by last activity, newest first", () => {
		const nodes = listedNodes([
			{ ...ws("w-1", "old"), lastActivityAt: new Date("2026-01-01T00:00:00Z") },
			{ ...ws("w-2", "mid"), lastActivityAt: new Date("2026-02-01T00:00:00Z") },
			{ ...ws("w-3", "new"), lastActivityAt: new Date("2026-03-01T00:00:00Z") },
		])
		expect(nodes.map((n) => n.row.name)).toEqual(["new", "mid", "old"])
	})

	it("disambiguates workspace display names with an id-based suffix on name collisions", () => {
		const nodes = listedNodes([
			ws("23d3a753-d949-47fb-9ecf-b237256f9f54", "gemini-check"),
			ws("ac0ca279-247b-4107-b553-7662e1725f5e", "gemini-check"),
		])
		expect(nodes[0]?.row.displayName).toBe("gemini-check-23d3a753")
		expect(nodes[1]?.row.displayName).toBe("gemini-check-ac0ca279")
	})

	it("sets the SSH alias that /ssh-config writes, and none without a host", () => {
		const nodes = listedNodes([{ ...ws("w-1", "QA Test_1"), host: "h1.example" }, ws("w-2", "beta")])
		expect(nodes.find((n) => n.row.id === "w-1")?.row.sshAlias).toBe("kimchi-qa-test-1")
		expect(nodes.find((n) => n.row.id === "w-2")?.row.sshAlias).toBeUndefined()
	})

	it("keeps the raw name when workspace names are unique", () => {
		const nodes = listedNodes([ws("w-1", "alpha"), ws("w-2", "beta")])
		expect(nodes[0]?.row.displayName).toBe("alpha")
		expect(nodes[1]?.row.displayName).toBe("beta")
	})

	it("attaches resource request fields to workspace rows", () => {
		const nodes = listedNodes([
			{ ...ws("w-1", "alpha"), cpuMillicores: 1500, ramBytes: 6442450944, pvcSizeBytes: 21474836480 },
		])
		expect(nodes[0]?.row).toMatchObject({
			cpuMillicores: 1500,
			ramBytes: 6442450944,
			pvcSizeBytes: 21474836480,
		})
	})

	it("leaves resource fields undefined on workspace rows when the server omits them", () => {
		const nodes = listedNodes([ws("w-1", "alpha")])
		expect(nodes[0]?.row.cpuMillicores).toBeUndefined()
		expect(nodes[0]?.row.ramBytes).toBeUndefined()
		expect(nodes[0]?.row.pvcSizeBytes).toBeUndefined()
	})

	it("cleans escape codes from the name", () => {
		const [node] = listedNodes([ws("w-1", "evil\x1b]52;c;aGk=\x07name\x1b[2J")])
		expect(node?.row.name).toBe("evilname")
		expect(node?.row.displayName).not.toContain("\x1b")
	})

	it("keeps a plain name unchanged", () => {
		const [node] = listedNodes([ws("w-1", "My Workspace_1")])
		expect(node?.row.name).toBe("My Workspace_1")
	})

	it("returns no nodes for no workspaces", () => {
		expect(listedNodes([])).toEqual([])
		expect(probeAuthMock).not.toHaveBeenCalled()
	})
})

describe("probeNode", () => {
	it("counts running tmux sessions and nests them under their workspace", async () => {
		ssh.exec.mockResolvedValue({ stdout: listing(line("v-1", 1_700_000_000, 1)), stderr: "", code: 0 })
		const node = await probed(ws("w-1", "alpha"))
		expect(node.unreachable).toBe(false)
		expect(node.keeper).toBe("tmux")
		expect(node.row.sessionCount).toBe(1)
		expect(node.sessions.map((s) => s.sessionName)).toEqual(["v-1"])
		expect(node.sessions[0]?.clientConnected).toBe(true)
		expect(node.pending).toBeUndefined()
		expect("pending" in node).toBe(false)
	})

	it("counts zero for a workspace whose tmux has no sessions", async () => {
		const node = await probed(ws("w-1", "alpha"))
		expect(node.keeper).toBe("tmux")
		expect(node.row.sessionCount).toBe(0)
		expect(node.sessions).toEqual([])
	})

	it.each([
		["missing", "tmux=none\n"],
		["older than 3.2", "tmux=tmux 3.1\n"],
	])("shows '-' and the plain keeper when tmux is %s", async (_label, stdout) => {
		ssh.exec.mockResolvedValue({ stdout, stderr: "", code: 0 })
		const node = await probed(ws("w-1", "alpha"))
		expect(node.keeper).toBe("plain")
		expect(node.row.sessionCount).toBe("-")
		expect(node.sessions).toEqual([])
		expect(node.unreachable).toBe(false)
	})

	it("uses read-only authentication and one ssh list", async () => {
		await probed(ws("w-1", "alpha"))
		expect(probeAuthMock).toHaveBeenCalledTimes(1)
		const signal = probeAuthMock.mock.calls[0]?.[2]?.signal
		expect(signal).toBeInstanceOf(AbortSignal)
		expect(probeAuthMock).toHaveBeenCalledWith("w-1", probeCtx.credentials, { endpoint: probeCtx.endpoint, signal })
		expect(authMock).not.toHaveBeenCalled()
		expect(createOrUpdateWorkspaceMock).not.toHaveBeenCalled()
		expect(ssh.exec).toHaveBeenCalledTimes(1)
		expect(ssh.exec.mock.calls[0]?.[2]).toEqual({ timeoutMs: 8_000, signal })
	})

	it("marks a workspace unreachable when its authentication fails", async () => {
		probeAuthMock.mockRejectedValue(new Error("nope"))
		const node = await probed(ws("w-2", "beta"))
		expect(node.unreachable).toBe(true)
		expect(node.row.sessionCount).toBe("?")
		expect(node.sessions).toEqual([])
		expect(node.keeper).toBeUndefined()
		expect(node.pending).toBeUndefined()
	})

	it("marks a workspace unreachable when ssh fails", async () => {
		ssh.exec.mockResolvedValue({ stdout: "", stderr: "Connection closed", code: 255 })
		const node = await probed(ws("w-1", "alpha"))
		expect(node.unreachable).toBe(true)
		expect(node.row.sessionCount).toBe("?")
		expect(node.keeper).toBeUndefined()
	})

	it("marks a workspace unreachable when ssh times out", async () => {
		ssh.exec.mockRejectedValue(new Error("ssh timed out after 8000 ms"))
		const node = await probed(ws("w-1", "alpha"))
		expect(node.unreachable).toBe(true)
		expect(node.row.sessionCount).toBe("?")
	})

	it("rejects when aborted, instead of reporting the workspace unreachable", async () => {
		const controller = new AbortController()
		const error = new Error("aborted")
		ssh.exec.mockImplementation(async () => {
			controller.abort()
			throw error
		})
		const [node] = listedNodes([ws("w-1", "alpha")])
		if (!node) throw new Error("no node")
		await expect(probeNode(node, { ...probeCtx, signal: controller.signal })).rejects.toBe(error)
	})

	it("lists each workspace through its own host", async () => {
		probeAuthMock.mockImplementation(async (id: string) => ({ ...CREDS, host: `${id}.example` }))
		await probed(ws("w-1", "alpha"))
		await probed(ws("w-2", "beta"))
		const hosts = ssh.exec.mock.calls.map((c) => (c[0] as { host: string }).host).sort()
		expect(hosts).toEqual(["w-1.example", "w-2.example"])
	})

	it("sorts sessions by last activity, newest first", async () => {
		ssh.exec.mockResolvedValue({
			stdout: listing(line("old", 1_700_000_000), line("new", 1_800_000_000), line("mid", 1_750_000_000)),
			stderr: "",
			code: 0,
		})
		const node = await probed(ws("w-1", "alpha"))
		expect(node.sessions.map((s) => s.sessionName)).toEqual(["new", "mid", "old"])
	})

	it("keeps the rest of the row", async () => {
		const node = await probed({ ...ws("w-1", "QA Test_1"), host: "h1.example", cpuMillicores: 1500 })
		expect(node.row).toMatchObject({ id: "w-1", name: "QA Test_1", sshAlias: "kimchi-qa-test-1", cpuMillicores: 1500 })
	})
})

describe("listedNodes names", () => {
	it.each([
		["two spaces", "a  b", "a b"],
		["a joined emoji", "dev \u{1F469}\u200D\u{1F4BB}", "dev \u{1F469}\u{1F4BB}"],
	])("cleans %s for display and keeps the server's own name", (_label, name, shown) => {
		expect(listedNodes([ws("w-1", name)])[0]?.row).toMatchObject({ name: shown, rawName: name })
	})

	it("keeps no raw name when nothing readable is left", () => {
		expect(listedNodes([ws("w-1", " \u200D ")])[0]?.row).toMatchObject({ name: "", rawName: undefined })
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
		await service.listWorkspaces()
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

	it("keeps the identity for a later service with the same key and endpoint", async () => {
		const credentials = (): BearerCredentials => ({ token: "tok-same" })
		const first = createRemoteWorkspaceService({ credentials, endpoint: "https://api.example.com", ssh })
		await first.listWorkspaces()
		const second = createRemoteWorkspaceService({ credentials, endpoint: "https://api.example.com", ssh })
		await expect(second.identity()).resolves.toEqual({ orgId: "org-1", userId: "user-1" })
		await second.listWorkspaces()
		expect(verifyApiKeyMock).toHaveBeenCalledTimes(1)
	})

	it("verifies again for a later service with another key", async () => {
		const endpoint = "https://api.example.com"
		await createRemoteWorkspaceService({ credentials: () => ({ token: "tok-a" }), endpoint, ssh }).identity()
		await createRemoteWorkspaceService({ credentials: () => ({ token: "tok-b" }), endpoint, ssh }).identity()
		expect(verifyApiKeyMock).toHaveBeenCalledTimes(2)
		expect(verifyApiKeyMock).toHaveBeenLastCalledWith({ token: "tok-b" }, { endpoint })
	})

	it("verifies again for a later service with another endpoint", async () => {
		const credentials = (): BearerCredentials => ({ token: "tok-same" })
		await createRemoteWorkspaceService({ credentials, endpoint: "https://api.example.com", ssh }).identity()
		await createRemoteWorkspaceService({ credentials, endpoint: undefined, ssh }).identity()
		expect(verifyApiKeyMock).toHaveBeenCalledTimes(2)
	})

	it("does not keep a failed verify for a later service", async () => {
		verifyApiKeyMock.mockRejectedValueOnce(new Error("offline"))
		const credentials = (): BearerCredentials => ({ token: "tok-same" })
		const endpoint = "https://api.example.com"
		await expect(createRemoteWorkspaceService({ credentials, endpoint, ssh }).identity()).rejects.toThrow("offline")
		await expect(createRemoteWorkspaceService({ credentials, endpoint, ssh }).identity()).resolves.toEqual({
			orgId: "org-1",
			userId: "user-1",
		})
		expect(verifyApiKeyMock).toHaveBeenCalledTimes(2)
	})

	it("lists with the cached ids and probes nothing", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha"), ws("w-2", "beta", "hibernated")])
		const { service } = makeService()
		const signal = new AbortController().signal

		const nodes = await service.listWorkspaces(signal)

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
		expect(nodes.find((n) => n.row.id === "w-1")?.pending).toBe(true)
		expect(nodes.find((n) => n.row.id === "w-2")?.pending).toBeUndefined()
		expect(createOrUpdateWorkspaceMock).not.toHaveBeenCalled()
		expect(authMock).not.toHaveBeenCalled()
		expect(probeAuthMock).not.toHaveBeenCalled()
		expect(ssh.exec).not.toHaveBeenCalled()
	})

	it("probes one workspace without waking it, with the given signal", async () => {
		ssh.exec.mockResolvedValue({ stdout: listing(line("v-1", 1_700_000_000)), stderr: "", code: 0 })
		const { service } = makeService()
		const signal = new AbortController().signal
		const [node] = listedNodes([ws("w-1", "alpha")])
		if (!node) throw new Error("no node")

		const settled = await service.probeWorkspace(node, signal)

		expect(settled.row.sessionCount).toBe(1)
		expect(settled.pending).toBeUndefined()
		const probeSignal = probeAuthMock.mock.calls[0]?.[2]?.signal
		expect(probeSignal).toBeInstanceOf(AbortSignal)
		expect(probeSignal).not.toBe(signal)
		expect(probeAuthMock).toHaveBeenCalledWith(
			"w-1",
			{ token: "tok-1" },
			{ endpoint: "https://api.example.com", signal: probeSignal },
		)
		expect(authMock).not.toHaveBeenCalled()
		expect(createOrUpdateWorkspaceMock).not.toHaveBeenCalled()
		expect(ssh.exec).toHaveBeenCalledTimes(1)
		expect(ssh.exec.mock.calls[0]?.[2]).toEqual({ timeoutMs: 8_000, signal: probeSignal })
	})

	it("hands the raw list to onListed", async () => {
		const list = [ws("w-1", "alpha")]
		listWorkspacesMock.mockResolvedValue(list)
		const onListed = vi.fn(async () => undefined)
		const { service } = makeService(onListed)
		await service.listWorkspaces()
		expect(onListed).toHaveBeenCalledWith(list)
	})

	it("does not wait for onListed", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		const onListed = vi.fn(() => new Promise<void>(() => {}))
		const { service } = makeService(onListed)
		await expect(service.listWorkspaces()).resolves.toHaveLength(1)
		expect(onListed).toHaveBeenCalledTimes(1)
	})

	it("still lists when onListed fails", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		const onListed = vi.fn(async () => {
			throw new Error("disk full")
		})
		const { service } = makeService(onListed)
		await expect(service.listWorkspaces()).resolves.toHaveLength(1)
		expect(onListed).toHaveBeenCalledTimes(1)
	})

	it("throws the list error as is, and does not call onListed", async () => {
		const error = new Error("500 down")
		listWorkspacesMock.mockRejectedValue(error)
		const onListed = vi.fn(async () => undefined)
		const { service } = makeService(onListed)
		await expect(service.listWorkspaces()).rejects.toBe(error)
		expect(onListed).not.toHaveBeenCalled()
	})

	it("reads the credentials again for every backend call", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		const { service, credentials } = makeService()
		const nodes = await service.listWorkspaces()
		const [node] = nodes
		if (!node) throw new Error("no node")
		await service.probeWorkspace(node)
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
			{ workspaceName: "alpha", host: "host.example", credentials: { token: "tok-1" } },
			stopCommand("s-1"),
			{ timeoutMs: 8_000, signal },
		)
		expect(authMock.mock.invocationCallOrder[0]).toBeLessThan(ssh.exec.mock.invocationCallOrder[0] ?? 0)
	})

	it("sends the server's own name back when it stops a session, and keeps the cleaned one for display", async () => {
		const { service } = makeService()
		await service.stopSession({ id: "w-1", name: "a b", rawName: "a  b", status: "active" }, "s-1")
		expect(authMock.mock.calls[0]?.[2]).toBe("a  b")
		expect(ssh.exec.mock.calls[0]?.[0]).toMatchObject({ workspaceName: "a b" })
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

describe("wakeWorkspace", () => {
	function wakeService(connect: typeof connectWorkspace) {
		const credentials = vi.fn((): BearerCredentials => ({ token: "tok-wake" }))
		return createRemoteWorkspaceService({ credentials, endpoint: "https://api.example.com", ssh, connect })
	}

	it("passes the id, name, credentials and signal to the wake", async () => {
		const connect = vi.fn<typeof connectWorkspace>().mockResolvedValue(CREDS)
		const signal = new AbortController().signal
		await expect(
			wakeService(connect).wakeWorkspace({ id: "w-1", name: "alpha", status: "hibernated" }, signal),
		).resolves.toBeUndefined()
		expect(connect).toHaveBeenCalledWith(
			{
				workspaceId: "w-1",
				workspaceName: "alpha",
				credentials: { token: "tok-wake" },
				endpoint: "https://api.example.com",
				signal,
			},
			expect.objectContaining({ onStep: expect.any(Function) }),
		)
		expect(ssh.exec).not.toHaveBeenCalled()
	})

	it("sends the server's own name back on a wake", async () => {
		const connect = vi.fn<typeof connectWorkspace>().mockResolvedValue(CREDS)
		await wakeService(connect).wakeWorkspace({ id: "w-1", name: "a b", rawName: "a  b", status: "hibernated" })
		expect(connect.mock.calls[0]?.[0]).toMatchObject({ workspaceName: "a  b" })
	})

	it("reports no connect steps", async () => {
		const connect = vi.fn(async (_input: Parameters<typeof connectWorkspace>[0], cb: ConnectCallbacks) => {
			cb.onStep("Authenticating")
			cb.onStepDone("Authenticated")
			cb.onNotice("warning", "ignored")
			return CREDS
		})
		await expect(
			wakeService(connect).wakeWorkspace({ id: "w-1", name: "alpha", status: "hibernated" }),
		).resolves.toBeUndefined()
	})

	it("rejects with the ConnectError of a failed wake", async () => {
		const error = new ConnectError("auth", "Authentication failed: 403")
		const connect = vi.fn<typeof connectWorkspace>().mockRejectedValue(error)
		await expect(wakeService(connect).wakeWorkspace({ id: "w-1", name: "alpha", status: "hibernated" })).rejects.toBe(
			error,
		)
	})

	it("rejects when aborted", async () => {
		const controller = new AbortController()
		const connect = vi.fn(
			(input: Parameters<typeof connectWorkspace>[0]) =>
				new Promise<WorkspaceCredentials>((_resolve, reject) => {
					input.signal?.addEventListener("abort", () => reject(input.signal?.reason))
				}),
		)
		const woken = wakeService(connect).wakeWorkspace(
			{ id: "w-1", name: "alpha", status: "hibernated" },
			controller.signal,
		)
		controller.abort()
		await expect(woken).rejects.toThrow()
	})

	it("uses the shared wake by default", async () => {
		const { service } = makeService()
		const failure = new Error("upsert failed")
		authMock.mockRejectedValue(failure)
		await expect(service.wakeWorkspace({ id: "w-1", name: "alpha", status: "hibernated" })).rejects.toThrow(
			ConnectError,
		)
		expect(authMock).toHaveBeenCalledWith("w-1", { token: "tok-1" }, "alpha", { endpoint: "https://api.example.com" })
	})
})
