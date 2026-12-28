import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import type { FakeModel } from "./support/fake-openai-server.js"
import {
	harnessSettingsPath,
	readHarnessSettings,
	runKimchiSession,
	TUI_TEST_CONFIG,
} from "./support/kimchi-fixture.js"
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

function setOnClickMode(homeDir: string): void {
	writeFileSync(
		harnessSettingsPath(homeDir),
		JSON.stringify({ ...readHarnessSettings(homeDir), userImagePreviews: "on-click" }, null, "\t"),
	)
}

function previewBorder(innerWidth: number): string {
	return `┌${"─".repeat(innerWidth)}┐`
}

function hasImagePreviewBorder(text: string): boolean {
	return [30, 60, 96].some((width) => text.includes(previewBorder(width)))
}

test("fullscreen always shows a dropped image and a real marker click expands it", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "image-preview-always-click",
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
			await waitForText(terminal, previewBorder(60), { full: false })
			trace.step("default always mode shows the configured draft preview immediately")

			const markerRow = viewText(terminal)
				.split("\n")
				.findIndex((line) => line.includes("[Image #1]"))
			expect(markerRow).toBeGreaterThanOrEqual(0)
			const markerColumn = viewText(terminal).split("\n")[markerRow].indexOf("[Image #1]")
			terminal.mousePress(markerColumn, markerRow)
			await waitForText(terminal, previewBorder(96), { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			trace.step("real marker click expanded the visible preview from 60 to 96 cells")
		},
	)
})

test("fullscreen on-click keeps a dropped image hidden until a real marker click", async ({ terminal }) => {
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
			expect(hasImagePreviewBorder(viewText(terminal))).toBe(false)
			trace.step("on-click shows the marker but no preview before interaction")

			const lines = viewText(terminal).split("\n")
			const markerRow = lines.findIndex((line) => line.includes("[Image #1]"))
			expect(markerRow).toBeGreaterThanOrEqual(0)
			terminal.mousePress(lines[markerRow].indexOf("[Image #1]"), markerRow)
			await waitForText(terminal, previewBorder(30), { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			trace.step("real marker click revealed the compact draft preview")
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
