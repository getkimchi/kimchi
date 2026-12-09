import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import thinkingStepsExtension from "./index.js"
import { getLastThinkingDuration, getThinkingDuration, getThinkingSpan, resetThinkingStepsViewState } from "./state.js"

const message = { role: "assistant", timestamp: 4242, content: [] }
const update = (type: string) => ({ type: "message_update", message, assistantMessageEvent: { type, contentIndex: 0 } })

describe("thinking duration events", () => {
	let harness: ReturnType<typeof createExtensionApi>

	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(10_000)
		resetThinkingStepsViewState()
		harness = createExtensionApi()
		thinkingStepsExtension(harness.api)
	})

	afterEach(() => {
		vi.useRealTimers()
		resetThinkingStepsViewState()
	})

	it("records the span when thinking ends", async () => {
		await harness.emit("message_update", update("thinking_start"))
		vi.setSystemTime(13_000)
		await harness.emit("message_update", update("thinking_end"))
		expect(getThinkingSpan(4242)).toEqual({ startedAt: 10_000, endedAt: 13_000 })
		expect(getLastThinkingDuration()).toEqual({ messageTimestamp: 4242, durationMs: 3_000 })
	})

	it("records the time of thinking cut off by an abort, without making it the last one", async () => {
		const lastBefore = getLastThinkingDuration()
		await harness.emit("message_update", update("thinking_start"))
		vi.setSystemTime(12_000)
		await harness.emit("message_end", { type: "message_end", message })
		expect(getThinkingDuration(4242)).toBe(2_000)
		expect(getLastThinkingDuration()).toEqual(lastBefore)
	})

	it("does not record again at message end when thinking ended normally", async () => {
		await harness.emit("message_update", update("thinking_start"))
		vi.setSystemTime(13_000)
		await harness.emit("message_update", update("thinking_end"))
		vi.setSystemTime(20_000)
		await harness.emit("message_end", { type: "message_end", message })
		expect(getThinkingSpan(4242)).toEqual({ startedAt: 10_000, endedAt: 13_000 })
	})
})
