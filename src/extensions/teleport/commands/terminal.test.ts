import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const {
	authMock,
	waitReadyMock,
	progressMock,
	progressController,
	getGitRemoteHostMock,
	readGitTokenMock,
	provisionGitCredentialMock,
	buildProxyCommandMock,
	listWorkspacesMock,
	verifyApiKeyMock,
	getSideChatHostMock,
	missingHarnessMembersMock,
} = vi.hoisted(() => ({
	authMock: vi.fn(),
	waitReadyMock: vi.fn(),
	progressMock: vi.fn(),
	progressController: { step: vi.fn(), complete: vi.fn(), stop: vi.fn() },
	getGitRemoteHostMock: vi.fn(),
	readGitTokenMock: vi.fn(),
	provisionGitCredentialMock: vi.fn(),
	buildProxyCommandMock: vi.fn(),
	listWorkspacesMock: vi.fn(),
	verifyApiKeyMock: vi.fn(),
	getSideChatHostMock: vi.fn(),
	missingHarnessMembersMock: vi.fn(() => [] as string[]),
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
vi.mock("../ui/progress.js", () => ({
	createTeleportProgress: (...args: unknown[]) => {
		progressMock(...args)
		return progressController
	},
}))

import { RemoteAuthError } from "../../../sandbox/cloud/types.js"
import { createSideChatHost } from "../../__mocks__/side-chat-host.js"
import type { TeleportContext } from "../types.js"
import { TeleportRefusal } from "./errors.js"
import { runTerminal } from "./terminal.js"

let liveTui: ReturnType<typeof createSideChatHost>["host"]["ui"]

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
		...over,
	}
	return { ctx, ui }
}

beforeEach(() => {
	authMock.mockReset().mockResolvedValue(CREDS)
	waitReadyMock.mockReset().mockResolvedValue(undefined)
	progressMock.mockReset()
	progressController.step.mockReset()
	progressController.complete.mockReset()
	progressController.stop.mockReset()
	getGitRemoteHostMock.mockReset().mockResolvedValue(undefined)
	readGitTokenMock.mockReset().mockReturnValue(undefined)
	provisionGitCredentialMock.mockReset().mockResolvedValue(undefined)
	buildProxyCommandMock.mockReset().mockReturnValue("kimchi --ssh-proxy %h")
	listWorkspacesMock.mockReset().mockResolvedValue([])
	verifyApiKeyMock.mockReset().mockResolvedValue("org-1")
	const { host } = createSideChatHost()
	liveTui = host.ui
	getSideChatHostMock.mockReset().mockReturnValue(host)
	missingHarnessMembersMock.mockReset().mockReturnValue([])
})

describe("runTerminal", () => {
	afterEach(() => vi.unstubAllEnvs())

	const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111"

	it("calls onConnecting once, just before ssh takes the terminal", async () => {
		const runChild = vi.fn().mockResolvedValue(0)
		const onConnecting = vi.fn(() => expect(runChild).not.toHaveBeenCalled())
		await runTerminal(WORKSPACE_ID, makeCtx().ctx, { _runChildWithTTYHandoff: runChild, onConnecting })
		expect(onConnecting).toHaveBeenCalledTimes(1)
		expect(runChild).toHaveBeenCalledTimes(1)
	})

	it.each([
		["an auth error", authMock, new RemoteAuthError("HTTP 401", 401)],
		["another sign-in error", authMock, new Error("HTTP 500")],
		["a workspace that never starts", waitReadyMock, new Error("not ready")],
	])("keeps %s as the cause of the refusal, and does not call onConnecting", async (_label, mock, cause) => {
		mock.mockRejectedValue(cause)
		const onConnecting = vi.fn()
		await expect(runTerminal(WORKSPACE_ID, makeCtx().ctx, { onConnecting })).rejects.toMatchObject({
			name: "TeleportRefusal",
			cause,
		})
		expect(onConnecting).not.toHaveBeenCalled()
	})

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

	it("names the workspace by a short ID in the connecting line", async () => {
		const { ctx, ui } = makeCtx()
		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, {
			_runChildWithTTYHandoff: vi.fn().mockResolvedValue(0),
		})
		expect(ui.notify).toHaveBeenCalledWith("Connecting to 33333333…", "info")
	})

	it("uses the resolved workspace name for both the connecting and closing lines", async () => {
		listWorkspacesMock.mockResolvedValue([{ id: WORKSPACE_ID, name: "QA Fix 1" }])
		const { ctx, ui } = makeCtx()

		await runTerminal(WORKSPACE_ID, ctx, { _runChildWithTTYHandoff: vi.fn().mockResolvedValue(0) })

		expect(ui.notify).toHaveBeenCalledWith("Connecting to QA Fix 1…", "info")
		expect(ui.notify).toHaveBeenCalledWith("Left QA Fix 1.", "info")
		expect(ui.notify).not.toHaveBeenCalledWith("Connecting to 11111111…", "info")
		expect(ui.notify).not.toHaveBeenCalledWith("Left 11111111.", "info")
	})

	it.each([
		"resolved",
		"caller",
	])("cleans terminal sequences and format characters from the %s workspace name", async (source) => {
		const unsafeName = "  \x1b[31mQA\u202e Fix\x1b[0m  "
		listWorkspacesMock.mockResolvedValue([{ id: WORKSPACE_ID, name: source === "resolved" ? unsafeName : "Ignored" }])
		const { ctx, ui } = makeCtx()

		await runTerminal(WORKSPACE_ID, ctx, {
			_runChildWithTTYHandoff: vi.fn().mockResolvedValue(0),
			workspaceName: source === "caller" ? unsafeName : undefined,
		})

		expect(ui.notify).toHaveBeenCalledWith("Connecting to QA Fix…", "info")
		expect(ui.notify).toHaveBeenCalledWith("Left QA Fix.", "info")
		expect(ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("\x1b"), "info")
		expect(ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("\u202e"), "info")
	})

	it.each([
		"resolved",
		"caller",
	])("uses the short ID when the %s workspace name cleans to whitespace", async (source) => {
		const blankName = " \x1b[31m\u202e\n\x1b[0m "
		listWorkspacesMock.mockResolvedValue([{ id: WORKSPACE_ID, name: source === "resolved" ? blankName : undefined }])
		const { ctx, ui } = makeCtx()

		await runTerminal(WORKSPACE_ID, ctx, {
			_runChildWithTTYHandoff: vi.fn().mockResolvedValue(0),
			workspaceName: source === "caller" ? blankName : undefined,
		})

		expect(ui.notify).toHaveBeenCalledWith("Connecting to 11111111…", "info")
		expect(ui.notify).toHaveBeenCalledWith("Left 11111111.", "info")
	})

	it("names the workspace by the name the caller passes in the connecting line", async () => {
		const { ctx, ui } = makeCtx()
		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, {
			_runChildWithTTYHandoff: vi.fn().mockResolvedValue(0),
			workspaceName: "QA Ssh 1",
		})
		expect(ui.notify).toHaveBeenCalledWith("Connecting to QA Ssh 1…", "info")
		expect(ui.notify).not.toHaveBeenCalledWith("Connecting to 33333333…", "info")
	})

	it("says it left the workspace by name after a normal exit", async () => {
		const { ctx, ui } = makeCtx()
		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, {
			_runChildWithTTYHandoff: vi.fn().mockResolvedValue(0),
			workspaceName: "QA Ssh 1",
		})
		expect(ui.notify).toHaveBeenCalledWith("Left QA Ssh 1.", "info")
	})

	it("says it left the workspace by short ID when no name is passed", async () => {
		const { ctx, ui } = makeCtx()
		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, {
			_runChildWithTTYHandoff: vi.fn().mockResolvedValue(0),
		})
		expect(ui.notify).toHaveBeenCalledWith("Left 33333333.", "info")
	})

	it("prints the closing line once, after the connecting line", async () => {
		const { ctx, ui } = makeCtx()
		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, {
			_runChildWithTTYHandoff: vi.fn().mockResolvedValue(0),
			workspaceName: "QA Ssh 1",
		})
		const messages = vi.mocked(ui.notify).mock.calls.map(([message]) => message)
		expect(messages.indexOf("Left QA Ssh 1.")).toBeGreaterThan(messages.indexOf("Connecting to QA Ssh 1…"))
		expect(messages.filter((m) => m === "Left QA Ssh 1.")).toHaveLength(1)
	})

	it("keeps only the warning when ssh itself exits with 255", async () => {
		const { ctx, ui } = makeCtx()
		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, {
			_runChildWithTTYHandoff: vi.fn().mockResolvedValue(255),
			workspaceName: "QA Ssh 1",
		})
		expect(ui.notify).toHaveBeenCalledWith("ssh exited with code 255.", "warning")
		expect(ui.notify).not.toHaveBeenCalledWith("Left QA Ssh 1 (exit 255).", "info")
	})

	it("reports another non-zero exit as an informational closing line", async () => {
		const { ctx, ui } = makeCtx()
		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, {
			_runChildWithTTYHandoff: vi.fn().mockResolvedValue(128),
			workspaceName: "QA Ssh 1",
		})
		expect(ui.notify).toHaveBeenCalledWith("Left QA Ssh 1 (exit 128).", "info")
		expect(ui.notify).not.toHaveBeenCalledWith("ssh exited with code 128.", "warning")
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

	it("waits for workspace readiness before git provisioning and SSH", async () => {
		const events: string[] = []
		authMock.mockImplementation(async () => {
			events.push("authenticated")
			return CREDS
		})
		waitReadyMock.mockImplementation(async () => {
			events.push("ready")
		})
		getGitRemoteHostMock.mockResolvedValue("github.com")
		readGitTokenMock.mockReturnValue("ghp_cached")
		provisionGitCredentialMock.mockImplementation(async () => {
			events.push("git")
		})
		const runChild = vi.fn().mockImplementation(async () => {
			events.push("ssh")
			return 0
		})
		const { ctx } = makeCtx()

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

		expect(waitReadyMock).toHaveBeenCalledWith({
			wsUrl: CREDS.wsUrl,
			connectToken: CREDS.connectToken,
			signal: ctx.signal,
		})
		expect(events).toEqual(["authenticated", "ready", "git", "ssh"])
	})

	it("shows visible authentication and sandbox preparation progress", async () => {
		const { ctx } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

		expect(progressMock).toHaveBeenCalledWith(ctx.ui, {
			title: "Remote Session",
			activityLabel: "Resuming remote workspace",
		})
		expect(progressController.step.mock.calls.map(([label]) => label)).toEqual(["Authenticating", "Preparing sandbox"])
		expect(progressController.complete.mock.calls.map(([label]) => label)).toEqual(["Authenticated", "Sandbox ready"])
		expect(progressController.stop).toHaveBeenCalledOnce()
	})

	it("uses the progress title the caller gives", async () => {
		const { ctx } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, {
			_runChildWithTTYHandoff: runChild,
			progressTitle: "Remote workspace",
		})

		expect(progressMock).toHaveBeenCalledWith(ctx.ui, {
			title: "Remote workspace",
			activityLabel: "Resuming remote workspace",
		})
		expect(runChild).toHaveBeenCalledOnce()
	})

	it("does not provision credentials or start SSH when workspace readiness fails", async () => {
		waitReadyMock.mockRejectedValue(new Error("cold"))
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await expect(
			runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild }),
		).rejects.toBeInstanceOf(TeleportRefusal)

		expect(ui.notify).toHaveBeenCalledWith(expect.stringMatching(/Sandbox never became ready.*cold/), "error")
		expect(getGitRemoteHostMock).not.toHaveBeenCalled()
		expect(provisionGitCredentialMock).not.toHaveBeenCalled()
		expect(runChild).not.toHaveBeenCalled()
		expect(progressController.stop).toHaveBeenCalledOnce()
	})

	it("hands the live TUI to the terminal handoff", async () => {
		const { ctx } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

		expect(runChild.mock.calls[0][0].tui).toBe(liveTui)
	})

	it("refuses without a live TUI and does not authenticate or start ssh", async () => {
		getSideChatHostMock.mockReturnValue(undefined)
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
		expect(getSideChatHostMock).not.toHaveBeenCalled()
		expect(authMock).not.toHaveBeenCalled()
		expect(runChild).not.toHaveBeenCalled()
	})

	it("gives the agent turn's abort signal to the ssh handoff", async () => {
		const controller = new AbortController()
		const { ctx } = makeCtx({ signal: controller.signal })
		const runChild = vi.fn().mockResolvedValue(0)

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

		expect(runChild).toHaveBeenCalledOnce()
		expect(runChild.mock.calls[0][0].signal).toBe(controller.signal)
	})

	it("still gives the agent turn's abort signal to the git setup", async () => {
		getGitRemoteHostMock.mockResolvedValue("github.com")
		readGitTokenMock.mockReturnValue("ghp_cached")
		const controller = new AbortController()
		const { ctx } = makeCtx({ signal: controller.signal })
		const runChild = vi.fn().mockResolvedValue(0)

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

		expect(provisionGitCredentialMock.mock.calls[0][2]).toBe(controller.signal)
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
		expect(ui.notify).not.toHaveBeenCalledWith(expect.stringMatching(/^Left /), "info")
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

	it("informs when a remote command exits non-zero but ssh does not throw", async () => {
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(42)

		await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

		expect(ui.notify).toHaveBeenCalledWith("Left 33333333 (exit 42).", "info")
	})

	it("treats exit codes 130 (SIGINT) and 143 (SIGTERM) as a normal exit", async () => {
		for (const code of [130, 143]) {
			const { ctx, ui } = makeCtx()
			const runChild = vi.fn().mockResolvedValue(code)

			await runTerminal("33333333-3333-4333-8333-333333333333", ctx, { _runChildWithTTYHandoff: runChild })

			expect(ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("exited with code"), "warning")
			expect(ui.notify).toHaveBeenCalledWith("Left 33333333.", "info")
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

		await runTerminal(ID, ctx, { _runChildWithTTYHandoff: runChild })

		expect(runChild.mock.calls[0][0].tui).toBe(host.ui)
	})

	it("refuses when there is no side-chat host", async () => {
		getSideChatHostMock.mockReturnValue(undefined)
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await expect(runTerminal(ID, ctx, { _runChildWithTTYHandoff: runChild })).rejects.toBeInstanceOf(TeleportRefusal)
		expect(ui.notify).toHaveBeenCalledWith("/terminal needs the interactive terminal.", "error")
		expect(authMock).not.toHaveBeenCalled()
		expect(runChild).not.toHaveBeenCalled()
	})

	it("refuses with the build problem when the TUI is running but the side-chat harness is incompatible", async () => {
		getSideChatHostMock.mockReturnValue(undefined)
		missingHarnessMembersMock.mockReturnValue(["InteractiveMode.init", "TuiAltScreen.foo"])
		const { ctx, ui } = makeCtx()
		const runChild = vi.fn().mockResolvedValue(0)

		await expect(runTerminal(ID, ctx, { _runChildWithTTYHandoff: runChild })).rejects.toBeInstanceOf(TeleportRefusal)
		expect(ui.notify).toHaveBeenCalledWith(
			"/terminal cannot reach the Kimchi screen in this build (missing InteractiveMode.init, TuiAltScreen.foo). Update kimchi.",
			"error",
		)
		expect(authMock).not.toHaveBeenCalled()
		expect(listWorkspacesMock).not.toHaveBeenCalled()
		expect(runChild).not.toHaveBeenCalled()
	})
})
