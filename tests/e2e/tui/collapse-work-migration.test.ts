import { readFileSync, writeFileSync } from "node:fs"
import { expect, test } from "@microsoft/tui-test"
import { STARTUP_TIMEOUT_MS, STREAM_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import {
	FAST_COMMAND,
	FINAL,
	finishedRows,
	NOTE,
	REASONING_MODELS,
	readCall,
	seedWorkFiles,
	workTurnResponses,
} from "./support/collapse-work-scenario.js"
import {
	harnessSettingsPath,
	launchKimchi,
	PROMPT_READY,
	readHarnessSettings,
	runKimchiSession,
	setCollapseWorkMode,
	TUI_TEST_CONFIG,
} from "./support/kimchi-fixture.js"
import {
	closeSettings,
	cycleCollapseWorkTo,
	openSettingsRow,
	readCollapseWorkSetting,
	selectedSettingsRow,
} from "./support/settings-panel.js"

test.use(TUI_TEST_CONFIG)

// Kimchi used to write collapseWork "off" on first run. Startup removes that
// "off" once and adds a marker, so a later "off" is the user's own choice.

/** The settings.json an older Kimchi wrote: "off" and no migration marker. */
function seedOldOff(homeDir: string, workDir: string): void {
	setCollapseWorkMode(homeDir, "off")
	seedWorkFiles(workDir)
}

test("an old off setting is migrated to all once", async ({ terminal }) => {
	const exitMarker = "COLLAPSE_WORK_MIGRATED_EXIT"
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-migrated",
			collapseWork: "unset",
			exitMarker,
			initialModel: "reasoner",
			models: REASONING_MODELS,
			seedHome: seedOldOff,
			responses: workTurnResponses(FAST_COMMAND),
		},
		async (fixture, trace) => {
			terminal.submit("Read the file and run the command")
			await waitForText(terminal, FINAL, { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, (text) => finishedRows(text).length === 1, { full: false })
			const view = viewText(terminal)
			expect(finishedRows(view)[0]).toMatch(/thought[^,]*, read 1 file, ran 1 command/)
			expect(view).not.toContain(NOTE)
			expect(view).not.toContain("Read a.txt")
			trace.step("the first start after the update folds the work into a row")

			terminal.submit("/quit")
			await waitForText(terminal, exitMarker, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			const settings = readHarnessSettings(fixture.homeDir)
			expect("collapseWork" in settings).toBe(false)
			expect(settings.collapseWorkMigration).toBe(1)
			trace.step("settings.json has the marker and no collapseWork")
		},
	)
})

test("off chosen after the migration stays off", async ({ terminal }) => {
	const firstExit = "COLLAPSE_WORK_CHOSEN_OFF_FIRST_EXIT"
	const secondExit = "COLLAPSE_WORK_CHOSEN_OFF_SECOND_EXIT"
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-chosen-off",
			collapseWork: "unset",
			exitMarker: firstExit,
			seedHome: seedOldOff,
			responses: [{ toolCalls: [readCall("r-a", 0, "a.txt")] }, { stream: [FINAL] }],
		},
		async (fixture, trace) => {
			expect(await readCollapseWorkSetting(terminal)).toBe("all")
			trace.step("the migrated user sees all")
			await cycleCollapseWorkTo(terminal, "off")
			trace.step("the user picks off")
			await closeSettings(terminal)

			// An upstream settings write after ours must keep the marker and the
			// choice, or the next start would migrate "off" away again.
			await openSettingsRow(terminal, "theme", "Theme")
			terminal.submit("")
			await waitForText(terminal, "Select a theme", { full: false })
			// The list starts with "system" and "automatic"; the third entry is a named theme.
			terminal.keyDown()
			terminal.keyDown()
			// The current theme carries a "✓" before its name.
			const themeName = () => selectedSettingsRow(terminal)?.match(/→\s+(?:✓\s+)?(\S+)/)?.[1]
			await waitForText(terminal, () => !["system", "automatic", undefined].includes(themeName()), {
				full: false,
			})
			const picked = themeName() ?? ""
			terminal.submit("")
			await waitForText(terminal, () => /Theme\s+/.test(selectedSettingsRow(terminal) ?? ""), { full: false })
			expect(selectedSettingsRow(terminal)).toContain(picked)
			trace.step("the user also changes the theme")
			await closeSettings(terminal)

			terminal.submit("/quit")
			await waitForText(terminal, firstExit, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			const afterFirst = readHarnessSettings(fixture.homeDir)
			expect(afterFirst.collapseWork).toBe("off")
			expect(afterFirst.collapseWorkMigration).toBe(1)
			expect(afterFirst.theme).toBe(picked)
			trace.step("settings.json keeps off and the marker after the theme write")

			launchKimchi(terminal, fixture, [], fixture.seedEnv, { exitMarker: secondExit })
			await waitForText(terminal, PROMPT_READY, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			terminal.submit("Read the file")
			await waitForText(terminal, FINAL, { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "Read a.txt", { full: false })
			expect(finishedRows(viewText(terminal))).toHaveLength(0)
			trace.step("after a restart the classic tool block shows")

			expect(await readCollapseWorkSetting(terminal)).toBe("off")
			await closeSettings(terminal)
			trace.step("/settings still shows off")

			terminal.submit("/quit")
			await waitForText(terminal, secondExit, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			const afterSecond = readHarnessSettings(fixture.homeDir)
			expect(afterSecond.collapseWork).toBe("off")
			expect(afterSecond.collapseWorkMigration).toBe(1)
			trace.step("the second start did not migrate the chosen off")
		},
	)
})

// Known bug: the terminal-compat startup warning (src/extensions/terminal-compat/
// startup-warning.ts) treats an unparseable settings.json as empty and writes
// back only its own lastTerminalWarnings, so the user's file is lost. The
// e2e terminal has no keyboard protocol, so that warning always fires here.
// Drop `.fail` when the warning stops overwriting a broken file.
test.fail("a settings file that cannot be parsed is left as it is", async ({ terminal }) => {
	const exitMarker = "COLLAPSE_WORK_BROKEN_FILE_EXIT"
	const broken = '{ "collapseWork": "off",'
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-broken-settings",
			collapseWork: "unset",
			exitMarker,
			seedHome: (homeDir) => writeFileSync(harnessSettingsPath(homeDir), broken),
			responses: [],
		},
		async (fixture, trace) => {
			expect(await readCollapseWorkSetting(terminal)).toBe("all")
			await closeSettings(terminal)
			trace.step("startup works and the reader falls back to all")

			terminal.submit("/quit")
			await waitForText(terminal, exitMarker, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			expect(readFileSync(harnessSettingsPath(fixture.homeDir), "utf-8")).toBe(broken)
			trace.step("the broken file is byte-for-byte unchanged")
		},
	)
})
