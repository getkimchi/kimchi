import { describe, expect, it } from "vitest"
import type { UsageBreakdownEntry, UsageBreakdownOutputRow, UsageBreakdownRow, UsageCategory } from "./attribution.js"
import { type BuildUsageViewInput, buildUsageView, type UsageGroup, type UsageViewRow } from "./view-model.js"

function row(category: UsageCategory, input: number, name?: string): UsageBreakdownRow {
	return { category, chars: input * 4, input, ...(name === undefined ? {} : { name }) }
}

function output(kind: UsageBreakdownOutputRow["kind"], tokens: number, name?: string): UsageBreakdownOutputRow {
	return { kind, chars: tokens * 4, tokens, ...(name === undefined ? {} : { name }) }
}

function makeEntry(overrides?: Partial<UsageBreakdownEntry>): UsageBreakdownEntry {
	return {
		schemaVersion: 1,
		model: "test-model",
		provider: "test",
		timestamp: 1,
		stopReason: "stop",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		measured: true,
		charsPerToken: 4,
		input: [],
		output: [],
		...overrides,
	}
}

function wrapped(data: unknown): unknown {
	return { type: "custom", customType: "usage_breakdown", data }
}

function build(entries: unknown[], input?: Partial<BuildUsageViewInput>, branch = entries) {
	return buildUsageView({
		sessionEntries: entries,
		branchEntries: branch,
		contextUsage: undefined,
		model: "test-model",
		modelContextWindow: 100_000,
		...input,
	})
}

function group(rows: UsageViewRow[], name: UsageGroup): UsageViewRow {
	const result = rows.find((candidate) => candidate.group === name)
	if (!result) throw new Error(`Missing ${name} row`)
	return result
}

describe("buildUsageView", () => {
	it("returns six empty rows when there are no entries", () => {
		const view = build([])

		expect(view.hasData).toBe(false)
		expect(view.rows.map((row) => row.group)).toEqual([
			"systemPrompt",
			"systemTools",
			"mcpTools",
			"rules",
			"skills",
			"messages",
		])
		expect(view.used).toBe(0)
		expect(view.stale).toBe(false)
		expect(view.output).toEqual([])
		expect(view.rows.every((row) => row.now === 0 && row.session === 0 && row.cached === 0)).toBe(true)
		expect(Object.values(view.session).every((value) => value === 0)).toBe(true)
	})

	it("maps every category into its group and named message child", () => {
		const entry = makeEntry({
			input: [
				row("systemPrompt", 1),
				row("toolDefinitions", 2),
				row("mcpTools", 3),
				row("rules", 4, "projectGuidelines"),
				row("rules", 5, "agents-rule"),
				row("rules", 6, "behaviour"),
				row("skills", 7, "catalogue"),
				row("skills", 8, "skill_autoload"),
				row("userPrompt", 9),
				row("assistantText", 10),
				row("assistantThinking", 11),
				row("assistantToolCall", 12, "read"),
				row("toolResult", 13, "read"),
				row("guidance", 14, "reminder"),
				row("compactionSummary", 15),
				row("branchSummary", 16),
				row("userBash", 17),
			],
		})

		const view = build([wrapped(entry)])

		expect(group(view.rows, "systemPrompt").now).toBe(1)
		expect(group(view.rows, "systemTools").now).toBe(2)
		expect(group(view.rows, "mcpTools").now).toBe(3)
		expect(group(view.rows, "rules").children.map((child) => child.label)).toEqual([
			"Behaviours",
			"Agent rules",
			"Project guidelines",
		])
		expect(group(view.rows, "skills").children.map((child) => child.label)).toEqual(["Loaded skills", "Skill list"])
		const messages = group(view.rows, "messages")
		expect(messages.children.map((child) => child.label)).toEqual([
			"User prompts",
			"Assistant text",
			"Assistant thinking",
			"Tool calls",
			"Tool results",
			"Guidance",
			"Summaries",
			"Shell commands",
		])
		expect(messages.children.find((child) => child.label === "Tool calls")?.children[0]?.label).toBe("read")
		expect(messages.children.find((child) => child.label === "Summaries")?.now).toBe(31)
		for (const parent of view.rows.filter((row) => row.children.length > 0)) {
			expect(parent.now).toBe(parent.children.reduce((sum, child) => sum + child.now, 0))
			expect(parent.session).toBe(parent.children.reduce((sum, child) => sum + child.session, 0))
			expect(parent.cached).toBe(parent.children.reduce((sum, child) => sum + child.cached, 0))
		}
	})

	it("sums session and cached figures but takes now from the last entry only", () => {
		const first = makeEntry({
			usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
			input: [{ ...row("systemPrompt", 10), cacheRead: 4, cacheWrite: 2 }],
			output: [output("text", 100)],
		})
		const second = makeEntry({
			usage: { input: 5, output: 6, cacheRead: 7, cacheWrite: 8 },
			input: [{ ...row("systemPrompt", 20), cacheRead: 6, cacheWrite: 3 }],
			output: [output("text", 1)],
		})

		const view = build([wrapped(first), wrapped(second)])
		const system = group(view.rows, "systemPrompt")

		expect(system.now).toBe(29)
		expect(system.session).toBe(45)
		expect(system.cached).toBe(10)
		expect(view.session).toMatchObject({ calls: 2, input: 6, cacheRead: 10, cacheWrite: 12, output: 8 })
		expect(view.output).toEqual([{ label: "Text", tokens: 101 }])
	})

	it("adds the last response's output to the current message context", () => {
		const entry = makeEntry({
			output: [output("text", 3), output("thinking", 4), output("toolCall", 5, "bash")],
		})

		const messages = group(build([wrapped(entry)]).rows, "messages")

		expect(messages.children.find((child) => child.label === "Assistant text")?.now).toBe(3)
		expect(messages.children.find((child) => child.label === "Assistant thinking")?.now).toBe(4)
		expect(messages.children.find((child) => child.label === "Tool calls")?.children).toMatchObject([
			{ label: "bash", now: 5 },
		])
	})

	it.each([
		{ tokens: 25, expected: 10 },
		{ tokens: 15, expected: 0 },
		{ tokens: 10, expected: 0 },
	])("accounts for context added after the last call at $tokens tokens", ({ tokens, expected }) => {
		const entry = makeEntry({ input: [row("systemPrompt", 10)], output: [output("text", 5)] })
		const view = build([wrapped(entry)], { contextUsage: { tokens, contextWindow: 100 } })
		const since = group(view.rows, "messages").children.find((child) => child.label === "Since the last model call")

		expect(since?.now ?? 0).toBe(expected)
	})

	it.each([
		{ tokens: null, expected: true },
		{ tokens: 97, expected: true },
		{ tokens: 99, expected: false },
		{ tokens: 100, expected: false },
	])("marks figures stale as $expected with a context estimate of $tokens", ({ tokens, expected }) => {
		const entry = makeEntry({ usage: { input: 80, cacheRead: 10, cacheWrite: 5, output: 5 } })
		const view = build([wrapped(entry)], { contextUsage: { tokens, contextWindow: 1000 } })

		expect(view.stale).toBe(expected)
	})

	it("reports an unknown context size after compaction when the branch has no entry", () => {
		const view = build([], { contextUsage: { tokens: null, contextWindow: 100 }, modelContextWindow: 1000 })

		expect(view).toMatchObject({
			contextUnknown: true,
			contextWindow: 100,
			used: 0,
			free: undefined,
			stale: false,
		})
	})

	it("keeps calls from a left branch in session figures but not current figures", () => {
		const first = makeEntry({ input: [row("systemPrompt", 10)] })
		const second = makeEntry({ input: [row("systemPrompt", 20)] })

		const view = build([wrapped(first), wrapped(second)], {}, [wrapped(first)])

		expect(view.session.calls).toBe(2)
		expect(group(view.rows, "systemPrompt").session).toBe(30)
		expect(group(view.rows, "systemPrompt").now).toBe(10)
	})

	it("uses the reported window, then the model window, then no window", () => {
		const entry = wrapped(makeEntry({ input: [row("systemPrompt", 10)] }))
		const reported = build([entry], { contextUsage: { tokens: 10, contextWindow: 500 }, modelContextWindow: 1000 })
		const model = build([entry], { contextUsage: { tokens: 10, contextWindow: 0 }, modelContextWindow: 1000 })
		const unknown = build([entry], { modelContextWindow: undefined, contextUsage: undefined })

		expect(reported).toMatchObject({ contextWindow: 500, free: 490 })
		expect(model).toMatchObject({ contextWindow: 1000, free: 990 })
		expect(unknown).toMatchObject({ contextWindow: undefined, free: undefined })
	})

	it("clamps free space when the current context exceeds the window", () => {
		const view = build([wrapped(makeEntry({ input: [row("systemPrompt", 30)] }))], { modelContextWindow: 20 })

		expect(view.used).toBe(30)
		expect(view.free).toBe(0)
	})

	it("counts only assistant messages that have usage", () => {
		const assistant = (usage: unknown) => ({ type: "message", message: { role: "assistant", usage } })
		const entries = [
			assistant({ input: 1 }),
			assistant(undefined),
			assistant(null),
			{ ...assistant({ input: 1 }), message: { role: "user", usage: { input: 1 } } },
		]

		expect(build(entries).session.assistantMessages).toBe(1)
	})

	it("cleans tool, guidance, and model names from the session log", () => {
		const unsafe = "name\x1b]52;c;AAAA\x07\x1b[31m\nnext"
		const entry = makeEntry({
			input: [row("assistantToolCall", 1, unsafe), row("guidance", 1, unsafe)],
			output: [output("toolCall", 1, unsafe)],
		})
		const view = build([wrapped(entry)], { model: unsafe })
		const labels = [
			...group(view.rows, "messages").children.flatMap((child) => child.children.map((grandchild) => grandchild.label)),
			view.model ?? "",
		]

		for (const label of labels) {
			expect(label).not.toContain("\x1b")
			expect(label).not.toContain("\x07")
			expect(label).not.toContain("\n")
		}

		const controlsOnly = "\x1b]52;c;AAAA\x07\x1b[31m\n"
		const other = build([wrapped(makeEntry({ input: [row("assistantToolCall", 1, controlsOnly)] }))])
		const toolCalls = group(other.rows, "messages").children.find((child) => child.label === "Tool calls")
		expect(toolCalls?.children[0]?.label).toBe("Other")
		expect(build([], { model: controlsOnly }).model).toBeUndefined()
	})

	it.each([
		{ category: "assistantToolCall" as const, childLabel: "Tool calls" },
		{ category: "toolResult" as const, childLabel: "Tool results" },
	])("keeps a real Other name separate from unnamed $category rows", ({ category, childLabel }) => {
		const entry = makeEntry({ input: [row(category, 60, "Other"), row(category, 40)] })
		const messages = group(build([wrapped(entry)]).rows, "messages")
		const namedRows = messages.children.find((child) => child.label === childLabel)

		expect(namedRows?.children).toMatchObject([
			{ label: '"Other"', now: 60, session: 60 },
			{ label: "Other", now: 40, session: 40 },
		])
	})

	it("attributes the reported context when the current branch has no entry", () => {
		const entry = wrapped(makeEntry({ input: [row("userPrompt", 10)] }))
		const view = build([entry], { contextUsage: { tokens: 50, contextWindow: 100 } }, [])
		const messages = group(view.rows, "messages")

		expect(messages.now).toBe(0)
		expect(messages.children.some((child) => child.label === "Since the last model call")).toBe(false)
		expect(group(view.rows, "unattributed").now).toBe(50)
		expect(view.used).toBe(50)
	})

	it("shows reported context without any recorded entries", () => {
		const view = build([], { contextUsage: { tokens: 80, contextWindow: 100 } })

		expect(view.hasData).toBe(false)
		expect(view.used).toBe(80)
		expect(group(view.rows, "unattributed").now).toBe(80)
	})

	it("treats negative token figures as zero", () => {
		const entry = makeEntry({
			input: [row("systemPrompt", -100), { ...row("toolDefinitions", 0), cacheRead: -5 }],
		})
		const view = build([wrapped(entry)], { modelContextWindow: 100 })

		expect(view.used).toBe(0)
		expect(view.used).toBeGreaterThanOrEqual(0)
		expect(view.free).toBe(100)
		expect(view.free).toBeLessThanOrEqual(100)
	})

	it("counts only assistant messages that would have an attribution entry", () => {
		const assistant = (usage: unknown, stopReason = "stop") => ({
			type: "message",
			message: { role: "assistant", stopReason, usage },
		})
		const entries = [
			assistant({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }),
			assistant({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, "error"),
			assistant({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
			assistant(undefined),
		]

		expect(build(entries).session.assistantMessages).toBe(1)
	})

	it("sorts grandchildren by session tokens and then by label", () => {
		const entry = makeEntry({
			input: [
				row("assistantToolCall", 10, "z-equal"),
				row("assistantToolCall", 5, "middle"),
				row("assistantToolCall", 10, "a-equal"),
			],
		})
		const messages = group(build([wrapped(entry)]).rows, "messages")
		const toolCalls = messages.children.find((child) => child.label === "Tool calls")

		expect(toolCalls?.children.map((child) => child.label)).toEqual(["a-equal", "z-equal", "middle"])
	})

	it("omits a messages child whose current and session figures are both zero", () => {
		const entry = makeEntry({ output: [output("text", 0)] })
		const messages = group(build([wrapped(entry)]).rows, "messages")

		expect(messages.children.some((child) => child.label === "Assistant text")).toBe(false)
	})

	it("shows an unattributed row only for non-zero data and accepts unknown categories", () => {
		const unknown = makeEntry({
			input: [{ category: "futureCategory", chars: 4, input: 9 } as unknown as UsageBreakdownRow],
		})
		const view = build([wrapped(unknown)])
		const empty = build([wrapped(makeEntry({ input: [row("systemPrompt", 1)] }))])

		expect(group(view.rows, "unattributed")).toMatchObject({ now: 9, session: 9 })
		expect(empty.rows.some((row) => row.group === "unattributed")).toBe(false)
	})

	it("does not throw on malformed entries and rows", () => {
		const malformed = wrapped({
			schemaVersion: 1,
			usage: {},
			input: [null, 42, { category: "userPrompt" }, { category: "systemPrompt", input: "many" }],
			output: [null, { kind: "text" }],
		})

		expect(() => build([malformed])).not.toThrow()
		expect(build([malformed])).toMatchObject({ hasData: true, used: 0 })
	})
})
