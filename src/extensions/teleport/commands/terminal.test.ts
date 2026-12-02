import { stripVTControlCharacters } from "node:util"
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
import { createCommandContext, sendTerminalInput } from "../../__mocks__/context.js"
import { createSideChatHost } from "../../__mocks__/side-chat-host.js"
import { testTheme } from "../../__mocks__/theme.js"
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

function makeCtx(over: Partial<TeleportContext> = {}) {
	const host = createCommandContext()
	const ctx: TeleportContext = {
		credentials: { token: "test-key" },
		endpoint: "https://api.example.com",
		cwd: "/work/proj",
		ui: host.ui,
		signal: undefined,
		mode: "tui",
		hasUI: true,
		...over,
	}
	return { ctx, ui: vi.mocked(host.ui), press: (data: string) => sendTerminalInput(host, data) }
}

const PROGRESS_KEY = "kimchi-terminal-progress"

type Ui = ReturnType<typeof makeCtx>["ui"]

/** Text of the /terminal progress row, or undefined while no row is mounted. */
function progressText(ui: Ui): string | undefined {
	const calls = ui.setWidget.mock.calls.filter(([key]) => key === PROGRESS_KEY)
	const factory = calls.at(-1)?.[1]
	if (typeof factory !== "function") return undefined
	const row = factory({ requestRender: vi.fn() } as never, testTheme) as { render(width: number): string[] }
	// slice(2) drops the spinner frame and its space.
	return stripVTControlCharacters(row.render(200).join("")).slice(2)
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
		const { ctx } = makeCtx()

		await runTerminal(ID, ctx, { _runChildWithTTYHandoff: runChild })

		expect(order).toEqual(["auth", "ready", "git", "ssh"])
		expect(waitReadyMock).toHaveBeenCalledWith(
			expect.objectContaining({ wsUrl: CREDS.wsUrl, connectToken: CREDS.connectToken }),
		)
	})

	it("does not give the agent turn's abort signal to the wait or the git setup", async () => {
		getGitRemoteHostMock.mockResolvedValue("github.com")
		readGitTokenMock.mockReturnValue("ghp_x")
		const controller = new AbortController()
		const { ctx } = makeCtx({ signal: controller.signal })

		await runTerminal(ID, ctx, { _runChildWithTTYHandoff: vi.fn().mockResolvedValue(0) })

		expect(waitReadyMock.mock.calls[0][0].signal).not.toBe(controller.signal)
		expect(provisionGitCredentialMock.mock.calls[0]).toHaveLength(2)
	})

	it("keeps going to ssh when the agent turn is cancelled during the wait", async () => {
		const controller = new AbortController()
		// Like the real wait: it rejects once a signal it was given aborts.
		waitReadyMock.mockImplementation(async ({ signal }: { signal?: AbortSignal }) => {
			controller.abort()
			if (signal?.aborted) throw new Error("Aborted while waiting for workspace to become ready")
		})
		const { ctx, ui } = makeCtx({ signal: controller.signal })
		const runChild = vi.fn().mockResolvedValue(0)

		await runTerminal(ID, ctx, { _runChildWithTTYHandoff: runChild })

		expect(runChild).toHaveBeenCalledOnce()
		expect(ui.notify).not.toHaveBeenCalledWith(expect.anything(), "error")
	})

	it("shows each step in a progress row, then removes the row before ssh", async () => {
		const seen: (string | undefined)[] = []
		getGitRemoteHostMock.mockResolvedValue("github.com")
		readGitTokenMock.mockReturnValue("ghp_x")
		const { ctx, ui } = makeCtx()
		authMock.mockImplementation(async () => {
			seen.push(progressText(ui))
			return CREDS
		})
		waitReadyMock.mockImplementation(async () => {
			seen.push(progressText(ui))
		})
		provisionGitCredentialMock.mockImplementation(async () => {
			seen.push(progressText(ui))
		})
		const runChild = vi.fn(async () => {
			seen.push(progressText(ui))
			return 0
		})

		await runTerminal(ID, ctx, { _runChildWithTTYHandoff: runChild })

		expect(seen).toEqual([
			"Authenticating…",
			"Waiting for the sandbox… · Esc to cancel",
			"Setting up git credentials…",
			undefined,
		])
		expect(ui.setWidget).toHaveBeenLastCalledWith(PROGRESS_KEY, undefined, { placement: "aboveEditor" })
	})

	it("skips the git step in the progress row when there is no saved token", async () => {
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn(async () => 0)

		await runTerminal(ID, ctx, { _runChildWithTTYHandoff: runChild })

		const factories = ui.setWidget.mock.calls.filter(([key, factory]) => key === PROGRESS_KEY && factory)
		expect(factories).toHaveLength(1)
		expect(provisionGitCredentialMock).not.toHaveBeenCalled()
	})

	it("shows waking progress only while the probe fails", async () => {
		const seen: (string | undefined)[] = []
		const { ctx, ui } = makeCtx()
		waitReadyMock.mockImplementation(async ({ onTick }) => {
			onTick({ elapsedMs: 0 })
			seen.push(progressText(ui))
			onTick({ elapsedMs: 3_400, lastError: "HTTP 503" })
			seen.push(progressText(ui))
		})

		await runTerminal(ID, ctx, { _runChildWithTTYHandoff: vi.fn().mockResolvedValue(0) })

		expect(seen).toEqual(["Waiting for the sandbox… · Esc to cancel", "Waking the sandbox… 3s · Esc to cancel"])
	})

	it("removes the progress row when authentication fails", async () => {
		authMock.mockRejectedValue(new Error("denied"))
		const { ctx, ui } = makeCtx()

		await expect(runTerminal(ID, ctx, { _runChildWithTTYHandoff: vi.fn() })).rejects.toBeInstanceOf(TeleportRefusal)

		expect(progressText(ui)).toBeUndefined()
	})

	it("removes the progress row when git setup fails, and still starts ssh", async () => {
		getGitRemoteHostMock.mockResolvedValue("github.com")
		readGitTokenMock.mockReturnValue("ghp_x")
		provisionGitCredentialMock.mockRejectedValue(new Error("cred boom"))
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn(async () => {
			expect(progressText(ui)).toBeUndefined()
			return 0
		})

		await runTerminal(ID, ctx, { _runChildWithTTYHandoff: runChild })

		expect(runChild).toHaveBeenCalledOnce()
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
		expect(progressText(ui)).toBeUndefined()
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
		expect(holdScreen(255)).toBe("ssh exited with code 255. Press any key to return to Kimchi.")
		for (const code of [0, 1, 2, 128, 130, 143]) expect(holdScreen(code)).toBeUndefined()
	})
})

describe("one /terminal at a time", () => {
	const ID = "33333333-3333-4333-8333-333333333333"

	it("refuses a second /terminal while the first waits for the workspace", async () => {
		let wake!: () => void
		waitReadyMock.mockImplementationOnce(() => new Promise<void>((resolve) => (wake = resolve)))
		const first = makeCtx()
		const firstChild = vi.fn().mockResolvedValue(0)
		const firstRun = runTerminal(ID, first.ctx, { _runChildWithTTYHandoff: firstChild })
		await vi.waitFor(() => expect(waitReadyMock).toHaveBeenCalledOnce())

		const second = makeCtx()
		const secondChild = vi.fn().mockResolvedValue(0)
		await expect(runTerminal(ID, second.ctx, { _runChildWithTTYHandoff: secondChild })).rejects.toBeInstanceOf(
			TeleportRefusal,
		)
		expect(second.ui.notify).toHaveBeenCalledWith("/terminal is already open or starting.", "error")
		expect(authMock).toHaveBeenCalledOnce()
		expect(secondChild).not.toHaveBeenCalled()

		wake()
		await firstRun
		expect(firstChild).toHaveBeenCalledOnce()
	})

	it("refuses a second /terminal while ssh runs", async () => {
		let exit!: (code: number) => void
		const firstChild = vi.fn(() => new Promise<number>((resolve) => (exit = resolve)))
		const firstRun = runTerminal(ID, makeCtx().ctx, { _runChildWithTTYHandoff: firstChild })
		await vi.waitFor(() => expect(firstChild).toHaveBeenCalledOnce())

		const second = makeCtx()
		await expect(runTerminal(ID, second.ctx, { _runChildWithTTYHandoff: vi.fn() })).rejects.toBeInstanceOf(
			TeleportRefusal,
		)
		expect(second.ui.notify).toHaveBeenCalledWith("/terminal is already open or starting.", "error")

		exit(0)
		await firstRun
	})

	it.each([
		["ssh exits", () => vi.fn().mockResolvedValue(0)],
		["ssh fails to launch", () => vi.fn().mockRejectedValue(new Error("spawn failed"))],
	])("allows a new /terminal after %s", async (_name, makeChild) => {
		await runTerminal(ID, makeCtx().ctx, { _runChildWithTTYHandoff: makeChild() }).catch(() => undefined)

		const runChild = vi.fn().mockResolvedValue(0)
		await runTerminal(ID, makeCtx().ctx, { _runChildWithTTYHandoff: runChild })

		expect(runChild).toHaveBeenCalledOnce()
	})

	it("allows a new /terminal after the workspace never becomes ready", async () => {
		waitReadyMock.mockRejectedValueOnce(new Error("timed out"))
		await expect(runTerminal(ID, makeCtx().ctx, { _runChildWithTTYHandoff: vi.fn() })).rejects.toBeInstanceOf(
			TeleportRefusal,
		)

		const runChild = vi.fn().mockResolvedValue(0)
		await runTerminal(ID, makeCtx().ctx, { _runChildWithTTYHandoff: runChild })

		expect(runChild).toHaveBeenCalledOnce()
	})

	it("does not block a later /terminal after a refusal before it started", async () => {
		await expect(runTerminal("a b", makeCtx().ctx)).rejects.toBeInstanceOf(TeleportRefusal)
		await expect(runTerminal(ID, makeCtx({ mode: "rpc" }).ctx)).rejects.toBeInstanceOf(TeleportRefusal)

		const runChild = vi.fn().mockResolvedValue(0)
		await runTerminal(ID, makeCtx().ctx, { _runChildWithTTYHandoff: runChild })

		expect(runChild).toHaveBeenCalledOnce()
	})
})

describe("cancelling the wait for a waking workspace", () => {
	const ID = "33333333-3333-4333-8333-333333333333"
	const ESC = "\x1b"
	const CTRL_C = "\x03"

	// Like the real wait: it runs until its signal aborts, then rejects.
	function waitUntilAborted() {
		waitReadyMock.mockImplementation(
			({ signal }: { signal: AbortSignal }) =>
				new Promise<void>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("Aborted while waiting for workspace")))
				}),
		)
	}

	it.each([
		["Esc", ESC],
		["Ctrl-C", CTRL_C],
	])("cancels /terminal on %s, without git setup or ssh", async (_name, key) => {
		waitUntilAborted()
		getGitRemoteHostMock.mockResolvedValue("github.com")
		readGitTokenMock.mockReturnValue("ghp_x")
		const { ctx, ui, press } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)
		const run = runTerminal(ID, ctx, { _runChildWithTTYHandoff: runChild })
		await vi.waitFor(() => expect(waitReadyMock).toHaveBeenCalledOnce())

		press(key)

		await expect(run).resolves.toBeUndefined()
		expect(ui.notify).toHaveBeenCalledWith("/terminal cancelled.", "info")
		expect(ui.notify).not.toHaveBeenCalledWith(expect.anything(), "error")
		expect(progressText(ui)).toBeUndefined()
		expect(provisionGitCredentialMock).not.toHaveBeenCalled()
		expect(runChild).not.toHaveBeenCalled()
	})

	it("consumes only the cancel keys and lets other input through", async () => {
		let handler!: Parameters<typeof ctx.ui.onTerminalInput>[0]
		waitReadyMock.mockImplementation(async () => {
			handler = ui.onTerminalInput.mock.calls[0][0]
		})
		const { ctx, ui } = makeCtx()

		await runTerminal(ID, ctx, { _runChildWithTTYHandoff: vi.fn().mockResolvedValue(0) })

		for (const data of ["a", "\r", "\x1b[A"]) expect(handler(data)).toBeUndefined()
		// Kitty keyboard protocol release event for Esc.
		expect(handler("\x1b[27;1:3u")).toBeUndefined()
		expect(handler(ESC)).toEqual({ consume: true })
	})

	it("ignores a cancel key that arrives after the wait", async () => {
		const { ctx, ui, press } = makeCtx()
		const runChild = vi.fn(async () => {
			press(ESC)
			return 0
		})

		await runTerminal(ID, ctx, { _runChildWithTTYHandoff: runChild })

		expect(runChild).toHaveBeenCalledOnce()
		expect(ui.notify).not.toHaveBeenCalledWith("/terminal cancelled.", "info")
	})

	it.each([
		["the workspace is ready", () => waitReadyMock.mockResolvedValue(undefined), (_press: (d: string) => void) => {}],
		["the wait fails", () => waitReadyMock.mockRejectedValue(new Error("timed out")), () => {}],
		["the user cancels", waitUntilAborted, (press: (d: string) => void) => press(ESC)],
	])("stops listening for keys when %s", async (_name, setup, act) => {
		setup()
		const { ctx, ui, press } = makeCtx()
		const subscribe = ui.onTerminalInput.getMockImplementation()
		const unsubscribe = vi.fn()
		ui.onTerminalInput.mockImplementation((handler) => {
			const off = subscribe?.(handler)
			return () => {
				unsubscribe()
				off?.()
			}
		})
		const run = runTerminal(ID, ctx, { _runChildWithTTYHandoff: vi.fn().mockResolvedValue(0) }).catch(() => undefined)
		await vi.waitFor(() => expect(waitReadyMock).toHaveBeenCalledOnce())
		act(press)
		await run

		expect(ui.onTerminalInput).toHaveBeenCalledOnce()
		expect(unsubscribe).toHaveBeenCalledOnce()
	})

	it("does not listen for keys before the wait starts", async () => {
		authMock.mockRejectedValue(new Error("denied"))
		const { ctx, ui } = makeCtx()

		await expect(runTerminal(ID, ctx, { _runChildWithTTYHandoff: vi.fn() })).rejects.toBeInstanceOf(TeleportRefusal)

		expect(ui.onTerminalInput).not.toHaveBeenCalled()
	})

	it("allows a new /terminal after a cancel", async () => {
		waitUntilAborted()
		const first = makeCtx()
		const run = runTerminal(ID, first.ctx, { _runChildWithTTYHandoff: vi.fn() })
		await vi.waitFor(() => expect(waitReadyMock).toHaveBeenCalledOnce())
		first.press(ESC)
		await run

		waitReadyMock.mockResolvedValue(undefined)
		const runChild = vi.fn().mockResolvedValue(0)
		await runTerminal(ID, makeCtx().ctx, { _runChildWithTTYHandoff: runChild })

		expect(runChild).toHaveBeenCalledOnce()
	})
})
