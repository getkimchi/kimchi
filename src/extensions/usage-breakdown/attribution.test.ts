import { describe, expect, it } from "vitest"
import { makeMarker } from "../tool-output-store.js"
import {
	attributeInput,
	attributeOutput,
	buildEntry,
	contentChars,
	directMcpToolsOf,
	IMAGE_CHARS_ESTIMATE,
	isMcpTool,
	MAX_DIRECT_MCP_TOOLS,
	type MeasuredItem,
	measureMessages,
	measurePrefix,
	readUsageBreakdownEntries,
	recordedUsage,
	sumUsageBreakdown,
	USAGE_BREAKDOWN_ENTRY_TYPE,
	USAGE_BREAKDOWN_SCHEMA_VERSION,
	type UsageBreakdownEntry,
	type UsageBreakdownRow,
	type UsageBreakdownUsage,
} from "./attribution.js"

function usage(overrides: Partial<UsageBreakdownUsage> = {}): UsageBreakdownUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...overrides }
}

function inputTokens(row: UsageBreakdownRow): number {
	return (row.input ?? 0) + (row.cacheRead ?? 0) + (row.cacheWrite ?? 0)
}

describe("usage breakdown attribution", () => {
	describe("contentChars", () => {
		it("counts strings, text and image blocks, and ignores undefined", () => {
			expect(contentChars("hello")).toBe(5)
			expect(contentChars([{ type: "text", text: "abc" }, { type: "image" }, { type: "other" }])).toBe(
				3 + IMAGE_CHARS_ESTIMATE,
			)
			expect(contentChars(undefined)).toBe(0)
		})

		it("uses a marker handle's real length for bare strings and text blocks", () => {
			const marker = makeMarker({ file: "/tmp/x", offset: 0, length: 70000 })
			expect(contentChars(marker)).toBe(70000)
			expect(contentChars([{ type: "text", text: marker }])).toBe(70000)
		})
	})

	describe("measureMessages", () => {
		it("measures each message role in request order", () => {
			const messages = [
				{ role: "system", content: "ignored" },
				{ role: "user", content: "hello" },
				{
					role: "assistant",
					content: [
						{ type: "text", text: "text" },
						{ type: "thinking", thinking: "think" },
						{ type: "toolCall", name: "read", arguments: { path: "x" } },
					],
				},
				{ role: "toolResult", toolName: "bash", content: "output" },
				{ role: "toolResult", toolName: "", content: "other" },
				{ role: "custom", customType: "skill_autoload", content: "skill" },
				{ role: "custom", customType: "agents-rule", content: "rule" },
				{ role: "custom", customType: "behaviour", content: "behavior" },
				{ role: "custom", customType: "notice", content: "guide" },
				{ role: "bashExecution", command: "ls", output: "ok" },
				{ role: "compactionSummary", summary: "compact" },
				{ role: "branchSummary", summary: "branch" },
				{ role: "mystery", value: "x" },
			]

			expect(measureMessages(messages)).toEqual([
				{ category: "userPrompt", chars: 5 },
				{ category: "assistantText", chars: 4 },
				{ category: "assistantThinking", chars: 5 },
				{
					category: "assistantToolCall",
					name: "read",
					chars: 4 + JSON.stringify({ path: "x" }).length,
				},
				{ category: "toolResult", name: "bash", chars: 6 },
				{ category: "toolResult", name: "unknown", chars: 5 },
				{ category: "skills", name: "skill_autoload", chars: 5 },
				{ category: "rules", name: "agents-rule", chars: 4 },
				{ category: "rules", name: "behaviour", chars: 8 },
				{ category: "guidance", name: "notice", chars: 5 },
				{ category: "userBash", chars: 4 },
				{ category: "compactionSummary", chars: 7 },
				{ category: "branchSummary", chars: 6 },
				{ category: "unattributed", chars: JSON.stringify({ role: "mystery", value: "x" }).length },
			])
		})

		it("omits excluded bash messages, invalid entries, missing content, and empty values", () => {
			expect(() =>
				measureMessages([
					null,
					{ role: "user" },
					{ role: "bashExecution", command: "ls", output: "ok", excludeFromContext: true },
					{ role: "assistant", content: "wrong" },
				]),
			).not.toThrow()
			expect(
				measureMessages([
					null,
					{ role: "user" },
					{ role: "bashExecution", command: "ls", output: "ok", excludeFromContext: true },
				]),
			).toEqual([])
		})
	})

	describe("measurePrefix", () => {
		it("classifies prompt sections and tool definitions while preserving exact character totals", () => {
			const prompt = [
				"intro",
				"## Guidelines",
				"general",
				"## Project Guidelines",
				"project",
				"## Skills",
				"catalogue",
				"## Environment",
				"darwin",
			].join("\n")
			const schema = { type: "object" }
			const items = measurePrefix(prompt, [
				{ name: "read", description: "Read", schema },
				{ name: "mcp__github__search", description: "Search", schema: undefined },
			])

			expect(items.slice(0, 5).map(({ category, name }) => ({ category, name }))).toEqual([
				{ category: "systemPrompt", name: undefined },
				{ category: "systemPrompt", name: undefined },
				{ category: "rules", name: "projectGuidelines" },
				{ category: "skills", name: "catalogue" },
				{ category: "systemPrompt", name: undefined },
			])
			expect(items.slice(0, 5).reduce((sum, item) => sum + item.chars, 0)).toBe(prompt.length)
			expect(items[5]).toEqual({
				category: "toolDefinitions",
				chars: "read".length + "Read".length + JSON.stringify(schema).length,
			})
			expect(items[6]).toEqual({
				category: "mcpTools",
				chars: "mcp__github__search".length + "Search".length,
			})
			expect(isMcpTool("mcp")).toBe(true)
			expect(isMcpTool("server_mcp_search")).toBe(true)
			expect(isMcpTool("read")).toBe(false)
		})

		it("counts direct MCP tools separately from system and conventionally named MCP tools", () => {
			const items = measurePrefix(
				"x",
				[
					{ name: "read", description: "", schema: undefined },
					{ name: "warehouse_get_stock", description: "", schema: undefined },
					{ name: "mcp__x", description: "", schema: undefined },
				],
				new Set(["warehouse_get_stock"]),
			)

			expect(items).toEqual([
				{ category: "systemPrompt", chars: 1 },
				{ category: "toolDefinitions", chars: 4 },
				{ category: "mcpTools", chars: 19 },
				{ category: "mcpTools", chars: 6 },
			])
		})
	})

	describe("recordedUsage", () => {
		function message(usage: unknown): Record<string, unknown> {
			return { role: "assistant", stopReason: "stop", usage }
		}

		it("requires an assistant message with a usage object and numeric input", () => {
			expect(recordedUsage(undefined)).toBeUndefined()
			expect(recordedUsage({})).toBeUndefined()
			expect(recordedUsage({ ...message({ input: 1 }), role: "user" })).toBeUndefined()
			expect(recordedUsage(message(null))).toBeUndefined()
			expect(recordedUsage(message({}))).toBeUndefined()
			expect(recordedUsage(message({ input: "1" }))).toBeUndefined()
			expect(recordedUsage(message({ input: 1 }))).toEqual({ input: 1, output: 0, cacheRead: 0, cacheWrite: 0 })
		})

		it("rejects errored responses and messages with no normalised tokens", () => {
			expect(recordedUsage({ ...message({ input: 1 }), stopReason: "error" })).toBeUndefined()
			expect(recordedUsage(message({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }))).toBeUndefined()
			expect(recordedUsage(message({ input: 0, output: -2, cacheRead: 0, cacheWrite: 0 }))).toBeUndefined()
		})

		it.each([
			"input",
			"output",
			"cacheRead",
			"cacheWrite",
		] as const)("normalises negative, fractional, non-finite, excessive and string %s counts", (field) => {
			const reported = { input: 10, output: 7, cacheRead: 2, cacheWrite: 3 }
			const expected = { input: 10, output: 7, cacheRead: 2, cacheWrite: 3 }
			for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "5"]) {
				const result = recordedUsage(message({ ...reported, [field]: value }))
				if (field === "input" && typeof value !== "number") {
					expect(result).toBeUndefined()
				} else {
					expect(result).toEqual({ ...expected, [field]: 0 })
				}
			}
			expect(recordedUsage(message({ ...reported, [field]: 5.9 }))).toEqual({ ...expected, [field]: 5 })
		})

		it("stores valid rounded-down reasoning and omits invalid or excessive reasoning", () => {
			expect(recordedUsage(message({ input: 1, output: 7, reasoning: 2.9 }))).toEqual({
				input: 1,
				output: 7,
				cacheRead: 0,
				cacheWrite: 0,
				reasoning: 2,
			})
			for (const reasoning of [-1, Number.NaN, Number.POSITIVE_INFINITY, "2", 8]) {
				expect(recordedUsage(message({ input: 1, output: 7, reasoning }))).not.toHaveProperty("reasoning")
			}
		})
	})

	describe("attributeInput", () => {
		it("uses cumulative rounding so awkward splits preserve every reported token", () => {
			const items: MeasuredItem[] = [
				{ category: "systemPrompt", chars: 1 },
				{ category: "userPrompt", chars: 1 },
				{ category: "assistantText", chars: 1 },
			]
			const rows = attributeInput(items, usage({ input: 10 }))
			expect(rows.map(inputTokens)).toEqual([3, 4, 3])
			expect(rows.reduce((sum, row) => sum + inputTokens(row), 0)).toBe(10)
		})

		it("assigns cache reads, cache writes, and uncached input by request position", () => {
			const rows = attributeInput(
				[
					{ category: "systemPrompt", chars: 100 },
					{ category: "userPrompt", chars: 100 },
					{ category: "assistantText", chars: 200 },
				],
				usage({ cacheRead: 50, cacheWrite: 25, input: 25 }),
			)
			expect(rows).toEqual([
				{ category: "systemPrompt", chars: 100, cacheRead: 25 },
				{ category: "userPrompt", chars: 100, cacheRead: 25 },
				{ category: "assistantText", chars: 200, cacheWrite: 25, input: 25 },
			])
			expect(rows[0]).not.toHaveProperty("cacheWrite")
			expect(rows[0]).not.toHaveProperty("input")
			expect(rows[2]).not.toHaveProperty("cacheRead")
		})

		it("merges matching category/name pairs in first-appearance order", () => {
			const rows = attributeInput(
				[
					{ category: "toolResult", name: "read", chars: 1 },
					{ category: "userPrompt", chars: 1 },
					{ category: "toolResult", name: "read", chars: 2 },
				],
				usage({ input: 10 }),
			)
			expect(rows.map((row) => row.category)).toEqual(["toolResult", "userPrompt"])
			expect(rows[0]).toEqual({ category: "toolResult", name: "read", chars: 3, input: 8 })
			expect(rows[1]).toEqual({ category: "userPrompt", chars: 1, input: 2 })
		})

		it("uses one unattributed row for unmeasured input", () => {
			expect(attributeInput([], usage({ input: 4, cacheRead: 3, cacheWrite: 2 }))).toEqual([
				{ category: "unattributed", chars: 0, input: 4, cacheRead: 3, cacheWrite: 2 },
			])
			expect(attributeInput([{ category: "systemPrompt", chars: 0 }], usage({ input: 7 }))).toEqual([
				{ category: "unattributed", chars: 0, input: 7 },
			])
		})

		it("returns no rows when every input token count is zero", () => {
			expect(attributeInput([{ category: "userPrompt", chars: 10 }], usage())).toEqual([])
		})
	})

	describe("attributeOutput", () => {
		const text30 = { type: "text", text: "x".repeat(30) }
		const call10 = { type: "toolCall", name: "abcdefgh", arguments: {} }

		it("shares output by chars when reasoning is not reported", () => {
			expect(attributeOutput([text30, call10], usage({ output: 100 }))).toEqual([
				{ kind: "text", chars: 30, tokens: 75 },
				{ kind: "toolCall", name: "abcdefgh", chars: 10, tokens: 25 },
			])
		})

		it("allocates reported reasoning separately and shares the remaining output", () => {
			const rows = attributeOutput(
				[{ type: "thinking", thinking: "x".repeat(20) }, text30, call10],
				usage({ output: 100, reasoning: 40 }),
			)
			expect(rows).toEqual([
				{ kind: "thinking", chars: 20, tokens: 40 },
				{ kind: "text", chars: 30, tokens: 45 },
				{ kind: "toolCall", name: "abcdefgh", chars: 10, tokens: 15 },
			])
			expect(rows.reduce((sum, row) => sum + row.tokens, 0)).toBe(100)
		})

		it("adds a thinking row when reported reasoning has no thinking content", () => {
			const rows = attributeOutput([text30], usage({ output: 100, reasoning: 40 }))
			expect(rows).toEqual([
				{ kind: "text", chars: 30, tokens: 60 },
				{ kind: "thinking", chars: 0, tokens: 40 },
			])
			expect(rows.reduce((sum, row) => sum + row.tokens, 0)).toBe(100)
		})

		it("falls back to a text row for empty content and omits zero output", () => {
			expect(attributeOutput([], usage({ output: 12 }))).toEqual([{ kind: "text", chars: 0, tokens: 12 }])
			expect(attributeOutput([text30], usage())).toEqual([])
		})
	})

	describe("buildEntry", () => {
		it("records a distinct non-empty model that served the call", () => {
			const message = { model: "chosen-model", provider: "provider", stopReason: "stop", content: [] }
			const entry = buildEntry({
				message: { ...message, responseModel: "served-model" },
				usage: usage({ input: 1 }),
				items: undefined,
			})
			expect(entry.model).toBe("chosen-model")
			expect(entry.responseModel).toBe("served-model")

			for (const responseModel of [undefined, "", 42, "chosen-model"]) {
				const withoutServedModel = buildEntry({
					message: { ...message, responseModel },
					usage: usage({ input: 1 }),
					items: undefined,
				})
				expect(withoutServedModel).not.toHaveProperty("responseModel")
			}
		})

		it("marks unmeasured entries and rounds measured chars per token to three decimals", () => {
			const message = { role: "assistant", model: "model", provider: "provider", stopReason: "stop", content: [] }
			const unmeasured = buildEntry({ message, usage: usage({ input: 3 }), items: undefined })
			expect(unmeasured.measured).toBe(false)
			expect(unmeasured.charsPerToken).toBeNull()
			expect(unmeasured.input).toEqual([{ category: "unattributed", chars: 0, input: 3 }])

			const measured = buildEntry({
				message,
				usage: usage({ input: 3 }),
				items: [{ category: "userPrompt", chars: 10 }],
			})
			expect(measured.measured).toBe(true)
			expect(measured.charsPerToken).toBe(3.333)
		})

		it("records direct MCP tools only for measured requests and drops empty server names", () => {
			const message = { model: "model", provider: "provider", stopReason: "stop", content: [] }
			const items = [{ category: "userPrompt", chars: 1 }] as const
			const directMcpTools = [
				{ name: "warehouse_get_stock", server: "warehouse" },
				{ name: "audit_list", server: "" },
			]

			const entry = buildEntry({ message, usage: usage({ input: 1 }), items, directMcpTools })
			expect(entry.directMcpTools).toEqual([
				{ name: "warehouse_get_stock", server: "warehouse" },
				{ name: "audit_list" },
			])
			expect(entry.directMcpTools).not.toBe(directMcpTools)

			for (const tools of [undefined, []]) {
				expect(buildEntry({ message, usage: usage({ input: 1 }), items, directMcpTools: tools })).not.toHaveProperty(
					"directMcpTools",
				)
			}
			expect(buildEntry({ message, usage: usage({ input: 1 }), items: undefined, directMcpTools })).not.toHaveProperty(
				"directMcpTools",
			)
		})
	})

	describe("directMcpToolsOf", () => {
		it("keeps valid tools, drops invalid values and oversized fields, and never throws", () => {
			expect(directMcpToolsOf({ directMcpTools: "warehouse_get_stock" })).toEqual([])
			expect(directMcpToolsOf({ directMcpTools: 42 })).toEqual([])
			expect(directMcpToolsOf({})).toEqual([])
			expect(
				directMcpToolsOf({
					directMcpTools: [
						null,
						42,
						"warehouse_get_stock",
						[],
						{},
						{ name: "" },
						{ name: 42 },
						{ name: "x".repeat(201) },
						{ name: "warehouse_get_stock", server: "warehouse" },
						{ name: "audit_list", server: "" },
						{ name: "long_server", server: "x".repeat(201) },
					],
				}),
			).toEqual([{ name: "warehouse_get_stock", server: "warehouse" }, { name: "audit_list" }, { name: "long_server" }])
		})

		it("returns at most the first 500 valid tools", () => {
			const tools = Array.from({ length: MAX_DIRECT_MCP_TOOLS + 2 }, (_, index) => ({ name: `tool_${index}` }))
			expect(directMcpToolsOf({ directMcpTools: [{ name: "" }, ...tools] })).toEqual(
				tools.slice(0, MAX_DIRECT_MCP_TOOLS),
			)
		})
	})

	describe("journal readers and totals", () => {
		function entry(input: number, output: number): UsageBreakdownEntry {
			return buildEntry({
				message: {
					model: "model",
					provider: "provider",
					stopReason: "stop",
					content: [{ type: "text", text: "answer" }],
				},
				usage: usage({ input, output }),
				items: [
					{ category: "systemPrompt", chars: 4 },
					{ category: "userPrompt", chars: 4 },
				],
			})
		}

		it("reads only current usage breakdown entries", () => {
			const first = entry(4, 2)
			const second = entry(6, 3)
			const journal = [
				{ type: "custom", customType: USAGE_BREAKDOWN_ENTRY_TYPE, data: first },
				{ type: "custom", customType: "other", data: second },
				{
					type: "custom",
					customType: USAGE_BREAKDOWN_ENTRY_TYPE,
					data: { ...second, schemaVersion: USAGE_BREAKDOWN_SCHEMA_VERSION + 1 },
				},
				{ type: "message", data: second },
				{ type: "custom", customType: USAGE_BREAKDOWN_ENTRY_TYPE, data: second },
			]
			expect(readUsageBreakdownEntries(journal)).toEqual([first, second])
		})

		it("skips entries with malformed usage or row arrays", () => {
			const valid = entry(4, 2)
			const missingUsage = Object.fromEntries(Object.entries(valid).filter(([key]) => key !== "usage"))
			const missingOutput = Object.fromEntries(Object.entries(valid).filter(([key]) => key !== "output"))
			const journal = [missingUsage, { ...valid, usage: null }, { ...valid, input: "x" }, missingOutput, valid].map(
				(data) => ({ type: "custom", customType: USAGE_BREAKDOWN_ENTRY_TYPE, data }),
			)

			expect(readUsageBreakdownEntries(journal)).toEqual([valid])
		})

		it("treats malformed total and row figures as zero and skips non-object rows", () => {
			const damaged = {
				...entry(4, 2),
				usage: {
					input: -1,
					output: "2",
					cacheRead: Number.NaN,
					cacheWrite: Number.POSITIVE_INFINITY,
					reasoning: -3,
				},
				input: [
					null,
					{
						category: "userPrompt",
						chars: "8",
						cacheRead: -2,
						cacheWrite: Number.POSITIVE_INFINITY,
						input: "4",
					},
				],
				output: [null, { kind: "text", chars: "6", tokens: "3" }],
			} as unknown as UsageBreakdownEntry

			expect(sumUsageBreakdown([damaged])).toEqual({
				calls: 1,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
				input: [{ category: "userPrompt", chars: 0, cacheRead: 0, cacheWrite: 0, input: 0 }],
				output: [],
			})
		})

		it("sums calls and usage, merges rows, and leaves absent reasoning absent", () => {
			const first = entry(4, 2)
			const second = entry(6, 3)
			const totals = sumUsageBreakdown([first, second])
			expect(totals.calls).toBe(2)
			expect(totals.usage).toEqual({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0 })
			expect(totals.usage).not.toHaveProperty("reasoning")
			expect(totals.input).toEqual([
				{ category: "systemPrompt", chars: 8, input: 5 },
				{ category: "userPrompt", chars: 8, input: 5 },
			])
			expect(totals.output).toEqual([{ kind: "text", chars: 12, tokens: 5 }])

			const withReasoning = sumUsageBreakdown([first, { ...second, usage: { ...second.usage, reasoning: 2 } }])
			expect(withReasoning.usage.reasoning).toBe(2)
		})
	})
})
