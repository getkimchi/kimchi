import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { beforeEach, describe, expect, it, vi } from "vitest"

const {
	authMock,
	verifyApiKeyMock,
	listWorkspacesMock,
	deleteWorkspaceMock,
	getQuotaUsageMock,
	createOrUpdateWorkspaceMock,
	listSessionsMock,
	deleteSessionMock,
	pickRemoteSessionsMock,
	runAttachSessionMock,
	runTerminalMock,
	runChildWithTTYHandoffMock,
	ensureIncludeDirectiveMock,
	syncSshConfigMock,
	runFirstWorkspaceSetupMock,
	getSideChatHostMock,
} = vi.hoisted(() => ({
	authMock: vi.fn(),
	verifyApiKeyMock: vi.fn(),
	listWorkspacesMock: vi.fn(),
	deleteWorkspaceMock: vi.fn(),
	getQuotaUsageMock: vi.fn(),
	createOrUpdateWorkspaceMock: vi.fn(),
	listSessionsMock: vi.fn(),
	deleteSessionMock: vi.fn(),
	pickRemoteSessionsMock: vi.fn(),
	runAttachSessionMock: vi.fn(),
	runTerminalMock: vi.fn(),
	runChildWithTTYHandoffMock: vi.fn(),
	ensureIncludeDirectiveMock: vi.fn(),
	syncSshConfigMock: vi.fn(),
	runFirstWorkspaceSetupMock: vi.fn(),
	getSideChatHostMock: vi.fn(),
}))

vi.mock("../../../sandbox/cloud/auth.js", () => ({
	authenticateWorkspace: authMock,
	authenticateWorkspaceProbe: authMock,
	createOrUpdateWorkspace: createOrUpdateWorkspaceMock,
}))
vi.mock("../../../sandbox/cloud/keys.js", () => ({ verifyApiKey: verifyApiKeyMock }))
vi.mock("../../../sandbox/cloud/quota.js", () => ({ getQuotaUsage: getQuotaUsageMock }))
vi.mock("../../../sandbox/cloud/workspaces.js", () => ({
	listWorkspaces: listWorkspacesMock,
	deleteWorkspace: deleteWorkspaceMock,
}))
vi.mock("../../../sandbox/worker/client.js", () => ({
	WorkerClient: class {
		creds: { connectToken: string }
		constructor(creds: { connectToken: string }) {
			this.creds = creds
		}
	},
}))
vi.mock("../../../sandbox/worker/sessions.js", () => ({
	listSessions: listSessionsMock,
	deleteSession: deleteSessionMock,
}))
vi.mock("../ui/remote-sessions-panel.js", () => ({ pickRemoteSessions: pickRemoteSessionsMock }))
vi.mock("./attach.js", () => ({ runAttachSession: runAttachSessionMock }))
vi.mock("./terminal.js", () => ({ runTerminal: runTerminalMock }))
vi.mock("../ui/tty-handoff.js", () => ({ runChildWithTTYHandoff: runChildWithTTYHandoffMock }))
vi.mock("../ssh-config/sync.js", () => ({
	ensureIncludeDirective: ensureIncludeDirectiveMock,
	syncSshConfig: syncSshConfigMock,
}))
vi.mock("../../../commands/first-workspace-setup.js", () => ({
	runFirstWorkspaceSetupInSessionDefault: runFirstWorkspaceSetupMock,
}))
vi.mock("../../side-chat/harness.js", () => ({
	getSideChatHost: getSideChatHostMock,
	missingHarnessMembers: () => [],
}))

import type { QuotaUsage, Workspace } from "../../../sandbox/cloud/types.js"
import type { Session } from "../../../sandbox/worker/types.js"
import type { TeleportContext } from "../types.js"
import type { RemoteWorkspaceNode } from "../ui/remote-sessions-panel.js"
import { TeleportRefusal } from "./errors.js"
import { buildPrototypeRemoteTree, buildTree, deriveStatus, runRemoteSessions, toRow } from "./remote-sessions.js"

const CREDS = {
	connectToken: "tok",
	expiresAt: "2030-01-01T00:00:00Z",
	wsUrl: "wss://host.example",
	host: "host.example",
}

function makeUi(): ExtensionUIContext & {
	notify: ReturnType<typeof vi.fn>
	confirm: ReturnType<typeof vi.fn>
	input: ReturnType<typeof vi.fn>
	select: ReturnType<typeof vi.fn>
	setStatus: ReturnType<typeof vi.fn>
} {
	return {
		notify: vi.fn(),
		setStatus: vi.fn(),
		setHeader: vi.fn(),
		setWidget: vi.fn(),
		setTitle: vi.fn(),
		setEditorText: vi.fn(),
		setWorkingMessage: vi.fn(),
		setWorkingVisible: vi.fn(),
		setWorkingIndicator: vi.fn(),
		setHiddenThinkingLabel: vi.fn(),
		setFooter: vi.fn(),
		setEditorComponent: vi.fn(),
		getEditorComponent: vi.fn(),
		getEditorText: vi.fn(),
		pasteToEditor: vi.fn(),
		select: vi.fn(),
		confirm: vi.fn(),
		input: vi.fn(),
		editor: vi.fn(),
		onTerminalInput: vi.fn(() => vi.fn()),
		addAutocompleteProvider: vi.fn(),
		custom: vi.fn(),
		theme: {} as never,
		getAllThemes: vi.fn(() => []),
		getTheme: vi.fn(),
		setTheme: vi.fn(() => ({ success: true })),
		getToolsExpanded: vi.fn(() => false),
		setToolsExpanded: vi.fn(),
	} as unknown as ExtensionUIContext & {
		notify: ReturnType<typeof vi.fn>
		confirm: ReturnType<typeof vi.fn>
		input: ReturnType<typeof vi.fn>
		select: ReturnType<typeof vi.fn>
		setStatus: ReturnType<typeof vi.fn>
	}
}

function makeCtx(over: Partial<TeleportContext> = {}): { ctx: TeleportContext; ui: ReturnType<typeof makeUi> } {
	const ui = makeUi()
	const ctx: TeleportContext = {
		credentials: { token: "test-key" },
		endpoint: "https://api.example.com",
		cwd: "/work/proj",
		ui,
		signal: undefined,
		mode: "tui",
		...over,
	}
	return { ctx, ui }
}

function ws(id: string, name: string): Workspace {
	return {
		id,
		name,
		createdAt: new Date("2026-01-01T00:00:00Z"),
		lastActivityAt: new Date("2026-01-01T00:00:00Z"),
		status: "active",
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

function workspaceNode(over: Partial<RemoteWorkspaceNode> = {}): RemoteWorkspaceNode {
	return {
		row: {
			id: "w-1",
			name: "alpha",
			status: "active",
			sessionCount: 1,
			...over.row,
		},
		sessions: over.sessions ?? [],
		unreachable: over.unreachable ?? false,
	}
}

beforeEach(() => {
	authMock.mockReset().mockResolvedValue(CREDS)
	verifyApiKeyMock.mockReset().mockResolvedValue({ organizationId: "org-1", userId: "user-1" })
	listWorkspacesMock.mockReset().mockResolvedValue([])
	deleteWorkspaceMock.mockReset().mockResolvedValue(undefined)
	getQuotaUsageMock.mockReset().mockResolvedValue(undefined)
	createOrUpdateWorkspaceMock.mockReset().mockResolvedValue({ uri: "u", description: "d" })
	listSessionsMock.mockReset().mockResolvedValue([])
	deleteSessionMock.mockReset().mockResolvedValue(undefined)
	pickRemoteSessionsMock.mockReset().mockResolvedValue(undefined)
	runAttachSessionMock.mockReset().mockResolvedValue(undefined)
	runTerminalMock.mockReset().mockResolvedValue(undefined)
	runChildWithTTYHandoffMock.mockReset().mockResolvedValue(0)
	ensureIncludeDirectiveMock.mockReset().mockResolvedValue(undefined)
	syncSshConfigMock.mockReset().mockResolvedValue(undefined)
	runFirstWorkspaceSetupMock.mockReset().mockResolvedValue(undefined)
	getSideChatHostMock.mockReset().mockReturnValue({
		ui: { stop: vi.fn(), start: vi.fn(), renderNow: vi.fn() },
	})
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

describe("buildPrototypeRemoteTree", () => {
	it("attaches mock sessions under prototype workspaces for the /remote demo", () => {
		const nodes = buildPrototypeRemoteTree(new Date("2026-05-17T12:00:00Z"))
		expect(nodes.map((node) => node.row.name)).toEqual(["storefront-redesign"])
		expect(nodes[0]?.row.sessionCount).toBe(3)
		expect(nodes[0]?.sessions.map((session) => session.sessionName)).toEqual([
			"Fix flaky checkout tests",
			"Investigate bundle size",
			"Read dependency audit",
		])
		expect(nodes[0]?.sessions[0]?.status).toBe("active")
	})
})

describe("buildTree", () => {
	it("counts visible sessions and nests them under their workspace", async () => {
		listSessionsMock.mockResolvedValue([
			session({ name: "v-1", agentMode: "PTY" }),
			session({ name: "rpc", agentMode: "RPC" }), // filtered out
		])
		const { ctx } = makeCtx()
		const nodes = await buildTree([ws("w-1", "alpha")], ctx)
		expect(nodes).toHaveLength(1)
		expect(nodes[0]?.unreachable).toBe(false)
		expect(nodes[0]?.row.sessionCount).toBe(1)
		expect(nodes[0]?.sessions.map((s) => s.sessionName)).toEqual(["v-1"])
	})

	it("marks an active workspace unreachable when listing sessions fails", async () => {
		authMock.mockImplementation(async (id: string) => {
			if (id === "w-2") throw new Error("nope")
			return CREDS
		})
		const { ctx } = makeCtx()
		const nodes = await buildTree([ws("w-1", "alpha"), ws("w-2", "beta")], ctx)
		const beta = nodes.find((n) => n.row.id === "w-2")
		expect(beta?.unreachable).toBe(true)
		expect(beta?.row.sessionCount).toBe("?")
		expect(beta?.sessions).toEqual([])
	})

	it("keeps hibernated (idle) workspaces as idle when the probe fails", async () => {
		authMock.mockRejectedValue(new Error("worker asleep"))
		const { ctx } = makeCtx()
		const hibernated = { ...ws("w-hib", "storefront"), status: "idle" as const }
		const nodes = await buildTree([hibernated], ctx)
		expect(nodes[0]?.unreachable).toBe(false)
		expect(nodes[0]?.row.status).toBe("idle")
		expect(nodes[0]?.row.sessionCount).toBe(0)
		expect(nodes[0]?.sessions).toEqual([])
	})

	it("disambiguates workspace display names with an id-based suffix on name collisions", async () => {
		const { ctx } = makeCtx()
		const nodes = await buildTree(
			[
				ws("23d3a753-d949-47fb-9ecf-b237256f9f54", "gemini-check"),
				ws("ac0ca279-247b-4107-b553-7662e1725f5e", "gemini-check"),
			],
			ctx,
		)
		expect(nodes[0]?.row.displayName).toBe("gemini-check-23d3a753")
		expect(nodes[1]?.row.displayName).toBe("gemini-check-ac0ca279")
	})

	it("keeps the raw name when workspace names are unique", async () => {
		const { ctx } = makeCtx()
		const nodes = await buildTree([ws("w-1", "alpha"), ws("w-2", "beta")], ctx)
		expect(nodes[0]?.row.displayName).toBe("alpha")
		expect(nodes[1]?.row.displayName).toBe("beta")
	})

	it("attaches resource request fields to workspace rows", async () => {
		const { ctx } = makeCtx()
		const nodes = await buildTree(
			[{ ...ws("w-1", "alpha"), cpuMillicores: 1500, ramBytes: 6442450944, pvcSizeBytes: 21474836480 }],
			ctx,
		)
		expect(nodes[0]?.row).toMatchObject({
			cpuMillicores: 1500,
			ramBytes: 6442450944,
			pvcSizeBytes: 21474836480,
		})
	})

	it("leaves resource fields undefined on workspace rows when the server omits them", async () => {
		const { ctx } = makeCtx()
		const nodes = await buildTree([ws("w-1", "alpha")], ctx)
		expect(nodes[0]?.row.cpuMillicores).toBeUndefined()
		expect(nodes[0]?.row.ramBytes).toBeUndefined()
		expect(nodes[0]?.row.pvcSizeBytes).toBeUndefined()
	})
})

describe("runRemoteSessions", () => {
	it("refuses without an API key", async () => {
		const { ctx } = makeCtx({ credentials: { token: "" } })
		await expect(runRemoteSessions("", ctx)).rejects.toBeInstanceOf(TeleportRefusal)
	})

	it("refuses when API key verification fails", async () => {
		verifyApiKeyMock.mockRejectedValue(new Error("bad key"))
		const { ctx } = makeCtx()
		await expect(runRemoteSessions("", ctx)).rejects.toBeInstanceOf(TeleportRefusal)
	})

	it("syncs ssh config and returns when the picker is dismissed", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock.mockResolvedValue(undefined)
		const { ctx } = makeCtx()
		await runRemoteSessions("", ctx)
		expect(ensureIncludeDirectiveMock).toHaveBeenCalled()
		expect(syncSshConfigMock).toHaveBeenCalled()
	})

	it("opens the SSH terminal on action='open-terminal' and returns", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock.mockResolvedValue({ action: "open-terminal", node: workspaceNode() })
		const { ctx } = makeCtx()
		await runRemoteSessions("", ctx)
		expect(runTerminalMock).toHaveBeenCalledWith("w-1", ctx)
		expect(pickRemoteSessionsMock).toHaveBeenCalledTimes(1)
	})

	it("opens a prototype SSH-like bash shell when Enter opens a workspace", async () => {
		const prefs = process.env.KIMCHI_REMOTE_PROTOTYPE_PREFS
		const account = process.env.KIMCHI_REMOTE_PROTOTYPE_ACCOUNT
		const dir = mkdtempSync(join(tmpdir(), "remote-ssh-"))
		const accountFile = join(dir, "account.json")
		writeFileSync(accountFile, `${JSON.stringify({ workspaces: "one" })}\n`)
		process.env.KIMCHI_REMOTE_PROTOTYPE_PREFS = join(dir, "prefs.json")
		process.env.KIMCHI_REMOTE_PROTOTYPE_ACCOUNT = accountFile
		try {
			pickRemoteSessionsMock.mockResolvedValue({
				action: "open-terminal",
				node: workspaceNode({ row: { id: "proto-alpha", name: "alpha", status: "active", sessionCount: 1 } }),
			})
			const { ctx } = makeCtx()
			await runRemoteSessions("", ctx)
			expect(runChildWithTTYHandoffMock).toHaveBeenCalledWith(
				expect.objectContaining({
					cmd: "bash",
					args: expect.arrayContaining(["-i"]),
					tui: expect.objectContaining({ stop: expect.any(Function), start: expect.any(Function) }),
				}),
			)
			expect(runTerminalMock).not.toHaveBeenCalled()
		} finally {
			rmSync(dir, { recursive: true, force: true })
			if (prefs === undefined) delete process.env.KIMCHI_REMOTE_PROTOTYPE_PREFS
			else process.env.KIMCHI_REMOTE_PROTOTYPE_PREFS = prefs
			if (account === undefined) delete process.env.KIMCHI_REMOTE_PROTOTYPE_ACCOUNT
			else process.env.KIMCHI_REMOTE_PROTOTYPE_ACCOUNT = account
		}
	})

	it("attaches the kimchi PTY on action='open-session' and returns", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		pickRemoteSessionsMock.mockResolvedValue({
			action: "open-session",
			node: { workspaceId: "w-1", workspaceName: "alpha", sessionName: "s-1", status: "active", clientConnected: true },
		})
		const { ctx } = makeCtx()
		await runRemoteSessions("", ctx)
		expect(runAttachSessionMock).toHaveBeenCalledWith(
			{ workspaceId: "w-1", sessionName: "s-1", workspaceName: "alpha" },
			ctx,
		)
	})

	it("skips the empty panel and points at the console when there are no workspaces", async () => {
		listWorkspacesMock.mockResolvedValue([])
		const { ctx, ui } = makeCtx()
		await runRemoteSessions("", ctx)
		expect(ui.notify).toHaveBeenCalledWith(
			"Create a workspace in the Kimchi console, then reopen /remote-workspaces.",
			"info",
		)
		expect(pickRemoteSessionsMock).not.toHaveBeenCalled()
		expect(runFirstWorkspaceSetupMock).not.toHaveBeenCalled()
	})

	it("opens creation immediately on the prototype host when the account has no workspaces", async () => {
		const prefs = process.env.KIMCHI_REMOTE_PROTOTYPE_PREFS
		const account = process.env.KIMCHI_REMOTE_PROTOTYPE_ACCOUNT
		const dir = mkdtempSync(join(tmpdir(), "remote-empty-"))
		const accountFile = join(dir, "account.json")
		writeFileSync(accountFile, `${JSON.stringify({ workspaces: "none" })}\n`)
		process.env.KIMCHI_REMOTE_PROTOTYPE_PREFS = join(dir, "prefs.json")
		process.env.KIMCHI_REMOTE_PROTOTYPE_ACCOUNT = accountFile
		try {
			runFirstWorkspaceSetupMock.mockResolvedValue({
				workspaceName: "demo",
				templateName: "kimchi-default",
				cloned: false,
				entry: "kimchi",
			})
			const { ctx } = makeCtx()
			await runRemoteSessions("", ctx)
			expect(runFirstWorkspaceSetupMock).toHaveBeenCalledWith({ cwd: ctx.cwd, ui: ctx.ui })
			expect(pickRemoteSessionsMock).not.toHaveBeenCalled()
			const { readRemoteWorkspacePresentation } = await import("../../remote-workspace-prototype-context.js")
			expect(readRemoteWorkspacePresentation()?.workspaceName).toBe("demo")
		} finally {
			const { clearRemoteWorkspacePresentation } = await import("../../remote-workspace-prototype-context.js")
			clearRemoteWorkspacePresentation()
			rmSync(dir, { recursive: true, force: true })
			if (prefs === undefined) delete process.env.KIMCHI_REMOTE_PROTOTYPE_PREFS
			else process.env.KIMCHI_REMOTE_PROTOTYPE_PREFS = prefs
			if (account === undefined) delete process.env.KIMCHI_REMOTE_PROTOTYPE_ACCOUNT
			else process.env.KIMCHI_REMOTE_PROTOTYPE_ACCOUNT = account
		}
	})

	it("passes quota usage into the picker alongside the workspace tree", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		const quota: QuotaUsage = {
			userUsage: {
				currentSandboxes: 1,
				maxSandboxes: 5,
				currentCpuMillicores: 1500,
				maxCpuMillicores: 16000,
				currentRamBytes: 6442450944,
				maxRamBytes: 17179869184,
			},
		}
		getQuotaUsageMock.mockResolvedValue(quota)
		pickRemoteSessionsMock.mockResolvedValue(undefined)
		const { ctx } = makeCtx()
		await runRemoteSessions("", ctx)
		const quotaArg = pickRemoteSessionsMock.mock.calls[0][2]
		await expect(quotaArg).resolves.toBe(quota)
		expect(getQuotaUsageMock).toHaveBeenCalledWith(
			ctx.credentials,
			expect.objectContaining({ endpoint: ctx.endpoint, orgId: "org-1" }),
		)
		// The cached ids are also shared with the refresh loop's list call so
		// listWorkspaces skips its own duplicate verifyKey round-trip.
		expect(listWorkspacesMock).toHaveBeenCalledWith(
			ctx.credentials,
			expect.objectContaining({ orgId: "org-1", userId: "user-1" }),
		)
	})

	it("still opens the picker when the quota fetch fails (summary omitted)", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		getQuotaUsageMock.mockRejectedValue(new Error("quota down"))
		pickRemoteSessionsMock.mockResolvedValue(undefined)
		const { ctx } = makeCtx()
		await expect(runRemoteSessions("", ctx)).resolves.toBeUndefined()
		const quotaArg = pickRemoteSessionsMock.mock.calls[0][2]
		await expect(quotaArg).resolves.toBeUndefined()
	})

	it("opens the picker without waiting for a slow quota fetch", async () => {
		listWorkspacesMock.mockResolvedValue([ws("w-1", "alpha")])
		getQuotaUsageMock.mockReturnValue(new Promise(() => {})) // never settles
		pickRemoteSessionsMock.mockResolvedValue(undefined)
		const { ctx } = makeCtx()
		await runRemoteSessions("", ctx)
		expect(pickRemoteSessionsMock).toHaveBeenCalledTimes(1)
	})
})
