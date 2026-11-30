import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { stripVTControlCharacters } from "node:util"
import type { AutocompleteSuggestions } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext, createToolContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { testTheme } from "../__mocks__/theme.js"
import { listSubagents, messageSubagent } from "../agents/index.js"
import type { AgentRecord } from "../agents/personas/types.js"
import { clearPermissionModeEnv, setPermissionMode } from "../permissions/mode-controller.js"
import { unregisterSessionPermissionFlagController } from "../permissions/mode-controller-registry.js"
import { sessionPromptQueue } from "../permissions/prompt-queue.js"
import {
	AGENT_NOTE,
	CROSS_SESSION_MESSAGE_TYPE,
	CROSS_SESSION_NOTICE_TYPE,
	CROSS_SESSION_SENT_TYPE,
	createSessionMessagesExtension,
	DISABLED_NOTICE,
	ENABLED_NOTICE,
	limitNotice,
	liveSessions,
	OFFER_TITLE,
	preview,
	REMEMBERED,
	replyHint,
	userHint,
} from "./index.js"
import { setSessionMessagesPermitted } from "./session-policy.js"

vi.mock("../agents/index.js", () => ({ listSubagents: vi.fn(), messageSubagent: vi.fn() }))
/** Whether this process runs as Kimchi's ACP server; most cases run in the TUI. */
const acp = vi.hoisted(() => ({ server: false }))
vi.mock("../../modes/acp/state.js", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	get IS_ACP_MODE() {
		return acp.server
	},
}))

/** Delivery options: a wake only TUI sessions and ACP clients with the session-messages opt-in get; nothing else opens an inbox. */
const STEER_AND_WAKE = { deliverAs: "steer", triggerTurn: true }
const A1 = "00000000-0000-7000-8000-000000000001"
const A2 = "00000000-0000-7000-8000-000000000002"
const A3 = "00000000-0000-7000-8000-000000000003"

const dirs: string[] = []
const running: Array<() => Promise<unknown>> = []

beforeEach(() => {
	vi.mocked(listSubagents).mockReturnValue([])
})

afterEach(async () => {
	for (const stop of running.splice(0)) await stop()
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "ksm-"))
	dirs.push(dir)
	return join(dir, "live")
}

/** The saved choice beside the sockets' temp folder. */
const preferenceFile = (dir: string) => join(dirname(dir), "session-messages.json")
const savedPreference = (dir: string) => JSON.parse(readFileSync(preferenceFile(dir), "utf8")).enabled

async function startSession(
	dir: string,
	options: {
		id: string
		name: string
		idle?: boolean
		mode?: "tui" | "rpc"
		/** Folders that do not exist count as their own repository. */
		cwd?: string
		/** "unset" leaves the choice unasked; most cases run with messages allowed. */
		preference?: "on" | "unset"
		/** The user's answer if this session asks. */
		answer?: boolean
	},
) {
	if ((options.preference ?? "on") === "on") {
		mkdirSync(dirname(dir), { recursive: true })
		writeFileSync(preferenceFile(dir), JSON.stringify({ enabled: true }))
	}
	const harness = createExtensionApi()
	harness.api.getSessionName = () => options.name
	createSessionMessagesExtension({ dir, preferenceFile: preferenceFile(dir) })(harness.api)
	const ctx = createContext({
		mode: options.mode ?? "tui",
		cwd: options.cwd ?? `/work/${options.name}`,
		isIdle: vi.fn(() => options.idle ?? true),
		sessionManager: { getSessionId: () => options.id },
		ui: { confirm: vi.fn(async () => options.answer ?? true) },
	})
	await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
	const stop = () => harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx)
	running.push(stop)
	const run = async (tool: string, params: Record<string, string>) => {
		const result = await harness
			.getRegisteredTool(tool)
			.execute(
				"call",
				params as never,
				undefined,
				undefined,
				createToolContext({ cwd: ctx.cwd, sessionManager: { getSessionId: () => options.id } }),
			)
		return (result.content[0] as { text: string }).text
	}
	/** The user presses Enter on this prompt: the input handlers' results. */
	const type = (text: string) => harness.emit("input", { type: "input", text, source: "interactive" }, ctx)
	return { harness, ctx, run, stop, type }
}

/** A folder Git reports on that branch, without running Git. */
function repository(dir: string, branch: string): string {
	const folder = join(dirname(dir), branch.replaceAll("/", "-"))
	mkdirSync(join(folder, ".git"), { recursive: true })
	writeFileSync(join(folder, ".git", "HEAD"), `ref: refs/heads/${branch}\n`)
	return folder
}

/** This session's @ list over a file list that offers `files`. */
function atList(session: Awaited<ReturnType<typeof startSession>>, files: AutocompleteSuggestions | null = null) {
	const wrap = vi.mocked(session.ctx.ui.addAutocompleteProvider).mock.calls[0][0]
	const provider = wrap({ getSuggestions: async () => files, applyCompletion: vi.fn() })
	return (line: string) => provider.getSuggestions([line], 0, line.length, { signal: new AbortController().signal })
}

/** The agent is about to start a subagent: the tool_call results, one per handler. */
const startSubagent = (session: Awaited<ReturnType<typeof startSession>>, description = "Count the TODOs") =>
	session.harness.emit(
		"tool_call",
		{
			type: "tool_call",
			toolName: "Agent",
			toolCallId: "call",
			input: { description, prompt: description, subagent_type: "general-purpose" },
		},
		session.ctx,
	)

describe("session-messages", () => {
	it("lists live peers and steers a message into the target, which can reply", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2", idle: false })

		expect((statSync(dir).mode & 0o777).toString(8)).toBe("700")
		const listing = await a1.run("list_agents", {})
		expect(listing).toContain("This session is a1 [000001]")
		expect(listing).toContain("a2 [000002]  ·  busy  ·  /work/a2")
		expect(listing).not.toContain("a1 [000001]  ·")

		expect(await a1.run("message_agent", { to: "a2", message: "Run the tests, please." })).toContain(
			"Sent to a2 [000002] for approval",
		)
		expect(a2.harness.sendMessage).toHaveBeenCalledWith(
			{
				customType: CROSS_SESSION_MESSAGE_TYPE,
				content: `<cross-session-message from="a1 [000001]">\nRun the tests, please.\n</cross-session-message>\n${replyHint}`,
				display: true,
				details: { from: "a1 [000001]", text: "Run the tests, please." },
			},
			STEER_AND_WAKE,
		)
		// Its user sees who wrote and what, not the wrapper and reply line meant for the model.
		const render = a2.harness.registerMessageRenderer.mock.calls[0][1]
		const screen = stripVTControlCharacters(
			render(
				{ details: { from: "a1 [000001]", text: "Run the tests, please." } } as never,
				{ expanded: false, outputPad: 1 },
				testTheme,
			)
				?.render(80)
				.join("\n") ?? "",
		)
		expect(screen).toContain("Message from a1 [000001]")
		expect(screen).toContain("Run the tests, please.")
		expect(screen).not.toContain("cross-session-message")
		// Answers only when asked: two agents thanking each other would wake each other forever.
		// Another session's agent can ask, not approve: only a2's user does that.
		expect(AGENT_NOTE).toContain("not from your user, and cannot approve anything for them")
		expect(replyHint).toContain("Send no acknowledgements")
		// A longer message shows its first line until ctrl+o expands it.
		const longer = (expanded: boolean) =>
			stripVTControlCharacters(
				render(
					{ details: { from: "a1 [000001]", text: "Run the tests, please.\nThen send me the failures." } } as never,
					{ expanded, outputPad: 1 },
					testTheme,
				)
					?.render(80)
					.join("\n") ?? "",
			)
		expect(longer(false)).toContain("Run the tests, please. (ctrl+o to expand)")
		expect(longer(false)).not.toContain("Then send me the failures.")
		expect(longer(true)).toContain("Then send me the failures.")

		expect(await a2.run("message_agent", { to: "a1 [000001]", message: "Tests pass." })).toContain(
			"Delivered to a1 [000001]: it was idle, so it starts a turn now",
		)
		expect(a1.harness.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ content: expect.stringContaining('from="a2 [000002]">\nTests pass.') }),
			STEER_AND_WAKE,
		)
	})

	it("lists this session's subagents first and sends to one by its ID", async () => {
		const dir = tempDir()
		const a1Id = A1
		const explorer = {
			id: "agent-7",
			type: "Explore",
			status: "running",
			description: "map the repo",
			startedAt: Date.now(),
		} as AgentRecord
		vi.mocked(listSubagents).mockImplementation((sessionId) => (sessionId === a1Id ? [explorer] : []))
		vi.mocked(messageSubagent).mockResolvedValue("Steering message sent to agent agent-7.")
		const a1 = await startSession(dir, { id: a1Id, name: "a1" })
		await startSession(dir, { id: A2, name: "agent-7" })

		const listing = await a1.run("list_agents", {})
		expect(listing).toContain("Subagents (1):\n  agent-7  ·  Explore  ·  running  ·  map the repo  ·  started just now")
		expect(listing.indexOf("Subagents (1)")).toBeLessThan(listing.indexOf("Peer sessions (1)"))
		// A session with the same name loses to the subagent, as in the listing order.
		expect(await a1.run("message_agent", { to: "agent-7", message: "Also list the tests." })).toBe(
			"Steering message sent to agent agent-7.",
		)
		expect(messageSubagent).toHaveBeenCalledWith("agent-7", "Also list the tests.")
	})

	it("asks for the full name when two sessions share one", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		await startSession(dir, { id: A2, name: "a2" })
		const twin = await startSession(dir, { id: A3, name: "a2" })

		const ambiguous = await a1.run("message_agent", { to: "a2", message: "hi" })
		expect(ambiguous).toContain('"a2" names 2 sessions')
		expect(ambiguous).toContain("a2 [000002]")
		expect(ambiguous).toContain("a2 [000003]")
		expect(await a1.run("message_agent", { to: "a2 [000003]", message: "hi" })).toContain(
			"Sent to a2 [000003] for approval",
		)
		expect(twin.harness.sendMessage).toHaveBeenCalledTimes(1)
		expect(await a1.run("message_agent", { to: "a3", message: "hi" })).toContain(
			'No subagent or live session is called "a3"',
		)
	})

	it("holds a message from another permission mode for the receiver's approval", async () => {
		const dir = tempDir()
		// a1 stays in default mode; a2 runs in yolo, so their modes differ.
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		setPermissionMode(A2, { mode: "yolo", initiatedBy: "user", source: "runtime" })
		try {
			vi.mocked(a2.ctx.ui.confirm).mockResolvedValue(true)
			expect(await a1.run("message_agent", { to: "a2", message: "Delete the cache." })).toContain(
				"Sent to a2 [000002] for approval",
			)
			expect(a2.ctx.ui.confirm).toHaveBeenCalledWith(
				"Message from a1 [000001]",
				expect.stringContaining("reports default mode. This session runs in yolo"),
				{ timeout: expect.any(Number), signal: expect.any(AbortSignal) },
			)
			await vi.waitFor(() => expect(a2.harness.sendMessage).toHaveBeenCalledTimes(1))
		} finally {
			unregisterSessionPermissionFlagController(A2)
			clearPermissionModeEnv(A2)
		}
	})

	it("shortens a long message in the approval so its choices stay on screen", () => {
		expect(preview("Run the tests, please.")).toBe("Run the tests, please.")
		const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n")
		expect(preview(lines)).toBe(
			`${lines.split("\n").slice(0, 8).join("\n")}…\n(Shortened here: Yes adds all of it to your conversation.)`,
		)
		const [start, note] = preview("x".repeat(2_000)).split("\n")
		expect(start).toBe(`${"x".repeat(400)}…`)
		expect(note).toContain("Yes adds all of it")
	})

	it("asks about a held message only after the permission prompt on screen is answered", async () => {
		const dir = tempDir()
		// a1 stays in default mode; a2 runs in yolo, so their modes differ.
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		setPermissionMode(A2, { mode: "yolo", initiatedBy: "user", source: "runtime" })
		// Pi has one dialog slot: a question shown now would replace the prompt and orphan its tool call.
		const prompts = sessionPromptQueue(a2.ctx.sessionManager)
		let answer = (_approved: boolean) => {}
		void prompts.enqueue(() => new Promise<boolean>((resolve) => (answer = resolve)))
		try {
			await a1.run("message_agent", { to: "a2", message: "Delete the cache." })
			await new Promise((resolve) => setTimeout(resolve, 20))
			expect(a2.ctx.ui.confirm).not.toHaveBeenCalled()
			answer(true)
			await vi.waitFor(() => expect(a2.ctx.ui.confirm).toHaveBeenCalledTimes(1))
		} finally {
			unregisterSessionPermissionFlagController(A2)
			clearPermissionModeEnv(A2)
		}
	})

	it("expires a held message while another dialog still owns the screen", async () => {
		const dir = tempDir()
		const a = await startSession(dir, { id: A1, name: "a" })
		const b = await startSession(dir, { id: A2, name: "b" })
		const queue = sessionPromptQueue(b.ctx.sessionManager)
		let closeDialog = () => {}
		const firstDialog = queue.enqueue(
			() =>
				new Promise<void>((resolve) => {
					closeDialog = resolve
				}),
		)
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
		try {
			expect(await a.run("message_agent", { to: "b", message: "Can you check?" })).toContain("for approval")
			expect(queue.depth).toBe(1)
			await vi.advanceTimersByTimeAsync(300_000)
			expect(queue.depth).toBe(0)
			vi.useRealTimers()
			await vi.waitFor(() =>
				expect(a.harness.sendMessage).toHaveBeenCalledWith(
					expect.objectContaining({ content: expect.stringContaining("did not answer within 5 minutes") }),
					STEER_AND_WAKE,
				),
			)
		} finally {
			vi.useRealTimers()
			closeDialog()
			await firstDialog
		}
		expect(b.ctx.ui.confirm).not.toHaveBeenCalled()
		expect(b.harness.sendMessage).not.toHaveBeenCalled()
	})

	it("tells the sender when its held message is declined or expires", async () => {
		const dir = tempDir()
		// a1 stays in default mode; a2 runs in yolo, so their modes differ.
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2", answer: false })
		setPermissionMode(A2, { mode: "yolo", initiatedBy: "user", source: "runtime" })
		try {
			await a1.run("message_agent", { to: "a2", message: "Delete the cache." })
			await vi.waitFor(() =>
				expect(a1.harness.sendMessage).toHaveBeenCalledWith(
					{
						customType: CROSS_SESSION_NOTICE_TYPE,
						content:
							"Your message to a2 [000002] was not delivered: its user declined it. Sent text: “Delete the cache.”",
						display: true,
						details: {
							title: "Not delivered to a2 [000002]",
							text: "Its user declined it. Sent text: “Delete the cache.”",
						},
					},
					STEER_AND_WAKE,
				),
			)
			expect(a2.harness.sendMessage).not.toHaveBeenCalled()

			// The dialog's own timeout answers no as well: five minutes later the notice says it expired.
			vi.mocked(a2.ctx.ui.confirm).mockImplementationOnce(async () => {
				const shown = Date.now()
				vi.spyOn(Date, "now").mockReturnValue(shown + 5 * 60_000)
				return false
			})
			await a1.run("message_agent", { to: "a2", message: "Delete the cache, please." })
			await vi.waitFor(() =>
				expect(a1.harness.sendMessage).toHaveBeenLastCalledWith(
					expect.objectContaining({
						content:
							"Your message to a2 [000002] was not delivered: its user did not answer within 5 minutes. Sent text: “Delete the cache, please.”",
					}),
					STEER_AND_WAKE,
				),
			)
		} finally {
			vi.restoreAllMocks()
			unregisterSessionPermissionFlagController(A2)
			clearPermissionModeEnv(A2)
		}
	})

	it("stops a chain after 8 messages without a user; the user's own words start it again", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		for (let hop = 1; hop <= 8; hop++) {
			const [from, to] = hop % 2 === 1 ? [a2, "a1"] : [a1, "a2"]
			expect(await from.run("message_agent", { to, message: `Hop ${hop}.` })).toContain(
				hop === 1 ? "for approval" : "Delivered to",
			)
		}
		const refused =
			"Not sent: 8 messages have passed between sessions since a user last wrote. Ask your user before sending more."
		expect(await a2.run("message_agent", { to: "a1", message: "Thanks!" })).toBe(refused)
		// Input another extension injects is not a user.
		await a2.harness.emit("input", { type: "input", text: "nudge", source: "extension" }, a2.ctx)
		expect(await a2.run("message_agent", { to: "a1", message: "Thanks!" })).toBe(refused)
		// Words the user writes to a2 from another session count like typing in a2, so a team keeps working.
		expect(await a1.type("@a2 keep going")).toEqual([{ action: "handled" }])
		expect(await a2.run("message_agent", { to: "a1", message: "Done." })).toContain("Delivered to a1")
	})

	it("keeps the exhausted hop count when a third session starts a new chain", async () => {
		const dir = tempDir()
		const a = await startSession(dir, { id: A1, name: "a" })
		const b = await startSession(dir, { id: A2, name: "b" })
		const c = await startSession(dir, { id: A3, name: "c" })
		await a.harness.getRegisteredCommand("session-messages").handler("limit 3", a.ctx as never)
		await b.run("message_agent", { to: "a", message: "One" })
		await a.run("message_agent", { to: "b", message: "Two" })
		await b.run("message_agent", { to: "a", message: "Three" })
		expect(await a.run("message_agent", { to: "b", message: "Four" })).toContain("Not sent: 3")
		await c.run("message_agent", { to: "a", message: "A new question" })
		expect(a.harness.sendMessage).toHaveBeenCalledTimes(3)
		expect(await a.run("message_agent", { to: "c", message: "Answer" })).toContain("Not sent: 3")
		await a.type("Answer the latest question")
		expect(await a.run("message_agent", { to: "c", message: "Answer" })).toContain("Delivered")
	})

	it("lets the user change how many messages sessions send in a row", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		const command = a1.harness.getRegisteredCommand("session-messages")
		await command.handler("limit 0", a1.ctx as never)
		expect(a1.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("a whole number"), "warning")
		await command.handler("limit 2", a1.ctx as never)
		expect(a1.ctx.ui.notify).toHaveBeenLastCalledWith(limitNotice(2), "info")
		expect(JSON.parse(readFileSync(preferenceFile(dir), "utf8"))).toEqual({ enabled: true, limit: 2 })

		expect(await a2.run("message_agent", { to: "a1", message: "Hop 1." })).toContain("for approval")
		expect(await a1.run("message_agent", { to: "a2", message: "Hop 2." })).toContain("Delivered to")
		expect(await a2.run("message_agent", { to: "a1", message: "Hop 3." })).toBe(
			"Not sent: 2 messages have passed between sessions since a user last wrote. Ask your user before sending more.",
		)
	})

	it("tells a watcher once when the watched session's work ends, or when it exits", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2", idle: false })
		await startSession(dir, { id: A3, name: "a3" })
		const notices = () =>
			vi
				.mocked(a1.harness.sendMessage)
				.mock.calls.filter(([message]) => message.customType === CROSS_SESSION_NOTICE_TYPE)

		const idle = "a3 [000003] is idle already: it is not working on anything."
		expect(await Promise.all([a1.run("watch_session", { to: "a3" }), a1.run("watch_session", { to: "a3" })])).toEqual([
			idle,
			idle,
		])
		expect(await a1.run("watch_session", { to: "a2" })).toBe(
			"Watching a2 [000002]: one notice arrives here when it finishes its current work or exits.",
		)
		// A step's end is not the work's end: a retry, a compaction or a queued message can still start the next step.
		await a2.harness.emit("agent_end", { type: "agent_end", messages: [], willRetry: true }, a2.ctx)
		await a2.harness.emit("agent_end", { type: "agent_end", messages: [] }, a2.ctx)
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(notices()).toEqual([])
		await a2.harness.emit("agent_settled", { type: "agent_settled", aborted: false }, a2.ctx)
		await vi.waitFor(() =>
			expect(notices()).toEqual([
				[
					{
						customType: CROSS_SESSION_NOTICE_TYPE,
						content: "a2 [000002] is idle now: it finished what it was working on.",
						display: true,
						details: { title: "a2 [000002] is idle", text: "It finished what it was working on." },
					},
					STEER_AND_WAKE,
				],
			]),
		)
		// Once: the next run's end tells nobody.
		await a2.harness.emit("agent_settled", { type: "agent_settled", aborted: false }, a2.ctx)
		expect(notices()).toHaveLength(1)

		await a1.run("watch_session", { to: "a2" })
		await a2.stop()
		await vi.waitFor(() =>
			expect(a1.harness.sendMessage).toHaveBeenLastCalledWith(
				expect.objectContaining({ content: "a2 [000002] has exited." }),
				STEER_AND_WAKE,
			),
		)
	})

	it("reports a watched process disappearing once, even with duplicate watch calls", async () => {
		const dir = tempDir()
		const a = await startSession(dir, { id: A1, name: "a" })
		const peer = spawn(
			process.execPath,
			[
				"-e",
				String.raw`
			const net = require("node:net")
			const info = {protocol: 2, name: "busy", ref: "000002", cwd: "/work", repository: "/work", state: "busy", startedAt: 1}
			net.createServer(socket => socket.once("data", data => {
				if (JSON.parse(data).type === "info") socket.end(JSON.stringify({ok: true, info}) + "\n")
				else socket.write(JSON.stringify({ok: true, watching: true}) + "\n")
			})).listen(process.argv[1], () => process.send("ready"))
		`,
				join(dir, "000002.sock"),
			],
			{ stdio: ["ignore", "ignore", "inherit", "ipc"] },
		)
		const exited = once(peer, "exit")
		try {
			await once(peer, "message")
			const results = await Promise.all([
				a.run("watch_session", { to: "busy" }),
				a.run("watch_session", { to: "busy" }),
			])
			expect(results.filter((value) => value.startsWith("Watching"))).toHaveLength(1)
			expect(results.filter((value) => value.startsWith("Already watching"))).toHaveLength(1)
		} finally {
			peer.kill("SIGKILL")
			await exited
		}
		await vi.waitFor(() =>
			expect(a.harness.sendMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					customType: CROSS_SESSION_NOTICE_TYPE,
					content: "busy [000002] has exited.",
				}),
				STEER_AND_WAKE,
			),
		)
		expect(a.harness.sendMessage).toHaveBeenCalledTimes(1)
	})

	it("keeps one approval for an agent's repeated message and allows a retry after refusal", async () => {
		const dir = tempDir()
		const a = await startSession(dir, { id: A1, name: "a" })
		const b = await startSession(dir, { id: A2, name: "b" })
		let answer = (_yes: boolean) => {}
		vi.mocked(b.ctx.ui.confirm).mockImplementationOnce(() => new Promise<boolean>((resolve) => (answer = resolve)))
		const message = { to: "b", message: "Check the receipt." }
		expect(await a.run("message_agent", message)).toContain("for approval")
		expect(await a.run("message_agent", message)).toContain("already has this message for approval")
		expect(b.ctx.ui.confirm).toHaveBeenCalledTimes(1)
		answer(false)
		await vi.waitFor(() => expect(a.harness.sendMessage).toHaveBeenCalledTimes(1))
		expect(b.harness.sendMessage).not.toHaveBeenCalled()
		expect(await a.run("message_agent", message)).toContain("for approval")
		await vi.waitFor(() => expect(b.harness.sendMessage).toHaveBeenCalledTimes(1))
	})

	it("refuses an agent's word-for-word repeat within seconds, but never the user's own words", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		expect(await a1.run("message_agent", { to: "a2", message: "Run the tests." })).toContain("for approval")
		expect(await a1.run("message_agent", { to: "a2", message: "Run the tests." })).toBe(
			"Not delivered to a2 [000002]: it got this same message from you seconds ago.",
		)
		expect(await a1.run("message_agent", { to: "a2", message: "Run the lint too." })).toContain("for approval")
		const now = Date.now()
		vi.spyOn(Date, "now").mockReturnValue(now + 10_000)
		try {
			expect(await a1.run("message_agent", { to: "a2", message: "Run the lint too." })).toContain("for approval")
		} finally {
			vi.restoreAllMocks()
		}
		expect(await a1.type("@a2 and the docs")).toEqual([{ action: "handled" }])
		expect(await a1.type("@a2 and the docs")).toEqual([{ action: "handled" }])
		expect(a2.harness.sendMessage).toHaveBeenCalledTimes(5)
	})

	it("puts live sessions at the top of the @ list with their branch, state and folder", async () => {
		const dir = tempDir()
		const shop = repository(dir, "fix/rounding")
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		await startSession(dir, { id: A2, name: "a2", cwd: shop, idle: false })
		await startSession(dir, { id: A3, name: "Checkout rounding" })
		// The folder is the tag when no other session answers to it; the name the session picked shows beside it.
		const a2 = { value: "@fix-rounding", label: "@fix-rounding", description: "fix/rounding · busy · a2" }
		const checkout = {
			value: '@"Checkout rounding"',
			label: '@"Checkout rounding"',
			description: "idle · /work/Checkout rounding",
		}
		const file = { value: "@src/", label: "src/" }

		const all = await atList(a1, { prefix: "@", items: [file] })("@")
		expect(all?.prefix).toBe("@")
		expect(all?.items).toHaveLength(3)
		expect(all?.items).toEqual(expect.arrayContaining([a2, checkout]))
		expect(all?.items.at(-1)).toEqual(file)
		// Typing narrows by folder, branch or name, with or without matching files.
		expect(await atList(a1)("@fix/r")).toEqual({ prefix: "@fix/r", items: [a2] })
		// A session already tagged is not offered again.
		expect(await atList(a1)("@a2 and @")).toEqual({ prefix: "@", items: [checkout] })
		// The session itself is never listed.
		expect((await atList(a1)("@a1"))?.items ?? []).toEqual([])
	})

	it("writes leading tags straight to those sessions as the user's words; other tags go to the agent", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2", idle: false })
		const checkout = await startSession(dir, { id: A3, name: "Checkout rounding" })
		// The receiving user approves this text before it can act as their instruction.
		setPermissionMode(A2, { mode: "yolo", initiatedBy: "user", source: "runtime" })
		try {
			expect(await a1.type('@a2 @"Checkout rounding": use v2 instead')).toEqual([{ action: "handled" }])
			expect(a2.ctx.ui.confirm).toHaveBeenCalledWith(
				expect.any(String),
				expect.stringContaining("as your instruction"),
				expect.any(Object),
			)
			expect(a2.harness.sendMessage).toHaveBeenCalledWith(
				{
					customType: CROSS_SESSION_MESSAGE_TYPE,
					content: `<cross-session-message from="a1 [000001]" by="user">\nuse v2 instead\n</cross-session-message>\n${userHint}`,
					display: true,
					details: { from: "a1 [000001]", text: "use v2 instead", title: "Approved message from a1 [000001]" },
				},
				STEER_AND_WAKE,
			)
			expect(checkout.harness.sendMessage).toHaveBeenCalledWith(
				expect.objectContaining({ details: expect.objectContaining({ text: "use v2 instead" }) }),
				STEER_AND_WAKE,
			)
			// This session starts no turn; it keeps a record its agent reads when answers come back.
			expect(a1.harness.sendMessage).toHaveBeenCalledWith(
				{
					customType: CROSS_SESSION_SENT_TYPE,
					content:
						'<cross-session-sent to="a2 [000002], Checkout rounding [000003]">\nuse v2 instead\n</cross-session-sent>\nYour user addressed this request to those sessions. They handle it. Use their replies to update your user here.',
					display: true,
					details: { title: "To a2 [000002], Checkout rounding [000003]", text: "use v2 instead" },
				},
				{ triggerTurn: false },
			)

			// Tags inside the sentence leave it to the agent, which has the tools by now.
			expect(await a1.type('ask @a2 and @"Checkout rounding" to agree on the endpoint')).toEqual([undefined])
			expect(a1.harness.registerTool).toHaveBeenCalled()
			expect(a2.harness.sendMessage).toHaveBeenCalledTimes(1)
			// A word that tags no live session is plain text.
			expect(await a1.type("@a3 use v2")).toEqual([undefined])
			expect(await a1.run("message_agent", { to: '@"Checkout rounding"', message: "Agree with a2." })).toContain(
				"Sent to Checkout rounding [000003] for approval",
			)
		} finally {
			unregisterSessionPermissionFlagController(A2)
			clearPermissionModeEnv(A2)
		}
	})

	it("round-trips a quoted tag and preserves the approved text as data inside the wrapper", async () => {
		const dir = tempDir()
		const a = await startSession(dir, { id: A1, name: 'R&D "UI" <team>', cwd: "/one/shop" })
		const name = 'Checkout "VAT" \\ fix'
		const b = await startSession(dir, { id: A2, name, cwd: "/two/shop" })
		await startSession(dir, { id: A3, name: "other", cwd: "/three/shop" })
		const tag = (await liveSessions(A1, a.ctx.cwd, { dir, preferenceFile: preferenceFile(dir) })).find(
			(peer) => peer.ref === "000002",
		)?.tag
		expect(tag).toBe(`@${JSON.stringify(name)}`)
		const body = "Compare a < b && c > d."
		let approve = () => {}
		vi.mocked(b.ctx.ui.confirm).mockImplementationOnce(
			() =>
				new Promise<boolean>((resolve) => {
					approve = () => resolve(true)
				}),
		)
		expect(await a.type(`${tag} ${body}`)).toEqual([{ action: "handled" }])
		expect(b.ctx.ui.confirm).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(body), expect.any(Object))
		expect(b.harness.sendMessage).not.toHaveBeenCalled()
		expect(a.ctx.ui.setEditorText).not.toHaveBeenCalled()
		approve()
		await vi.waitFor(() =>
			expect(b.harness.sendMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					content: `<cross-session-message from="R&amp;D &quot;UI&quot; &lt;team&gt; [000001]" by="user">\nCompare a &lt; b &amp;&amp; c &gt; d.\n</cross-session-message>\n${userHint}`,
					details: expect.objectContaining({ text: body }),
				}),
				STEER_AND_WAKE,
			),
		)
		expect(await a.run("message_agent", { to: tag ?? "", message: "Check the result." })).toContain("for approval")
	})

	it("still finds a tagged session by its folder after the session renames itself", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		// Sessions pick a name after their first turn; a tag picked before that names the folder.
		const shipping = await startSession(dir, { id: A2, name: "Add express shipping", cwd: "/work/shop-shipping" })
		expect((await atList(a1)("@ship"))?.items).toEqual([
			{ value: "@shop-shipping", label: "@shop-shipping", description: "idle · Add express shipping" },
		])
		expect(await a1.type("@shop-shipping make it 9.90")).toEqual([{ action: "handled" }])
		expect(shipping.harness.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ details: expect.objectContaining({ text: "make it 9.90" }) }),
			STEER_AND_WAKE,
		)
		expect(await a1.run("message_agent", { to: "@shop-shipping", message: "And a test." })).toContain(
			"Sent to Add express shipping [000002] for approval",
		)
	})

	it("gives the prompt back when no tagged session takes it", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		// An older listener and a current listener that turns the message away.
		let protocol = 1
		const refusing = net.createServer((socket) =>
			socket.once("data", (data) => {
				const request = JSON.parse(String(data))
				const info = {
					protocol,
					name: "web",
					ref: "fffff1",
					cwd: "/work/web",
					repository: "/work/web",
					state: "idle",
					startedAt: 1,
				}
				socket.end(
					`${JSON.stringify(request.type === "info" ? { ok: true, info } : { ok: false, error: "it is shutting down" })}\n`,
				)
			}),
		)
		await new Promise<void>((resolve) => refusing.listen(join(dir, "fffff1.sock"), resolve))
		running.push(() => new Promise((resolve) => refusing.close(resolve)))

		expect(await a1.run("message_agent", { to: "web", message: "Review the receipt." })).toContain(
			"restart that session",
		)
		protocol = 2
		expect(await a1.type("@web use v2 instead")).toEqual([{ action: "handled" }])
		expect(a1.ctx.ui.notify).toHaveBeenCalledWith("Not delivered to web [fffff1]: it is shutting down.", "warning")
		expect(a1.ctx.ui.setEditorText).toHaveBeenCalledWith("@web use v2 instead")
		expect(a1.harness.sendMessage).not.toHaveBeenCalled()

		// With two tags, the part that did not get through comes back addressed to that session only.
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		expect(await a1.type("@a2 @web use v2")).toEqual([{ action: "handled" }])
		expect(a2.harness.sendMessage).toHaveBeenCalledTimes(1)
		expect(a1.ctx.ui.setEditorText).toHaveBeenLastCalledWith("@web use v2")
		expect(a1.harness.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ details: { title: "To a2 [000002]", text: "use v2" } }),
			{ triggerTurn: false },
		)
	})

	it("does not let a frozen session hold up typing", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		// Accepts the connection, never answers: a Kimchi suspended with Ctrl+Z.
		const held: net.Socket[] = []
		const frozen = net.createServer((socket) => held.push(socket))
		await new Promise<void>((resolve) => frozen.listen(join(dir, "fffff1.sock"), resolve))
		running.push(() => {
			for (const socket of held) socket.destroy()
			return new Promise((resolve) => frozen.close(resolve))
		})

		const started = Date.now()
		expect(await atList(a1)("@")).toBeNull()
		expect(Date.now() - started).toBeLessThan(1500)
	})

	it("leaves a session's inbox with the process that opened it first", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const first = await startSession(dir, { id: A2, name: "a2" })
		// The same session resumed in a second terminal.
		const second = await startSession(dir, { id: A2, name: "a2" })

		expect(await a1.run("message_agent", { to: "a2", message: "hi" })).toContain("Sent to a2 [000002] for approval")
		expect(first.harness.sendMessage).toHaveBeenCalledTimes(1)
		expect(second.harness.sendMessage).not.toHaveBeenCalled()
		expect(await second.run("list_agents", {})).toContain("This session has no inbox")
	})

	it("tells the receiver when the sender cannot take a reply", async () => {
		const dir = tempDir()
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		await startSession(dir, { id: A1, name: "original" })
		const withoutInbox = await startSession(dir, { id: A1, name: "second" })
		expect(await withoutInbox.run("message_agent", { to: "a2", message: "Hi." })).toContain("for approval")
		expect(a2.harness.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				content: expect.stringContaining(`\n${AGENT_NOTE} That session cannot receive replies.`),
			}),
			STEER_AND_WAKE,
		)
	})

	it("asks once when a prompt tags a session before messages were allowed", async () => {
		const dir = tempDir()
		const a2 = await startSession(dir, { id: A2, name: "a2", preference: "unset" })
		const a1 = await startSession(dir, { id: A1, name: "a1", preference: "unset", answer: true })

		// The @ list shows sessions before the choice, so the user can find them.
		expect((await atList(a1)("@"))?.items.map(({ value }) => value)).toEqual(["@a2"])
		expect(await a1.type("@a2 use v2 instead")).toEqual([{ action: "handled" }])
		expect(a1.ctx.ui.confirm).toHaveBeenCalledWith("Message @a2?", REMEMBERED)
		expect(savedPreference(dir)).toBe(true)
		expect(a2.harness.sendMessage).toHaveBeenCalledTimes(1)
	})

	it("after a no, tags stay plain text and the @ list shows only files", async () => {
		const dir = tempDir()
		const a2 = await startSession(dir, { id: A2, name: "a2", preference: "unset" })
		const a1 = await startSession(dir, { id: A1, name: "a1", preference: "unset", answer: false })

		expect(await a1.type("@a2 use v2 instead")).toEqual([undefined])
		expect(savedPreference(dir)).toBe(false)
		expect(a2.harness.sendMessage).not.toHaveBeenCalled()
		expect(a1.harness.registerTool).not.toHaveBeenCalled()
		const files = { prefix: "@", items: [{ value: "@src/", label: "src/" }] }
		expect(await atList(a1, files)("@")).toBe(files)
		expect(await a1.type("@a2 again")).toEqual([undefined])
		expect(a1.ctx.ui.confirm).toHaveBeenCalledTimes(1)
	})

	it("over ACP, takes part only when the client opted in, and refuses what it would have to ask about", async () => {
		const dir = tempDir()
		const tui = await startSession(dir, { id: A1, name: "tui" })
		acp.server = true
		try {
			setSessionMessagesPermitted(false)
			const plain = await startSession(dir, { id: A2, name: "plain", mode: "rpc" })
			expect(plain.harness.registerTool).not.toHaveBeenCalled()
			expect(plain.harness.registerCommand).not.toHaveBeenCalled()
			expect(existsSync(join(dir, "000002.sock"))).toBe(false)
			expect(await plain.type("@tui use v2")).toEqual([])

			setSessionMessagesPermitted(true)
			const studio = await startSession(dir, { id: A3, name: "studio", mode: "rpc" })
			expect(studio.harness.registerTool).toHaveBeenCalled()
			// The client draws its own @ list, from _kimchi.dev/live_sessions.
			expect(studio.ctx.ui.addAutocompleteProvider).not.toHaveBeenCalled()
			expect(await tui.run("message_agent", { to: "studio", message: "Run the tests." })).toContain("cannot approve")
			expect(studio.harness.sendMessage).not.toHaveBeenCalled()
			// The client can start a conversation and receive one answer without a between-turn question.
			expect(await studio.type("@tui use v2")).toEqual([undefined])
			expect(tui.harness.sendMessage).not.toHaveBeenCalled()
			expect(await studio.run("message_agent", { to: "tui", message: "Which version?" })).toContain("for approval")
			expect(await tui.run("message_agent", { to: "studio", message: "Use v2." })).toContain("Delivered to studio")
			expect(studio.harness.sendMessage).toHaveBeenCalledTimes(1)
			expect(await tui.run("message_agent", { to: "studio", message: "Another answer." })).toContain("cannot approve")
			await studio.run("message_agent", { to: "tui", message: "Check the next version." })
			setPermissionMode(A3, { mode: "yolo", initiatedBy: "user", source: "runtime" })
			expect(await tui.run("message_agent", { to: "studio", message: "Use v3." })).toContain("cannot approve")
			expect(studio.ctx.ui.confirm).not.toHaveBeenCalled()
		} finally {
			acp.server = false
			setSessionMessagesPermitted(false)
			unregisterSessionPermissionFlagController(A3)
			clearPermissionModeEnv(A3)
		}
	})

	it("gives an ACP client the list its @ list needs", async () => {
		const dir = tempDir()
		const shop = repository(dir, "fix/rounding")
		await startSession(dir, { id: A2, name: "a2", cwd: shop })
		await startSession(dir, { id: A3, name: "a2" })
		const sessions = await liveSessions(A1, shop, { dir, preferenceFile: preferenceFile(dir) })
		expect(sessions).toHaveLength(2)
		expect(sessions).toEqual(
			expect.arrayContaining([
				{
					tag: "@fix-rounding",
					name: "a2",
					ref: "000002",
					branch: "fix/rounding",
					state: "idle",
					cwd: shop,
					sameRepository: true,
				},
				{
					tag: '@"a2 [000003]"',
					name: "a2",
					ref: "000003",
					branch: null,
					state: "idle",
					cwd: "/work/a2",
					sameRepository: false,
				},
			]),
		)
		writeFileSync(preferenceFile(dir), JSON.stringify({ enabled: false }))
		expect(await liveSessions(A1, shop, { dir, preferenceFile: preferenceFile(dir) })).toEqual([])
	})

	it("leaves sessions driven by a program out (Pi's own RPC mode)", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const driven = await startSession(dir, { id: A2, name: "driven", mode: "rpc" })

		expect(driven.harness.registerTool).not.toHaveBeenCalled()
		expect(existsSync(join(dir, "000002.sock"))).toBe(false)
		expect(await a1.run("list_agents", {})).toContain("No other Kimchi session is running on this machine.")
	})

	it("asks once, when the agent is about to start a subagent while another session works in the same repository", async () => {
		const dir = tempDir()
		const other = await startSession(dir, {
			id: A3,
			name: "other",
			cwd: "/work/elsewhere",
			preference: "unset",
		})
		const a2 = await startSession(dir, {
			id: A2,
			name: "a2",
			cwd: "/work/shop",
			preference: "unset",
		})
		const a1 = await startSession(dir, {
			id: A1,
			name: "a1",
			cwd: "/work/shop",
			preference: "unset",
			answer: true,
		})

		// Nothing is asked at startup, nor for a subagent with no other session in its repository.
		expect(await startSubagent(other)).toEqual([undefined])
		expect(other.ctx.ui.confirm).not.toHaveBeenCalled()
		expect(a1.ctx.ui.confirm).not.toHaveBeenCalled()

		// Yes stops that subagent and tells the agent where the work can go instead.
		expect(await startSubagent(a1, "Fix checkout rounding")).toEqual([
			{
				block: true,
				reason: expect.stringContaining(
					'If “Fix checkout rounding” is related to that session\'s work, send it with message_agent to "a2 [000002]"; if it is unrelated, start this subagent again.',
				),
			},
		])
		expect(a1.ctx.ui.confirm).toHaveBeenCalledWith(
			OFFER_TITLE,
			`“a2” is open in this repository and may already know this work.\n${REMEMBERED}`,
		)
		expect(a1.ctx.ui.notify).toHaveBeenCalledWith(ENABLED_NOTICE, "info")
		expect(savedPreference(dir)).toBe(true)
		// The rest of that turn's subagents wait too, so the agent picks where each one goes.
		expect(await startSubagent(a1)).toEqual([
			{ block: true, reason: expect.stringContaining("If “Count the TODOs” is related to that session's work") },
		])
		await a1.harness.emit("turn_end", { type: "turn_end" }, a1.ctx)
		expect(await startSubagent(a1)).toEqual([undefined])
		expect(a1.ctx.ui.confirm).toHaveBeenCalledTimes(1)
		expect(a2.ctx.ui.confirm).not.toHaveBeenCalled()

		expect(await a1.run("list_agents", {})).toContain("a2 [000002]  ·  idle  ·  /work/shop  ·  same repository")
		expect(await a1.run("message_agent", { to: "a2", message: "Take the checkout bug." })).toContain(
			"Sent to a2 [000002] for approval",
		)
		// The message itself gives the session that started before the answer its tools, so it can reply
		// in the turn the message starts.
		expect(a2.harness.registerTool).toHaveBeenCalled()
		expect(await a2.run("message_agent", { to: "a1", message: "On it." })).toContain("Delivered to a1")
	})

	it("saves a no and lets the subagent start; /session-messages enable turns messages on later", async () => {
		const dir = tempDir()
		await startSession(dir, {
			id: A2,
			name: "a2",
			cwd: "/work/shop",
			preference: "unset",
		})
		const a1 = await startSession(dir, {
			id: A1,
			name: "a1",
			cwd: "/work/shop",
			preference: "unset",
			answer: false,
		})

		// Two subagents started together share one question.
		expect(await Promise.all([startSubagent(a1), startSubagent(a1)])).toEqual([[undefined], [undefined]])
		expect(a1.ctx.ui.confirm).toHaveBeenCalledTimes(1)
		expect(a1.ctx.ui.notify).toHaveBeenCalledTimes(1)
		expect(a1.ctx.ui.notify).toHaveBeenCalledWith(DISABLED_NOTICE, "info")
		expect(savedPreference(dir)).toBe(false)
		expect(a1.harness.registerTool).not.toHaveBeenCalled()
		await startSubagent(a1)
		expect(a1.ctx.ui.confirm).toHaveBeenCalledTimes(1)

		await a1.harness.getRegisteredCommand("session-messages").handler("enable", a1.ctx as never)
		expect(savedPreference(dir)).toBe(true)
		expect(a1.ctx.ui.notify).toHaveBeenLastCalledWith(ENABLED_NOTICE, "info")
		expect(await a1.run("message_agent", { to: "a2", message: "hi" })).toContain("Sent to a2 [000002] for approval")

		await a1.harness.getRegisteredCommand("session-messages").handler("disable", a1.ctx as never)
		expect(await a1.run("message_agent", { to: "a2", message: "hi" })).toBe(DISABLED_NOTICE)
	})

	it("drops closed sessions and removes sockets left by crashed ones", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		await a2.stop()
		const crashed = join(dir, "dead00.sock")
		spawnSync(process.execPath, [
			"-e",
			`require("node:net").createServer().listen(${JSON.stringify(crashed)}, () => process.kill(process.pid, "SIGKILL"))`,
		])
		expect(existsSync(crashed)).toBe(true)

		expect(await a1.run("list_agents", {})).toContain("No other Kimchi session is running on this machine.")
		expect(existsSync(crashed)).toBe(false)
		expect(existsSync(join(dir, "000001.sock"))).toBe(true)
	})
})
