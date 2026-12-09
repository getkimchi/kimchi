import { describe, expect, it } from "vitest"
import { reviewOrchestratorResponseScripts } from "../e2e/tui/support/review-fixture.js"

describe("review orchestrator response scripts", () => {
	it("waits for lens and follow-up results with the currently registered tool", () => {
		const scripts = reviewOrchestratorResponseScripts(false)
		const waitCall = scripts
			.flatMap((script) => script.toolCalls ?? [])
			.find((call) => call.function.name === "wait_for_results")

		expect(waitCall).toMatchObject({
			id: "call_orchestrator_wait_for_results",
			function: { name: "wait_for_results", arguments: JSON.stringify({ timeout_seconds: 1 }) },
		})
	})
})
