import type { AssistantMessage } from "@earendil-works/pi-ai"
// Requires the pnpm patch in patches/ to be applied; the root export resolves to the patched dist.
import { type GenerateBranchSummaryOptions, generateBranchSummary } from "@earendil-works/pi-coding-agent"
import { describe, expect, it } from "vitest"

const RESPONSE: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "Summary" }],
	api: "openai-completions",
	provider: "test",
	model: "test-model",
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: Date.now(),
}

function testModel(maxTokens: number): GenerateBranchSummaryOptions["model"] {
	return {
		id: "test-model",
		name: "Test model",
		provider: "test",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:9/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens,
	}
}

describe("upstream branch-summary output cap", () => {
	it.each([
		{ name: "uses 80% of the default reserve", reserveTokens: undefined, modelMaxTokens: 131_072, expected: 13_107 },
		{ name: "uses 80% of a custom reserve", reserveTokens: 20_000, modelMaxTokens: 131_072, expected: 16_000 },
		{ name: "respects a lower model output limit", reserveTokens: undefined, modelMaxTokens: 8_192, expected: 8_192 },
		{
			name: "uses the reserve when the model has no output limit",
			reserveTokens: 25_001,
			modelMaxTokens: 0,
			expected: 20_000,
		},
		{
			name: "normalizes a zero reserve to the default reserve",
			reserveTokens: 0,
			modelMaxTokens: 131_072,
			expected: 13_107,
		},
		{
			name: "normalizes a negative reserve to the default reserve",
			reserveTokens: -500,
			modelMaxTokens: 131_072,
			expected: 13_107,
		},
		{
			name: "normalizes NaN to the default reserve",
			reserveTokens: Number.NaN,
			modelMaxTokens: 131_072,
			expected: 13_107,
		},
		{
			name: "normalizes positive infinity to the default reserve",
			reserveTokens: Infinity,
			modelMaxTokens: 131_072,
			expected: 13_107,
		},
		{
			name: "normalizes negative infinity to the default reserve",
			reserveTokens: -Infinity,
			modelMaxTokens: 131_072,
			expected: 13_107,
		},
	])("$name", async ({ reserveTokens, modelMaxTokens, expected }) => {
		let actualMaxTokens: number | undefined
		const streamFn: NonNullable<GenerateBranchSummaryOptions["streamFn"]> = async (_model, _context, options) => {
			if (!options) throw new Error("expected summarization request options")
			actualMaxTokens = options.maxTokens
			return { result: async () => RESPONSE } as never
		}

		const result = await generateBranchSummary(
			[
				{
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "2026-12-02T12:00:00.000Z",
					message: { role: "user", content: "Summarize this branch", timestamp: 1 },
				},
			],
			{
				model: testModel(modelMaxTokens),
				signal: new AbortController().signal,
				reserveTokens,
				streamFn,
			},
		)

		expect(result.error).toBeUndefined()
		expect(actualMaxTokens).toBe(expected)
	})

	it.each([
		{ name: "zero", reserveTokens: 0 },
		{ name: "negative", reserveTokens: -500 },
		{ name: "NaN", reserveTokens: Number.NaN },
		{ name: "positive infinity", reserveTokens: Infinity },
		{ name: "negative infinity", reserveTokens: -Infinity },
	])("bounds the input budget for $name", async ({ reserveTokens }) => {
		let prompt = ""
		const streamFn: NonNullable<GenerateBranchSummaryOptions["streamFn"]> = async (_model, context, _options) => {
			for (const message of context.messages) {
				if (message.role !== "user") continue
				if (typeof message.content === "string") {
					prompt += message.content
				} else {
					for (const block of message.content) {
						if (block.type === "text") prompt += block.text
					}
				}
			}
			return { result: async () => RESPONSE } as never
		}

		await generateBranchSummary(
			[
				{
					type: "message",
					id: "oversized-old",
					parentId: null,
					timestamp: "2026-12-02T12:00:00.000Z",
					message: { role: "user", content: "stale-marker ".repeat(100_000), timestamp: 1 },
				},
				{
					type: "message",
					id: "eligible-recent",
					parentId: "oversized-old",
					timestamp: "2026-12-02T12:01:00.000Z",
					message: { role: "user", content: "recent-marker", timestamp: 2 },
				},
			],
			{
				model: testModel(131_072),
				signal: new AbortController().signal,
				reserveTokens,
				streamFn,
			},
		)

		expect(prompt).toContain("recent-marker")
		expect(prompt).not.toContain("stale-marker")
	})
})
