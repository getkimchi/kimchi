import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent"
import { initTheme } from "@earendil-works/pi-coding-agent"
import type { TUI } from "@earendil-works/pi-tui"
import { visibleWidth } from "@earendil-works/pi-tui"
import { beforeAll, describe, expect, it, vi } from "vitest"
import type { GateState } from "../../reporting/gate.js"
import {
	formatUserReport,
	type ReportConversation,
	type ReportLog,
	type SendResult,
	type UserReport,
} from "../../reporting/user-report.js"
import { createContext } from "../__mocks__/context.js"
import { ConversationError } from "./conversation.js"
import { ReportScreenComponent, type ReportScreenDeps, type ReportScreenOptions } from "./screen.js"

const ENTER = "\r"
const ESCAPE = "\x1b"
const ARROW_DOWN = "\x1b[B"
const ARROW_UP = "\x1b[A"
const ARROW_LEFT = "\x1b[D"
const PAGE_DOWN = "\x1b[6~"
const PAGE_UP = "\x1b[5~"
const CTRL_S = "\x13"
const REPEAT_ENTER = "\x1b[13;1:2u"
const PREPARED_TEXT =
	'{"type":"session","version":3,"id":"s","timestamp":"2026-01-08T00:00:00.000Z","cwd":""}\n{"type":"message","id":"00000001","parentId":null,"message":{"role":"user","content":"reviewed conversation","timestamp":1}}\n'

beforeAll(() => {
	initTheme("default")
})

function plainTheme(): Theme {
	return {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		getFgAnsi: () => "",
	} as unknown as Theme
}

function keybindings(): KeybindingsManager {
	return { matches: () => false } as unknown as KeybindingsManager
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal renders contain ANSI escapes
const ANSI_RE = /\x1b\[[0-9;]*m/g
function textOf(component: ReportScreenComponent, width = 100): string {
	return component
		.render(width)
		.map((line) => line.replace(ANSI_RE, ""))
		.join("\n")
}

function compact(text: string): string {
	return text.replace(/\s/gu, "")
}

function hasReportDownMark(component: ReportScreenComponent, width = 100): boolean {
	return textOf(component, width)
		.split("\n")
		.some((line) => /^ ↓ \d+ more$/.test(line))
}

async function flush(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0))
}

function preparedConversation(text = PREPARED_TEXT, entries = 1): ReportConversation {
	return {
		text,
		bytes: text.length,
		entries,
		leftOut: 0,
		tooOld: 0,
		redactions: 0,
		hasSystemPrompt: false,
		subagentTranscripts: 0,
	}
}

function preparedLog(text = "reviewed log first\nreviewed log second\n"): ReportLog {
	return { text, bytes: Buffer.byteLength(text), lines: 2, leftOut: 0, redactions: 0 }
}

function longConversation(): string {
	return `${[
		'{"type":"session","version":3,"id":"s","timestamp":"2026-01-08T00:00:00.000Z","cwd":""}',
		...Array.from({ length: 30 }, (_, index) =>
			JSON.stringify({
				type: "message",
				id: String(index + 1).padStart(8, "0"),
				message: { role: "user", content: `entry ${index}` },
			}),
		),
	].join("\n")}\n`
}

function longReport(): { note: string; diagnostics: () => { key: string; label: string; value: string }[] } {
	const words = [`LONG${"x".repeat(116)}`, "wide世界🚀"]
	let serial = 0
	while (words.join(" ").length < 2950) words.push(`unique${serial++}x`)
	let note = words.join(" ")
	note += ` tail${"z".repeat(3000 - note.length - 5)}`
	const diagnostics = Array.from({ length: 22 }, (_, index) => ({
		key: `diagnostic${index}`,
		label: `Unique diagnostic ${index}`,
		value: `distinct-value-${index}`,
	}))
	return { note, diagnostics: () => diagnostics }
}

function make(
	overrides: {
		gate?: GateState
		note?: string
		rows?: number
		diagnostics?: ReportScreenDeps["collect"]
		context?: ReportScreenDeps["context"]
		prepareNote?: ReportScreenDeps["prepareNote"]
		buildConversation?: ReportScreenDeps["buildConversation"]
		buildLog?: ReportScreenDeps["buildLog"]
		send?: () => Promise<SendResult>
		now?: () => number
		startAt?: ReportScreenOptions["startAt"]
		source?: ReportScreenOptions["source"]
		trigger?: ReportScreenOptions["trigger"]
	} = {},
) {
	const tui = {
		requestRender: vi.fn(),
		terminal: { rows: overrides.rows ?? 60, cols: 100 },
	} as unknown as TUI
	const ctx = createContext({ sessionManager: { getSessionId: () => "00000000-0000-4000-8000-000000000001" } })
	const done = vi.fn()
	let automaticTime = 0
	const deps: ReportScreenDeps = {
		prepareNote: vi.fn(overrides.prepareNote ?? (async (text: string) => text.trim())),
		collect:
			overrides.diagnostics ??
			vi.fn(() => [
				{ key: "version", label: "Kimchi version", value: "1.2.3" },
				{ key: "reason", label: "Model request", value: "bad_request" },
			]),
		buildConversation: vi.fn(overrides.buildConversation ?? (async () => preparedConversation())),
		buildLog: vi.fn(overrides.buildLog ?? (async () => undefined)),
		context: overrides.context ?? (() => ({})),
		send: overrides.send ? vi.fn(overrides.send) : vi.fn(async (): Promise<SendResult> => "sent"),
		save: vi.fn(() => "/tmp/kimchi-report.txt"),
		gateState: vi.fn(() => overrides.gate ?? "allowed"),
		now: overrides.now ?? (() => (automaticTime += 1_001)),
	}
	const component = new ReportScreenComponent(
		ctx,
		tui,
		plainTheme(),
		keybindings(),
		{
			initialNote: overrides.note ?? "The request failed",
			source: overrides.source ?? "command",
			trigger: overrides.trigger,
			startAt: overrides.startAt,
			deps,
		},
		done,
	)
	return { component, ctx, done, deps, tui }
}

async function question(component: ReportScreenComponent): Promise<void> {
	component.handleInput(ENTER)
	await flush()
}

async function review(component: ReportScreenComponent): Promise<void> {
	await question(component)
	component.handleInput(ENTER)
	await flush()
}

/** After the note was checked at start-up, answer "No" on the question to reach the review. */
async function reviewFromCheck(component: ReportScreenComponent): Promise<void> {
	await flush()
	component.handleInput(ENTER)
	await flush()
}

async function chooseYes(component: ReportScreenComponent): Promise<void> {
	component.handleInput(ARROW_DOWN)
	component.handleInput(ENTER)
	await flush()
}

describe("ReportScreenComponent — note step", () => {
	it("renders the prompt and keeps an empty note on step one", async () => {
		const { component } = make({ note: "" })
		expect(textOf(component)).toContain("What went wrong?")
		expect(textOf(component)).toContain("Next you choose whether to add the conversation")
		await review(component)
		expect(textOf(component)).toContain("Write a few words first.")
		expect(textOf(component)).not.toContain("Include the conversation and the log?")
		expect(textOf(component)).not.toContain("This is everything that will be sent")
	})

	it("supports a newline and preserves the typed note across Edit the report", async () => {
		const { component, done } = make({ note: "first line" })
		component.handleInput("\x1b\r")
		await review(component)
		expect(textOf(component)).toContain("This is everything that will be sent")
		component.handleInput(ARROW_DOWN)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		expect(textOf(component)).toContain("What went wrong?")
		expect(textOf(component)).toContain("first line")
		component.handleInput(ESCAPE)
		expect(done).toHaveBeenCalledWith("cancelled")
	})

	it("expands a 30-line paste for the prepared review note", async () => {
		const paste = Array.from({ length: 30 }, (_, index) => `pasted line ${index + 1}`).join("\n")
		const { component, ctx, deps } = make({ note: "" })
		component.handleInput(`\x1b[200~${paste}\x1b[201~`)
		await review(component)
		expect(deps.prepareNote).toHaveBeenCalledExactlyOnceWith(paste, ctx)
	})

	it("expands a pasted note for the unchecked save", async () => {
		const paste = Array.from({ length: 30 }, (_, index) => `unchecked pasted line ${index + 1}`).join("\n")
		const { component, deps } = make({
			note: "",
			prepareNote: async () => {
				throw new Error("redactor unavailable")
			},
		})
		component.handleInput(`\x1b[200~${paste}\x1b[201~`)
		await review(component)
		component.handleInput(CTRL_S)
		expect(deps.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: paste }), true)
	})

	it("shows the redaction failure and saves the unchecked text with the warning flag", async () => {
		const { component, deps, done } = make()
		vi.mocked(deps.prepareNote).mockRejectedValue(new Error("redactor unavailable"))
		await review(component)
		expect(textOf(component)).toContain("could not check the note for secrets")
		expect(textOf(component)).toContain("Ctrl+S save only the note, as typed")
		expect(deps.send).not.toHaveBeenCalled()
		component.handleInput(CTRL_S)
		expect(deps.save).toHaveBeenCalledWith(expect.objectContaining({ message: "The request failed" }), true)
		expect(done).toHaveBeenCalledWith("saved")
	})

	it("announces when note preparation shortened the reviewed note", async () => {
		const { component } = make({
			note: "x".repeat(4_100),
			prepareNote: async (text) => ({ message: text.slice(0, 4_000), truncated: true }),
		})
		await review(component)
		expect(textOf(component)).toContain("Note shortened to 4,000 characters.")
	})

	it("cancels from step one", () => {
		const { component, done } = make()
		component.handleInput(ESCAPE)
		expect(done).toHaveBeenCalledWith("cancelled")
	})

	it("prepares immediately at the check step and stays on step one if preparation fails", async () => {
		const pending = make({ startAt: "check" })
		expect(pending.deps.prepareNote).toHaveBeenCalledExactlyOnceWith("The request failed", pending.ctx)
		expect(textOf(pending.component)).toContain("Checking the note for secrets…")
		const failed = make({
			startAt: "check",
			prepareNote: async () => {
				throw new Error("redactor unavailable")
			},
		})
		await flush()
		expect(textOf(failed.component)).toContain("What went wrong?")
		expect(textOf(failed.component)).toContain("could not check the note for secrets")
		expect(textOf(failed.component)).not.toContain("This is everything that will be sent")
	})
})

describe("ReportScreenComponent — review and choices", () => {
	it("ignores keyboard-repeat events before they can continue or send", async () => {
		let now = 0
		const writing = make({ now: () => now })
		writing.component.handleInput(REPEAT_ENTER)
		await flush()
		expect(writing.deps.prepareNote).not.toHaveBeenCalled()

		const checking = make({ startAt: "check", now: () => now })
		await reviewFromCheck(checking.component)
		now = 1_100
		checking.component.handleInput(REPEAT_ENTER)
		await flush()
		expect(checking.deps.send).not.toHaveBeenCalled()
	})

	it("allows a held Enter to send only after one full second without an Enter", async () => {
		let now = 0
		const { component, deps, done } = make({ startAt: "check", now: () => now })
		await reviewFromCheck(component)
		for (now = 450; now <= 5_000; now += 30) {
			component.handleInput(ENTER)
			expect(deps.send).not.toHaveBeenCalled()
		}
		now += 1_100
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).toHaveBeenCalledOnce()
		expect(done).toHaveBeenCalledWith("sent")
	})

	it("shows the complete card report before Send as written and guards a held Enter", async () => {
		let now = 0
		const { component, deps, done } = make({
			startAt: "check",
			source: "card",
			trigger: "model_failure",
			rows: 200,
			now: () => now,
		})
		await reviewFromCheck(component)
		const shown = textOf(component, 140)
		expect(shown).toContain("This is everything that will be sent")
		expect(shown).toContain("→ Send")
		component.handleInput(ENTER)
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).not.toHaveBeenCalled()
		expect(deps.buildConversation).not.toHaveBeenCalled()
		now = 999
		component.handleInput(ENTER)
		expect(deps.send).not.toHaveBeenCalled()
		now = 1_998
		component.handleInput(ENTER)
		expect(deps.send).not.toHaveBeenCalled()
		now = 2_999
		component.handleInput(ENTER)
		await flush()
		expect(done).toHaveBeenCalledWith("sent")
		const sent = vi.mocked(deps.send).mock.calls[0]?.[0] as UserReport
		expect(sent.source).toBe("card")
		for (const line of formatUserReport(sent)) expect(shown).toContain(line)
	})

	it("restarts the Enter wait on every repeat and sends only after one second of quiet", async () => {
		let now = 0
		const { component, deps, done } = make({ startAt: "check", now: () => now })
		await reviewFromCheck(component)
		for (; now <= 5_000; now += 30) {
			component.handleInput(ENTER)
			expect(deps.send).not.toHaveBeenCalled()
		}
		now += 1_000
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).toHaveBeenCalledOnce()
		expect(done).toHaveBeenCalledOnce()
		expect(done).toHaveBeenCalledWith("sent")
	})

	it("does not restart the Enter wait for other keys", async () => {
		let now = 0
		const { component, deps } = make({ startAt: "check", now: () => now })
		await reviewFromCheck(component)
		now = 100
		component.handleInput(PAGE_DOWN)
		now = 999
		component.handleInput(PAGE_UP)
		now = 1_000
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).toHaveBeenCalledOnce()
	})

	it("ignores Enter for one second after every return to the review", async () => {
		let now = 0
		const { component, deps } = make({ now: () => now, send: async () => "failed" })
		await review(component)
		component.handleInput(ENTER)
		expect(deps.send).not.toHaveBeenCalled()
		now = 1_000
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).toHaveBeenCalledOnce()
		component.handleInput(ENTER)
		expect(deps.save).not.toHaveBeenCalled()
		now = 2_000
		component.handleInput(ENTER)
		expect(deps.save).toHaveBeenCalledOnce()
	})

	it("does not activate Send with Space or bypass the Enter guard", async () => {
		const now = 0
		const { component, deps } = make({ startAt: "check", now: () => now })
		await reviewFromCheck(component)
		component.handleInput(" ")
		await flush()
		expect(deps.send).not.toHaveBeenCalled()
		expect(textOf(component)).toContain("→ Send")
	})

	it("sends the reviewed object and notifies with its session reference", async () => {
		const { component, deps, done, ctx } = make()
		await review(component)
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).toHaveBeenCalledTimes(1)
		expect(done).toHaveBeenCalledWith("sent")
		expect(ctx.ui.notify).toHaveBeenCalledWith("Report sent. Reference: 00000000-0000-4000-8000-000000000001", "info")
	})

	it("saves the same reviewed object", async () => {
		const { component, deps, done } = make()
		await review(component)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		expect(deps.save).toHaveBeenCalledWith(expect.objectContaining({ message: "The request failed" }), false)
		expect(done).toHaveBeenCalledWith("saved")
	})

	it("Left goes back one step with the typed note kept, and Escape cancels from the review", async () => {
		const { component, done } = make()
		await review(component)
		component.handleInput(ARROW_LEFT)
		expect(textOf(component)).toContain("Include the conversation and the log?")
		component.handleInput(ARROW_LEFT)
		expect(textOf(component)).toContain("The request failed")
		expect(done).not.toHaveBeenCalled()
		await review(component)
		component.handleInput(ESCAPE)
		expect(done).toHaveBeenCalledWith("cancelled")
	})

	it("keeps the conversation off by default and Edit the report as the last choice", async () => {
		const { component, deps, done } = make()
		await review(component)
		for (let index = 0; index < 10; index++) component.handleInput(ARROW_DOWN)
		expect(textOf(component)).toContain("Conversation: not included")
		expect(textOf(component)).toContain("→ Edit the report")
		component.handleInput(ENTER)
		expect(deps.send).not.toHaveBeenCalled()
		expect(deps.save).not.toHaveBeenCalled()
		expect(done).not.toHaveBeenCalled()
		expect(textOf(component)).toContain("What went wrong?")
	})

	it("keeps the failed report on the review with Save selected", async () => {
		const { component, deps, done } = make({ send: async () => "failed" })
		await review(component)
		component.handleInput(ENTER)
		await flush()
		expect(done).not.toHaveBeenCalled()
		expect(textOf(component)).toContain("The report could not be sent. You can save it to a file.")
		expect(textOf(component)).toContain("→ Save to a file")
		component.handleInput(ENTER)
		expect(deps.save).toHaveBeenCalledTimes(1)
	})

	it("ignores Esc while sending and returns to the review with the real outcome", async () => {
		let finish: ((result: SendResult) => void) | undefined
		const { component, done, ctx } = make({
			send: () =>
				new Promise<SendResult>((resolve) => {
					finish = resolve
				}),
		})
		await review(component)
		component.handleInput(ENTER)
		await flush()
		expect(textOf(component)).toContain("Sending… this can take a few seconds.")
		expect(textOf(component)).not.toContain("[Esc] Close")
		component.handleInput(ESCAPE)
		expect(done).not.toHaveBeenCalled()
		expect(textOf(component)).toContain("Sending… this can take a few seconds.")
		finish?.("failed")
		await flush()
		expect(done).not.toHaveBeenCalled()
		expect(ctx.ui.notify).not.toHaveBeenCalledWith(
			"The report could not be sent. You can save it to a file.",
			"warning",
		)
		expect(textOf(component)).toContain("The report could not be sent. You can save it to a file.")
	})

	it("ends an unresponsive send with a failure after its own timeout", async () => {
		vi.useFakeTimers()
		try {
			let now = 0
			const { component, done } = make({
				startAt: "check",
				now: () => now,
				send: () => new Promise<SendResult>(() => {}),
			})
			await vi.advanceTimersByTimeAsync(0)
			component.handleInput(ENTER)
			await vi.advanceTimersByTimeAsync(0)
			now = 1_000
			component.handleInput(ENTER)
			expect(textOf(component)).toContain("Sending… this can take a few seconds.")
			await vi.advanceTimersByTimeAsync(8_000)
			expect(done).not.toHaveBeenCalled()
			expect(textOf(component)).toContain("The report could not be sent. You can save it to a file.")
		} finally {
			vi.useRealTimers()
		}
	})
})

describe("ReportScreenComponent — user gate", () => {
	it.each([
		["denied", "Your organization has turned reports off."],
		["unknown", "Kimchi could not check your organization's policy, so it can't send."],
	] as const)("removes Send and explains the %s gate", async (gate, sentence) => {
		const { component, deps } = make({ gate })
		await review(component)
		const text = textOf(component)
		expect(text).toContain(sentence)
		expect(text).toContain("→ Save to a file")
		expect(text).not.toContain("→ Send")
		component.handleInput(ENTER)
		expect(deps.save).toHaveBeenCalledTimes(1)
		expect(deps.send).not.toHaveBeenCalled()
	})

	it("re-reads the gate on every review key press", async () => {
		let gate: GateState = "denied"
		const { component, deps } = make({ gate: "denied" })
		vi.mocked(deps.gateState).mockImplementation(() => gate)
		await review(component)
		expect(textOf(component)).not.toContain("Send")
		gate = "allowed"
		component.handleInput(ARROW_DOWN)
		expect(textOf(component)).toContain("Send")
	})

	it("checks the gate again on Send and removes Send when it changes", async () => {
		let gate: GateState = "allowed"
		const { component, deps } = make()
		vi.mocked(deps.gateState).mockImplementation(() => gate)
		await review(component)
		gate = "denied"
		component.handleInput(ENTER)
		expect(deps.send).not.toHaveBeenCalled()
		expect(textOf(component)).toContain("Your organization has turned reports off.")
		expect(textOf(component)).toContain("→ Save to a file")
	})
})

describe("ReportScreenComponent — scrolling and complete review", () => {
	it("pages through and sends all four reviewed context additions", async () => {
		const context: ReturnType<ReportScreenDeps["context"]> = {
			organizationId: "org_screen_test",
			system: {
				osRelease: "25.6.0",
				cpuCount: 8,
				memoryGb: 16,
				runtime: "node",
				runtimeVersion: "22.14.0",
				uptimeSeconds: 3600,
				rssMb: 512,
				heapUsedMb: 128,
				terminalColumns: 120,
				terminalRows: 40,
			},
			session: {
				model: "kimi-k3.1-pro",
				thirdPartyProvider: false,
				thinkingLevel: "high",
				subagent: false,
				turnCount: 3,
				toolCount: 4,
				toolFailures: 1,
				compactions: 1,
				contextPercent: 42,
			},
			trail: [
				{ at: "2026-01-08T00:00:00.000Z", kind: "turn_started", values: {} },
				{
					at: "2026-01-08T00:00:01.000Z",
					kind: "model_response",
					values: { status: 400 },
				},
			],
		}
		const { component, deps } = make({ context: () => context, rows: 20 })
		await review(component)
		const pages: string[] = []
		for (let page = 0; page < 30; page++) {
			pages.push(textOf(component, 140))
			if (!hasReportDownMark(component, 140)) break
			component.handleInput(PAGE_DOWN)
		}
		component.handleInput(ENTER)
		await flush()
		const sent = vi.mocked(deps.send).mock.calls[0]?.[0] as UserReport
		expect(sent.organizationId).toBe(context.organizationId)
		expect(sent.system).toEqual(context.system)
		expect(sent.session).toEqual(context.session)
		expect(sent.trail).toEqual(context.trail)
		const shown = pages.join("\n")
		for (const line of formatUserReport(sent)) expect(shown).toContain(line)
	})

	it("opens and sends the old report shape when context collection throws", async () => {
		const { component, deps } = make({
			context: () => {
				throw new Error("context unavailable")
			},
		})
		await review(component)
		expect(textOf(component)).toContain("This is everything that will be sent")
		component.handleInput(ENTER)
		await flush()
		const sent = vi.mocked(deps.send).mock.calls[0]?.[0] as UserReport
		for (const key of ["organizationId", "system", "session", "trail"]) expect(sent).not.toHaveProperty(key)
	})

	it("claims the page keys on the review and in the reader only", async () => {
		let now = 0
		const { component } = make({
			now: () => now,
			send: () => new Promise<SendResult>(() => {}),
		})
		expect(component.capturesViewportInput).toBe(false)
		await question(component)
		expect(component.capturesViewportInput).toBe(false)
		await chooseYes(component)
		expect(component.capturesViewportInput).toBe(true)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		expect(component.capturesViewportInput).toBe(true)
		component.handleInput(ESCAPE)
		now = 1_000
		component.handleInput(ENTER)
		expect(component.capturesViewportInput).toBe(false)
	})

	it("scrolls the report with PageUp and PageDown", async () => {
		const diagnostics = Array.from({ length: 35 }, (_, index) => ({
			key: `fact${index}`,
			label: `Fact ${index}`,
			value: index,
		}))
		const { component } = make({ rows: 20, diagnostics: () => diagnostics })
		await review(component)
		component.handleInput(PAGE_DOWN)
		expect(textOf(component)).toContain("↑ ")
		component.handleInput(PAGE_UP)
		expect(textOf(component)).not.toContain("↑ ")
	})

	it("shows every diagnostic and the whole message and sends that same content", async () => {
		const diagnostics = Array.from({ length: 20 }, (_, index) => ({
			key: `fact${index}`,
			label: `Distinct diagnostic ${index}`,
			value: `value-${index}`,
		}))
		const { component, deps } = make({
			note: "first full line\nsecond full line",
			rows: 200,
			diagnostics: () => diagnostics,
		})
		await review(component)
		const text = textOf(component, 140)
		expect(text).toContain("first full line")
		expect(text).toContain("second full line")
		for (const line of diagnostics) expect(text).toContain(`${line.label}: ${line.value}`)
		component.handleInput(ENTER)
		await flush()
		const sent = vi.mocked(deps.send).mock.calls[0]?.[0] as UserReport
		expect(sent.message).toBe("first full line\nsecond full line")
		expect(sent.diagnostics).toEqual(diagnostics)
		for (const line of formatUserReport(sent)) expect(text).toContain(line)
	})

	for (const width of [1, 2, 3, 4, 5, 8, 10, 16, 24]) {
		it(`renders every step within width ${width} in a five-row terminal`, async () => {
			const { component, tui } = make({ rows: 5 })
			const expectWidth = () => {
				for (const line of component.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
			}
			expectWidth()
			await question(component)
			expect(textOf(component)).toContain("Include the conversation and the log?")
			expectWidth()
			component.handleInput(ENTER)
			await flush()
			expectWidth()
			component.handleInput(ARROW_LEFT)
			await chooseYes(component)
			expectWidth()
			component.handleInput(ARROW_UP)
			component.handleInput(ENTER)
			expect(textOf(component)).toContain("The conversation that will be sent")
			expectWidth()
			component.handleInput(ESCAPE)
			;(tui.terminal as { rows: number }).rows = 60
			expectWidth()
			component.handleInput(ENTER)
			expectWidth()
		})
	}

	it.each([
		{ width: 80, rows: 24 },
		{ width: 100, rows: 30 },
		{ width: 60, rows: 16 },
		{ width: 40, rows: 20 },
	])("shows every report row while paging and resizing at $width×$rows", async ({ width, rows }) => {
		const { note, diagnostics } = longReport()
		expect(note).toHaveLength(3000)
		const { component, tui, deps } = make({ note, rows, diagnostics })
		await review(component)

		let currentWidth = width
		const capture = () => {
			const rendered = component.render(currentWidth).map((line) => line.replace(ANSI_RE, ""))
			const offset = Number(/^ ↑ (\d+) more/.exec(rendered[4] ?? "")?.[1] ?? 0)
			const reportRows: string[] = []
			for (const line of rendered.slice(4)) {
				const row = line.startsWith(" ") ? line.slice(1).trim() : ""
				if (
					[
						"→ Send",
						"Send",
						"Read the conversation",
						"Save to a file",
						"Edit the report",
						"Your organization",
						"Make the terminal larger",
						"↑↓ navigate",
					].some((label) => row.startsWith(label))
				)
					break
				if (row && !/^[↑↓] \d+ more$/.test(row)) reportRows.push(row)
			}
			return { offset, rows: reportRows }
		}
		const page = (key: string, into: ReturnType<typeof capture>[]) => {
			component.handleInput(key)
			into.push(capture())
		}
		const collectDown = (resize = false): ReturnType<typeof capture>[] => {
			const pages = [capture()]
			for (let pageCount = 0; pageCount < 1000 && hasReportDownMark(component, currentWidth); pageCount++) {
				page(PAGE_DOWN, pages)
				if (resize && pageCount === 1) {
					currentWidth = currentWidth === 100 ? 60 : currentWidth + 20
					;(tui.terminal as { rows: number }).rows = currentWidth === 60 ? 16 : 30
					pages.push(capture())
				}
			}
			expect(hasReportDownMark(component, currentWidth)).toBe(false)
			return pages
		}
		const collectUp = (): ReturnType<typeof capture>[] => {
			const pages = [capture()]
			for (let pageCount = 0; pageCount < 1000 && textOf(component, currentWidth).includes("↑ "); pageCount++) {
				page(PAGE_UP, pages)
			}
			expect(textOf(component, currentWidth)).not.toContain("↑ ")
			return pages
		}

		const down = collectDown()
		const up = collectUp()
		const resized = collectDown(true)
		collectUp()
		;(tui.terminal as { rows: number }).rows = 200
		component.handleInput(ARROW_UP)
		component.handleInput(ENTER)
		await flush()
		const sent = vi.mocked(deps.send).mock.calls[0]?.[0] as UserReport
		expect(sent.message).toHaveLength(3000)
		const expected = formatUserReport(sent).slice(3).join("\n").replace(/\s/gu, "")
		for (const [phase, collected] of [
			["down", down],
			["up", up],
			["resized", resized],
		] as const) {
			const rows = [...collected].sort((a, b) => a.offset - b.offset).flatMap((page) => page.rows)
			const characters = rows.join("").replace(/\s/gu, "")
			let cursor = 0
			let expectedIndex = 0
			for (const character of expected) {
				const found = characters.indexOf(character, cursor)
				expect(
					found,
					`${phase} missing ${JSON.stringify(expected.slice(expectedIndex, expectedIndex + 80))}`,
				).toBeGreaterThanOrEqual(0)
				cursor = found + 1
				expectedIndex++
			}
			expect(rows.join("\n")).not.toContain("...")
		}
		expect(sent.message).toHaveLength(3000)
	})

	it("does not move the selection into the disabled line with ArrowUp", async () => {
		const { component, deps } = make()
		await review(component)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ARROW_UP)
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).toHaveBeenCalledTimes(1)
	})
})

describe("ReportScreenComponent — included conversation", () => {
	it("is off when opened from the command and from Send as written", async () => {
		const command = make()
		await review(command.component)
		expect(textOf(command.component)).toContain("Conversation: not included")
		const card = make({ source: "card", startAt: "check" })
		await reviewFromCheck(card.component)
		expect(textOf(card.component)).toContain("Conversation: not included")
		expect(card.deps.buildConversation).not.toHaveBeenCalled()
	})

	it("Space does nothing on the question and on the review", async () => {
		const { component, deps } = make()
		await question(component)
		component.handleInput(" ")
		expect(textOf(component)).toContain("→ No, only my note and the diagnostics")
		expect(deps.buildConversation).not.toHaveBeenCalled()
		component.handleInput(ENTER)
		await flush()
		component.handleInput(" ")
		expect(textOf(component)).toContain("This is everything that will be sent")
		expect(textOf(component)).toContain("→ Send")
		expect(deps.send).not.toHaveBeenCalled()
		expect(deps.save).not.toHaveBeenCalled()
	})

	it("keeps the selected choice by name when Send appears after a resize", async () => {
		const { component, tui, deps } = make({ rows: 5, startAt: "check" })
		await reviewFromCheck(component)
		expect(textOf(component)).toContain("→ Save to a file")
		;(tui.terminal as { rows: number }).rows = 60
		expect(textOf(component)).toContain("Send")
		expect(textOf(component)).toContain("→ Save to a file")
		component.handleInput(ENTER)
		expect(deps.save).toHaveBeenCalledOnce()
		expect(deps.send).not.toHaveBeenCalled()
	})

	it("sends exactly the prepared text and can exclude it again", async () => {
		const { component, deps } = make()
		await question(component)
		await chooseYes(component)
		expect(textOf(component)).toContain("Conversation: included, 1 entry")
		component.handleInput(ENTER)
		await flush()
		expect(vi.mocked(deps.send).mock.calls[0]?.[0].conversation?.text).toBe(PREPARED_TEXT)

		const excluded = make()
		await question(excluded.component)
		await chooseYes(excluded.component)
		excluded.component.handleInput(ARROW_LEFT)
		excluded.component.handleInput(ARROW_UP)
		excluded.component.handleInput(ENTER)
		await flush()
		excluded.component.handleInput(ENTER)
		await flush()
		expect(vi.mocked(excluded.deps.send).mock.calls[0]?.[0].conversation).toBeUndefined()
	})

	it("does not Send or Save while preparing, cancels with Left, and ignores a late result", async () => {
		let resolveBuild!: (value: ReportConversation) => void
		const { component, deps } = make({
			buildConversation: () =>
				new Promise((resolve) => {
					resolveBuild = resolve
				}),
		})
		await question(component)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		expect(textOf(component)).toContain("Checking the conversation and the log for secrets…")
		component.handleInput(ARROW_UP)
		component.handleInput(ENTER)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		expect(deps.send).not.toHaveBeenCalled()
		expect(deps.save).not.toHaveBeenCalled()
		component.handleInput(ARROW_LEFT)
		resolveBuild(preparedConversation("late\n", 0))
		await flush()
		expect(textOf(component)).toContain("What went wrong?")
		expect(deps.buildConversation).toHaveBeenCalledOnce()
	})

	it("fails closed and still allows sending without the conversation", async () => {
		const { component, deps } = make({
			buildConversation: async () => {
				throw new Error("unavailable")
			},
		})
		await question(component)
		await chooseYes(component)
		expect(textOf(component, 160)).toContain(
			"Kimchi could not check the conversation for secrets, so it can't be included (an unexpected error).",
		)
		expect(textOf(component)).toContain("→ No, only my note and the diagnostics")
		component.handleInput(ENTER)
		await flush()
		component.handleInput(ENTER)
		await flush()
		expect(vi.mocked(deps.send).mock.calls[0]?.[0].conversation).toBeUndefined()
	})

	it.each([
		["image", "an image could not be removed"],
		["home", "a home directory could not be removed"],
		["user", "a user name could not be removed"],
		["size", "the conversation is too large"],
		["time", "checking took too long"],
		["cancelled", "checking was cancelled"],
		["redaction", "secret checking failed"],
		["other", "an unexpected error"],
	] as const)("shows the %s conversation failure without technical details", async (reason, explanation) => {
		const { component } = make({
			buildConversation: async () => {
				throw new ConversationError(reason)
			},
		})
		await question(component)
		await chooseYes(component)
		expect(textOf(component, 160)).toContain(
			`Kimchi could not check the conversation for secrets, so it can't be included (${explanation}).`,
		)
	})

	it("reads the exact text, returns with a fresh Enter guard, and reuses preparation after Left", async () => {
		let now = 0
		const { component, deps } = make({ now: () => now })
		await question(component)
		now = 301
		await chooseYes(component)
		now = 602
		expect(deps.buildConversation).toHaveBeenCalledOnce()
		component.handleInput(ARROW_LEFT)
		now = 903
		component.handleInput(ENTER)
		await flush()
		expect(deps.buildConversation).toHaveBeenCalledOnce()
		expect(textOf(component)).toContain("Conversation: included, 1 entry")
		component.handleInput(ARROW_DOWN)
		now = 1204
		component.handleInput(ENTER)
		const shown = textOf(component, 120)
		expect(shown).toContain("The conversation that will be sent")
		expect(shown).toContain("Header")
		expect(shown).not.toContain("Entry 0 of")
		expect(shown).toContain("reviewed conversation")
		component.handleInput(ENTER)
		component.handleInput(ENTER)
		expect(deps.send).not.toHaveBeenCalled()
		expect(textOf(component)).toContain("This is everything that will be sent")
	})

	it.each([24, 44])("shows question choices, the full explanation, and review choices at %i rows", async (rows) => {
		const { component } = make({ rows })
		await question(component)
		const questionText = compact(textOf(component, 120))
		for (const expected of [
			"No, only my note and the diagnostics",
			"Yes, include the conversation and the log",
			"Secrets and personal data are removed, but this can miss some (a password in a sentence, for example), and paths and project names stay.",
			"Read it before you send.",
			"The whole session, as /export writes it: your messages, the model's answers and reasoning, commands, their output and file contents, the system prompt with your project instruction files, memories the model used, and what subagents did.",
			"Images are left out. The log is what Kimchi and its extensions printed during this run. It is cleaned by pattern only, so read it as well.",
			"↑↓ navigate · Enter confirm · ← back · Esc cancel",
		])
			expect(questionText).toContain(compact(expected))
		await chooseYes(component)
		const reviewText = textOf(component, 120)
		for (const expected of ["Send", "Read the conversation", "Save to a file", "Edit the report", "↑↓ navigate"])
			expect(reviewText).toContain(expected)
	})

	it("uses the 65-second send bound when a conversation is attached", async () => {
		vi.useFakeTimers()
		try {
			let now = 0
			const { component } = make({
				startAt: "check",
				now: () => now,
				send: () => new Promise<SendResult>(() => {}),
			})
			await vi.advanceTimersByTimeAsync(0)
			component.handleInput(ENTER)
			await vi.advanceTimersByTimeAsync(0)
			now = 1_000
			component.handleInput(ARROW_LEFT)
			component.handleInput(ARROW_DOWN)
			component.handleInput(ENTER)
			await vi.advanceTimersByTimeAsync(0)
			now = 2_000
			component.handleInput(ENTER)
			await vi.advanceTimersByTimeAsync(8_000)
			expect(textOf(component)).toContain("Sending… this can take a few seconds.")
			await vi.advanceTimersByTimeAsync(57_000)
			expect(textOf(component)).toContain("The report could not be sent. You can save it to a file.")
		} finally {
			vi.useRealTimers()
		}
	})

	it("hides Send and explains when the conversation has no reader row", async () => {
		const { component } = make({ rows: 2 })
		await question(component)
		await chooseYes(component)
		const text = textOf(component)
		expect(text).toContain("Make the terminal larger to read the conversation.")
		expect(text).not.toContain("→ Send")
	})

	it("keeps the reader frame within the maximum height with both scroll marks", async () => {
		const text = longConversation()
		const { component, tui } = make({
			rows: 60,
			buildConversation: async () => preparedConversation(text, 30),
		})
		await question(component)
		await chooseYes(component)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		;(tui.terminal as { rows: number }).rows = 20
		component.handleInput("\x1b[H")
		for (let index = 0; index < 10; index++) component.handleInput(ARROW_DOWN)
		const shown = component.render(80).join("\n")
		expect(shown).toContain("↑ more")
		expect(shown).toContain("↓ more")
		expect(component.render(80)).toHaveLength(Math.floor((tui.terminal.rows as number) * 0.85))
	})

	it("warns when Sentry may have dropped only the conversation", async () => {
		const { component, ctx, done } = make({ send: async () => "sent_conversation_unsure" })
		await question(component)
		await chooseYes(component)
		component.handleInput(ENTER)
		await flush()
		expect(done).toHaveBeenCalledWith("sent")
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"Report sent, but Sentry may not have kept the conversation. Reference: 00000000-0000-4000-8000-000000000001",
			"warning",
		)
	})
})

describe("ReportScreenComponent — conversation question", () => {
	it.each([
		{ rows: 24, width: 80 },
		{ rows: 44, width: 120 },
	])("shows No selected, both choices, and the complete explanation at $width×$rows", async ({ rows, width }) => {
		const { component } = make({ rows })
		await question(component)
		const text = textOf(component, width)
		expect(text).toContain("Include the conversation and the log?")
		expect(text).toContain("→ No, only my note and the diagnostics")
		expect(text).toContain("Yes, include the conversation and the log")
		const explanation =
			"The whole session, as /export writes it: your messages, the model's answers and reasoning, commands, their output and file contents, the system prompt with your project instruction files, memories the model used, and what subagents did. Secrets and personal data are removed, but this can miss some (a password in a sentence, for example), and paths and project names stay. Read it before you send. Images are left out. The log is what Kimchi and its extensions printed during this run. It is cleaned by pattern only, so read it as well."
		expect(compact(text)).toContain(compact(explanation))
	})

	it("opens a review without a conversation after Enter on No", async () => {
		const { component, deps } = make()
		await review(component)
		expect(textOf(component)).toContain("This is everything that will be sent")
		expect(textOf(component)).toContain("Conversation: not included")
		expect(deps.buildConversation).not.toHaveBeenCalled()
	})

	it("prepares once after Yes and sends exactly the prepared text", async () => {
		let resolveBuild!: (value: ReportConversation) => void
		const prepared = preparedConversation("exact prepared conversation\n")
		const { component, deps } = make({
			buildConversation: () =>
				new Promise((resolve) => {
					resolveBuild = resolve
				}),
		})
		await question(component)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		expect(deps.buildConversation).toHaveBeenCalledOnce()
		expect(textOf(component)).toContain("Checking the conversation and the log for secrets…")
		resolveBuild(prepared)
		await flush()
		expect(textOf(component)).toContain("This is everything that will be sent")
		component.handleInput(ENTER)
		await flush()
		expect(vi.mocked(deps.send).mock.calls[0]?.[0].conversation?.text).toBe("exact prepared conversation\n")
	})

	it("ignores Enter, Up, and Down while the conversation is being prepared", async () => {
		const { component, deps } = make({ buildConversation: () => new Promise<ReportConversation>(() => {}) })
		await question(component)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		const before = textOf(component)
		component.handleInput(ENTER)
		component.handleInput(ARROW_UP)
		component.handleInput(ARROW_DOWN)
		expect(textOf(component)).toBe(before)
		expect(deps.buildConversation).toHaveBeenCalledOnce()
		expect(deps.send).not.toHaveBeenCalled()
		expect(deps.save).not.toHaveBeenCalled()
	})

	it("Left during preparation returns to the note, aborts, and ignores the late result", async () => {
		let signal: AbortSignal | undefined
		let resolveBuild!: (value: ReportConversation) => void
		const { component, deps } = make({
			buildConversation: (_ctx, abortSignal) => {
				signal = abortSignal
				return new Promise((resolve) => {
					resolveBuild = resolve
				})
			},
		})
		await question(component)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		component.handleInput(ARROW_LEFT)
		expect(signal?.aborted).toBe(true)
		resolveBuild(preparedConversation("late\n", 0))
		await flush()
		expect(textOf(component)).toContain("What went wrong?")
		await review(component)
		component.handleInput(ENTER)
		await flush()
		expect(vi.mocked(deps.send).mock.calls[0]?.[0].conversation).toBeUndefined()
		expect(deps.buildConversation).toHaveBeenCalledOnce()
	})

	it("Escape during preparation cancels the screen and aborts", async () => {
		let signal: AbortSignal | undefined
		const { component, done } = make({
			buildConversation: (_ctx, abortSignal) => {
				signal = abortSignal
				return new Promise<ReportConversation>(() => {})
			},
		})
		await question(component)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		component.handleInput(ESCAPE)
		expect(done).toHaveBeenCalledExactlyOnceWith("cancelled")
		expect(signal?.aborted).toBe(true)
	})

	it("keeps a failed preparation on the question and then sends without a conversation", async () => {
		const { component, deps } = make({
			buildConversation: async () => {
				throw new ConversationError("redaction")
			},
		})
		await question(component)
		await chooseYes(component)
		expect(textOf(component)).toContain("→ No, only my note and the diagnostics")
		expect(textOf(component, 160)).toContain(
			"Kimchi could not check the conversation for secrets, so it can't be included (secret checking failed).",
		)
		component.handleInput(ENTER)
		await flush()
		component.handleInput(ENTER)
		await flush()
		const sent = vi.mocked(deps.send).mock.calls[0]?.[0]
		expect(sent?.conversation).toBeUndefined()
	})

	it("reuses the prepared conversation after Left returns to the question", async () => {
		const { component, deps } = make()
		await question(component)
		await chooseYes(component)
		component.handleInput(ARROW_LEFT)
		expect(textOf(component)).toContain("→ Yes, include the conversation and the log")
		component.handleInput(ENTER)
		await flush()
		expect(deps.buildConversation).toHaveBeenCalledOnce()
		expect(textOf(component)).toContain("Conversation: included, 1 entry")
	})

	it("confirms a preselected Yes immediately after Left and reuses the prepared conversation", async () => {
		const { component, deps } = make({ now: () => 0 })
		await question(component)
		await chooseYes(component)
		component.handleInput(ARROW_LEFT)
		expect(textOf(component)).toContain("→ Yes, include the conversation and the log")
		component.handleInput(ENTER)
		await flush()

		expect(deps.buildConversation).toHaveBeenCalledOnce()
		expect(textOf(component)).toContain("This is everything that will be sent")
		expect(textOf(component)).toContain("Conversation: included, 1 entry")
	})

	it("confirms Yes immediately when the question opens for the first time", async () => {
		const { component, deps } = make({ now: () => 0 })
		await question(component)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		await flush()

		expect(deps.buildConversation).toHaveBeenCalledOnce()
		expect(textOf(component)).toContain("Conversation: included, 1 entry")
	})

	it("answers No immediately when the question opens on No", async () => {
		const { component, deps } = make({ now: () => 0 })
		await question(component)
		component.handleInput(ENTER)
		await flush()

		expect(deps.buildConversation).not.toHaveBeenCalled()
		expect(textOf(component)).toContain("Conversation: not included")
	})

	it("can switch No then Yes and builds the conversation a second time", async () => {
		const { component, deps } = make()
		await question(component)
		await chooseYes(component)
		component.handleInput(ARROW_LEFT)
		component.handleInput(ARROW_UP)
		component.handleInput(ENTER)
		await flush()
		expect(textOf(component)).toContain("Conversation: not included")
		component.handleInput(ARROW_LEFT)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		await flush()
		expect(deps.buildConversation).toHaveBeenCalledTimes(2)
		expect(textOf(component)).toContain("Conversation: included, 1 entry")
	})

	it("Edit the report keeps the note and the earlier question answer", async () => {
		const { component } = make()
		await question(component)
		await chooseYes(component)
		for (let index = 0; index < 3; index++) component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		expect(textOf(component)).toContain("The request failed")
		component.handleInput(ENTER)
		await flush()
		expect(textOf(component)).toContain("Include the conversation and the log?")
		expect(textOf(component)).toContain("→ Yes, include the conversation and the log")
	})

	it("asks the question first with startAt check and reaches the review without a conversation after Enter", async () => {
		const { component, deps } = make({ startAt: "check" })
		await flush()
		expect(textOf(component)).toContain("Include the conversation and the log?")
		expect(textOf(component)).toContain("→ No, only my note and the diagnostics")
		expect(deps.buildConversation).not.toHaveBeenCalled()
		component.handleInput(ENTER)
		await flush()
		expect(textOf(component)).toContain("This is everything that will be sent")
		expect(textOf(component)).toContain("Conversation: not included")
		component.handleInput(ARROW_LEFT)
		expect(textOf(component)).toContain("Include the conversation and the log?")
	})

	it("lets the user include the conversation after startAt check", async () => {
		const { component, deps } = make({ startAt: "check" })
		await flush()
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		await flush()
		expect(deps.buildConversation).toHaveBeenCalledOnce()
		expect(textOf(component)).toContain("Conversation: included, 1 entry")
		component.handleInput(ENTER)
		await flush()
		expect(vi.mocked(deps.send).mock.calls[0]?.[0].conversation?.text).toBe(PREPARED_TEXT)
	})

	it("shows the question after a failed note check at start-up is retried", async () => {
		let attempts = 0
		const { component, deps } = make({
			startAt: "check",
			prepareNote: async (text) => {
				if (attempts++ === 0) throw new Error("unavailable")
				return text
			},
		})
		await flush()
		expect(textOf(component)).toContain("What went wrong?")
		component.handleInput(ENTER)
		await flush()
		expect(textOf(component)).toContain("Include the conversation and the log?")
		expect(deps.buildConversation).not.toHaveBeenCalled()
	})

	it("does not let a held Enter send through all three steps", async () => {
		let now = 0
		const { component, deps } = make({ now: () => now })
		component.handleInput(ENTER)
		await flush()
		expect(textOf(component)).toContain("Include the conversation and the log?")
		component.handleInput(ENTER)
		await flush()
		for (let index = 0; index < 5; index++) {
			now += 30
			component.handleInput(ENTER)
			expect(deps.send).not.toHaveBeenCalled()
		}
		now += 1_100
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).toHaveBeenCalledOnce()
	})

	it.each(["denied", "unknown"] as const)("selects Save and explains the %s gate on the review", async (gate) => {
		const { component } = make({ gate })
		await review(component)
		const text = textOf(component)
		expect(text).not.toContain("→ Send")
		expect(text).toContain("→ Save to a file")
		expect(text).toContain(
			gate === "denied"
				? "Your organization has turned reports off."
				: "Kimchi could not check your organization's policy, so it can't send.",
		)
	})

	it.each([
		{ width: 80, rows: 24 },
		{ width: 100, rows: 30 },
		{ width: 60, rows: 16 },
		{ width: 40, rows: 20 },
	])("keeps the review and reader within height and width at $width×$rows", async ({ width, rows }) => {
		const { note, diagnostics } = longReport()
		const conversation = longConversation()
		const { component } = make({
			note,
			rows,
			diagnostics,
			buildConversation: async () => preparedConversation(conversation, 30),
		})
		const expectGeometry = () => {
			const lines = component.render(width)
			expect(lines.length).toBeLessThanOrEqual(Math.floor(rows * 0.85))
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
		}
		const pageReviewToEnd = () => {
			expectGeometry()
			for (let page = 0; page < 1000 && hasReportDownMark(component, width); page++) {
				component.handleInput(PAGE_DOWN)
				expectGeometry()
			}
			expect(hasReportDownMark(component, width)).toBe(false)
		}
		await review(component)
		pageReviewToEnd()
		component.handleInput(ARROW_LEFT)
		await chooseYes(component)
		pageReviewToEnd()
		component.handleInput(textOf(component).includes("→ Send") ? ARROW_DOWN : ARROW_UP)
		component.handleInput(ENTER)
		expect(textOf(component)).toContain("The conversation that will be sent")
		expectGeometry()
		for (let page = 0; page < 1000 && textOf(component, width).includes("↓ more"); page++) {
			component.handleInput(PAGE_DOWN)
			expectGeometry()
		}
		expect(textOf(component, width)).not.toContain("↓ more")
	})
})

describe("ReportScreenComponent — included harness log", () => {
	it("prepares the conversation then the log once and sends both reviewed values", async () => {
		const order: string[] = []
		const conversation = preparedConversation()
		const log = preparedLog()
		const { component, deps } = make({
			buildConversation: async () => {
				order.push("conversation")
				return conversation
			},
			buildLog: async () => {
				order.push("log")
				return log
			},
		})
		await question(component)
		await chooseYes(component)
		expect(order).toEqual(["conversation", "log"])
		expect(deps.buildConversation).toHaveBeenCalledOnce()
		expect(deps.buildLog).toHaveBeenCalledOnce()
		const review = textOf(component)
		expect(review).toContain("Read the conversation")
		expect(review).toContain("Read the log")
		component.handleInput(ENTER)
		await flush()
		const sent = vi.mocked(deps.send).mock.calls[0]?.[0]
		expect(sent?.conversation).toEqual(conversation)
		expect(sent?.log).toEqual(log)
	})

	it("keeps the conversation and explains when only the log check fails", async () => {
		const { component, deps } = make({
			buildLog: async () => {
				throw new ConversationError("redaction")
			},
		})
		await question(component)
		await chooseYes(component)
		const review = textOf(component, 160)
		expect(review).not.toContain("Read the log")
		expect(review).toContain(
			"Kimchi could not check the log for secrets, so it is left out (secret checking failed). The conversation is included.",
		)
		component.handleInput(ENTER)
		await flush()
		const sent = vi.mocked(deps.send).mock.calls[0]?.[0]
		expect(sent?.conversation?.text).toBe(PREPARED_TEXT)
		expect(sent?.log).toBeUndefined()
	})

	it("opens without a log choice or failure when nothing was printed", async () => {
		const { component, deps } = make({ buildLog: async () => undefined })
		await question(component)
		await chooseYes(component)
		expect(textOf(component)).not.toContain("Read the log")
		expect(textOf(component)).toContain("Log: not included")
		expect(textOf(component, 160)).not.toContain("could not check the log")
		expect(deps.buildLog).toHaveBeenCalledOnce()
	})

	it("does not prepare the log when the conversation check fails", async () => {
		const { component, deps } = make({
			buildConversation: async () => {
				throw new ConversationError("redaction")
			},
		})
		await question(component)
		await chooseYes(component)
		expect(deps.buildLog).not.toHaveBeenCalled()
		component.handleInput(ENTER)
		await flush()
		component.handleInput(ENTER)
		await flush()
		const sent = vi.mocked(deps.send).mock.calls[0]?.[0]
		expect(sent?.conversation).toBeUndefined()
		expect(sent?.log).toBeUndefined()
	})

	it("drops both after No, rebuilds both after Yes, and reuses both after Left", async () => {
		const { component, deps } = make({ buildLog: async () => preparedLog() })
		await question(component)
		await chooseYes(component)
		component.handleInput(ARROW_LEFT)
		component.handleInput(ARROW_UP)
		component.handleInput(ENTER)
		await flush()
		expect(textOf(component)).toContain("Conversation: not included")
		expect(textOf(component)).toContain("Log: not included")
		component.handleInput(ARROW_LEFT)
		await chooseYes(component)
		expect(deps.buildConversation).toHaveBeenCalledTimes(2)
		expect(deps.buildLog).toHaveBeenCalledTimes(2)
		component.handleInput(ARROW_LEFT)
		component.handleInput(ENTER)
		await flush()
		expect(deps.buildConversation).toHaveBeenCalledTimes(2)
		expect(deps.buildLog).toHaveBeenCalledTimes(2)
		expect(textOf(component)).toContain("Read the conversation")
		expect(textOf(component)).toContain("Read the log")
	})

	it("reads the log by line and restarts the one-second Send wait on return", async () => {
		let now = 0
		const { component, deps } = make({ now: () => now, buildLog: async () => preparedLog() })
		await question(component)
		now = 100
		await chooseYes(component)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ARROW_DOWN)
		now = 200
		component.handleInput(ENTER)
		const shown = textOf(component, 120)
		expect(shown).toContain("The log that will be sent")
		expect(shown).toContain("reviewed log first")
		expect(shown).toContain("Line 1 of 2")
		component.handleInput(ESCAPE)
		now = 300
		component.handleInput(ENTER)
		expect(deps.send).not.toHaveBeenCalled()
		now = 1_300
		component.handleInput(ENTER)
		await flush()
		expect(deps.send).toHaveBeenCalledOnce()
	})

	it.each([ARROW_LEFT, ESCAPE])("aborts an in-flight log check with %j and ignores its late result", async (key) => {
		let signal: AbortSignal | undefined
		let resolveLog!: (value: ReportLog | undefined) => void
		const { component, deps, done } = make({
			buildLog: (_ctx, abortSignal) => {
				signal = abortSignal
				return new Promise<ReportLog | undefined>((resolve) => {
					resolveLog = resolve
				})
			},
		})
		await question(component)
		component.handleInput(ARROW_DOWN)
		component.handleInput(ENTER)
		await flush()
		expect(deps.buildLog).toHaveBeenCalledOnce()
		expect(signal?.aborted).toBe(false)
		component.handleInput(key)
		expect(signal?.aborted).toBe(true)
		resolveLog(preparedLog("late log\n"))
		await flush()
		if (key === ARROW_LEFT) {
			expect(textOf(component)).toContain("What went wrong?")
			expect(done).not.toHaveBeenCalled()
		} else {
			expect(done).toHaveBeenCalledExactlyOnceWith("cancelled")
		}
		expect(deps.send).not.toHaveBeenCalled()
	})
})
