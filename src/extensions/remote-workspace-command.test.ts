import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	DEFAULT_TEMPLATE_NAME,
	GIT_AUTH_URL,
	LOG_IN_TO_GITHUB,
	SETUP_WITH_KIMCHI,
	START_REMOTE_SESSION,
} from "../commands/first-workspace-setup.js"
import { NO_WORKSPACE_MESSAGE } from "../commands/new-workspace.js"
import { stubAccount } from "./__mocks__/account.js"
import { createCommandContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { stubStartFolder } from "./__mocks__/folder.js"
import { remoteSetupQuestions, startLocationQuestion } from "./remote-start-questionnaire.js"
import remoteWorkspaceCommandExtension, {
	askWhereToRun,
	describeRemoteStart,
	hasUserMessage,
	runRemoteCommand,
	SWITCH_ENVIRONMENT_SHORTCUT,
	switchEnvironment,
} from "./remote-workspace-command.js"
import { ACCOUNT_PATH_ENV } from "./remote-workspace-prototype-account.js"
import {
	clearRemoteWorkspacePresentation,
	isEnvironmentSwitchOpen,
	type RemoteWorkspacePresentation,
	readRemoteWorkspacePresentation,
	setEnvironmentSwitchOpen,
	setRemoteWorkspacePresentation,
	setStartupChoice,
} from "./remote-workspace-prototype-context.js"
import { PREFERENCES_PATH_ENV, readWorkspacePreferences } from "./remote-workspace-prototype-preferences.js"

const madeFolders: string[] = []
afterEach(() => {
	for (const dir of madeFolders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A real folder of the given kind: a git repo with an origin, a git repo without one, or a plain folder. */
function folderOfKind(kind: "repo-with-origin" | "repo-no-origin" | "plain"): string {
	const dir = mkdtempSync(join(tmpdir(), `cmd-folder-${kind}-`))
	madeFolders.push(dir)
	if (kind === "plain") return dir
	const run = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" })
	run("init", "-q", "-b", "main")
	run("config", "user.email", "t@example.com")
	run("config", "user.name", "T")
	writeFileSync(join(dir, "a.txt"), "a")
	run("add", "a.txt")
	run("commit", "-q", "-m", "init")
	run("branch", "dev")
	if (kind === "repo-with-origin") run("remote", "add", "origin", "https://github.com/acme/shop.git")
	return dir
}

/** Answer every setup question with its first option unless the test picks another value. */
function setupRemoteQuestionnaire(
	ctx: ReturnType<typeof createCommandContext>,
	values: Record<string, string> = {},
	cancelled = false,
	{ offerStartMode = true }: { offerStartMode?: boolean } = {},
): void {
	let call = 0
	vi.mocked(ctx.ui.custom).mockImplementation(async () => {
		call += 1
		const { offersStartModeChoice, startModeQuestion, START_IN_FOLDER } = await import(
			"./remote-start-questionnaire.js"
		)
		if (offerStartMode && offersStartModeChoice(ctx.cwd) && call === 1) {
			const question = startModeQuestion(ctx.cwd)!
			const value = values.startMode ?? START_IN_FOLDER
			return {
				questions: [question],
				answers: [{ id: "startMode", value, label: value, wasCustom: false }],
				cancelled: cancelled && values.cancelAt !== "branch",
			}
		}
		const { questions } = remoteSetupQuestions(ctx.cwd)
		return {
			questions,
			answers: questions.map((question) => {
				const value = values[question.id] ?? (question.id === "worktree" ? "no" : question.options[0].id)
				return { id: question.id, value, label: value, wasCustom: false }
			}),
			cancelled: cancelled && values.startMode !== "scratch",
		}
	})
}

function setup(answer: string | undefined | ((options: string[]) => string | undefined), cwd?: string) {
	const ctx = createCommandContext()
	if (cwd) (ctx as { cwd: string }).cwd = cwd
	vi.mocked(ctx.ui.select).mockImplementation(async (_title, options) =>
		typeof answer === "function" ? answer(options) : answer,
	)
	setupRemoteQuestionnaire(ctx)
	const openConsole = vi.fn(async () => {})
	return { ctx, openConsole }
}

describe("/remote-start command", () => {
	beforeEach(() => clearRemoteWorkspacePresentation())

	describe("when the user has one workspace (the expected case)", () => {
		let restore = () => {}
		beforeEach(() => {
			restore = stubAccount("one")
		})
		afterEach(() => restore())

		it("starts a new Remote session with branch/worktree defaults, without asking for them", async () => {
			const { ctx, openConsole } = setup(undefined, folderOfKind("repo-with-origin"))
			setupRemoteQuestionnaire(ctx, { branch: "dev", worktree: "yes" })
			await runRemoteCommand(ctx, { openConsole })
			expect(ctx.ui.select).not.toHaveBeenCalled()
			expect(ctx.ui.custom).not.toHaveBeenCalled()
			expect(ctx.newSession).toHaveBeenCalledOnce()
			expect(readRemoteWorkspacePresentation()).toMatchObject({
				workspaceName: "storefront-redesign",
				templateName: "team-frontend",
				branch: "main",
				repoFolder: "shop",
			})
			expect(readWorkspacePreferences()).toMatchObject({
				startLocation: "remote",
				defaultWorkspace: { workspaceName: "storefront-redesign" },
			})
		})

		it("never offers to create another workspace", async () => {
			const { ctx, openConsole } = setup(undefined)
			await runRemoteCommand(ctx, { openConsole })
			expect(openConsole).not.toHaveBeenCalled()
		})

		it("starts the new session without a redundant Remote-start toast", async () => {
			const { ctx, openConsole } = setup((options) => options[0])
			await runRemoteCommand(ctx, { openConsole })
			const api = createExtensionApi()
			remoteWorkspaceCommandExtension(api.api)
			const next = createCommandContext()
			await api.emit("session_start", { type: "session_start", reason: "new" }, next)
			expect(next.ui.notify).not.toHaveBeenCalledWith(
				expect.stringContaining("Remote Workspace session started"),
				"info",
			)
			next.ui.notify = vi.fn()
			await api.emit("session_start", { type: "session_start", reason: "new" }, next)
			expect(next.ui.notify).not.toHaveBeenCalled()
		})

		it("still lets the user back out of a workspace chooser", async () => {
			const restore = stubAccount("many")
			const { ctx, openConsole } = setup(undefined, folderOfKind("repo-with-origin"))
			setupRemoteQuestionnaire(ctx, {}, true)
			await runRemoteCommand(ctx, { openConsole })
			restore()
			expect(ctx.newSession).not.toHaveBeenCalled()
			expect(openConsole).not.toHaveBeenCalled()
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
		})

		it("drops the Remote presentation if the session switch is cancelled", async () => {
			const { ctx, openConsole } = setup((options) => options[0])
			vi.mocked(ctx.newSession).mockResolvedValue({ cancelled: true })
			await runRemoteCommand(ctx, { openConsole })
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
		})
	})

	describe("when the user has no workspace yet", () => {
		let dir: string
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "account-"))
			writeFileSync(join(dir, "account.json"), JSON.stringify({ workspaces: "none" }))
			vi.stubEnv(ACCOUNT_PATH_ENV, join(dir, "account.json"))
		})
		afterEach(() => {
			vi.unstubAllEnvs()
			rmSync(dir, { recursive: true, force: true })
		})

		it("offers Kimchi setup or the console, and opens the console when chosen", async () => {
			const { ctx, openConsole } = setup("Open the console in my browser")
			await runRemoteCommand(ctx, { openConsole })
			expect(vi.mocked(ctx.ui.select).mock.calls[0][0]).toContain("How do you want to create one?")
			expect(vi.mocked(ctx.ui.select).mock.calls[0][1]).toContain(SETUP_WITH_KIMCHI)
			expect(ctx.ui.notify).toHaveBeenCalledWith(NO_WORKSPACE_MESSAGE.replace("\n", " "), "info")
			expect(openConsole).toHaveBeenCalledOnce()
			expect(openConsole).toHaveBeenCalledWith("https://app.kimchi.dev/workspaces")
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("press ctrl+e (or /resume)"), "info")
			expect(ctx.newSession).not.toHaveBeenCalled()
		})

		it("opens nothing when the user says not now", async () => {
			const { ctx, openConsole } = setup("Not now")
			await runRemoteCommand(ctx, { openConsole })
			expect(openConsole).not.toHaveBeenCalled()
		})

		it("Kimchi path: repo → GitHub login → ready → start Remote session", async () => {
			const { ctx, openConsole } = setup((options) => {
				if (options.includes(SETUP_WITH_KIMCHI)) return SETUP_WITH_KIMCHI
				if (options.includes(LOG_IN_TO_GITHUB)) return LOG_IN_TO_GITHUB
				if (options.includes(START_REMOTE_SESSION)) return START_REMOTE_SESSION
				return options[0]
			}, folderOfKind("repo-with-origin"))
			let customCalls = 0
			vi.mocked(ctx.ui.custom).mockImplementation(async () => {
				customCalls += 1
				if (customCalls === 1) {
					return {
						questions: [],
						answers: [{ id: "repo", value: "acme/shop", label: "acme/shop", wasCustom: false }],
						cancelled: false,
					}
				}
				// After first-workspace setup, Remote starts without the current-folder vs scratch question.
				const { questions } = remoteSetupQuestions(ctx.cwd, {
					workspaceName: "shop",
					templateName: DEFAULT_TEMPLATE_NAME,
				})
				return {
					questions,
					answers: questions.map((question) => ({
						id: question.id,
						value: question.id === "worktree" ? "no" : question.options[0].id,
						label: question.options[0]?.label ?? question.options[0]?.id ?? "",
						wasCustom: false,
					})),
					cancelled: false,
				}
			})
			await runRemoteCommand(ctx, { openConsole, waitForStep: async () => undefined })
			expect(openConsole).toHaveBeenCalledWith(GIT_AUTH_URL)
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining('Workspace “shop” is ready'), "info")
			expect(ctx.newSession).toHaveBeenCalledOnce()
			expect(readRemoteWorkspacePresentation()).toMatchObject({
				workspaceName: "shop",
				templateName: DEFAULT_TEMPLATE_NAME,
			})
		})
	})
})

describe("what a new Remote session starts from (ctrl+e)", () => {
	let restore = () => {}
	beforeEach(() => {
		clearRemoteWorkspacePresentation()
		restore = stubAccount("one")
	})
	afterEach(() => restore())

	it("git + origin: switches immediately with current folder, current branch, and main checkout", async () => {
		const { ctx, openConsole } = setup(undefined, folderOfKind("repo-with-origin"))
		await switchEnvironment(ctx, { openConsole })
		expect(ctx.ui.custom).not.toHaveBeenCalled()
		expect(readRemoteWorkspacePresentation()).toMatchObject({ branch: "main", repoFolder: "shop" })
		expect(readRemoteWorkspacePresentation()).not.toHaveProperty("worktree")
		expect(readRemoteWorkspacePresentation()?.startsInHome).toBeUndefined()
	})

	it("can opt into a worktree instead of using the default main checkout", async () => {
		const { ctx, openConsole } = setup(undefined, folderOfKind("repo-with-origin"))
		setupRemoteQuestionnaire(ctx, { branch: "dev", worktree: "yes" }, false, { offerStartMode: false })
		const { askRemoteSetup } = await import("./remote-start-questionnaire.js")
		const target = await askRemoteSetup(ctx)
		expect(ctx.ui.custom).toHaveBeenCalledOnce()
		expect(target).toMatchObject({ branch: "dev", repoFolder: "shop", worktree: true })
		expect(target).not.toHaveProperty("startsInHome")
	})

	it("not a git folder: no branch question, a clear message, and the session starts in an empty folder", async () => {
		const dir = folderOfKind("plain")
		const { ctx, openConsole } = setup(undefined, dir)
		await switchEnvironment(ctx, { openConsole })
		expect(vi.mocked(ctx.ui.select)).not.toHaveBeenCalled()
		// A session shows one status line at a time, so the reason is part of the new session's announcement
		// (emitted from session_start), never a separate notice that the announcement would replace.
		const announcement = describeRemoteStart(readRemoteWorkspacePresentation() as RemoteWorkspacePresentation)
		expect(announcement).toContain(`empty folder (~/sandbox/kimchi/${basename(dir)})`)
		expect(announcement).toContain("isn't a git folder")
		expect(announcement.toLowerCase()).toContain("nothing is copied")
		const notices = vi.mocked(ctx.ui.notify).mock.calls.map(([message]) => String(message))
		expect(notices.some((message) => message.includes("isn't a git folder"))).toBe(false)
		expect(readRemoteWorkspacePresentation()).toMatchObject({ emptyFolder: basename(dir) })
		expect(readRemoteWorkspacePresentation()).not.toHaveProperty("branch")
	})

	it("git without an origin: starts in the home folder, and the message says it has no remote", async () => {
		const { ctx, openConsole } = setup(undefined, folderOfKind("repo-no-origin"))
		await switchEnvironment(ctx, { openConsole })
		expect(describeRemoteStart(readRemoteWorkspacePresentation() as RemoteWorkspacePresentation)).toContain(
			"no remote (origin)",
		)
		expect(readRemoteWorkspacePresentation()).toMatchObject({ startsInHome: true })
	})

	it("announces the home-folder start, not a branch", () => {
		const text = describeRemoteStart({ workspaceName: "w", templateName: "t", startsInHome: true })
		expect(text).toContain("home folder (~/sandbox)")
		expect(text).not.toContain("branch")
	})
})

describe("ctrl+e environment switch", () => {
	const user = { type: "message", message: { role: "user" } }
	function sessionWith(entries: unknown[]) {
		const ctx = createCommandContext()
		setupRemoteQuestionnaire(ctx)
		ctx.sessionManager.getEntries = vi.fn(() => entries) as never
		return ctx
	}
	beforeEach(() => {
		clearRemoteWorkspacePresentation()
		setEnvironmentSwitchOpen(true)
	})

	it("claims ctrl+e through raw input, not registerShortcut, so no built-in conflict notice appears", async () => {
		const api = createExtensionApi()
		remoteWorkspaceCommandExtension(api.api)
		expect(api.getRegisteredCommand("remote")).toBeDefined()
		expect(api.registerShortcut).not.toHaveBeenCalled()
		expect(SWITCH_ENVIRONMENT_SHORTCUT).toBe("ctrl+e")
	})

	it("closes when the first message is sent", async () => {
		const api = createExtensionApi()
		remoteWorkspaceCommandExtension(api.api)
		expect(isEnvironmentSwitchOpen()).toBe(true)
		await api.emit("input", { type: "input", text: "hello", source: "interactive" }, createCommandContext())
		expect(isEnvironmentSwitchOpen()).toBe(false)
	})

	it("reopens for a fresh session and stays closed for a resumed conversation", async () => {
		const api = createExtensionApi()
		remoteWorkspaceCommandExtension(api.api)
		await api.emit("session_start", { type: "session_start", reason: "resume" }, sessionWith([user]))
		expect(isEnvironmentSwitchOpen()).toBe(false)
		await api.emit("session_start", { type: "session_start", reason: "new" }, sessionWith([]))
		expect(isEnvironmentSwitchOpen()).toBe(true)
	})

	it("refuses once a user message exists and changes nothing", async () => {
		const ctx = sessionWith([user])
		await switchEnvironment(ctx, { openConsole: vi.fn(async () => {}) })
		expect(hasUserMessage(ctx)).toBe(true)
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("environment is fixed"), "warning")
		expect(ctx.ui.select).not.toHaveBeenCalled()
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
		expect(isEnvironmentSwitchOpen()).toBe(false)
	})

	it("ignores assistant messages: only the user's first message locks it", () => {
		expect(hasUserMessage(sessionWith([{ type: "message", message: { role: "assistant" } }]))).toBe(false)
	})

	it("switches local -> remote in place: picks workspace and branch, no new session, announces once", async () => {
		const ctx = sessionWith([])
		vi.mocked(ctx.ui.select).mockImplementation(async (_title, options) => options[0])
		await switchEnvironment(ctx, { openConsole: vi.fn(async () => {}) })
		expect(readRemoteWorkspacePresentation()).toMatchObject({ workspaceName: "storefront-redesign" })
		expect(
			vi.mocked(ctx.ui.notify).mock.calls.filter(([m]) => String(m).includes("Remote Workspace session started")),
		).toHaveLength(0)
		expect(readWorkspacePreferences().startLocation).toBe("remote")
	})

	it("switches remote -> local without any prompt", async () => {
		setRemoteWorkspacePresentation({ workspaceName: "storefront-redesign", templateName: "team-frontend" })
		const ctx = sessionWith([])
		await switchEnvironment(ctx, { openConsole: vi.fn(async () => {}) })
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
		expect(ctx.ui.select).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Switched to Local"), "info")
	})

	it("switches with one workspace without any prompt about it", async () => {
		const restore = stubAccount("one")
		try {
			const ctx = sessionWith([])
			await switchEnvironment(ctx, { openConsole: vi.fn(async () => {}) })
			expect(ctx.ui.select).not.toHaveBeenCalled()
			expect(readRemoteWorkspacePresentation()).toMatchObject({ workspaceName: "storefront-redesign" })
		} finally {
			restore()
		}
	})

	it("does not switch when the user backs out of the workspace chooser", async () => {
		const restore = stubAccount("many")
		try {
			const ctx = sessionWith([])
			ctx.cwd = folderOfKind("repo-with-origin")
			setupRemoteQuestionnaire(ctx, {}, true)
			await switchEnvironment(ctx, { openConsole: vi.fn(async () => {}) })
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
		} finally {
			restore()
		}
	})

	it("announces a master branch as main, but stores the real name", () => {
		expect(describeRemoteStart({ workspaceName: "w", templateName: "t", branch: "master" })).toContain("on branch main")
		expect(describeRemoteStart({ workspaceName: "w", templateName: "t", branch: "master" })).not.toContain("master")
	})

	it("does not claim a folder for a branch whose project folder is unknown (a resumed remote session)", () => {
		expect(describeRemoteStart({ workspaceName: "w", templateName: "t", branch: "fix/x" })).toBe(
			"Remote Workspace session started in w on branch fix/x. (Prototype: no VM was created.)",
		)
	})

	it("never doubles a full stop: the home-folder reason already ends in one", () => {
		for (const homeReason of ["no-origin", "setting", "scratch", undefined] as const) {
			const text = describeRemoteStart({ workspaceName: "w", templateName: "t", startsInHome: true, homeReason })
			expect(text).not.toContain("..")
			expect(text.endsWith("(Prototype: no VM was created.)")).toBe(true)
		}
		expect(describeRemoteStart({ workspaceName: "w", templateName: "t", repoFolder: "shop", branch: "main" })).toBe(
			"Remote Workspace session started in w on branch main in ~/shop. (Prototype: no VM was created.)",
		)
		expect(
			describeRemoteStart({ workspaceName: "w", templateName: "t", repoFolder: "shop", branch: "dev", worktree: true }),
		).toContain("on branch dev in a new worktree (~/shop-dev).")
	})

	it("describes the start with and without a branch", () => {
		expect(describeRemoteStart({ workspaceName: "w", templateName: "t", branch: "main" })).toContain("on branch main")
		expect(describeRemoteStart({ workspaceName: "w", templateName: "t" })).not.toContain("branch")
	})

	describe("raw ctrl+e handling", () => {
		const CTRL_E = "\x05"
		function startSession(entries: unknown[]) {
			const api = createExtensionApi()
			remoteWorkspaceCommandExtension(api.api)
			const ctx = sessionWith(entries)
			let handler: ((data: string) => { consume?: boolean } | undefined) | undefined
			ctx.ui.onTerminalInput = vi.fn((fn) => {
				handler = fn as never
				return () => {}
			}) as never
			return { api, ctx, press: (data: string) => handler?.(data) }
		}

		it("consumes ctrl+e while switching is allowed, and lets every other key through", async () => {
			const { api, ctx, press } = startSession([])
			await api.emit("session_start", { type: "session_start", reason: "new" }, ctx)
			expect(press("a")).toBeUndefined()
			expect(press(CTRL_E)).toEqual({ consume: true })
		})

		it("hands ctrl+e back to the editor once a message has been sent", async () => {
			const { api, ctx, press } = startSession([])
			await api.emit("session_start", { type: "session_start", reason: "new" }, ctx)
			await api.emit("input", { type: "input", text: "hi", source: "interactive" }, ctx)
			expect(press(CTRL_E)).toBeUndefined()
		})

		it("does not claim ctrl+e in a resumed conversation", async () => {
			const { api, ctx, press } = startSession([user])
			await api.emit("session_start", { type: "session_start", reason: "resume" }, ctx)
			expect(press(CTRL_E)).toBeUndefined()
		})
	})
})

describe("asking where to run, inside the TUI", () => {
	function answerLocation(ctx: ReturnType<typeof createCommandContext>, choice?: "local" | "remote"): void {
		vi.mocked(ctx.ui.custom).mockImplementation(async () => ({
			questions: [],
			answers: choice ? [{ id: "location", value: choice, label: choice, wasCustom: false, index: 1 }] : [],
			cancelled: choice === undefined,
		}))
	}
	const sessionWith = (entries: unknown[] = []) => {
		const ctx = createCommandContext()
		answerLocation(ctx, "local")
		ctx.sessionManager.getEntries = vi.fn(() => entries) as never
		return ctx
	}
	let restore = () => {}
	let prefsDir = ""
	beforeEach(() => {
		clearRemoteWorkspacePresentation()
		setEnvironmentSwitchOpen(true)
		restore = stubAccount("one")
		// A fresh preferences file per test, so one test's saved choice cannot leak into the next.
		prefsDir = mkdtempSync(join(tmpdir(), "ask-prefs-"))
		writeFileSync(join(prefsDir, "prefs.json"), JSON.stringify({ startLocation: "ask" }))
		vi.stubEnv(PREFERENCES_PATH_ENV, join(prefsDir, "prefs.json"))
	})
	afterEach(() => {
		restore()
		rmSync(prefsDir, { recursive: true, force: true })
	})

	it("uses the shared questionnaire for Local and Remote", async () => {
		const ctx = sessionWith()
		await askWhereToRun(ctx, "ask")
		expect(ctx.ui.custom).toHaveBeenCalledOnce()
		const question = startLocationQuestion()
		expect(question.prompt).toBe("Local or remote?")
		expect(question.options.map((option) => option.label)).toEqual(["Local", "Remote Workspace"])
		expect(readWorkspacePreferences().startLocation).toBe("local")
	})

	it("Local: remembers it and keeps the session local", async () => {
		const ctx = sessionWith()
		answerLocation(ctx, "local")
		await askWhereToRun(ctx, "ask")
		expect(readWorkspacePreferences().startLocation).toBe("local")
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
	})

	it("Remote with one workspace: remembers it and switches this session in place, no chooser", async () => {
		const ctx = sessionWith()
		answerLocation(ctx, "remote")
		await askWhereToRun(ctx, "ask")
		expect(readWorkspacePreferences().startLocation).toBe("remote")
		expect(readRemoteWorkspacePresentation()).toMatchObject({ workspaceName: "storefront-redesign" })
		expect(ctx.newSession).not.toHaveBeenCalled()
	})

	it("tells a user with no workspace they can set it up in Kimchi or the console", async () => {
		const noneRestore = stubAccount("none")
		try {
			const ctx = sessionWith()
			answerLocation(ctx, "remote")
			const openConsole = vi.fn(async () => {})
			await askWhereToRun(ctx, "ask", { openConsole })
			expect(startLocationQuestion().options[1].description).not.toContain("You don't have a workspace yet")
			expect(vi.mocked(ctx.ui.select).mock.calls[0]?.[0]).toContain("How do you want to create one?")
			expect(vi.mocked(ctx.ui.select).mock.calls[0]?.[1]).toContain(SETUP_WITH_KIMCHI)
			expect(openConsole).not.toHaveBeenCalled()
		} finally {
			noneRestore()
		}
	})

	it("backing out changes nothing and saves nothing", async () => {
		const ctx = sessionWith()
		answerLocation(ctx)
		await askWhereToRun(ctx, "ask")
		expect(readWorkspacePreferences().startLocation).toBe("ask")
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
	})

	it("remote pending: skips the Local/Remote question and goes straight to the workspace step", async () => {
		const ctx = sessionWith()
		await askWhereToRun(ctx, "remote")
		expect(ctx.ui.custom).not.toHaveBeenCalled()
		expect(readRemoteWorkspacePresentation()).toMatchObject({ workspaceName: "storefront-redesign" })
	})

	it("never asks once a message has been sent", async () => {
		const ctx = sessionWith([{ type: "message", message: { role: "user" } }])
		await askWhereToRun(ctx, "ask")
		expect(ctx.ui.select).not.toHaveBeenCalled()
	})

	it("never asks a session that is already remote", async () => {
		setRemoteWorkspacePresentation({ workspaceName: "storefront-redesign", templateName: "team-frontend" })
		const ctx = sessionWith()
		await askWhereToRun(ctx, "ask")
		expect(ctx.ui.select).not.toHaveBeenCalled()
	})

	describe("wired to session start", () => {
		const start = async (reason: string) => {
			const api = createExtensionApi()
			remoteWorkspaceCommandExtension(api.api)
			const ctx = sessionWith()
			vi.mocked(ctx.ui.select).mockResolvedValue(undefined)
			await api.emit("session_start", { type: "session_start", reason }, ctx)
			await new Promise((resolve) => setTimeout(resolve, 0))
			return ctx
		}

		it("asks when the process starts with a pending choice", async () => {
			setStartupChoice("ask")
			expect(vi.mocked((await start("startup")).ui.custom)).toHaveBeenCalledOnce()
		})

		it("asks only once: a later session in the same process is not asked again", async () => {
			setStartupChoice("ask")
			await start("startup")
			expect(vi.mocked((await start("new")).ui.custom)).not.toHaveBeenCalled()
		})

		it("does not ask on resume, new or reload", async () => {
			for (const reason of ["resume", "new", "reload", "fork"]) {
				setStartupChoice("ask")
				expect(vi.mocked((await start(reason)).ui.custom)).not.toHaveBeenCalled()
			}
		})

		it("asks nothing when no choice is pending", async () => {
			setStartupChoice(undefined)
			expect(vi.mocked((await start("startup")).ui.custom)).not.toHaveBeenCalled()
		})
	})

	describe("a remembered Remote workspace (pending start decision)", () => {
		const remembered = { workspaceName: "storefront-redesign", templateName: "team-frontend" }

		it("git + origin: asks the branch and worktree, then announces where the session starts", async () => {
			setRemoteWorkspacePresentation(remembered, false)
			const ctx = sessionWith()
			ctx.cwd = folderOfKind("repo-with-origin")
			setupRemoteQuestionnaire(ctx, { branch: "dev", worktree: "yes" }, false, { offerStartMode: false })
			await askWhereToRun(ctx, "start")
			expect(readRemoteWorkspacePresentation()).toMatchObject({ branch: "dev", worktree: true, repoFolder: "shop" })
			expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("worktree (~/shop-dev)"), "info")
		})

		it("not a git folder: says it starts in an empty folder, no questions", async () => {
			setRemoteWorkspacePresentation(remembered, false)
			const ctx = sessionWith()
			ctx.cwd = folderOfKind("plain")
			await askWhereToRun(ctx, "start")
			expect(ctx.ui.select).not.toHaveBeenCalled()
			expect(ctx.ui.notify).not.toHaveBeenCalledWith(
				expect.stringContaining("Remote Workspace session started"),
				"info",
			)
			expect(readRemoteWorkspacePresentation()).toMatchObject({ emptyFolder: expect.any(String) })
		})

		it("backing out of the branch question leaves the session local", async () => {
			setRemoteWorkspacePresentation(remembered, false)
			const ctx = sessionWith()
			ctx.cwd = folderOfKind("repo-with-origin")
			setupRemoteQuestionnaire(ctx, {}, true, { offerStartMode: false })
			await askWhereToRun(ctx, "start")
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
		})

		it("the home-folder setting skips the questions even inside a git repo", async () => {
			const restoreStart = stubStartFolder("home")
			try {
				setRemoteWorkspacePresentation(remembered, false)
				const ctx = sessionWith()
				ctx.cwd = folderOfKind("repo-with-origin")
				await askWhereToRun(ctx, "start")
				expect(ctx.ui.select).not.toHaveBeenCalled()
				expect(readRemoteWorkspacePresentation()).toMatchObject({ startsInHome: true })
			} finally {
				restoreStart()
			}
		})
	})
})
