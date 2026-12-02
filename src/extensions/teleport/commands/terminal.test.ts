import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const {
	authMock,
	getGitRemoteHostMock,
	readGitTokenMock,
	provisionGitCredentialMock,
	buildProxyCommandMock,
	listWorkspacesMock,
	verifyApiKeyMock,
	getTuiMock,
	getSideChatHostMock,
	missingHarnessMembersMock,
	waitReadyMock,
} = vi.hoisted(() => ({
	authMock: vi.fn(),
	getGitRemoteHostMock: vi.fn(),
	readGitTokenMock: vi.fn(),
	provisionGitCredentialMock: vi.fn(),
	buildProxyCommandMock: vi.fn(),
	listWorkspacesMock: vi.fn(),
	verifyApiKeyMock: vi.fn(),
	getTuiMock: vi.fn(),
	getSideChatHostMock: vi.fn(),
	missingHarnessMembersMock: vi.fn(() => [] as string[]),
	waitReadyMock: vi.fn(),
}))

vi.mock("../../../sandbox/cloud/auth.js", () => ({ authenticateWorkspace: authMock }))
vi.mock("../../../sandbox/cloud/readiness.js", () => ({ waitForWorkspaceReady: waitReadyMock }))
vi.mock("../../../sandbox/cloud/keys.js", () => ({ verifyApiKey: verifyApiKeyMock }))
vi.mock("../../../sandbox/cloud/workspaces.js", () => ({ listWorkspaces: listWorkspacesMock }))
vi.mock("../../../sandbox/git-credentials.js", () => ({ getGitRemoteHost: getGitRemoteHostMock }))
vi.mock("../../../config.js", () => ({ readGitToken: readGitTokenMock }))
vi.mock("../../../sandbox/worker/client.js", () => ({ WorkerClient: class {} }))
vi.mock("../provisioning/git-provision.js", () => ({
	provisionGitCredential: provisionGitCredentialMock,
}))
vi.mock("../../side-chat/harness.js", () => ({
	getSideChatHost: getSideChatHostMock,
	missingHarnessMembers: missingHarnessMembersMock,
}))
vi.mock("../provisioning/proxy-command.js", () => ({ buildProxyCommand: buildProxyCommandMock }))

import { RemoteAuthError } from "../../../sandbox/cloud/types.js"
import { createSideChatHost } from "../../__mocks__/side-chat-host.js"
import type { TeleportContext } from "../types.js"
import { TeleportRefusal } from "./errors.js"
import { runTerminal as runTerminalImpl } from "./terminal.js"

const runTerminal: typeof runTerminalImpl = (rawArgs, ctx, internals = {}) =>
	runTerminalImpl(rawArgs, ctx, { _getTui: getTuiMock, ...internals })

function makeLiveTui() {
	return { stop: vi.fn(), start: vi.fn(), renderNow: vi.fn() }
}

let liveTui: ReturnType<typeof makeLiveTui>

const CREDS = {
	connectToken: "tok-1",
	expiresAt: "2030-01-01T00:00:00Z",
	wsUrl: "wss://h.example",
	host: "h.example",
}

function makeUi(): ExtensionUIContext & {
	notify: ReturnType<typeof vi.fn>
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
		custom: vi.fn(async () => undefined),
		theme: {} as never,
		getAllThemes: vi.fn(() => []),
		getTheme: vi.fn(),
		setTheme: vi.fn(() => ({ success: true })),
		getToolsExpanded: vi.fn(() => false),
		setToolsExpanded: vi.fn(),
	} as unknown as ExtensionUIContext & {
		notify: ReturnType<typeof vi.fn>
		setStatus: ReturnType<typeof vi.fn>
	}
}

function makeCtx(over: Partial<TeleportContext> = {}): {
	ctx: TeleportContext
	ui: ReturnType<typeof makeUi>
} {
	const ui = makeUi()
	const ctx: TeleportContext = {
		credentials: { token: "test-key" },
		endpoint: "https://api.example.com",
		cwd: "/work/proj",
		ui,
		signal: undefined,
		mode: "tui",
		hasUI: true,
		...over,
	}
	return { ctx, ui }
}

beforeEach(() => {
	authMock.mockReset().mockResolvedValue(CREDS)
	getGitRemoteHostMock.mockReset().mockResolvedValue(undefined)
	readGitTokenMock.mockReset().mockReturnValue(undefined)
	provisionGitCredentialMock.mockReset().mockResolvedValue(undefined)
	buildProxyCommandMock.mockReset().mockReturnValue("kimchi --ssh-proxy %h")
	listWorkspacesMock.mockReset().mockResolvedValue([])
	verifyApiKeyMock.mockReset().mockResolvedValue("org-1")
	liveTui = makeLiveTui()
	getTuiMock.mockReset().mockReturnValue(liveTui)
	getSideChatHostMock.mockReset()
	missingHarnessMembersMock.mockReset().mockReturnValue([])
	waitReadyMock.mockReset().mockResolvedValue(undefined)
})

describe("runTerminal", () => {
	afterEach(() => vi.unstubAllEnvs())

	it("passes the session API key to SSH when startup has stripped the parent environment", async () => {
		vi.stubEnv("KIMCHI_API_KEY", undefined)
		const { ctx } = makeCtx({ credentials: { token: "captured-environment-key" } })
		const runChild = vi.fn().mockResolvedValue(0)
		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })
		expect(runChild).toHaveBeenCalledWith(
			expect.objectContaining({
				env: expect.objectContaining({ KIMCHI_API_KEY: "captured-environment-key" }),
			}),
		)
		expect(process.env.KIMCHI_API_KEY).toBeUndefined()
	})

	it("passes the SSO organization to SSH so the proxy looks up the workspace in the picked org", async () => {
		const { ctx } = makeCtx({ credentials: { token: "sso-tok", organizationId: "org-picked" } })
		const runChild = vi.fn().mockResolvedValue(0)
		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })
		expect(runChild.mock.calls[0][0].env).toMatchObject({
			KIMCHI_API_KEY: "sso-tok",
			KIMCHI_ORGANIZATION_ID: "org-picked",
		})
	})

	it("sends no organization to SSH for an API key", async () => {
		const { ctx } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)
		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })
		expect(runChild.mock.calls[0][0].env.KIMCHI_ORGANIZATION_ID).toBeUndefined()
	})

	it("builds the expected ssh argv and env, returning on exit 0", async () => {
		const { ctx } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

		expect(authMock).toHaveBeenCalledOnce()
		expect(authMock.mock.calls[0][0]).toBe("33333333-3333-4333-8333-333333333333")
		expect(runChild).toHaveBeenCalledOnce()
		const call = runChild.mock.calls[0][0]
		expect(call.cmd).toBe("ssh")
		expect(call.args).toEqual([
			"-o",
			"ProxyCommand=kimchi --ssh-proxy %h",
			"-o",
			"StrictHostKeyChecking=no",
			"-o",
			"UserKnownHostsFile=/dev/null",
			"-o",
			"LogLevel=ERROR",
			"sandbox@h.example",
		])
		expect(call.env.AUTH_TOKEN).toBeUndefined()
	})

	it("hands the live TUI to the terminal handoff", async () => {
		const { ctx } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

		expect(runChild.mock.calls[0][0].tui).toBe(liveTui)
	})

	it("refuses without a live TUI and does not authenticate or start ssh", async () => {
		getTuiMock.mockReturnValue(undefined)
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await expect(
			runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild }),
		).rejects.toBeInstanceOf(TeleportRefusal)
		expect(ui.notify).toHaveBeenCalledWith("/terminal needs the interactive terminal.", "error")
		expect(authMock).not.toHaveBeenCalled()
		expect(listWorkspacesMock).not.toHaveBeenCalled()
		expect(runChild).not.toHaveBeenCalled()
	})

	it.each([
		"rpc",
		"json",
		"print",
	] as const)("refuses in %s mode before looking for a TUI, even with an incompatible pi", async (mode) => {
		missingHarnessMembersMock.mockReturnValue(["InteractiveMode.init"])
		const { ctx, ui } = makeCtx({ mode })
		const runChild = vi.fn().mockResolvedValue(0)

		await expect(
			runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild }),
		).rejects.toBeInstanceOf(TeleportRefusal)
		expect(ui.notify).toHaveBeenCalledWith("/terminal needs the interactive terminal.", "error")
		expect(getTuiMock).not.toHaveBeenCalled()
		expect(authMock).not.toHaveBeenCalled()
		expect(runChild).not.toHaveBeenCalled()
	})

	it("does not give the agent turn's abort signal to the ssh handoff", async () => {
		const controller = new AbortController()
		const { ctx } = makeCtx({ signal: controller.signal })
		const runChild = vi.fn().mockResolvedValue(0)

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

		expect(runChild).toHaveBeenCalledOnce()
		expect(runChild.mock.calls[0][0]).not.toHaveProperty("signal")
	})

	it("reports a handoff that could not pause the screen as a failed ssh launch", async () => {
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn().mockRejectedValue(new Error("Could not pause the Kimchi screen: stop failed"))

		await expect(
			runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild }),
		).rejects.toBeInstanceOf(TeleportRefusal)
		expect(ui.notify).toHaveBeenCalledWith(
			"Failed to launch ssh: Could not pause the Kimchi screen: stop failed",
			"error",
		)
	})

	it("refuses with the empty-workspaces message when no arg and the account has no workspaces", async () => {
		listWorkspacesMock.mockResolvedValue([])
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await expect(runTerminal("", ctx, { _runChildWithTTYHandoff: runChild })).rejects.toBeInstanceOf(TeleportRefusal)
		expect(authMock).not.toHaveBeenCalled()
		expect(runChild).not.toHaveBeenCalled()
		expect(ui.notify).toHaveBeenCalledWith(expect.stringMatching(/no workspaces available/), "error")
	})

	it("refuses with a clear message on RemoteAuthError", async () => {
		authMock.mockRejectedValueOnce(new RemoteAuthError("bad key", 401))
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await expect(
			runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild }),
		).rejects.toBeInstanceOf(TeleportRefusal)
		expect(runChild).not.toHaveBeenCalled()
		expect(ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Authentication failed for 33333333-3333-4333-8333-333333333333"),
			"error",
		)
	})

	it("propagates git credentials on every invocation", async () => {
		getGitRemoteHostMock.mockResolvedValue("github.com")
		readGitTokenMock.mockReturnValue("ghp_cached")
		const { ctx } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

		expect(provisionGitCredentialMock).toHaveBeenCalledOnce()
		expect(provisionGitCredentialMock.mock.calls[0][1]).toMatchObject({
			gitHost: "github.com",
			gitToken: "ghp_cached",
		})

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })
		expect(provisionGitCredentialMock).toHaveBeenCalledTimes(2)
	})

	it("warns and proceeds when credential propagation fails", async () => {
		getGitRemoteHostMock.mockResolvedValue("github.com")
		readGitTokenMock.mockReturnValue("ghp_cached")
		provisionGitCredentialMock.mockRejectedValueOnce(new Error("cred boom"))
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

		expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("cred boom"), "warning")
		expect(runChild).toHaveBeenCalledOnce()
	})

	it("warns when ssh exits non-zero but does not throw", async () => {
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(42)

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

		expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("42"), "warning")
	})

	it("does not warn for the benign interactive-exit codes 130 (SIGINT) and 143 (SIGTERM)", async () => {
		for (const code of [130, 143]) {
			const { ctx, ui } = makeCtx()
			const runChild = vi.fn().mockResolvedValue(code)

			await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

			expect(ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("exited with code"), "warning")
		}
	})

	it("refuses when extra positional args are given", async () => {
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await expect(runTerminal("a b", ctx, { _runChildWithTTYHandoff: runChild })).rejects.toBeInstanceOf(TeleportRefusal)
		expect(authMock).not.toHaveBeenCalled()
		expect(ui.notify).toHaveBeenCalledWith(expect.stringMatching(/Usage: \/terminal/), "error")
	})

	it("refuses when no API key is configured", async () => {
		const { ctx, ui } = makeCtx({ credentials: { token: "" } })
		const runChild = vi.fn().mockResolvedValue(0)

		await expect(
			runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild }),
		).rejects.toBeInstanceOf(TeleportRefusal)
		expect(authMock).not.toHaveBeenCalled()
		expect(ui.notify).toHaveBeenCalledWith(
			"No credentials configured. Run `kimchi` and sign in (API key or SSO).",
			"error",
		)
	})
})

describe("TUI lookup through the side-chat host", () => {
	const ID = "33333333-3333-4333-8333-333333333333"

	it("hands the side-chat host's TUI to the terminal handoff", async () => {
		const { host } = createSideChatHost()
		getSideChatHostMock.mockReturnValue(host)
		const { ctx } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await runTerminalImpl(ID, ctx, { _runChildWithTTYHandoff: runChild })

		expect(runChild.mock.calls[0][0].tui).toBe(host.ui)
	})

	it("refuses when there is no side-chat host", async () => {
		getSideChatHostMock.mockReturnValue(undefined)
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await expect(runTerminalImpl(ID, ctx, { _runChildWithTTYHandoff: runChild })).rejects.toBeInstanceOf(
			TeleportRefusal,
		)
		expect(ui.notify).toHaveBeenCalledWith("/terminal needs the interactive terminal.", "error")
		expect(authMock).not.toHaveBeenCalled()
		expect(runChild).not.toHaveBeenCalled()
	})

	it("refuses with the build problem when the TUI is running but the side-chat harness is incompatible", async () => {
		getSideChatHostMock.mockReturnValue(undefined)
		missingHarnessMembersMock.mockReturnValue(["InteractiveMode.init", "TuiAltScreen.foo"])
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await expect(runTerminalImpl(ID, ctx, { _runChildWithTTYHandoff: runChild })).rejects.toBeInstanceOf(
			TeleportRefusal,
		)
		expect(ui.notify).toHaveBeenCalledWith(
			"/terminal cannot reach the Kimchi screen in this build (missing InteractiveMode.init, TuiAltScreen.foo). Update kimchi.",
			"error",
		)
		expect(authMock).not.toHaveBeenCalled()
		expect(listWorkspacesMock).not.toHaveBeenCalled()
		expect(runChild).not.toHaveBeenCalled()
	})
})

describe("waiting for a waking workspace", () => {
	const ID = "33333333-3333-4333-8333-333333333333"

	it("waits for the workspace after auth and before git setup and ssh", async () => {
		const order: string[] = []
		authMock.mockImplementation(async () => {
			order.push("auth")
			return CREDS
		})
		waitReadyMock.mockImplementation(async () => {
			order.push("ready")
		})
		getGitRemoteHostMock.mockResolvedValue("github.com")
		readGitTokenMock.mockReturnValue("ghp_x")
		provisionGitCredentialMock.mockImplementation(async () => {
			order.push("git")
		})
		const runChild = vi.fn(async () => {
			order.push("ssh")
			return 0
		})
		const controller = new AbortController()
		const { ctx } = makeCtx({ signal: controller.signal })

		await runTerminal(ID, ctx, { _runChildWithTTYHandoff: runChild })

		expect(order).toEqual(["auth", "ready", "git", "ssh"])
		expect(waitReadyMock).toHaveBeenCalledWith(
			expect.objectContaining({ wsUrl: CREDS.wsUrl, connectToken: CREDS.connectToken, signal: controller.signal }),
		)
	})

	it("shows the waiting status, then clears it before ssh", async () => {
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn(async () => {
			expect(ui.setStatus).toHaveBeenLastCalledWith("teleport", undefined)
			return 0
		})

		await runTerminal(ID, ctx, { _runChildWithTTYHandoff: runChild })

		expect(ui.setStatus).toHaveBeenCalledWith("teleport", "Waiting for the sandbox…")
		expect(runChild).toHaveBeenCalledOnce()
	})

	it("shows waking progress only while the probe fails", async () => {
		waitReadyMock.mockImplementation(async ({ onTick }) => {
			onTick({ elapsedMs: 0 })
			onTick({ elapsedMs: 3_400, lastError: "HTTP 503" })
		})
		const { ctx, ui } = makeCtx()

		await runTerminal(ID, ctx, { _runChildWithTTYHandoff: vi.fn().mockResolvedValue(0) })

		const texts = ui.setStatus.mock.calls.map((call) => call[1])
		expect(texts).toContain("Waking the sandbox… 3s")
		expect(texts.filter((text) => typeof text === "string" && text.startsWith("Waking"))).toHaveLength(1)
	})

	it("refuses and does not start ssh when the workspace never becomes ready", async () => {
		waitReadyMock.mockRejectedValue(new Error("Workspace did not become ready within 600s (last probe: HTTP 503)"))
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await expect(runTerminal(ID, ctx, { _runChildWithTTYHandoff: runChild })).rejects.toBeInstanceOf(TeleportRefusal)
		expect(ui.notify).toHaveBeenCalledWith(
			"Sandbox never became ready: Workspace did not become ready within 600s (last probe: HTTP 503)",
			"error",
		)
		expect(ui.setStatus).toHaveBeenLastCalledWith("teleport", undefined)
		expect(provisionGitCredentialMock).not.toHaveBeenCalled()
		expect(runChild).not.toHaveBeenCalled()
	})
})

describe("keeping ssh errors on screen", () => {
	it("holds the screen only for ssh's own failure code 255", async () => {
		const { ctx } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

		const { holdScreen } = runChild.mock.calls[0][0]
		expect(holdScreen(255)).toBe("ssh failed. Press any key to return to Kimchi.")
		for (const code of [0, 1, 2, 128, 130, 143]) expect(holdScreen(code)).toBeUndefined()
	})
})
