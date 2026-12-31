import { beforeEach, describe, expect, it, vi } from "vitest"
import { buildUserReport } from "../../reporting/user-report.js"
import { createCommandContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import reportExtension from "./index.js"

const state = vi.hoisted(() => ({ configured: true, subagent: false }))
const screen = vi.hoisted(() => ({
	show: vi.fn(async (): Promise<"sent" | "saved" | "cancelled"> => "cancelled"),
}))
const cards = vi.hoisted(() => ({
	register: vi.fn(),
	tools: vi.fn(),
	dispose: vi.fn(),
	openDraft: vi.fn(),
	settle: vi.fn(),
}))
const drafts = vi.hoisted(() => ({
	find: vi.fn(),
	remove: vi.fn(),
	write: vi.fn(),
}))
const persistence = vi.hoisted(() => ({ save: vi.fn(() => "/tmp/kimchi-report.txt") }))

vi.mock("../../reporting/report.js", () => ({
	isReportingConfigured: () => state.configured,
	sendUserReport: vi.fn(),
	userReportGateState: () => "allowed",
	reportingGateState: () => "allowed",
	onFirstIssue: () => () => {},
}))
vi.mock("../prompt-construction/prompt-enrichment.js", () => ({
	isSubagent: () => state.subagent,
}))
vi.mock("./screen.js", () => ({
	showReportScreen: screen.show,
	UNCHECKED_SAVE_WARNING: "Not checked for secrets. Read it before sharing.",
}))
vi.mock("../../reporting/save-report.js", () => ({ saveReport: persistence.save }))
vi.mock("./card-controller.js", () => ({ registerReportCardController: cards.register }))
vi.mock("./tool-failures.js", () => ({ registerToolFailureOffers: cards.tools }))
vi.mock("./drafts.js", () => ({
	findReportDraft: drafts.find,
	deleteReportDraft: drafts.remove,
	writeReportDraft: drafts.write,
}))

beforeEach(() => {
	state.configured = true
	state.subagent = false
	screen.show.mockClear()
	screen.show.mockResolvedValue("cancelled")
	cards.register.mockClear()
	cards.register.mockReturnValue({ dispose: cards.dispose, openDraft: cards.openDraft, settle: cards.settle })
	cards.tools.mockClear()
	cards.openDraft.mockReset()
	cards.settle.mockClear()
	drafts.find.mockReset()
	drafts.remove.mockClear()
	persistence.save.mockClear()
})

describe("reportExtension", () => {
	it("registers nothing in an unconfigured build", () => {
		state.configured = false
		const harness = createExtensionApi()
		reportExtension(harness.api)
		expect(harness.registerCommand).not.toHaveBeenCalled()
	})

	it("registers nothing for a subagent", () => {
		state.subagent = true
		const harness = createExtensionApi()
		reportExtension(harness.api)
		expect(harness.registerCommand).not.toHaveBeenCalled()
	})

	it("opens the screen with command text and does not wait for agent idle", async () => {
		const harness = createExtensionApi()
		reportExtension(harness.api)
		const ctx = createCommandContext()
		await harness.getRegisteredCommand("report").handler("The command failed", ctx)
		expect(ctx.waitForIdle).not.toHaveBeenCalled()
		expect(ctx.abort).not.toHaveBeenCalled()
		expect(screen.show).toHaveBeenCalledWith(
			ctx,
			expect.objectContaining({ initialNote: "The command failed", source: "command" }),
		)
		expect(cards.openDraft).not.toHaveBeenCalled()
		expect(cards.settle).not.toHaveBeenCalled()
	})

	it("starts from the unsent same-session draft and settles it after saving", async () => {
		drafts.find.mockReturnValue({ id: "draft-id", message: "Saved draft" })
		screen.show.mockResolvedValue("saved")
		const harness = createExtensionApi()
		reportExtension(harness.api)
		const ctx = createCommandContext()
		await harness.getRegisteredCommand("report").handler("", ctx)
		expect(drafts.find).toHaveBeenCalledWith(expect.stringContaining("report-drafts"), "test-session")
		expect(screen.show).toHaveBeenCalledWith(ctx, expect.objectContaining({ initialNote: "Saved draft" }))
		expect(cards.settle).toHaveBeenCalledExactlyOnceWith("draft-id", "saved")
	})

	it("opens a visible card draft through the controller instead of reading a second draft", async () => {
		cards.openDraft.mockReturnValue({
			id: "card-draft",
			message: "Card draft",
			kind: "model_failure",
			previousSessionId: "previous-session",
		})
		screen.show.mockResolvedValue("sent")
		const harness = createExtensionApi()
		reportExtension(harness.api)
		const ctx = createCommandContext()
		await harness.getRegisteredCommand("report").handler("", ctx)
		expect(cards.openDraft).toHaveBeenCalledExactlyOnceWith(ctx)
		expect(drafts.find).not.toHaveBeenCalled()
		expect(screen.show).toHaveBeenCalledWith(
			ctx,
			expect.objectContaining({
				initialNote: "Card draft",
				trigger: "model_failure",
				previousSessionId: "previous-session",
			}),
		)
		expect(cards.settle).toHaveBeenCalledExactlyOnceWith("card-draft", "sent")
	})

	it("passes the note-only flag for an unchecked save", () => {
		const harness = createExtensionApi()
		reportExtension(harness.api)
		const controllerDeps = cards.register.mock.calls[0]?.[1]
		const report = buildUserReport({ source: "command", message: "note as typed", diagnostics: [] })
		controllerDeps.screenOptions.deps.save(report, true)
		expect(persistence.save).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("reports"),
			report,
			["Not checked for secrets. Read it before sharing."],
			true,
		)
	})

	it("does nothing outside the TUI", async () => {
		const harness = createExtensionApi()
		reportExtension(harness.api)
		const ctx = createCommandContext({ mode: "rpc" })
		await harness.getRegisteredCommand("report").handler("note", ctx)
		expect(screen.show).not.toHaveBeenCalled()
	})
})
