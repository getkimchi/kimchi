import { expect, Key, test } from "@microsoft/tui-test"
import { poll } from "@microsoft/tui-test/lib/utils/poll.js"
import { fullText, viewText, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { reviewResponseScripts, seedReviewRepository } from "./support/review-fixture.js"

test.use(TUI_TEST_CONFIG)

const QUESTION = "This project is not trusted. Run repository code in this exact change?"

test("Escape closes the change-trust prompt", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "review-trust-escape",
			gitInit: true,
			extraArgs: ["--yolo", "--no-approve", "--plan=false", "--enable-experimental-features"],
			seedHome: (_homeDir, workDir) => seedReviewRepository(workDir),
			responses: reviewResponseScripts(),
		},
		async () => {
			terminal.submit("/review working-tree --lens spec")
			await waitForText(terminal, QUESTION, { full: true })
			terminal.keyEscape()
			const closed = await poll(() => !viewText(terminal).includes(QUESTION), 100, 3_000)
			if (!closed) {
				terminal.keyPress(Key.Enter)
				await waitForText(terminal, "Review failed: Review interrupted by the user.", { full: true })
			}
			expect(closed).toBe(true)
			expect(fullText(terminal)).not.toContain("Review cancelled.")
		},
	)
})
