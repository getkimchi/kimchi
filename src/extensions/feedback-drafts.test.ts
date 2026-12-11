import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { getKeybindings, ProcessTerminal, stripTerminalSequences, TuiMainScreen } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	createCommandContext as createBaseCommandContext,
	createContext,
	createToolContext,
} from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { deliveryDeps } from "./bug-report.js"
import installFeedbackDraftsExtension, { createFeedbackDraftStore, type FeedbackDraft } from "./feedback-drafts.js"
import { createFeedbackCard } from "./feedback-review-panel.js"
import * as redaction from "./pii-redaction/redactor.js"

function feedbackDraftsExtension(...args: Parameters<typeof installFeedbackDraftsExtension>) {
	const [api, options] = args
	installFeedbackDraftsExtension(api, {
		io: { stdinIsTTY: true, stdoutIsTTY: true },
		...options,
	})
}

const environment = { version: "dev", os: "darwin arm64" }

/** Drive command-level actions through the real rendered dossier; native input is tested separately. */
function createCommandContext(): ReturnType<typeof createBaseCommandContext> {
	const ctx = createBaseCommandContext()
	const select = ctx.ui.select
	vi.mocked(ctx.ui.custom).mockImplementation(async (factory) => {
		const screen = new TuiMainScreen(new ProcessTerminal())
		vi.spyOn(screen, "requestRender").mockImplementation(() => {})
		vi.spyOn(screen.terminal, "rows", "get").mockReturnValue(80)
		const component = await factory(screen, ctx.ui.theme, getKeybindings() as Parameters<typeof factory>[2], vi.fn())
		const preview = component
			.render(60)
			.map((line) => stripTerminalSequences(line))
			.map((line) => (line.startsWith("│") ? line.slice(2, -1) : line))
			.join("\n")
		const selected = await select(preview, ["Review / edit", "Open GitHub issue", "Discard", "Keep"])
		const action =
			selected === "Review / edit"
				? "edit"
				: selected === "Open GitHub issue"
					? "github"
					: selected === "Discard"
						? "discard"
						: selected === "Keep"
							? "keep"
							: undefined
		return action as never
	})
	return ctx
}

function session(id: string) {
	return createContext({ sessionManager: { getSessionId: () => id } as never })
}

describe("feedback draft store", () => {
	let directory: string
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "kimchi-feedback-drafts-"))
	})
	afterEach(() => {
		vi.restoreAllMocks()
		rmSync(directory, { recursive: true, force: true })
	})

	it("redacts drafts and keeps only the ten newest", async () => {
		let time = Date.parse("2026-12-01T00:00:00.000Z")
		const store = createFeedbackDraftStore(directory, () => time++)
		for (let index = 0; index < 11; index++) {
			await store.create({ title: `Draft ${index}`, area: "tools", details: "Failure", source: "agent" }, environment)
		}
		const redacted = await store.create(
			{
				title: "Contact person@example.com",
				area: "tools",
				details: "Failure for person@example.com",
				source: "agent",
			},
			environment,
		)
		expect(redacted.title).not.toContain("person@example.com")
		expect(redacted.details).not.toContain("person@example.com")
		expect(store.list()).toHaveLength(10)
		expect(store.list().some((draft) => draft.title === "Draft 0")).toBe(false)
		expect(store.list().some((draft) => draft.id === redacted.id)).toBe(true)
		expect(readdirSync(directory).filter((file) => file.endsWith(".json"))).toHaveLength(10)
	})

	it("redacts and preserves evidence and second thoughts through edits", async () => {
		const store = createFeedbackDraftStore(directory)
		await store.create(
			{
				title: "MCP timeouts",
				area: "mcp",
				details: "The agent could not connect.",
				evidence: "Request failed for person@example.com",
				secondThoughts: "Retrying the same transport will not help.",
				source: "agent",
			},
			environment,
		)
		const stored = store.list()[0]
		expect(stored?.evidence).not.toContain("person@example.com")
		expect(stored?.secondThoughts).toBe("Retrying the same transport will not help.")
		if (!stored) throw new Error("Expected stored feedback draft")
		const updated = await store.update({ ...stored, title: "Edited title" })
		expect(updated.evidence).toBe(stored?.evidence)
		expect(updated.secondThoughts).toBe(stored?.secondThoughts)
		expect(store.list()[0]).toEqual(updated)
	})

	it("removes paths and request IDs before disk storage and the local GitHub handoff", async () => {
		const workspacePath = "/home/alice/project/file.ts"
		const exportPath = "C:/Users/alice/feedback.json"
		const requestId = "req-12345"
		const store = createFeedbackDraftStore(directory)
		const draft = await store.create(
			{
				title: "Preserve diagnostics",
				area: "tools",
				details:
					'Failed to read "/Users/Alice Smith/project/file.ts": permission denied; home ~alice/project/data.json',
				evidence: `Export ${exportPath}; source /Users/alice/Library/Application Support/Kimchi/session.json; escaped /Users/alice/My\\ Project/report.json; x-request-id: trace_abc123`,
				secondThoughts: "Review the local redacted report.",
				source: "agent",
			},
			environment,
		)
		// Simulate persisted metadata originating outside the typed interface.
		const untrustedDraft = {
			...draft,
			transcript: "private transcript",
			sessionFile: "/local/private/session.jsonl",
		}
		const updated = await store.update(untrustedDraft)
		const persisted = readFileSync(join(directory, `${draft.id}.json`), "utf8")
		for (const forbidden of [
			workspacePath,
			exportPath,
			requestId,
			"trace_abc123",
			"private transcript",
			"sessionFile",
			"Smith/project",
			"project/data.json",
			"Support/Kimchi",
			"My\\ Project",
		]) {
			expect(persisted).not.toContain(forbidden)
		}
		expect(persisted).toContain("[REDACTED_PATH]")
		expect(persisted).toContain("requestId=[REDACTED_REQUEST_ID]")
		expect(updated.details).toBe("Failed to read [REDACTED_PATH]: permission denied; home [REDACTED_PATH]")

		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const ctx = createCommandContext()
		const openUrl = vi.spyOn(deliveryDeps, "openUrl").mockResolvedValue(undefined)
		vi.mocked(ctx.ui.select)
			.mockResolvedValueOnce(`[tools] Preserve diagnostics · ${draft.id}`)
			.mockResolvedValueOnce("Open GitHub issue")
		vi.mocked(ctx.ui.confirm).mockResolvedValueOnce(true)
		await harness.getRegisteredCommand("feedback").handler("", ctx)
		const call = openUrl.mock.calls[0]
		if (!call) throw new Error("Expected an explicit GitHub handoff")
		const url = new URL(call[0])
		const payload = Array.from(url.searchParams.values()).join("\n")
		for (const forbidden of [workspacePath, exportPath, requestId, "trace_abc123", "private transcript"]) {
			expect(payload).not.toContain(forbidden)
		}
		expect(payload).toContain("Failed to read [REDACTED_PATH]")
		expect(payload).toContain("requestId=[REDACTED_REQUEST_ID]")
	})

	it("rejects malformed persisted fields and preserves valid legacy omissions", async () => {
		const store = createFeedbackDraftStore(directory)
		const draft = await store.create(
			{ title: "Schema", area: "tools", details: "Failure", source: "agent" },
			environment,
		)
		const path = join(directory, `${draft.id}.json`)
		const invalidDrafts: Record<string, unknown>[] = [
			{ ...draft, environment: null },
			{ ...draft, environment: { ...environment, model: 42 } },
			{ ...draft, evidence: 42 },
			{ ...draft, secondThoughts: [] },
			{ ...draft, title: "x".repeat(121) },
			{ ...draft, area: "x".repeat(41) },
			{ ...draft, details: "x".repeat(6001) },
			{ ...draft, trigger: { kind: "consecutive_tool_failures", toolNames: [42], failureCount: 3 } },
			{ ...draft, trigger: { kind: "consecutive_tool_failures", toolNames: ["read"], failureCount: -1 } },
			{ ...draft, trigger: { kind: "consecutive_tool_failures", toolNames: ["read"], failureCount: 1.5 } },
		]
		for (const invalid of [...invalidDrafts, null]) {
			writeFileSync(path, JSON.stringify(invalid))
			expect(store.list()).toEqual([])
			expect(readdirSync(directory)).not.toContain(`${draft.id}.json`)
		}
		writeFileSync(path, "not JSON")
		expect(store.list()).toEqual([])
		expect(readdirSync(directory)).not.toContain(`${draft.id}.json`)

		const legacy: Record<string, unknown> = { ...draft }
		legacy.trigger = undefined // JSON persistence omits this optional legacy field.
		writeFileSync(path, JSON.stringify(legacy))
		expect(store.list()).toEqual([
			{
				id: draft.id,
				createdAt: draft.createdAt,
				title: draft.title,
				area: draft.area,
				details: draft.details,
				source: draft.source,
				environment: draft.environment,
			},
		])
	})

	it("redacts restored legacy drafts before rendering and GitHub handoff", async () => {
		const store = createFeedbackDraftStore(directory)
		const draft = await store.create(
			{ title: "Schema", area: "tools", details: "Failure", source: "agent" },
			environment,
		)
		const path = join(directory, `${draft.id}.json`)
		const legacy: Record<string, unknown> = {
			...draft,
			title: 'See "/Users/Alice Smith/project/file.ts"',
			area: "Feedback /home/alice/ui",
			details: 'Review "/Users/Alice Smith/project/file.ts"',
			evidence: "Request ID: legacy_trace_913; /private/Kimchi/session.json",
			secondThoughts: 'Open "~alice/Library/Application Support/legacy-private-notes.jsonl"',
		}
		legacy.trigger = undefined // JSON persistence omits this optional legacy field.
		writeFileSync(path, JSON.stringify(legacy))

		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const ctx = createCommandContext()
		const openUrl = vi.spyOn(deliveryDeps, "openUrl").mockResolvedValue(undefined)
		vi.mocked(ctx.ui.select)
			.mockImplementationOnce((_message, options) => Promise.resolve(options[0]))
			.mockResolvedValueOnce("Open GitHub issue")
		vi.mocked(ctx.ui.confirm).mockResolvedValueOnce(true)
		await harness.getRegisteredCommand("feedback").handler("", ctx)

		const call = openUrl.mock.calls[0]
		if (!call) throw new Error("Expected an explicit GitHub handoff")
		const url = new URL(call[0])
		const payload = ["title", "description", "version", "os"].map((key) => url.searchParams.get(key) ?? "").join("\n")
		const rendered = JSON.stringify([vi.mocked(ctx.ui.select).mock.calls, vi.mocked(ctx.ui.confirm).mock.calls])
		const persisted = readFileSync(path, "utf8")
		for (const secret of [
			"Alice Smith",
			"project/file.ts",
			"legacy_trace_913",
			"legacy-private-notes.jsonl",
			"home/alice",
		]) {
			expect(rendered).not.toContain(secret)
			expect(persisted).not.toContain(secret)
			expect(payload).not.toContain(secret)
		}
		expect(rendered).toContain("[REDACTED_PATH]")
		expect(persisted).toContain("[REDACTED_PATH]")
		expect(payload).toContain("[REDACTED_PATH]")
		expect(payload).toContain("requestId=[REDACTED_REQUEST_ID]")
	})

	it("expires drafts after thirty days and removes malformed files", async () => {
		let time = Date.parse("2026-12-01T00:00:00.000Z")
		const store = createFeedbackDraftStore(directory, () => time)
		await store.create({ title: "Old", area: "tools", details: "Failure", source: "agent" }, environment)
		time += 31 * 24 * 60 * 60 * 1000
		expect(store.list()).toEqual([])
		expect(readdirSync(directory)).toEqual([])
	})

	it("propagates file read failures without deleting a valid draft", async () => {
		const store = createFeedbackDraftStore(directory)
		const draft = await store.create(
			{ title: "Preserve on I/O error", area: "tools", details: "Valid local report", source: "agent" },
			environment,
		)
		const interruptedStore = createFeedbackDraftStore(directory, Date.now, undefined, () => {
			throw new Error("EIO")
		})
		expect(() => interruptedStore.list()).toThrow("EIO")
		expect(store.list()).toEqual([draft])
	})

	it("fails closed when redaction cannot run", async () => {
		const redact = vi.spyOn(redaction, "redactObjectStringsStrict").mockRejectedValueOnce(new Error("redaction failed"))
		const store = createFeedbackDraftStore(directory)
		await expect(
			store.create({ title: "Secret", area: "tools", details: "person@example.com", source: "agent" }, environment),
		).rejects.toThrow("redaction failed")
		expect(store.list()).toEqual([])
		const draft = await store.create({ title: "Safe", area: "tools", details: "Failure", source: "agent" }, environment)
		redact.mockRejectedValueOnce(new Error("redaction failed"))
		await expect(store.update({ ...draft, details: "person@example.com" })).rejects.toThrow("redaction failed")
		expect(store.list()[0]).toEqual(draft)
	})

	it("does not evict an existing draft when the replacement write fails", async () => {
		let time = Date.parse("2026-12-01T00:00:00.000Z")
		const store = createFeedbackDraftStore(directory, () => time++)
		for (let index = 0; index < 10; index++) {
			await store.create({ title: `Draft ${index}`, area: "tools", details: "Failure", source: "agent" }, environment)
		}
		const before = readdirSync(directory).map((file) => [file, readFileSync(join(directory, file), "utf8")])
		const failing = createFeedbackDraftStore(directory, undefined, () => {
			throw new Error("injected storage failure")
		})
		await expect(
			failing.create({ title: "Replacement", area: "tools", details: "Failure", source: "agent" }, environment),
		).rejects.toThrow("injected storage failure")
		const after = readdirSync(directory).map((file) => [file, readFileSync(join(directory, file), "utf8")])
		expect(after).toEqual(before)
	})

	it("serializes concurrent stores without exceeding ten drafts", async () => {
		const stores = [createFeedbackDraftStore(directory), createFeedbackDraftStore(directory)]
		await Promise.all(
			Array.from({ length: 16 }, (_, index) =>
				stores[index % 2]?.create(
					{ title: `Draft ${index}`, area: "tools", details: "Failure", source: "agent" },
					environment,
				),
			),
		)
		expect(stores[0]?.list()).toHaveLength(10)
		expect(readdirSync(directory).filter((file) => file.endsWith(".json"))).toHaveLength(10)
		expect(readdirSync(directory)).not.toContain(".write-lock")
	})

	it("does not steal a fresh lock owned by a live process", async () => {
		const lockPath = join(directory, ".write-lock")
		writeFileSync(lockPath, JSON.stringify({ pid: process.pid, owner: "another-acquisition", at: Date.now() }))
		const store = createFeedbackDraftStore(directory)
		const creating = store.create({ title: "Waiting", area: "tools", details: "Failure", source: "agent" }, environment)
		await delay(50)
		expect(readdirSync(directory).filter((file) => file.endsWith(".json"))).toEqual([])
		expect(JSON.parse(readFileSync(lockPath, "utf8")).owner).toBe("another-acquisition")
		rmSync(lockPath)
		await creating
		expect(store.list()).toHaveLength(1)
	})

	it("recovers a truncated lock and an expired lock with a reused live PID", async () => {
		const lockPath = join(directory, ".write-lock")
		const store = createFeedbackDraftStore(directory)
		writeFileSync(lockPath, "{")
		await store.create({ title: "Recovered", area: "tools", details: "Failure", source: "agent" }, environment)
		expect(store.list()).toHaveLength(1)

		writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() - 16 * 60_000 }))
		await store.create({ title: "PID reused", area: "tools", details: "Failure", source: "agent" }, environment)
		expect(store.list()).toHaveLength(2)
		expect(readdirSync(directory)).not.toContain(".write-lock")
	})

	it("recovers a lock left by a dead process", async () => {
		writeFileSync(join(directory, ".write-lock"), JSON.stringify({ pid: 2_147_483_647, owner: "crashed" }))
		const store = createFeedbackDraftStore(directory)
		await store.create({ title: "Recovered", area: "tools", details: "Failure", source: "agent" }, environment)
		expect(store.list()).toHaveLength(1)
		expect(readdirSync(directory)).not.toContain(".write-lock")
	})

	it("never recreates a discarded draft through a concurrent update", async () => {
		const first = createFeedbackDraftStore(directory)
		const second = createFeedbackDraftStore(directory)
		const draft = await first.create(
			{ title: "Discard", area: "tools", details: "Failure", source: "agent" },
			environment,
		)
		const results = await Promise.allSettled([second.update(draft), first.discard(draft.id)])
		expect(results[1]?.status).toBe("fulfilled")
		expect(first.list()).toEqual([])
	})
})

describe("feedback drafts extension", () => {
	let directory: string
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "kimchi-feedback-drafts-"))
	})
	afterEach(() => {
		vi.restoreAllMocks()
		rmSync(directory, { recursive: true, force: true })
	})

	it.each([
		["--mode", "acp"],
		["--mode", "rpc"],
		["--mode", "json"],
		["--print"],
	])("does not register outside the interactive TUI: %s", (...argv) => {
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv, directory })
		expect(harness.getRegisteredTools()).toEqual([])
		expect(harness.getHandlers("tool_result")).toEqual([])
		expect(harness.registerCommand).not.toHaveBeenCalled()
	})

	it.each([
		{ stdinIsTTY: false, stdoutIsTTY: true },
		{ stdinIsTTY: true, stdoutIsTTY: false },
		{ stdinIsTTY: false, stdoutIsTTY: false },
	])("does not register without a terminal: %o", (io) => {
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], io, directory })
		expect(harness.getRegisteredTools()).toEqual([])
		expect(harness.getHandlers("tool_result")).toEqual([])
		expect(harness.registerCommand).not.toHaveBeenCalled()
	})

	it("registers draft, failure, and review controls for explicit terminal text mode", () => {
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: ["--mode", "text"], directory })
		expect(harness.getRegisteredTools().map((tool) => tool.name)).toEqual(["draft_feedback"])
		expect(harness.getHandlers("tool_result")).toHaveLength(1)
		expect(harness.getRegisteredCommand("feedback")).toBeDefined()
	})

	it("saves model-authored reports locally without submitting them", async () => {
		const harness = createExtensionApi()
		const openUrl = vi.spyOn(deliveryDeps, "openUrl")
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const tool = harness.getRegisteredTool("draft_feedback")
		await tool.execute(
			"call-1",
			{
				title: "MCP failed for person@example.com",
				area: "mcp",
				details: "Three requests failed",
				evidence: "Timeout while contacting person@example.com",
				secondThoughts: "Reauthentication is required before retrying.",
			},
			new AbortController().signal,
			undefined,
			createToolContext(),
		)
		const drafts = createFeedbackDraftStore(directory).list()
		expect(drafts).toHaveLength(1)
		expect(drafts[0]?.source).toBe("agent")
		expect(drafts[0]?.title).not.toContain("person@example.com")
		expect(drafts[0]?.evidence).not.toContain("person@example.com")
		expect(drafts[0]?.secondThoughts).toBe("Reauthentication is required before retrying.")
		expect(drafts[0]?.trigger).toEqual({ kind: "agent" })
		expect(openUrl).not.toHaveBeenCalled()
	})

	it("drafts once after three top-level failures and redacts error excerpts", async () => {
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const ctx = session("failures")
		const event = {
			toolName: "bash",
			isError: true,
			content: [{ type: "text", text: "request failed for person@example.com" }],
		}
		await harness.emit("tool_result", { ...event, parentToolCallId: "parent" }, ctx)
		await harness.emit("tool_result", event, ctx)
		await harness.emit("tool_result", event, ctx)
		expect(createFeedbackDraftStore(directory).list()).toEqual([])
		await harness.emit("tool_result", event, ctx)
		const drafts = createFeedbackDraftStore(directory).list()
		expect(drafts).toHaveLength(1)
		expect(drafts[0]?.title).toBe("Repeated bash tool failures")
		expect(drafts[0]?.details).not.toContain("person@example.com")
		expect(drafts[0]?.evidence).toContain("bash")
		expect(drafts[0]?.evidence).not.toContain("person@example.com")
		expect(drafts[0]?.trigger).toEqual({
			kind: "consecutive_tool_failures",
			toolNames: ["bash"],
			failureCount: 3,
		})
	})

	it.each([
		"Operation aborted",
		"Declined by user",
		"codemode is disabled in Kimchi resources. Enable codemode from /resources.",
	])("ignores and resets the failure streak for an intentional outcome: %s", async (content) => {
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const ctx = session("intentional-outcomes")
		const failure = { toolName: "bash", isError: true, content: [{ type: "text", text: "failed" }] }
		const intentional = { ...failure, content: [{ type: "text", text: content }] }
		await harness.emit("tool_result", failure, ctx)
		await harness.emit("tool_result", failure, ctx)
		for (let index = 0; index < 3; index++) await harness.emit("tool_result", intentional, ctx)
		await harness.emit("tool_result", failure, ctx)
		await harness.emit("tool_result", failure, ctx)
		expect(createFeedbackDraftStore(directory).list()).toEqual([])
	})

	it("classifies the complete result before limiting the stored evidence", async () => {
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const ctx = session("verbose-command-outcome")
		const result = {
			toolName: "bash",
			isError: true,
			content: [{ type: "text", text: `${"ordinary output\n".repeat(120)}Command exited with code 1` }],
		}
		for (let index = 0; index < 3; index++) {
			await harness.emit("tool_result", result, ctx)
		}
		expect(createFeedbackDraftStore(directory).list()).toEqual([])
	})

	it("resets on success and isolates failure streaks by session", async () => {
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const first = session("first")
		const second = session("second")
		const failure = { toolName: "read", isError: true, content: [{ type: "text", text: "failed" }] }
		await harness.emit("tool_result", failure, first)
		await harness.emit("tool_result", failure, second)
		await harness.emit("tool_result", { ...failure, isError: false }, first)
		await harness.emit("tool_result", failure, first)
		await harness.emit("tool_result", failure, second)
		await harness.emit("tool_result", failure, first)
		expect(createFeedbackDraftStore(directory).list()).toEqual([])
		await harness.emit("tool_result", failure, second)
		expect(createFeedbackDraftStore(directory).list()).toHaveLength(1)
	})

	it("resets the failure streak after a draft_feedback result", async () => {
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const ctx = session("manual-reset")
		const failure = { toolName: "bash", isError: true, content: [{ type: "text", text: "failed" }] }
		await harness.emit("tool_result", failure, ctx)
		await harness.emit("tool_result", failure, ctx)
		await harness.emit("tool_result", { toolName: "draft_feedback", isError: false, content: [] }, ctx)
		await harness.emit("tool_result", failure, ctx)
		expect(createFeedbackDraftStore(directory).list()).toEqual([])
	})

	it("shows at most three approval cards, then only a footer counter", async () => {
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const tool = harness.getRegisteredTool("draft_feedback")
		const ctx = createToolContext({ mode: "tui" })
		vi.mocked(ctx.ui.custom).mockResolvedValue(undefined as never)
		for (let index = 0; index < 4; index++) {
			await tool.execute(
				`call-${index}`,
				{ title: `Issue ${index}`, area: "ui", details: "Broken" },
				new AbortController().signal,
				undefined,
				ctx,
			)
			await harness.emit("agent_settled", { aborted: false }, ctx)
		}
		expect(ctx.ui.custom).toHaveBeenCalledTimes(3)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(ctx.ui.setStatus).toHaveBeenCalledWith("feedback-drafts", "⚑ 1 feedback draft(s) · /feedback")
	})

	it("presents the next draft when a second settlement arrives during an open card", async () => {
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const tool = harness.getRegisteredTool("draft_feedback")
		const ctx = createToolContext({ mode: "tui" })
		let closeFirst: (() => void) | undefined
		const firstCard = new Promise<void>((resolve) => {
			closeFirst = resolve
		})
		vi.mocked(ctx.ui.custom)
			.mockReturnValueOnce(firstCard as never)
			.mockResolvedValueOnce(undefined as never)
		const queue = (index: number) =>
			tool.execute(
				`call-${index}`,
				{ title: `Issue ${index}`, area: "ui", details: "Broken" },
				new AbortController().signal,
				undefined,
				ctx,
			)
		await queue(1)
		const settling = harness.emit("agent_settled", { aborted: false }, ctx)
		await vi.waitFor(() => expect(ctx.ui.custom).toHaveBeenCalledTimes(1))
		await queue(2)
		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(ctx.ui.custom).toHaveBeenCalledTimes(1)
		closeFirst?.()
		await settling
		expect(ctx.ui.custom).toHaveBeenCalledTimes(2)
		const drafts = createFeedbackDraftStore(directory).list()
		expect(drafts).toHaveLength(2)
		expect(drafts.map((draft) => draft.title)).toEqual(expect.arrayContaining(["Issue 1", "Issue 2"]))
	})

	it("discards a reviewed draft only after confirmation", async () => {
		const store = createFeedbackDraftStore(directory)
		const draft = await store.create(
			{ title: "Broken UI", area: "ui", details: "Failure", source: "agent" },
			environment,
		)
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const ctx = createCommandContext()
		vi.mocked(ctx.ui.select).mockResolvedValueOnce(`[ui] Broken UI · ${draft.id}`).mockResolvedValueOnce("Discard")
		vi.mocked(ctx.ui.confirm).mockResolvedValueOnce(true)
		await harness.getRegisteredCommand("feedback").handler("", ctx)
		expect(vi.mocked(ctx.ui.select).mock.calls[1]?.[0]).toContain("Failure")
		expect(vi.mocked(ctx.ui.select).mock.calls[1]?.[0]).toContain("ui · Agent draft")
		expect(store.list()).toEqual([])
		expect(draft.title).toBe("Broken UI")
	})

	it("selects the correct draft when titles and areas are identical", async () => {
		let time = Date.parse("2026-12-01T00:00:00.000Z")
		const store = createFeedbackDraftStore(directory, () => time++)
		const old = await store.create(
			{ title: "Repeated error", area: "bash", details: "Old", source: "failures" },
			environment,
		)
		const latest = await store.create(
			{ title: "Repeated error", area: "bash", details: "New", source: "failures" },
			environment,
		)
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const ctx = createCommandContext()
		vi.mocked(ctx.ui.select).mockResolvedValueOnce(`[bash] Repeated error · ${old.id}`).mockResolvedValueOnce("Discard")
		vi.mocked(ctx.ui.confirm).mockResolvedValueOnce(true)
		await harness.getRegisteredCommand("feedback").handler("", ctx)
		expect(store.list().map((draft) => draft.id)).toEqual([latest.id])
	})

	it("edits locally and opens a bounded GitHub draft without transcript or cwd", async () => {
		const store = createFeedbackDraftStore(directory)
		const original = await store.create(
			{
				title: "Broken UI",
				area: "ui",
				details: "Failure",
				evidence: "The editor lost focus.",
				secondThoughts: "This only happens after a resize.",
				source: "agent",
			},
			environment,
		)
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const ctx = createCommandContext()
		const openUrl = vi.spyOn(deliveryDeps, "openUrl").mockResolvedValue(undefined as never)
		vi.mocked(ctx.ui.select)
			.mockResolvedValueOnce(`[ui] Broken UI · ${original.id}`)
			.mockResolvedValueOnce("Review / edit")
			.mockResolvedValueOnce("Open GitHub issue")
		vi.mocked(ctx.ui.editor)
			.mockResolvedValueOnce("Edited title")
			.mockResolvedValueOnce("tools")
			.mockResolvedValueOnce("Edited details")
			.mockResolvedValueOnce("Edited evidence for person@example.com")
			.mockResolvedValueOnce("Edited second thoughts")
		vi.mocked(ctx.ui.confirm).mockResolvedValueOnce(true)
		await harness.getRegisteredCommand("feedback").handler("", ctx)
		expect(store.list()[0]?.title).toBe("Edited title")
		expect(openUrl).toHaveBeenCalledOnce()
		const url = new URL(vi.mocked(openUrl).mock.calls[0]?.[0] ?? "")
		expect(url.searchParams.get("title")).toBe("Edited title")
		expect(url.searchParams.get("description")).toContain("Edited details")
		expect(url.searchParams.get("description")).toContain("Edited evidence")
		expect(url.searchParams.get("description")).toContain("Edited second thoughts")
		expect(url.searchParams.get("description")).not.toContain("person@example.com")
		expect(store.list()[0]?.evidence).not.toContain("person@example.com")
		expect(store.list()[0]?.secondThoughts).toBe("Edited second thoughts")
		const confirmation = vi.mocked(ctx.ui.confirm).mock.calls[0]
		expect(confirmation?.[1]).toContain("Edited evidence")
		expect(confirmation?.[1]).toContain("Edited second thoughts")
		expect(url.searchParams.has("session-file")).toBe(false)
		expect(url.searchParams.has("json-event-stream")).toBe(false)
		expect(url.searchParams.toString()).not.toContain("%2Fcwd")
	})

	it.each([
		["title", 1],
		["area", 2],
		["details", 3],
		["evidence", 4],
		["second thoughts", 5],
	])("cancelling the %s editor saves no earlier edits", async (_field, editorsBeforeCancel) => {
		const store = createFeedbackDraftStore(directory)
		const draft = await store.create(
			{
				title: "Keep original",
				area: "ui",
				details: "Original details",
				evidence: "Original evidence",
				secondThoughts: "Original caveat",
				source: "agent",
			},
			environment,
		)
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const ctx = createCommandContext()
		vi.mocked(ctx.ui.select)
			.mockResolvedValueOnce(`[ui] Keep original · ${draft.id}`)
			.mockResolvedValueOnce("Review / edit")
		for (let index = 1; index < editorsBeforeCancel; index++) {
			vi.mocked(ctx.ui.editor).mockResolvedValueOnce(`Unsaved edit ${index}`)
		}
		vi.mocked(ctx.ui.editor).mockResolvedValueOnce(undefined)
		await harness.getRegisteredCommand("feedback").handler("", ctx)
		expect(ctx.ui.editor).toHaveBeenCalledTimes(editorsBeforeCancel)
		expect(store.list()[0]).toEqual(draft)
	})

	it("shows the complete local report before an approved GitHub handoff", async () => {
		const details = `Details ${"a".repeat(1400)} DETAILS_END`
		const evidence = `Evidence ${"b".repeat(1400)} EVIDENCE_END`
		const secondThoughts = "SECOND_THOUGHTS_END"
		const store = createFeedbackDraftStore(directory)
		const draft = await store.create(
			{ title: "Long report", area: "ui", details, evidence, secondThoughts, source: "agent" },
			environment,
		)
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const ctx = createCommandContext()
		const openUrl = vi.spyOn(deliveryDeps, "openUrl").mockResolvedValue(undefined as never)
		vi.mocked(ctx.ui.select)
			.mockResolvedValueOnce(`[ui] Long report · ${draft.id}`)
			.mockResolvedValueOnce("Open GitHub issue")
		vi.mocked(ctx.ui.confirm).mockResolvedValueOnce(true)
		await harness.getRegisteredCommand("feedback").handler("", ctx)
		for (const call of [vi.mocked(ctx.ui.select).mock.calls[1]?.[0], vi.mocked(ctx.ui.confirm).mock.calls[0]?.[1]]) {
			const normalized = call?.replace(/\s+/g, "")
			expect(normalized).toContain(details.replace(/\s+/g, ""))
			expect(normalized).toContain(evidence.replace(/\s+/g, ""))
			expect(normalized).toContain(secondThoughts.replace(/\s+/g, ""))
		}
		expect(openUrl).toHaveBeenCalledOnce()
	})

	it("keeps the draft local when GitHub handoff is declined", async () => {
		const store = createFeedbackDraftStore(directory)
		const draft = await store.create(
			{ title: "Keep private", area: "ui", details: "Failure", source: "agent" },
			environment,
		)
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const ctx = createCommandContext()
		const openUrl = vi.spyOn(deliveryDeps, "openUrl")
		vi.mocked(ctx.ui.select)
			.mockResolvedValueOnce(`[ui] Keep private · ${draft.id}`)
			.mockResolvedValueOnce("Open GitHub issue")
		vi.mocked(ctx.ui.confirm).mockResolvedValueOnce(false)
		await harness.getRegisteredCommand("feedback").handler("", ctx)
		expect(openUrl).not.toHaveBeenCalled()
		expect(store.list()[0]).toEqual(draft)
	})

	it("retains an oversized Unicode report locally instead of opening a huge URL", async () => {
		const store = createFeedbackDraftStore(directory)
		const draft = await store.create(
			{ title: "Broken UI", area: "ui", details: "界".repeat(6000), source: "agent" },
			environment,
		)
		const harness = createExtensionApi()
		feedbackDraftsExtension(harness.api, { argv: [], directory })
		const ctx = createCommandContext()
		const openUrl = vi.spyOn(deliveryDeps, "openUrl").mockResolvedValue(undefined as never)
		vi.mocked(ctx.ui.select)
			.mockResolvedValueOnce(`[ui] Broken UI · ${draft.id}`)
			.mockResolvedValueOnce("Open GitHub issue")
		vi.mocked(ctx.ui.confirm).mockResolvedValueOnce(true)
		await harness.getRegisteredCommand("feedback").handler("", ctx)
		expect(openUrl).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("too long"), "error")
		expect(store.list()).toHaveLength(1)
	})
})

describe("feedback approval card", () => {
	const draft: FeedbackDraft = {
		id: "00000000-0000-4000-8000-000000000000",
		createdAt: "2026-12-11T00:00:00.000Z",
		title: "Tool retries exceed the retry budget",
		area: "tools",
		details: "The full report is not shown until Review / edit.",
		source: "agent",
		environment: { version: "dev", os: "darwin arm64" },
	}
	const theme = createBaseCommandContext().ui.theme

	it("keeps a prompt-sized frame and requires two explicit GitHub handoffs", () => {
		const done = vi.fn()
		const card = createFeedbackCard(theme, draft, done)
		for (const width of [22, 72, 120]) {
			const lines = card.render(width).map((line) => stripTerminalSequences(line))
			expect(lines.length).toBeLessThanOrEqual(12)
			expect(lines.join(" ").replace(/\s+/g, " ")).toContain("Send feedback? Tool retries exceed the retry budget")
			expect(lines.join("\n")).not.toContain(draft.details)
		}
		card.handleInput("2")
		expect(done).not.toHaveBeenCalled()
		card.handleInput("2")
		expect(done).toHaveBeenCalledExactlyOnceWith("github")
	})

	it("opens review with 1 and dismisses with 0 or Escape", () => {
		for (const [key, expected] of [
			["1", "edit"],
			["0", undefined],
			["\u001b", undefined],
		] as const) {
			const done = vi.fn()
			createFeedbackCard(theme, draft, done).handleInput(key)
			expect(done).toHaveBeenCalledExactlyOnceWith(expected)
		}
	})

	it("supports native arrow and Enter key handling", () => {
		const done = vi.fn()
		const card = createFeedbackCard(theme, draft, done)
		card.handleInput("\u001b[B")
		card.handleInput("\r")
		expect(done).not.toHaveBeenCalled()
		card.handleInput("\r")
		expect(done).toHaveBeenCalledExactlyOnceWith("github")
	})
})
