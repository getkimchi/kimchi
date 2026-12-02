import { describe, expect, it } from "vitest"
import type { RunResult } from "../agents/manager/agent-runner.js"
import {
	createReviewAgentMetric,
	isReviewAgentSubmission,
	reviewUsageByModel,
	terminalReviewStopReason,
} from "./agent-metrics.js"
import type { ReviewWorktree } from "./types.js"

function fixture(messages: unknown[]): Pick<RunResult, "session" | "acceptedTermination"> {
	// These helpers expose a narrow seam over message provider/model/usage/stopReason.
	return { session: { messages } } as unknown as Pick<RunResult, "session" | "acceptedTermination">
}

describe("review agent metric helpers", () => {
	it("reads the last assistant stop reason without copying the whole message list", () => {
		const messages = [
			{ role: "assistant", stopReason: "stop" },
			{ role: "user" },
			{ role: "assistant", stopReason: "length" },
		]
		const indexed = new Proxy(messages, {
			get(target, property, receiver) {
				if (property === Symbol.iterator) throw new Error("A full message-list copy was attempted")
				return Reflect.get(target, property, receiver)
			},
		})
		expect(terminalReviewStopReason(fixture(indexed))).toBe("length")
	})

	it("treats accepted reconciliation followed by the synthetic abort as successful", () => {
		const result: RunResult = {
			...fixture([
				{ role: "assistant", stopReason: "stop" },
				{ role: "toolResult", toolName: "submit_reconciliation" },
				{ role: "assistant", stopReason: "error", errorMessage: "The operation was aborted." },
			]),
			responseText: "Correcting the disposition and resubmitting.",
			aborted: false,
			steered: false,
			acceptedTermination: true,
		}
		const metric = createReviewAgentMetric({
			runId: "run-1",
			sequence: 1,
			writer: "orchestrator",
			...{ role: "orchestrator" as const },
			// Only the path is consumed by the metric.
			worktree: {
				id: "orchestrator",
				kind: "reviewer",
				revision: "head",
				path: "/tmp/head",
				pinnedSha: "abc",
			} as ReviewWorktree,
			startedAt: 0,
			endedAt: 1,
			result,
		})

		expect(metric).toMatchObject({ aborted: false, stopReason: "stop" })
		expect(metric.error).toBeUndefined()
	})

	it("recognizes only accepted submission results", () => {
		for (const toolName of ["submit_finding", "submit_summary", "submit_reconciliation"]) {
			expect(
				isReviewAgentSubmission({
					toolName,
					status: "completed",
					rawOutput: { details: { accepted: true } },
				}),
			).toBe(true)
			expect(
				isReviewAgentSubmission({
					toolName,
					status: "completed",
					rawOutput: { details: { accepted: false } },
				}),
			).toBe(false)
		}
		expect(isReviewAgentSubmission({ toolName: "submit_finding", status: "completed" })).toBe(false)
	})

	it("uses only runner-owned lifetime usage and returns deterministic defensive copies", () => {
		const result: Pick<RunResult, "modelUsage"> = {
			modelUsage: [
				{
					provider: "provider-b",
					model: "model-b",
					usage: { input: 2_500, output: 550, cacheRead: 250, cacheWrite: 25 },
				},
				{
					provider: "provider-a",
					model: "model-a",
					usage: { input: 9_000, output: 1_000, cacheRead: 300, cacheWrite: 40 },
				},
			],
		}
		const usage = reviewUsageByModel(result)
		expect(usage).toEqual([result.modelUsage?.[1], result.modelUsage?.[0]])
		expect(usage).not.toBe(result.modelUsage)
		expect(usage[0]?.usage).not.toBe(result.modelUsage?.[1]?.usage)
		expect(reviewUsageByModel({})).toEqual([])
	})
})
