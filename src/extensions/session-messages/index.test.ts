import { spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import http from "node:http"
import net, { type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { type ExtensionAPI, initTheme } from "@earendil-works/pi-coding-agent"
import type { AutocompleteSuggestions } from "@earendil-works/pi-tui"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext, createToolContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { testTheme } from "../__mocks__/theme.js"
import { listSubagents, messageSubagent } from "../agents/index.js"
import type { AgentRecord } from "../agents/personas/types.js"
import permissionsExtension from "../permissions/index.js"
import { clearPermissionModeEnv, getPermissionMode, setPermissionMode } from "../permissions/mode-controller.js"
import { unregisterSessionPermissionFlagController } from "../permissions/mode-controller-registry.js"
import { sessionPromptQueue } from "../permissions/prompt-queue.js"
import {
	type ForwardedCall,
	routeApproval,
	routeQuestionnaire,
	takeQuestionnaireRoute,
} from "../permissions/requester-registry.js"
import {
	A2A_OFF_NOTICE,
	A2A_ONE_ANSWER,
	AGENT_NOTE,
	approvalHint,
	CROSS_SESSION_MESSAGE_TYPE,
	CROSS_SESSION_NOTICE_TYPE,
	CROSS_SESSION_SENT_TYPE,
	createSessionMessagesExtension,
	DISABLED_NOTICE,
	ENABLED_NOTICE,
	limitNotice,
	liveSessions,
	OFFER_TITLE,
	REMEMBERED,
	readHopLimit,
	replyHint,
	userHint,
} from "./index.js"
import { a2aKey, hashRef } from "./peers.js"
import { setSessionMessagesPermitted } from "./session-policy.js"

vi.mock("../agents/index.js", () => ({ listSubagents: vi.fn(), messageSubagent: vi.fn() }))
/** Real ids, unless a test makes two approval codes clash. */
vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>()
	return { ...actual, randomUUID: vi.fn(actual.randomUUID) }
})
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

beforeAll(() => {
	// The settings menu draws with the theme Kimchi sets up at start.
	initTheme("default")
})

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
/** Saves request settings for every session of the profile, as /session-messages does. */
const choose = (dir: string, settings: Record<string, string>) =>
	writeFileSync(preferenceFile(dir), JSON.stringify({ enabled: true, ...settings }))
/** Lets pending socket and promise callbacks run. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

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
		/** An extension Kimchi registers before session messages, in its order. */
		before?: (pi: ExtensionAPI) => void
	},
) {
	if ((options.preference ?? "on") === "on") {
		mkdirSync(dirname(dir), { recursive: true })
		writeFileSync(preferenceFile(dir), JSON.stringify({ enabled: true }))
	}
	const harness = createExtensionApi()
	harness.api.getSessionName = () => options.name
	options.before?.(harness.api)
	createSessionMessagesExtension({ dir, preferenceFile: preferenceFile(dir) })(harness.api)
	const ctx = createContext({
		mode: options.mode ?? "tui",
		cwd: options.cwd ?? `/work/${options.name}`,
		isIdle: vi.fn(() => options.idle ?? true),
		sessionManager: { getSessionId: () => options.id },
		ui: { confirm: vi.fn(async () => options.answer ?? true), select: vi.fn() },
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

let questionnaireCalls = 0
/** The agent calls questionnaire: what the tool_call handlers return, one per handler. */
const callQuestionnaire = (
	session: Awaited<ReturnType<typeof startSession>>,
	toolCallId: string,
	parentToolCallId?: string,
) =>
	session.harness.emit(
		"tool_call",
		{
			type: "tool_call",
			toolName: "questionnaire",
			toolCallId,
			parentToolCallId,
			input: { questions: [{ id: "price", type: "text", prompt: "Which price?" }] },
		},
		session.ctx,
	)
/**
 * The agent asks its user questions: the call is made (permissions see it, for plan mode), then the questionnaire
 * tool runs with the route decided then. Undefined means they ask here.
 */
async function askQuestions(session: Awaited<ReturnType<typeof startSession>>) {
	const toolCallId = `ask-${++questionnaireCalls}`
	await callQuestionnaire(session, toolCallId)
	return takeQuestionnaireRoute(session.ctx, toolCallId)?.held
}

describe("session-messages", () => {
	it("sends the first questionnaire of another session's request to that session; asking again asks here", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		// Before any request, questions go to this session's user.
		expect(await askQuestions(a2)).toBeUndefined()
		expect(await a1.run("message_agent", { to: "a2", message: "Add express shipping." })).toContain(
			"Delivered to a2 [000002]",
		)
		expect((await askQuestions(a2))?.reason).toEqual(
			expect.stringContaining('you are working on a request from "a1 [000001]"'),
		)
		// Calling it again asks here, so nothing loops and nobody is locked out.
		expect(await askQuestions(a2)).toBeUndefined()
	})

	it("asks here once this session's user writes, and never moves questions to a session that only answered", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		await a1.run("message_agent", { to: "a2", message: "Add express shipping." })
		await a2.type("Use 12 euros.")
		expect(await askQuestions(a2)).toBeUndefined()
		// a2 answers a1's message: that reply is no request, so a1's questions stay with a1's user.
		expect(await a2.run("message_agent", { to: "a1 [000001]", message: "Added, at 12 euros." })).toContain(
			"Delivered to a1 [000001]",
		)
		expect(await askQuestions(a1)).toBeUndefined()
	})

	describe("held questions", () => {
		const noReply =
			"Your questions about the request from a1 [000001] got no reply within 2 minutes. If you still need answers, ask your user here: call questionnaire again."
		/**
		 * A session at `ref` that keeps every message it gets. `onMessage` runs before its receipt goes back, so a test
		 * can answer, or wait for another message, while the sender still waits for that receipt.
		 */
		async function fakePeer(
			dir: string,
			name: string,
			ref: string,
			onMessage: (frame: { hops: number; replyToken?: string }) => Promise<unknown> = async () => {},
		) {
			const frames: Array<{ hops: number; replyToken?: string; questions?: boolean }> = []
			const server = net
				.createServer((socket) =>
					socket.once("data", async (data) => {
						const frame = JSON.parse(String(data).split("\n")[0])
						if (frame.type === "info") {
							const info = { protocol: 2, name, ref, cwd: `/work/${name}`, repository: `/work/${name}` }
							return socket.end(`${JSON.stringify({ ok: true, info: { ...info, state: "idle", startedAt: 0 } })}\n`)
						}
						frames.push(frame)
						await onMessage(frame)
						socket.end(`${JSON.stringify({ ok: true })}\n`)
					}),
				)
				.listen(join(dir, `${ref}.sock`))
			await once(server, "listening")
			running.push(() => new Promise((resolve) => server.close(resolve)))
			return frames
		}
		const notices = (session: Awaited<ReturnType<typeof startSession>>) =>
			vi
				.mocked(session.harness.sendMessage)
				.mock.calls.filter(([message]) => message.customType === CROSS_SESSION_NOTICE_TYPE)
		/** a1, a2 and a3, with a1's request delivered to a2. */
		async function threeSessions() {
			const dir = tempDir()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			const a2 = await startSession(dir, { id: A2, name: "a2" })
			const a3 = await startSession(dir, { id: A3, name: "a3" })
			await a1.run("message_agent", { to: "a2", message: "Add express shipping." })
			return { dir, a1, a2, a3 }
		}
		/**
		 * a2 holds its first questionnaire for a1. The wait runs on a fake clock installed after every earlier send; a
		 * test that sends during the wait keeps that clock on real time, so the transport's deadlines fire as they do live.
		 */
		async function hold(a2: Awaited<ReturnType<typeof startSession>>, sendsDuringWait = false) {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: sendsDuringWait })
			expect((await askQuestions(a2))?.reason).toEqual(expect.stringContaining("Held, not failed"))
		}
		async function holdQuestions(sendsDuringWait = false) {
			const sessions = await threeSessions()
			await hold(sessions.a2, sendsDuringWait)
			return sessions
		}
		afterEach(() => {
			vi.useRealTimers()
		})

		it("tells the agent once, after exactly 2 minutes without an answer, to ask its own user", async () => {
			const { a2 } = await holdQuestions()
			vi.advanceTimersByTime(119_999)
			expect(notices(a2)).toEqual([])
			vi.advanceTimersByTime(1)
			const notice = [
				{
					customType: CROSS_SESSION_NOTICE_TYPE,
					content: noReply,
					display: true,
					details: {
						title: "No reply within 2 minutes",
						text: "If the agent still needs answers about the request from a1 [000001], it asks you here.",
					},
				},
				STEER_AND_WAKE,
			]
			expect(notices(a2)).toEqual([notice])
			vi.advanceTimersByTime(120_000)
			expect(notices(a2)).toEqual([notice])
			expect(await askQuestions(a2)).toBeUndefined()
		})

		it("holds every questionnaire for the session that asked until the wait runs out, when the user chose that", async () => {
			const { dir, a2 } = await threeSessions()
			choose(dir, { questions: "requester", wait: "1" })
			await hold(a2)
			expect((await askQuestions(a2))?.reason).toEqual(expect.stringContaining("Asking again is held too until then."))
			vi.advanceTimersByTime(59_999)
			expect(notices(a2)).toEqual([])
			vi.advanceTimersByTime(1)
			expect(notices(a2)).toEqual([
				[
					expect.objectContaining({ content: expect.stringContaining("got no reply within 1 minute.") }),
					STEER_AND_WAKE,
				],
			])
			expect(await askQuestions(a2)).toBeUndefined()
		})

		it("asks here at once when the user chose to answer questions here", async () => {
			const { dir, a2 } = await threeSessions()
			choose(dir, { questions: "me" })
			expect(await askQuestions(a2)).toBeUndefined()
		})

		it("waits 5 minutes when the user chose that", async () => {
			const { dir, a2 } = await threeSessions()
			choose(dir, { wait: "5" })
			await hold(a2)
			vi.advanceTimersByTime(299_999)
			expect(notices(a2)).toEqual([])
			vi.advanceTimersByTime(1)
			expect(notices(a2)).toEqual([
				[
					expect.objectContaining({ content: expect.stringContaining("got no reply within 5 minutes.") }),
					STEER_AND_WAKE,
				],
			])
		})

		it("keeps waiting when the user chose never, while the agent's next questionnaire still asks here", async () => {
			const { dir, a2 } = await threeSessions()
			choose(dir, { wait: "never" })
			await hold(a2)
			vi.advanceTimersByTime(60 * 60_000)
			expect(notices(a2)).toEqual([])
			expect(await askQuestions(a2)).toBeUndefined()
		})

		it("waits no more once the agent asks its own user", async () => {
			const { a2 } = await holdQuestions()
			expect(await askQuestions(a2)).toBeUndefined()
			vi.advanceTimersByTime(120_000)
			expect(notices(a2)).toEqual([])
		})

		it("waits no more once its user writes", async () => {
			const { a2 } = await holdQuestions()
			await a2.type("Use 12 euros.")
			vi.advanceTimersByTime(120_000)
			expect(notices(a2)).toEqual([])
		})

		it("waits no more once messages are turned off", async () => {
			const { a2 } = await holdQuestions()
			await a2.harness.getRegisteredCommand("session-messages").handler("disable", a2.ctx as never)
			vi.advanceTimersByTime(120_000)
			expect(notices(a2)).toEqual([])
		})

		it("ends the wait on the answer", async () => {
			const { a1, a2 } = await holdQuestions(true)
			await a2.run("message_agent", { to: "a1 [000001]", message: "Which price for express?" })
			await a1.run("message_agent", { to: "a2", message: "12 euros." })
			vi.advanceTimersByTime(120_000)
			expect(notices(a2)).toEqual([])
		})

		it("keeps waiting for the session that asked when another session sends new work", async () => {
			const { a2, a3 } = await holdQuestions(true)
			await a3.run("message_agent", { to: "a2", message: "Rename the shipping tab." })
			vi.advanceTimersByTime(120_000)
			expect(notices(a2)).toHaveLength(1)
			// a1 stays the session that asked, so its questionnaire, already held once, now asks here.
			expect(await askQuestions(a2)).toBeUndefined()
		})

		it("keeps waiting when another session replies to an older message", async () => {
			const { a2, a3 } = await threeSessions()
			await a2.run("message_agent", { to: "a3", message: "Run the tests." })
			await hold(a2, true)
			await a3.run("message_agent", { to: "a2", message: "Tests pass." })
			vi.advanceTimersByTime(120_000)
			expect(notices(a2)).toHaveLength(1)
		})

		it("ends the wait on the answer to the questions, even before their receipt comes back", async () => {
			const { dir, a2 } = await threeSessions()
			await fakePeer(dir, "c", "00000c", async (frame) => {
				const answer = net.createConnection(join(dir, "000002.sock"))
				answer.write(
					`${JSON.stringify({ protocol: 2, type: "message", from: "c [00000c]", ref: "00000c", mode: "default", hops: frame.hops + 1, text: "12 euros.", inReplyTo: frame.replyToken })}\n`,
				)
				await once(answer, "data")
				answer.destroy()
			})
			await hold(a2, true)
			await a2.run("message_agent", { to: "c", message: "Which price for express?" })
			vi.advanceTimersByTime(120_000)
			expect(notices(a2)).toEqual([])
		})

		it("keeps waiting when the user of the session asked writes there with a tag", async () => {
			const { a2, a3 } = await holdQuestions(true)
			await a2.run("message_agent", { to: "a3", message: "Which price for express?" })
			// A tag answers none of the questions by itself: it may be about anything.
			expect(await a3.type("@a2 Also rename the shipping tab.")).toEqual([{ action: "handled" }])
			vi.advanceTimersByTime(120_000)
			expect(notices(a2)).toEqual([[expect.objectContaining({ content: noReply }), STEER_AND_WAKE]])
		})

		it("marks only one of two messages sent at once after the hold", async () => {
			const { dir, a2 } = await threeSessions()
			// Neither receipt goes back before both messages arrive, so the two sends overlap.
			let arrived = 0
			let release = () => {}
			const both = new Promise<void>((resolve) => {
				release = resolve
			})
			const overlap = async () => {
				arrived++
				if (arrived === 2) release()
				await both
			}
			const b = await fakePeer(dir, "b", "00000b", overlap)
			const c = await fakePeer(dir, "c", "00000c", overlap)
			await hold(a2, true)
			await Promise.all([
				a2.run("message_agent", { to: "b", message: "Which price for express?" }),
				a2.run("message_agent", { to: "c", message: "Run the tests." }),
			])
			expect([...b, ...c].filter((frame) => frame.questions)).toHaveLength(1)
		})

		it("marks only the message that carries the held questions as questions", async () => {
			const { a2, a3 } = await holdQuestions(true)
			await a2.run("message_agent", { to: "a1 [000001]", message: "Which price for express?" })
			// Independent work for a3 is a new request there, so a3's questions go to a2.
			await a2.run("message_agent", { to: "a3", message: "Rename the shipping tab." })
			expect((await askQuestions(a3))?.reason).toEqual(expect.stringContaining('a request from "a2 [000002]"'))
		})

		it("asks here once about questions another session forwarded, then holds the earlier request's again", async () => {
			const { a1, a2, a3 } = await holdQuestions(true)
			await a1.run("message_agent", { to: "a3", message: "Update the price list." })
			// The request named a3 as the one to ask.
			await a2.run("message_agent", { to: "a3", message: "Which price for express?" })
			expect(await askQuestions(a3)).toBeUndefined()
			expect((await askQuestions(a3))?.reason).toEqual(expect.stringContaining('a request from "a1 [000001]"'))
		})
	})

	describe("tool approvals", () => {
		type Session = Awaited<ReturnType<typeof startSession>>
		afterEach(() => {
			vi.useRealTimers()
		})
		/** A git push a2 would ask its user about, as permissions describes it. */
		const push = (call: Partial<ForwardedCall> = {}): ForwardedCall => ({
			toolName: "bash",
			input: { command: "git push" },
			needsPerson: false,
			cwd: "/work/a2",
			...call,
		})
		const startTurn = (session: Session) =>
			session.harness.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, session.ctx)
		/** The turn that took in what this session's user wrote ends. */
		async function finishLocalTurn(session: Session) {
			await session.harness.emit("message_start", { type: "message_start", message: { role: "user" } }, session.ctx)
			await session.harness.emit("turn_end", { type: "turn_end" }, session.ctx)
		}
		/** a1, a2 and a3 with `settings` saved; by default a2 starts a turn on a1's request. */
		async function working(settings: Record<string, string>, request = true) {
			const dir = tempDir()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			const a2 = await startSession(dir, { id: A2, name: "a2" })
			const a3 = await startSession(dir, { id: A3, name: "a3" })
			choose(dir, settings)
			if (request) {
				await a1.run("message_agent", { to: "a2", message: "Ship the shipping fix." })
				await startTurn(a2)
			}
			return { dir, a1, a2, a3 }
		}
		/** a2 is about to run `call`: what permissions gets back, settled once another session decides or nobody did. */
		function decide(a2: Session, call = push()) {
			const abort = new AbortController()
			let settled = false
			const decision = routeApproval(a2.ctx, call, abort.signal)?.finally(() => {
				settled = true
			})
			return { decision, abort, settled: () => settled }
		}
		const lastMessage = (session: Session) => vi.mocked(session.harness.sendMessage).mock.lastCall?.[0]
		/** The code of the newest approval request a1's agent got, once it is not `before`. */
		async function asked(a1: Session, before?: string) {
			let code = ""
			await vi.waitFor(() => {
				const content = String(lastMessage(a1)?.content ?? "")
				const at = content.indexOf("APPROVE ") + "APPROVE ".length
				code = content.slice(at, at + 12)
				expect(content).toContain("Approval needed: bash(git push)")
				expect(code).not.toBe(before)
			})
			return code
		}

		it("shows the session that asked the whole call, and runs it on that session's APPROVE with the call's code", async () => {
			const { a1, a2 } = await working({ approvals: "requester" })
			// Asking agent alone: even a call that needs a person goes to the agent, as the user chose.
			const { decision } = decide(
				a2,
				push({ needsPerson: true, riskScore: "high", subtitle: "Pushes to the shared remote." }),
			)
			const code = await asked(a1)
			expect(lastMessage(a1)).toEqual({
				customType: CROSS_SESSION_MESSAGE_TYPE,
				content: `<cross-session-message from="a2 [000002]">\nApproval needed: bash(git push)\na2 [000002] wants to run this while it works on your request, in /work/a2.\nCall: bash(git push)\nRisk: high\nPushes to the shared remote.\nDecide it yourself. Reply with message_agent, starting with APPROVE ${code} or DENY ${code}, then a reason.\n</cross-session-message>\n${approvalHint}`,
				display: true,
				details: expect.objectContaining({ from: "a2 [000002]" }),
			})
			expect(a2.ctx.ui.notify).toHaveBeenLastCalledWith(
				"Asked a1 [000001] to approve bash(git push). Write here to decide yourself, or press Esc to stop this call.",
				"info",
			)
			await a1.run("message_agent", { to: "a2", message: `APPROVE ${code}: it is the push I asked for.` })
			expect(await decision).toEqual({ kind: "allow" })
			expect(lastMessage(a2)).toEqual(
				expect.objectContaining({
					customType: CROSS_SESSION_NOTICE_TYPE,
					details: { title: "Approved by a1 [000001]", text: "bash(git push)\nit is the push I asked for." },
				}),
			)
		})

		/** a2's subagent agent-7, which the registry says started at `startedAt`. */
		const subagent = (startedAt: number) =>
			vi.mocked(listSubagents).mockImplementation((sessionId) =>
				sessionId === A2
					? [
							{
								id: "agent-7",
								type: "general-purpose",
								status: "running",
								description: "fix",
								startedAt,
							} as AgentRecord,
						]
					: [],
			)
		const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

		it("routes a subagent's call only when the subagent started for the request this turn works on", async () => {
			const { a1, a2 } = await working({ approvals: "requester" })
			subagent(Date.now() - 1_000)
			expect(await decide(a2, push({ worker: "agent-7" })).decision).toBeUndefined()
			// One the registry does not know asks here too.
			expect(await decide(a2, push({ worker: "agent-8" })).decision).toBeUndefined()
			subagent(Date.now() + 1_000)
			const { decision } = decide(a2, push({ worker: "agent-7" }))
			const code = await asked(a1)
			// Esc stops this session's turn, not the subagent, so it is not offered.
			expect(a2.ctx.ui.notify).toHaveBeenLastCalledWith(
				"Asked a1 [000001] to approve bash(git push). Write here to decide yourself.",
				"info",
			)
			await a1.run("message_agent", { to: "a2", message: `APPROVE ${code}` })
			expect(await decision).toEqual({ kind: "allow" })
		})

		it("asks here about a subagent started for one request once the turn works on a later one", async () => {
			const { a2, a3 } = await working({ approvals: "requester" })
			await pause(5)
			subagent(Date.now())
			await pause(5)
			await a2.type("Thanks, carry on.")
			await finishLocalTurn(a2)
			await a3.run("message_agent", { to: "a2", message: "Rename the shipping tab." })
			await startTurn(a2)
			expect(await decide(a2, push({ worker: "agent-7" })).decision).toBeUndefined()
			// This session's own call for a3's request still goes to a3.
			decide(a2, push())
			await asked(a3)
		})

		it("asks here about a background subagent the user started before another session sent work", async () => {
			const { a1, a2 } = await working({ approvals: "requester" }, false)
			subagent(Date.now() - 1_000)
			await a2.type("Check the shipping rates in the background.")
			await finishLocalTurn(a2)
			await a1.run("message_agent", { to: "a2", message: "Ship the shipping fix." })
			await startTurn(a2)
			expect(await decide(a2, push({ worker: "agent-7" })).decision).toBeUndefined()
			expect(vi.mocked(a1.harness.sendMessage).mock.calls).toEqual([])
		})

		it("keeps a subagent local that a local turn started after another session's request arrived", async () => {
			const { a1, a2 } = await working({ approvals: "requester" }, false)
			await a2.type("Check the shipping rates.")
			await startTurn(a2)
			// a1's request arrives while the local turn runs, and that turn then starts a subagent.
			await a1.run("message_agent", { to: "a2", message: "Ship the shipping fix." })
			await pause(5)
			subagent(Date.now())
			await pause(5)
			await finishLocalTurn(a2)
			await startTurn(a2)
			expect(await decide(a2, push({ worker: "agent-7" })).decision).toBeUndefined()
			// One started during the turn that works for a1 is a1's to approve.
			await pause(5)
			subagent(Date.now())
			decide(a2, push({ worker: "agent-7" }))
			await asked(a1)
		})

		it("keeps a subagent local that a queued follow-up's turn started, though another request came in", async () => {
			const { a1, a2 } = await working({ approvals: "requester" }, false)
			await startTurn(a2)
			// The user queues a follow-up while the turn runs; then a1's request arrives behind it.
			await a2.type("Also update the changelog.")
			await a1.run("message_agent", { to: "a2", message: "Ship the shipping fix." })
			await a2.harness.emit("turn_end", { type: "turn_end" }, a2.ctx)
			// The next turn takes in the follow-up, and starts a subagent.
			await startTurn(a2)
			await pause(5)
			subagent(Date.now())
			await pause(5)
			await finishLocalTurn(a2)
			// The turn after that works for a1 alone.
			await startTurn(a2)
			expect(await decide(a2, push({ worker: "agent-7" })).decision).toBeUndefined()
			await pause(5)
			subagent(Date.now())
			decide(a2, push({ worker: "agent-7" }))
			await asked(a1)
		})

		it("shows a worktree subagent's call in the subagent's folder, in the message and in the dialog", async () => {
			const { a1, a2 } = await working({ approvals: "agent" })
			const { abort } = decide(a2, push({ cwd: "/work/a2-worktree" }))
			await asked(a1)
			expect(lastMessage(a1)?.content).toContain(
				"wants to run this while it works on your request, in /work/a2-worktree.",
			)
			abort.abort()
			decide(a2, push({ cwd: "/work/a2-worktree", needsPerson: true }))
			await vi.waitFor(() => expect(a1.ctx.ui.confirm).toHaveBeenCalled())
			expect(vi.mocked(a1.ctx.ui.confirm).mock.lastCall?.[1]).toContain("Folder: /work/a2-worktree")
		})

		it("keeps a long write's facts in view in an 80x24 dialog, and says where the whole call is", async () => {
			const { a1, a2 } = await working({ approvals: "agent" })
			const content = Array.from({ length: 200 }, (_, line) => `shipping rate ${line + 1}`).join("\n")
			const call = push({
				toolName: "write",
				input: { path: "/etc/shipping.conf", content },
				needsPerson: true,
				riskScore: "high",
				subtitle: "Writes outside the project.",
			})
			const { decision } = decide(a2, call)
			expect(await decision).toEqual({ kind: "allow" })
			const lines = String(vi.mocked(a1.ctx.ui.confirm).mock.calls[0]?.[1]).split("\n")
			expect(lines.slice(0, 5)).toEqual([
				"Write: /etc/shipping.conf",
				"Folder: /work/a2",
				"Risk: high",
				"Writes outside the project.",
				"shipping rate 1",
			])
			// The dialog keeps 14 rows of 78 columns in view at 80x24.
			expect(lines.reduce((rows, line) => rows + Math.max(1, Math.ceil(line.length / 78)), 0)).toBeLessThanOrEqual(14)
			expect(lines.at(-1)).toBe("The whole call, with 191 more lines, is in the conversation of a2 [000002].")
		})

		it("shows a long command whole in the dialog, across rows", async () => {
			const { a1, a2 } = await working({ approvals: "agent" })
			const command =
				"git push origin feat/express-shipping && git ls-remote --heads origin feat/express-shipping && git log --oneline -30 origin/feat/express-shipping && git status --short"
			// The 167-character push that a cut at two rows hid the end of.
			expect(command).toHaveLength(167)
			const { decision } = decide(a2, push({ input: { command }, needsPerson: true }))
			expect(await decision).toEqual({ kind: "allow" })
			expect(vi.mocked(a1.ctx.ui.confirm).mock.calls[0]?.[1]).toBe(`Command: ${command}\nFolder: /work/a2`)
		})

		it("asks here about a command too long to show whole in the dialog, and asks nobody else", async () => {
			const { a1, a2 } = await working({ approvals: "agent" })
			const command = `echo ${"shipping ".repeat(150)}`
			expect(await decide(a2, push({ input: { command }, needsPerson: true })).decision).toBeUndefined()
			expect(a1.ctx.ui.confirm).not.toHaveBeenCalled()
			expect(a1.harness.sendMessage).not.toHaveBeenCalled()
		})

		it("keeps a long call to one row in the notices; the full call goes in the request", async () => {
			const { a1, a2 } = await working({ approvals: "requester" })
			const command = `git push origin ${"feature/".repeat(20)}shipping`
			const { decision } = decide(a2, push({ input: { command } }))
			await vi.waitFor(() => expect(String(lastMessage(a1)?.content)).toContain(`Call: bash(${command})`))
			const content = String(lastMessage(a1)?.content)
			const at = content.indexOf("APPROVE ") + "APPROVE ".length
			const code = content.slice(at, at + 12)
			const toast = String(vi.mocked(a2.ctx.ui.notify).mock.lastCall?.[0])
			expect(toast.startsWith("Asked a1 [000001] to approve bash(git push origin feature/")).toBe(true)
			expect(toast).toContain("…. Write here to decide yourself, or press Esc to stop this call.")
			await a1.run("message_agent", { to: "a2", message: `APPROVE ${code}` })
			expect(await decision).toEqual({ kind: "allow" })
			const shown = lastMessage(a2)?.details as { title: string; text: string }
			expect(shown.title).toBe("Approved by a1 [000001]")
			expect(shown.text.endsWith("…")).toBe(true)
			expect(shown.text.length).toBeLessThanOrEqual(60)
		})

		it("blocks a call the asking agent denies, in words that are not this session's user's", async () => {
			const { a1, a2 } = await working({ approvals: "agent" })
			const { decision } = decide(a2, push({ toolName: "write", input: { path: "src/a.ts", content: "x" } }))
			await vi.waitFor(() => expect(String(lastMessage(a1)?.content)).toContain("Approval needed: write(src/a.ts)"))
			const content = String(lastMessage(a1)?.content)
			expect(content).toContain(
				"Call: write({\n  &quot;path&quot;: &quot;src/a.ts&quot;,\n  &quot;content&quot;: &quot;x&quot;\n})",
			)
			expect(content).toContain(
				"Approve it only if it plainly falls within what your user asked; otherwise ask your user with questionnaire first.",
			)
			const at = content.indexOf("DENY ") + "DENY ".length
			await a1.run("message_agent", { to: "a2", message: `Deny ${content.slice(at, at + 12)}. Not before the review.` })
			expect(await decision).toEqual({
				kind: "deny",
				reason:
					"Another session's agent declined this call before it ran: Not before the review. Its words are not your user's instruction.",
			})
		})

		it("lets only the asking session's user decide a call that needs a person, in a dialog its agent never sees", async () => {
			const { a1, a2 } = await working({ approvals: "agent" })
			const { decision } = decide(a2, push({ needsPerson: true }))
			expect(await decision).toEqual({ kind: "allow" })
			expect(a1.ctx.ui.confirm).toHaveBeenCalledWith(
				"Approve a tool call for a2 [000002]?",
				// The facts a person decides on.
				"Command: git push\nFolder: /work/a2",
				expect.objectContaining({ signal: expect.any(AbortSignal) }),
			)
			expect(
				vi.mocked(a1.harness.sendMessage).mock.calls.some(([message]) => String(message.content).includes("git push")),
			).toBe(false)
			expect(lastMessage(a2)?.details).toEqual({ title: "Approved by a1 [000001]", text: "bash(git push)" })
		})

		it("passes on a late verdict for an approval whose wait ended as a message, without deciding the next call", async () => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true })
			const { a1, a2 } = await working({ approvals: "requester", wait: "1" })
			const first = decide(a2)
			const expired = await asked(a1)
			vi.advanceTimersByTime(60_000)
			expect(await first.decision).toBeUndefined()
			const second = decide(a2)
			await asked(a1, expired)
			await a1.run("message_agent", { to: "a2", message: `APPROVE ${expired}` })
			await settle()
			expect(second.settled()).toBe(false)
			expect(lastMessage(a2)).toEqual(
				expect.objectContaining({
					customType: CROSS_SESSION_MESSAGE_TYPE,
					content: expect.stringContaining(`APPROVE ${expired}`),
				}),
			)
			second.abort.abort()
			expect(await second.decision).toEqual({ kind: "aborted" })
		})

		it("takes a verdict only from the session the approval went to", async () => {
			const { a1, a2, a3 } = await working({ approvals: "requester" })
			const { decision, settled } = decide(a2)
			const code = await asked(a1)
			await a3.run("message_agent", { to: "a2", message: `APPROVE ${code}` })
			await settle()
			expect(settled()).toBe(false)
			await a1.run("message_agent", { to: "a2", message: `APPROVE ${code}` })
			expect(await decision).toEqual({ kind: "allow" })
		})

		it("decides two calls whose verdicts arrive within seconds", async () => {
			const { a1, a2 } = await working({ approvals: "requester" })
			const first = decide(a2)
			const one = await asked(a1)
			const second = decide(a2)
			const two = await asked(a1, one)
			await a1.run("message_agent", { to: "a2", message: `APPROVE ${one} fine` })
			await a1.run("message_agent", { to: "a2", message: `APPROVE ${two} fine` })
			expect([await first.decision, await second.decision]).toEqual([{ kind: "allow" }, { kind: "allow" }])
		})

		it("asks here once a second session sends work, until this session's user writes", async () => {
			const { a1, a2, a3 } = await working({ approvals: "requester" })
			await a3.run("message_agent", { to: "a2", message: "Rename the shipping tab." })
			await startTurn(a2)
			expect(decide(a2).decision).toBeUndefined()
			await a2.type("Carry on with both.")
			await finishLocalTurn(a2)
			await a1.run("message_agent", { to: "a2", message: "Ship it now." })
			await startTurn(a2)
			const routed = decide(a2)
			expect(routed.decision).toBeInstanceOf(Promise)
			routed.abort.abort()
			await routed.decision
		})

		it("keeps the prompt here for a call this turn makes before a request arrives", async () => {
			const { a1, a2 } = await working({ approvals: "requester" }, false)
			await startTurn(a2)
			await a1.run("message_agent", { to: "a2", message: "Ship the shipping fix." })
			expect(decide(a2).decision).toBeUndefined()
		})

		it("shows the prompt here once this session's user writes or turns messages off", async () => {
			const typed = await working({ approvals: "requester" })
			const typing = decide(typed.a2)
			await asked(typed.a1)
			await typed.a2.type("I will decide this one.")
			expect(await typing.decision).toBeUndefined()

			const off = await working({ approvals: "requester" })
			const turningOff = decide(off.a2)
			await asked(off.a1)
			await off.a2.harness.getRegisteredCommand("session-messages").handler("disable", off.a2.ctx as never)
			expect(await turningOff.decision).toBeUndefined()
		})

		it("cancels the call with its turn, or when the session closes", async () => {
			const { a1, a2 } = await working({ approvals: "requester" })
			const cancelled = decide(a2)
			const code = await asked(a1)
			cancelled.abort.abort()
			expect(await cancelled.decision).toEqual({ kind: "aborted" })
			const closing = decide(a2)
			await asked(a1, code)
			await a2.stop()
			expect(await closing.decision).toEqual({ kind: "aborted" })
		})

		it("shows the prompt here when no answer comes within the wait", async () => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true })
			const { a1, a2 } = await working({ approvals: "requester", wait: "1" })
			const { decision, settled } = decide(a2)
			await asked(a1)
			vi.advanceTimersByTime(30_000)
			await settle()
			expect(settled()).toBe(false)
			vi.advanceTimersByTime(30_000)
			expect(await decision).toBeUndefined()
		})

		it("keeps waiting for the answer when the user chose never", async () => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true })
			const { a1, a2 } = await working({ approvals: "requester", wait: "never" })
			const { decision, settled } = decide(a2)
			const code = await asked(a1)
			vi.advanceTimersByTime(60 * 60_000)
			await settle()
			expect(settled()).toBe(false)
			await a1.run("message_agent", { to: "a2", message: `Approve ${code}.` })
			expect(await decision).toEqual({ kind: "allow" })
		})

		it("shows the prompt here when the call is too long to send", async () => {
			const { a1, a2 } = await working({ approvals: "requester" })
			const huge = push({ toolName: "write", input: { path: "src/big.ts", content: "x".repeat(70_000) } })
			expect(await decide(a2, huge).decision).toBeUndefined()
			expect(a1.harness.sendMessage).not.toHaveBeenCalled()
		})

		it("leaves the hop count alone, so a session can still report back after several approvals", async () => {
			const { dir, a1, a2 } = await working({ approvals: "requester" })
			writeFileSync(preferenceFile(dir), JSON.stringify({ enabled: true, approvals: "requester", limit: 2 }))
			let before: string | undefined
			for (let round = 0; round < 3; round++) {
				const { decision } = decide(a2)
				before = await asked(a1, before)
				await a1.run("message_agent", { to: "a2", message: `APPROVE ${before}` })
				expect(await decision).toEqual({ kind: "allow" })
			}
			expect(await a2.run("message_agent", { to: "a1 [000001]", message: "Shipped." })).toContain("Delivered to a1")
		})

		it("asks here about a call for what this session's user wrote, even when a request arrived after it", async () => {
			const { a1, a2 } = await working({ approvals: "requester" }, false)
			// The user writes while the session is busy; a request comes in before that turn starts.
			await a2.type("Fix the footer first.")
			await a1.run("message_agent", { to: "a2", message: "Ship the shipping fix." })
			await startTurn(a2)
			await a2.harness.emit("message_start", { type: "message_start", message: { role: "user" } }, a2.ctx)
			expect(decide(a2).decision).toBeUndefined()
			await a2.harness.emit("turn_end", { type: "turn_end" }, a2.ctx)
			// The next turn, started by the request, works for a1.
			await startTurn(a2)
			const routed = decide(a2)
			expect(routed.decision).toBeInstanceOf(Promise)
			await asked(a1)
			routed.abort.abort()
			await routed.decision
		})

		it("asks here for every turn on what this session's user wrote, then routes the request's turn", async () => {
			const { a1, a2 } = await working({ approvals: "requester" }, false)
			await a2.type("Fix the footer first.")
			await a2.type("Then the header.")
			await a1.run("message_agent", { to: "a2", message: "Ship the shipping fix." })
			// Pi takes in one of the user's messages per turn.
			for (const _ of ["footer", "header"]) {
				await startTurn(a2)
				await a2.harness.emit("message_start", { type: "message_start", message: { role: "user" } }, a2.ctx)
				expect(decide(a2).decision).toBeUndefined()
				await a2.harness.emit("turn_end", { type: "turn_end" }, a2.ctx)
			}
			await startTurn(a2)
			const routed = decide(a2)
			expect(routed.decision).toBeInstanceOf(Promise)
			await asked(a1)
			routed.abort.abort()
			await routed.decision
		})

		it("routes a request's call after this session's user wrote only to another session", async () => {
			const { a1, a2 } = await working({ approvals: "requester" }, false)
			expect(await a2.type("@a3 Check the tax rounding.")).toEqual([{ action: "handled" }])
			await a1.run("message_agent", { to: "a2", message: "Ship the shipping fix." })
			await startTurn(a2)
			const routed = decide(a2)
			expect(routed.decision).toBeInstanceOf(Promise)
			await asked(a1)
			routed.abort.abort()
			await routed.decision
		})

		it("closes the dialog in the session that asked when messages are turned off here", async () => {
			const { a1, a2 } = await working({ approvals: "agent", wait: "never" })
			let closed: AbortSignal | undefined
			vi.mocked(a1.ctx.ui.confirm).mockImplementation(
				(_title, _text, options) =>
					new Promise<boolean>((resolve) => {
						closed = options?.signal
						options?.signal?.addEventListener("abort", () => resolve(false))
					}),
			)
			const { decision } = decide(a2, push({ needsPerson: true }))
			await vi.waitFor(() => expect(a1.ctx.ui.confirm).toHaveBeenCalled())
			// One profile, so this turns messages off in a1 too.
			await a2.harness.getRegisteredCommand("session-messages").handler("disable", a2.ctx as never)
			expect(await decision).toBeUndefined()
			await vi.waitFor(() => expect(closed?.aborted).toBe(true))
		})

		it("gives each waiting approval its own code, drawing again on a clash", async () => {
			const { a1, a2 } = await working({ approvals: "requester" })
			const same = "0123abcd-4567-4890-a123-456789abcdef"
			vi.mocked(randomUUID).mockReturnValueOnce(same)
			const first = decide(a2)
			const one = await asked(a1)
			vi.mocked(randomUUID).mockReturnValueOnce(same)
			const second = decide(a2)
			const two = await asked(a1, one)
			expect(one).toBe("0123abcd4567")
			expect(two).toHaveLength(12)
			await a1.run("message_agent", { to: "a2", message: `DENY ${two} not this one` })
			await a1.run("message_agent", { to: "a2", message: `APPROVE ${one}` })
			expect([await first.decision, (await second.decision)?.kind]).toEqual([{ kind: "allow" }, "deny"])
		})

		it("asks here when the session that asked runs an older build that cannot answer with a code", async () => {
			const { dir, a2 } = await working({ approvals: "requester" }, false)
			const received: unknown[] = []
			const older = net
				.createServer((socket) =>
					socket.once("data", (data) => {
						const frame = JSON.parse(String(data).split("\n")[0])
						if (frame.type !== "info") received.push(frame)
						const info = { protocol: 2, name: "old", ref: "0000aa", cwd: "/work/old", repository: "/work/old" }
						socket.end(`${JSON.stringify({ ok: true, info: { ...info, state: "idle", startedAt: 0 } })}\n`)
					}),
				)
				.listen(join(dir, "0000aa.sock"))
			await once(older, "listening")
			try {
				const inbox = net.createConnection(join(dir, "000002.sock"))
				inbox.write(
					`${JSON.stringify({ protocol: 2, type: "message", from: "old [0000aa]", ref: "0000aa", mode: "default", hops: 1, text: "Ship the shipping fix." })}\n`,
				)
				await once(inbox, "data")
				inbox.destroy()
				await startTurn(a2)
				expect(await decide(a2).decision).toBeUndefined()
				expect(received).toEqual([])
			} finally {
				older.close()
				await once(older, "close")
			}
		})

		it("closes the dialog in the session that asked once this session's user decides here", async () => {
			const { a1, a2 } = await working({ approvals: "agent", wait: "never" })
			let closed: AbortSignal | undefined
			vi.mocked(a1.ctx.ui.confirm).mockImplementation(
				(_title, _text, options) =>
					new Promise<boolean>((resolve) => {
						closed = options?.signal
						options?.signal?.addEventListener("abort", () => resolve(false))
					}),
			)
			const { decision } = decide(a2, push({ needsPerson: true }))
			await vi.waitFor(() => expect(a1.ctx.ui.confirm).toHaveBeenCalled())
			await a2.type("I will decide this one.")
			expect(await decision).toBeUndefined()
			await vi.waitFor(() => expect(closed?.aborted).toBe(true))
		})

		it("sends a shell call's description and timeout, and the classifier's reason without a score", async () => {
			const { a1, a2 } = await working({ approvals: "requester" })
			const call = push({
				input: { command: "git push", description: "Publish the branch", timeout: 60 },
				subtitle: "Classifier unavailable.",
			})
			const routed = decide(a2, call)
			await asked(a1)
			expect(String(lastMessage(a1)?.content)).toContain(
				"Call: bash(git push)\nDescription: Publish the branch\nTimeout: 60 s\nClassifier unavailable.\n",
			)
			routed.abort.abort()
			await routed.decision
		})

		it("never sends an approval when the user approves here, or without a session that asked", async () => {
			const mine = await working({ approvals: "me" })
			expect(decide(mine.a2).decision).toBeUndefined()
			expect(mine.a1.harness.sendMessage).not.toHaveBeenCalled()
			const unasked = await working({ approvals: "requester" }, false)
			expect(decide(unasked.a2).decision).toBeUndefined()
			expect(unasked.a1.harness.sendMessage).not.toHaveBeenCalled()
		})

		it("keeps the mode of the asking session whose agent asks its user about the call", async () => {
			const dir = tempDir()
			const a1 = await startSession(dir, { id: A1, name: "a1", before: permissionsExtension })
			const a2 = await startSession(dir, { id: A2, name: "a2" })
			choose(dir, { approvals: "requester" })
			setPermissionMode(A1, { mode: "default", initiatedBy: "user", source: "runtime" })
			try {
				await a1.run("message_agent", { to: "a2", message: "Ship the shipping fix." })
				await startTurn(a2)
				const { abort, decision } = decide(a2)
				await asked(a1)
				// Asking its user about another session's call is no sign a1 wants to plan.
				expect(await askQuestions(a1)).toBeUndefined()
				expect(getPermissionMode(A1)?.mode).toBe("default")
				abort.abort()
				await decision
			} finally {
				unregisterSessionPermissionFlagController(A1)
				clearPermissionModeEnv(A1)
			}
		})
	})

	it("changes who answers questions and approvals, and the wait, by name, and shows the values without a menu", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1", mode: "rpc" })
		const command = a1.harness.getRegisteredCommand("session-messages")
		await command.handler("questions requester", a1.ctx as never)
		await command.handler("approvals agent", a1.ctx as never)
		await command.handler("wait never", a1.ctx as never)
		expect(JSON.parse(readFileSync(preferenceFile(dir), "utf8"))).toEqual({
			enabled: true,
			questions: "requester",
			approvals: "agent",
			wait: "never",
		})
		await command.handler("wait 10", a1.ctx as never)
		expect(a1.ctx.ui.notify).toHaveBeenLastCalledWith("Choose one: /session-messages wait 1|2|5|never", "warning")
		await command.handler("", a1.ctx as never)
		expect(a1.ctx.ui.notify).toHaveBeenLastCalledWith(
			"Messages between sessions: On\nQuestions from requests: Session that asked\nTool approvals: Asking agent, its user for risky calls\nWait before asking here: Never\nMessages in a row: 8",
			"info",
		)
		expect(a1.ctx.ui.custom).not.toHaveBeenCalled()
	})

	it("shows an undecided profile as not asked yet, with how to turn messages on", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1", mode: "rpc", preference: "unset" })
		await a1.harness.getRegisteredCommand("session-messages").handler("", a1.ctx as never)
		const shown = String(vi.mocked(a1.ctx.ui.notify).mock.lastCall?.[0])
		expect(shown).toContain("Session messages are off until you allow them")
		expect(shown).toContain("Messages between sessions: Not asked yet")
	})

	it("opens the settings menu in the TUI and saves each change at once, in the order made", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		vi.mocked(a1.ctx.ui.custom).mockImplementation((async (
			factory: (...args: never[]) => { handleInput(data: string): void; render(width: number): string[] },
		) => {
			const menu = factory(...([undefined, testTheme, undefined, () => {}] as never[]))
			expect(stripVTControlCharacters(menu.render(80).join("\n"))).toContain("Session messages")
			menu.handleInput("\x1b[B")
			menu.handleInput("\x1b[B")
			// Tool approvals, twice: Me, then the asking agent with its user, then the asking agent alone.
			menu.handleInput("\r")
			menu.handleInput("\r")
		}) as never)
		await a1.harness.getRegisteredCommand("session-messages").handler("", a1.ctx as never)
		expect(JSON.parse(readFileSync(preferenceFile(dir), "utf8"))).toEqual({ enabled: true, approvals: "requester" })
	})

	it("keeps prompts from covering the open settings menu", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		let close = () => {}
		vi.mocked(a1.ctx.ui.custom).mockImplementation(
			() =>
				new Promise<never>((resolve) => {
					close = () => resolve(undefined as never)
				}),
		)
		const menu = a1.harness.getRegisteredCommand("session-messages").handler("", a1.ctx as never)
		await vi.waitFor(() => expect(a1.ctx.ui.custom).toHaveBeenCalled())
		const prompt = vi.fn(async () => {})
		const queued = sessionPromptQueue(a1.ctx.sessionManager).enqueue(prompt)
		await settle()
		expect(prompt).not.toHaveBeenCalled()
		close()
		await menu
		await queued
		expect(prompt).toHaveBeenCalled()
	})

	it("tells a held session to make risky calls its approvals check, and to ask its user first only in yolo", async () => {
		for (const [mode, asksFirst] of [
			["auto", false],
			["yolo", true],
		] as const) {
			const dir = tempDir()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			const a2 = await startSession(dir, { id: A2, name: "a2" })
			choose(dir, { approvals: "agent" })
			setPermissionMode(A2, { mode, initiatedBy: "user", source: "runtime" })
			try {
				await a1.run("message_agent", { to: "a2", message: "Ship the shipping fix." })
				const reason = (await askQuestions(a2))?.reason ?? ""
				expect(reason).toContain("Held, not failed")
				expect(
					reason.includes("before pushing, publishing or deleting, call questionnaire again to ask your user here"),
				).toBe(asksFirst)
				expect(reason.includes("Risky calls such as pushing still go through this session's approvals")).toBe(
					!asksFirst,
				)
			} finally {
				unregisterSessionPermissionFlagController(A2)
				clearPermissionModeEnv(A2)
				await a1.stop()
				await a2.stop()
			}
		}
	})

	it("decides a questionnaire once, when it is made, so plan mode and the questions agree", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2", before: permissionsExtension })
		setPermissionMode(A2, { mode: "default", initiatedBy: "user", source: "runtime" })
		try {
			// The first hook to look decides; a request then arrives before the call's other hooks and its tool run.
			expect(routeQuestionnaire(a2.ctx, "asked-before-the-request")).toEqual({ forAnotherSession: false })
			await a1.run("message_agent", { to: "a2", message: "Ship the shipping fix." })
			await callQuestionnaire(a2, "asked-before-the-request")
			expect(getPermissionMode(A2)?.mode).toBe("plan")
			expect(takeQuestionnaireRoute(a2.ctx, "asked-before-the-request")).toEqual({ forAnotherSession: false })
		} finally {
			unregisterSessionPermissionFlagController(A2)
			clearPermissionModeEnv(A2)
		}
	})

	it("blocks a held questionnaire a script made, so the script surfaces the instruction instead of reading answers", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		await a1.run("message_agent", { to: "a2", message: "Ship the shipping fix." })
		expect(await callQuestionnaire(a2, "from-a-script", "codemode-call")).toEqual([
			{ block: true, reason: expect.stringContaining('a request from "a1 [000001]"') },
		])
		expect(takeQuestionnaireRoute(a2.ctx, "from-a-script")).toBeUndefined()
	})

	it("takes a worker's later message for no new request", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		await a1.run("message_agent", { to: "a2", message: "Add express shipping." })
		await a2.run("message_agent", { to: "a1 [000001]", message: "Added." })
		// No reply to anything now, but a1 sent a2 this work: a1's questions stay with a1's user.
		await a2.run("message_agent", { to: "a1 [000001]", message: "Also updated the docs." })
		expect(await askQuestions(a1)).toBeUndefined()
	})

	it("takes a user's tag for a new request, even from a session this one wrote to", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		await a2.run("message_agent", { to: "a1", message: "The build is green." })
		expect(await a1.type("@a2 Add express shipping.")).toEqual([{ action: "handled" }])
		expect((await askQuestions(a2))?.reason).toEqual(expect.stringContaining('a request from "a1 [000001]"'))
	})

	/** a1 writes to a session on v1.43.0, which holds the message until its user answers; then that session writes. */
	async function afterOlderSession(outcome: "approved" | "declined") {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		let answered: Promise<unknown> = Promise.resolve()
		const olderSession = net
			.createServer((socket) =>
				socket.once("data", (data) => {
					const request = JSON.parse(String(data).split("\n")[0])
					if (request.type === "info") {
						const info = { protocol: 2, name: "a2", ref: "000002", cwd: "/work/a2", repository: "/work/a2" }
						return socket.end(`${JSON.stringify({ ok: true, info: { ...info, state: "idle", startedAt: 0 } })}\n`)
					}
					// a1 closes this connection once it has read its user's answer.
					answered = once(socket, "close")
					socket.write(`${JSON.stringify({ ok: true, held: true })}\n`)
					setTimeout(() => socket.end(`${JSON.stringify({ outcome })}\n`), 10)
				}),
			)
			.listen(join(dir, "000002.sock"))
		await once(olderSession, "listening")
		try {
			expect(await a1.run("message_agent", { to: "a2", message: "Add express shipping." })).toContain("for approval")
			await answered
			const update = net.createConnection(join(dir, "000001.sock"))
			update.write(
				`${JSON.stringify({ protocol: 2, type: "message", from: "a2 [000002]", ref: "000002", mode: "default", hops: 1, text: "Added." })}\n`,
			)
			expect(JSON.parse(String((await once(update, "data"))[0]))).toEqual({ ok: true })
			update.destroy()
			return await askQuestions(a1)
		} finally {
			olderSession.close()
			await once(olderSession, "close")
		}
	}

	it("takes a later message from an older session whose user let this one's message in for no new request", async () => {
		expect(await afterOlderSession("approved")).toBeUndefined()
	})

	it("takes a later message from an older session whose user declined this one's message for new work", async () => {
		expect((await afterOlderSession("declined"))?.reason).toEqual(
			expect.stringContaining('a request from "a2 [000002]"'),
		)
	})

	it("asks here once a session that takes no replies sends new work", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		const withoutInbox = await startSession(dir, { id: A1, name: "second" })
		await a1.run("message_agent", { to: "a2", message: "Add express shipping." })
		await withoutInbox.run("message_agent", { to: "a2", message: "Rename the shipping tab." })
		expect(await askQuestions(a2)).toBeUndefined()
	})

	it("keeps default mode for a held questionnaire, with permissions running first as in production", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2", before: permissionsExtension })
		setPermissionMode(A2, { mode: "default", initiatedBy: "user", source: "runtime" })
		try {
			await a1.run("message_agent", { to: "a2", message: "Add express shipping." })
			expect((await askQuestions(a2))?.to).toBe("a1 [000001]")
			expect(getPermissionMode(A2)?.mode).toBe("default")
			// The questionnaire that asks here still plans, as before.
			expect(await askQuestions(a2)).toBeUndefined()
			expect(getPermissionMode(A2)?.mode).toBe("plan")
		} finally {
			unregisterSessionPermissionFlagController(A2)
			clearPermissionModeEnv(A2)
		}
	})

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
			"Delivered to a2 [000002]",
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
		expect(await a1.run("message_agent", { to: "a2 [000003]", message: "hi" })).toContain("Delivered to a2 [000003]")
		expect(twin.harness.sendMessage).toHaveBeenCalledTimes(1)
		expect(await a1.run("message_agent", { to: "a3", message: "hi" })).toContain(
			'No subagent or live session is called "a3"',
		)
	})

	it("takes a message from any permission mode without asking, once messages are on", async () => {
		const dir = tempDir()
		// a1 stays in default mode; a2 runs in yolo: no mode gets a second question.
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		setPermissionMode(A2, { mode: "yolo", initiatedBy: "user", source: "runtime" })
		try {
			expect(await a1.run("message_agent", { to: "a2", message: "Delete the cache." })).toContain(
				"Delivered to a2 [000002]",
			)
			expect(a2.harness.sendMessage).toHaveBeenCalledTimes(1)
			expect(a2.ctx.ui.confirm).not.toHaveBeenCalled()
			expect(a2.ctx.ui.select).not.toHaveBeenCalled()
		} finally {
			unregisterSessionPermissionFlagController(A2)
			clearPermissionModeEnv(A2)
		}
	})

	it("tells the sender when a session on an older build declines or expires its held message", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		// Sessions still running v1.43.0 hold a new message for their user's approval and report how it went.
		const olderSession = (outcome: "declined" | "expired") =>
			net.createServer((socket) =>
				socket.once("data", (data) => {
					const request = JSON.parse(String(data).split("\n")[0])
					if (request.type === "info") {
						const info = { protocol: 2, name: "a2", ref: "000002", cwd: "/work/a2", repository: "/work/a2" }
						return socket.end(`${JSON.stringify({ ok: true, info: { ...info, state: "idle", startedAt: 0 } })}\n`)
					}
					socket.write(`${JSON.stringify({ ok: true, held: true })}\n`)
					setTimeout(() => socket.end(`${JSON.stringify({ outcome })}\n`), 10)
				}),
			)
		for (const [outcome, text, why] of [
			["declined", "Delete the cache.", "its user declined it"],
			["expired", "Delete the cache, please.", "its user did not answer within 5 minutes"],
		] as const) {
			const server = olderSession(outcome).listen(join(dir, "000002.sock"))
			await once(server, "listening")
			try {
				expect(await a1.run("message_agent", { to: "a2", message: text })).toContain("Sent to a2 [000002] for approval")
				await vi.waitFor(() =>
					expect(a1.harness.sendMessage).toHaveBeenLastCalledWith(
						expect.objectContaining({
							customType: CROSS_SESSION_NOTICE_TYPE,
							content: `Your message to a2 [000002] was not delivered: ${why}. Sent text: “${text}”`,
						}),
						STEER_AND_WAKE,
					),
				)
			} finally {
				server.close()
				await once(server, "close")
			}
		}
	})
	it("stops a chain after 8 messages without a user; the user's own words start it again", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		for (let hop = 1; hop <= 8; hop++) {
			const [from, to] = hop % 2 === 1 ? [a2, "a1"] : [a1, "a2"]
			expect(await from.run("message_agent", { to, message: `Hop ${hop}.` })).toContain("Delivered to")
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

	it("lets sessions keep messaging each other past 8 when the user removed the limit", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		writeFileSync(preferenceFile(dir), JSON.stringify({ enabled: true, limit: "off" }))
		for (let hop = 1; hop <= 12; hop++) {
			const [from, to] = hop % 2 === 1 ? [a2, "a1"] : [a1, "a2"]
			expect(await from.run("message_agent", { to, message: `Hop ${hop}.` })).toContain("Delivered to")
		}
	})

	it("reads the limit as a number or off, and anything else as the default of 8", async () => {
		const dir = tempDir()
		mkdirSync(dirname(dir), { recursive: true })
		for (const [saved, read] of [
			[20, 20],
			["off", "off"],
			["none", 8],
			[0, 8],
			[2.5, 8],
		] as const) {
			writeFileSync(preferenceFile(dir), JSON.stringify({ enabled: true, limit: saved }))
			expect(readHopLimit(preferenceFile(dir))).toBe(read)
		}
	})

	it("turns the limit off and back on by name", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1", mode: "rpc" })
		const command = a1.harness.getRegisteredCommand("session-messages")
		await command.handler("limit off", a1.ctx as never)
		expect(JSON.parse(readFileSync(preferenceFile(dir), "utf8"))).toEqual({ enabled: true, limit: "off" })
		expect(a1.ctx.ui.notify).toHaveBeenLastCalledWith(
			"Sessions keep messaging each other until you write in a session or press Esc. /session-messages limit <number> sets a limit.",
			"info",
		)
		await command.handler("", a1.ctx as never)
		expect(String(vi.mocked(a1.ctx.ui.notify).mock.lastCall?.[0])).toContain("Messages in a row: No limit")
		await command.handler("limit 8", a1.ctx as never)
		expect(JSON.parse(readFileSync(preferenceFile(dir), "utf8"))).toEqual({ enabled: true, limit: 8 })
		expect(a1.ctx.ui.notify).toHaveBeenLastCalledWith(limitNotice(8), "info")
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

		expect(await a2.run("message_agent", { to: "a1", message: "Hop 1." })).toContain("Delivered to")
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

	it("refuses an agent's word-for-word repeat within seconds, but never the user's own words", async () => {
		const dir = tempDir()
		const a1 = await startSession(dir, { id: A1, name: "a1" })
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		expect(await a1.run("message_agent", { to: "a2", message: "Run the tests." })).toContain("Delivered to")
		expect(await a1.run("message_agent", { to: "a2", message: "Run the tests." })).toBe(
			"Not delivered to a2 [000002]: it got this same message from you seconds ago.",
		)
		expect(await a1.run("message_agent", { to: "a2", message: "Run the lint too." })).toContain("Delivered to")
		const now = Date.now()
		vi.spyOn(Date, "now").mockReturnValue(now + 10_000)
		try {
			expect(await a1.run("message_agent", { to: "a2", message: "Run the lint too." })).toContain("Delivered to")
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
		// a2 runs in yolo, a1 in default: the user's own words arrive in any mode without a question.
		setPermissionMode(A2, { mode: "yolo", initiatedBy: "user", source: "runtime" })
		try {
			expect(await a1.type('@a2 @"Checkout rounding": use v2 instead')).toEqual([{ action: "handled" }])
			expect(a2.harness.sendMessage).toHaveBeenCalledWith(
				{
					customType: CROSS_SESSION_MESSAGE_TYPE,
					content: `<cross-session-message from="a1 [000001]" by="user">\nuse v2 instead\n</cross-session-message>\n${userHint}`,
					display: true,
					details: { from: "a1 [000001]", text: "use v2 instead", title: "From you in a1 [000001]" },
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
				"Delivered to Checkout rounding [000003]",
			)
		} finally {
			unregisterSessionPermissionFlagController(A2)
			clearPermissionModeEnv(A2)
		}
	})

	it("round-trips a quoted tag and preserves the text as data inside the wrapper", async () => {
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
		expect(await a.type(`${tag} ${body}`)).toEqual([{ action: "handled" }])
		expect(a.ctx.ui.setEditorText).not.toHaveBeenCalled()
		await vi.waitFor(() =>
			expect(b.harness.sendMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					content: `<cross-session-message from="R&amp;D &quot;UI&quot; &lt;team&gt; [000001]" by="user">\nCompare a &lt; b &amp;&amp; c &gt; d.\n</cross-session-message>\n${userHint}`,
					details: expect.objectContaining({ text: body }),
				}),
				STEER_AND_WAKE,
			),
		)
		expect(await a.run("message_agent", { to: tag ?? "", message: "Check the result." })).toContain("Delivered to")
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
			"Delivered to Add express shipping [000002]",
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

		expect(await a1.run("message_agent", { to: "a2", message: "hi" })).toContain("Delivered to a2 [000002]")
		expect(first.harness.sendMessage).toHaveBeenCalledTimes(1)
		expect(second.harness.sendMessage).not.toHaveBeenCalled()
		expect(await second.run("list_agents", {})).toContain("This session has no inbox")
	})

	it("tells the receiver when the sender cannot take a reply", async () => {
		const dir = tempDir()
		const a2 = await startSession(dir, { id: A2, name: "a2" })
		await startSession(dir, { id: A1, name: "original" })
		const withoutInbox = await startSession(dir, { id: A1, name: "second" })
		expect(await withoutInbox.run("message_agent", { to: "a2", message: "Hi." })).toContain("Delivered to")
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
			expect(await tui.run("message_agent", { to: "studio", message: "Run the tests." })).toContain(
				"takes only replies to its own messages",
			)
			expect(studio.harness.sendMessage).not.toHaveBeenCalled()
			// The client can start a conversation and receive one answer without a between-turn question.
			expect(await studio.type("@tui use v2")).toEqual([undefined])
			expect(tui.harness.sendMessage).not.toHaveBeenCalled()
			expect(await studio.run("message_agent", { to: "tui", message: "Which version?" })).toContain("Delivered to")
			expect(await tui.run("message_agent", { to: "studio", message: "Use v2." })).toContain("Delivered to studio")
			expect(studio.harness.sendMessage).toHaveBeenCalledTimes(1)
			expect(await tui.run("message_agent", { to: "studio", message: "Another answer." })).toContain(
				"takes only replies to its own messages",
			)
			await studio.run("message_agent", { to: "tui", message: "Check the next version." })
			setPermissionMode(A3, { mode: "yolo", initiatedBy: "user", source: "runtime" })
			expect(await tui.run("message_agent", { to: "studio", message: "Use v3." })).toContain(
				"takes only replies to its own messages",
			)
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
			"Delivered to a2 [000002]",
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
		expect(await a1.run("message_agent", { to: "a2", message: "hi" })).toContain("Delivered to a2 [000002]")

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

	describe("bridged sessions and A2A", () => {
		type Session = Awaited<ReturnType<typeof startSession>>

		/**
		 * A socket forwarded over a slow link, as socat or SSH forwards one: it connects through at once and holds each
		 * request chunk for `delayMs`.
		 */
		async function slowTunnel(at: string, to: string, delayMs: number) {
			const sockets: net.Socket[] = []
			const tunnel = net.createServer((near) => {
				const far = net.createConnection(to)
				sockets.push(near, far)
				for (const socket of [near, far]) socket.on("error", () => {})
				near.on("data", (chunk) => setTimeout(() => far.write(chunk), delayMs))
				far.on("data", (chunk) => near.write(chunk))
				far.on("end", () => near.end())
			})
			tunnel.listen(at)
			await once(tunnel, "listening")
			const close = () => {
				for (const socket of sockets) socket.destroy()
				return new Promise<void>((resolve) => tunnel.close(() => resolve()))
			}
			running.push(close)
			return close
		}

		/** The address the last notice gave for this session's A2A endpoint. */
		const endpointUrl = (session: Session) => {
			const shown = String(vi.mocked(session.ctx.ui.notify).mock.lastCall?.[0])
			return shown.slice(shown.indexOf(" at ") + 4).split(" ")[0]
		}
		const reachable = (url: string) =>
			fetch(`${url}.well-known/agent-card.json`).then(
				(response) => response.ok,
				() => false,
			)

		/** Turns on the session's A2A endpoint and calls it as an A2A client does, with the profile's token. */
		async function openEndpoint(dir: string, session: Session) {
			await session.harness.getRegisteredCommand("session-messages").handler("a2a on", session.ctx as never)
			const url = endpointUrl(session)
			const token = readFileSync(join(dirname(dir), "a2a-token"), "utf8")
			return async (method: string, params: unknown) => {
				const response = await fetch(url, {
					method: "POST",
					headers: { "Content-Type": "application/json", "A2A-Version": "1.0", Authorization: `Bearer ${token}` },
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
				})
				// biome-ignore lint/suspicious/noExplicitAny: the shapes under test
				return (await response.json()) as { result?: any; error?: { code: number } }
			}
		}
		const a2aSend = (text: string, fields: Record<string, unknown> = {}) => ({
			message: { messageId: randomUUID(), role: "ROLE_USER", parts: [{ text }], ...fields },
			configuration: { returnImmediately: true },
		})

		/** An A2A agent in this process that works until `finish()`, then answers "Tests pass." or fails, "Disk full". */
		async function fakeAgent(ending: "TASK_STATE_COMPLETED" | "TASK_STATE_FAILED" = "TASK_STATE_COMPLETED") {
			const calls: Array<{ method: string; headers: http.IncomingHttpHeaders }> = []
			let finished = false
			const agent = http.createServer(async (req, res) => {
				let body = ""
				for await (const chunk of req) body += chunk
				const { id, method } = JSON.parse(body)
				calls.push({ method, headers: req.headers })
				const task = {
					id: "t1",
					contextId: "c1",
					status: !finished
						? { state: "TASK_STATE_WORKING" }
						: ending === "TASK_STATE_FAILED"
							? { state: ending, message: { messageId: "m", role: "ROLE_AGENT", parts: [{ text: "Disk full" }] } }
							: { state: ending },
					...(finished && ending === "TASK_STATE_COMPLETED"
						? { artifacts: [{ artifactId: "a", parts: [{ text: "Tests pass." }] }] }
						: {}),
				}
				const result = method === "SendMessage" ? { task } : task
				res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }))
			})
			agent.listen(0, "127.0.0.1")
			await once(agent, "listening")
			running.push(() => new Promise((resolve) => agent.close(resolve)))
			const url = `http://127.0.0.1:${(agent.address() as AddressInfo).port}/`
			return { url, calls, finish: () => (finished = true) }
		}

		afterEach(() => {
			vi.useRealTimers()
			delete process.env.KSM_CI_TOKEN
		})

		it("reaches a session bridged into remote-sessions over a slow link, where live-sessions would give up", async () => {
			const here = tempDir()
			const there = tempDir()
			const a1 = await startSession(here, { id: A1, name: "a1" })
			const a2 = await startSession(there, { id: A2, name: "a2" })
			const remote = join(dirname(here), "remote-sessions")
			expect((statSync(remote).mode & 0o777).toString(8)).toBe("700")
			const close = await slowTunnel(join(remote, "000002.sock"), join(there, "000002.sock"), 1_500)
			expect(await a1.run("list_agents", {})).toContain(
				"a2 [000002]  ·  idle  ·  /work/a2  ·  on another machine  ·  started",
			)
			expect(await a1.run("message_agent", { to: "a2", message: "Run the tests." })).toContain(
				"Delivered to a2 [000002]",
			)
			expect(a2.harness.sendMessage).toHaveBeenCalledWith(
				expect.objectContaining({ content: expect.stringContaining('from="a1 [000001]">\nRun the tests.') }),
				STEER_AND_WAKE,
			)
			// The same link in live-sessions gets the wait a socket on this machine gets.
			await close()
			await slowTunnel(join(here, "000002.sock"), join(there, "000002.sock"), 1_500)
			expect(await a1.run("list_agents", {})).toContain("No other Kimchi session is running on this machine.")
		}, 20_000)

		it("never lets a silent bridge hold up the @ list or a message to a session on this machine by its ref", async () => {
			const dir = tempDir()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			await startSession(dir, { id: A2, name: "a2" })
			const held: net.Socket[] = []
			const silent = net.createServer((socket) => held.push(socket))
			silent.listen(join(dirname(dir), "remote-sessions", "fffff1.sock"))
			await once(silent, "listening")
			running.push(() => {
				for (const socket of held) socket.destroy()
				return new Promise((resolve) => silent.close(resolve))
			})
			let started = Date.now()
			expect((await atList(a1)("@a"))?.items.map(({ value }) => value)).toEqual(["@a2"])
			expect(Date.now() - started).toBeLessThan(1_500)
			started = Date.now()
			expect(await a1.run("message_agent", { to: "a2 [000002]", message: "Run the tests." })).toContain(
				"Delivered to a2 [000002]",
			)
			expect(Date.now() - started).toBeLessThan(1_500)
		})

		it("refuses a name a local and a slow bridged session share, rather than picking the quick one", async () => {
			const here = tempDir()
			const there = tempDir()
			const a1 = await startSession(here, { id: A1, name: "a1" })
			const local = await startSession(here, { id: A2, name: "build" })
			const bridged = await startSession(there, { id: A3, name: "build" })
			await slowTunnel(join(dirname(here), "remote-sessions", "000003.sock"), join(there, "000003.sock"), 1_000)
			expect(await a1.run("message_agent", { to: "build", message: "Run the tests." })).toBe(
				'"build" names 2 sessions: build [000003], build [000002]. Send to one of them by its full name.',
			)
			// A tag by that name is left to the agent, not written to either.
			expect(await a1.type("@build run the tests")).toEqual([undefined])
			expect(local.harness.sendMessage).not.toHaveBeenCalled()
			expect(bridged.harness.sendMessage).not.toHaveBeenCalled()
		}, 20_000)

		for (const ending of ["TASK_STATE_COMPLETED", "TASK_STATE_FAILED"] as const)
			it(`tells only the user about an A2A ${ending === "TASK_STATE_FAILED" ? "failure" : "answer"} the session does not take, without its words`, async () => {
				const dir = tempDir()
				const agent = await fakeAgent(ending)
				acp.server = true
				setSessionMessagesPermitted(true)
				try {
					const studio = await startSession(dir, { id: A3, name: "studio", mode: "rpc" })
					writeFileSync(
						preferenceFile(dir),
						JSON.stringify({ enabled: true, a2aPeers: [{ name: "ci", url: agent.url }] }),
					)
					await studio.run("message_agent", { to: "ci", message: "Run the tests." })
					// The mode changes before the answer comes back, so the ACP client no longer takes it.
					setPermissionMode(A3, { mode: "yolo", initiatedBy: "user", source: "runtime" })
					agent.finish()
					await vi.waitFor(
						() =>
							expect(studio.ctx.ui.notify).toHaveBeenCalledWith(
								`Answer from ci [${hashRef(a2aKey("ci", agent.url))}] not taken: its client takes only replies to its own messages.`,
								"warning",
							),
						{ timeout: 5_000 },
					)
					expect(studio.harness.sendMessage).not.toHaveBeenCalled()
				} finally {
					acp.server = false
					setSessionMessagesPermitted(false)
					unregisterSessionPermissionFlagController(A3)
					clearPermissionModeEnv(A3)
				}
			})

		it("takes two alike A2A answers in a session with no inbox, which has no reply tokens", async () => {
			const dir = tempDir()
			const agent = await fakeAgent()
			agent.finish()
			await startSession(dir, { id: A1, name: "original" })
			const second = await startSession(dir, { id: A1, name: "second" })
			writeFileSync(preferenceFile(dir), JSON.stringify({ enabled: true, a2aPeers: [{ name: "ci", url: agent.url }] }))
			const answers = () =>
				vi
					.mocked(second.harness.sendMessage)
					.mock.calls.filter(([message]) => (message.details as { text?: string } | undefined)?.text === "Tests pass.")
			await second.run("message_agent", { to: "ci", message: "Run the tests." })
			await vi.waitFor(() => expect(answers()).toHaveLength(1))
			await second.run("message_agent", { to: "ci", message: "Run them again." })
			await vi.waitFor(() => expect(answers()).toHaveLength(2))
		})

		it("takes a six-hex name like decade for a name, which waits for every bridge", async () => {
			const here = tempDir()
			const there = tempDir()
			const a1 = await startSession(here, { id: A1, name: "a1" })
			const local = await startSession(here, { id: A2, name: "decade" })
			const bridged = await startSession(there, { id: A3, name: "decade" })
			await slowTunnel(join(dirname(here), "remote-sessions", "000003.sock"), join(there, "000003.sock"), 1_000)
			expect(await a1.type("@decade run the tests")).toEqual([undefined])
			expect(await a1.run("message_agent", { to: "decade", message: "Run the tests." })).toBe(
				'"decade" names 2 sessions: decade [000003], decade [000002]. Send to one of them by its full name.',
			)
			expect(local.harness.sendMessage).not.toHaveBeenCalled()
			expect(bridged.harness.sendMessage).not.toHaveBeenCalled()
		}, 20_000)

		it("opens its own inbox even when remote-sessions cannot be made", async () => {
			const dir = tempDir()
			mkdirSync(dirname(dir), { recursive: true })
			writeFileSync(join(dirname(dir), "remote-sessions"), "not a folder")
			await startSession(dir, { id: A1, name: "a1" })
			expect(existsSync(join(dir, "000001.sock"))).toBe(true)
		})

		it("marks a bridged session as on another machine, never as in the same repository", async () => {
			const here = tempDir()
			const there = tempDir()
			const a1 = await startSession(here, { id: A1, name: "a1", cwd: "/work/shop" })
			await startSession(there, { id: A2, name: "a2", cwd: "/work/shop" })
			await slowTunnel(join(dirname(here), "remote-sessions", "000002.sock"), join(there, "000002.sock"), 0)
			const listing = await a1.run("list_agents", {})
			expect(listing).toContain("a2 [000002]  ·  idle  ·  /work/shop  ·  on another machine  ·  started")
			expect(listing).not.toContain("same repository")
		})

		it("refuses a ref two peers answer to, naming both", async () => {
			const dir = tempDir()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			await startSession(dir, { id: A2, name: "a2" })
			// The same session, forwarded into remote-sessions as well.
			await slowTunnel(join(dirname(dir), "remote-sessions", "000002.sock"), join(dir, "000002.sock"), 0)
			expect(await a1.run("message_agent", { to: "a2 [000002]", message: "Hi." })).toBe(
				"[000002] names 2 peers: a2 [000002] and a2 [000002]. Write to one by a name only it has.",
			)
		})

		it("opens an A2A endpoint only in a terminal session", async () => {
			const dir = tempDir()
			const a1 = await startSession(dir, { id: A1, name: "a1", mode: "rpc" })
			const command = (args: string) =>
				a1.harness.getRegisteredCommand("session-messages").handler(args, a1.ctx as never)
			for (const args of ["a2a on", "a2a"]) {
				await command(args)
				expect(a1.ctx.ui.notify).toHaveBeenLastCalledWith("Only a terminal session takes A2A requests.", "warning")
			}
			expect(existsSync(join(dirname(dir), "a2a-token"))).toBe(false)
		})

		it("delivers an A2A agent's answer even when it is worded like the one before", async () => {
			const dir = tempDir()
			const agent = await fakeAgent()
			agent.finish()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			writeFileSync(preferenceFile(dir), JSON.stringify({ enabled: true, a2aPeers: [{ name: "ci", url: agent.url }] }))
			const answers = () =>
				vi
					.mocked(a1.harness.sendMessage)
					.mock.calls.filter(([message]) => (message.details as { text?: string } | undefined)?.text === "Tests pass.")
			await a1.run("message_agent", { to: "ci", message: "Run the tests." })
			await vi.waitFor(() => expect(answers()).toHaveLength(1))
			await a1.run("message_agent", { to: "ci", message: "Run them again." })
			await vi.waitFor(() => expect(answers()).toHaveLength(2))
		})

		it("removes sockets in remote-sessions that nobody listens on", async () => {
			const dir = tempDir()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			const dead = join(dirname(dir), "remote-sessions", "dead01.sock")
			spawnSync(process.execPath, [
				"-e",
				`require("node:net").createServer().listen(${JSON.stringify(dead)}, () => process.kill(process.pid, "SIGKILL"))`,
			])
			expect(existsSync(dead)).toBe(true)
			expect(await a1.run("list_agents", {})).toContain("No other Kimchi session is running on this machine.")
			expect(existsSync(dead)).toBe(false)
		})

		it("keeps the A2A endpoint off until asked, and closes it on off, when messages go off, and at shutdown", async () => {
			const dir = tempDir()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			const command = (args: string) =>
				a1.harness.getRegisteredCommand("session-messages").handler(args, a1.ctx as never)
			await command("a2a")
			expect(a1.ctx.ui.notify).toHaveBeenLastCalledWith(A2A_OFF_NOTICE, "info")
			expect(existsSync(join(dirname(dir), "a2a-token"))).toBe(false)

			await command("a2a on")
			const first = endpointUrl(a1)
			expect(a1.ctx.ui.notify).toHaveBeenLastCalledWith(
				`A2A endpoint on at ${first} for this session. Clients need the token in ${join(dirname(dir), "a2a-token")}. /session-messages a2a off closes it.`,
				"info",
			)
			expect(first.startsWith("http://127.0.0.1:")).toBe(true)
			expect(await reachable(first)).toBe(true)
			await command("a2a off")
			expect(a1.ctx.ui.notify).toHaveBeenLastCalledWith(A2A_OFF_NOTICE, "info")
			expect(await reachable(first)).toBe(false)

			await command("a2a on")
			const second = endpointUrl(a1)
			await command("disable")
			expect(await reachable(second)).toBe(false)
			await command("a2a on")
			expect(a1.ctx.ui.notify).toHaveBeenLastCalledWith(
				"Turn session messages on first: /session-messages enable.",
				"warning",
			)

			await command("enable")
			await command("a2a on")
			const third = endpointUrl(a1)
			await a1.stop()
			expect(await reachable(third)).toBe(false)
		})

		it("turns the A2A endpoint on from the menu, whose row then shows its address", async () => {
			const dir = tempDir()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			vi.mocked(a1.ctx.ui.custom).mockImplementation((async (
				factory: (...args: never[]) => { handleInput(data: string): void; render(width: number): string[] },
			) => {
				const menu = factory(...([{ requestRender: vi.fn() }, testTheme, undefined, () => {}] as never[]))
				for (let row = 0; row < 5; row++) menu.handleInput("\x1b[B")
				menu.handleInput("\r")
				const row = () =>
					stripVTControlCharacters(menu.render(120).join("\n"))
						.split("\n")
						.find((line) => line.includes("A2A endpoint"))
				await vi.waitFor(() => expect(row()).toContain("http://127.0.0.1:"))
			}) as never)
			await a1.harness.getRegisteredCommand("session-messages").handler("", a1.ctx as never)
			expect(await reachable(endpointUrl(a1))).toBe(true)
		})

		it("hands an A2A client's message to the agent as another agent's words; the agent's reply completes the task", async () => {
			const dir = tempDir()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			const rpc = await openEndpoint(dir, a1)
			const sent = await rpc(
				"SendMessage",
				a2aSend("Add express shipping.", { metadata: { kimchi: { hops: 2, from: { name: "shop" } } } }),
			)
			const { task } = sent.result
			expect(task.status.state).toBe("TASK_STATE_WORKING")
			const shop = `shop [${hashRef(task.id)}]`
			expect(a1.harness.sendMessage).toHaveBeenLastCalledWith(
				{
					customType: CROSS_SESSION_MESSAGE_TYPE,
					content: `<cross-session-message from="${shop}">\nAdd express shipping.\n</cross-session-message>\n${replyHint} ${A2A_ONE_ANSWER}`,
					display: true,
					details: { from: shop, text: "Add express shipping." },
				},
				STEER_AND_WAKE,
			)
			expect(await a1.run("list_agents", {})).toContain(
				`A2A agents (1):\n  ${shop}  ·  A2A client  ·  “Add express shipping.”`,
			)
			expect(await a1.run("message_agent", { to: shop, message: "Added at 12 euros." })).toBe(
				`Delivered to ${shop}: this answer completes its task, which takes no more messages.`,
			)
			const done = (await rpc("GetTask", { id: task.id })).result
			expect(done.status.state).toBe("TASK_STATE_COMPLETED")
			expect(done.artifacts[0].parts).toEqual([{ text: "Added at 12 euros." }])
			// A client that says neither who it is nor how many messages passed still writes as an agent, not as the user.
			const plain = (await rpc("SendMessage", a2aSend("Rename the tab."))).result.task
			expect(a1.harness.sendMessage).toHaveBeenLastCalledWith(
				expect.objectContaining({
					content: `<cross-session-message from="A2A client [${hashRef(plain.id)}]">\nRename the tab.\n</cross-session-message>\n${replyHint} ${A2A_ONE_ANSWER}`,
				}),
				STEER_AND_WAKE,
			)
		})

		it("puts held questions to an A2A client as input-required, and takes its follow-up as their answer", async () => {
			const dir = tempDir()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			const rpc = await openEndpoint(dir, a1)
			const { task } = (await rpc("SendMessage", a2aSend("Add express shipping."))).result
			const client = `A2A client [${hashRef(task.id)}]`
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true })
			expect((await askQuestions(a1))?.reason).toEqual(
				expect.stringContaining(`you are working on a request from "${client}"`),
			)
			expect(await a1.run("message_agent", { to: client, message: "Which price for express?" })).toBe(
				`Delivered to ${client}: its task now waits for your questions' answers, which come back as a <cross-session-message>.`,
			)
			expect((await rpc("GetTask", { id: task.id })).result.status).toEqual(
				expect.objectContaining({
					state: "TASK_STATE_INPUT_REQUIRED",
					message: expect.objectContaining({ role: "ROLE_AGENT", parts: [{ text: "Which price for express?" }] }),
				}),
			)
			const answered = await rpc("SendMessage", a2aSend("12 euros.", { taskId: task.id }))
			expect(answered.result.task.status.state).toBe("TASK_STATE_WORKING")
			expect(a1.harness.sendMessage).toHaveBeenLastCalledWith(
				expect.objectContaining({ details: { from: client, text: "12 euros." } }),
				STEER_AND_WAKE,
			)
			// The answer ended the wait, so no "ask your user here" notice follows.
			vi.advanceTimersByTime(120_000)
			const shown = vi.mocked(a1.harness.sendMessage).mock.calls.map(([message]) => String(message.content))
			expect(shown.filter((content) => content.includes("got no reply"))).toEqual([])
		})

		it("cancels an A2A client's task at its word and tells the agent to stop working on it", async () => {
			const dir = tempDir()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			const rpc = await openEndpoint(dir, a1)
			const { task } = (await rpc("SendMessage", a2aSend("Add express shipping."))).result
			const client = `A2A client [${hashRef(task.id)}]`
			expect((await rpc("CancelTask", { id: task.id })).result.status.state).toBe("TASK_STATE_CANCELED")
			expect(a1.harness.sendMessage).toHaveBeenLastCalledWith(
				{
					customType: CROSS_SESSION_NOTICE_TYPE,
					content: `${client} canceled its request. Stop working on it: its task takes no more messages.`,
					display: true,
					details: { title: `${client} canceled its request`, text: "Its task is closed and takes no more messages." },
				},
				STEER_AND_WAKE,
			)
			expect(await a1.run("message_agent", { to: client, message: "Done." })).toContain("No subagent or live session")
		})

		it("never sends an approval to an A2A client: the prompt stays here", async () => {
			const dir = tempDir()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			choose(dir, { approvals: "requester" })
			const rpc = await openEndpoint(dir, a1)
			const { task } = (await rpc("SendMessage", a2aSend("Push the fix."))).result
			await a1.harness.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, a1.ctx)
			const call = { toolName: "bash", input: { command: "git push" }, needsPerson: false, cwd: "/work/a1" }
			expect(await routeApproval(a1.ctx, call, new AbortController().signal)).toBeUndefined()
			expect((await rpc("GetTask", { id: task.id })).result.status.state).toBe("TASK_STATE_WORKING")
		})

		it("lists configured A2A agents, offers them in the @ list, and brings a message's answer back as their reply", async () => {
			const dir = tempDir()
			const agent = await fakeAgent()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			writeFileSync(
				preferenceFile(dir),
				JSON.stringify({ enabled: true, a2aPeers: [{ name: "ci", url: agent.url, tokenEnv: "KSM_CI_TOKEN" }] }),
			)
			process.env.KSM_CI_TOKEN = "s3cret"
			const ci = `ci [${hashRef(a2aKey("ci", agent.url))}]`
			expect(await a1.run("list_agents", {})).toContain(`A2A agents (1):\n  ${ci}  ·  A2A  ·  ${agent.url}`)
			expect((await atList(a1)("@c"))?.items).toEqual([
				{ value: "@ci", label: "@ci", description: `A2A · ${agent.url}` },
			])
			expect(await a1.run("watch_session", { to: "ci" })).toBe(
				`Not watching ${ci}: it is reached over A2A, which offers no watch; its answers arrive here by themselves.`,
			)
			expect(await a1.run("message_agent", { to: "@ci", message: "Run the tests." })).toBe(
				`Delivered to ${ci}: its answer comes back as a <cross-session-message> once it finishes or asks something.`,
			)
			expect(agent.calls[0].headers.authorization).toBe("Bearer s3cret")
			agent.finish()
			await vi.waitFor(
				() =>
					expect(a1.harness.sendMessage).toHaveBeenCalledWith(
						{
							customType: CROSS_SESSION_MESSAGE_TYPE,
							content: `<cross-session-message from="${ci}">\nTests pass.\n</cross-session-message>\n${replyHint}`,
							display: true,
							details: { from: ci, text: "Tests pass." },
						},
						STEER_AND_WAKE,
					),
				{ timeout: 5_000 },
			)
		})

		it("stops checking on an A2A agent's answer when messages go off and when the session ends", async () => {
			const dir = tempDir()
			const agent = await fakeAgent()
			const a1 = await startSession(dir, { id: A1, name: "a1" })
			writeFileSync(preferenceFile(dir), JSON.stringify({ enabled: true, a2aPeers: [{ name: "ci", url: agent.url }] }))
			const command = (args: string) =>
				a1.harness.getRegisteredCommand("session-messages").handler(args, a1.ctx as never)
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
			const checks = () => agent.calls.filter((call) => call.method === "GetTask").length
			await a1.run("message_agent", { to: "ci", message: "Run the tests." })
			await vi.advanceTimersByTimeAsync(2_000)
			await vi.waitFor(() => expect(checks()).toBe(1))
			await command("disable")
			await vi.advanceTimersByTimeAsync(10_000)
			expect(checks()).toBe(1)

			await command("enable")
			await a1.run("message_agent", { to: "ci", message: "Run them again." })
			await vi.advanceTimersByTimeAsync(2_000)
			await vi.waitFor(() => expect(checks()).toBe(2))
			await a1.stop()
			await vi.advanceTimersByTimeAsync(10_000)
			expect(checks()).toBe(2)
		})
	})
})
