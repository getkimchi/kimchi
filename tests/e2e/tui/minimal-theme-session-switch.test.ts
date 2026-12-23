import { writeFileSync } from "node:fs"
import { expect, type Terminal, test } from "@microsoft/tui-test"
import { waitForText } from "./support/assertions.js"
import {
	harnessSettingsPath,
	PROMPT_READY,
	readHarnessSettings,
	runKimchiSession,
	TUI_TEST_CONFIG,
} from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

/**
 * Foreground color of the cell where `needle` starts. `serialize()` lists only
 * changes from the cell before, and counts rows from the top of the scrollback.
 */
function foregroundOf(terminal: Terminal, needle: string): number | undefined {
	const rows = terminal.getViewableBuffer()
	const firstRow = terminal.getBuffer().length - rows.length
	const y = rows.findLastIndex((row) => row.join("").includes(needle))
	const x = rows[y]?.join("").indexOf(needle) ?? -1
	const { shifts } = terminal.serialize()
	let color: number | undefined
	for (let row = 0; row <= y; row++) {
		const end = row === y ? x : (rows[row]?.length ?? 0) - 1
		for (let column = 0; column <= end; column++) {
			color = shifts.get(`${column},${firstRow + row}`)?.fgColor ?? color
		}
	}
	return color
}

test("prompt text stays dark on a light terminal after /clear", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "minimal-theme-session-switch",
			env: { COLORFGBG: "0;15", COLORTERM: "truecolor" },
			seedHome(homeDir) {
				const settings = { ...readHarnessSettings(homeDir), theme: "kimchi-minimal" }
				writeFileSync(harnessSettingsPath(homeDir), JSON.stringify(settings))
			},
			responses: [],
		},
		async (_fixture, trace) => {
			terminal.write("BEFORE_CLEAR")
			await waitForText(terminal, "BEFORE_CLEAR", { full: false })
			expect(foregroundOf(terminal, "BEFORE_CLEAR")).toBe(0x333333)
			terminal.write("\x15")
			await waitForText(terminal, PROMPT_READY, { full: false })

			terminal.submit("/clear")
			await waitForText(terminal, "New session started", { full: false })
			terminal.write("AFTER_CLEAR")
			await waitForText(terminal, "AFTER_CLEAR", { full: false })
			expect(foregroundOf(terminal, "AFTER_CLEAR")).toBe(0x333333)
			trace.step("the prompt keeps its dark text in the new session")
			terminal.write("\x15")
		},
	)
})
