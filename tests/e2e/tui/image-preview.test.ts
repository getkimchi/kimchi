import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { INPUT_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import type { FakeModel } from "./support/fake-openai-server.js"
import {
	harnessSettingsPath,
	readHarnessSettings,
	runKimchiSession,
	TUI_TEST_CONFIG,
} from "./support/kimchi-fixture.js"
import { makeSolidPng } from "./support/png.js"
import { captureRawTerminalOutput } from "./support/raw-terminal.js"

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

function setOnClickMode(homeDir: string): void {
	writeFileSync(
		harnessSettingsPath(homeDir),
		JSON.stringify({ ...readHarnessSettings(homeDir), userImagePreviews: "on-click" }, null, "\t"),
	)
}

function previewBorder(innerWidth: number): string {
	return `╭${"─".repeat(innerWidth)}╮`
}

function previewInnerWidth(text: string): number {
	return /╭(─+)╮/.exec(text)?.[1]?.length ?? 0
}

function hasImagePreviewBorder(text: string): boolean {
	return /[ \t]*╭─+╮\n(?:[ \t]*│[ \t]*│[ \t]*\n)+/.test(text)
}

function clickText(terminal: Terminal, text: string): void {
	const lines = viewText(terminal).split("\n")
	const row = lines.findIndex((line) => line.includes(text))
	expect(row).toBeGreaterThanOrEqual(0)
	terminal.mousePress(lines[row].indexOf(text), row)
}

test("fullscreen cursor movement hides and restores a draft preview", async ({ terminal }) => {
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
			trace.step("paste leaves the cursor after its marker and shows the preview")

			terminal.write(" ")
			await waitForText(terminal, (text) => !hasImagePreviewBorder(text), { full: false })
			trace.step("typing a space moves the cursor away and hides the preview without taking focus")

			terminal.keyLeft()
			await waitForText(terminal, hasImagePreviewBorder, { full: false })
			trace.step("moving back after the marker restores the same preview")
		},
	)
})

test("fullscreen sent on-click reveals the sent image only after a real marker click", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "image-preview-on-click",
			sessionTuiMode: "fullscreen",
			env: KITTY_ENV,
			models: [VISION_MODEL],
			initialModel: "vision",
			responses: [{ stream: ["Image received."] }],
			seedHome: (homeDir, workDir) => {
				seedDroppedImage(workDir)
				setOnClickMode(homeDir)
			},
		},
		async (fixture, trace) => {
			terminal.write(`\x1b[200~${join(fixture.workDir, "cat.png")}\x1b[201~`)
			await waitForText(terminal, "[Image #1]", { full: false })
			await waitForText(terminal, hasImagePreviewBorder, { full: false })
			trace.step("sent on-click leaves the cursor-driven draft visible before sending")

			terminal.submit("")
			await waitForText(terminal, "Image received.", { full: false })
			clickText(terminal, "[Image #1]")
			await waitForText(terminal, hasImagePreviewBorder, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			trace.step("after sending, a real marker click revealed the sent image")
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
			await waitForText(terminal, hasImagePreviewBorder, { full: false })
			const smallWidth = previewInnerWidth(viewText(terminal))
			expect(smallWidth).toBeGreaterThan(0)
			trace.step("sent image preview is visible in fullscreen")

			const rawOutput = captureRawTerminalOutput(terminal)
			const frame = previewBorder(smallWidth)
			const lines = viewText(terminal).split("\n")
			const row = lines.findIndex((line) => line.includes(frame))
			const column = lines[row]?.indexOf(frame) ?? -1
			expect(column).toBeGreaterThanOrEqual(0)
			terminal.mouseTo(column, row)
			await waitForText(terminal, () => rawOutput().includes("\x1b]22;pointer\x07"), { full: false })
			terminal.mouseTo(0, 0)
			await waitForText(terminal, () => rawOutput().includes("\x1b]22;default\x07"), { full: false })
			trace.step("moving over the image writes pointer once, then moving away restores default")

			clickText(terminal, previewBorder(smallWidth))
			await waitForText(terminal, (text) => previewInnerWidth(text) > smallWidth, {
				timeoutMs: INPUT_TIMEOUT_MS,
				full: false,
			})
			trace.step("real preview image click enlarged the sent image")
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
