import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { INPUT_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import type { FakeModel } from "./support/fake-openai-server.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { makeSolidPng } from "./support/png.js"

test.use(TUI_TEST_CONFIG)

const VISION_MODEL: FakeModel = {
	slug: "vision",
	displayName: "Fake Vision",
	provider: "openai",
	reasoning: false,
	input: ["text", "image"],
	contextWindow: 8192,
	maxTokens: 1024,
}
const KITTY_ENV = { PI_IMAGE_PROTOCOL: "kitty" }

function seedDroppedImage(workDir: string): void {
	writeFileSync(join(workDir, "cat.png"), makeSolidPng(32, 32))
}

function previewBorder(innerWidth: number): string {
	return `┌${"─".repeat(innerWidth)}┐`
}

function hasImagePreviewBorder(text: string): boolean {
	return /[ \t]*┌─+┐\n(?:[ \t]*│[ \t]*│[ \t]*\n)+[ \t]*└─+┘/.test(text)
}

function clickText(terminal: Terminal, text: string): void {
	const lines = viewText(terminal).split("\n")
	const row = lines.findIndex((line) => line.includes(text))
	expect(row).toBeGreaterThanOrEqual(0)
	terminal.mousePress(lines[row].indexOf(text), row)
}

test("fullscreen shows a display-only draft preview", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "image-preview-draft",
			sessionTuiMode: "fullscreen",
			env: KITTY_ENV,
			models: [VISION_MODEL],
			initialModel: "vision",
			responses: [{ stream: ["Image received."] }],
			seedHome: (_homeDir, workDir) => seedDroppedImage(workDir),
		},
		async (fixture, trace) => {
			terminal.write(`\x1b[200~${join(fixture.workDir, "cat.png")}\x1b[201~`)
			await waitForText(terminal, "[Image #1]", { full: false })
			await waitForText(terminal, hasImagePreviewBorder, { full: false })
			trace.step("height-bounded draft preview appears above the editor without mouse interaction")
		},
	)
})

test("fullscreen shows a sent image and a real click expands it", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "image-preview-sent-click",
			sessionTuiMode: "fullscreen",
			env: KITTY_ENV,
			models: [VISION_MODEL],
			initialModel: "vision",
			responses: [{ stream: ["Image received."] }],
			seedHome: (_homeDir, workDir) => writeFileSync(join(workDir, "cat.png"), makeSolidPng(320, 32)),
		},
		async (fixture, trace) => {
			terminal.write(`\x1b[200~${join(fixture.workDir, "cat.png")}\x1b[201~`)
			await waitForText(terminal, "[Image #1]", { full: false })
			terminal.submit("")
			await waitForText(terminal, "Image received.", { full: false })
			await waitForText(terminal, previewBorder(60), { full: false })
			trace.step("sent image preview is visible in fullscreen")

			clickText(terminal, previewBorder(60))
			await waitForText(terminal, previewBorder(96), { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			trace.step("real preview image click expanded the sent image from 60 to 96 cells")
		},
	)
})

test("regular mode leaves a dropped image as a plain marker without a preview", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "image-preview-regular-marker",
			sessionTuiMode: "regular",
			env: KITTY_ENV,
			models: [VISION_MODEL],
			initialModel: "vision",
			responses: [{ stream: ["Image received."] }],
			seedHome: (_homeDir, workDir) => seedDroppedImage(workDir),
		},
		async (fixture, trace) => {
			terminal.write(`\x1b[200~${join(fixture.workDir, "cat.png")}\x1b[201~`)
			await waitForText(terminal, "[Image #1]")
			expect(hasImagePreviewBorder(viewText(terminal))).toBe(false)
			trace.step("regular mode retains only the plain image marker")
		},
	)
})
