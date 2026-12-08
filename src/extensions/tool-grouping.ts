import type { ExtensionAPI, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent"
import {
	AssistantMessageComponent,
	keyText,
	SettingsSelectorComponent,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent"
import { Box, type Component, Container, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui"
import { ToolBlockView } from "../components/tool-block.js"
import {
	formatToolTimer,
	frameToolBlockLines,
	hasWorkedDuration,
	isBlankLine,
	isToolExecutionLike,
	type ToolBackgroundMode,
} from "./tool-rendering.js"
import { WORK_COLLAPSE_EVENTS, type WorkCollapseSettingChangedPayload } from "./work-collapse/events.js"
import type { FoldRole, FoldSegment, FoldToolUnit } from "./work-collapse/fold-plan.js"
import { getFoldPlan, invalidateFoldPlans, resetFoldPlanCache } from "./work-collapse/fold-units.js"
import { messagePartKind } from "./work-collapse/message-parts.js"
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
	type CollapseWorkMode,
	isCollapseWorkMode,
	isCollapseWorkOverriddenByProject,
	readCollapseWorkMode,
	resolveCollapseWorkProjectTrust,
	writeCollapseWorkMode,
} from "./work-collapse-settings.js"

// ---------------------------------------------------------------------------
// Session-scoped state
// ---------------------------------------------------------------------------

// The prototype patches below are installed process-wide, so every global in
// this module assumes a SINGLE interactive session per process: `session_start`
// resets all of them (cwd, settings cache, row view state) so a new session can
// never inherit the previous one's state.

/** Session cwd captured at `session_start`; `process.cwd()` only before that. */
let sessionCwd: string | undefined

/** `ctx.ui.notify`, captured at `session_start` for `/settings` write failures. */
let sessionNotify: ((message: string, type?: "info" | "warning" | "error") => void) | undefined

/** `pi.events`, stored at registration to publish setting changes. */
let workCollapseEvents: Pick<ExtensionAPI["events"], "emit"> | undefined

/** `ctx.ui` captured at `session_start`; its `theme` getter follows theme switches. */
let sessionUi: Pick<ExtensionUIContext, "theme" | "getToolsExpanded"> | undefined

/** `ctx.isIdle`, captured at `session_start`. Tells a running tool from an interrupted one. */
let sessionIsIdle: (() => boolean) | undefined

interface CollapseWorkModeCache {
	cwd: string
	projectTrusted: boolean
	mode: CollapseWorkMode
	timestamp: number
}

/** Resolved mode — keeps the render path free of per-component settings reads. */
let collapseWorkModeCache: CollapseWorkModeCache | undefined
let collapseWorkTrustCache: { cwd: string; trusted: boolean } | undefined

/**
 * Mirrors the settings module's own file TTL: after this window we re-resolve
 * (at worst one synchronous read per window, never per component per frame).
 */
const COLLAPSE_WORK_MODE_TTL_MS = 5_000

function currentSessionCwd(): string {
	return sessionCwd ?? process.cwd()
}

function projectTrustedFor(cwd: string): boolean {
	if (collapseWorkTrustCache?.cwd === cwd) return collapseWorkTrustCache.trusted
	const trusted = resolveCollapseWorkProjectTrust(cwd)
	collapseWorkTrustCache = { cwd, trusted }
	return trusted
}

/**
 * Effective collapse mode for the current session.
 *
 * Memoized per (cwd, project-trust). Every tool/assistant component asks for it
 * on every frame, but only the first caller in a TTL window — or the first
 * after a write / `session_start` — reads the settings files.
 */
export function getCollapseWorkMode(): CollapseWorkMode {
	const cwd = currentSessionCwd()
	const projectTrusted = projectTrustedFor(cwd)
	const now = Date.now()
	const cached = collapseWorkModeCache
	if (
		cached &&
		cached.cwd === cwd &&
		cached.projectTrusted === projectTrusted &&
		now - cached.timestamp < COLLAPSE_WORK_MODE_TTL_MS
	) {
		return cached.mode
	}
	const mode = readCollapseWorkMode(cwd, { projectTrusted })
	collapseWorkModeCache = { cwd, projectTrusted, mode, timestamp: now }
	return mode
}

/** Drop every memoized settings value — call after a write or a cwd change. */
export function invalidateCollapseWorkModeCache(): void {
	collapseWorkModeCache = undefined
}

/** Reset every session-scoped global. Called from `session_start` (and tests). */
export function resetToolGroupingSessionState(cwd?: string): void {
	sessionCwd = cwd
	sessionNotify = undefined
	collapseWorkModeCache = undefined
	collapseWorkTrustCache = undefined
	sessionUi = undefined
	sessionIsIdle = undefined
	resetWorkViewState()
	resetFoldPlanCache()
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Category =
	| "file"
	| "pattern"
	| "directory"
	| "edit"
	| "command"
	| "web-fetch"
	| "web-search"
	| "agent"
	| "operation"

// ---------------------------------------------------------------------------
// classifyTool
// ---------------------------------------------------------------------------

const BASH_DIRECTORY_CMDS = new Set(["ls", "fd", "find"])
const BASH_PATTERN_CMDS = new Set(["grep", "rg"])
const BASH_FILE_CMDS = new Set(["cat", "head", "tail", "read"])

export function classifyTool(toolName: string, args: Record<string, unknown>): Category {
	switch (toolName) {
		case "read":
			return "file"
		case "grep":
		case "find":
			return "pattern"
		case "ls":
			return "directory"
		case "write":
		case "edit":
		case "multiedit":
		case "lsp_rename":
			return "edit"
		case "web_fetch":
			return "web-fetch"
		case "web_search":
			return "web-search"
		case "Agent":
		case "subagent":
			return "agent"
		case "bash": {
			const command = typeof args.command === "string" ? args.command.trim() : ""
			const firstWord = command.split(/\s+/)[0] ?? ""
			if (BASH_DIRECTORY_CMDS.has(firstWord)) return "directory"
			if (BASH_PATTERN_CMDS.has(firstWord)) return "pattern"
			if (BASH_FILE_CMDS.has(firstWord)) return "file"
			return "command"
		}
		default:
			return "operation"
	}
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
	isPartial: boolean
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

function runTimeBounds(run: object[]): { startedAt: number | undefined; endedAt: number | undefined } {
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

/** The row only paints with `fg`, so a plain stub works without a session UI. */
export type RowTheme = Pick<Theme, "fg">

/** One colour for the row's icon and its stroke. */
function segmentColour(segment: FoldSegment): "accent" | "error" | "success" {
	if (segment.inProgress) return "accent"
	return segment.failedCount > 0 ? "error" : "success"
}

function countText(count: number, label: string): string {
	return `${count} ${label} ${count === 1 ? "call" : "calls"}`
}

/** The row's left text: status icon, duration, counts, failures and interruptions. */
function rowHeaderLeft(segment: FoldSegment, theme: RowTheme): string {
	const refs = segment.tools.map((tool) => tool.ref)
	const isInProgress = segment.inProgress
	const summaryText = buildGroupSummaryText(segment.tools)

	// "Worked for Xs" spans the whole segment: first start to last end. While a
	// member runs there is no end yet, so the timer must advance live.
	const { startedAt, endedAt } = runTimeBounds(refs)
	// A settled row never reads the clock: an interrupted call has a start but
	// no end, and its row would otherwise keep counting after the interruption.
	const end = isInProgress ? Date.now() : endedAt
	// No start or end time (a resumed session, an interrupted call): say "Done", never "0s".
	const timer = startedAt !== undefined && end !== undefined ? formatToolTimer(end - startedAt) : ""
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
		return `${theme.fg(colour, "⟳")} ${duration}${notes}`
	}
	const icon = theme.fg(colour, failedCount > 0 ? "✗" : "✓")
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
		// Padding and stroke take four cells. On a narrow terminal the counts say
		// more than the key hint, so the hint goes first.
		const fits = visibleWidth(header) + 2 + visibleWidth(hint) <= safeWidth - 4
		box.addChild(buildRowView(segment, theme, fits ? hint : "", header))
		lines = ["", ...box.render(safeWidth)]
		if (owner) rowLinesCache.set(owner, { signature, lines })
	}
	// A copy, so no caller can change the cached lines. Framing runs every time
	// because the tool background setting can change at any time.
	return frameToolBlockLines([...lines], safeWidth, mode)
}

// ---------------------------------------------------------------------------
// Render patches
// ---------------------------------------------------------------------------

const TOOL_RENDER_PATCH_FLAG = Symbol.for("pi-tool-grouping:patched-tool-render")
const ASSISTANT_RENDER_PATCH_FLAG = Symbol.for("pi-tool-grouping:patched-assistant-render")

const PLAIN_THEME: RowTheme = { fg: (_color, text) => text }

/** Where a component drew a row header in its last render, for click hit-tests. */
interface RowHeader {
	segment: FoldSegment
	start: number
	height: number
}
const rowHeaders = new WeakMap<object, RowHeader>()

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
	return getFoldPlan(parent, mode, rowShownOpen, agentIdle())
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

/** The event did not land on a row header, so the caller handles it. */
const OUTSIDE_ROW_HEADER = "outside"

/**
 * Hit-test an event against the row header drawn in the last render. A left
 * click toggles the row; other events on the header are swallowed (returned
 * as undefined) so they do not reach the hidden members under it.
 */
function rowHeaderMouse(
	component: object,
	event: TuiMouseEvent,
): { handled: true } | undefined | typeof OUTSIDE_ROW_HEADER {
	const header = rowHeaders.get(component)
	if (!header) return OUTSIDE_ROW_HEADER
	const offset = event.y - header.start
	if (offset < 0 || offset >= header.height) return OUTSIDE_ROW_HEADER
	if (!isLeftClick(event)) return undefined
	// Under full output the row cannot close. Storing an override here would
	// only show up later, as a surprise, once full output is off.
	if (fullOutputOn()) return { handled: true }
	toggleRowOpen(header.segment.key)
	invalidateFoldPlans()
	return { handled: true }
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
		rowHeaders.delete(this)
		let role: FoldRole | undefined
		try {
			role = currentPlan(this)?.roleOf(this)
		} catch {
			role = undefined
		}
		if (!role || role.kind === "normal") return originalRender.call(this, width)
		if (role.kind === "hidden") return []
		try {
			const row = renderRow(role.segment, width)
			rowHeaders.set(this, { segment: role.segment, start: 0, height: row.length })
			// A running owner keeps its live output under the row.
			return role.renderSelf ? [...row, ...originalRender.call(this, width)] : row
		} catch {
			rowHeaders.delete(this)
			return originalRender.call(this, width)
		}
	}

	proto.handleMouse = function patchedToolGroupHandleMouse(event: TuiMouseEvent) {
		const hit = rowHeaderMouse(this, event)
		if (hit !== OUTSIDE_ROW_HEADER) return hit
		const header = rowHeaders.get(this)
		// Below the header the tool's own lines start, so shift the event to them.
		if (header && event.y >= header.height) {
			return originalHandleMouse.call(this, {
				...event,
				y: event.y - header.height,
				height: Math.max(0, event.height - header.height),
			})
		}
		return originalHandleMouse.call(this, event)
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
		let owner: { part: Component; segment: FoldSegment; renderSelf: boolean } | undefined
		for (const [index, part] of parts.entries()) {
			const role = plan.roleOf(part)
			if (role.kind === "hidden") continue
			if (role.kind === "row") {
				owner = { part, segment: role.segment, renderSelf: role.renderSelf }
				continue
			}
			keep.push(part)
			keptIndexes.push(index)
		}
		if (keep.length === parts.length) return undefined

		// A turn-end message still draws its "✻ Worked for" line and prompt
		// markers when all its parts fold: that line is how the user sees the
		// turn ended.
		const endsTurn = hasWorkedDuration(component.lastMessage)
		const onlySpacers = keep.every((part) => messagePartKind(part) === "spacer")
		const lines =
			onlySpacers && !endsTurn ? [] : renderParts(component, stableFiltered(parts, keep, keptIndexes), width)
		if (!owner) return lines

		// The owner thinking is always the message's last visible part: text after
		// it would have split the segment. So the row goes below the kept lines.
		const before = lines.every(isBlankLine) ? [] : lines
		const row = renderRow(owner.segment, width)
		rowHeaders.set(component, { segment: owner.segment, start: before.length, height: row.length })
		const self = owner.renderSelf ? owner.part.render(width) : []
		if (self.length > 0)
			ownerLines.set(component, { part: owner.part, start: before.length + row.length, height: self.length })
		return [...before, ...row, ...self]
	}

	proto.render = function patchedAssistantFoldRender(width: number): string[] {
		rowHeaders.delete(this)
		ownerLines.delete(this)
		try {
			return foldRender(this, width) ?? originalRender.call(this, width)
		} catch {
			rowHeaders.delete(this)
			ownerLines.delete(this)
			return originalRender.call(this, width)
		}
	}

	if (typeof originalHandleMouse === "function") {
		proto.handleMouse = function patchedAssistantFoldHandleMouse(event: TuiMouseEvent) {
			const hit = rowHeaderMouse(this, event)
			if (hit !== OUTSIDE_ROW_HEADER) return hit
			// The owner part is drawn outside the kept layout the original
			// hit-test walks, so its clicks are shifted to it here.
			const self = ownerLines.get(this)
			if (self && event.y >= self.start && event.y < self.start + self.height) {
				return self.part.handleMouse?.({ ...event, y: event.y - self.start, height: self.height })
			}
			const header = rowHeaders.get(this)
			if (header && event.y >= header.start) return undefined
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

	const cwd = currentSessionCwd()
	const projectTrusted = projectTrustedFor(cwd)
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
				// Row keys and the open level belong to the old mode's rows, so the
				// new mode starts folded. Upstream full output is left as it is. The
				// TUI repaints after the key press that called us.
				resetWorkViewState()
				invalidateFoldPlans()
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
