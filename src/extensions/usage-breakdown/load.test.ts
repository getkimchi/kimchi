import { describe, expect, it, vi } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import type { UsageBreakdownEntry } from "./attribution.js"
import { loadUsageView } from "./load.js"
import { collectSubagentUsage, type SubagentTotals } from "./subagents.js"

vi.mock("./subagents.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./subagents.js")>()
	return { ...actual, collectSubagentUsage: vi.fn(actual.collectSubagentUsage) }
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

describe("loadUsageView", () => {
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
		const getEntries = vi.fn(() => {
			calls.push("entries")
			return [firstEntry]
		})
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
			cost: 0,
			unpricedCalls: 0,
			unpricedModels: [],
			cacheWritesAsInput: false,
			unreadable: 0,
		}
		vi.mocked(collectSubagentUsage).mockImplementationOnce(() => {
			calls.push("subagents:start")
			return subagentRead.then(() => {
				calls.push("subagents:end")
				return subagentTotals
			})
		})
		const ctx = createCommandContext({
			sessionManager: {
				getEntries,
				getBranch,
				getSessionFile: () => {
					calls.push("session-file")
					return undefined
				},
			},
			model: { id: "test-model", contextWindow: 1000 },
			getContextUsage,
		})

		const pending = loadUsageView(ctx)

		await vi.waitFor(() => expect(calls).toContain("subagents:start"))
		expect(getEntries).toHaveBeenCalledTimes(1)
		expect(getBranch).toHaveBeenCalledTimes(1)
		expect(getContextUsage).toHaveBeenCalledTimes(1)
		expect(calls).toEqual(["entries", "branch", "context", "session-file", "subagents:start"])

		releaseSubagentRead()
		const view = await pending

		expect(calls).toEqual(["entries", "branch", "context", "session-file", "subagents:start", "subagents:end"])
		expect(view.used).toBe(15)
		expect(view.session.calls).toBe(1)
		expect(getBranch).toHaveBeenCalledTimes(1)
		expect(getContextUsage).toHaveBeenCalledTimes(1)
	})
})
