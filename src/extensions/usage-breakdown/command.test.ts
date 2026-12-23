import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { KIMCHI_PROVIDER_ID } from "../../kimchi-provider.js"
import { createCommandContext, createToolContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { testTheme } from "../__mocks__/theme.js"
import { isReadOnlyTool } from "../permissions/taxonomy.js"
import type { UsageBreakdownEntry } from "./attribution.js"
import usageCommandExtension, { errorText } from "./command.js"
import { resetPriceCacheForTests } from "./prices.js"

const temporaryDirectories: string[] = []

beforeEach(() => {
	resetPriceCacheForTests()
})

afterEach(async () => {
	vi.unstubAllGlobals()
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

const entry: UsageBreakdownEntry = {
	schemaVersion: 1,
	model: "test-model",
	provider: "test",
	timestamp: 1,
	stopReason: "stop",
	usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
	measured: true,
	charsPerToken: 4,
	input: [{ category: "systemPrompt", chars: 40, input: 10 }],
	output: [{ kind: "text", chars: 20, tokens: 5 }],
}

function setup(overrides?: Parameters<typeof createCommandContext>[0]) {
	const apiDouble = createExtensionApi()
	const { api, getRegisteredCommand, getRegisteredTool } = apiDouble
	usageCommandExtension(api)
	const contextOverrides: Parameters<typeof createCommandContext>[0] = {
		sessionManager: {
			getEntries: () => [
				{ id: "entry-1", parentId: null, timestamp: "1", type: "custom", customType: "usage_breakdown", data: entry },
			],
			getBranch: () => [
				{ id: "entry-1", parentId: null, timestamp: "1", type: "custom", customType: "usage_breakdown", data: entry },
			],
		},
		model: { id: "test-model", contextWindow: 1000 },
		getContextUsage: () => ({ tokens: 15, contextWindow: 1000 }),
		...overrides,
	}
	const ctx = createCommandContext(contextOverrides)
	const command = getRegisteredCommand("usage")
	const tool = getRegisteredTool("get_usage_report")
	const toolCtx = createToolContext(contextOverrides)
	return {
		ctx,
		command,
		api: apiDouble,
		run: (args = "", context: ExtensionCommandContext = ctx) => command.handler(args, context),
		runTool: (signal?: AbortSignal) => tool.execute("test-call-id", {}, signal, undefined, toolCtx),
	}
}

const fixableEntry: UsageBreakdownEntry = {
	...entry,
	usage: { input: 10_000, output: 5, cacheRead: 0, cacheWrite: 0 },
	input: [{ category: "rules", name: "projectGuidelines", chars: 40_000, input: 10_000 }],
}

function setupWithEntry(
	data: UsageBreakdownEntry,
	overrides?: Parameters<typeof createCommandContext>[0],
): ReturnType<typeof setup> {
	const wrapped = {
		id: "entry-1",
		parentId: null,
		timestamp: "1",
		type: "custom" as const,
		customType: "usage_breakdown" as const,
		data,
	}
	return setup({
		sessionManager: { getEntries: () => [wrapped], getBranch: () => [wrapped] },
		...overrides,
	})
}

function customPanelKey(key: string): ExtensionUIContext["custom"] {
	return (factory) =>
		new Promise((resolve, reject) => {
			void Promise.resolve(factory(undefined as never, testTheme, undefined as never, resolve)).then((component) => {
				component.handleInput?.(key)
			}, reject)
		})
}

function priceListResponse(): Response {
	return new Response(
		JSON.stringify({
			object: "list",
			data: [
				{
					id: "test-model",
					pricing: { currency: "USD", unit: "token", input: "0.001", output: "0.002", cached_input: "0.0005" },
				},
			],
		}),
		{ status: 200, headers: { "Content-Type": "application/json" } },
	)
}

function toolResultText(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
	return result.content.map((block) => block.text ?? "").join("\n")
}

describe("usage report tool", () => {
	it("registers get_usage_report with no required parameters", () => {
		const { api } = setup()
		const tool = api.getRegisteredTool("get_usage_report")

		expect(tool.name).toBe("get_usage_report")
		expect(tool.label).toBe("Usage report")
		expect(tool.parameters).toMatchObject({ type: "object", properties: {} })
		expect(tool.parameters).not.toHaveProperty("required")
	})

	it("registers a tool name classified as read-only", () => {
		const { api } = setup()
		const tool = api.getRegisteredTool("get_usage_report")

		expect(isReadOnlyTool(tool.name)).toBe(true)
	})

	it("returns the detailed report without terminal styling or the interactive fix hint", async () => {
		const { runTool } = setupWithEntry(fixableEntry)

		const result = await runTool()
		const text = toolResultText(result)

		expect(text).toContain("Estimated tokens by category")
		expect(text).toContain("Session so far: 1 model call")
		expect(text).not.toContain("\x1b")
		expect(text).not.toContain("/usage fix")
		expect(result.details).toBeNull()
	})

	it("returns the cancellation text when the signal aborts during loading", async () => {
		const controller = new AbortController()
		const fetchMock = vi.fn<typeof fetch>((_input, init) => {
			controller.abort()
			return Promise.reject(init?.signal?.reason)
		})
		vi.stubGlobal("fetch", fetchMock)
		const { runTool } = setup({
			model: {
				id: "test-model",
				provider: KIMCHI_PROVIDER_ID,
				baseUrl: "https://gateway.example/openai/v1",
				contextWindow: 1000,
			},
		})

		const result = await runTool(controller.signal)

		expect(toolResultText(result)).toBe("The usage report was cancelled.")
		expect(result.details).toBeNull()
	})

	it("returns an error report instead of throwing", async () => {
		const { runTool } = setup({
			sessionManager: {
				getEntries: () => {
					throw new Error("log unavailable")
				},
			},
		})

		const result = await runTool()

		expect(toolResultText(result)).toBe("Could not build the usage report: log unavailable")
	})

	it("cleans terminal sequences and line breaks from error messages", async () => {
		const { runTool } = setup({
			sessionManager: {
				getEntries: () => {
					throw new Error("log\x1b[31m\nunavailable")
				},
			},
		})

		const text = toolResultText(await runTool())

		expect(text).not.toContain("\x1b")
		expect(text).not.toContain("\n")
	})

	it("uses a fixed fallback when the thrown value has no message", async () => {
		const { runTool } = setup({
			sessionManager: {
				getEntries: () => {
					throw undefined
				},
			},
		})

		expect(toolResultText(await runTool())).toBe("Could not build the usage report: unknown error")
	})

	it("does not write to the session or send messages", async () => {
		const { api, runTool } = setup()

		await runTool()

		expect(api.appendEntry).not.toHaveBeenCalled()
		expect(api.sendMessage).not.toHaveBeenCalled()
		expect(api.sendUserMessage).not.toHaveBeenCalled()
	})
})

describe("usage command", () => {
	it("shows estimated cost when the gateway price list is available", async () => {
		const fetchMock = vi.fn<typeof fetch>(async () => priceListResponse())
		vi.stubGlobal("fetch", fetchMock)
		const pricedEntry = { ...entry, provider: KIMCHI_PROVIDER_ID }
		const wrapped = {
			id: "entry-1",
			parentId: null,
			timestamp: "1",
			type: "custom" as const,
			customType: "usage_breakdown",
			data: pricedEntry,
		}
		const { ctx, run } = setup({
			mode: "rpc",
			model: {
				id: "test-model",
				provider: KIMCHI_PROVIDER_ID,
				baseUrl: "https://gateway.example/openai/v1",
				contextWindow: 1000,
			},
			sessionManager: { getEntries: () => [wrapped], getBranch: () => [wrapped] },
		})

		await run()

		expect(fetchMock).toHaveBeenCalledWith("https://gateway.example/v1/model-prices", expect.anything())
		expect(vi.mocked(ctx.ui.notify).mock.calls[0][0]).toContain("Estimated cost at list prices:")
	})

	it("falls back to tokens when the price request rejects", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>(async () => Promise.reject(new Error("offline"))),
		)
		const { ctx, run } = setup({
			mode: "rpc",
			model: {
				id: "test-model",
				provider: KIMCHI_PROVIDER_ID,
				baseUrl: "https://gateway.example/openai/v1",
				contextWindow: 1000,
			},
		})

		await expect(run()).resolves.toBeUndefined()

		expect(vi.mocked(ctx.ui.notify).mock.calls[0][0]).toContain("No price list available right now")
	})

	it("does not fetch prices without a gateway model", async () => {
		const fetchMock = vi.fn<typeof fetch>(async () => priceListResponse())
		vi.stubGlobal("fetch", fetchMock)
		const { ctx, run } = setup({ mode: "rpc" })

		await run()

		expect(fetchMock).not.toHaveBeenCalled()
		expect(vi.mocked(ctx.ui.notify).mock.calls[0][0]).toContain(
			"List prices are available for gateway models only; showing tokens only.",
		)
	})

	it("opens a panel in TUI mode without notifying", async () => {
		const { ctx, run } = setup()

		await run()

		expect(ctx.ui.custom).toHaveBeenCalledOnce()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it.each(["all", " ALL ", "  all "])("prints expanded details for %j", async (argument) => {
		const { ctx, run } = setup()

		await run(argument)

		expect(ctx.ui.custom).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledOnce()
		expect(vi.mocked(ctx.ui.notify).mock.calls[0][0]).toContain("Output over the session")
	})

	it("prints a summary without the grid outside TUI mode", async () => {
		const { ctx, run } = setup({ mode: "rpc" })

		await run()

		expect(ctx.ui.custom).not.toHaveBeenCalled()
		const text = vi.mocked(ctx.ui.notify).mock.calls[0][0]
		expect(text).toContain("Estimated tokens by category")
		expect(text).not.toContain("■ ■")
	})

	it("shows subagent details from the session log in /usage all", async () => {
		const directory = await mkdtemp(join(tmpdir(), "usage-subagents-"))
		temporaryDirectories.push(directory)
		const child = join(directory, "child.jsonl")
		await writeFile(child, `${JSON.stringify({ type: "custom", customType: "usage_breakdown", data: entry })}\n`)
		const { ctx, run } = setup({
			sessionManager: {
				getEntries: () => [
					{
						id: "subagent-review",
						parentId: null,
						timestamp: "1",
						type: "custom",
						customType: "subagents:record",
						data: { id: "review", type: "Reviewer", status: "completed", sessionFile: child },
					},
				],
				getSessionFile: () => join(directory, "parent.jsonl"),
			},
		})

		await run("all")

		const text = vi.mocked(ctx.ui.notify).mock.calls[0][0]
		expect(text).toContain("Subagents")
		expect(text).toContain("Reviewer")
	})

	it("counts a relative log as unreadable when the parent session file is unavailable", async () => {
		const { ctx, run } = setup({
			sessionManager: {
				getEntries: () => [
					{
						id: "subagent-review",
						parentId: null,
						timestamp: "1",
						type: "custom",
						customType: "subagents:record",
						data: { id: "review", type: "Reviewer", status: "completed", sessionFile: "child.jsonl" },
					},
				],
				getSessionFile: () => undefined,
			},
		})

		await expect(run("all")).resolves.toBeUndefined()
		// The sentence can wrap, so look for it in the visible text with line breaks removed.
		const text = String(vi.mocked(ctx.ui.notify).mock.calls[0][0])
			// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping
			.replace(/\x1b\[[0-9;]*m/g, "")
			.replace(/\s+/g, " ")
		expect(text).toContain("1 without a readable log")
	})

	it("does nothing without a UI", async () => {
		const { ctx, run } = setup({ hasUI: false, mode: "print" })

		await run()

		expect(ctx.ui.custom).not.toHaveBeenCalled()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("warns about unknown arguments", async () => {
		const { ctx, run } = setup()

		await run("everything")

		expect(ctx.ui.notify).toHaveBeenCalledWith("Usage: /usage, /usage all or /usage fix", "warning")
	})

	it.each(["", "all"])("does not write to the session or send messages for /usage %j", async (argument) => {
		const { api, run } = setup()

		await run(argument)

		expect(api.appendEntry).not.toHaveBeenCalled()
		expect(api.sendMessage).not.toHaveBeenCalled()
		expect(api.sendUserMessage).not.toHaveBeenCalled()
	})

	it("resolves when notifications fail while printing details", async () => {
		const { run } = setup({
			ui: {
				notify: vi.fn(() => {
					throw new Error("notification unavailable")
				}),
			},
		})

		await expect(run("all")).resolves.toBeUndefined()
	})

	it.each(["al", "all extra"])("only warns once for invalid arguments %j", async (argument) => {
		const { ctx, run } = setup()

		await run(argument)

		expect(ctx.ui.custom).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledOnce()
		expect(ctx.ui.notify).toHaveBeenCalledWith("Usage: /usage, /usage all or /usage fix", "warning")
	})

	it("reports failures instead of throwing", async () => {
		const { ctx, run } = setup({
			sessionManager: {
				getEntries: () => {
					throw new Error("log unavailable")
				},
			},
		})

		await expect(run()).resolves.toBeUndefined()
		expect(ctx.ui.notify).toHaveBeenCalledWith("Could not show the usage breakdown: log unavailable", "error")
	})

	describe("details width", () => {
		let savedColumns: PropertyDescriptor | undefined

		beforeEach(() => {
			savedColumns = Object.getOwnPropertyDescriptor(process.stdout, "columns")
		})

		afterEach(() => {
			if (savedColumns) Object.defineProperty(process.stdout, "columns", savedColumns)
			else Reflect.deleteProperty(process.stdout, "columns")
		})

		function setColumns(columns: number | undefined) {
			Object.defineProperty(process.stdout, "columns", { value: columns, writable: true, configurable: true })
		}

		function notifiedLines(ctx: ExtensionCommandContext): string[] {
			return String(vi.mocked(ctx.ui.notify).mock.calls[0][0]).split("\n")
		}

		it.each([
			{ columns: 60, limit: 58 },
			{ columns: undefined, limit: 98 },
		])("leaves room for the notice padding at $columns columns", async ({ columns, limit }) => {
			setColumns(columns)
			const { ctx, run } = setup()

			await run("all")

			expect(ctx.ui.notify).toHaveBeenCalledOnce()
			for (const line of notifiedLines(ctx)) expect(visibleWidth(line)).toBeLessThanOrEqual(limit)
		})

		it("still prints details on a one-column terminal", async () => {
			setColumns(1)
			const { ctx, run } = setup()

			await expect(run("all")).resolves.toBeUndefined()
			expect(ctx.ui.notify).toHaveBeenCalledOnce()
			expect(vi.mocked(ctx.ui.notify).mock.calls[0][1]).toBe("info")
		})
	})

	describe("errorText", () => {
		it("cleans terminal sequences and line breaks from error messages", () => {
			expect(errorText(new Error("log\x1b[31m\nunavailable"))).toBe("log unavailable")
		})

		it.each([undefined, 42])("uses a fixed fallback for a thrown %s", (thrown) => {
			expect(errorText(thrown)).toBe("unknown error")
		})

		it("uses a thrown string", () => {
			expect(errorText("plain failure")).toBe("plain failure")
		})
	})

	it.each([
		{ prefix: "", values: ["all", "fix"] },
		{ prefix: "a", values: ["all"] },
		{ prefix: " A", values: ["all"] },
		{ prefix: "f", values: ["fix"] },
		{ prefix: " FIX", values: ["fix"] },
		{ prefix: "x", values: [] },
	])("completes command arguments for $prefix", async ({ prefix, values }) => {
		const { command } = setup()
		const completions = (await command.getArgumentCompletions?.(prefix)) ?? []

		expect(completions.map((completion) => completion.value)).toEqual(values)
	})

	it("starts an idle fix turn when the panel resolves to fix", async () => {
		const { api, ctx, run } = setupWithEntry(fixableEntry, {
			isIdle: vi.fn(() => true),
			ui: { custom: customPanelKey("f") },
		})

		await run()

		expect(api.sendUserMessage).toHaveBeenCalledOnce()
		expect(api.sendUserMessage).toHaveBeenCalledWith(expect.stringContaining("1. The rules files are large."))
		expect(vi.mocked(api.sendUserMessage).mock.calls[0]).toHaveLength(1)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("waits for idle before starting the fix turn without holding the command", async () => {
		let releaseIdle = () => {}
		const idle = new Promise<void>((resolve) => {
			releaseIdle = resolve
		})
		const { api, ctx, run } = setupWithEntry(fixableEntry, {
			isIdle: vi.fn(() => false),
			ui: { custom: customPanelKey("f") },
		})
		vi.mocked(ctx.waitForIdle).mockReturnValue(idle)

		await run()

		expect(ctx.ui.notify).toHaveBeenCalledWith("The agent is busy. The fix turn starts when it is done.", "info")
		expect(api.sendUserMessage).not.toHaveBeenCalled()

		releaseIdle()
		await vi.waitFor(() => expect(api.sendUserMessage).toHaveBeenCalledOnce())
		expect(api.sendUserMessage).toHaveBeenCalledWith(expect.stringContaining("The /usage report"))
		expect(vi.mocked(api.sendUserMessage).mock.calls[0]).toHaveLength(1)
	})

	it("reports a failed idle wait without sending the fix prompt", async () => {
		const { api, ctx, run } = setupWithEntry(fixableEntry, {
			isIdle: vi.fn(() => false),
		})
		vi.mocked(ctx.waitForIdle).mockRejectedValue(new Error("session replaced"))

		await run("fix")

		await vi.waitFor(() =>
			expect(ctx.ui.notify).toHaveBeenCalledWith("Could not start the fix turn: session replaced", "error"),
		)
		expect(api.sendUserMessage).not.toHaveBeenCalled()
	})

	it("contains a send failure after the command has resolved", async () => {
		let releaseIdle = () => {}
		const idle = new Promise<void>((resolve) => {
			releaseIdle = resolve
		})
		const { api, ctx, run } = setupWithEntry(fixableEntry, {
			isIdle: vi.fn(() => false),
		})
		vi.mocked(ctx.waitForIdle).mockReturnValue(idle)
		api.sendUserMessage.mockImplementation(() => {
			throw new Error("session unavailable")
		})

		await expect(run("fix")).resolves.toBeUndefined()
		releaseIdle()

		await vi.waitFor(() =>
			expect(ctx.ui.notify).toHaveBeenCalledWith("Could not start the fix turn: session unavailable", "error"),
		)
	})

	it("does not send a fix prompt when the panel closes without fix", async () => {
		const { api, run } = setupWithEntry(fixableEntry, {
			ui: { custom: customPanelKey("x") },
		})

		await run()

		expect(api.sendUserMessage).not.toHaveBeenCalled()
	})

	it.each(["tui", "rpc"] as const)("starts /usage fix without a panel in %s mode", async (mode) => {
		const { api, ctx, run } = setupWithEntry(fixableEntry, { mode, isIdle: vi.fn(() => true) })

		await run("fix")

		expect(ctx.ui.custom).not.toHaveBeenCalled()
		expect(api.sendUserMessage).toHaveBeenCalledWith(expect.stringContaining("The /usage report"))
		expect(vi.mocked(api.sendUserMessage).mock.calls[0]).toHaveLength(1)
	})

	it("reports when /usage fix has nothing fixable", async () => {
		const { api, ctx, run } = setup()

		await run("fix")

		expect(ctx.ui.custom).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledWith("Nothing in /usage for the agent to fix.", "info")
		expect(api.sendUserMessage).not.toHaveBeenCalled()
	})
})
