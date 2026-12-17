import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({
	planClone: vi.fn(),
	planResumeDir: vi.fn(),
	connectWorkspace: vi.fn(),
	provisionWorkspace: vi.fn(),
	createRemoteSsh: vi.fn(),
	runChild: vi.fn(),
	getSideChatHost: vi.fn(),
	missingHarnessMembers: vi.fn(),
	createTeleportProgress: vi.fn(),
	getKittyKeyboardSupport: vi.fn(),
	detectColorMode: vi.fn(),
	progress: {
		step: vi.fn(),
		complete: vi.fn(),
		finish: vi.fn(),
		stop: vi.fn(),
	},
}))

vi.mock("./sessions/connect.js", async (importOriginal) => ({
	...(await importOriginal<typeof ConnectModule>()),
	planClone: m.planClone,
	planResumeDir: m.planResumeDir,
	connectWorkspace: m.connectWorkspace,
	provisionWorkspace: m.provisionWorkspace,
}))
vi.mock("./sessions/remote-ssh.js", async (importOriginal) => ({
	...(await importOriginal<typeof RemoteSshModule>()),
	createRemoteSsh: m.createRemoteSsh,
}))
vi.mock("../teleport/ui/tty-handoff.js", () => ({ runChildWithTTYHandoff: m.runChild }))
vi.mock("../side-chat/harness.js", () => ({
	getSideChatHost: m.getSideChatHost,
	missingHarnessMembers: m.missingHarnessMembers,
}))
vi.mock("../teleport/ui/progress.js", () => ({ createTeleportProgress: m.createTeleportProgress }))
vi.mock("../terminal-compat/keyboard-capability.js", () => ({ getKittyKeyboardSupport: m.getKittyKeyboardSupport }))
vi.mock("../../terminal-bg-probe.js", () => ({ detectColorMode: m.detectColorMode }))

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { createContext } from "../__mocks__/context.js"
import { createSideChatHost } from "../__mocks__/side-chat-host.js"
import type { PermissionMode } from "../permissions/types.js"
import { isRawInputCaptureActive } from "../shared-input.js"
import { TeleportRefusal } from "../teleport/commands/errors.js"
import { formatLocalPackagesWarning } from "../teleport/provisioning/local-packages.js"
import type { TeleportContext } from "../teleport/types.js"
import {
	attachSession,
	chatGoneNotice,
	connectingBanner,
	endedNotice,
	leftNotice,
	leftRunningNotice,
	NO_TMUX_NOTICE,
	newSessionName,
	openSavedChat,
	PREPARE_STEP,
	SESSION_PROGRESS_HINT,
	sessionProgressHeader,
	startNewSession,
} from "./new-session.js"
import type { SavedChatNode, WorkspaceTarget } from "./service.js"
import type * as ConnectModule from "./sessions/connect.js"
import { ConnectError } from "./sessions/connect.js"
import type * as RemoteSshModule from "./sessions/remote-ssh.js"
import { type ExecOptions, type ExecResult, RemoteSshError } from "./sessions/remote-ssh.js"

const CREDS = { connectToken: "ctok", expiresAt: "2030-01-01T00:00:00Z", wsUrl: "wss://w.example", host: "w.example" }
const TARGET: WorkspaceTarget = { id: "w-1", name: "alpha", status: "active" }
const CLONE = { httpsUrl: "https://github.com/acme/widgets.git", branch: "feat-x", dir: "widgets" }
const PLAN = { clone: CLONE, repo: "acme/widgets", notices: ["Starting a session in alpha on acme/widgets (feat-x)."] }

const CHAT: SavedChatNode = {
	workspaceId: "w-1",
	workspaceName: "alpha",
	chatId: "01a263ff-b912-72d9-a558-a5bdb1047e9a",
	title: "Fix",
	cwd: "/home/sandbox/repo",
}
const CHAT_PATH = `/home/sandbox/.config/kimchi/harness/sessions/--x--/2026_${CHAT.chatId}.jsonl`

interface FakeState {
	prepare: string
	/** Exit code of has-session. */
	exists: number
	create: ExecResult
	/** What list-sessions prints. */
	list: string
	listResult?: () => Promise<ExecResult>
	/** What the script that looks for a chat prints. */
	locate: string
	prepareResult?: () => Promise<ExecResult>
	existsError?: Error
}

let state: FakeState
let ssh: ReturnType<typeof makeSsh>

function prepareOutput(over: { tmux?: string; kimchi?: string; clone?: string; cwd?: string; extra?: string } = {}) {
	return [
		`tmux=${over.tmux ?? "tmux 3.4"}`,
		`kimchi=${over.kimchi ?? "/usr/local/bin/kimchi"}`,
		`clone=${over.clone ?? "cloned"}`,
		...(over.extra ? [over.extra] : []),
		`cwd=${over.cwd ?? "/home/sandbox/widgets"}`,
		"",
	].join("\n")
}

/** Answers the prepare, create and has-session calls from `state`. */
function makeSsh() {
	return {
		exec: vi.fn(async (_target: unknown, command: string, opts: ExecOptions): Promise<ExecResult> => {
			if (command === "bash -s" && opts.stdin?.includes("harness/sessions/")) {
				return { stdout: state.locate, stderr: "", code: 0 }
			}
			if (command.includes(" list-sessions ")) {
				return state.listResult ? state.listResult() : { stdout: state.list, stderr: "", code: 0 }
			}
			if (command === "bash -s") {
				if (state.prepareResult) return state.prepareResult()
				return { stdout: state.prepare, stderr: "", code: 0 }
			}
			if (command.includes(" new-session ")) return state.create
			if (command.includes(" has-session ")) {
				if (state.existsError) throw state.existsError
				return { stdout: "", stderr: "", code: state.exists }
			}
			return { stdout: "", stderr: "", code: 0 }
		}),
		interactiveArgv: vi.fn((target: { host: string }, command: string) => ({
			cmd: "ssh" as const,
			args: [target.host, command],
			env: { FAKE: "1" },
		})),
	}
}

function makeCtx(over: Partial<TeleportContext> = {}): { ctx: TeleportContext; ui: ExtensionUIContext } {
	const { ui } = createContext()
	const ctx: TeleportContext = {
		credentials: { token: "tok" },
		endpoint: "http://api",
		cwd: "/work/My Project",
		configPath: "/cfg/config.json",
		mode: "tui",
		ui,
		...over,
	}
	return { ctx, ui }
}

function notices(ui: ExtensionUIContext, severity: "info" | "warning" | "error"): string[] {
	return vi
		.mocked(ui.notify)
		.mock.calls.filter(([, s]) => s === severity)
		.map(([text]) => text)
}

function execCommands(): string[] {
	return ssh.exec.mock.calls.map((c) => c[1])
}

/** The remote command of the one interactive ssh call. */
function attachedCommand(): string {
	const args = m.runChild.mock.calls.at(-1)?.[0]?.args as string[] | undefined
	return args?.[1] ?? ""
}

let host: ReturnType<typeof createSideChatHost>["host"]

beforeEach(() => {
	for (const fn of Object.values(m)) if (typeof fn === "function") fn.mockReset()
	for (const fn of Object.values(m.progress)) fn.mockReset()
	vi.stubEnv("TMUX", "")
	vi.stubEnv("TERM_PROGRAM", "ghostty")
	state = {
		prepare: prepareOutput(),
		exists: 0,
		create: { stdout: "", stderr: "", code: 0 },
		list: "tmux=tmux 3.4\n",
		locate: `path=${CHAT_PATH}\ncwd=/home/sandbox/repo\n`,
	}
	ssh = makeSsh()
	host = createSideChatHost().host
	m.createRemoteSsh.mockReturnValue(ssh)
	m.planClone.mockResolvedValue(PLAN)
	m.planResumeDir.mockResolvedValue(undefined)
	m.connectWorkspace.mockResolvedValue(CREDS)
	m.provisionWorkspace.mockResolvedValue([])
	m.runChild.mockResolvedValue(0)
	m.getSideChatHost.mockReturnValue(host)
	m.missingHarnessMembers.mockReturnValue([])
	m.createTeleportProgress.mockReturnValue(m.progress)
	m.getKittyKeyboardSupport.mockReturnValue(true)
	m.detectColorMode.mockReturnValue("truecolor")
})

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("newSessionName", () => {
	it("slugs the folder name and adds the suffix", () => {
		expect(newSessionName("/work/My Project", "abc123")).toBe("my-project-abc123")
	})

	it("uses kimchi when the folder has no usable characters", () => {
		expect(newSessionName("/", "abc123")).toBe("kimchi-abc123")
		expect(newSessionName("/work/__", "abc123")).toBe("kimchi-abc123")
	})

	it("caps the name at 40 characters without a dangling dash", () => {
		const name = newSessionName(`/work/${"a".repeat(32)}-tail-part`, "abc123")
		expect(name.length).toBeLessThanOrEqual(40)
		expect(name).toBe(`${"a".repeat(32)}-abc123`)
	})

	it("adds six random lowercase letters or digits by default", () => {
		for (let i = 0; i < 20; i++) expect(newSessionName("/work/proj")).toMatch(/^proj-[a-z0-9]{6}$/)
	})
})

describe("sessionProgressHeader", () => {
	it.each([
		["start", "active", "Starting a session in alpha"],
		["start", "idle", "Starting a session in alpha"],
		["start", "hibernated", "Resuming alpha to start a session"],
		["start", "starting", "Waiting for alpha to start"],
		["open", "active", "Opening a chat in alpha"],
		["open", "idle", "Opening a chat in alpha"],
		["open", "hibernated", "Resuming alpha to open the chat"],
		["open", "starting", "Waiting for alpha to start"],
		["connect", "active", "Connecting to alpha"],
		["connect", "idle", "Connecting to alpha"],
		["connect", "hibernated", "Resuming alpha to connect"],
		["connect", "starting", "Waiting for alpha to start"],
	] as const)("%s in a %s workspace → %s", (action, status, header) => {
		expect(sessionProgressHeader(action, "alpha", status)).toBe(header)
	})

	it("keeps the workspace name as given", () => {
		expect(sessionProgressHeader("start", "QA Fix 1", "active")).toBe("Starting a session in QA Fix 1")
	})
})

describe("progress and handover copy", () => {
	it("has a hint that offers no key, and a banner that names the workspace", () => {
		expect(SESSION_PROGRESS_HINT).toBe("Keys are paused until this finishes.")
		expect(connectingBanner("QA Fix 1")).toBe("Connecting to QA Fix 1…")
	})

	it.each([
		["startNewSession", "Starting a session in alpha", (ctx: TeleportContext) => startNewSession(ctx, TARGET)],
		["openSavedChat", "Opening a chat in alpha", (ctx: TeleportContext) => openSavedChat(ctx, TARGET, CHAT)],
		[
			"attachSession",
			"Connecting to alpha",
			(ctx: TeleportContext) => attachSession(ctx, TARGET, { sessionName: "fix-login", cwd: "/home/sandbox/repo" }),
		],
	] as const)("%s shows its header and the hint, and hands over with the banner", async (_name, header, run) => {
		const { ctx } = makeCtx()
		await run(ctx)
		expect(m.createTeleportProgress).toHaveBeenCalledTimes(1)
		expect(m.createTeleportProgress).toHaveBeenCalledWith(ctx.ui, {
			title: "Remote workspace",
			header,
			hint: "Keys are paused until this finishes.",
		})
		expect(m.runChild).toHaveBeenCalledTimes(1)
		expect(m.runChild.mock.calls[0]?.[0]?.banner).toBe("Connecting to alpha…")
	})
})

describe("after-leave copy", () => {
	it("uses the exact text for each outcome", () => {
		expect(leftRunningNotice("s-1", "alpha")).toBe(
			"Left s-1 in alpha. It keeps running. Open /remote-workspaces to return.",
		)
		expect(endedNotice("s-1", "alpha")).toBe(
			"Session s-1 in alpha ended. To continue a saved chat, open /remote-workspaces.",
		)
		expect(leftNotice("s-1", "alpha")).toBe("Left s-1 in alpha.")
	})
})

describe("startNewSession: tmux", () => {
	it("sends the server's own name on the wake and shows the cleaned one everywhere else", async () => {
		const { ctx } = makeCtx()
		await startNewSession(ctx, { ...TARGET, name: "a b", rawName: "a  b" })
		expect(m.connectWorkspace.mock.calls[0]?.[0]).toMatchObject({ workspaceName: "a  b" })
		expect(ssh.exec.mock.calls[0]?.[0]).toMatchObject({ workspaceName: "a b" })
		expect(execCommands()[1]).toContain("KIMCHI_WORKSPACE_NAME=a b'")
	})

	it("plans the clone, wakes, provisions, prepares, creates the tmux session, then attaches", async () => {
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)

		expect(m.planClone).toHaveBeenCalledWith({ cwd: "/work/My Project", workspaceName: "alpha", signal: undefined })
		expect(notices(ui, "info")[0]).toBe("Starting a session in alpha on acme/widgets (feat-x).")
		const input = m.connectWorkspace.mock.calls[0]?.[0]
		expect(input).toEqual({
			workspaceId: "w-1",
			workspaceName: "alpha",
			cwd: "/work/My Project",
			credentials: { token: "tok" },
			endpoint: "http://api",
			configPath: "/cfg/config.json",
			signal: undefined,
		})
		expect(m.provisionWorkspace).toHaveBeenCalledWith(input, CREDS, expect.any(Object))

		const [prepareTarget, , prepareOpts] = ssh.exec.mock.calls[0] ?? []
		expect(prepareTarget).toEqual({
			workspaceName: "alpha",
			host: "w.example",
			credentials: { token: "tok" },
		})
		expect(prepareOpts?.stdin).toContain("https://github.com/acme/widgets.git")
		expect(m.progress.step).toHaveBeenCalledWith(PREPARE_STEP)

		const commands = execCommands()
		expect(commands[0]).toBe("bash -s")
		expect(commands[1]).toMatch(/ new-session -d -s 'widgets-[a-z0-9]{6}' -c '\/home\/sandbox\/widgets' /)
		expect(commands[1]).toContain("bash -lc 'printf \"Starting kimchi…\\r\"; exec kimchi'")
		const name = /-s '([a-z0-9-]+)'/.exec(commands[1] ?? "")?.[1] ?? ""

		expect(m.runChild).toHaveBeenCalledTimes(1)
		const child = m.runChild.mock.calls[0]?.[0]
		expect(child.cmd).toBe("ssh")
		expect(child.env).toEqual({ FAKE: "1" })
		expect(child.tui).toBe(host.ui)
		expect(attachedCommand()).toContain(` -T 'RGB,extkeys,clipboard' attach-session -t '=${name}'`)
		expect(ssh.exec.mock.invocationCallOrder[1]).toBeLessThan(m.runChild.mock.invocationCallOrder[0] ?? 0)
		expect(m.progress.stop.mock.invocationCallOrder[0]).toBeLessThan(m.runChild.mock.invocationCallOrder[0] ?? 0)

		expect(commands[2]).toContain(`has-session -t '=${name}'`)
		expect(notices(ui, "info").at(-1)).toBe(leftRunningNotice(name, "alpha"))
		expect(notices(ui, "warning")).toEqual([])
	})

	it("shows nothing while the terminal belongs to ssh", async () => {
		const { ctx, ui } = makeCtx()
		let during = -1
		m.runChild.mockImplementation(async () => {
			during = vi.mocked(ui.notify).mock.calls.length
			return 0
		})
		await startNewSession(ctx, TARGET)
		expect(vi.mocked(ui.notify).mock.calls.length).toBe(during + 1)
	})

	it("leaves out the -T features the local terminal lacks", async () => {
		m.detectColorMode.mockReturnValue("256color")
		m.getKittyKeyboardSupport.mockReturnValue(undefined)
		vi.stubEnv("TERM_PROGRAM", "Apple_Terminal")
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(attachedCommand()).not.toContain(" -T ")
		expect(attachedCommand()).toMatch(/^exec tmux .* attach-session -t '=widgets-[a-z0-9]{6}'$/)
	})

	it("says the session ended when tmux no longer has it", async () => {
		state.exists = 1
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(notices(ui, "info").at(-1)).toMatch(/^Session widgets-[a-z0-9]{6} in alpha ended\. To continue a saved chat/)
	})

	it.each([
		["ssh fails", { exists: 255 }],
		["ssh throws", { existsError: new RemoteSshError("timeout", "ssh timed out after 8000 ms") }],
	])("only says the user left when %s after leaving", async (_label, over) => {
		Object.assign(state, over)
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(notices(ui, "info").at(-1)).toMatch(/^Left widgets-[a-z0-9]{6} in alpha\.$/)
	})

	it("refuses when tmux cannot create the session, and hands nothing over", async () => {
		state.create = { stdout: "", stderr: "duplicate session: x\n", code: 1 }
		const { ctx, ui } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")[0]).toMatch(/^Could not start session widgets-[a-z0-9]{6}: duplicate session: x$/)
		expect(m.runChild).not.toHaveBeenCalled()
		expect(m.progress.stop).toHaveBeenCalled()
	})

	it("names the step when ssh times out while creating the session", async () => {
		ssh.exec.mockImplementation(async (_t: unknown, command: string) => {
			if (command === "bash -s") return { stdout: state.prepare, stderr: "", code: 0 }
			throw new RemoteSshError("timeout", "ssh timed out after 20000 ms")
		})
		const { ctx, ui } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")[0]).toMatch(
			/^Could not start session widgets-[a-z0-9]{6}: ssh timed out after 20000 ms$/,
		)
	})
})

describe("startNewSession: plain ssh", () => {
	it.each([
		["missing", "none"],
		["older than 3.2", "tmux 3.1"],
	])("warns before the handover when tmux is %s, then runs kimchi over plain ssh", async (_label, tmux) => {
		state.prepare = prepareOutput({ tmux })
		const { ctx, ui } = makeCtx()
		let warnedBefore = false
		m.runChild.mockImplementation(async () => {
			warnedBefore = notices(ui, "warning").includes(NO_TMUX_NOTICE)
			return 0
		})
		await startNewSession(ctx, TARGET)
		expect(warnedBefore).toBe(true)
		expect(execCommands()).toEqual(["bash -s"])
		// The local warning is hidden during the session, so the remote screen prints it first.
		expect(attachedCommand()).toBe(
			`printf '%s\\n\\n' '${NO_TMUX_NOTICE}'; cd '/home/sandbox/widgets' && exec bash -lc 'printf "Starting kimchi…\\r"; exec kimchi'`,
		)
		expect(notices(ui, "info").at(-1)).toMatch(/^Session widgets-[a-z0-9]{6} in alpha ended\. To continue a saved chat/)
	})
})

describe("startNewSession: prepare results", () => {
	it("refuses when kimchi is not installed, and hands nothing over", async () => {
		state.prepare = prepareOutput({ kimchi: "none" })
		const { ctx, ui } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")).toEqual(["kimchi is not installed in alpha. Open a shell (Enter) to check."])
		expect(execCommands()).toEqual(["bash -s"])
		expect(m.runChild).not.toHaveBeenCalled()
		expect(m.progress.stop).toHaveBeenCalled()
	})

	it("warns with git's last error line when the clone fails, and starts in the home folder", async () => {
		state.prepare = prepareOutput({
			clone: "failed",
			cwd: "/home/sandbox",
			extra: "clone_error=Cloning into '/home/sandbox/widgets'...\nclone_error=fatal: repository not found",
		})
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(notices(ui, "warning")).toEqual([
			"Could not clone acme/widgets: fatal: repository not found. The session started in the workspace home.",
		])
		expect(execCommands()[1]).toContain(" -c '/home/sandbox' ")
		expect(m.runChild).toHaveBeenCalledTimes(1)
	})

	it("shows the clone failure on the remote screen, where the user is while attached", async () => {
		state.prepare = prepareOutput({
			clone: "failed",
			cwd: "/home/sandbox",
			extra: "clone_error=fatal: repository not found",
		})
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(attachedCommand()).toMatch(
			/attach-session -t '=sandbox-[a-z0-9]{6}' \\; display-message -d 4000 'Could not clone acme\/widgets\. Started in home\. Leave to see why\.'$/,
		)
	})

	it("joins the clone failure and the no-tmux notice into one line before kimchi starts", async () => {
		state.prepare = prepareOutput({
			tmux: "none",
			clone: "failed",
			cwd: "/home/sandbox",
			extra: "clone_error=fatal: repository not found",
		})
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(attachedCommand()).toBe(
			`printf '%s\\n\\n' 'Could not clone acme/widgets: fatal: repository not found. The session started in the workspace home. · ${NO_TMUX_NOTICE}'; cd '/home/sandbox' && exec bash -lc 'printf "Starting kimchi…\\r"; exec kimchi'`,
		)
	})

	it("shows no remote notice when the existing folder was reused", async () => {
		state.prepare = prepareOutput({ clone: "existing" })
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(attachedCommand()).not.toContain("display-message")
	})

	it("says 'unknown error' when a failed clone left no error text", async () => {
		state.prepare = prepareOutput({ clone: "failed", cwd: "/home/sandbox" })
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(notices(ui, "warning")).toEqual([
			"Could not clone acme/widgets: unknown error. The session started in the workspace home.",
		])
	})

	it("names the existing folder it reused in the notice after leaving", async () => {
		state.prepare = prepareOutput({ clone: "existing" })
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		const last = notices(ui, "info").at(-1) ?? ""
		expect(last.split("\n")).toEqual([expect.stringMatching(/^Left widgets-/), "Using the existing folder ~/widgets."])
		expect(notices(ui, "warning")).toEqual([])
	})

	it("starts in the home folder without a clone note when the folder is no git repo", async () => {
		m.planClone.mockResolvedValue({ notices: ["Starting a session in alpha. Nothing is cloned."] })
		state.prepare = prepareOutput({ clone: "none", cwd: "/home/sandbox" })
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(ssh.exec.mock.calls[0]?.[2].stdin).toContain("echo clone=none")
		expect(execCommands()[1]).toMatch(/-s 'sandbox-[a-z0-9]{6}'/)
		expect(notices(ui, "warning")).toEqual([])
		expect(notices(ui, "info").at(-1)).not.toContain("existing folder")
	})

	it("refuses with ssh's error when the prepare call fails", async () => {
		state.prepareResult = async () => ({ stdout: "", stderr: "Connection closed by remote host\n", code: 255 })
		const { ctx, ui } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")).toEqual(["Could not prepare alpha: Connection closed by remote host"])
		expect(m.runChild).not.toHaveBeenCalled()
	})

	it("names the step when the prepare call times out", async () => {
		state.prepareResult = async () => {
			throw new RemoteSshError("timeout", "ssh timed out after 120000 ms")
		}
		const { ctx, ui } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")).toEqual(["Could not prepare alpha: ssh timed out after 120000 ms"])
	})

	it("rethrows an abort without a notice", async () => {
		const controller = new AbortController()
		const abort = new RemoteSshError("aborted", "ssh was cancelled")
		state.prepareResult = async () => {
			controller.abort()
			throw abort
		}
		const { ctx, ui } = makeCtx({ signal: controller.signal })
		await expect(startNewSession(ctx, TARGET)).rejects.toBe(abort)
		expect(notices(ui, "error")).toEqual([])
		expect(m.progress.stop).toHaveBeenCalled()
	})
})

describe("startNewSession: resume", () => {
	it("skips the clone plan and starts kimchi --resume in the home folder", async () => {
		state.prepare = prepareOutput({ clone: "none", cwd: "/home/sandbox" })
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET, { resume: true })
		expect(m.planClone).not.toHaveBeenCalled()
		expect(ssh.exec.mock.calls[0]?.[2].stdin).toContain("echo clone=none")
		const create = execCommands()[1] ?? ""
		expect(create).toMatch(/-s 'resume-[a-z0-9]{6}' -c '\/home\/sandbox' /)
		expect(create).toContain("bash -lc 'printf \"Starting kimchi…\\r\"; exec kimchi --resume'")
		expect(notices(ui, "info")).toEqual([expect.stringMatching(/^Left resume-[a-z0-9]{6} in alpha\. It keeps running/)])
	})

	it("resumes in the repo's folder and shows no clone notice", async () => {
		m.planResumeDir.mockResolvedValue("widgets")
		state.prepare = prepareOutput({ clone: "existing", cwd: "/home/sandbox/widgets" })
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET, { resume: true })
		expect(ssh.exec.mock.calls[0]?.[2].stdin).toContain(`dir="$HOME"/'widgets'`)
		expect(ssh.exec.mock.calls[0]?.[2].stdin).not.toContain("git clone")
		expect(execCommands()[1]).toMatch(/-s 'resume-[a-z0-9]{6}' -c '\/home\/sandbox\/widgets' /)
		expect(notices(ui, "info").join("\n")).not.toContain("existing folder")
	})

	it("resumes in the repo's folder over plain ssh too", async () => {
		m.planResumeDir.mockResolvedValue("widgets")
		state.prepare = prepareOutput({ tmux: "none", clone: "existing", cwd: "/home/sandbox/widgets" })
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET, { resume: true })
		expect(attachedCommand()).toContain(
			"cd '/home/sandbox/widgets' && exec bash -lc 'printf \"Starting kimchi…\\r\"; exec kimchi --resume'",
		)
	})

	it("uses --resume over plain ssh too", async () => {
		state.prepare = prepareOutput({ tmux: "none", clone: "none", cwd: "/home/sandbox" })
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET, { resume: true })
		expect(attachedCommand()).toBe(
			`printf '%s\\n\\n' '${NO_TMUX_NOTICE}'; cd '/home/sandbox' && exec bash -lc 'printf "Starting kimchi…\\r"; exec kimchi --resume'`,
		)
	})
})

describe("inside local tmux", () => {
	// The startup check already warns about a wrong tmux setting.
	beforeEach(() => {
		vi.stubEnv("TMUX", "/tmp/tmux-1000/default,1234,0")
	})

	it("adds no hint to a new session", async () => {
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(notices(ui, "info").join("\n")).not.toContain("tmux")
		expect(attachedCommand()).not.toContain("display-message")
	})

	it("adds no hint to an attach", async () => {
		const SESSION = { sessionName: "fix-login", cwd: "/home/sandbox/repo" }
		const { ctx, ui } = makeCtx()
		await attachSession(ctx, TARGET, SESSION)
		expect(notices(ui, "info")).toEqual([leftRunningNotice("fix-login", "alpha")])
		expect(attachedCommand()).not.toContain("display-message")
	})
})

describe("startNewSession: connect and provisioning", () => {
	it("refuses with the connect error and closes the progress", async () => {
		m.connectWorkspace.mockRejectedValue(new ConnectError("not-ready", "The workspace did not start in time."))
		const { ctx, ui } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")).toEqual(["The workspace did not start in time."])
		expect(m.provisionWorkspace).not.toHaveBeenCalled()
		expect(ssh.exec).not.toHaveBeenCalled()
		expect(m.progress.stop).toHaveBeenCalled()
	})

	it("rethrows an unexpected connect error as is", async () => {
		const error = new Error("socket hang up")
		m.connectWorkspace.mockRejectedValue(error)
		const { ctx } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBe(error)
	})

	it("shows the wake copy for the workspace status", async () => {
		const { ctx } = makeCtx()
		await startNewSession(ctx, { ...TARGET, status: "hibernated" })
		expect(m.createTeleportProgress).toHaveBeenCalledWith(ctx.ui, {
			title: "Remote workspace",
			header: "Resuming alpha to start a session",
			hint: "Keys are paused until this finishes.",
		})
	})

	it("routes progress and notices from connect and provisioning to the overlay and the notices", async () => {
		m.connectWorkspace.mockImplementation(async (_input, cb) => {
			cb.onStep("Authenticating")
			cb.onStepDone("Authenticated")
			cb.onNotice("info", "fyi")
			return CREDS
		})
		m.provisionWorkspace.mockImplementation(async (_input, _creds, cb) => {
			cb.onNotice("warning", "Could not set git identity on sandbox: 500")
			return []
		})
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(m.progress.step).toHaveBeenCalledWith("Authenticating")
		expect(m.progress.complete).toHaveBeenCalledWith("Authenticated")
		expect(notices(ui, "info")).toContain("fyi")
		expect(notices(ui, "warning")).toEqual(["Could not set git identity on sandbox: 500"])
	})
})

describe("startNewSession: terminal and handover", () => {
	it("refuses outside the interactive terminal before planning anything", async () => {
		const { ctx, ui } = makeCtx({ mode: "rpc" })
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")).toEqual(["/remote-workspaces needs the interactive terminal."])
		expect(m.planClone).not.toHaveBeenCalled()
	})

	it("refuses when the live TUI is not reachable", async () => {
		m.getSideChatHost.mockReturnValue(undefined)
		const { ctx, ui } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")).toEqual(["/remote-workspaces needs the interactive terminal."])
	})

	it("names the missing harness members when the build cannot reach the screen", async () => {
		m.getSideChatHost.mockReturnValue(undefined)
		m.missingHarnessMembers.mockReturnValue(["ui", "editor"])
		const { ctx, ui } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")).toEqual([
			"/remote-workspaces cannot reach the Kimchi screen in this build (missing ui, editor). Update kimchi.",
		])
	})

	it("refuses without credentials", async () => {
		const { ctx, ui } = makeCtx({ credentials: { token: "" } })
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")).toEqual(["No credentials configured. Run `kimchi` and sign in (API key or SSO)."])
		expect(m.connectWorkspace).not.toHaveBeenCalled()
	})

	it("warns on an unusual ssh exit code and still says where the session is", async () => {
		m.runChild.mockResolvedValue(255)
		state.exists = 255
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(notices(ui, "warning")).toEqual(["ssh exited with code 255."])
		expect(notices(ui, "info").at(-1)).toMatch(/^Left widgets-[a-z0-9]{6} in alpha\.$/)
	})

	it.each([130, 143])("does not warn on exit code %i", async (code) => {
		m.runChild.mockResolvedValue(code)
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(notices(ui, "warning")).toEqual([])
	})

	it("refuses when ssh cannot start", async () => {
		m.runChild.mockRejectedValue(new Error("spawn ssh ENOENT"))
		const { ctx, ui } = makeCtx()
		await expect(startNewSession(ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")).toEqual(["Failed to launch ssh: spawn ssh ENOENT"])
	})
})

describe("attachSession", () => {
	const SESSION = { sessionName: "fix-login", cwd: "/home/sandbox/repo" }

	it("wakes the workspace without provisioning, checks the session, attaches and reports", async () => {
		const { ctx, ui } = makeCtx()
		await expect(attachSession(ctx, TARGET, SESSION)).resolves.toBe("attached")
		expect(m.connectWorkspace).toHaveBeenCalledTimes(1)
		expect(m.provisionWorkspace).not.toHaveBeenCalled()
		expect(m.planClone).not.toHaveBeenCalled()
		expect(execCommands()[0]).toContain("has-session -t '=fix-login'")
		expect(attachedCommand()).toContain(" -T 'RGB,extkeys,clipboard' attach-session -t '=fix-login'")
		expect(m.progress.stop.mock.invocationCallOrder[0]).toBeLessThan(m.runChild.mock.invocationCallOrder[0] ?? 0)
		expect(notices(ui, "info")).toEqual([leftRunningNotice("fix-login", "alpha")])
	})

	it.each([
		["hibernated", "Resuming alpha to connect"],
		["starting", "Waiting for alpha to start"],
	] as const)("names the wake for a %s workspace in the header", async (status, header) => {
		const { ctx } = makeCtx()
		await attachSession(ctx, { ...TARGET, status }, SESSION)
		expect(m.createTeleportProgress.mock.calls[0]?.[1]).toMatchObject({ header })
	})

	it("warns and hands nothing over when the session is gone", async () => {
		state.exists = 1
		const { ctx, ui } = makeCtx()
		await expect(attachSession(ctx, TARGET, SESSION)).resolves.toBe("gone")
		expect(notices(ui, "warning")).toEqual(["Session fix-login is no longer running."])
		expect(m.runChild).not.toHaveBeenCalled()
		expect(m.progress.stop).toHaveBeenCalled()
	})

	it("still attaches when the check cannot tell", async () => {
		state.existsError = new RemoteSshError("timeout", "ssh timed out after 8000 ms")
		const { ctx, ui } = makeCtx()
		await expect(attachSession(ctx, TARGET, SESSION)).resolves.toBe("attached")
		expect(m.runChild).toHaveBeenCalledTimes(1)
		expect(notices(ui, "info")).toEqual([leftNotice("fix-login", "alpha")])
	})

	it("says the session ended when the user quit kimchi inside it", async () => {
		let checks = 0
		ssh.exec.mockImplementation(async () => ({ stdout: "", stderr: "", code: checks++ === 0 ? 0 : 1 }))
		const { ctx, ui } = makeCtx()
		await attachSession(ctx, TARGET, SESSION)
		expect(notices(ui, "info")).toEqual([endedNotice("fix-login", "alpha")])
	})

	it("refuses with the connect error", async () => {
		m.connectWorkspace.mockRejectedValue(new ConnectError("auth", "Authentication failed: 401"))
		const { ctx, ui } = makeCtx()
		await expect(attachSession(ctx, TARGET, SESSION)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")).toEqual(["Authentication failed: 401"])
		expect(m.runChild).not.toHaveBeenCalled()
	})

	it("refuses outside the interactive terminal", async () => {
		const { ctx } = makeCtx({ mode: "print" })
		await expect(attachSession(ctx, TARGET, SESSION)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(m.connectWorkspace).not.toHaveBeenCalled()
	})
})

describe("local package notice in the remote session", () => {
	const SOURCES = ["./packages/team-tools", "file:///Users/me/my-package"]
	const SHORT = "2 local packages not copied: team-tools, my-package. Leave to see details."
	/** What plainAttachCommand prints: the full warning on one line. */
	const flat = (text: string) => text.replace(/\s*\n\s*/g, " ").trim()

	beforeEach(() => {
		m.provisionWorkspace.mockResolvedValue(SOURCES)
	})

	it("shows one short local package message in a new tmux session", async () => {
		const { ctx, ui } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(attachedCommand()).toMatch(
			/attach-session -t '=widgets-[a-z0-9]{6}' \\; display-message -d 4000 '2 local packages not copied: team-tools, my-package\. Leave to see details\.'$/,
		)
		expect(attachedCommand().split("display-message")).toHaveLength(2)
		// provisionWorkspace owns the local warning, so the session adds none.
		expect(notices(ui, "warning")).toEqual([])
	})

	it("prints the full local package warning before kimchi starts over plain ssh", async () => {
		state.prepare = prepareOutput({ tmux: "none" })
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(attachedCommand()).toBe(
			`printf '%s\\n\\n' '${flat(formatLocalPackagesWarning(SOURCES))} · ${NO_TMUX_NOTICE}'; cd '/home/sandbox/widgets' && exec bash -lc 'printf "Starting kimchi…\\r"; exec kimchi'`,
		)
	})

	it("shows the same short message when a saved chat opens in a new tmux session", async () => {
		const { ctx } = makeCtx()
		await openSavedChat(ctx, TARGET, CHAT)
		expect(attachedCommand()).toMatch(
			/attach-session -t '=repo-[a-z0-9]{6}' \\; display-message -d 4000 '2 local packages not copied: team-tools, my-package\. Leave to see details\.'$/,
		)
	})

	it("shows the same short message when a saved chat attaches to its running session", async () => {
		state.list = `tmux=tmux 3.4\nbusy\t1\t2\t0\t/home/sandbox/repo\nchat=busy\t047e9a\n`
		const { ctx } = makeCtx()
		await openSavedChat(ctx, TARGET, CHAT)
		expect(attachedCommand()).toContain(`attach-session -t '=busy' \\; display-message -d 4000 '${SHORT}'`)
	})

	it("prints the full warning when a saved chat opens over plain ssh", async () => {
		state.prepare = prepareOutput({ tmux: "none", clone: "none" })
		const { ctx } = makeCtx()
		await openSavedChat(ctx, TARGET, CHAT)
		expect(attachedCommand()).toMatch(
			new RegExp(
				`^printf '%s\\\\n\\\\n' '${escapeRe(flat(formatLocalPackagesWarning(SOURCES)))} · ${escapeRe(NO_TMUX_NOTICE)}'; `,
			),
		)
	})

	it("keeps the clone failure next to the package message in tmux", async () => {
		state.prepare = prepareOutput({ clone: "failed", cwd: "/home/sandbox", extra: "clone_error=fatal: nope" })
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(attachedCommand()).toMatch(
			/ \\; display-message -d 4000 'Could not clone acme\/widgets\. Started in home\. Leave to see why\. · 2 local packages not copied: team-tools, my-package\. Leave to see details\.'$/,
		)
	})

	it("keeps the clone failure, the package warning and the no-tmux notice over plain ssh", async () => {
		state.prepare = prepareOutput({
			tmux: "none",
			clone: "failed",
			cwd: "/home/sandbox",
			extra: "clone_error=fatal: nope",
		})
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(attachedCommand()).toBe(
			`printf '%s\\n\\n' 'Could not clone acme/widgets: fatal: nope. The session started in the workspace home. · ${flat(formatLocalPackagesWarning(SOURCES))} · ${NO_TMUX_NOTICE}'; cd '/home/sandbox' && exec bash -lc 'printf "Starting kimchi…\\r"; exec kimchi'`,
		)
	})

	it("passes quotes, % and # through the tmux escaping", async () => {
		m.provisionWorkspace.mockResolvedValue(["./it's 100%#1"])
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(attachedCommand()).toContain(
			`display-message -d 4000 '1 local package not copied: it'\\''s 100%%##1. Leave to see details.'`,
		)
	})

	it("passes quotes, % and # through the plain ssh quoting", async () => {
		m.provisionWorkspace.mockResolvedValue(["./it's 100%#1"])
		state.prepare = prepareOutput({ tmux: "none" })
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(attachedCommand()).toContain(`Local package not copied to this workspace: ./it'\\''s 100%#1 Kimchi will not`)
	})

	it("adds no package message when nothing was omitted", async () => {
		m.provisionWorkspace.mockResolvedValue([])
		const { ctx } = makeCtx()
		await startNewSession(ctx, TARGET)
		expect(attachedCommand()).not.toContain("display-message")
		await openSavedChat(ctx, TARGET, CHAT)
		expect(attachedCommand()).not.toContain("display-message")
	})

	it("adds no package message on reattach, which copies no config", async () => {
		const { ctx } = makeCtx()
		await attachSession(ctx, TARGET, { sessionName: "fix-login", cwd: "/home/sandbox/repo" })
		expect(m.provisionWorkspace).not.toHaveBeenCalled()
		expect(attachedCommand()).not.toContain("display-message")
	})
})

function escapeRe(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

describe("raw input capture while the progress is open", () => {
	/** Records the capture during connect and at the ssh handover. */
	function recordCapture() {
		const seen: { connect?: boolean; handover?: boolean } = {}
		m.connectWorkspace.mockImplementation(async () => {
			seen.connect = isRawInputCaptureActive()
			return CREDS
		})
		m.runChild.mockImplementation(async () => {
			seen.handover = isRawInputCaptureActive()
			return 0
		})
		return seen
	}

	it("holds it while a new session starts, and releases it before ssh takes the terminal", async () => {
		const seen = recordCapture()
		await startNewSession(makeCtx().ctx, TARGET)
		expect(seen).toEqual({ connect: true, handover: false })
		expect(isRawInputCaptureActive()).toBe(false)
	})

	it("releases it when a new session is refused", async () => {
		state.prepare = prepareOutput({ kimchi: "none" })
		await expect(startNewSession(makeCtx().ctx, TARGET)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(isRawInputCaptureActive()).toBe(false)
	})

	it("holds it while a saved chat opens, and releases it before ssh takes the terminal", async () => {
		const seen = recordCapture()
		await openSavedChat(makeCtx().ctx, TARGET, CHAT)
		expect(seen).toEqual({ connect: true, handover: false })
		expect(isRawInputCaptureActive()).toBe(false)
	})

	it("releases it when the open asks the caller about an unknown session", async () => {
		state.list = "tmux=tmux 3.4\nbusy\t1\t2\t0\t/home/sandbox/repo\n"
		await expect(openSavedChat(makeCtx().ctx, TARGET, CHAT)).resolves.toBe("unknown")
		expect(isRawInputCaptureActive()).toBe(false)
	})

	it("holds it while an attach connects, and releases it before ssh takes the terminal", async () => {
		const seen = recordCapture()
		await attachSession(makeCtx().ctx, TARGET, { sessionName: "fix-login" })
		expect(seen).toEqual({ connect: true, handover: false })
		expect(isRawInputCaptureActive()).toBe(false)
	})

	it("releases it when an attach is refused", async () => {
		m.connectWorkspace.mockRejectedValue(new ConnectError("auth", "Authentication failed: 401"))
		await expect(attachSession(makeCtx().ctx, TARGET, { sessionName: "fix-login" })).rejects.toBeInstanceOf(
			TeleportRefusal,
		)
		expect(isRawInputCaptureActive()).toBe(false)
	})
})

describe("openSavedChat", () => {
	const row = (name: string) => `${name}\t1\t2\t0\t/home/sandbox/repo\n`

	it("starts the chat in a new tmux session in its folder, and clones nothing", async () => {
		const { ctx, ui } = makeCtx()
		await expect(openSavedChat(ctx, TARGET, CHAT)).resolves.toBe("opened")
		expect(m.planClone).not.toHaveBeenCalled()
		expect(m.provisionWorkspace).toHaveBeenCalled()
		const prepare = ssh.exec.mock.calls.find((c) => c[1] === "bash -s")
		expect(prepare?.[2].stdin).not.toContain("git clone")
		const create = execCommands().find((c) => c.includes(" new-session ")) ?? ""
		expect(create).toMatch(/ -s 'repo-[a-z0-9]{6}' -c '\/home\/sandbox\/repo' /)
		expect(create).toContain(
			`bash -lc 'printf "Starting kimchi…\\r"; exec kimchi --session "$1"' kimchi '${CHAT_PATH}'`,
		)
		const name = /-s '([a-z0-9-]+)'/.exec(create)?.[1] ?? ""
		expect(attachedCommand()).toContain(`attach-session -t '=${name}'`)
		expect(notices(ui, "info").at(-1)).toBe(leftRunningNotice(name, "alpha"))
	})

	it("attaches when the chat runs already", async () => {
		state.list = `tmux=tmux 3.4\n${row("busy")}${row("other")}chat=busy\t047e9a\n`
		const { ctx } = makeCtx()
		await expect(openSavedChat(ctx, TARGET, CHAT)).resolves.toBe("opened")
		expect(execCommands().some((c) => c.includes(" new-session "))).toBe(false)
		expect(attachedCommand()).toContain("attach-session -t '=busy'")
	})

	it("asks the caller when a running session's chat is unknown", async () => {
		state.list = `tmux=tmux 3.4\n${row("other")}`
		const { ctx } = makeCtx()
		await expect(openSavedChat(ctx, TARGET, CHAT)).resolves.toBe("unknown")
		expect(execCommands().some((c) => c.includes(" new-session "))).toBe(false)
		expect(m.runChild).not.toHaveBeenCalled()
		expect(m.progress.stop).toHaveBeenCalled()
	})

	it("opens next to an unknown session when the caller allows it", async () => {
		state.list = `tmux=tmux 3.4\n${row("other")}`
		const { ctx } = makeCtx()
		await expect(openSavedChat(ctx, TARGET, CHAT, { allowUnknown: true })).resolves.toBe("opened")
		expect(execCommands().some((c) => c.includes(" new-session "))).toBe(true)
	})

	it("opens next to a session that runs another chat", async () => {
		state.list = `tmux=tmux 3.4\n${row("other")}chat=other\tffffff\n`
		const { ctx } = makeCtx()
		await expect(openSavedChat(ctx, TARGET, CHAT)).resolves.toBe("opened")
	})

	it("warns and starts nothing when the chat is gone", async () => {
		state.locate = "cwd=/home/sandbox\n"
		const { ctx, ui } = makeCtx()
		await expect(openSavedChat(ctx, TARGET, CHAT)).resolves.toBe("gone")
		expect(notices(ui, "warning")).toEqual([chatGoneNotice("alpha")])
		expect(chatGoneNotice("alpha")).toBe("This chat no longer exists in alpha.")
		expect(m.runChild).not.toHaveBeenCalled()
		expect(m.progress.stop).toHaveBeenCalled()
	})

	it("runs over plain ssh without tmux, and looks for no sessions", async () => {
		state.prepare = prepareOutput({ tmux: "none", clone: "none" })
		const { ctx, ui } = makeCtx()
		await expect(openSavedChat(ctx, TARGET, CHAT)).resolves.toBe("opened")
		expect(execCommands().some((c) => c.includes("tmux"))).toBe(false)
		expect(attachedCommand()).toContain(
			`exec bash -lc 'printf "Starting kimchi…\\r"; exec kimchi --session "$1"' kimchi '${CHAT_PATH}'`,
		)
		expect(notices(ui, "warning")).toContain(NO_TMUX_NOTICE)
	})

	it("wakes a hibernated workspace", async () => {
		const { ctx } = makeCtx()
		await openSavedChat(ctx, { ...TARGET, status: "hibernated" }, CHAT)
		expect(m.connectWorkspace).toHaveBeenCalled()
		expect(m.createTeleportProgress.mock.calls[0]?.[1]).toMatchObject({ header: "Resuming alpha to open the chat" })
	})

	it("refuses and starts nothing when the running sessions cannot be read", async () => {
		state.listResult = async () => ({ stdout: "", stderr: "closed\n", code: 255 })
		const { ctx, ui } = makeCtx()
		await expect(openSavedChat(ctx, TARGET, CHAT)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(notices(ui, "error")[0]).toBe("Could not list sessions: closed")
		expect(m.runChild).not.toHaveBeenCalled()
		expect(m.progress.stop).toHaveBeenCalled()
	})

	it("refuses when kimchi is not installed", async () => {
		state.prepare = prepareOutput({ kimchi: "none" })
		const { ctx } = makeCtx()
		await expect(openSavedChat(ctx, TARGET, CHAT)).rejects.toBeInstanceOf(TeleportRefusal)
	})

	it("refuses outside the interactive terminal", async () => {
		const { ctx } = makeCtx({ mode: "print" })
		await expect(openSavedChat(ctx, TARGET, CHAT)).rejects.toBeInstanceOf(TeleportRefusal)
		expect(m.connectWorkspace).not.toHaveBeenCalled()
	})
})

describe("permission mode of the remote session", () => {
	const ENV = "KIMCHI_PERMISSIONS"
	const createdCommand = () => execCommands().find((c) => c.includes(" new-session ")) ?? ""

	it.each([
		"default",
		"plan",
		"auto",
		"yolo",
	] as const)("a new session with tmux starts in the local mode %s", async (mode) => {
		const { ctx } = makeCtx({ getPermissionMode: () => mode })
		await startNewSession(ctx, TARGET)
		expect(createdCommand()).toContain(` -e 'KIMCHI_PERMISSIONS=${mode}' -- bash -lc '`)
		expect(attachedCommand()).not.toContain(ENV)
	})

	it.each([
		"default",
		"plan",
		"auto",
		"yolo",
	] as const)("a new session without tmux starts in the local mode %s", async (mode) => {
		state.prepare = prepareOutput({ tmux: "none" })
		const { ctx } = makeCtx({ getPermissionMode: () => mode })
		await startNewSession(ctx, TARGET)
		expect(attachedCommand()).toContain(
			`cd '/home/sandbox/widgets' && export KIMCHI_PERMISSIONS='${mode}' && exec bash -lc '`,
		)
	})

	it("reads the mode when the session starts, not when the context is built", async () => {
		let mode: PermissionMode = "yolo"
		const { ctx } = makeCtx({ getPermissionMode: () => mode })
		mode = "plan"
		await startNewSession(ctx, TARGET)
		expect(createdCommand()).toContain("'KIMCHI_PERMISSIONS=plan'")
	})

	it.each([
		["the local mode is unknown", { getPermissionMode: () => undefined }],
		["the context cannot tell the mode", {}],
	])("passes nothing when %s", async (_label, over) => {
		const { ctx } = makeCtx(over)
		await startNewSession(ctx, TARGET)
		expect(createdCommand()).not.toBe("")
		expect(createdCommand()).not.toContain(ENV)
	})

	describe.each([
		["with tmux", "tmux 3.4"],
		["without tmux", "none"],
	])("%s", (_label, tmux) => {
		it.each([
			["the resume row", (ctx: TeleportContext) => startNewSession(ctx, TARGET, { resume: true })],
			["a saved chat", (ctx: TeleportContext) => openSavedChat(ctx, TARGET, CHAT)],
		])("%s passes nothing", async (_action, run) => {
			state.prepare = prepareOutput({ tmux, clone: "none", cwd: "/home/sandbox" })
			const { ctx } = makeCtx({ getPermissionMode: () => "yolo" })
			await run(ctx)
			expect(m.runChild).toHaveBeenCalledTimes(1)
			expect([...execCommands(), attachedCommand()].join("\n")).not.toContain(ENV)
		})
	})

	it("reattaching passes nothing", async () => {
		const { ctx } = makeCtx({ getPermissionMode: () => "yolo" })
		await attachSession(ctx, TARGET, { sessionName: "fix-login", cwd: "/home/sandbox/repo" })
		expect(m.runChild).toHaveBeenCalledTimes(1)
		expect([...execCommands(), attachedCommand()].join("\n")).not.toContain(ENV)
	})
})

describe("model of the remote session", () => {
	const ENV = "KIMCHI_START_MODEL"
	const LOCAL = "kimchi-dev/kimi-k2.6"
	const createdCommand = () => execCommands().find((c) => c.includes(" new-session ")) ?? ""

	it("a new session with tmux starts on the local model", async () => {
		const { ctx } = makeCtx({ getModel: () => LOCAL })
		await startNewSession(ctx, TARGET)
		expect(createdCommand()).toContain(" -e 'KIMCHI_START_MODEL=kimchi-dev/kimi-k2.6' -- bash -lc '")
		expect(attachedCommand()).not.toContain(ENV)
	})

	it("a new session without tmux starts on the local model", async () => {
		state.prepare = prepareOutput({ tmux: "none" })
		const { ctx } = makeCtx({ getModel: () => LOCAL })
		await startNewSession(ctx, TARGET)
		expect(attachedCommand()).toContain(
			"cd '/home/sandbox/widgets' && export KIMCHI_START_MODEL='kimchi-dev/kimi-k2.6' && exec bash -lc '",
		)
	})

	it("reads the model when the session starts, not when the context is built", async () => {
		let model = LOCAL
		const { ctx } = makeCtx({ getModel: () => model })
		model = "kimchi-dev/zai-org/GLM-5.1-FP8"
		await startNewSession(ctx, TARGET)
		expect(createdCommand()).toContain("'KIMCHI_START_MODEL=kimchi-dev/zai-org/GLM-5.1-FP8'")
	})

	it.each([
		["no local model is selected", { getModel: () => undefined }],
		["the context cannot tell the model", {}],
	])("passes nothing when %s", async (_label, over) => {
		const { ctx } = makeCtx(over)
		await startNewSession(ctx, TARGET)
		expect(createdCommand()).not.toBe("")
		expect(createdCommand()).not.toContain(ENV)
	})

	describe.each([
		["with tmux", "tmux 3.4"],
		["without tmux", "none"],
	])("%s", (_label, tmux) => {
		it.each([
			["the resume row", (ctx: TeleportContext) => startNewSession(ctx, TARGET, { resume: true })],
			["a saved chat", (ctx: TeleportContext) => openSavedChat(ctx, TARGET, CHAT)],
		])("%s passes nothing", async (_action, run) => {
			state.prepare = prepareOutput({ tmux, clone: "none", cwd: "/home/sandbox" })
			const { ctx } = makeCtx({ getModel: () => LOCAL })
			await run(ctx)
			expect(m.runChild).toHaveBeenCalledTimes(1)
			expect([...execCommands(), attachedCommand()].join("\n")).not.toContain(ENV)
		})
	})

	it("reattaching passes nothing", async () => {
		const { ctx } = makeCtx({ getModel: () => LOCAL })
		await attachSession(ctx, TARGET, { sessionName: "fix-login", cwd: "/home/sandbox/repo" })
		expect(m.runChild).toHaveBeenCalledTimes(1)
		expect([...execCommands(), attachedCommand()].join("\n")).not.toContain(ENV)
	})
})

describe("onConnecting", () => {
	type Run = (ctx: TeleportContext, onConnecting: () => void) => Promise<unknown>
	const flows: Array<[string, Run]> = [
		["startNewSession", (ctx, onConnecting) => startNewSession(ctx, TARGET, { onConnecting })],
		["openSavedChat", (ctx, onConnecting) => openSavedChat(ctx, TARGET, CHAT, { onConnecting })],
		["attachSession", (ctx, onConnecting) => attachSession(ctx, TARGET, { sessionName: "s-1" }, { onConnecting })],
	]

	it.each(flows)("%s calls it once, just before ssh takes the terminal", async (_name, run) => {
		const onConnecting = vi.fn(() => expect(m.runChild).not.toHaveBeenCalled())
		await run(makeCtx().ctx, onConnecting)
		expect(onConnecting).toHaveBeenCalledTimes(1)
		expect(m.runChild).toHaveBeenCalledTimes(1)
	})

	it.each(flows)("%s does not call it when the connect fails, and keeps the cause", async (_name, run) => {
		const cause = new ConnectError("auth", "Authentication failed: 401")
		m.connectWorkspace.mockRejectedValue(cause)
		const onConnecting = vi.fn()
		await expect(run(makeCtx().ctx, onConnecting)).rejects.toMatchObject({ name: "TeleportRefusal", cause })
		expect(onConnecting).not.toHaveBeenCalled()
	})

	it("keeps the ssh error of a failed step as the cause", async () => {
		const cause = new RemoteSshError("timeout", "ssh timed out")
		state.prepareResult = async () => Promise.reject(cause)
		await expect(startNewSession(makeCtx().ctx, TARGET)).rejects.toMatchObject({ cause })
	})

	it("does not call it when the session is gone", async () => {
		state.exists = 1
		const onConnecting = vi.fn()
		await expect(attachSession(makeCtx().ctx, TARGET, { sessionName: "s-1" }, { onConnecting })).resolves.toBe("gone")
		expect(onConnecting).not.toHaveBeenCalled()
	})
})
