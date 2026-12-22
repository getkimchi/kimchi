import { describe, expect, it, vi } from "vitest"
import {
	CONTEXT_ASSEMBLY_ENTRY_TYPE,
	CONTEXT_ASSEMBLY_SCHEMA_VERSION,
	type ContextAssemblyEntry,
} from "../context-assembly.js"
import type { UsageBreakdownEntry } from "./attribution.js"
import { buildUsageView } from "./view-model.js"

vi.mock("./names.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./names.js")>()
	return {
		...actual,
		splitTokens: (...args: Parameters<typeof actual.splitTokens>) =>
			actual.splitTokens(...args).map((share) => (share.children === undefined ? share : { ...share, children: [] })),
	}
})

describe("buildUsageView empty named children", () => {
	it("keeps the group total when split figures have an empty children array", () => {
		const tool = {
			name: "mcp__server__search",
			descriptionChars: 0,
			schemaChars: 0,
			tokensEstimated: 5,
		}
		const context: ContextAssemblyEntry = {
			schemaVersion: CONTEXT_ASSEMBLY_SCHEMA_VERSION,
			reason: "prefix-change",
			promptHash: "prompt",
			prefixHash: "prefix",
			systemPrompt: { chars: 0, tokensEstimated: 0 },
			tools: [tool],
		}
		const usage: UsageBreakdownEntry = {
			schemaVersion: 1,
			model: "test-model",
			provider: "test",
			timestamp: 1,
			stopReason: "stop",
			usage: { input: 20, output: 0, cacheRead: 0, cacheWrite: 0 },
			measured: true,
			charsPerToken: 4,
			input: [{ category: "mcpTools", chars: tool.name.length, input: 20 }],
			output: [],
		}
		const entries = [
			{ type: "custom", customType: CONTEXT_ASSEMBLY_ENTRY_TYPE, data: context },
			{ type: "custom", customType: "usage_breakdown", data: usage },
		]

		const view = buildUsageView({
			sessionEntries: entries,
			branchEntries: entries,
			contextUsage: undefined,
			model: "test-model",
			modelContextWindow: 100_000,
		})
		const mcpTools = view.rows.find((row) => row.group === "mcpTools")

		expect(mcpTools).toMatchObject({ now: 20, session: 20 })
		expect(mcpTools?.children).toMatchObject([{ label: "server", now: 20, session: 20, children: [] }])
	})
})
