import { chmodSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { INPUT_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { harnessSettingsPath, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

type CellStyle = {
	fgColorMode?: number
	fgColor?: number
	dim?: number
}

/** Read the styles xterm actually rendered for `text` on the last row containing
 * `anchor`. Terminal.serialize exposes style transitions rather than cells, so
 * replay those transitions through the target row. */
function renderedStyles(terminal: Terminal, anchor: string, text = anchor): CellStyle[] {
	const serialized = terminal.serialize()
	const lines = serialized.view
		.split("\n")
		.slice(1, -1)
		.map((line) => line.slice(1, -1)) // remove serialize()'s decorative left/right border cells
	let row = -1
	for (let index = lines.length - 1; index >= 0; index--) {
		if (lines[index]?.includes(anchor)) {
			row = index
			break
		}
	}
	if (row === -1) throw new Error(`Could not find ${JSON.stringify(anchor)} in terminal:\n${serialized.view}`)
	const targetLine = lines[row]
	if (targetLine === undefined) throw new Error(`Missing terminal row ${row}`)
	const start = targetLine.indexOf(text)
	if (start === -1) throw new Error(`Could not find ${JSON.stringify(text)} on row ${JSON.stringify(targetLine)}`)

	const baseY = terminal.getCursor().baseY
	const targetY = baseY + row
	let current: CellStyle = {}
	const cells: CellStyle[] = []
	for (let y = baseY; y <= targetY; y++) {
		const width = lines[y - baseY]?.length ?? 0
		for (let x = 0; x < width; x++) {
			const shift = serialized.shifts.get(`${x},${y}`)
			if (shift) current = { ...current, ...shift }
			if (y === targetY && x >= start && x < start + text.length) {
				cells.push({ fgColorMode: current.fgColorMode, fgColor: current.fgColor, dim: current.dim })
			}
		}
	}
	expect(cells).toHaveLength(text.length)
	return cells
}

function expectModelMatchesShortcut(terminal: Terminal): CellStyle {
	const model = renderedStyles(terminal, "basic → ctrl+p", "basic")
	const shortcut = renderedStyles(terminal, "basic → ctrl+p", "→ ctrl+p")
	const shortcutStyle = shortcut[0]
	const modelStyle = model[0]
	if (!shortcutStyle || !modelStyle) throw new Error("Missing rendered model or shortcut cells")
	expect(shortcutStyle.fgColorMode).toBeDefined()
	for (const cell of model) expect(cell).toEqual(shortcutStyle)
	return modelStyle
}

test("model uses the dim status-line role and survives narrow-terminal compaction", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{ artifactName: "status-line-model-styling", responses: [] },
		async (_fixture, trace) => {
			await waitForText(terminal, "basic → ctrl+p", { timeoutMs: INPUT_TIMEOUT_MS })
			const wideStyle = expectModelMatchesShortcut(terminal)
			trace.step(`wide: model and shortcut share dim style ${JSON.stringify(wideStyle)}`)

			terminal.resize(40, TUI_TEST_CONFIG.rows)
			await waitForText(
				terminal,
				(text) => text.includes("basic") && text.includes("0% ctx") && !viewText(terminal).includes("→ ctrl+p"),
				{ timeoutMs: INPUT_TIMEOUT_MS },
			)
			const narrowStyle = renderedStyles(terminal, "basic", "basic")[0]
			if (!narrowStyle) throw new Error("Missing narrow-terminal model cells")
			expect(narrowStyle).toEqual(wideStyle)
			trace.step(`narrow: model remains ${JSON.stringify(narrowStyle)}; shortcut hints compacted away`)
		},
	)
})

test("custom status-line script controls use the same dim model role", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "status-line-script-model-styling",
			responses: [],
			seedHome(homeDir) {
				const script = join(homeDir, "status-script.sh")
				writeFileSync(script, "#!/bin/sh\nprintf 'custom-status\\n'\n")
				chmodSync(script, 0o755)
				const path = harnessSettingsPath(homeDir)
				const settings = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>
				settings.statusLine = { ...(settings.statusLine as Record<string, unknown>), command: script }
				writeFileSync(path, JSON.stringify(settings, null, "\t"))
			},
		},
		async (_fixture, trace) => {
			await waitForText(terminal, "custom-status", { timeoutMs: INPUT_TIMEOUT_MS })
			await waitForText(terminal, "basic → ctrl+p", { timeoutMs: INPUT_TIMEOUT_MS })
			const style = expectModelMatchesShortcut(terminal)
			trace.step(`script controls: model and shortcut share dim style ${JSON.stringify(style)}`)
		},
	)
})
