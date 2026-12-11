import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import {
	type Component,
	getKeybindings,
	isKeyRelease,
	ProcessTerminal,
	stripTerminalSequences,
	TuiMainScreen,
} from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	createCommandContext as createBaseCommandContext,
	createContext,
	createToolContext,
	sendTerminalInput,
} from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { deliveryDeps, githubHandoffPrompt } from "./bug-report.js"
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

/** Mount the real inline component while keeping every external delivery mocked. */
function inlineFeedback(directory: string, sessionId = "inline-test") {
	const harness = createExtensionApi()
	const submitIssue = vi
		.spyOn(deliveryDeps, "submitIssue")
		.mockResolvedValue({ url: "https://github.com/getkimchi/kimchi/issues/4242" })
	vi.spyOn(deliveryDeps, "openUrl").mockResolvedValue(undefined)
	feedbackDraftsExtension(harness.api, { argv: [], directory })
	const ctx = createToolContext({ mode: "tui", sessionManager: { getSessionId: () => sessionId } as never })
	const tui = new TuiMainScreen(new ProcessTerminal())
	vi.spyOn(tui, "requestRender").mockImplementation(() => {})
	vi.spyOn(tui.terminal, "rows", "get").mockReturnValue(80)
	let overlay = false
	vi.spyOn(tui, "hasOverlay").mockImplementation(() => overlay)
	let component: Component | undefined
	let placement: string | undefined
	vi.mocked(ctx.ui.setWidget).mockImplementation((key, factory, options) => {
		if (key !== "feedback-inline-card") return
		placement = options?.placement
		if (!factory) {
			component = undefined
			return
		}
		if (typeof factory !== "function") throw new Error("Expected a feedback widget factory")
		component = factory(tui, ctx.ui.theme)
	})
	const store = createFeedbackDraftStore(directory)
	let sequence = 0
	return {
		harness,
		ctx,
		tui,
		store,
		submitIssue,
		setOverlay(value: boolean) {
			overlay = value
		},
		placement: () => placement,
		text(width = 80) {
			return stripTerminalSequences(component?.render(width).join("\n") ?? "")
		},
		inputResults(data: string) {
			const handlers = (ctx as unknown as { __terminalInputHandlers: Set<(input: string) => unknown> })
				.__terminalInputHandlers
			return [...handlers].map((handler) => handler(data))
		},
		async queue(title = `Issue ${++sequence}`, details = "Broken") {
			await harness
				.getRegisteredTool("draft_feedback")
				.execute(`call-${sequence}`, { title, area: "ui", details }, new AbortController().signal, undefined, ctx)
			await harness.emit("agent_settled", { aborted: false }, ctx)
			const draft = store.list().find((candidate) => candidate.title === title)
			if (!draft) throw new Error(`Missing queued draft: ${title}`)
			return draft
		},
	}
}

const compactText = (value: string) => value.replace(/\s+/g, "")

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

	it("mounts at most three real inline cards above the editor, then only a footer", async () => {
		const view = inlineFeedback(directory)
		for (let index = 1; index <= 4; index++) await view.queue(`Issue ${index}`)
		expect(view.ctx.ui.custom).not.toHaveBeenCalled()
		expect(view.placement()).toBe("aboveEditor")
		expect(view.text()).toContain("Issue 1")
		for (const title of ["Issue 1", "Issue 2", "Issue 3"]) {
			await vi.waitFor(() => expect(view.text()).toContain(title))
			sendTerminalInput(view.ctx, "0")
		}
		await vi.waitFor(() => expect(view.text()).toBe(""))
		expect(view.store.list()).toHaveLength(4)
		expect(vi.mocked(view.ctx.ui.setWidget).mock.calls.filter(([, factory]) => factory)).toHaveLength(3)
		// The footer reports all retained drafts; the limit is automatic cards, not local reports.
		expect(view.ctx.ui.setStatus).toHaveBeenLastCalledWith("feedback-drafts", "⚑ 4 feedback draft(s) · /feedback")
	})

	it("keeps the active draft through duplicate settlement, then advances on dismissal", async () => {
		const view = inlineFeedback(directory)
		await view.queue("Issue 1")
		await view.harness.emit("agent_settled", { aborted: false }, view.ctx)
		await view.queue("Issue 2")
		await view.harness.emit("agent_settled", { aborted: false }, view.ctx)
		expect(vi.mocked(view.ctx.ui.setWidget).mock.calls.filter(([, factory]) => factory)).toHaveLength(1)
		expect(view.text()).toContain("Issue 1")
		expect(view.inputResults("0")).toEqual([{ consume: true }])
		await vi.waitFor(() => expect(view.text()).toContain("Issue 2"))
		expect(view.store.list().map((draft) => draft.title)).toEqual(expect.arrayContaining(["Issue 1", "Issue 2"]))
	})

	it("redacts an externally restored title before automatic presentation", async () => {
		const view = inlineFeedback(directory)
		await view.harness
			.getRegisteredTool("draft_feedback")
			.execute(
				"external-restore",
				{ title: "Original safe title", area: "ui", details: "Broken" },
				new AbortController().signal,
				undefined,
				view.ctx,
			)
		const [draft] = view.store.list()
		writeFileSync(
			join(directory, `${draft.id}.json`),
			JSON.stringify({ ...draft, title: "person@example.com /private/photos/demo" }),
		)
		await view.harness.emit("agent_settled", { aborted: false }, view.ctx)
		await vi.waitFor(() => expect(view.text()).toContain("Feedback draft:"))
		expect(view.text()).not.toContain("person@example.com")
		expect(view.text()).not.toContain("/private/photos/demo")
		expect(view.text()).toContain("REDACTED")
	})

	it("keeps approval queued behind another submission without accepting duplicate confirmation", async () => {
		const first = inlineFeedback(directory, "first-submission")
		const second = inlineFeedback(directory, "second-submission")
		let rejectFirst: ((error: Error) => void) | undefined
		first.submitIssue.mockImplementationOnce(
			() =>
				new Promise<{ url: string }>((_resolve, reject) => {
					rejectFirst = reject
				}),
		)
		second.submitIssue.mockRejectedValueOnce(new Error("outcome unknown"))
		try {
			await first.queue("First report")
			sendTerminalInput(first.ctx, "2")
			await vi.waitFor(() => expect(first.text()).toContain("Review the exact report"))
			sendTerminalInput(first.ctx, "2")
			await vi.waitFor(() => expect(first.submitIssue).toHaveBeenCalledOnce())
			await second.queue("Second report")
			sendTerminalInput(second.ctx, "2")
			await vi.waitFor(() => expect(second.text()).toContain("Review the exact report"))
			const repaints = vi.mocked(second.ctx.ui.setWidget).mock.calls.length
			sendTerminalInput(second.ctx, "2")
			await vi.waitFor(() => {
				// Wait for submission preparation to render a distinct state before resolving the first request.
				expect(vi.mocked(second.ctx.ui.setWidget).mock.calls.length).toBeGreaterThan(repaints)
				expect(second.ctx.ui.setStatus).toHaveBeenCalledWith(
					"feedback-drafts",
					"Submitting feedback · local draft retained until GitHub confirms",
				)
			})
			sendTerminalInput(second.ctx, "2")
			rejectFirst?.(new Error("first outcome unknown"))
			await vi.waitFor(() => {
				expect(second.submitIssue).toHaveBeenCalledTimes(2)
				expect(vi.mocked(second.ctx.ui.notify).mock.calls.join(" ")).toContain("Submission outcome unknown")
			})
			await delay(50)
			expect(second.submitIssue).toHaveBeenCalledTimes(2)
			expect(second.store.list()).toHaveLength(2)
		} finally {
			// Never leave the module-scoped submission queue blocked after a failed assertion.
			rejectFirst?.(new Error("Release mocked submission during test cleanup"))
			await delay(0)
		}
	})

	it("cancels a dismissed queued approval, retains its draft, and clears the submitting state", async () => {
		const first = inlineFeedback(directory, "first-lock-holder")
		const second = inlineFeedback(directory, "dismissed-queued-approval")
		let rejectFirst: ((error: Error) => void) | undefined
		first.submitIssue.mockImplementationOnce(
			() =>
				new Promise<{ url: string }>((_resolve, reject) => {
					rejectFirst = reject
				}),
		)
		try {
			await first.queue("First report")
			sendTerminalInput(first.ctx, "2")
			await vi.waitFor(() => expect(first.text()).toContain("Review the exact report"))
			sendTerminalInput(first.ctx, "2")
			await vi.waitFor(() => expect(first.submitIssue).toHaveBeenCalledOnce())
			await second.queue("Dismiss this unsent report")
			sendTerminalInput(second.ctx, "2")
			await vi.waitFor(() => expect(second.text()).toContain("Review the exact report"))
			sendTerminalInput(second.ctx, "2")
			await vi.waitFor(() =>
				expect(second.ctx.ui.setStatus).toHaveBeenCalledWith(
					"feedback-drafts",
					"Submitting feedback · local draft retained until GitHub confirms",
				),
			)
			await second.queue("Next local report")
			sendTerminalInput(second.ctx, "0")
			// The shared store also contains the first session's retained report.
			expect(second.store.list()).toHaveLength(3)
			rejectFirst?.(new Error("first outcome unknown"))
			await vi.waitFor(() => {
				// The spy is shared across both contexts; only the first report may be submitted.
				expect(second.submitIssue).toHaveBeenCalledOnce()
				expect(second.text()).toContain("Next local report")
				// This footer counts this session's two pending drafts, not the other session's retained draft.
				expect(second.ctx.ui.setStatus).toHaveBeenLastCalledWith("feedback-drafts", "⚑ 2 feedback draft(s) · /feedback")
			})
			expect(second.store.list()).toHaveLength(3)
		} finally {
			// Never leave the module-scoped submission queue blocked after a failed assertion.
			rejectFirst?.(new Error("Release mocked submission during test cleanup"))
			await delay(0)
		}
	})

	it("requires two distinct live 2 presses for the exact previewed body", async () => {
		const view = inlineFeedback(directory)
		const draft = await view.queue()
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.text()).toContain("Review the exact report"))
		const body = githubHandoffPrompt(draft)
		expect(compactText(view.text())).toContain(compactText(body))
		expect(view.submitIssue).not.toHaveBeenCalled()
		const release = "\x1b[50;1:3u"
		expect(isKeyRelease(release)).toBe(true)
		sendTerminalInput(view.ctx, release)
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.submitIssue).toHaveBeenCalledOnce())
		expect(view.submitIssue).toHaveBeenCalledWith({ title: draft.title, body })
		sendTerminalInput(view.ctx, release)
		expect(view.submitIssue).toHaveBeenCalledOnce()
	})

	it.each([
		"22",
		"\x1b[200~22\x1b[201~",
	])("does not treat coalesced or pasted input %j as two approvals", async (data) => {
		const view = inlineFeedback(directory)
		await view.queue()
		sendTerminalInput(view.ctx, data)
		await delay(20)
		expect(view.submitIssue).not.toHaveBeenCalled()
		expect(view.text()).not.toContain("Review the exact report")
	})

	it("passes unrelated and overlay input through without automatic submission", async () => {
		const view = inlineFeedback(directory)
		const draft = await view.queue()
		view.setOverlay(true)
		for (const data of ["1", "2", "22", "0", "payload", draft.title]) {
			expect(view.inputResults(data)).toEqual([undefined])
		}
		view.setOverlay(false)
		expect(view.inputResults("ordinary typing")).toEqual([undefined])
		await delay(20)
		expect(view.ctx.ui.custom).not.toHaveBeenCalled()
		expect(view.submitIssue).not.toHaveBeenCalled()
		expect(view.store.list()).toHaveLength(1)
	})

	it("submits the same canonical draft after long-report scrolling and resize", async () => {
		const view = inlineFeedback(directory)
		const draft = await view.queue("Long report", "Details ".repeat(500))
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.text(40)).toContain("Review the exact report"))
		sendTerminalInput(view.ctx, "\x1b[F")
		view.text(20)
		view.text(120)
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.submitIssue).toHaveBeenCalledOnce())
		expect(view.submitIssue).toHaveBeenCalledWith({ title: draft.title, body: githubHandoffPrompt(draft) })
		expect(view.store.list()).toEqual([])
	})

	it.each([
		"reject",
		"timeout",
		"invalid",
	] as const)("retains and disarms an ambiguous %s submission", async (scenario) => {
		const view = inlineFeedback(directory)
		const secret = "private-transport-detail"
		if (scenario === "invalid") view.submitIssue.mockResolvedValue({ url: "not-an-issue-url" })
		else view.submitIssue.mockRejectedValue(new Error(scenario === "timeout" ? `timeout ${secret}` : secret))
		const draft = await view.queue()
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.text()).toContain("Review the exact report"))
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.ctx.ui.notify).toHaveBeenCalled())
		const messages = vi.mocked(view.ctx.ui.notify).mock.calls.flat().join(" ")
		expect(messages).toContain("Submission outcome unknown")
		expect(messages).not.toContain(secret)
		expect(view.store.list()).toEqual([draft])
		sendTerminalInput(view.ctx, "2")
		expect(view.submitIssue).toHaveBeenCalledOnce()
		expect(view.ctx.ui.notify).toHaveBeenLastCalledWith(
			"Submission outcome is unknown. Inspect GitHub and /feedback before sending again.",
			"warning",
		)
	})

	it("deduplicates in-flight input and removes only the confirmed draft", async () => {
		const view = inlineFeedback(directory)
		let resolve!: (value: { url: string }) => void
		view.submitIssue.mockReturnValue(new Promise((done) => (resolve = done)))
		const first = await view.queue("Issue 1")
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.text()).toContain("Review the exact report"))
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.submitIssue).toHaveBeenCalledOnce())
		sendTerminalInput(view.ctx, "2")
		await view.queue("Issue 2")
		sendTerminalInput(view.ctx, "2")
		expect(view.submitIssue).toHaveBeenCalledOnce()
		resolve({ url: "https://github.com/getkimchi/kimchi/issues/99" })
		await vi.waitFor(() => expect(view.store.list().map((draft) => draft.title)).toEqual(["Issue 2"]))
		expect(view.store.list()[0]?.id).not.toBe(first.id)
		expect(view.text()).toContain("Issue 2")
		expect(view.ctx.ui.notify).toHaveBeenCalledWith(
			"GitHub issue created: https://github.com/getkimchi/kimchi/issues/99",
			"info",
		)
	})

	it.each(["session_shutdown", "session_start"] as const)("ignores a late delivery result after %s", async (event) => {
		const view = inlineFeedback(directory)
		let resolve!: (value: { url: string }) => void
		view.submitIssue.mockReturnValue(new Promise((done) => (resolve = done)))
		await view.queue()
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.text()).toContain("Review the exact report"))
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.submitIssue).toHaveBeenCalledOnce())
		await view.harness.emit(event, {}, view.ctx)
		vi.mocked(view.ctx.ui.notify).mockClear()
		resolve({ url: "https://github.com/getkimchi/kimchi/issues/100" })
		await delay(30)
		expect(view.ctx.ui.notify).not.toHaveBeenCalled()
		expect(view.store.list()).toHaveLength(1)
		expect(view.text()).toBe("")
	})

	it("revalidates external changes instead of sending the stale preview", async () => {
		const view = inlineFeedback(directory)
		const draft = await view.queue()
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.text()).toContain("Review the exact report"))
		writeFileSync(
			join(directory, `${draft.id}.json`),
			JSON.stringify({ ...draft, title: "Externally changed", details: "New external details" }),
		)
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.ctx.ui.notify).toHaveBeenCalled())
		expect(view.submitIssue).not.toHaveBeenCalled()
		expect(view.text()).toContain("Externally changed")
		expect(view.store.list()[0]?.details).toBe("New external details")
	})

	it("cancels a second approval when the draft was externally deleted", async () => {
		const view = inlineFeedback(directory)
		const draft = await view.queue()
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.text()).toContain("Review the exact report"))
		rmSync(join(directory, `${draft.id}.json`))
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.ctx.ui.notify).toHaveBeenCalled())
		expect(view.submitIssue).not.toHaveBeenCalled()
		expect(view.store.list()).toEqual([])
	})

	it("resanitizes externally restored legacy secrets before direct submission", async () => {
		const view = inlineFeedback(directory)
		const draft = await view.queue()
		writeFileSync(
			join(directory, `${draft.id}.json`),
			JSON.stringify({
				...draft,
				title: "Contact person@example.com",
				details: "Token gho_123456789012345678901234567890123456",
			}),
		)
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.text()).toContain("Review the exact report"))
		expect(view.text()).not.toContain("person@example.com")
		sendTerminalInput(view.ctx, "2")
		await vi.waitFor(() => expect(view.submitIssue).toHaveBeenCalledOnce())
		const submission = view.submitIssue.mock.calls[0]?.[0]
		expect(JSON.stringify(submission)).not.toContain("person@example.com")
		expect(JSON.stringify(submission)).not.toContain("gho_123456789012345678901234567890123456")
		expect(view.text()).not.toContain("Token gho_")
	})

	it("opens only an explicit read-only dossier with 1", async () => {
		const view = inlineFeedback(directory)
		const draft = await view.queue()
		vi.mocked(view.ctx.ui.custom).mockResolvedValue(undefined as never)
		sendTerminalInput(view.ctx, "1")
		await vi.waitFor(() => expect(view.ctx.ui.custom).toHaveBeenCalledOnce())
		expect(vi.mocked(view.ctx.ui.custom).mock.calls[0]?.[1]).toMatchObject({ overlay: true })
		expect(view.submitIssue).not.toHaveBeenCalled()
		expect(view.store.list()).toEqual([draft])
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

describe("feedback inline card", () => {
	const draft: FeedbackDraft = {
		id: "00000000-0000-4000-8000-000000000000",
		createdAt: "2026-12-11T00:00:00.000Z",
		title: "Tool retries exceed the retry budget",
		area: "tools",
		details: "The exact report is available before submission.",
		source: "agent",
		environment: { version: "dev", os: "darwin arm64" },
	}
	const theme = createBaseCommandContext().ui.theme
	const card = (report = draft, rows = 20) => {
		const tui = { terminal: { rows }, requestRender: vi.fn() } as never
		const state = { draft: report, armed: false, scrollOffset: 0 }
		const done = vi.fn()
		return { state, done, component: createFeedbackCard(tui, theme, state, done) }
	}

	it("starts compact and shows the exact report only after 2", () => {
		const { component, done, state } = card()
		for (const width of [22, 72, 120]) {
			const lines = component.render(width).map(stripTerminalSequences)
			expect(lines.length).toBeLessThanOrEqual(5)
			expect(lines.join(" ")).toContain(draft.title)
			expect(lines.join("\n")).not.toContain(draft.details)
		}
		component.handleInput("2")
		expect(state.armed).toBe(true)
		expect(compactText(stripTerminalSequences(component.render(72).join("\n")))).toContain(
			compactText(githubHandoffPrompt(draft)),
		)
		expect(done).not.toHaveBeenCalled()
		component.handleInput("2")
		expect(done).toHaveBeenCalledExactlyOnceWith("send")
	})

	it("routes review, dismissal, and native key releases without sending", () => {
		for (const [key, expected] of [
			["1", "review"],
			["0", "dismiss"],
			["\u001b", "dismiss"],
		] as const) {
			const current = card()
			current.component.handleInput(key)
			expect(current.done).toHaveBeenCalledExactlyOnceWith(expected)
		}
		const current = card()
		current.component.handleInput("\x1b[50;1:3u")
		expect(current.state.armed).toBe(false)
		expect(current.done).not.toHaveBeenCalled()
	})

	it("bounds long-report scrolling and rendered width", () => {
		const current = card({ ...draft, details: "Long details ".repeat(300) }, 12)
		current.component.handleInput("2")
		current.component.handleInput("\x1b[F")
		expect(current.state.scrollOffset).toBeGreaterThan(0)
		current.component.handleInput("\x1b[H")
		expect(current.state.scrollOffset).toBe(0)
		current.component.handleInput("\x1b[B")
		expect(current.state.scrollOffset).toBe(1)
		for (const width of [1, 22, 72, 120]) {
			expect(current.component.render(width).every((line) => line.length >= 0)).toBe(true)
		}
	})
})
