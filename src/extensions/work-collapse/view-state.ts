/**
 * How far work rows are opened. ctrl+o sets one global level; a click on a
 * row stores an override for that row until the next ctrl+o press.
 */

export type WorkViewLevel = "folded" | "open" | "full"

let level: WorkViewLevel = "folded"
const overrides = new Map<string, boolean>()

export function getWorkViewLevel(): WorkViewLevel {
	return level
}

/**
 * The stored level as rows see it. Full output is read from the live session
 * flag, so a stored "full" only means the rows are open.
 */
export function rowLevel(stored: WorkViewLevel): "folded" | "open" {
	return stored === "full" ? "open" : stored
}

export function isRowOpen(key: string): boolean {
	return overrides.get(key) ?? level !== "folded"
}

export function toggleRowOpen(key: string): void {
	overrides.set(key, !isRowOpen(key))
}

export function resetWorkViewState(): void {
	level = "folded"
	overrides.clear()
}

/** One ctrl+o press. With collapse off it keeps today's two-state toggle. */
export function nextExpandStep(input: {
	collapseOff: boolean
	hasRows: boolean
	toolsExpanded: boolean
	level: WorkViewLevel
}): { level: WorkViewLevel; toolsExpanded: boolean } {
	if (input.collapseOff) return { level: "folded", toolsExpanded: !input.toolsExpanded }
	// Upstream dialogs toggle full output on their own, so "full" is read from
	// the real tools-expanded flag and not from our stored level.
	if (input.toolsExpanded) return { level: "folded", toolsExpanded: false }
	if (rowLevel(input.level) === "folded" && input.hasRows) return { level: "open", toolsExpanded: false }
	return { level: "full", toolsExpanded: true }
}

export function applyExpandStep(step: { level: WorkViewLevel }): void {
	level = step.level
	overrides.clear()
}

/**
 * Apply one ctrl+o press to the UI. Returns the new tools-expanded value when
 * it changed, so the caller can drive the subagent expand state only on the
 * "full" step and never on "open".
 */
export function pressExpandKey(
	ui: { getToolsExpanded(): boolean; setToolsExpanded(expanded: boolean): void },
	input: { collapseOff: boolean; hasRows: boolean },
): boolean | undefined {
	const toolsExpanded = ui.getToolsExpanded()
	const step = nextExpandStep({ ...input, toolsExpanded, level })
	applyExpandStep(step)
	if (step.toolsExpanded === toolsExpanded) return undefined
	ui.setToolsExpanded(step.toolsExpanded)
	return step.toolsExpanded
}
