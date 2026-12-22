import { describe, expect, it, vi } from "vitest"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { emitLanguageDriftDetected, LANGUAGE_DRIFT_EVENTS, type LanguageDriftDetectedPayload } from "./events.js"

function payload(): LanguageDriftDetectedPayload {
	return {
		outcome: "drift",
		han_letters: 42,
		user_script: "latin",
		pinned: false,
		after_tool_result: false,
		thinking_level: "off",
		routed_model: "provider/model-v1",
		is_subagent: false,
		interactive: true,
	}
}

describe("emitLanguageDriftDetected", () => {
	it("emits the detection payload on the drift channel", () => {
		const { api, emitEvent } = createExtensionApi()
		const eventPayload = payload()

		emitLanguageDriftDetected(api, eventPayload)

		expect(emitEvent).toHaveBeenCalledWith(LANGUAGE_DRIFT_EVENTS.DETECTED, eventPayload)
	})

	it("emits an unsure outcome without changing the payload shape", () => {
		const { api, emitEvent } = createExtensionApi()
		const eventPayload = { ...payload(), outcome: "unsure" } satisfies LanguageDriftDetectedPayload

		emitLanguageDriftDetected(api, eventPayload)

		expect(emitEvent).toHaveBeenCalledWith(LANGUAGE_DRIFT_EVENTS.DETECTED, eventPayload)
	})

	it("does not throw when the event bus throws", () => {
		const { api } = createExtensionApi()
		vi.mocked(api.events.emit).mockImplementation(() => {
			throw new Error("event bus unavailable")
		})

		expect(() => emitLanguageDriftDetected(api, payload())).not.toThrow()
	})
})
