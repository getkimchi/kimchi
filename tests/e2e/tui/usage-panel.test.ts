import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

test("usage panel shows context categories and dismisses on a key press", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "usage-panel",
			responses: [
				{ stream: ["Hello", " from", " fake", " Kimchi."], usage: { prompt_tokens: 1200, completion_tokens: 20 } },
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Say hello")
			await waitForText(terminal, "Hello from fake Kimchi.", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("model response complete")

			terminal.write("/usage")
			await waitForText(terminal, "/usage", { timeoutMs: INPUT_TIMEOUT_MS })
			terminal.submit("")

			await expect(terminal.getByText("Usage")).toBeVisible()
			await expect(terminal.getByText("Estimated tokens by category")).toBeVisible()
			await expect(terminal.getByText("System prompt")).toBeVisible()
			await expect(terminal.getByText("Messages")).toBeVisible()
			await expect(terminal.getByText("Free space")).toBeVisible()
			await expect(terminal.getByText("Session so far: 1 model call")).toBeVisible()
			await expect(terminal.getByText("press any key to close")).toBeVisible()
			trace.step("usage panel open")

			terminal.keyEscape()
			await waitForText(terminal, PROMPT_READY, { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("dismissed — prompt restored")
		},
	)
})
