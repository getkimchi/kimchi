import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

test("an unnamed configured model falls back to its raw id without preventing startup", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "status-line-model-id-fallback-qa",
			models: [
				// models.json makes `name` optional; omit it to exercise the real fallback.
				{ slug: "raw-model-id", displayName: undefined as unknown as string, provider: "openai" },
			],
			initialModel: "raw-model-id",
			responses: [],
		},
		async (_fixture, trace) => {
			await waitForText(terminal, "raw-model-id → ctrl+p", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			expect(viewText(terminal)).toContain("raw-model-id → ctrl+p")
			trace.step("unnamed configured model rendered its raw id")
		},
	)
})
