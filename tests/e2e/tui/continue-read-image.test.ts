// Read-image previews render under a folded read row, enlarge on a click, and
// come back on --continue replay without breaking the session. The PTY harness
// reports TERM=xterm-256color, so PI_IMAGE_PROTOCOL=kitty forces the image path
// on both launches and lets the test assert the emitted image transmission.

import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import {
	fullText,
	previewInnerWidth,
	STARTUP_TIMEOUT_MS,
	STREAM_TIMEOUT_MS,
	viewText,
	waitForText,
	waitForTurnToSettle,
} from "./support/assertions.js"
import { launchKimchi, PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { makeSolidPng } from "./support/png.js"
import { captureRawTerminalOutput } from "./support/raw-terminal.js"

test.use(TUI_TEST_CONFIG)

const VISION_MODEL = { slug: "vision", displayName: "Fake Vision", input: ["text", "image"] as ("text" | "image")[] }
const KITTY_ENV = { PI_IMAGE_PROTOCOL: "kitty" }

function hasImageAfterFoldedReadSummary(output: string): boolean {
	const summary = output.indexOf("read 1 file")
	return summary >= 0 && output.indexOf("a=T") > summary
}

test("read-image previews render inline and return on session replay", async ({ terminal }) => {
	const exitMarker = "__CONTINUE_READ_IMAGE_EXITED__"
	await runKimchiSession(
		terminal,
		{
			artifactName: "continue-read-image",
			sessionTuiMode: "fullscreen",
			collapseWork: "tools",
			models: [VISION_MODEL],
			initialModel: VISION_MODEL.slug,
			env: KITTY_ENV,
			exitMarker,
			seedHome: (_homeDir, workDir) => {
				writeFileSync(join(workDir, "shot.png"), makeSolidPng(320, 64))
			},
			responses: [
				{
					toolCalls: [
						{
							id: "call_read_image",
							function: { name: "read", arguments: JSON.stringify({ path: "shot.png" }) },
						},
					],
				},
				{ stream: ["Read the screenshot."] },
				{ stream: ["Resumed and healthy."] },
			],
		},
		async (fixture, trace) => {
			terminal.resize(120, 60)
			const rawOutput = captureRawTerminalOutput(terminal)
			const outputBeforeRead = rawOutput().length
			terminal.submit("Inspect the prepared image.")
			await waitForText(terminal, "Read the screenshot.", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForTurnToSettle(fixture.fake.requests)
			expect(fullText(terminal)).not.toContain("[Image #1]")
			await waitForText(terminal, "read 1 file", { full: false })
			await waitForText(terminal, () => hasImageAfterFoldedReadSummary(rawOutput().slice(outputBeforeRead)), {
				full: false,
			})
			trace.step("collapsed read result emitted its framed image preview")

			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, "(ctrl+o for full output)", { full: false })
			const smallWidth = previewInnerWidth(viewText(terminal))
			const lines = viewText(terminal).split("\n")
			const imageRow = lines.findIndex((line) => line.includes("╭"))
			expect(smallWidth).toBeGreaterThan(0)
			expect(imageRow).toBeGreaterThanOrEqual(0)
			terminal.mousePress((lines[imageRow]?.indexOf("╭") ?? 0) + 1, imageRow + 1)
			await waitForText(terminal, (text) => previewInnerWidth(text) > smallWidth, { full: false })
			trace.step("ctrl+o opens the row and a real image click enlarges only the preview")

			terminal.submit("/quit")
			await waitForText(terminal, exitMarker, { timeoutMs: STARTUP_TIMEOUT_MS })

			const outputBeforeResume = rawOutput().length
			// Relaunch with --continue, exactly the reported flow. launchKimchi's
			// extraEnv defaults to {}, so force kitty on the resumed leg again.
			launchKimchi(terminal, fixture, ["--continue"], KITTY_ENV)
			await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			await waitForText(terminal, () => hasImageAfterFoldedReadSummary(rawOutput().slice(outputBeforeResume)), {
				timeoutMs: STARTUP_TIMEOUT_MS,
				full: false,
			})
			trace.step("resume replayed the framed image preview")

			terminal.submit("still alive?")
			await waitForText(terminal, "Resumed and healthy.", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForTurnToSettle(fixture.fake.requests)
			trace.step("resumed session accepts a new turn")
		},
	)
})
