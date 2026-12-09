import { homedir } from "node:os"
import { join, resolve } from "node:path"
import type { ExtensionContext, ReadonlyFooterDataProvider, SessionEntry, Theme } from "@earendil-works/pi-coding-agent"
import type { Component } from "@earendil-works/pi-tui"
import { hyperlink, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui"
import { RST_FG, resolvedAccentFg, resolvedSemanticFg } from "../ansi.js"
import { readJsonCached } from "../config/json.js"
import { readStatusLineConfig } from "../config/status-line-config.js"
import { parseTag } from "../config/tags.js"
import { getActiveAgentCount } from "../extensions/agents/index.js"
import { isAutoRoutedModel } from "../extensions/auto-model/constants.js"
import { getBillingStatusLine } from "../extensions/billing/status.js"
import { formatBudgetStatusLine, formatCreditsStatusLine } from "../extensions/billing/status-line-format.js"
import { getActiveFerment, getFermentContinuationPolicy } from "../extensions/ferment/index.js"
import { formatFermentStatusLineDisplay } from "../extensions/ferment/status-line.js"
import { formatCount } from "../extensions/format.js"
import { getMultiModelEnabled } from "../extensions/multi-model.js"
import { getPermissionMode } from "../extensions/permissions/mode-controller.js"
import { readRemoteWorkspacePresentation } from "../extensions/remote-workspace-prototype-context.js"
import { getCurrentPhase, peekActiveTags } from "../extensions/tags.js"
import { getActiveAnchor } from "../shared/active-anchor.js"
import { thinkingSelection } from "../thinking-selection.js"

/** Stable identifier used by compaction steps to find segments. */
export type SegmentId =
	| "permissions"
	| "model"
	| "thinking"
	| "ferment"
	| "agents"
	| "context"
	| "usage"
	| "phase"
	| "tags"
	| "team"
	| "credits"
	| "budget"
	| "lsp"
	| "dap"
	| "work-pr"
	| "shells"
	| "memory"
	| "work-tree"
	| "environment"

/** Raw inputs preserved on segments that have compact forms, so compaction
 *  steps can rebuild the colorized text without round-tripping through ANSI.
 *
 *  `ferment` is the odd one out: instead of storing inputs and rebuilding the
 *  whole segment, it just stashes the leading colorized `Ferment: ` substring
 *  so the compaction step can slice it off in place. Cheaper than a rebuild
 *  and the segment's tail is identical in both forms anyway. */
type SegmentRaw =
	| { kind: "context"; percent: number; pctColor?: "error" | "warning" }
	| { kind: "model"; multiModel: boolean; modelId: string }
	| { kind: "phase"; phase: string }
	| { kind: "budget"; percentage: string }
	| { kind: "ferment"; prefix: string; prefixWidth: number }
	| { kind: "ferment-v2"; state: string }
	| { kind: "work-pr"; compact: string }

/** A single piece of the status line. */
export interface Segment {
	/** Stable identifier used by compaction steps to find this segment. */
	id: SegmentId
	/** Already-colorized text (includes ANSI). */
	text: string
	/** Visible width of `text`, precomputed. */
	width: number
	/** Original inputs, present only on segments that participate in the
	 *  UX-ladder compaction steps. Compact-form builders use these. */
	raw?: SegmentRaw
}

/** A single compaction action in the UX ladder. */
interface CompactionStep {
	/** Human label, used in tests/debug. */
	name: string
	/** Mutate the segment array in place. Returning `false` means "no-op";
	 *  the layout engine will move on to the next step. */
	apply(segments: Segment[], ctx: CompactionContext): boolean
}

/** Context passed to compaction steps so they can rebuild colorized text. */
interface CompactionContext {
	/** Theme accessors so steps can rebuild colorized text when shortening. */
	dim: (s: string) => string
	accent: (s: string) => string
	/** Apply a named semantic color (e.g. "error", "warning") to a string. */
	semantic: (color: string, s: string) => string
}

const HARNESS_SETTINGS_PATH = join(homedir(), ".config", "kimchi", "harness", "settings.json")

// ── Assistant-usage totals memoization ─────────────────────────────────────
// The session journal is append-only and its entries are immutable
// (session-manager contract), so the assistant usage totals depend only on
// the entry list's identity (length + last entry id). The status line is
// rebuilt every frame; walking the whole branch to re-sum identical numbers
// dominated CPU in long sessions. WeakMap-keyed by the session manager, so
// entries die with their session.

interface AssistantUsageTotals {
	costUsd: number
	totalInput: number
	totalOutput: number
	lastTurn: { input: number; output: number } | null
}

interface UsageTotalsCacheEntry {
	/** Array identity of the journal: pushes keep the reference (cache miss
	 *  only on growth), while fork/rewind reassignments replace it — so the
	 *  reference catches same-length journal replacements that length alone
	 *  would miss. */
	fileEntries: unknown[]
	entryCount: number
	leafId: unknown
	totals: AssistantUsageTotals
}

const branchUsageTotalsCache = new WeakMap<object, UsageTotalsCacheEntry>()
const entriesUsageTotalsCache = new WeakMap<object, UsageTotalsCacheEntry>()

function sumAssistantUsage(entries: SessionEntry[]): AssistantUsageTotals {
	let costUsd = 0
	let totalInput = 0
	let totalOutput = 0
	let lastTurn: { input: number; output: number } | null = null
	for (const entry of entries) {
		if (entry.type !== "message") continue
		const message = entry.message
		if (message.role !== "assistant") continue
		const u = message.usage
		costUsd += u.cost.total
		totalInput += u.input
		totalOutput += u.output
		lastTurn = { input: u.input, output: u.output }
	}
	return { costUsd, totalInput, totalOutput, lastTurn }
}

/** The session-manager fields used as the O(1) cache identity. The leaf
 *  id comes from the public getLeafId() accessor; fileEntries has no public
 *  length/fingerprint, so this is a deliberate peek at a private field —
 *  an upstream rename makes it undefined and the accessors below then skip
 *  caching entirely (correct, just slower), never serve stale totals. */
function sessionWalkIdentity(sessionManager: unknown): { fileEntries: unknown[]; leafId: unknown } | undefined {
	const sm = sessionManager as { fileEntries?: unknown; getLeafId?: () => unknown }
	const leafId = typeof sm.getLeafId === "function" ? sm.getLeafId() : undefined
	return Array.isArray(sm.fileEntries) ? { fileEntries: sm.fileEntries, leafId } : undefined
}

/** Memoized assistant usage totals over an entry walk (branch or full
 *  journal), recomputed only when the journal grows — plus a leaf change
 *  (branch switch) when `includeLeafId` (the branch walk depends on it,
 *  the full journal does not). */
function memoizedUsageTotals(
	ctx: ExtensionContext,
	cache: WeakMap<object, UsageTotalsCacheEntry>,
	walk: () => SessionEntry[],
	includeLeafId: boolean,
): AssistantUsageTotals {
	const identity = sessionWalkIdentity(ctx.sessionManager)
	if (!identity) return sumAssistantUsage(walk())
	const cached = cache.get(ctx.sessionManager)
	if (
		cached &&
		cached.fileEntries === identity.fileEntries &&
		cached.entryCount === identity.fileEntries.length &&
		(!includeLeafId || cached.leafId === identity.leafId)
	) {
		return cached.totals
	}
	const totals = sumAssistantUsage(walk())
	cache.set(ctx.sessionManager, {
		fileEntries: identity.fileEntries,
		entryCount: identity.fileEntries.length,
		leafId: identity.leafId,
		totals,
	})
	return totals
}

/** Memoized assistant usage totals over the active branch: recomputed only
 *  when the journal grows or the leaf (branch switch) changes. */
export function branchAssistantUsageTotals(ctx: ExtensionContext): AssistantUsageTotals {
	return memoizedUsageTotals(ctx, branchUsageTotalsCache, () => ctx.sessionManager.getBranch(), true)
}

/** Memoized assistant usage totals over the full journal (branch-agnostic). */
export function entriesAssistantUsageTotals(ctx: ExtensionContext): AssistantUsageTotals {
	return memoizedUsageTotals(ctx, entriesUsageTotalsCache, () => ctx.sessionManager.getEntries(), false)
}

export function readStatusLineCommand(): string | null {
	try {
		// Stat-gated read: the footer factory consults this on rebuild, so it
		// must not re-read and re-parse the settings file every time.
		const settings = readJsonCached(HARNESS_SETTINGS_PATH)
		const statusLine = settings.statusLine
		const cmd =
			statusLine && typeof statusLine === "object" ? (statusLine as Record<string, unknown>).command : undefined
		if (typeof cmd !== "string" || cmd.length === 0) return null
		if (cmd.startsWith("~/")) return resolve(homedir(), cmd.slice(2))
		return cmd
	} catch {
		return null
	}
}

export function buildScriptPayload(
	ctx: ExtensionContext,
	status: "idle" | "generating",
	sessionStartMs: number,
	linesAdded: number,
	linesRemoved: number,
) {
	const sessionId = ctx.sessionManager.getSessionId()
	const usage = ctx.getContextUsage()

	const { costUsd, totalInput, totalOutput, lastTurn } = branchAssistantUsageTotals(ctx)
	const billing = getBillingStatusLine()

	return {
		// kimchi fields
		model: { id: ctx.model?.id ?? null, name: ctx.model?.name ?? null },
		context: {
			used: usage?.tokens ?? null,
			limit: usage?.contextWindow ?? null,
			percent: usage?.percent ?? null,
		},
		credits: billing?.amount ?? null,
		budget: billing?.budget ?? null,
		workspace: { cwd: ctx.cwd, current_dir: ctx.cwd, anchor_dir: getActiveAnchor() ?? null },
		status,
		session: {
			cost_usd: costUsd,
			last_turn: lastTurn,
			id: ctx.sessionManager.getSessionId(),
			name: ctx.sessionManager.getSessionName() ?? null,
			transcript_path: ctx.sessionManager.getSessionFile(),
		},
		// claude code compat fields
		cost: {
			total_cost_usd: costUsd,
			total_duration_ms: Date.now() - sessionStartMs,
			total_lines_added: linesAdded,
			total_lines_removed: linesRemoved,
		},
		context_window: {
			context_window_size: usage?.contextWindow ?? null,
			used_percentage: usage?.percent ?? null,
			remaining_percentage: usage?.percent != null ? 100 - usage.percent : null,
			current_usage: usage?.tokens != null ? { input_tokens: usage.tokens } : null,
			total_input_tokens: totalInput,
			total_output_tokens: totalOutput,
		},
		exceeds_200k_tokens: (usage?.tokens ?? 0) > 200_000,
		permissions: {
			mode: getPermissionMode(sessionId),
		},
		multi_model: {
			enabled: getMultiModelEnabled(ctx.sessionManager),
		},
		phase: getCurrentPhase(sessionId),
	}
}

export class StatusLineScript implements Component {
	private cachedLines: string[] = []

	constructor(private getControlsLine: (width: number) => string | null) {}

	setLines(lines: string[]): void {
		this.cachedLines = lines
	}

	invalidate(): void {}

	render(width: number): string[] {
		const scriptLines = this.cachedLines.map((line) => truncateToWidth(line, width))
		// The callback returns an already-fitted line (compaction ladder →
		// priority shed → truncation applied inside), so no extra work here.
		const controls = this.getControlsLine(width)
		if (!controls) return scriptLines
		return [...scriptLines, "", controls]
	}
}

const BAR_WIDTH = 16

/** Compact form builders */

/** Compact form for the context segment: drops the bar, keeps `N% ctx`. */
export function buildContextCompact(ctx: CompactionContext, percent: number, pctColor?: "error" | "warning"): Segment {
	const pctStr = pctColor ? ctx.semantic(pctColor, `${Math.round(percent)}%`) : ctx.accent(`${Math.round(percent)}%`)
	const ctxStr = ctx.dim("ctx")
	const text = `${pctStr} ${ctxStr}`
	return {
		id: "context",
		text,
		width: visibleWidth(text),
		raw: { kind: "context", percent, pctColor },
	}
}

/** Compact form for model: abbreviates "multi-model (kimi-k2.6)" to "m-m (kimi-k2.6)". */
export function buildModelAbbrev(ctx: CompactionContext, multiModel: boolean, modelId: string): Segment {
	const label = multiModel ? `m-m (${modelId})` : modelId
	const text = `${ctx.accent(label)} ${ctx.dim("→ ctrl+p")}`
	return {
		id: "model",
		text,
		width: visibleWidth(text),
		raw: { kind: "model", multiModel, modelId },
	}
}

/** Compact form for phase: drops the "phase:" prefix, keeps just the value. */
export function buildPhaseCompact(ctx: CompactionContext, phase: string): Segment {
	const text = ctx.accent(phase)
	return {
		id: "phase",
		text,
		width: visibleWidth(text),
		raw: { kind: "phase", phase },
	}
}

/** Compaction action for ferment: drop the leading colorized `ferment:`
 *  substring in place. The rest of the segment is unchanged, so no rebuild. */
function dropFermentPrefix(segs: Segment[]): boolean {
	const idx = segs.findIndex((s) => s.id === "ferment")
	if (idx === -1) return false
	const seg = segs[idx]
	if (seg.raw?.kind !== "ferment") return false
	if (!seg.text.startsWith(seg.raw.prefix)) return false
	const newText = seg.text.slice(seg.raw.prefix.length)
	segs[idx] = { id: seg.id, text: newText, width: seg.width - seg.raw.prefixWidth }
	return true
}

/** Regex to strip trailing shortcut hints like "→ shift+tab" or "→ option+tab"
 *  from segments that have them. Tolerates compound SGR runs on both sides:
 *  pi 1.3 dim tokens open as `\x1b[<color>m\x1b[2m` and close as `\x1b[22;39m`, so a
 *  single-escape match would orphan the space + color-open and render `mode  ·`. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences are required for matching real terminal output
export const SHORTCUT_TAIL = /\s*(?:\x1b\[[\d;]*m)*→\s+[\w+]+(?:\x1b\[[\d;]*m\s*)*$/

/** Strip shortcut hints from the named segments. Returns true if any were stripped. */
function stripShortcutHintsAcross(segments: Segment[], ids: SegmentId[]): boolean {
	let changed = false
	for (const id of ids) {
		const i = segments.findIndex((s) => s.id === id)
		if (i === -1) continue
		const stripped = segments[i].text.replace(SHORTCUT_TAIL, "")
		if (stripped !== segments[i].text) {
			segments[i] = { ...segments[i], text: stripped, width: visibleWidth(stripped) }
			changed = true
		}
	}
	return changed
}

/** Replace a segment by ID with a new Segment (or null to skip). Returns true if changed. */
function replaceSegment(segs: Segment[], id: SegmentId, next: Segment | null): boolean {
	const i = segs.findIndex((s) => s.id === id)
	if (i === -1 || !next) return false
	if (segs[i].text === next.text) return false
	segs[i] = next
	return true
}

/** Helper for compaction steps: rebuild a segment in place from its raw inputs.
 *  Type-safe: only matches segments whose `raw.kind` equals the requested kind. */
function recompactSegment<K extends SegmentRaw["kind"]>(
	segs: Segment[],
	id: SegmentId,
	kind: K,
	builder: (raw: Extract<SegmentRaw, { kind: K }>) => Segment,
): boolean {
	const seg = segs.find((s) => s.id === id)
	if (!seg || seg.raw?.kind !== kind) return false
	return replaceSegment(segs, id, builder(seg.raw as Extract<SegmentRaw, { kind: K }>))
}

/** The ordered compaction steps */
const STEPS: CompactionStep[] = [
	{
		name: "drop-work-pr-state",
		apply: (segs) =>
			recompactSegment(segs, "work-pr", "work-pr", (raw) => ({
				id: "work-pr",
				text: raw.compact,
				width: visibleWidth(raw.compact),
			})),
	},
	{
		name: "drop-context-bar",
		apply: (segs, ctx) =>
			recompactSegment(segs, "context", "context", (raw) => buildContextCompact(ctx, raw.percent, raw.pctColor)),
	},
	{
		name: "abbrev-model-label",
		apply: (segs, ctx) =>
			recompactSegment(segs, "model", "model", (raw) => buildModelAbbrev(ctx, raw.multiModel, raw.modelId)),
	},
	{
		name: "drop-shortcut-hints",
		apply: (segs) => stripShortcutHintsAcross(segs, ["permissions", "model", "ferment"]),
	},
	{
		name: "drop-phase-prefix",
		apply: (segs, ctx) => recompactSegment(segs, "phase", "phase", (raw) => buildPhaseCompact(ctx, raw.phase)),
	},
	{
		name: "drop-ferment-prefix",
		apply: (segs) => dropFermentPrefix(segs),
	},
	{
		name: "compact-ferment-v2",
		apply: (segs, ctx) =>
			recompactSegment(segs, "ferment", "ferment-v2", (raw) => {
				const text = ctx.accent(raw.state)
				return { id: "ferment", text, width: visibleWidth(text) }
			}),
	},
]

/** Visible width of the line a segment array would render to. */
function segmentsLineWidth(segments: Segment[], sepWidth: number): number {
	if (segments.length === 0) return 0
	return segments.reduce((sum, s) => sum + s.width, 0) + (segments.length - 1) * sepWidth
}

function joinSegments(segments: Segment[], sep: string): string {
	return segments.map((s) => s.text).join(sep)
}

/** Whole-segment shedding order, applied after the compaction ladder when the
 *  line still doesn't fit. Segments earlier in this list disappear first.
 *
 *  The core three — permissions, model, context — are deliberately NOT in this
 *  list: they are the modes the user changes most frequently and must survive
 *  any terminal width. Compaction still shrinks them (context bar → `N% ctx`,
 *  shortcut hints stripped); only outright removal is off the table.
 *
 *  This order is hardcoded and beats user pinning: a pinned segment is a
 *  display preference, not a survival guarantee. */
const SHED_ORDER: SegmentId[] = [
	"dap",
	"lsp",
	"work-tree",
	"work-pr",
	"team",
	"tags",
	"phase",
	"usage",
	"memory",
	"shells",
	"agents",
	"thinking",
	"credits",
	"budget",
	"ferment",
]

/** Fit segments into `width` columns: run the compaction ladder, then shed
 *  whole segments in SHED_ORDER until the line fits. The input `segments`
 *  array and the segment objects themselves are not mutated — a shallow copy
 *  of each segment is compacted/shed internally. Returns the surviving
 *  segments; if only core segments remain and still overflow, the caller is
 *  responsible for tail-truncating the rendered line. */
export function fitSegments(
	segments: Segment[],
	width: number,
	ctx: CompactionContext,
	sepWidth: number,
	extraSteps: CompactionStep[] = [],
): Segment[] {
	const working = segments.map((s) => ({ ...s }))
	const fits = () => segmentsLineWidth(working, sepWidth) <= width

	if (fits()) return working

	for (const step of [...STEPS, ...extraSteps]) {
		step.apply(working, ctx)
		if (fits()) return working
	}

	for (const id of SHED_ORDER) {
		const i = working.findIndex((s) => s.id === id)
		if (i === -1) continue
		working.splice(i, 1)
		if (fits()) return working
	}

	return working
}

// ── Segment construction (shared by StatusLine and the script controls line) ─

function dimText(theme: Theme, s: string): string {
	return theme.fg("dim", s)
}

function accentText(theme: Theme, s: string): string {
	return `${resolvedAccentFg(theme)}${s}${RST_FG}`
}

function semanticText(theme: Theme, color: "success" | "warning" | "error", s: string): string {
	return `${resolvedSemanticFg(theme, color)}${s}${RST_FG}`
}

export function buildCompactionContext(theme: Theme): CompactionContext {
	return {
		dim: (s) => dimText(theme, s),
		accent: (s) => accentText(theme, s),
		semantic: (color, s) => semanticText(theme, color as "success" | "warning" | "error", s),
	}
}

/** `abbrev-budget` needs the theme (via `formatBudgetStatusLine`), which
 *  CompactionContext doesn't carry — so it can't live in the STEPS array. */
function buildAbbrevBudgetStep(theme: Theme): CompactionStep {
	return {
		name: "abbrev-budget",
		apply: (segs) =>
			recompactSegment(segs, "budget", "budget", (raw) => {
				const text = formatBudgetStatusLine(raw.percentage, theme)
				return { id: "budget", text, width: visibleWidth(text), raw }
			}),
	}
}

/** Fit segments into `width` (compaction ladder → priority shed), join them
 *  into one line, and tail-truncate if even the core survivors overflow.
 *  Shared fitting logic for any line built from status-line segments. */
export function renderFittedLine(segments: Segment[], width: number, theme: Theme): string {
	const sep = ` ${dimText(theme, "·")} `
	const survivors = fitWithBudgetStep(segments, width, theme)
	return truncateToWidth(joinSegments(survivors, sep), width)
}

/** Fit segments using the full pipeline. Encapsulates the budget abbreviation
 *  step so callers don't repeat the same `fitSegments` invocation shape. */
function fitWithBudgetStep(segments: Segment[], width: number, theme: Theme): Segment[] {
	const sep = ` ${dimText(theme, "·")} `
	return fitSegments(segments, width, buildCompactionContext(theme), visibleWidth(sep), [buildAbbrevBudgetStep(theme)])
}

function buildModelSegment(ctx: ExtensionContext, theme: Theme): Segment {
	const multiModel = getMultiModelEnabled(ctx.sessionManager)
	const selectedModelId = ctx.model?.id ?? "n/a"
	const modelId = selectedModelId
	const label = multiModel ? `multi-model (${modelId})` : modelId
	const text = `${accentText(theme, label)} ${dimText(theme, "→ ctrl+p")}`
	return {
		id: "model",
		text,
		width: visibleWidth(text),
		raw: { kind: "model", multiModel, modelId },
	}
}

function buildThinkingSegment(ctx: ExtensionContext, theme: Theme, pinned: boolean): Segment | null {
	if (!pinned) return null
	// Tri-state curation: reasoning models without distinct levels show `on`
	// (the provider default applies), non-reasoning models `off` — the same
	// vocabulary as the /model THINKING column. A session level only shows
	// when level selection is meaningful.
	const selection = thinkingSelection(ctx.model)
	const level = isAutoRoutedModel(ctx.model)
		? "auto"
		: selection.mode === "none"
			? selection.reasoning
				? "on"
				: "off"
			: (ctx.thinkingLevel ?? "—")
	const text = `${dimText(theme, "thinking:")}${accentText(theme, level)}`
	return { id: "thinking", text, width: visibleWidth(text) }
}

function buildUsageSegment(ctx: ExtensionContext, theme: Theme, pinned: boolean): Segment | null {
	if (!pinned) return null
	const { totalInput, totalOutput } = entriesAssistantUsageTotals(ctx)
	if (!totalInput && !totalOutput) {
		const text = dimText(theme, "↑0 ↓0")
		return { id: "usage", text, width: visibleWidth(text) }
	}
	const tokens = [totalInput ? `↑${formatCount(totalInput)}` : "", totalOutput ? `↓${formatCount(totalOutput)}` : ""]
		.filter(Boolean)
		.join(" ")
	return { id: "usage", text: dimText(theme, tokens), width: visibleWidth(tokens) }
}

// Context is one of the three hardcoded core elements (with permissions and
// model): it always renders, no pinned gate.
function buildContextSegment(ctx: ExtensionContext, theme: Theme): Segment {
	const contextUsage = ctx.getContextUsage()
	const pct = contextUsage?.percent ?? 0

	if (pct === 0) {
		const bar = dimText(theme, "░".repeat(BAR_WIDTH))
		const text = `${bar} ${accentText(theme, "0%")} ${dimText(theme, "ctx")}`
		return {
			id: "context",
			text,
			width: visibleWidth(text),
			raw: { kind: "context", percent: 0, pctColor: undefined },
		}
	}

	const filled = Math.max(0, Math.min(BAR_WIDTH, Math.round((pct / 100) * BAR_WIDTH)))
	const bar = `${semanticText(theme, "success", "█".repeat(filled))}${dimText(theme, "░".repeat(BAR_WIDTH - filled))}`
	const pctColor = pct > 90 ? "error" : pct > 70 ? "warning" : undefined
	const pctStr = pctColor
		? semanticText(theme, pctColor, `${Math.round(pct)}%`)
		: accentText(theme, `${Math.round(pct)}%`)
	const text = `${bar} ${pctStr} ${dimText(theme, "ctx")}`
	return { id: "context", text, width: visibleWidth(text), raw: { kind: "context", percent: pct, pctColor } }
}

function buildPhaseSegment(ctx: ExtensionContext, theme: Theme, pinned: boolean): Segment | null {
	if (!pinned) return null
	const phase = getCurrentPhase(ctx.sessionManager.getSessionId())
	if (!phase) {
		const text = `${dimText(theme, "phase:")}${dimText(theme, "—")}`
		return { id: "phase", text, width: visibleWidth(text), raw: { kind: "phase", phase: "—" } }
	}
	const text = `${dimText(theme, "phase:")}${accentText(theme, phase)}`
	return { id: "phase", text, width: visibleWidth(text), raw: { kind: "phase", phase } }
}

type ParsedTag = { key: string; value: string }

function buildTagsSegment(theme: Theme, parsed: ParsedTag[], pinned: boolean): Segment | null {
	if (!pinned) return null
	const display = parsed.filter((t) => t.key !== "team" && t.key !== "phase")
	if (display.length === 0) {
		const text = `${dimText(theme, "tags:")} ${dimText(theme, "—")}`
		return { id: "tags", text, width: visibleWidth(text) }
	}
	const formatted = display.map((t) => dimText(theme, `${t.key}:${t.value}`)).join(dimText(theme, " "))
	const text = `${dimText(theme, "tags:")}${formatted}`
	return { id: "tags", text, width: visibleWidth(text) }
}

function buildTeamSegment(theme: Theme, parsed: ParsedTag[], pinned: boolean): Segment | null {
	if (!pinned) return null
	const team = parsed.find((t) => t.key === "team")
	if (!team) {
		const text = `${dimText(theme, "team:")} ${dimText(theme, "—")}`
		return { id: "team", text, width: visibleWidth(text) }
	}
	const text = `${dimText(theme, "team:")}${accentText(theme, team.value)}`
	return { id: "team", text, width: visibleWidth(text) }
}

function buildPermissionsSegment(
	theme: Theme,
	statusLineData: ReadonlyFooterDataProvider,
	pinned: boolean,
): Segment | null {
	const mode = statusLineData.getExtensionStatuses().get("permissions-mode")
	if (!mode) {
		if (pinned) {
			const text = `${dimText(theme, "● ")}${dimText(theme, "— ")}${dimText(theme, "→ shift+tab")}`
			return { id: "permissions", text, width: visibleWidth(text) }
		}
		return null
	}
	return { id: "permissions", text: mode, width: visibleWidth(mode) }
}

/**
 * Remote indicator for the bottom bar — same REMOTE · workspace as the header.
 * Hidden when local; opt-out via /customize-status-line (`hidden`).
 */
function buildEnvironmentSegment(theme: Theme, hidden: boolean): Segment | null {
	if (hidden) return null
	const workspace = readRemoteWorkspacePresentation()
	if (!workspace) return null
	const label = `REMOTE · ${workspace.workspaceName}`
	const text = theme.fg("mdLink", label)
	return { id: "environment", text, width: visibleWidth(text) }
}

function buildDapSegment(theme: Theme, statusLineData: ReadonlyFooterDataProvider, pinned: boolean): Segment | null {
	if (!pinned) return null
	const dapStatus = statusLineData.getExtensionStatuses().get("dap")
	if (!dapStatus) return null
	// Same label/value styling as the LSP segment: dim the "DAP:" label,
	// accent the adapter state that follows.
	const colonIdx = dapStatus.indexOf(":")
	if (colonIdx === -1) return { id: "dap", text: accentText(theme, dapStatus), width: visibleWidth(dapStatus) }
	const label = dimText(theme, dapStatus.slice(0, colonIdx + 1))
	const value = dapStatus.slice(colonIdx + 1).trimStart()
	const text = value.length > 0 ? `${label} ${accentText(theme, value)}` : label
	return { id: "dap", text, width: visibleWidth(text) }
}

function buildLspSegment(theme: Theme, statusLineData: ReadonlyFooterDataProvider, pinned: boolean): Segment | null {
	if (!pinned) return null
	const lspStatus = statusLineData.getExtensionStatuses().get("lsp")
	if (!lspStatus) return null
	// Style "LSP:" as dimmed label, server names as accent. Preserve the
	// space after the colon so the label and value don't render run-together
	// (e.g. "LSP:typescript-language-server" instead of "LSP: typescript-language-server").
	const colonIdx = lspStatus.indexOf(":")
	if (colonIdx === -1) return { id: "lsp", text: accentText(theme, lspStatus), width: visibleWidth(lspStatus) }
	const label = dimText(theme, lspStatus.slice(0, colonIdx + 1))
	const value = lspStatus.slice(colonIdx + 1).trimStart()
	const text = value.length > 0 ? `${label} ${accentText(theme, value)}` : label
	return { id: "lsp", text, width: visibleWidth(text) }
}

function buildCreditsSegment(theme: Theme, pinned: boolean): Segment | null {
	if (!pinned) return null
	const amount = getBillingStatusLine()?.amount
	if (!amount) return null
	const text = formatCreditsStatusLine(amount, theme)
	return { id: "credits", text, width: visibleWidth(text) }
}

/** `feature · PR #7 open` or a legacy PR/MR status without the branch prefix. */
const WORK_PR_STATUS = /^(?:([^ ]+) · )?(PR|MR) ([#!]\d+)(?: (.+))?$/

/**
 * Only the PR number stands out, accented and underlined as the link; the label and state stay muted. The state
 * is extra detail, so the compaction ladder drops it first (`PR #7 open` → `PR #7`).
 *
 * Extension-status-driven: renders whenever the pull-request-status
 * extension sets a status, unless the user opted out via `hidden`.
 */
function buildWorkPrSegment(theme: Theme, statusLineData: ReadonlyFooterDataProvider, hidden: boolean): Segment | null {
	if (hidden) return null
	const statuses = statusLineData.getExtensionStatuses()
	const status = statuses.get("work-pr")
	if (!status) return null
	const match = WORK_PR_STATUS.exec(status)
	const statusBranch = match?.[1] ?? (!status.includes(" ") ? status : undefined)
	if (statusBranch) {
		// Git's watcher updates before the next provider poll; never render a link for the old checkout.
		const branch = statuses.get("work-branch") ?? statusLineData.getGitBranch()
		if (!branch || branch === "detached") return null
		if (branch !== statusBranch) {
			const text = accentText(theme, branch)
			return { id: "work-pr", text, width: visibleWidth(text) }
		}
	}
	if (!match) {
		// Waiting, several links or a lookup problem: a muted label and an accented value.
		const space = status.indexOf(" ")
		const text =
			space === -1
				? accentText(theme, status)
				: `${dimText(theme, status.slice(0, space))} ${accentText(theme, status.slice(space + 1))}`
		return { id: "work-pr", text, width: visibleWidth(text) }
	}
	const [, branch, label, number, state] = match
	const url = statuses.get("work-pr-url")
	const prefix = branch ? `${accentText(theme, branch)} ${dimText(theme, "·")} ` : ""
	const compact = `${prefix}${dimText(theme, label)} ${theme.underline(accentText(theme, url ? hyperlink(number, url) : number))}`
	if (!state) return { id: "work-pr", text: compact, width: visibleWidth(compact) }
	const text = `${compact} ${dimText(theme, state)}`
	return { id: "work-pr", text, width: visibleWidth(text), raw: { kind: "work-pr", compact } }
}

/** The linked worktree the session's commands run in, as the PR status extension sets it. */
function buildWorkTreeSegment(theme: Theme, statusLineData: ReadonlyFooterDataProvider): Segment | null {
	const status = statusLineData.getExtensionStatuses().get("work-tree")
	if (!status) return null
	// Directory only: the branch lives in the work-pr segment next to this one.
	const text = `${dimText(theme, "⎇")} ${dimText(theme, status)}`
	return { id: "work-tree", text, width: visibleWidth(text) }
}

function buildBudgetSegment(theme: Theme, pinned: boolean): Segment | null {
	if (!pinned) return null
	const budget = getBillingStatusLine()?.budget
	if (!budget) return null
	const [percentage = budget] = budget.split(" ", 1)
	const text = formatBudgetStatusLine(budget, theme)
	return { id: "budget", text, width: visibleWidth(text), raw: { kind: "budget", percentage } }
}

/** Extension status key the background-bash extension sets to the number of
 *  running managed Bash commands (cleared when none run). */
export const SHELLS_STATUS_KEY = "shells"

/** Activity segments (agents, shells) render only while something runs, and
 *  always last on the line, so appearing/disappearing shifts nothing else. */
const ACTIVITY_IDS: ReadonlySet<SegmentId> = new Set(["agents", "shells"])

function buildAgentsSegment(theme: Theme, pinned: boolean): Segment | null {
	if (!pinned) return null
	const count = getActiveAgentCount()
	if (count === 0) return null
	const text = accentText(theme, `${count} agent${count === 1 ? "" : "s"}`)
	return { id: "agents", text, width: visibleWidth(text) }
}

function buildShellsSegment(theme: Theme, statusLineData: ReadonlyFooterDataProvider, hidden: boolean): Segment | null {
	if (hidden) return null
	const count = Number(statusLineData.getExtensionStatuses().get(SHELLS_STATUS_KEY))
	if (!Number.isInteger(count) || count <= 0) return null
	const text = accentText(theme, `${count} shell${count === 1 ? "" : "s"}`)
	return { id: "shells", text, width: visibleWidth(text) }
}

/** Extension status key the memory extension sets to the number of recalled
 *  facts currently in context (cleared when the delivery ledger empties or
 *  the session toggle disables memory). */
export const MEMORY_STATUS_KEY = "memory"

/** Extension status key for the session's own stored-fact count (set when
 *  an incremental capture commits; grows per session). */
export const MEMORY_SAVED_STATUS_KEY = "memory-saved"

/** Extension-status-driven like shells, but pinned-only (off by default):
 *  renders the recalled/saved counts after memory first delivers or
 *  captures something, only when the user pinned the element. Each half
 *  renders only when its value is present. */
function buildMemorySegment(theme: Theme, statusLineData: ReadonlyFooterDataProvider, pinned: boolean): Segment | null {
	if (!pinned) return null
	const statuses = statusLineData.getExtensionStatuses()
	const recalled = Number(statuses.get(MEMORY_STATUS_KEY))
	const saved = Number(statuses.get(MEMORY_SAVED_STATUS_KEY))
	const showRecalled = Number.isInteger(recalled) && recalled > 0
	const showSaved = Number.isInteger(saved) && saved > 0
	if (!showRecalled && !showSaved) return null
	const parts: string[] = []
	if (showRecalled) parts.push(`${accentText(theme, String(recalled))} ${dimText(theme, "recalled")}`)
	if (showSaved) parts.push(`${accentText(theme, String(saved))} ${dimText(theme, "saved")}`)
	const text = `${dimText(theme, "memory:")} ${parts.join(` ${dimText(theme, "·")} `)}`
	return { id: "memory", text, width: visibleWidth(text) }
}

function buildFermentSegment(
	theme: Theme,
	pinned: boolean,
	statusLineData: ReadonlyFooterDataProvider,
): Segment | null {
	const runStatus = statusLineData.getExtensionStatuses().get("ferment-v2")
	if (runStatus) {
		const text = accentText(theme, runStatus)
		return {
			id: "ferment",
			text,
			width: visibleWidth(text),
			raw: { kind: "ferment-v2", state: runStatus.split(" · ")[0] },
		}
	}
	const display = formatFermentStatusLineDisplay(getActiveFerment(), getFermentContinuationPolicy(), {
		dim: (s) => dimText(theme, s),
		accent: (s) => accentText(theme, s),
	})
	// No active ferment: only show the placeholder when the user has
	// explicitly pinned the segment (so they can see it's wired up but
	// idle). Unpinned, hide it entirely — "Ferment: —" is noise when no
	// ferment is running.
	if (!display) {
		if (!pinned) return null
		const text = `${dimText(theme, "Ferment:")} ${dimText(theme, "—")}`
		return { id: "ferment", text, width: visibleWidth(text) }
	}

	// Active ferment: always render, even when unpinned. The status line is
	// the primary surface for ferment progress and must not be hidden by
	// default. This matches the ScriptFooter path (ui.ts) which shows the
	// ferment segment unconditionally when there is one.
	return {
		id: "ferment",
		text: display.text,
		width: display.width,
		raw: { kind: "ferment", prefix: display.prefix, prefixWidth: display.prefixWidth },
	}
}

export interface StatusLineBuildContext {
	ctx: ExtensionContext
	theme: Theme
	statusLineData: ReadonlyFooterDataProvider
}

/** Build the full status-line segment pool in display order.
 *  Permissions and model ALWAYS lead — they are the modes the user changes
 *  most frequently, so no other segment (ferment name included) may push them
 *  off the left edge. Everything else follows. */
export function buildStatusLineSegments(
	{ ctx, theme, statusLineData }: StatusLineBuildContext,
	pinned: ReadonlySet<SegmentId>,
	// Opt-out set for defaultVisible, extension-status-driven segments
	// (work-pr/shells): they render whenever their extension sets a status, so
	// the customize UI hides them here instead of through pinning.
	hidden: ReadonlySet<SegmentId> = new Set<SegmentId>(),
): Segment[] {
	const tags = peekActiveTags(ctx.sessionManager)
		.map(parseTag)
		.filter((t): t is ParsedTag => t !== null)

	return [
		buildPermissionsSegment(theme, statusLineData, pinned.has("permissions")),
		buildModelSegment(ctx, theme),
		buildEnvironmentSegment(theme, hidden.has("environment")),
		buildThinkingSegment(ctx, theme, pinned.has("thinking")),
		buildFermentSegment(theme, pinned.has("ferment"), statusLineData),
		buildCreditsSegment(theme, pinned.has("credits")),
		buildBudgetSegment(theme, pinned.has("budget")),
		buildContextSegment(ctx, theme),
		buildUsageSegment(ctx, theme, pinned.has("usage")),
		buildPhaseSegment(ctx, theme, pinned.has("phase")),
		buildTagsSegment(theme, tags, pinned.has("tags")),
		buildTeamSegment(theme, tags, pinned.has("team")),
		buildLspSegment(theme, statusLineData, pinned.has("lsp")),
		buildDapSegment(theme, statusLineData, pinned.has("dap")),
		buildWorkTreeSegment(theme, statusLineData),
		buildWorkPrSegment(theme, statusLineData, hidden.has("work-pr")),
		buildMemorySegment(theme, statusLineData, pinned.has("memory")),
		buildAgentsSegment(theme, pinned.has("agents")),
		buildShellsSegment(theme, statusLineData, hidden.has("shells")),
	].filter((s): s is Segment => s !== null)
}

/** Segments shown below a custom `statusLine.command` script's output
 *  (StatusLineScript's controls line). A subset of the full pool: the script
 *  usually covers context/usage itself, so the controls line carries
 *  permissions, model, ferment, and billing — in pool order so permissions
 *  and model lead — fitted through the same compaction/shed pipeline. */
const CONTROLS_LINE_IDS: ReadonlySet<SegmentId> = new Set([
	"permissions",
	"model",
	"environment",
	"ferment",
	"credits",
	"budget",
	"work-pr",
])
const CONTROLS_LINE_PINNED: ReadonlySet<SegmentId> = new Set(["credits", "budget"])

export function buildControlsLineSegments(
	buildCtx: StatusLineBuildContext,
	// Same opt-out semantics as the main status line: a hidden work-pr stays
	// out of the script controls line too.
	hidden: ReadonlySet<SegmentId> = new Set<SegmentId>(),
): Segment[] {
	return buildStatusLineSegments(buildCtx, CONTROLS_LINE_PINNED, hidden).filter((s) => CONTROLS_LINE_IDS.has(s.id))
}

export class StatusLine implements Component {
	constructor(
		private ctx: ExtensionContext,
		private theme: Theme,
		private statusLineData: ReadonlyFooterDataProvider,
	) {}

	invalidate(): void {}

	private dim(s: string): string {
		return dimText(this.theme, s)
	}

	private permissionsWarning(): string | null {
		const text = this.statusLineData.getExtensionStatuses().get("permissions-warning")
		if (!text) return null
		return this.theme.fg("warning", text)
	}

	private updateSegment(): { text: string; width: number } | null {
		// Info-line segment (rendered above the status line), NOT one of the
		// status-line `Segment`s above — it has no SegmentId because it never
		// participates in compaction. The installed outcome (background-update
		// extension) replaces the nag (startup-update extension) when both are
		// set — same slot, success styling.
		const statuses = this.statusLineData.getExtensionStatuses()
		const installedText = statuses.get("update-installed")
		if (installedText) {
			return { text: this.theme.fg("success", installedText), width: visibleWidth(installedText) }
		}
		const nagText = statuses.get("update-available")
		if (!nagText) return null
		return { text: this.theme.fg("accent", nagText), width: visibleWidth(nagText) }
	}

	render(width: number): string[] {
		const config = readStatusLineConfig()
		const pinnedSet = new Set<SegmentId>(config.pinned)
		// Context is hardcoded: it always renders, and pinned membership only
		// selects its display group. Force-add so even configs that unpinned it
		// keep the default right-group placement.
		pinnedSet.add("context")
		const hiddenSet = new Set<SegmentId>(config.hidden)
		const allSegments = buildStatusLineSegments(
			{ ctx: this.ctx, theme: this.theme, statusLineData: this.statusLineData },
			pinnedSet,
			hiddenSet,
		)

		const sep = ` ${this.dim("·")} `

		const hintText = this.dim("/ for commands")
		const hintWidth = visibleWidth(hintText)

		// The hint always lives at the far right edge, independent of pinning.
		// Reserve its space upfront so compaction uses the right budget.
		const minHintGap = 2
		const hintReserve = hintWidth + minHintGap
		const contentBudget = Math.max(0, width - hintReserve)

		// Fit ALL segments as one pool against the full content budget. Pinned
		// segments get no upfront reservation: the hardcoded compaction/shedding
		// priority beats pinning, so a pinned low-priority segment sheds before
		// the core permissions/model/context trio is touched.
		const survivors = fitWithBudgetStep(allSegments, contentBudget, this.theme)

		// Core segments (permissions/model) must always lead the line, even if a
		// persisted config marks them as pinned. Pinning only affects display order
		// for non-core segments.
		const CORE_LEAD_IDS: Set<SegmentId> = new Set(["permissions", "model"])

		// Display order: unpinned group left, pinned group right, then the
		// activity segments (agents, shells) last — they come and go, so keeping
		// them at the end means nothing else shifts when they do.
		const unpinned = survivors.filter(
			(s) => !ACTIVITY_IDS.has(s.id) && (!pinnedSet.has(s.id) || CORE_LEAD_IDS.has(s.id)),
		)
		const pinned = survivors.filter((s) => !ACTIVITY_IDS.has(s.id) && pinnedSet.has(s.id) && !CORE_LEAD_IDS.has(s.id))
		const activity = survivors.filter((s) => ACTIVITY_IDS.has(s.id))

		const contentLine = [unpinned, pinned, activity]
			.filter((group) => group.length > 0)
			.map((group) => joinSegments(group, sep))
			.join(sep)

		// Append hint at the far right when there is room; truncate if not.
		let line: string
		const contentWidth = visibleWidth(contentLine)
		if (contentWidth + minHintGap + hintWidth <= width) {
			const padding = width - contentWidth - hintWidth
			line = `${contentLine}${" ".repeat(padding)}${hintText}`
		} else {
			line = contentWidth > width ? truncateToWidth(contentLine, width) : contentLine
		}

		const infoLine = this.buildInfoLine(width)
		return infoLine ? [infoLine, line] : [line]
	}

	private buildInfoLine(width: number): string {
		let line = ""
		const permissionsWarningText = this.permissionsWarning()
		const updateSeg = this.updateSegment()

		let remainingWidth = width
		if (permissionsWarningText) {
			line = truncateToWidth(permissionsWarningText, remainingWidth)
			remainingWidth -= visibleWidth(line)
		}

		if (updateSeg && remainingWidth >= updateSeg.width + 2) {
			line = `${line}${" ".repeat(remainingWidth - updateSeg.width)}${updateSeg.text}`
		}

		return line
	}
}
