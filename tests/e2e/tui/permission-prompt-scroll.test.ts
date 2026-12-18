/**
 * E2E TUI test: a permission prompt taller than the terminal windows its
 * command text and scrolls it instead of pushing the answer choices off
 * screen (patches/@earendil-works__pi-coding-agent@1.6.0.patch,
 * prompt-scroll.js). Before the fix, the editor dock sliced the over-tall
 * dialog from the bottom, hiding the options and key hints under a long
 * command — the user could not see what they were approving, or the answers.
 *
 * Scenario: default permission mode, a compound bash command with ~40 lines.
 * The compound approval card shows the full command as its title, which
 * overflows the 24-row terminal and must be windowed with a scroll hint.
 */

import { expect, test } from "@microsoft/tui-test"
import { STREAM_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

// The fixture default is 40 rows; 24 rows force the prompt into a window.
test.use({ ...TUI_TEST_CONFIG, rows: 24 })

const MAIN_MODEL = {
	slug: "basic",
	displayName: "Fake Basic",
	provider: "ai-enabler",
	contextWindow: 200_000,
	maxTokens: 8192,
}

const COMPOUND_CARD_HEADER = "The assistant wants to run this compound command:"
// The question line sits at the END of the prompt body: it is only visible
// after scrolling the window to the bottom.
const COMPOUND_CARD_QUESTION = "Allow the assistant to run this?"
const SCROLL_HINT = "(shift+↑/↓ to scroll)"
const RUN_ALL_OPTION = "Run all (once)"

/** 42 lines — far more than the 24-row terminal can show with the choices. */
const LONG_COMMAND = Array.from({ length: 42 }, (_, i) => `echo "step ${i}" >> build.log`).join("\n")

/** The "… x-y of z" range the windowed title shows, if present. */
function windowRange(text: string): string | undefined {
	return text.match(/… \d+-\d+ of \d+/)?.[0]
}

test("an overflowing permission prompt scrolls its command and keeps the choices visible", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "permission-prompt-scroll",
			providerId: "kimchi-dev",
			models: [MAIN_MODEL],
			// Override the fixture's yolo default so the prompt appears, and
			// keep default mode (no classifier responses to script).
			env: { KIMCHI_PERMISSIONS: "default" },
			responses: [
				{
					stream: ["Running the build steps."],
					toolCalls: [{ function: { name: "bash", arguments: JSON.stringify({ command: LONG_COMMAND }) } }],
				},
				{ stream: ["Build finished."] },
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Run the build")
			trace.step("submitted user prompt")

			await waitForText(terminal, COMPOUND_CARD_HEADER, { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("compound approval card visible")

			// The card is windowed, not overflowing: the scroll hint is on
			// screen and so is the first answer choice.
			await waitForText(terminal, SCROLL_HINT, { full: false })
			expect(viewText(terminal)).toContain(RUN_ALL_OPTION)
			trace.step("scroll hint and answer choices visible")

			// The window starts at the top of the prompt: the first command
			// line is readable, the last one is not yet — and neither is the
			// question, which sits at the end of the prompt body.
			const start = viewText(terminal)
			expect(start).toContain('echo "step 0"')
			expect(start).not.toContain('echo "step 41"')
			const rangeBefore = windowRange(start)
			expect(rangeBefore).toBeDefined()
			trace.step("window shows the prompt from the top")

			// Shift+down scrolls the prompt text without moving the selection.
			terminal.write("\x1b[1;2B")
			await waitForText(terminal, (text) => {
				const range = windowRange(text)
				return range !== undefined && range !== rangeBefore
			})
			trace.step("shift+down moved the prompt window")

			// Page down to the end (bounded: a few pages is plenty) and read
			// the last command line and the question — the whole prompt is
			// reachable, including the part that used to be cut off.
			for (let i = 0; i < 8; i++) terminal.write("\x1b[6~")
			await waitForText(terminal, 'echo "step 41"', { full: false })
			await waitForText(terminal, COMPOUND_CARD_QUESTION, { full: false })
			trace.step("paged to the end of the prompt, question visible")

			// Approving still works: Enter picks "Run all (once)" and the
			// follow-up stream renders.
			terminal.submit("")
			await waitForText(terminal, "Build finished.", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("approved with Run all (once) and follow-up streamed")
		},
	)
})

test("in fullscreen the windowed prompt fits the dock and page keys scroll it", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "permission-prompt-scroll-fullscreen",
			providerId: "kimchi-dev",
			sessionTuiMode: "fullscreen",
			models: [MAIN_MODEL],
			env: { KIMCHI_PERMISSIONS: "default" },
			responses: [
				{
					stream: ["Running the build steps."],
					toolCalls: [{ function: { name: "bash", arguments: JSON.stringify({ command: LONG_COMMAND }) } }],
				},
				{ stream: ["Build finished."] },
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Run the build")
			await waitForText(terminal, COMPOUND_CARD_HEADER, { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("compound approval card visible")

			await waitForText(terminal, SCROLL_HINT, { full: false })
			expect(viewText(terminal)).toContain(RUN_ALL_OPTION)
			// The dock allocation keeps the footer (context/status line) visible
			// while the dialog is on screen — the dialog windows to its slot.
			expect(viewText(terminal)).toContain("for commands")
			trace.step("hint, choices and footer visible")

			const rangeBefore = windowRange(viewText(terminal))
			expect(rangeBefore).toBeDefined()
			// PageDown reaches the dialog instead of scrolling the transcript.
			terminal.write("\x1b[6~")
			await waitForText(terminal, (text) => {
				const range = windowRange(text)
				return range !== undefined && range !== rangeBefore
			})
			trace.step("pageDown scrolled the prompt window")

			terminal.submit("")
			await waitForText(terminal, "Build finished.", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("approved and follow-up streamed")
		},
	)
})
