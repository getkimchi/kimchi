import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import { visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import type { UsageBreakdownEntry } from "./attribution.js"
import usageCommandExtension, { errorText } from "./command.js"
import { collectSubagentUsage, type SubagentTotals } from "./subagents.js"

vi.mock("./subagents.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./subagents.js")>()
	return { ...actual, collectSubagentUsage: vi.fn(actual.collectSubagentUsage) }
})

const temporaryDirectories: string[] = []

afterEach(async () => {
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
	const { api, getRegisteredCommand } = apiDouble
	usageCommandExtension(api)
	const ctx = createCommandContext({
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
	})
	const command = getRegisteredCommand("usage")
	return {
		ctx,
		command,
		api: apiDouble,
		run: (args = "", context: ExtensionCommandContext = ctx) => command.handler(args, context),
	}
}

describe("usage command", () => {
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

	it("snapshots session state before awaiting the subagent read", async () => {
		const firstEntry = {
			id: "entry-1",
			parentId: null,
			timestamp: "1",
			type: "custom" as const,
			customType: "usage_breakdown",
			data: entry,
		}
		const secondEntry = { ...firstEntry, id: "entry-2", timestamp: "2" }
		const calls: string[] = []
		let branchReads = 0
		const getBranch = vi.fn(() => {
			calls.push("branch")
			branchReads++
			return branchReads === 1 ? [firstEntry] : [firstEntry, secondEntry]
		})
		const getContextUsage = vi.fn(() => {
			calls.push("context")
			return { tokens: 15, contextWindow: 1000 }
		})
		let releaseSubagentRead = () => {}
		const subagentRead = new Promise<void>((resolve) => {
			releaseSubagentRead = resolve
		})
		const subagentTotals: SubagentTotals = {
			runs: [],
			calls: 0,
			input: 0,
			cacheRead: 0,
			output: 0,
			unreadable: 0,
		}
		const collect = vi.mocked(collectSubagentUsage)
		collect.mockImplementationOnce(() => {
			calls.push("subagents:start")
			return subagentRead.then(() => {
				calls.push("subagents:end")
				return subagentTotals
			})
		})
		const { run } = setup({
			sessionManager: {
				getEntries: () => {
					calls.push("entries")
					return [firstEntry]
				},
				getBranch,
				getSessionFile: () => {
					calls.push("session-file")
					return undefined
				},
			},
			getContextUsage,
		})

		const pending = run("all")

		expect(getBranch).toHaveBeenCalledTimes(1)
		expect(getContextUsage).toHaveBeenCalledTimes(1)
		expect(calls).toEqual(["entries", "branch", "context", "session-file", "subagents:start"])

		releaseSubagentRead()
		await pending

		expect(calls).toEqual(["entries", "branch", "context", "session-file", "subagents:start", "subagents:end"])
		expect(getBranch).toHaveBeenCalledTimes(1)
		expect(getContextUsage).toHaveBeenCalledTimes(1)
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

		expect(ctx.ui.notify).toHaveBeenCalledWith("Usage: /usage or /usage all", "warning")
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
		expect(ctx.ui.notify).toHaveBeenCalledWith("Usage: /usage or /usage all", "warning")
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
		{ prefix: "", offered: true },
		{ prefix: "a", offered: true },
		{ prefix: " A", offered: true },
		{ prefix: "x", offered: false },
	])("completes the all argument for $prefix", ({ prefix, offered }) => {
		const { command } = setup()
		const completions = command.getArgumentCompletions?.(prefix) ?? []

		expect(completions).toEqual(offered ? [{ value: "all", label: "all", description: "/usage all" }] : [])
	})
})
