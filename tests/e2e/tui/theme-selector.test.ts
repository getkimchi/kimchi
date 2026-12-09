import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { harnessSettingsPath, PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

/**
 * TUI E2E tests for the /theme command (themeSelectorExtension).
 *
 * The theme selector is a built-in extension registered in cli.ts — no
 * --extension flag is required. The command opens a SelectList over all
 * available themes with live preview on arrow-key navigation. Tests here
 * cover the surface added by the kimchi-dev patch to pi-coding-agent:
 *
 *   - previewTheme(name) — live preview without persisting (on arrow keys /
 *                          on cancel)
 *   - showError(message) — error overlay on failed setTheme (hard to exercise
 *                          with a valid theme list, so not tested here)
 *
 * None of these tests require an LLM response; responses: [] is intentional.
 */

test("theme selector opens and shows available themes", async ({ terminal }) => {
	await runKimchiSession(terminal, { artifactName: "theme-selector-opens", responses: [] }, async (_fixture, trace) => {
		// Write then submit separately so the command is visible before Enter
		// fires — a one-shot submit races startup and can be lost.
		terminal.write("/theme")
		await waitForText(terminal, "/theme", { timeoutMs: INPUT_TIMEOUT_MS })
		trace.step("typed /theme")
		terminal.submit("")
		await waitForText(terminal, "Theme", { timeoutMs: INPUT_TIMEOUT_MS })
		trace.step("theme selector open")

		// The heading and description should be visible.
		await expect(terminal.getByText("Theme")).toBeVisible()
		await expect(terminal.getByText("Select color theme")).toBeVisible()
		trace.step("heading and description visible")

		// Close via Escape to leave the session in a clean state.
		terminal.keyEscape()
		await waitForText(terminal, PROMPT_READY, { timeoutMs: INPUT_TIMEOUT_MS })
		trace.step("returned to prompt")
	})
})

test("yellow theme loads and persists through the selector", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "theme-selector-yellow",
			responses: [],
			seedHome: (homeDir) => {
				const settingsPath = harnessSettingsPath(homeDir)
				const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>
				writeFileSync(settingsPath, JSON.stringify({ ...settings, theme: "yellow" }, null, "\t"))
			},
		},
		async (fixture, trace) => {
			const bundledTheme = JSON.parse(readFileSync(join(fixture.agentDir, "themes", "yellow.json"), "utf-8")) as {
				name: string
			}
			expect(bundledTheme.name).toBe("yellow")
			trace.step("yellow theme copied into the harness directory")

			terminal.write("/theme")
			await waitForText(terminal, "/theme", { timeoutMs: INPUT_TIMEOUT_MS })
			terminal.submit("")
			await waitForText(terminal, "Theme", { timeoutMs: INPUT_TIMEOUT_MS })
			await expect(terminal.getByText("yellow")).toBeVisible()
			trace.step("yellow theme loaded and visible in selector")

			terminal.submit("")
			await waitForText(terminal, PROMPT_READY, { timeoutMs: INPUT_TIMEOUT_MS })
			expect(terminal.getByText("Error")).not.toBeVisible()
			const settings = JSON.parse(readFileSync(harnessSettingsPath(fixture.homeDir), "utf-8")) as { theme?: string }
			expect(settings.theme).toBe("yellow")
			trace.step("yellow theme selected and persisted")
		},
	)
})

test("theme selector escape cancels and restores prompt", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{ artifactName: "theme-selector-escape", responses: [] },
		async (_fixture, trace) => {
			terminal.write("/theme")
			await waitForText(terminal, "/theme", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("typed /theme")
			terminal.submit("")
			await waitForText(terminal, "Theme", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("theme selector open")

			// Navigate down to trigger a previewTheme call, then escape.
			terminal.keyDown()
			trace.step("navigated down (live preview)")

			terminal.keyEscape()
			await waitForText(terminal, PROMPT_READY, { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("escape cancelled — prompt restored")

			// Ensure no error overlay leaked into the view.
			expect(terminal.getByText("Error")).not.toBeVisible()
		},
	)
})

test("theme selector enter confirms selection and returns to prompt", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{ artifactName: "theme-selector-confirm", responses: [] },
		async (_fixture, trace) => {
			terminal.write("/theme")
			await waitForText(terminal, "/theme", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("typed /theme")
			terminal.submit("")
			await waitForText(terminal, "Theme", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("theme selector open")

			// Confirm selection on the pre-highlighted (current) theme.
			terminal.submit("")
			await waitForText(terminal, PROMPT_READY, { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("enter confirmed — prompt restored")

			// No error overlay after a valid selection.
			expect(terminal.getByText("Error")).not.toBeVisible()
		},
	)
})
