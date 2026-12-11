import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { STARTUP_TIMEOUT_MS, STREAM_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import {
	ALPHA,
	COOKING_PHRASE,
	FINAL,
	finishedRows,
	NOTE,
	REASONING_MODELS,
	readCall,
	SECRET,
	SLOW_COMMAND,
	seedWorkFiles,
	workTurnResponses,
} from "./support/collapse-work-scenario.js"
import {
	harnessSettingsPath,
	readHarnessSettings,
	runKimchiSession,
	setCollapseWorkMode,
	TUI_TEST_CONFIG,
} from "./support/kimchi-fixture.js"
import { closeSettings, readCollapseWorkSetting } from "./support/settings-panel.js"

test.use(TUI_TEST_CONFIG)

// The default view for users who never chose a Collapse work mode: "all"
// with quiet work. The fixture pins "off", so these specs opt out of the pin.

test("a fresh user gets collapse work all with quiet work", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-default-all",
			collapseWork: "unset",
			initialModel: "reasoner",
			models: REASONING_MODELS,
			seedHome: (_homeDir, workDir) => seedWorkFiles(workDir),
			responses: workTurnResponses(SLOW_COMMAND),
		},
		async (_fixture, trace) => {
			terminal.submit("Read the file and run the command")
			await waitForText(terminal, COOKING_PHRASE, { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "running 1 command", { full: false })
			const running = viewText(terminal)
			expect(running).not.toContain(SECRET)
			expect(running).not.toContain("sleep 3")
			expect(running).not.toContain("No output yet")
			expect(running).not.toMatch(/Running command/)
			trace.step("while the command runs: a cooking phrase on the status line, no thinking text, no live block")

			await waitForText(terminal, FINAL, { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, (text) => finishedRows(text).length === 1, { full: false })
			const done = viewText(terminal)
			const [row] = finishedRows(done)
			expect(row).toMatch(/Worked for .*thought[^,]*, read 1 file, ran 1 command/)
			expect(done).not.toContain(NOTE)
			expect(done).not.toContain(SECRET)
			expect(done).not.toContain("Read a.txt")
			trace.step("one Worked for row with thought and both tools, the note folded, the answer shown")

			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, "Read a.txt", { full: false })
			expect(viewText(terminal)).not.toContain(ALPHA)
			trace.step("ctrl+o opens the row with tool headers")

			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, ALPHA, { full: false })
			trace.step("ctrl+o again shows full output")

			terminal.keyPress("o", { ctrl: true })
			await waitForText(
				terminal,
				(text) => finishedRows(text).length === 1 && !text.includes(ALPHA) && !text.includes("Read a.txt"),
				{ full: false },
			)
			trace.step("ctrl+o a third time folds the row again")

			expect(await readCollapseWorkSetting(terminal)).toBe("all")
			trace.step("/settings shows Collapse work all")
			await closeSettings(terminal)
		},
	)
})

test("collapse work tools is not migrated and keeps the notes between tools", async ({ terminal }) => {
	const interim = "TOOLS_INTERIM_NOTE"
	const toolsFinal = "TOOLS_MODE_COMPLETE"
	const exitMarker = "COLLAPSE_WORK_TOOLS_EXIT"
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-tools-not-migrated",
			collapseWork: "unset",
			exitMarker,
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "tools")
				for (const name of ["a", "b", "c", "d"]) writeFileSync(join(workDir, `${name}.txt`), `${name}\n`)
			},
			responses: [
				{ toolCalls: [readCall("r-a", 0, "a.txt"), readCall("r-b", 1, "b.txt")] },
				{ stream: [interim], toolCalls: [readCall("r-c", 0, "c.txt"), readCall("r-d", 1, "d.txt")] },
				{ stream: [toolsFinal] },
			],
		},
		async (fixture, trace) => {
			expect(await readCollapseWorkSetting(terminal)).toBe("tools")
			await closeSettings(terminal)
			trace.step("/settings still shows tools")

			terminal.submit("Read the four files")
			await waitForText(terminal, toolsFinal, { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, (text) => finishedRows(text).length === 2, { full: false })
			expect(viewText(terminal)).toContain(interim)
			trace.step("two rows with the note between them")

			terminal.submit("/quit")
			await waitForText(terminal, exitMarker, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			const settings = readHarnessSettings(fixture.homeDir)
			expect(settings.collapseWork).toBe("tools")
			expect(settings.collapseWorkMigration).toBe(1)
			trace.step("settings.json keeps tools and gets the marker")
		},
	)
})

test("a first run writes no collapseWork key", async ({ terminal }) => {
	const exitMarker = "COLLAPSE_WORK_FIRST_RUN_EXIT"
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-first-run",
			collapseWork: "unset",
			exitMarker,
			// Without the file, startup takes the real first-run path and writes it.
			seedHome: (homeDir) => rmSync(harnessSettingsPath(homeDir)),
			responses: [],
		},
		async (fixture, trace) => {
			expect(await readCollapseWorkSetting(terminal)).toBe("all")
			await closeSettings(terminal)
			trace.step("/settings shows Collapse work all on the first run")

			terminal.submit("/quit")
			await waitForText(terminal, exitMarker, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			const settings = readHarnessSettings(fixture.homeDir)
			// The fixture never writes a theme, so this proves the first-run seed wrote the file.
			expect(settings.theme).toBe("kimchi-minimal")
			expect("collapseWork" in settings).toBe(false)
			expect(settings.collapseWorkMigration).toBe(1)
			trace.step("the first-run settings.json has the marker and no collapseWork")
		},
	)
})
