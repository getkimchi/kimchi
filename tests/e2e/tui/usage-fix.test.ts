import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { chatRequests } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

test("usage panel starts a fix turn with the reported findings", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "usage-fix",
			seedHome: (_homeDir, workDir) => {
				writeFileSync(
					join(workDir, "AGENTS.md"),
					"Review the surrounding code before changing behavior and keep every change focused.\n".repeat(120),
				)
			},
			responses: [
				{
					stream: ["First answer complete."],
					usage: { prompt_tokens: 1200, completion_tokens: 20 },
				},
				{
					stream: ["Fix review complete."],
					usage: { prompt_tokens: 1400, completion_tokens: 20 },
				},
			],
		},
		async (fixture, trace) => {
			terminal.submit("Review this session")
			await waitForText(terminal, "First answer complete.", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("first model response complete")

			terminal.write("/usage")
			await waitForText(terminal, "/usage", { timeoutMs: INPUT_TIMEOUT_MS })
			terminal.submit("")

			await expect(terminal.getByText("Worth a look")).toBeVisible()
			await expect(terminal.getByText("The rules files are large")).toBeVisible()
			await expect(terminal.getByText("f asks the agent to fix")).toBeVisible()
			trace.step("usage finding and fix hint visible")

			terminal.write("f")
			await waitForText(terminal, "Fix review complete.", { timeoutMs: STREAM_TIMEOUT_MS })

			const requests = chatRequests(fixture)
			expect(requests).toHaveLength(2)
			expect(JSON.stringify(requests[1].body)).toContain("The /usage report of this session flagged")
			trace.step("fix turn sent the recorded findings")
		},
	)
})
