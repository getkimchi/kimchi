import { describe, expect, it } from "vitest"
import {
	CONTEXT_ASSEMBLY_ENTRY_TYPE,
	CONTEXT_ASSEMBLY_SCHEMA_VERSION,
	type ContextAssemblyComponent,
	type ContextAssemblyEntry,
	type ContextAssemblySection,
	type ContextAssemblyToolSurface,
} from "../context-assembly.js"
import { applyContextAssembly, applyDirectMcpTools, emptyPrefixNames, splitTokens } from "./names.js"

function section(name: string, chars: number): ContextAssemblySection {
	return { name, chars, tokensEstimated: Math.ceil(chars / 4) }
}

function component(
	kind: ContextAssemblyComponent["kind"],
	name: string | undefined,
	chars: number,
): ContextAssemblyComponent {
	return { kind, chars, tokensEstimated: Math.ceil(chars / 4), ...(name === undefined ? {} : { name }) }
}

function tool(name: string, descriptionChars: number, schemaChars: number): ContextAssemblyToolSurface {
	return { name, descriptionChars, schemaChars, tokensEstimated: Math.ceil((descriptionChars + schemaChars) / 4) }
}

function composition(overrides: Partial<ContextAssemblyEntry> = {}): ContextAssemblyEntry {
	return {
		schemaVersion: CONTEXT_ASSEMBLY_SCHEMA_VERSION,
		reason: "composition",
		promptHash: "prompt",
		systemPrompt: { chars: 0, tokensEstimated: 0 },
		...overrides,
	}
}

function prefixChange(tools: ContextAssemblyToolSurface[]): ContextAssemblyEntry {
	return {
		schemaVersion: CONTEXT_ASSEMBLY_SCHEMA_VERSION,
		reason: "prefix-change",
		promptHash: "prompt",
		prefixHash: "prefix",
		systemPrompt: { chars: 0, tokensEstimated: 0 },
		tools,
	}
}

function wrappedContextAssembly(data: ContextAssemblyEntry): unknown {
	return { type: "custom", customType: CONTEXT_ASSEMBLY_ENTRY_TYPE, data }
}

describe("applyDirectMcpTools", () => {
	it("moves server tools into one server share and flat tools without changing input names", () => {
		const names = emptyPrefixNames()
		names.systemTools = [
			{ label: "read", chars: 4 },
			{ label: "warehouse_get_stock", chars: 19 },
			{ label: "warehouse_list_stock", chars: 20 },
			{ label: "audit_list", chars: 10 },
		]
		names.mcpTools = [{ label: "other", chars: 8 }]
		const original = structuredClone(names)

		const result = applyDirectMcpTools(names, [
			{ name: "warehouse_get_stock", server: "warehouse" },
			{ name: "warehouse_list_stock", server: "warehouse" },
			{ name: "audit_list" },
			{ name: "missing", server: "warehouse" },
		])

		expect(result.systemTools).toEqual([{ label: "read", chars: 4 }])
		expect(result.mcpTools).toEqual([
			{ label: "other", chars: 8 },
			{
				label: "warehouse",
				chars: 39,
				children: [
					{ label: "warehouse_get_stock", chars: 19 },
					{ label: "warehouse_list_stock", chars: 20 },
				],
			},
			{ label: "audit_list", chars: 10 },
		])
		expect(names).toEqual(original)
	})

	it("copies an existing server share before extending its children", () => {
		const names = emptyPrefixNames()
		names.systemTools = [{ label: "warehouse_get_stock", chars: 19 }]
		names.mcpTools = [{ label: "warehouse", chars: 10, children: [{ label: "old_tool", chars: 10 }] }]
		const original = structuredClone(names)

		const result = applyDirectMcpTools(names, [{ name: "warehouse_get_stock", server: "warehouse" }])

		expect(result.mcpTools).toEqual([
			{
				label: "warehouse",
				chars: 29,
				children: [
					{ label: "old_tool", chars: 10 },
					{ label: "warehouse_get_stock", chars: 19 },
				],
			},
		])
		expect(result.mcpTools[0]).not.toBe(names.mcpTools[0])
		expect(result.mcpTools[0].children).not.toBe(names.mcpTools[0].children)
		expect(names).toEqual(original)
	})

	it("returns the same object for an empty list and ignores unknown tools", () => {
		const names = emptyPrefixNames()
		names.systemTools = [{ label: "read", chars: 4 }]
		expect(applyDirectMcpTools(names, [])).toBe(names)
		expect(applyDirectMcpTools(names, [{ name: "missing" }])).toMatchObject({
			systemTools: [{ label: "read", chars: 4 }],
			mcpTools: [],
		})
	})
})

describe("applyContextAssembly", () => {
	it("reads prompt sections, rule file paths, and skills without replacing tool names", () => {
		const initial = emptyPrefixNames()
		initial.systemTools.push({ label: "read", chars: 10 })
		initial.mcpTools.push({ label: "github", chars: 20, children: [{ label: "create_issue", chars: 20 }] })

		const names = applyContextAssembly(
			initial,
			wrappedContextAssembly(
				composition({
					sections: [
						section("(intro)", 40),
						section("## Guidelines", 100),
						section("## Project Guidelines", 200),
						section("## Skills", 70),
					],
					components: [
						component("contextFile", "/workspace/repo/AGENTS.md", 20),
						component("contextFile", "C:\\workspace\\docs\\guide.md", 30),
						component("contextFile", "README.md", 10),
						component("skill", "code-review", 40),
						component("guideline", undefined, 50),
					],
				}),
			),
		)

		expect(names.systemSections).toEqual([
			{ label: "Intro", chars: 40 },
			{ label: "Guidelines", chars: 100 },
		])
		expect(names.ruleFiles).toEqual([
			{ label: "repo/AGENTS.md", chars: 20 },
			{ label: "docs/guide.md", chars: 30 },
			{ label: "README.md", chars: 10 },
		])
		expect(names.skills).toEqual([{ label: "code-review", chars: 40 }])
		expect(names.systemTools).toBe(initial.systemTools)
		expect(names.mcpTools).toBe(initial.mcpTools)
	})

	it("reads system tools and groups MCP tools by server without replacing composition names", () => {
		const initial = applyContextAssembly(
			emptyPrefixNames(),
			wrappedContextAssembly(
				composition({
					sections: [section("## Guidelines", 100)],
					components: [component("contextFile", "repo/AGENTS.md", 20), component("skill", "review", 30)],
				}),
			),
		)
		const createIssue = tool("mcp__github__create_issue", 10, 20)
		const listIssues = tool("mcp__github__list_issues", 5, 15)

		const names = applyContextAssembly(
			initial,
			wrappedContextAssembly(
				prefixChange([
					tool("read", 10, 20),
					tool("bash", 5, 15),
					createIssue,
					listIssues,
					tool("mcp", 1, 2),
					tool("mcp__gateway", 3, 4),
				]),
			),
		)

		expect(names.systemTools).toEqual([
			{ label: "read", chars: "read".length + 30 },
			{ label: "bash", chars: "bash".length + 20 },
		])
		expect(names.mcpTools).toEqual([
			{
				label: "github",
				chars:
					createIssue.name.length +
					createIssue.descriptionChars +
					createIssue.schemaChars +
					listIssues.name.length +
					listIssues.descriptionChars +
					listIssues.schemaChars,
				children: [
					{
						label: "create_issue",
						chars: createIssue.name.length + createIssue.descriptionChars + createIssue.schemaChars,
					},
					{
						label: "list_issues",
						chars: listIssues.name.length + listIssues.descriptionChars + listIssues.schemaChars,
					},
				],
			},
			{ label: "mcp", chars: "mcp".length + 3 },
			{ label: "mcp__gateway", chars: "mcp__gateway".length + 7 },
		])
		expect(names.systemSections).toBe(initial.systemSections)
		expect(names.ruleFiles).toBe(initial.ruleFiles)
		expect(names.skills).toBe(initial.skills)
	})

	it("ignores unrelated, old-version, and malformed entries without throwing", () => {
		const names = emptyPrefixNames()
		const unrelated = { type: "custom", customType: "other", data: composition() }
		const oldVersion = wrappedContextAssembly({ ...composition(), schemaVersion: 999 })
		const noArrays = wrappedContextAssembly(composition())
		const noTools = wrappedContextAssembly({ ...prefixChange([]), tools: undefined })

		expect(() => {
			expect(applyContextAssembly(names, null)).toBe(names)
			expect(applyContextAssembly(names, unrelated)).toBe(names)
			expect(applyContextAssembly(names, oldVersion)).toBe(names)
			expect(applyContextAssembly(names, noArrays)).toBe(names)
			expect(applyContextAssembly(names, noTools)).toBe(names)
		}).not.toThrow()

		const cleaned = applyContextAssembly(
			names,
			wrappedContextAssembly(
				composition({
					sections: [section("\x1b[31m## Unsafe\nname", 10), section("missing size", Number.NaN)],
					components: [
						component("contextFile", "negative.md", -10),
						component("skill", undefined, 10),
						component("skill", "valid", 10),
					],
				}),
			),
		)
		const malformedTools = applyContextAssembly(
			names,
			wrappedContextAssembly({
				...prefixChange([]),
				tools: [tool("negative", -1, 10), { name: "missing", schemaChars: 3 } as ContextAssemblyToolSurface],
			}),
		)

		expect(cleaned.systemSections).toEqual([{ label: "Unsafe name", chars: 10 }])
		expect(cleaned.ruleFiles).toEqual([])
		expect(cleaned.skills).toEqual([{ label: "valid", chars: 10 }])
		expect(malformedTools.systemTools).toEqual([])
		expect(malformedTools.mcpTools).toEqual([])
	})

	it("ignores unsafe character sizes so split tokens stay finite", () => {
		const compositionNames = applyContextAssembly(
			emptyPrefixNames(),
			wrappedContextAssembly(
				composition({
					sections: [section("Huge section", 1e308), section("Valid section", 20)],
					components: [component("contextFile", "huge.md", 1e308), component("skill", "valid-skill", 30)],
				}),
			),
		)
		const validTool = tool("valid-tool", 10, 20)
		const toolNames = applyContextAssembly(
			emptyPrefixNames(),
			wrappedContextAssembly(
				prefixChange([
					tool("huge-description", 1e308, 0),
					tool("huge-schema", 0, 1e308),
					tool("overflowing-sum", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
					validTool,
				]),
			),
		)

		expect(compositionNames.systemSections).toEqual([{ label: "Valid section", chars: 20 }])
		expect(compositionNames.ruleFiles).toEqual([])
		expect(compositionNames.skills).toEqual([{ label: "valid-skill", chars: 30 }])
		expect(toolNames.systemTools).toEqual([
			{ label: "valid-tool", chars: validTool.name.length + validTool.descriptionChars + validTool.schemaChars },
		])
		expect(toolNames.mcpTools).toEqual([])

		const split = splitTokens(100, 85, [
			...compositionNames.systemSections,
			...compositionNames.skills,
			...toolNames.systemTools,
		])
		expect(split.length).toBeGreaterThan(0)
		expect(split.every((share) => Number.isFinite(share.tokens))).toBe(true)
	})
})

describe("splitTokens", () => {
	it("divides all tokens without Other when names cover the parent", () => {
		const shares = [
			{ label: "first", chars: 60 },
			{ label: "second", chars: 40 },
		]
		const result = splitTokens(100, 100, shares)

		expect(result).toEqual([
			{ label: "first", tokens: 60 },
			{ label: "second", tokens: 40 },
		])
		expect(result.reduce((sum, share) => sum + share.tokens, 0)).toBe(100)
	})

	it("adds Other when names cover less than ninety percent of the parent", () => {
		expect(
			splitTokens(100, 1000, [
				{ label: "first", chars: 100 },
				{ label: "second", chars: 100 },
			]),
		).toEqual([
			{ label: "first", tokens: 10 },
			{ label: "second", tokens: 10 },
			{ label: "Other", tokens: 80 },
		])
	})

	it("normalises shares at exactly ninety percent and adds Other just below the boundary", () => {
		expect(splitTokens(100, 1000, [{ label: "known", chars: 900 }])).toEqual([{ label: "known", tokens: 100 }])
		expect(splitTokens(100, 1000, [{ label: "known", chars: 890 }])).toEqual([
			{ label: "known", tokens: 89 },
			{ label: "Other", tokens: 11 },
		])
	})

	it("uses cumulative rounding so ten tokens over three equal shares become three, four, three", () => {
		expect(
			splitTokens(10, 30, [
				{ label: "a", chars: 10 },
				{ label: "b", chars: 10 },
				{ label: "c", chars: 10 },
			]),
		).toEqual([
			{ label: "a", tokens: 3 },
			{ label: "b", tokens: 4 },
			{ label: "c", tokens: 3 },
		])
	})

	it("splits children so their tokens add up to their parent", () => {
		const result = splitTokens(100, 100, [
			{
				label: "server",
				chars: 60,
				children: [
					{ label: "one", chars: 30 },
					{ label: "two", chars: 30 },
				],
			},
			{ label: "other", chars: 40 },
		])

		expect(result).toEqual([
			{
				label: "server",
				tokens: 60,
				children: [
					{ label: "one", tokens: 30 },
					{ label: "two", tokens: 30 },
				],
			},
			{ label: "other", tokens: 40 },
		])
		expect(result[0].children?.reduce((sum, child) => sum + child.tokens, 0)).toBe(result[0].tokens)
	})

	it("keeps tokens on a share whose children array is empty", () => {
		expect(splitTokens(100, 100, [{ label: "server", chars: 100, children: [] }])).toEqual([
			{ label: "server", tokens: 100 },
		])
	})

	it("handles zero totals, empty shares, and an unknown parent size, and omits zero-token shares", () => {
		const shares = [
			{ label: "a", chars: 10 },
			{ label: "b", chars: 10 },
			{ label: "c", chars: 10 },
		]
		expect(splitTokens(0, 30, shares)).toEqual([])
		expect(splitTokens(10, 30, [])).toEqual([])
		expect(splitTokens(2, 0, shares)).toEqual([
			{ label: "a", tokens: 1 },
			{ label: "c", tokens: 1 },
		])
		expect(splitTokens(2, 0, shares).some((share) => share.tokens === 0)).toBe(false)
	})
})
