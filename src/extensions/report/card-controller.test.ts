import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { GateState } from "../../reporting/gate.js"
import type { ReportOffer } from "../../reporting/report-offers.js"
import { createContext, sendTerminalInput } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { claimRawInputCapture } from "../shared-input.js"
import {
	registerReportCardController,
	renderReportCard,
	reportCardHistoryCountForTests,
	resetReportCardHistoryForTests,
} from "./card-controller.js"
import type { PreparedReportDraft, ReportDraft } from "./drafts.js"
import type { ReportScreenResult } from "./screen.js"

const SESSION = "00000000-0000-4000-8000-000000000001"
const NEXT_SESSION = "00000000-0000-4000-8000-000000000002"
const CTRL_N = "\x0e"
const vision = vi.hoisted(() => ({ open: false }))
vi.mock("../vision-gate.js", () => ({ isVisionGateDialogOpen: () => vision.open }))

const modelOffer: ReportOffer = {
	kind: "model_failure",
	sessionId: SESSION,
	reason: "bad_request",
	httpStatusCode: 400,
}

async function flush(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0))
}

function make(
	options: {
		gate?: GateState
		idle?: boolean
		screen?: ReportScreenResult
		prepareNote?: (text: string) => Promise<string>
	} = {},
) {
	const harness = createExtensionApi()
	const idle = options.idle ?? true
	const ctx = createContext({
		isIdle: vi.fn(() => idle),
		sessionManager: { getSessionId: () => SESSION },
	})
	let listener: ((offer: ReportOffer) => void) | undefined
	let draftNumber = 0
	const deps = {
		draftsDir: "/tmp/report-drafts",
		gateState: vi.fn(() => options.gate ?? "allowed"),
		prepareNote: vi.fn(options.prepareNote ?? (async (text: string) => text)),
		writeDraft: vi.fn(
			(_dir: string, prepared: PreparedReportDraft): ReportDraft => ({
				v: 1,
				id: `draft-${++draftNumber}`,
				at: "2026-01-01T00:00:00.000Z",
				...prepared,
			}),
		),
		deleteDraft: vi.fn(),
		showScreen: vi.fn(async () => options.screen ?? "cancelled"),
		screenOptions: {
			deps: {
				prepareNote: async (text: string) => text,
				collect: () => [],
				buildConversation: async () => ({
					text: "",
					bytes: 0,
					entries: 0,
					leftOut: 0,
					tooOld: 0,
					redactions: 0,
					hasSystemPrompt: false,
					subagentTranscripts: 0,
				}),
				buildLog: async () => undefined,
				context: () => ({}),
				send: async () => "sent" as const,
				save: () => "/tmp/report.txt",
				gateState: () => "allowed" as const,
				now: () => 0,
			},
		},
		showPicker: vi.fn(async (): Promise<"review" | "send" | "dismiss" | undefined> => undefined),
		onOffer: vi.fn((next: (offer: ReportOffer) => void) => {
			listener = next
			return () => {
				listener = undefined
			}
		}),
	}
	const controller = registerReportCardController(harness.api, deps)
	const start = async () => {
		await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
		await flush()
	}
	const offer = async (value: ReportOffer = modelOffer) => {
		listener?.(value)
		await flush()
	}
	return { harness, ctx, deps, controller, dispose: controller.dispose, start, offer }
}

beforeEach(() => {
	resetReportCardHistoryForTests()
	vision.open = false
})

afterEach(() => {
	vi.restoreAllMocks()
})

function visibleCard(ctx: ExtensionContext): boolean {
	const calls = vi.mocked(ctx.ui.setWidget).mock.calls.filter(([key]) => key === "kimchi-report-card")
	return typeof calls.at(-1)?.[1] === "function"
}

describe("report card display rules", () => {
	it.each(["denied", "unknown"] as const)("writes no draft or card for the %s gate", async (gate) => {
		const current = make({ gate })
		await current.start()
		await current.offer()
		expect(current.deps.prepareNote).not.toHaveBeenCalled()
		expect(current.deps.writeDraft).not.toHaveBeenCalled()
		expect(current.ctx.ui.setWidget).not.toHaveBeenCalled()
		current.dispose()
	})

	it("waits for agent_settled before displaying an offer from a run", async () => {
		const current = make({ idle: false })
		await current.harness.emit("turn_start", { turnIndex: 0 }, current.ctx)
		await current.offer()
		expect(current.deps.writeDraft).not.toHaveBeenCalled()
		vi.mocked(current.ctx.isIdle).mockReturnValue(true)
		await current.harness.emit("agent_settled", { aborted: false }, current.ctx)
		await flush()
		expect(current.deps.writeDraft).toHaveBeenCalledOnce()
		current.dispose()
	})

	it("keeps a tool failure offer when the model answers after it", async () => {
		const current = make({ idle: false })
		await current.harness.emit("turn_start", { turnIndex: 2 }, current.ctx)
		await current.offer({ kind: "tool_failures", sessionId: SESSION, tool: "read", count: 3 })
		await current.harness.emit("turn_start", { turnIndex: 3 }, current.ctx)
		vi.mocked(current.ctx.isIdle).mockReturnValue(true)
		await current.harness.emit("agent_settled", { aborted: false }, current.ctx)
		await flush()
		expect(current.deps.writeDraft).toHaveBeenCalledOnce()
		current.dispose()
	})

	it("drops a waiting offer when the next run starts", async () => {
		const current = make({ idle: false })
		await current.harness.emit("turn_start", { turnIndex: 0 }, current.ctx)
		await current.offer({ kind: "tool_failures", sessionId: SESSION, tool: "read", count: 3 })
		await current.harness.emit("agent_start", { type: "agent_start" }, current.ctx)
		await current.harness.emit("turn_start", { turnIndex: 0 }, current.ctx)
		vi.mocked(current.ctx.isIdle).mockReturnValue(true)
		await current.harness.emit("agent_settled", { aborted: false }, current.ctx)
		await flush()
		expect(current.deps.writeDraft).not.toHaveBeenCalled()
		current.dispose()
	})

	it("drops a waiting offer when the run was aborted", async () => {
		const current = make({ idle: false })
		await current.harness.emit("turn_start", { turnIndex: 0 }, current.ctx)
		await current.offer()
		await current.harness.emit("agent_settled", { aborted: true }, current.ctx)
		await flush()
		expect(current.deps.writeDraft).not.toHaveBeenCalled()
		current.dispose()
	})

	it("shows the highest-priority waiting offer first", async () => {
		const current = make({ idle: false })
		await current.harness.emit("turn_start", { turnIndex: 0 }, current.ctx)
		for (const offer of [
			{ kind: "tool_failures", sessionId: SESSION, tool: "read", count: 3 },
			modelOffer,
			{ kind: "crash", errorType: "TypeError", previousSessionId: "old" },
		] as ReportOffer[]) {
			// Listener delivery only queues while the run is active.
			current.deps.onOffer.mock.calls[0]?.[0](offer)
		}
		vi.mocked(current.ctx.isIdle).mockReturnValue(true)
		await current.harness.emit("agent_settled", { aborted: false }, current.ctx)
		await flush()
		expect(current.deps.writeDraft).toHaveBeenCalledExactlyOnceWith(
			"/tmp/report-drafts",
			expect.objectContaining({ kind: "crash", message: "Kimchi crashed in the previous session (TypeError)." }),
		)
		current.dispose()
	})

	it("allows one card per kind and three across recreated extensions", async () => {
		const first = make()
		await first.start()
		await first.offer()
		await first.offer() // Same kind is not offered twice in a session.
		expect(first.deps.writeDraft).toHaveBeenCalledTimes(1)
		await first.harness.emit("turn_start", { turnIndex: 1 }, first.ctx)
		await first.offer({ kind: "tool_failures", sessionId: SESSION, tool: "read", count: 3 })
		await first.harness.emit("turn_start", { turnIndex: 2 }, first.ctx)
		await first.offer({ kind: "crash", errorType: "TypeError", previousSessionId: "old" })
		expect(first.deps.writeDraft).toHaveBeenCalledTimes(3)
		first.dispose()

		const second = make()
		await second.start()
		await second.offer({ kind: "crash" })
		expect(second.deps.writeDraft).not.toHaveBeenCalled()
		second.dispose()
	})
})

describe("report card rendering", () => {
	it("renders every draft-message line as its own row", () => {
		const rows = renderReportCard("first line\nsecond line\nthird line", 120)
		expect(rows).toHaveLength(4)
		expect(rows[0]).toContain("first line")
		expect(rows[1]).toContain("second line")
		expect(rows[2]).toContain("third line")
		expect(rows[3]).toContain("Ctrl+N to review")
	})
})

describe("report card overlapping offers", () => {
	it("shows an offer queued during a visible card after that card is settled", async () => {
		const current = make()
		await current.start()
		await current.offer()
		await current.offer({ kind: "tool_failures", sessionId: SESSION, tool: "read", count: 3 })
		expect(current.deps.writeDraft).toHaveBeenCalledOnce()

		current.controller.settle("draft-1", "dismissed")
		await flush()
		await flush()
		expect(current.deps.writeDraft).toHaveBeenCalledTimes(2)
		expect(current.deps.writeDraft).toHaveBeenLastCalledWith(
			"/tmp/report-drafts",
			expect.objectContaining({ kind: "tool_failures" }),
		)
		current.dispose()
	})

	it("skips an already-used kind without dropping a later allowed offer", async () => {
		const current = make()
		await current.start()
		await current.offer()
		current.controller.settle("draft-1", "dismissed")
		const receive = current.deps.onOffer.mock.calls[0]?.[0]
		receive?.(modelOffer)
		receive?.({ kind: "tool_failures", sessionId: SESSION, tool: "read", count: 3 })
		await flush()
		await flush()
		expect(current.deps.writeDraft).toHaveBeenCalledTimes(2)
		expect(current.deps.writeDraft).toHaveBeenLastCalledWith(
			"/tmp/report-drafts",
			expect.objectContaining({ kind: "tool_failures" }),
		)
		current.dispose()
	})

	it("drops another session's offers at startup so they cannot shadow a new offer", async () => {
		const current = make()
		const receive = current.deps.onOffer.mock.calls[0]?.[0]
		receive?.(modelOffer)
		const nextCtx = createContext({
			isIdle: vi.fn(() => true),
			sessionManager: { getSessionId: () => NEXT_SESSION },
		})
		await current.harness.emit("session_start", { type: "session_start", reason: "startup" }, nextCtx)
		receive?.({ ...modelOffer, sessionId: NEXT_SESSION })
		await flush()
		await flush()
		expect(current.deps.writeDraft).toHaveBeenCalledExactlyOnceWith(
			"/tmp/report-drafts",
			expect.objectContaining({ sessionId: NEXT_SESSION, kind: "model_failure" }),
		)
		current.dispose()
	})

	it("keeps a crash offer across a new session start", async () => {
		const current = make()
		current.deps.onOffer.mock.calls[0]?.[0]({ kind: "crash", errorType: "TypeError" })
		const nextCtx = createContext({
			isIdle: vi.fn(() => true),
			sessionManager: { getSessionId: () => NEXT_SESSION },
		})
		await current.harness.emit("session_start", { type: "session_start", reason: "startup" }, nextCtx)
		await flush()
		expect(current.deps.writeDraft).toHaveBeenCalledExactlyOnceWith(
			"/tmp/report-drafts",
			expect.objectContaining({ sessionId: NEXT_SESSION, kind: "crash" }),
		)
		current.dispose()
	})

	it("serializes preparation, writes one draft and card, and records one card", async () => {
		let resolvePreparation: ((text: string) => void) | undefined
		const prepareNote = vi
			.fn<(text: string) => Promise<string>>()
			.mockImplementationOnce(
				() =>
					new Promise<string>((resolve) => {
						resolvePreparation = resolve
					}),
			)
			.mockImplementation(async (text: string) => text)
		const current = make({ prepareNote })
		await current.start()
		await current.offer()
		await current.offer({ kind: "tool_failures", sessionId: SESSION, tool: "read", count: 3 })
		expect(prepareNote).toHaveBeenCalledOnce()
		resolvePreparation?.("The checked model failure")
		await flush()
		await flush()
		expect(current.deps.writeDraft).toHaveBeenCalledOnce()
		expect(visibleCard(current.ctx)).toBe(true)
		expect(reportCardHistoryCountForTests(SESSION)).toBe(1)
		expect(prepareNote).toHaveBeenCalledOnce()
		current.dispose()
	})

	it("tries the waiting offer when the first preparation fails", async () => {
		let rejectPreparation: ((error: Error) => void) | undefined
		const prepareNote = vi
			.fn<(text: string) => Promise<string>>()
			.mockImplementationOnce(
				() =>
					new Promise<string>((_resolve, reject) => {
						rejectPreparation = reject
					}),
			)
			.mockImplementation(async (text: string) => text)
		const current = make({ prepareNote })
		await current.start()
		await current.offer()
		await current.offer({ kind: "tool_failures", sessionId: SESSION, tool: "read", count: 3 })
		expect(prepareNote).toHaveBeenCalledOnce()
		rejectPreparation?.(new Error("redactor unavailable"))
		await flush()
		await flush()
		expect(prepareNote).toHaveBeenCalledTimes(2)
		expect(current.deps.writeDraft).toHaveBeenCalledExactlyOnceWith(
			"/tmp/report-drafts",
			expect.objectContaining({ kind: "tool_failures" }),
		)
		expect(visibleCard(current.ctx)).toBe(true)
		expect(reportCardHistoryCountForTests(SESSION)).toBe(1)
		current.dispose()
	})
})

describe("report card key and actions", () => {
	it("claims Ctrl+N only while visible and passes it through to another raw-input owner", async () => {
		const current = make()
		await current.start()
		sendTerminalInput(current.ctx, CTRL_N)
		expect(current.deps.showPicker).not.toHaveBeenCalled()
		await current.offer()
		const release = claimRawInputCapture()
		sendTerminalInput(current.ctx, CTRL_N)
		expect(current.deps.showPicker).not.toHaveBeenCalled()
		release()
		sendTerminalInput(current.ctx, CTRL_N)
		await flush()
		expect(current.deps.showPicker).toHaveBeenCalledOnce()
		await current.harness.emit("turn_start", { turnIndex: 1 }, current.ctx)
		const calls = current.deps.showPicker.mock.calls.length
		sendTerminalInput(current.ctx, CTRL_N)
		expect(current.deps.showPicker).toHaveBeenCalledTimes(calls)
		current.dispose()
	})

	it.each([
		{ action: "review", startAt: "write" },
		{ action: "send", startAt: "check" },
	] as const)("opens the $startAt review for the $action card choice", async ({ action, startAt }) => {
		const current = make()
		current.deps.showPicker.mockResolvedValue(action)
		await current.start()
		await current.offer()
		sendTerminalInput(current.ctx, CTRL_N)
		await flush()
		await flush()
		expect(current.deps.showScreen).toHaveBeenCalledExactlyOnceWith(
			current.ctx,
			expect.objectContaining({
				source: "card",
				trigger: "model_failure",
				initialNote: "A model call failed and Kimchi gave up (bad_request, HTTP 400).",
				startAt,
			}),
		)
		expect(current.deps.deleteDraft).not.toHaveBeenCalled()
		expect(visibleCard(current.ctx)).toBe(true)
		current.dispose()
	})

	it("deletes on save and dismiss, but keeps an ignored draft and card", async () => {
		const saved = make({ screen: "saved" })
		saved.deps.showPicker.mockResolvedValue("review")
		await saved.start()
		await saved.offer()
		sendTerminalInput(saved.ctx, CTRL_N)
		await flush()
		await flush()
		expect(saved.deps.deleteDraft).toHaveBeenCalledWith("/tmp/report-drafts", "draft-1")
		saved.dispose()
		resetReportCardHistoryForTests()

		const dismissed = make()
		dismissed.deps.showPicker.mockResolvedValue("dismiss")
		await dismissed.start()
		await dismissed.offer()
		sendTerminalInput(dismissed.ctx, CTRL_N)
		await flush()
		await flush()
		expect(dismissed.deps.deleteDraft).toHaveBeenCalledWith("/tmp/report-drafts", "draft-1")
		dismissed.dispose()
	})
})

describe("report card draft settlement", () => {
	it("opens a card through a different command context in the same session only", async () => {
		const current = make()
		await current.start()
		await current.offer()
		const otherSession = createContext({
			sessionManager: { getSessionId: () => "00000000-0000-4000-8000-000000000002" },
		})
		expect(current.controller.openDraft(otherSession)).toBeUndefined()
		expect(visibleCard(current.ctx)).toBe(true)

		const commandCtx = createContext({ sessionManager: { getSessionId: () => SESSION } })
		expect(commandCtx).not.toBe(current.ctx)
		expect(current.controller.openDraft(commandCtx)?.id).toBe("draft-1")
		expect(visibleCard(current.ctx)).toBe(false)
		current.dispose()
	})

	it.each([
		"sent",
		"saved",
	] as const)("removes the card, draft, and Ctrl+N handler after the command is %s", async (result) => {
		const current = make()
		await current.start()
		await current.offer()
		const draft = current.controller.openDraft(current.ctx)
		expect(draft?.id).toBe("draft-1")
		expect(visibleCard(current.ctx)).toBe(false)
		current.controller.settle("draft-1", result)
		expect(current.deps.deleteDraft).toHaveBeenCalledExactlyOnceWith("/tmp/report-drafts", "draft-1")
		expect(visibleCard(current.ctx)).toBe(false)
		sendTerminalInput(current.ctx, CTRL_N)
		await flush()
		expect(current.deps.showPicker).not.toHaveBeenCalled()
		current.dispose()
	})

	it("restores the card and its key when the command is cancelled", async () => {
		const current = make()
		await current.start()
		await current.offer()
		const draft = current.controller.openDraft(current.ctx)
		current.controller.settle(draft?.id ?? "missing", "cancelled")
		expect(current.deps.deleteDraft).not.toHaveBeenCalled()
		expect(visibleCard(current.ctx)).toBe(true)
		sendTerminalInput(current.ctx, CTRL_N)
		await flush()
		expect(current.deps.showPicker).toHaveBeenCalledOnce()
		current.dispose()
	})
})
