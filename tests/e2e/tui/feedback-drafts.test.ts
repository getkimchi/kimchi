import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { harnessSettingsPath, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

test("draft_feedback opens a local queue that supports editing and confirmed discard", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "feedback-drafts-queue",
			responses: [
				{
					toolCalls: [
						{
							id: "feedback-call",
							function: {
								name: "draft_feedback",
								arguments: JSON.stringify({
									title: "Feedback draft from E2E",
									area: "ui",
									details: "Local queue test.",
									evidence: "Redacted tool excerpt.",
									secondThoughts: "Optional corrected context.",
								}),
							},
						},
					],
				},
				{ stream: ["Draft ready for local review."] },
			],
			seedHome(homeDir) {
				const path = harnessSettingsPath(homeDir)
				const settings = JSON.parse(readFileSync(path, "utf8")) as { resources?: Record<string, boolean> }
				settings.resources = { ...settings.resources, "extensions.feedback-drafts": true }
				writeFileSync(path, JSON.stringify(settings, null, "\t"))
			},
		},
		async (fixture) => {
			const directory = join(fixture.agentDir, "feedback", "drafts")
			const drafts = () =>
				readdirSync(directory)
					.filter((file) => file.endsWith(".json"))
					.map(
						(file) =>
							JSON.parse(readFileSync(join(directory, file), "utf8")) as {
								title: string
								details: string
								evidence?: string
								secondThoughts?: string
							},
					)

			terminal.submit("Draft a report for local review.")
			await waitForText(terminal, "Send feedback? Feedback draft from E2E", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "1 review · 2 twice open issue · 0 later")
			expect(drafts()).toHaveLength(1)

			terminal.write("0")
			terminal.submit("/feedback")
			await waitForText(terminal, "Feedback drafts (local only)")
			terminal.submit("")
			await waitForText(terminal, "Review / edit")
			await waitForText(terminal, "Local draft · not sent")
			await waitForText(terminal, "What happened")
			await waitForText(terminal, "Second thoughts")
			terminal.submit("")
			await waitForText(terminal, "Feedback title")
			terminal.write("E2EEDIT ")
			terminal.submit("")
			for (const caption of ["Feedback area", "Feedback details", "Feedback evidence", "Second thoughts"]) {
				await waitForText(terminal, caption)
				terminal.submit("")
			}
			await waitForText(terminal, "Discard")
			const saved = drafts()[0]
			expect(saved?.title).toContain("E2EEDIT")
			expect(saved).toMatchObject({
				details: "Local queue test.",
				evidence: "Redacted tool excerpt.",
				secondThoughts: "Optional corrected context.",
			})
			terminal.keyDown()
			terminal.keyDown()
			terminal.submit("")
			await waitForText(terminal, "Discard feedback draft?")
			terminal.submit("")
			await waitForText(terminal, "Feedback draft discarded.")
			expect(drafts()).toEqual([])
		},
	)
})
