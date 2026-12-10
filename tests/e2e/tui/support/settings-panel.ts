import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { INPUT_TIMEOUT_MS, viewText, waitForText } from "./assertions.js"
import { PROMPT_READY } from "./kimchi-fixture.js"

/** The /settings row the cursor is on, or undefined when no row is selected. */
export function selectedSettingsRow(terminal: Terminal): string | undefined {
	return viewText(terminal)
		.split("\n")
		.find((line) => line.includes("→"))
}

/** Open /settings and type `query` into its search, so the row `label` is selected. */
export async function openSettingsRow(terminal: Terminal, query: string, label: string): Promise<void> {
	terminal.write("/settings")
	await waitForText(terminal, "/settings", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
	terminal.submit("")
	await waitForText(terminal, "Type to search", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
	terminal.write(query)
	await waitForText(terminal, query, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
	// The search can match more than one row, so walk down to the wanted one.
	for (let step = 0; step < 10; step += 1) {
		if (selectedSettingsRow(terminal)?.includes(label)) return
		const before = selectedSettingsRow(terminal)
		terminal.keyDown()
		await waitForText(terminal, () => selectedSettingsRow(terminal) !== before, {
			timeoutMs: INPUT_TIMEOUT_MS,
			full: false,
		})
	}
	throw new Error(`/settings: could not select the "${label}" row`)
}

/** The value the selected "Collapse work" row shows. */
export function collapseWorkRowValue(terminal: Terminal): string | undefined {
	return selectedSettingsRow(terminal)?.match(/Collapse work\s+(\S+)/)?.[1]
}

/** Open /settings on the "Collapse work" row and return the value it shows. */
export async function readCollapseWorkSetting(terminal: Terminal): Promise<string | undefined> {
	await openSettingsRow(terminal, "collapse work", "Collapse work")
	return collapseWorkRowValue(terminal)
}

/** Press Enter on the "Collapse work" row until it shows `mode`. */
export async function cycleCollapseWorkTo(terminal: Terminal, mode: string): Promise<void> {
	for (let press = 0; press < 3 && collapseWorkRowValue(terminal) !== mode; press += 1) {
		const before = collapseWorkRowValue(terminal)
		terminal.submit("")
		await waitForText(terminal, () => collapseWorkRowValue(terminal) !== before, {
			timeoutMs: INPUT_TIMEOUT_MS,
			full: false,
		})
	}
	if (collapseWorkRowValue(terminal) !== mode) throw new Error(`Collapse work row never showed "${mode}"`)
}

export async function closeSettings(terminal: Terminal): Promise<void> {
	terminal.keyEscape()
	await waitForText(terminal, PROMPT_READY, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
}
