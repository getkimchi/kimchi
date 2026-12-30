import type { ExtensionAPI, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent"
import {
	AssistantMessageComponent,
	keyText,
	SettingsSelectorComponent,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent"
import { Box, type Component, Container, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui"
import { ToolBlockView } from "../components/tool-block.js"
import { formatThinkingTime } from "./format.js"
import { brailleFrameAt } from "./spinner.js"
import {
	appendFoldedReadImagePreviews,
	frameToolBlockLines,
	handleImagePreviewMouse,
	hasWorkedDuration,
	isBlankLine,
	isToolExecutionLike,
	type ToolBackgroundMode,
} from "./tool-rendering.js"
import type { ImagePreviewHitRegion } from "./user-image-preview-row.js"
import { WORK_COLLAPSE_EVENTS, type WorkCollapseSettingChangedPayload } from "./work-collapse/events.js"
import type { FoldMemberPlacement, FoldPlan, FoldRole, FoldSegment, FoldToolUnit } from "./work-collapse/fold-plan.js"
import { getFoldPlan, invalidateFoldPlans, resetFoldPlanCache } from "./work-collapse/fold-units.js"
import { messagePartKind } from "./work-collapse/message-parts.js"
import {
	collapseWorkProjectTrustedFor,
	currentCollapseWorkCwd,
	getCollapseWorkMode,
	invalidateCollapseWorkModeCache,
	setCollapseWorkSessionCwd,
} from "./work-collapse/mode.js"
import { invalidateQuietWorkCache, isQuietWorkActive } from "./work-collapse/quiet-work.js"
import {
	formatRowFooterLine,
	getRowHeight,
	ROW_FRAME_CELLS,
	recordRowMemberHeight,
	rowFooterFits,
	shouldShowRowFooter,
	terminalRowsOrDefault,
} from "./work-collapse/row-footer.js"
import { type Category, classifyTool } from "./work-collapse/tool-category.js"
import {
	getWorkViewLevel,
	isRowOpen,
	resetWorkViewState,
	rowLevel,
	toggleRowOpen,
	type WorkViewLevel,
} from "./work-collapse/view-state.js"
import {
	COLLAPSE_WORK_MODES,
	isCollapseWorkMode,
	isCollapseWorkOverriddenByProject,
	writeCollapseWorkMode,
} from "./work-collapse-settings.js"

// ---------------------------------------------------------------------------
// Session-scoped state
// ---------------------------------------------------------------------------

// The prototype patches below are installed process-wide, so every global in
// this module assumes a SINGLE interactive session per process: `session_start`
// resets all of them (cwd, settings cache, row view state) so a new session can
// never inherit the previous one's state.

/** `ctx.ui.notify`, captured at `session_start` for `/settings` write failures. */
let sessionNotify: ((message: string, type?: "info" | "warning" | "error") => void) | undefined

/** `pi.events`, stored at registration to publish setting changes. */
let workCollapseEvents: Pick<ExtensionAPI["events"], "emit"> | undefined

/** `ctx.ui` captured at `session_start`; its `theme` getter follows theme switches. */
let sessionUi: Pick<ExtensionUIContext, "theme" | "getToolsExpanded"> | undefined

/** `ctx.isIdle`, captured at `session_start`. Tells a running tool from an interrupted one. */
let sessionIsIdle: (() => boolean) | undefined

/**
 * The longest time each running row showed, by row key. A finished row starts
 * from it, so its time never goes backwards. Keyed by call id, not component:
 * ctrl+t rebuilds the components.
 */
const shownElapsed = new Map<string, number>()

/** Reset every session-scoped global. Called from `session_start` (and tests). */
export function resetToolGroupingSessionState(cwd?: string): void {
	setCollapseWorkSessionCwd(cwd)
	invalidateQuietWorkCache()
	sessionNotify = undefined
	sessionUi = undefined
	sessionIsIdle = undefined
	resetWorkViewState()
	resetFoldPlanCache()
	shownElapsed.clear()
}

// ---------------------------------------------------------------------------
// formatSummary
// ---------------------------------------------------------------------------

const PAST: Record<Category, (n: number) => string> = {
	file: (n) => `read ${n} ${n === 1 ? "file" : "files"}`,
	pattern: (n) => `searched for ${n} ${n === 1 ? "pattern" : "patterns"}`,
	directory: (n) => `listed ${n} ${n === 1 ? "directory" : "directories"}`,
	edit: (n) => `made ${n} ${n === 1 ? "edit" : "edits"}`,
	command: (n) => `ran ${n} ${n === 1 ? "command" : "commands"}`,
	"web-fetch": (n) => `fetched ${n} ${n === 1 ? "page" : "pages"}`,
	"web-search": (n) => `ran ${n} ${n === 1 ? "web search" : "web searches"}`,
	agent: (n) => `ran ${n} ${n === 1 ? "agent" : "agents"}`,
	operation: (n) => `ran ${n} ${n === 1 ? "operation" : "operations"}`,
}

const CONTINUOUS: Record<Category, (n: number) => string> = {
	file: (n) => `reading ${n} ${n === 1 ? "file" : "files"}`,
	pattern: (n) => `searching for ${n} ${n === 1 ? "pattern" : "patterns"}`,
	directory: (n) => `listing ${n} ${n === 1 ? "directory" : "directories"}`,
	edit: (n) => `editing ${n} ${n === 1 ? "file" : "files"}`,
	command: (n) => `running ${n} ${n === 1 ? "command" : "commands"}`,
	"web-fetch": (n) => `fetching ${n} ${n === 1 ? "page" : "pages"}`,
	"web-search": (n) => `running ${n} ${n === 1 ? "web search" : "web searches"}`,
	agent: (n) => `running ${n} ${n === 1 ? "agent" : "agents"}`,
	operation: (n) => `${n} ${n === 1 ? "operation" : "operations"}`,
}

export function formatSummary(counts: Map<Category, number>, isInProgress: boolean): string {
	const table = isInProgress ? CONTINUOUS : PAST
	return Array.from(counts.entries())
		.filter(([, n]) => n > 0)
		.map(([cat, n]) => table[cat](n))
		.join(", ")
}

// ---------------------------------------------------------------------------
// Parent tracking via WeakMap
// ---------------------------------------------------------------------------

const ADDCHILD_PATCH_FLAG = Symbol.for("pi-tool-grouping:patched-addchild")
const parentMap = new WeakMap<object, Container>()

export function getParent(component: object): Container | undefined {
	return parentMap.get(component)
}

export function patchAddChild(): void {
	const proto = Container.prototype as any
	if (proto[ADDCHILD_PATCH_FLAG]) return
	const original = proto.addChild
	proto.addChild = function patchedAddChild(component: object) {
		// Only WeakMap-keyable values (objects/functions) can be recorded. A
		// primitive here means a caller broke upstream's child contract —
		// delegate anyway (upstream addChild itself tolerates it), but never
		// let parent tracking turn that into a crash.
		if (component !== null && (typeof component === "object" || typeof component === "function")) {
			parentMap.set(component, this)
		}
		return original.call(this, component)
	}
	proto[ADDCHILD_PATCH_FLAG] = true
}

// ---------------------------------------------------------------------------
// Row text
// ---------------------------------------------------------------------------

interface ToolState {
	args: Record<string, unknown>
}

/** Counts per category, in first-appearance order. */
function tallyCategories(tools: readonly Pick<FoldToolUnit, "ref">[]): Map<Category, number> {
	const counts = new Map<Category, number>()
	for (const { ref } of tools) {
		if (!isToolExecutionLike<ToolState>(ref)) continue
		const cat = classifyTool(ref.toolName, ref.args)
		counts.set(cat, (counts.get(cat) ?? 0) + 1)
	}
	return counts
}

/** Finished tools in past tense, then running ones in continuous tense. */
export function buildGroupSummaryText(tools: readonly Pick<FoldToolUnit, "ref" | "running">[]): string {
	const finished = formatSummary(tallyCategories(tools.filter((tool) => !tool.running)), false)
	const running = formatSummary(tallyCategories(tools.filter((tool) => tool.running)), true)
	return [finished, running].filter(Boolean).join(", ")
}

// ---------------------------------------------------------------------------
// buildCurrentToolLine
// ---------------------------------------------------------------------------

export function buildCurrentToolLine(tool: object): string {
	if (!isToolExecutionLike<ToolState>(tool)) return "…"
	const { toolName, args } = tool
	switch (toolName) {
		case "bash": {
			const cmd = typeof args.command === "string" ? args.command.slice(0, 60) : ""
			return `$ ${cmd}`
		}
		case "read": {
			const path = typeof args.path === "string" ? args.path : ""
			return `reading ${path}`
		}
		case "grep":
		case "find": {
			const pattern = typeof args.pattern === "string" ? args.pattern : ""
			return `searching "${pattern}"`
		}
		case "ls": {
			const path = typeof args.path === "string" ? args.path : "."
			return `ls ${path}`
		}
		default:
			return `${toolName} …`
	}
}

// ---------------------------------------------------------------------------
// Row view
// ---------------------------------------------------------------------------

interface TimeBounds {
	startedAt: number | undefined
	endedAt: number | undefined
}

function runTimeBounds(run: object[]): TimeBounds {
	let startedAt: number | undefined
	let endedAt: number | undefined
	for (const tool of run) {
		const rendererState = (tool as { rendererState?: Record<string, unknown> }).rendererState
		if (!rendererState || typeof rendererState !== "object") continue
		const s = rendererState._executionStartedAt
		const e = rendererState._executionEndedAt
		if (typeof s === "number" && (startedAt === undefined || s < startedAt)) startedAt = s
		if (typeof e === "number" && (endedAt === undefined || e > endedAt)) endedAt = e
	}
	return { startedAt, endedAt }
}

/** Combine two optional bounds; a missing one leaves the other. */
function pickBound(choose: (a: number, b: number) => number, a?: number, b?: number): number | undefined {
	return a === undefined ? b : b === undefined ? a : choose(a, b)
}

/** Quiet work folds thinking into the row, so its time must cover the thinking too. */
function withThinking(bounds: TimeBounds, thought: FoldSegment["thought"]): TimeBounds {
	return {
		startedAt: pickBound(Math.min, bounds.startedAt, thought?.startedAt),
		endedAt: pickBound(Math.max, bounds.endedAt, thought?.endedAt),
	}
}

/** The row only paints with `fg`, so a plain stub works without a session UI. */
export type RowTheme = Pick<Theme, "fg">

/**
 * The agent often recovers from a failed call, so the row reads as failed only
 * when no call in it succeeded.
 */
function nothingSucceeded(segment: FoldSegment): boolean {
	return segment.failedCount > 0 && segment.tools.every((tool) => tool.failed || tool.interrupted)
}

/** One colour for the row's icon and its stroke. */
function segmentColour(segment: FoldSegment): "accent" | "error" | "success" {
	if (segment.inProgress) return "accent"
	return nothingSucceeded(segment) ? "error" : "success"
}

function countText(count: number, label: string): string {
	return `${count} ${label} ${count === 1 ? "call" : "calls"}`
}

/** No duration known (a resume): just `thought`. */
export function formatThoughtCount(thought: { durationMs?: number }): string {
	return thought.durationMs === undefined ? "thought" : `thought ${formatThinkingTime(thought.durationMs)}`
}

/** Empty when there is no time to show. */
function formatRowTimer(ms: number): string {
	return ms <= 0 ? "" : formatThinkingTime(ms)
}

/** The row's left text: status icon, duration, counts, failures and interruptions. */
function rowHeaderLeft(segment: FoldSegment, theme: RowTheme): string {
	const refs = segment.tools.map((tool) => tool.ref)
	const isInProgress = segment.inProgress
	const thought = segment.thought ? formatThoughtCount(segment.thought) : ""
	const summaryText = [thought, buildGroupSummaryText(segment.tools)].filter(Boolean).join(", ")

	// "Worked for Xs" spans the whole segment: first start to last end. While a
	// member runs there is no end yet, so the timer must advance live.
	const { startedAt, endedAt } = withThinking(runTimeBounds(refs), segment.thought)
	// A settled row never reads the clock: an interrupted call has a start but
	// no end, and its row would otherwise keep counting after the interruption.
	const end = isInProgress ? Date.now() : endedAt
	// No start or end time (a resumed session, an interrupted call): say "Done", never "0s".
	const measured = startedAt !== undefined && end !== undefined ? end - startedAt : 0
	const elapsed = Math.max(measured, shownElapsed.get(segment.key) ?? 0)
	if (isInProgress && elapsed > 0) shownElapsed.set(segment.key, elapsed)
	const timer = formatRowTimer(elapsed)
	const failedCount = segment.failedCount
	// A failure must not read as success, so the count gets the error colour.
	const failedSuffix = failedCount > 0 ? ` · ${theme.fg("error", countText(failedCount, "failed"))}` : ""
	// A call that never got a result did not fail, but it did not finish either.
	const interruptedCount = segment.interruptedCount
	const interruptedSuffix =
		interruptedCount > 0 ? ` · ${theme.fg("warning", countText(interruptedCount, "interrupted"))}` : ""
	const counts = summaryText ? ` · ${summaryText}` : ""
	const notes = `${counts}${failedSuffix}${interruptedSuffix}`

	const colour = segmentColour(segment)
	if (isInProgress) {
		const duration = timer ? `Working for ${timer}` : "Working…"
		// Braille is one cell wide in every font. Some fonts draw "⟳" over the space after it.
		return `${theme.fg(colour, brailleFrameAt(Date.now()))} ${duration}${notes}`
	}
	const icon = theme.fg(colour, nothingSucceeded(segment) ? "✗" : "✓")
	const duration = timer ? `Worked for ${timer}` : "Done"
	return `${icon} ${duration}${notes}`
}

export function buildRowView(
	segment: FoldSegment,
	theme: RowTheme,
	hint: string,
	header = rowHeaderLeft(segment, theme),
): ToolBlockView {
	const view = new ToolBlockView()
	view.setHeader(header, hint ? theme.fg("dim", hint) : "")
	return view
}

/** Text for the row's right side: what the next ctrl+o press does. */
export function rowHint(level: WorkViewLevel): string {
	const key = keyText("app.tools.expand") || "ctrl+o"
	if (level === "folded") return `(${key} to expand)`
	if (level === "open") return `(${key} for full output)`
	return `(${key} to collapse)`
}

interface CachedRowLines {
	signature: string
	lines: string[]
}

// Box lines per row, keyed by the row's first tool, which outlives every plan.
// Every frame repaints all rows, even during a spinner tick. The session theme
// is one object across theme switches, so the signature holds painted text:
// the header carries the icon and stroke colour, and the dim hint is added.
const rowLinesCache = new WeakMap<object, CachedRowLines>()

/**
 * The row drawn through the same Box stroke and frame as a normal tool block.
 * The leading blank line stands in for the spacer upstream puts above a tool.
 */
export function renderWorkRow(
	segment: FoldSegment,
	width: number,
	theme: RowTheme,
	hint: string,
	mode?: ToolBackgroundMode,
): string[] {
	const safeWidth = Math.max(1, width)
	const header = rowHeaderLeft(segment, theme)
	const colour = segmentColour(segment)
	const signature = [header, theme.fg("dim", hint), safeWidth].join("\0")
	const owner = segment.tools[0]?.ref
	const cached = owner ? rowLinesCache.get(owner) : undefined
	let lines = cached?.signature === signature ? cached.lines : undefined
	if (!lines) {
		const box = new Box(1, 0, (s: string) => theme.fg(colour, s))
		// On a narrow terminal the counts say more than the key hint, so the hint
		// goes first.
		const fits = visibleWidth(header) + 2 + visibleWidth(hint) <= safeWidth - ROW_FRAME_CELLS
		box.addChild(buildRowView(segment, theme, fits ? hint : "", header))
		lines = ["", ...box.render(safeWidth)]
		if (owner) rowLinesCache.set(owner, { signature, lines })
	}
	// A copy, so no caller can change the cached lines. Framing runs every time
	// because the tool background setting can change at any time.
	return frameToolBlockLines([...lines], safeWidth, mode)
}

/**
 * No tool frame in any background mode, so the footer never reads as a tool.
 * The blank line keeps the rule apart from the border of the tool above it.
 */
export function renderWorkRowFooter(width: number, theme: RowTheme): string[] {
	if (!rowFooterFits(width)) return []
	return ["", theme.fg("dim", formatRowFooterLine(width))]
}

interface RowHitRegion {
	segment: FoldSegment
	start: number
	height: number
	/** Leading lines that swallow events without toggling the row. */
	inert?: number
}

interface RowMouseRegions {
	header?: RowHitRegion
	footer?: RowHitRegion
	/** Gallery hit regions of a folded row's read images, below the row box. */
	images?: ImagePreviewHitRegion[]
	/** Start of the owner's classic lines; their preview regions are relative to it. */
	selfStart?: number
}

const rowMouseRegions = new WeakMap<object, RowMouseRegions>()

/** Only open rows can get a footer, so members of folded rows are not measured. */
function recordOpenMemberHeight(plan: FoldPlan, memberRef: object, lineCount: number): FoldMemberPlacement | undefined {
	const placement = plan.memberPlacementOf(memberRef)
	if (!placement?.segment.open) return undefined
	recordRowMemberHeight(placement.segment, memberRef, lineCount)
	return placement
}

/** `start`: the line below the member's own lines. A message can draw more after it. */
function insertRowFooterIfOwned(
	component: object,
	placement: FoldMemberPlacement | undefined,
	width: number,
	lines: string[],
	start = lines.length,
): string[] {
	if (!placement?.ownsFooter) return lines
	const { segment } = placement
	const eligible = shouldShowRowFooter({
		open: segment.open,
		fullOutput: fullOutputOn(),
		rowHeight: getRowHeight(segment),
		terminalHeight: terminalRowsOrDefault(process.stdout.rows),
	})
	if (!eligible) return lines
	const footer = renderWorkRowFooter(width, rowTheme())
	if (footer.length === 0) return lines
	const regions = rowMouseRegions.get(component) ?? {}
	rowMouseRegions.set(component, {
		...regions,
		// Only the rule takes clicks, not the blank line above it.
		footer: { segment, start, height: footer.length, inert: footer.length - 1 },
	})
	return [...lines.slice(0, start), ...footer, ...lines.slice(start)]
}

// ---------------------------------------------------------------------------
// Render patches
// ---------------------------------------------------------------------------

const TOOL_RENDER_PATCH_FLAG = Symbol.for("pi-tool-grouping:patched-tool-render")
const ASSISTANT_RENDER_PATCH_FLAG = Symbol.for("pi-tool-grouping:patched-assistant-render")

const PLAIN_THEME: RowTheme = { fg: (_color, text) => text }

function rowTheme(): RowTheme {
	return sessionUi?.theme ?? PLAIN_THEME
}

/**
 * Full output is read from the session flag at render time. Upstream keeps it
 * across /new and /resume, and its dialogs toggle it with no event, while our
 * stored level resets at session_start.
 */
function fullOutputOn(): boolean {
	return sessionUi?.getToolsExpanded() === true
}

/** Full output wins over a click override, so every row is open under it. */
function rowShownOpen(key: string): boolean {
	return fullOutputOn() || isRowOpen(key)
}

/**
 * The level the user sees. A single tool expanded by a click does not change
 * what the next ctrl+o does.
 */
function visibleLevel(): WorkViewLevel {
	return fullOutputOn() ? "full" : rowLevel(getWorkViewLevel())
}

function renderRow(segment: FoldSegment, width: number): string[] {
	return renderWorkRow(segment, width, rowTheme(), rowHint(visibleLevel()))
}

/** The fold plan of the container this component sits in; undefined renders classic. */
function currentPlan(component: object) {
	const parent = getParent(component)
	if (!parent) return undefined
	const mode = getCollapseWorkMode()
	if (mode === "off") return undefined
	return getFoldPlan(parent, mode, rowShownOpen, agentIdle(), isQuietWorkActive())
}

/** Without a session, a pending tool stays running: that is how upstream draws it. */
function agentIdle(): boolean {
	try {
		return sessionIsIdle?.() === true
	} catch {
		return false
	}
}

function isLeftClick(event: TuiMouseEvent): boolean {
	return event.type === "click" && event.button === "left"
}

/** The event did not land on a row region, so the caller handles it. */
const OUTSIDE_ROW_REGION = "outside"

function toggleRowRegion(region: RowHitRegion): { handled: true } {
	// Full output can change without a render. Never retain an override that
	// would unexpectedly appear when full output is switched off again.
	if (fullOutputOn()) return { handled: true }
	toggleRowOpen(region.segment.key)
	invalidateFoldPlans()
	return { handled: true }
}

function rowRegionMouse(
	component: object,
	event: TuiMouseEvent,
): { handled: true } | undefined | typeof OUTSIDE_ROW_REGION {
	const regions = rowMouseRegions.get(component)
	if (!regions) return OUTSIDE_ROW_REGION
	for (const region of [regions.header, regions.footer]) {
		if (!region) continue
		const offset = event.y - region.start
		if (offset < 0 || offset >= region.height) continue
		if (offset < (region.inert ?? 0)) return undefined
		if (isLeftClick(event)) {
			// Full output hides the footer without requiring a render. Consume its
			// stale target when clicked so it cannot toggle after full output ends.
			if (fullOutputOn() && region === regions.footer) regions.footer = undefined
			return toggleRowRegion(region)
		}
		return undefined
	}
	return OUTSIDE_ROW_REGION
}

export function patchToolGroupRendering(): void {
	const proto = ToolExecutionComponent.prototype as any
	if (proto[TOOL_RENDER_PATCH_FLAG]) return
	const originalHandleMouse = proto.handleMouse
	if (typeof originalHandleMouse !== "function") return // retried by the next registration
	// Resolves to the Container render patched by tool-rendering.ts (stroke,
	// frame and render cache), so classic members look exactly as today.
	const originalRender = proto.render

	proto.render = function patchedToolGroupRender(width: number): string[] {
		rowMouseRegions.delete(this)
		let plan: FoldPlan | undefined
		let role: FoldRole | undefined
		try {
			plan = currentPlan(this)
			role = plan?.roleOf(this)
		} catch {
			plan = undefined
			role = undefined
		}
		if (!plan || !role) return originalRender.call(this, width)
		if (role.kind === "hidden") return []
		if (role.kind === "normal") {
			const lines = originalRender.call(this, width)
			try {
				const placement = recordOpenMemberHeight(plan, this, lines.length)
				return insertRowFooterIfOwned(this, placement, width, lines)
			} catch {
				rowMouseRegions.delete(this)
				return lines
			}
		}
		try {
			const row = renderRow(role.segment, width)
			const rowHeight = row.length
			const images = role.segment.open
				? []
				: appendFoldedReadImagePreviews(
						this,
						width,
						row,
						role.segment.tools.map((tool) => tool.ref),
					)
			// selfStart counts the gallery lines the append just added.
			rowMouseRegions.set(this, {
				header: { segment: role.segment, start: 0, height: rowHeight },
				images,
				selfStart: role.renderSelf ? row.length : undefined,
			})
			// An open row, or a running owner without quiet work, keeps its output under the row.
			const self = role.renderSelf ? originalRender.call(this, width) : []
			const lines = [...row, ...self]
			const placement = recordOpenMemberHeight(plan, this, lines.length)
			return insertRowFooterIfOwned(this, placement, width, lines)
		} catch {
			rowMouseRegions.delete(this)
			return originalRender.call(this, width)
		}
	}

	proto.handleMouse = function patchedToolGroupHandleMouse(event: TuiMouseEvent) {
		const regions = rowMouseRegions.get(this)
		// The folded gallery sits below the row box, in row-relative coordinates.
		const gallery = regions?.images ? handleImagePreviewMouse(this, event, regions.images) : undefined
		if (gallery) return gallery
		const hit = rowRegionMouse(this, event)
		if (hit !== OUTSIDE_ROW_REGION) return hit
		const selfStart = regions?.selfStart
		if (selfStart === undefined || event.y < selfStart) {
			// The tool's own regions count only while its own lines are on screen:
			// a normal render without a row, or below selfStart. A folded row must
			// not consult the regions its opened view left behind.
			const own = regions?.header === undefined ? handleImagePreviewMouse(this, event) : undefined
			return own ?? originalHandleMouse.call(this, event)
		}
		// Below the row the owner's classic lines start, so shift the event to them.
		const toolEvent = { ...event, y: event.y - selfStart, height: Math.max(0, event.height - selfStart) }
		return handleImagePreviewMouse(this, toolEvent) ?? originalHandleMouse.call(this, toolEvent)
	}

	proto[TOOL_RENDER_PATCH_FLAG] = true
}

// Filtered child arrays are memoized per full array, so the array identity
// is stable across frames and tool-rendering's message render cache still hits.
const filteredChildren = new WeakMap<object[], Map<string, object[]>>()

function stableFiltered(all: object[], keep: object[], keptIndexes: number[]): object[] {
	let bySignature = filteredChildren.get(all)
	if (!bySignature) {
		bySignature = new Map()
		filteredChildren.set(all, bySignature)
	}
	const signature = keptIndexes.join(",")
	let filtered = bySignature.get(signature)
	if (!filtered) {
		filtered = keep
		bySignature.set(signature, filtered)
	}
	return filtered
}

/**
 * Per-child lines from the render that just happened. Assistant render caching
 * can leave an older layout in place, so width and every child identity must
 * match before its line counts are safe to use.
 */
function matchingAssistantPartLines(
	component: any,
	width: number,
	renderedChildren: readonly object[],
): readonly (readonly string[])[] | undefined {
	const layout = component.contentContainer?.childLines
	if (
		layout?.width !== width ||
		!Array.isArray(layout.children) ||
		!Array.isArray(layout.parts) ||
		layout.children.length !== renderedChildren.length ||
		layout.parts.length !== renderedChildren.length
	)
		return undefined
	for (let index = 0; index < renderedChildren.length; index++) {
		if (layout.children[index] !== renderedChildren[index] || !Array.isArray(layout.parts[index])) return undefined
	}
	return layout.parts
}

/** Where an assistant message drew the row owner's own lines, below its row. */
interface OwnerLines {
	part: Component
	start: number
	height: number
}
const ownerLines = new WeakMap<object, OwnerLines>()

export function patchAssistantTextFolding(): void {
	const proto = AssistantMessageComponent.prototype as any
	if (proto[ASSISTANT_RENDER_PATCH_FLAG]) return
	const originalRender = proto.render
	if (typeof originalRender !== "function") return
	const originalHandleMouse = proto.handleMouse

	/**
	 * Render with only the kept parts. Swapping the children in place keeps
	 * the existing render path, so OSC 133 markers and the "✻ Worked for" line
	 * stay exactly as in classic mode.
	 */
	const renderParts = (component: any, parts: object[], width: number): string[] => {
		const container = component.contentContainer
		const all = container.children
		container.children = parts
		try {
			return originalRender.call(component, width)
		} finally {
			container.children = all
		}
	}

	const foldRender = (component: any, width: number): string[] | undefined => {
		const parts = component.contentContainer?.children
		if (!Array.isArray(parts)) return undefined
		const plan = currentPlan(component)
		if (!plan) return undefined

		const keep: object[] = []
		const keptIndexes: number[] = []
		let hasOpenMember = false
		let owner: { part: Component; segment: FoldSegment; renderSelf: boolean } | undefined
		for (const [index, part] of parts.entries()) {
			const role = plan.roleOf(part)
			if (role.kind === "hidden") continue
			if (role.kind === "row") {
				owner = { part, segment: role.segment, renderSelf: role.renderSelf }
				continue
			}
			if (plan.memberPlacementOf(part)?.segment.open) hasOpenMember = true
			keep.push(part)
			keptIndexes.push(index)
		}
		// A fully visible message can still end an open row that another component owns.
		if (keep.length === parts.length && !hasOpenMember) return undefined

		// A turn-end message still draws its "✻ Worked for" line and prompt
		// markers when all its parts fold: that line is how the user sees the
		// turn ended.
		const endsTurn = hasWorkedDuration(component.lastMessage)
		const onlySpacers = keep.every((part) => messagePartKind(part) === "spacer")
		const skipEmptyRender = onlySpacers && !endsTurn
		const renderedChildren = keep.length === parts.length ? parts : stableFiltered(parts, keep, keptIndexes)
		let lines = skipEmptyRender ? [] : renderParts(component, renderedChildren, width)
		const childParts =
			skipEmptyRender || !hasOpenMember ? undefined : matchingAssistantPartLines(component, width, renderedChildren)
		if (childParts) {
			let footerPlacement: FoldMemberPlacement | undefined
			let footerStart = 0
			let partEnd = 0
			for (const [index, part] of keep.entries()) {
				const partLines = childParts[index]
				if (!partLines) continue
				partEnd += partLines.length
				const placement = recordOpenMemberHeight(plan, part, partLines.length)
				if (placement?.ownsFooter) {
					footerPlacement = placement
					footerStart = partEnd
				}
			}
			lines = insertRowFooterIfOwned(component, footerPlacement, width, lines, footerStart)
		}
		if (!owner) return lines

		// The owner thinking is always the message's last visible part: other text
		// after it splits the segment, and a kept note after it makes the first
		// tool the owner. So the row goes below the kept lines.
		const before = lines.every(isBlankLine) ? [] : lines
		const row = renderRow(owner.segment, width)
		const rowHeight = row.length
		const content = [...before, ...row]
		const images = owner.segment.open
			? []
			: appendFoldedReadImagePreviews(
					component,
					width,
					content,
					owner.segment.tools.map((tool) => tool.ref),
				)
		rowMouseRegions.set(component, {
			...rowMouseRegions.get(component),
			header: { segment: owner.segment, start: before.length, height: rowHeight },
			images,
		})
		const self = owner.renderSelf ? owner.part.render(width) : []
		if (self.length > 0) ownerLines.set(component, { part: owner.part, start: content.length, height: self.length })
		// The row's tools come after this message, so its footer is never drawn here.
		// Its height counts the row box, its gallery and the owner's lines — not the text above.
		recordOpenMemberHeight(plan, owner.part, content.length - before.length + self.length)
		return [...content, ...self]
	}

	proto.render = function patchedAssistantFoldRender(width: number): string[] {
		rowMouseRegions.delete(this)
		ownerLines.delete(this)
		try {
			return foldRender(this, width) ?? originalRender.call(this, width)
		} catch {
			rowMouseRegions.delete(this)
			ownerLines.delete(this)
			return originalRender.call(this, width)
		}
	}

	if (typeof originalHandleMouse === "function") {
		proto.handleMouse = function patchedAssistantFoldHandleMouse(event: TuiMouseEvent) {
			const regions = rowMouseRegions.get(this)
			const gallery = regions?.images ? handleImagePreviewMouse(this, event, regions.images) : undefined
			if (gallery) return gallery
			const hit = rowRegionMouse(this, event)
			if (hit !== OUTSIDE_ROW_REGION) return hit
			// The owner part is drawn outside the kept layout the original
			// hit-test walks, so its clicks are shifted to it here.
			const self = ownerLines.get(this)
			if (self && event.y >= self.start && event.y < self.start + self.height) {
				return self.part.handleMouse?.({ ...event, y: event.y - self.start, height: self.height })
			}
			const { header, footer } = rowMouseRegions.get(this) ?? {}
			if (header && event.y >= header.start) return undefined
			// The original hit-test does not know the footer, so skip its lines.
			if (footer && event.y >= footer.start) {
				return originalHandleMouse.call(this, {
					...event,
					y: event.y - footer.height,
					height: Math.max(0, event.height - footer.height),
				})
			}
			return originalHandleMouse.call(this, event)
		}
	}

	proto[ASSISTANT_RENDER_PATCH_FLAG] = true
}

// ---------------------------------------------------------------------------
// /settings entry — "Collapse work" in the upstream settings selector
// ---------------------------------------------------------------------------

const SETTINGS_ENTRY_PATCH_FLAG = Symbol.for("pi-tool-grouping:patched-settings-selector")
const COLLAPSE_WORK_ITEM_ID = "collapse-work"
const COLLAPSE_WORK_DESCRIPTION =
	"Fold finished tool calls into one summary row. 'all': also hide the notes the agent writes between calls. 'tools': fold tool calls but keep those notes. 'off': show every step in full."
const COLLAPSE_WORK_OVERRIDE_SUFFIX = " (overridden by .kimchi/settings.json)"

interface SettingsListItem {
	id: string
	label: string
	description: string
	currentValue: string
	values: string[]
}

let writeErrorReported = false

function reportCollapseWorkWriteError(error: string): void {
	if (sessionNotify) {
		try {
			sessionNotify(`Could not save "Collapse work": ${error}`, "error")
			return
		} catch {
			/* fall through to the console */
		}
	}
	if (writeErrorReported) return
	writeErrorReported = true
	console.error(`[kimchi] could not save "collapseWork": ${error}`)
}

/**
 * Append the "Collapse work" row to an upstream `SettingsList` and wrap its
 * change callback so the value is persisted. Returns whether the row was added.
 *
 * Duck-typed on `{ items, onChange }` (which a real `SettingsList` satisfies) so
 * the injection can be unit-tested without constructing the whole
 * `SettingsSelectorComponent`. The `instanceof SettingsSelectorComponent` check
 * lives in the addChild patch below.
 */
export function maybeInjectCollapseWorkSetting(list: unknown): boolean {
	if (!list || typeof list !== "object") return false
	const candidate = list as { items?: unknown; onChange?: unknown }
	if (!Array.isArray(candidate.items) || typeof candidate.onChange !== "function") return false

	const items = candidate.items as SettingsListItem[]
	if (items.some((item) => item?.id === COLLAPSE_WORK_ITEM_ID)) return false

	const cwd = currentCollapseWorkCwd()
	const projectTrusted = collapseWorkProjectTrustedFor(cwd)
	// A project override wins over the global file: say so, otherwise the row
	// looks like a control that does nothing.
	const overridden = isCollapseWorkOverriddenByProject(cwd, { projectTrusted })

	items.push({
		id: COLLAPSE_WORK_ITEM_ID,
		label: "Collapse work",
		description: overridden
			? `${COLLAPSE_WORK_DESCRIPTION}${COLLAPSE_WORK_OVERRIDE_SUFFIX}`
			: COLLAPSE_WORK_DESCRIPTION,
		currentValue: getCollapseWorkMode(),
		values: [...COLLAPSE_WORK_MODES],
	})

	const originalOnChange = candidate.onChange as (id: string, newValue: string) => void
	candidate.onChange = (id: string, newValue: string) => {
		if (id !== COLLAPSE_WORK_ITEM_ID) {
			originalOnChange(id, newValue)
			return
		}
		if (!isCollapseWorkMode(newValue)) return
		const oldMode = getCollapseWorkMode()
		// The write path lands in the project file when it already overrides the
		// mode and the project is trusted, so cycling is never a silent no-op.
		const result = writeCollapseWorkMode(newValue, { cwd, projectTrusted })
		invalidateCollapseWorkModeCache()
		if (!result.ok) {
			// SettingsList.activateItem() already flipped currentValue to the unsaved
			// choice; pin it back to the mode that is actually still in effect.
			const failedItem = items.find((item) => item?.id === COLLAPSE_WORK_ITEM_ID)
			if (failedItem) failedItem.currentValue = getCollapseWorkMode()
			reportCollapseWorkWriteError(result.error)
		} else {
			writeErrorReported = false
			if (oldMode !== newValue) {
				// Row keys, times and the open level belong to the old mode's rows, so
				// the new mode starts folded. Upstream full output is left as it is.
				// The TUI repaints after the key press that called us.
				resetWorkViewState()
				invalidateFoldPlans()
				shownElapsed.clear()
				publishSettingChanged({ oldMode, newMode: newValue, scope: result.scope })
			}
		}
	}
	return true
}

function publishSettingChanged(change: Omit<WorkCollapseSettingChangedPayload, "source">): void {
	try {
		const payload: WorkCollapseSettingChangedPayload = { ...change, source: "settings-ui" }
		workCollapseEvents?.emit(WORK_COLLAPSE_EVENTS.SETTING_CHANGED, payload)
	} catch {
		// Telemetry must never break a settings write.
	}
}

function patchSettingsSelectorEntry(): void {
	const proto = Container.prototype as any
	if (proto[SETTINGS_ENTRY_PATCH_FLAG]) return
	const original = proto.addChild
	if (typeof original !== "function") return

	proto.addChild = function patchedAddChildSettingsEntry(child: object) {
		const result = original.call(this, child)
		try {
			if (this instanceof SettingsSelectorComponent) maybeInjectCollapseWorkSetting(child)
		} catch {
			// Settings injection must never break rendering.
		}
		return result
	}
	proto[SETTINGS_ENTRY_PATCH_FLAG] = true
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function registerToolGrouping(pi: ExtensionAPI): void {
	patchAddChild()
	patchToolGroupRendering()
	patchAssistantTextFolding()
	patchSettingsSelectorEntry()
	workCollapseEvents = pi.events

	pi.on("session_start", async (_event, ctx) => {
		// The patches are process-wide, so session-scoped state is reset here (and
		// documented as single-session) instead of being keyed by session id.
		resetToolGroupingSessionState(ctx.cwd)
		sessionUi = ctx.hasUI ? ctx.ui : undefined
		sessionIsIdle = () => ctx.isIdle()
		sessionNotify = ctx.hasUI ? (message, type) => ctx.ui.notify(message, type) : undefined
		writeErrorReported = false
	})
}
