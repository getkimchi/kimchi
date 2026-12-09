import { expect, test } from "@microsoft/tui-test"
import { STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { chatRequests } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

test("/find shows semantic command suggestions in the terminal", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "find-command",
			responses: [{ stream: ['{"matches":[{"command":"status","reason":"shows organization identity"}]}'] }],
		},
		async (fixture, trace) => {
			terminal.submit("/find org_id")
			await waitForText(terminal, "/status — shows organization identity", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("suggestion rendered")

			// The suggestion is a direct model lookup, not an agent turn with tools.
			const chat = chatRequests(fixture)
			expect(chat).toHaveLength(1)
			expect(JSON.stringify(chat[0].body)).toContain("org_id")
		},
	)
})
