import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { GateState } from "../../reporting/gate.js"
import type { ReportOffer } from "../../reporting/report-offers.js"
import type { SendResult } from "../../reporting/user-report.js"
import { createContext, sendTerminalInput } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { claimRawInputCapture } from "../shared-input.js"
import { registerReportCardController, resetReportCardHistoryForTests } from "./card-controller.js"
import type { PreparedReportDraft, ReportDraft } from "./drafts.js"
import type { ReportScreenResult } from "./screen.js"

const SESSION = "00000000-0000-4000-8000-000000000001"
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

function make(options: { gate?: GateState; idle?: boolean; screen?: ReportScreenResult } = {}) {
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
		prepareNote: vi.fn(async (text: string) => text),
		writeDraft: vi.fn(
			(_dir: string, prepared: PreparedReportDraft): ReportDraft => ({
				v: 1,
				id: `draft-${++draftNumber}`,
				at: "2026-01-01T00:00:00.000Z",
				...prepared,
			}),
		),
		deleteDraft: vi.fn(),
		collect: vi.fn(() => [{ key: "reason", label: "Model request", value: "bad_request" }]),
		send: vi.fn(async (): Promise<SendResult> => "sent"),
		showScreen: vi.fn(async () => options.screen ?? "cancelled"),
		screenOptions: {
			deps: {
				prepareNote: async (text: string) => text,
				collect: () => [],
				send: async () => "sent" as const,
				save: () => "/tmp/report.txt",
				gateState: () => "allowed" as const,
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
	const dispose = registerReportCardController(harness.api, deps)
	const start = async () => {
		await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
		await flush()
	}
	const offer = async (value: ReportOffer = modelOffer) => {
		listener?.(value)
		await flush()
	}
	return { harness, ctx, deps, dispose, start, offer }
}

beforeEach(() => {
	resetReportCardHistoryForTests()
	vision.open = false
})

afterEach(() => {
	vi.restoreAllMocks()
})

function visibleCard(ctx: ExtensionContext): boolean {
	return vi
		.mocked(ctx.ui.setWidget)
		.mock.calls.some(([key, content]) => key === "kimchi-report-card" && typeof content === "function")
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

	it("drops a waiting offer when the run was aborted", async () => {
		const current = make({ idle: false })
		await current.harness.emit("turn_start", { turnIndex: 0 }, current.ctx)
		await current.offer()
		await current.harness.emit("agent_settled", { aborted: true }, current.ctx)
		await flush()
		expect(current.deps.writeDraft).not.toHaveBeenCalled()
		current.dispose()
	})

	it("shows the highest-priority waiting offer and drops the rest", async () => {
		const current = make({ idle: false })
		await current.harness.emit("turn_start", { turnIndex: 0 }, current.ctx)
		for (const offer of [
			{ kind: "bad_rating", sessionId: SESSION },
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
		await first.offer({ kind: "bad_rating", sessionId: SESSION })
		expect(first.deps.writeDraft).toHaveBeenCalledTimes(3)
		first.dispose()

		const second = make()
		await second.start()
		await second.offer({ kind: "crash" })
		expect(second.deps.writeDraft).not.toHaveBeenCalled()
		second.dispose()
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

	it("sends exactly the shown prepared draft with card diagnostics", async () => {
		const current = make()
		current.deps.showPicker.mockResolvedValue("send")
		await current.start()
		await current.offer()
		sendTerminalInput(current.ctx, CTRL_N)
		await flush()
		await flush()
		expect(current.deps.send).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				source: "card",
				trigger: "model_failure",
				message: "A model call failed and Kimchi gave up (bad_request, HTTP 400).",
				diagnostics: [{ key: "reason", label: "Model request", value: "bad_request" }],
			}),
		)
		expect(current.deps.deleteDraft).toHaveBeenCalledWith("/tmp/report-drafts", "draft-1")
		current.dispose()
	})

	it("keeps the draft after a failed send", async () => {
		const current = make()
		current.deps.send.mockResolvedValue("failed")
		current.deps.showPicker.mockResolvedValue("send")
		await current.start()
		await current.offer()
		sendTerminalInput(current.ctx, CTRL_N)
		await flush()
		await flush()
		expect(current.deps.deleteDraft).not.toHaveBeenCalled()
		expect(current.ctx.ui.notify).toHaveBeenCalledWith(
			"The report could not be sent. Your draft is still here.",
			"warning",
		)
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
