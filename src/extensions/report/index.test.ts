import { beforeEach, describe, expect, it, vi } from "vitest"
import { buildUserReport } from "../../reporting/user-report.js"
import { createCommandContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import reportExtension from "./index.js"
import type { ReportScreenOptions } from "./screen.js"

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
const notes = vi.hoisted(() => ({
	prepare: vi.fn(async (text: string) => ({ message: text, truncated: false })),
}))
const processes = vi.hoisted(() => ({ execFile: vi.fn() }))
const conversation = vi.hoisted(() => ({
	build: vi.fn(async () => ({
		text: "",
		bytes: 0,
		entries: 0,
		leftOut: 0,
		tooOld: 0,
		redactions: 0,
		hasSystemPrompt: false,
		subagentTranscripts: 0,
	})),
	crashes: vi.fn(() => []),
}))

vi.mock("../../utils/no-terminal-process.js", () => ({ execFileNoTerminal: processes.execFile }))
vi.mock("../../reporting/user-report.js", async (importOriginal) => ({
	...(await importOriginal()),
	prepareNote: notes.prepare,
}))
vi.mock("./conversation.js", () => ({
	buildConversation: conversation.build,
	readSessionCrashes: conversation.crashes,
}))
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
	notes.prepare.mockClear()
	conversation.build.mockClear()
	conversation.crashes.mockClear()
	processes.execFile.mockReset()
	processes.execFile.mockImplementation((...args: unknown[]) => {
		const callback = args.at(-1) as (error: Error | null, stdout: string, stderr: string) => void
		callback(null, "Commit Author\n", "")
	})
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

	it("reads the git author once per report for both note and conversation preparation", async () => {
		const harness = createExtensionApi()
		reportExtension(harness.api)
		const ctx = createCommandContext({ cwd: "/repo" })
		const command = harness.getRegisteredCommand("report")
		await command.handler("first note", ctx)
		const options = (screen.show.mock.calls as unknown as Array<[unknown, ReportScreenOptions]>)[0]?.[1]
		if (!options) throw new Error("missing report screen options")
		await options.deps.prepareNote("first note", ctx)
		await options.deps.buildConversation(ctx, new AbortController().signal)
		expect(processes.execFile).toHaveBeenCalledExactlyOnceWith(
			"git",
			["config", "user.name"],
			{ cwd: "/repo", timeout: 1000 },
			expect.any(Function),
		)
		expect(notes.prepare).toHaveBeenCalledWith(
			"first note",
			undefined,
			expect.objectContaining({ gitUserName: "Commit Author" }),
		)
		expect(conversation.build).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ gitUserName: "Commit Author" }),
		)

		await command.handler("second note", ctx)
		const nextOptions = (screen.show.mock.calls as unknown as Array<[unknown, ReportScreenOptions]>)[1]?.[1]
		if (!nextOptions) throw new Error("missing next report screen options")
		await nextOptions.deps.prepareNote("second note", ctx)
		expect(processes.execFile).toHaveBeenCalledTimes(2)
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
