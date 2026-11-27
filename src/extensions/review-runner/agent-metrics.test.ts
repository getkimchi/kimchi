import { afterEach, describe, expect, it, vi } from "vitest"
import type { RunResult } from "../agents/manager/agent-runner.js"
import { reviewUsageByModel, terminalReviewStopReason } from "./agent-metrics.js"

function fixture(messages: unknown[]): Pick<RunResult, "session"> {
	// These helpers expose a narrow seam over message provider/model/usage/stopReason.
	return { session: { messages } } as unknown as Pick<RunResult, "session">
}

describe("review agent metric helpers", () => {
	afterEach(() => vi.restoreAllMocks())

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

	it("precomputes model sort keys and retains ordered usage totals", () => {
		const messages = Array.from({ length: 8 }, (_, index) => ({
			role: "assistant",
			provider: `provider-${7 - index}`,
			model: `model-${index}`,
			usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
		}))
		messages.push({
			role: "assistant",
			provider: "provider-7",
			model: "model-0",
			usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
		})
		const stringify = vi.spyOn(JSON, "stringify")
		const usage = reviewUsageByModel(fixture(messages))
		expect(stringify).toHaveBeenCalledTimes(messages.length)
		expect(usage.map((usageForModel) => usageForModel.model)).toEqual(
			Array.from({ length: 8 }, (_, index) => `model-${7 - index}`),
		)
		expect(usage.at(0)?.usage).toEqual({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 })
		expect(usage.at(-1)?.usage).toEqual({ input: 11, output: 22, cacheRead: 33, cacheWrite: 44 })
	})
})
