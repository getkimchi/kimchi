/**
 * Bash-tool guard
 *
 * Steers the LLM away from backgrounding processes with `&`, `nohup`,
 * or `disown` — such processes escape the bash tool's lifecycle and
 * become orphaned, consuming memory until the container OOMs.
 *
 * Two layers of nudging:
 *
 *   1. **Preference (upstream).** The consolidated `## Tool Selection`
 *      section in the core system prompt plus an override of the bash
 *      tool's description. The upstream snippet
 *      "Execute bash commands (ls, grep, find, etc.)" tells the model
 *      bash can do those things — exactly the substitution we steer
 *      against. The override fixes the snippet, and the consolidated
 *      section makes the substitution rules explicit. This layer also
 *      carries the read/edit/write preference: use the dedicated
 *      tools instead of `cat` / `sed -i` / shell redirects. Goal: the
 *      model picks the dedicated tool the first time, not after being
 *      told. The resource toggle controls the runtime guard below, not
 *      Kimchi's core tool-selection preference. If the extension was
 *      loaded for the current session, its bash description override
 *      also remains registered until the session restarts.
 *
 *      The description override is delivered via `pi.registerTool()` on
 *      `session_start`, re-registering the bash tool with an overridden
 *      `description` but the same `execute`/`renderCall`/`renderResult`.
 *      This writes into the real tool-definition registry, which every
 *      later `pi.getAllTools()` call reads from — unlike mutating a
 *      `pi.getAllTools()` result in place, which returns a fresh,
 *      disposable array of fresh objects on every call and never reaches
 *      the prompt builder's own later call.
 *
 *   2. **Guard (downstream).** Inspects each bash call. When the command
 *      backgrounds a process, emits a steer message pointing at the
 *      supported alternatives (managed background, or the `daemon` tool
 *      when experimental features are enabled). Hard-blocking is opt-in
 *      via `blockOnThreshold: true`. read/edit/write patterns are
 *      classification-only: the prompt-level preference (layer 1)
 *      carries those, so they no longer steer, block, or count (see
 *      docs/bash-tool-guard.md for the benchmark rationale).
 *      Classification is retained for tests and future telemetry.
 *
 * Four categories are classified:
 *   - background — standalone `&`, `nohup`, `disown` (the only steered
 *             category).
 *   - read  — `cat <file>`, `head <file>`, `tail <file>`, `less <file>`,
 *             `bat <file>`, `sed -n '<range>p' <file>` (read-only sed).
 *   - edit  — `sed -i ... <file>`, `perl -i -pe ... <file>`,
 *             `awk -i inplace ... <file>` (in-place mutation).
 *   - write — `>` / `>>` redirect to a regular file, `tee <file>`, heredoc
 *             redirect (`<<EOF > file`), `printf ... > file`,
 *             `echo ... > file`.
 *
 * Behaviour:
 *   - First background match within a session: steer (don't block).
 *   - Second background match: hard-block with a reason — but only when
 *     `blockOnThreshold: true` is passed to the extension. The default
 *     is warn-only so adopting the guard never stalls a session if the
 *     alternatives are unavailable.
 *   - Per-category thresholds: only `background` steers, so only its
 *     budget is consulted; read/edit/write thresholds are inert (kept
 *     for the options contract).
 *   - Counters reset on `session_start` and each user `input`.
 *   - Warn-only steer coalescing resets on `session_start` and each assistant
 *     `turn_start`, so parallel bash calls cannot build a steer backlog.
 *   - Disabled in plan-mode permission context (inspection, not
 *     enforcement — same rationale as `exploration-guard`).
 *   - Explicit user request override (background only): detects both
 *     tool names ("nohup", "disown") and semantic intents ("run in the
 *     background", "detached"). Uses word-boundary matching to avoid
 *     false positives.
 *   - Emits domain events via pi.events for telemetry to observe.
 *   - `grep` / `rg` / `ag` and `find` are intentionally NOT guarded: they
 *     have legitimate uses outside code-search and the false-positive cost
 *     outweighs the savings.
 */

import type { ExtensionAPI, ExtensionContext, InputEvent } from "@earendil-works/pi-coding-agent"
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent"
import { isResourceEnabled } from "../resources/store.js"
import {
	BASH_TOOL_GUARD_EVENTS,
	type BashToolGuardAllowedByUserRequestPayload,
	type BashToolGuardBlockPayload,
	type BashToolGuardWarnPayload,
} from "./bash-tool-guard-events.js"
import { isExperimentalFeaturesEnabled } from "./experimental.js"
import { getPermissionMode } from "./permissions/mode-controller.js"
import { parseCommandSegments, type Segment } from "./permissions/taxonomy.js"
import { emitSteerFired, emitSteerOutcome, isSteerDisabled } from "./steer-events.js"
import { markHarnessSteer } from "./steer-marker.js"

const RESOURCE_ID = "extensions.bash-tool-guard"

export const STEER_MESSAGE_TYPE = "bash-tool-guard-steer"

export type BashCategory = "read" | "edit" | "write" | "background"

export interface BashClassification {
	category: BashCategory
	suggestion: string
	/** A short, human-readable rendering of the matched segment (for steer text). */
	matchedSegment: string
	/** The tool name detected (first token). */
	tool: string
}

export interface PerCategoryThresholds {
	/** Inert: read/edit/write no longer steer (classification-only).
	 *  Retained so the options contract stays stable. */
	read?: number
	edit?: number
	write?: number
	/** Budget for the backgrounding category — the only steered one. */
	background?: number
}

export interface BashGuardOptions {
	/** Number of warnings per category before hard-blocking. Default: 1.
	 *  Overridden by per-category values when set. */
	warnThreshold?: number
	/** Per-category overrides for the warn threshold. */
	warnThresholds?: PerCategoryThresholds
	/** Predicate to temporarily disable the guard (e.g., during plan mode). */
	isEnabled?: () => boolean
	/** When true, the guard hard-blocks bash calls once the per-category
	 *  warn threshold is exceeded. Default: false (warn/steer only).
	 *  Hard blocking is opt-in so users can adopt the guard without
	 *  risking session stalls if the replacement tool is unavailable
	 *  or misconfigured in a given environment. */
	blockOnThreshold?: boolean
}

export interface BashGuardResult {
	decision: "allow"
	/** When the allow was due to an explicit user request, this is set. */
	reason?: "user-request"
}

export interface BashGuardWarnResult {
	decision: "warn"
	category: BashCategory
	suggestion: string
	matchedSegment: string
	tool: string
	count: number
}

export interface BashGuardBlockResult {
	decision: "block"
	category: BashCategory
	suggestion: string
	matchedSegment: string
	tool: string
	count: number
}

export type BashGuardDecision = BashGuardResult | BashGuardWarnResult | BashGuardBlockResult

const WARN_STEER_BASE =
	"Bash-tool guard: backgrounding with `%matchedSegment%` detaches the process from the bash tool's lifecycle — " +
	"it becomes orphaned and can consume memory until the container OOMs.\n\n%suggestion%"

const BLOCK_REASON_BASE =
	"Bash-tool guard: blocked backgrounding (%matchedSegment%) after a warning in this session. " +
	"%suggestion% To override, disable the bash-tool-guard extension in resource settings."

const READ_SUGGESTION = "Use the read tool with the file path (and offset/limit for head/tail)."
const EDIT_SUGGESTION = "Use the edit tool with old_string/new_string."
const WRITE_SUGGESTION = "Use the edit tool for targeted changes or the write tool for full-file replacements."

function backgroundSuggestion(): string {
	const daemon = isExperimentalFeaturesEnabled()
	const lines = [
		"Two supported ways to run a long command, depending on whether it must outlive the session:",
		"- Session-scoped: run it with the bash tool — after its initial handoff (~15s) you get a handle and its live log path and it continues by default while other tools stay available; exit results are delivered automatically (do not poll); stop it via bash_control stop_handles. It is killed when the session ends.",
	]
	if (daemon) {
		lines.push(
			"- Must keep running after the session ends (e.g. a server someone connects to afterwards), and only then: use the `daemon` tool instead.",
		)
	} else {
		lines.push(
			"- Must keep running after the session ends: restate that requirement to the user before finishing — managed background is killed at session end.",
		)
	}
	lines.push(
		"Never background with `&`, `nohup`, or `disown` — the process escapes the bash tool's lifecycle and becomes orphaned, consuming memory until the container OOMs.",
	)
	return lines.join("\n")
}

/**
 * Replacement description for the bash tool. Keeps the original output
 * truncation behaviour from upstream but explicitly excludes the
 * file-operation substitutions and lists what bash IS for. Delivered via
 * `pi.registerTool()` on `session_start` (see `bashToolGuardExtension`)
 * rather than by mutating a `pi.getAllTools()` result — the registry
 * write is what actually reaches the rendered system prompt.
 */
// Private: the flag-aware `bashToolDescription()` below is the single
// public entry point — everything (override + tests) must go through the
// GATE-aware variant, never reach for the constant directly (the raw
// const contains the experimental `daemon` mention).
const BASH_TOOL_DESCRIPTION = `
Execute a bash command for operations without a dedicated tool: build commands, test runners, git, package managers, system administration, shell scripting.

DO NOT use bash for: reading files (use \`read\`), editing files (use \`edit\`), writing files (use \`write\`), searching file contents (use \`grep\`), finding files by pattern (use \`find\`), or listing directories (use \`ls\`) — dedicated tools are faster and unlock LSP context.

DO NOT pipe output through \`tail\` or \`head\` to limit it — long output is already handled for you: results show the last 200 lines (8KB) and the complete output is saved to a log file whose path is included in the result. To find something in it, \`grep\` the log; never re-run a command just to see a different part of its output. Piping also hides progress until the process ends. Targeted filters you want regardless (e.g. \`| grep -E "FAIL|Error"\`) are fine.

For long-running commands (builds, tests, training), just run them: if the command is still running at its initial handoff (~15s), you receive a process handle and the path of its live log, and the command continues by default while other tools stay available. Each process's exit result is delivered automatically — do not poll; do independent work while it runs, but avoid commands or edits that could conflict with it (same files, package managers, ports, generated output). Call bash_control to inspect the cohort (wait: false), to stop specific handles (stop_handles), or with wait: true when you genuinely have no other work until something changes — an explicit wait returns at the first exit or a bounded checkpoint (five minutes by default, ten minutes at most), giving you a prompt to reassess before waiting again. To be woken when specific output appears (a server is ready, a first failure), run \`until grep -qE "<success>|<failure>" <log>; do sleep 1; done\` as its own bash command — its exit is delivered like any other. Always include failure patterns, or a crash looks like waiting. Run away processes cannot escape: every background process is bounded by a harness-owned safety limit, not by any timeout you set.

DO NOT background processes with \`&\`, \`nohup\`, or \`disown\` — they escape the bash tool's process lifecycle and become orphaned, consuming memory until the container OOMs. Managed background (bash + bash_control) is killed when the session ends — use the \`daemon\` tool instead when, and only when, a process must keep running after your session ends (e.g. a server someone connects to afterwards).

Returns stdout and stderr. Output is truncated to the last 200 lines or 8KB (whichever is hit first); the full output is saved to a log file named in the result.

Each command runs in a fresh shell rooted at the session working directory; \`cd\` does NOT persist between bash tool calls. Use absolute paths, or chain \`cd <dir> && <command>\` within a single call.

When you need to install a tool or library, prefer pre-built packages (apt, brew, pip, npm, cargo install) over compiling from source — only build from source when no package exists or you need a specific build configuration. Compiling from source is slow, wastes wall-clock, and often produces the same result a package manager would.
`.trim()

/**
 * Pure helper: returns a description override for the given tool name, or
 * `undefined` when no override applies. Kept as a pure function so tests
 * can exercise it without a mock `pi` and so the override rules are
 * visible at a glance.
 */
/**
 * The bash description to use in the CURRENT environment. When the
 * experimental daemon tools are disabled, strip the `daemon`-mentioning
 * sentence from BASH_TOOL_DESCRIPTION so the model is never steered
 * toward a tool that doesn't exist.
 */
export function bashToolDescription(): string {
	if (isExperimentalFeaturesEnabled()) return BASH_TOOL_DESCRIPTION
	return BASH_TOOL_DESCRIPTION.replace(
		"Managed background (bash + bash_control) is killed when the session ends — use the `daemon` tool instead when, and only when, a process must keep running after your session ends (e.g. a server someone connects to afterwards).",
		"Managed background (bash + bash_control) is killed when the session ends.",
	)
}

export function toolDescriptionOverride(name: string): string | undefined {
	if (name !== "bash") return undefined
	return bashToolDescription()
}

/**
 * Pure helper: applies the description override to a tool definition,
 * returning a new tool definition. Always returns a new object (never
 * the input) so callers can rely on immutability. Tools with no override
 * get a shallow copy with the same description.
 */
export function applyDescriptionOverride<T extends { name: string; description: string }>(tool: T): T {
	const override = toolDescriptionOverride(tool.name)
	return { ...tool, description: override ?? tool.description }
}

/**
 * Pure classification of a bash command. Returns null when the command is
 * not one of the guarded anti-patterns. Used by both the guard class and
 * the unit tests.
 *
 * Shell parsing is delegated to `parseCommandSegments` from the permissions
 * taxonomy so the parser stays in one place. Detection is best-effort:
 * exotic shell syntax (process substitution, eval'd strings, complex
 * nested subshells) may slip through; we treat the steer-first design as
 * the safety net.
 */
function maskQuotedShellText(command: string): string {
	let quote: "'" | '"' | undefined
	let masked = ""
	for (let index = 0; index < command.length; index++) {
		const char = command[index]
		if (quote) {
			if (quote === '"' && char === "\\" && index + 1 < command.length) {
				masked += "  "
				index++
				continue
			}
			masked += char === "\n" ? "\n" : " "
			if (char === quote) quote = undefined
			continue
		}
		if (char === "\\" && index + 1 < command.length) {
			masked += "  "
			index++
			continue
		}
		if (char === "'" || char === '"') {
			quote = char
			masked += " "
			continue
		}
		// A word-start `#` begins a comment. Mask it so comment text cannot
		// trigger the redirect or nohup fallbacks. Keep the newline.
		if (char === "#" && (index === 0 || /[\s;&|()]/.test(command[index - 1]))) {
			while (index < command.length && command[index] !== "\n") {
				masked += " "
				index++
			}
			if (index < command.length) masked += "\n"
			continue
		}
		masked += char
	}
	return masked
}

export function classifyBashCommand(command: string): BashClassification | null {
	const segments = parseCommandSegments(command)

	// Category 0: background — detect shell backgrounding operators that
	// orphan processes. Checked before segment-level categories because
	// these are shell-level constructs, not command-level tools.
	const bg = detectBackgrounding(command, segments)
	if (bg) return bg

	// tree-sitter-bash wraps some compound redirects around a list, and does
	// not expose a file redirect that follows a heredoc marker. Keep the old
	// guard's best-effort write warning for those shapes without changing the
	// permission taxonomy's poison segment.
	if (segments.some((segment) => segment.ops.some(({ op }) => op === "(" || op === "<<"))) {
		const firstLine = command.split("\n", 1)[0]
		const redirect = /(?:^|(?<=\s)|(?<=<<-?\w+))\d*(?:&>>|&>|>>|>\||>)/.exec(maskQuotedShellText(firstLine))
		if (redirect) {
			const originalTarget = firstLine.slice(redirect.index + redirect[0].length)
			const rawTarget = /^\s*(?:"[^"]*"|'[^']*'|[^\s;|&]+)/.exec(originalTarget)?.[0].trim()
			// A closing `)` of a subshell sticks to an unquoted target. Strip it so
			// `(ls > /dev/null)` is seen as a stream target.
			const target = rawTarget && !/^["']/.test(rawTarget) ? rawTarget.replace(/\)+$/, "") : rawTarget
			if (target && !isStreamRedirectTarget(target)) {
				return {
					category: "write",
					suggestion: WRITE_SUGGESTION,
					matchedSegment: firstLine,
					tool: segments[0]?.tokens[0] ?? ">",
				}
			}
		}
	}

	for (const segment of segments) {
		// Drop the leading tool name to inspect args.
		const tokens = segment.tokens
		const tool = tokens[0]
		if (!tool) continue

		const matchedSegment = tokens.join(" ")

		// Category 1: write — `> file` / `>> file` redirect to a non-stream
		// target, OR `tee <file>`. We treat any non-stream `>` / `>>` / `&>` /
		// `&>>` op in any segment as a write signal because the redirect target is
		// the file the model wants to produce.
		for (const op of segment.ops) {
			if (
				(op.op === ">" || op.op === ">>" || op.op === "&>" || op.op === "&>>") &&
				op.target &&
				!isStreamRedirectTarget(op.target)
			) {
				return { category: "write", suggestion: WRITE_SUGGESTION, matchedSegment, tool }
			}
		}
		if (tool === "tee" && tokens.length >= 2) {
			return { category: "write", suggestion: WRITE_SUGGESTION, matchedSegment, tool }
		}

		// Category 2: edit — in-place mutation flags.
		if (isInPlaceEditTool(tool, tokens)) {
			return { category: "edit", suggestion: EDIT_SUGGESTION, matchedSegment, tool }
		}

		// Category 3: read — tools whose only purpose is to print a file's
		// contents, plus `sed -n` read mode. Each requires at least one
		// positional file argument; bare `cat` / `head` reading stdin is
		// harmless and not flagged.
		if (isFileReader(tool, tokens)) {
			return { category: "read", suggestion: READ_SUGGESTION, matchedSegment, tool }
		}
	}

	return null
}

/**
 * Detect shell-level backgrounding patterns that orphan processes from
 * the bash tool's process lifecycle. When the bash command completes
 * normally, the shell exits — but processes launched with `&`, `nohup &`,
 * or `& disown` survive in the child's process group and are never
 * cleaned up (killProcessTree is only called on timeout/abort, not on
 * normal completion — see patch item 8b).
 *
 * Patterns detected:
 *   - `nohup` as a command token (not inside quoted strings)
 *   - `disown` as a command token (not inside quoted strings)
 *   - Any standalone `&` (not `&&` logical AND)
 *
 * Returns a BashClassification with category "background" or null.
 */
function detectBackgrounding(command: string, segments: Segment[]): BashClassification | null {
	// Check nohup/disown via parsed token segments to avoid false positives
	// on quoted text (e.g. `echo "do not use nohup"`).
	for (const segment of segments) {
		const tokens = segment.tokens
		const tool = tokens[0]
		if (!tool) continue

		// `nohup` as the first token of any segment — always backgrounds/detaches
		if (tool === "nohup") {
			return {
				category: "background",
				suggestion: backgroundSuggestion(),
				matchedSegment: tokens.join(" "),
				tool: "nohup",
			}
		}

		// `disown` as the first token of any segment — removes a job from
		// shell job control, deliberately orphaning it.
		if (tool === "disown") {
			return {
				category: "background",
				suggestion: backgroundSuggestion(),
				matchedSegment: tokens.join(" "),
				tool: "disown",
			}
		}
	}

	const unquoted = maskQuotedShellText(command)
	if (segments.some((segment) => segment.tokens.length === 0) && /(?:^|[\s;&|])nohup(?:\s|$)/.test(unquoted)) {
		return {
			category: "background",
			suggestion: backgroundSuggestion(),
			matchedSegment: "nohup",
			tool: "nohup",
		}
	}

	const hasBackgroundOperator =
		hasStandaloneBackgroundOperator(command) &&
		segments.some((segment) => segment.ops.some(({ op }) => op === "&" || op === "("))
	if (hasBackgroundOperator) {
		return {
			category: "background",
			suggestion: backgroundSuggestion(),
			matchedSegment: "& (background)",
			tool: "&",
		}
	}

	return null
}

function hasStandaloneBackgroundOperator(command: string): boolean {
	let quote: "'" | '"' | undefined
	for (let index = 0; index < command.length; index++) {
		const char = command[index]
		if (quote) {
			if (quote === '"' && char === "\\") index++
			else if (char === quote) quote = undefined
			continue
		}
		if (char === "\\") {
			index++
			continue
		}
		if (char === "'" || char === '"') {
			quote = char
			continue
		}
		if (
			char === "&" &&
			command[index - 1] !== "&" &&
			command[index - 1] !== ">" &&
			command[index + 1] !== "&" &&
			command[index + 1] !== ">"
		) {
			return true
		}
	}
	return false
}

const STREAM_REDIRECT_TARGETS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"])

function isStreamRedirectTarget(target: string): boolean {
	const quote = target[0]
	const cooked =
		target.length >= 2 && (quote === '"' || quote === "'") && target.endsWith(quote) ? target.slice(1, -1) : target
	return STREAM_REDIRECT_TARGETS.has(cooked)
}

/**
 * `sed -i`, `sed -i<suffix>`, `perl -i`, `perl -i<suffix>`, and
 * `awk -i inplace`. These mutate the file in place; the LLM should use
 * `edit` instead so the diff is reviewable and reversible.
 */
function isInPlaceEditTool(tool: string, tokens: string[]): boolean {
	if (tool === "sed") {
		return tokens.slice(1).some((t) => t === "-i" || t.startsWith("-i"))
	}
	if (tool === "perl") {
		return tokens.slice(1).some((t) => t === "-i" || t.startsWith("-i"))
	}
	if (tool === "awk") {
		// awk uses `-i file` (separate arg), not a fused flag.
		for (let i = 1; i < tokens.length - 1; i++) {
			if (tokens[i] === "-i" && tokens[i + 1] === "inplace") return true
		}
	}
	return false
}

const READER_TOOLS = new Set(["cat", "head", "tail", "less", "more", "bat", "batcat"])
const HEAD_TAIL_VALUE_OPTIONS = new Set(["-n", "--lines", "-c", "--bytes"])

function isFileReader(tool: string, tokens: string[]): boolean {
	if (!READER_TOOLS.has(tool)) {
		// `sed -n '<range>p' <files...>` is read-only sed usage.
		if (tool === "sed") {
			const args = tokens.slice(1)
			const hasQuiet = args.includes("-n") || args.includes("--quiet") || args.includes("--silent")
			// Heuristic: read mode usually has `-n` together with a `p` print
			// command. Without `-n` and `p` it's an editing sed that we
			// don't catch here (and which the edit category catches via -i).
			if (!hasQuiet) return false
			const printCmd = args.find((a) => /p\b/.test(a) && !/^[-]/.test(a))
			if (!printCmd) return false
		} else {
			return false
		}
	}
	// Every guarded reader takes a file path. Bare readers and option values
	// such as the `5` in `head -n 5` operate on stdin and are harmless.
	const args = tokens.slice(1)
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]
		if ((tool === "head" || tool === "tail") && HEAD_TAIL_VALUE_OPTIONS.has(arg)) {
			index++
			continue
		}
		if (!arg.startsWith("-")) return true
	}
	return false
}

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Semantic intent phrases that imply an explicit user request to
 * background a process. Matched against the (lowercased) user prompt.
 *
 * Why regex instead of plain word lists: natural-language prompts use
 * varied phrasings ("run this in the background", "launch it detached").
 * Word lists catch only the literal form; regexes cover the common
 * variants while staying readable.
 *
 * Each pattern must be a complete regex (anchored with \b where needed).
 * Test new patterns in `bash-tool-guard.test.ts` before adding.
 */
const BACKGROUND_INTENT_PATTERNS: RegExp[] = [
	// "run in the background", "run this in background"
	/\brun\b.*\bbackground\b/,
	// "run it detached", "launch detached"
	/\bdetached\b/,
	// "use nohup", "run with nohup"
	/\bnohup\b/,
]

export class BashToolGuard {
	private readonly warnThresholds: Record<BashCategory, number>
	private readonly isEnabled: () => boolean
	private readonly blockOnThreshold: boolean
	private readonly categoryCounts: Map<BashCategory, number> = new Map()
	/** Most recent user prompt text, lowercased. Used to detect explicit
	 *  requests like "run it in the background" or "use nohup" so the
	 *  guard doesn't override an explicit user instruction. */
	private lastUserPrompt = ""

	constructor(options: BashGuardOptions = {}) {
		const defaultThreshold = options.warnThreshold ?? 1
		this.warnThresholds = {
			read: options.warnThresholds?.read ?? defaultThreshold,
			edit: options.warnThresholds?.edit ?? defaultThreshold,
			write: options.warnThresholds?.write ?? defaultThreshold,
			background: options.warnThresholds?.background ?? defaultThreshold,
		}
		this.isEnabled = options.isEnabled ?? (() => true)
		this.blockOnThreshold = options.blockOnThreshold ?? false
	}

	reset(): void {
		this.categoryCounts.clear()
		this.lastUserPrompt = ""
	}

	/** Record the most recent user prompt so the guard can detect explicit
	 *  requests. Call this from the `input` event handler. */
	setLastUserPrompt(text: string): void {
		this.lastUserPrompt = text.toLowerCase()
	}

	/** Returns the lowercased user prompt (for testing and debugging). */
	getLastUserPrompt(): string {
		return this.lastUserPrompt
	}

	/** True when the user's most recent prompt explicitly requests the
	 *  matched backgrounding tool or intent. Detection is two-tiered:
	 *    1. Program-name match (word-boundary): "use nohup",
	 *       "disown it".
	 *    2. Semantic intent match: "run in the background", "detached",
	 *       "nohup" — catches prompts that don't mention the operator
	 *       by name but clearly intend the operation.
	 *  Both use word-boundary matching to avoid false positives. */
	isExplicitlyRequested(matchedSegment: string): boolean {
		if (!this.lastUserPrompt) return false
		// First token of the matched segment is the tool name.
		const tool = matchedSegment.split(/\s+/)[0]?.toLowerCase()
		if (tool) {
			const toolPattern = new RegExp(`\\b${escapeRegex(tool)}\\b`)
			if (toolPattern.test(this.lastUserPrompt)) return true
		}
		// Semantic intent fallback — catches intent without naming the tool.
		return BACKGROUND_INTENT_PATTERNS.some((pattern) => pattern.test(this.lastUserPrompt))
	}

	getCount(category: BashCategory): number {
		return this.categoryCounts.get(category) ?? 0
	}

	/** Threshold for the backgrounding category (the only steered one). */
	getWarnThreshold(category: BashCategory): number {
		return this.warnThresholds[category]
	}

	/**
	 * Inspect a bash command. Returns:
	 *   - `{ decision: "allow" }` when the command is fine, or when it
	 *     matches a read/edit/write classification (those are
	 *     classification-only — layer 1 carries the preference).
	 *   - `{ decision: "warn", ... }` for the first backgrounding match,
	 *     AND for every subsequent one when `blockOnThreshold` is false
	 *     (default). The LLM keeps getting nudged on each occurrence.
	 *   - `{ decision: "block", ... }` once the background warnThreshold
	 *     is exceeded, but only when `blockOnThreshold` is true (opt-in).
	 */
	recordCommand(command: string): BashGuardDecision {
		if (!this.isEnabled()) return { decision: "allow" }
		const classification = classifyBashCommand(command)
		if (!classification) return { decision: "allow" }

		// Layer 2 steers only on backgrounding. read/edit/write remain
		// classification-only: the prompt-level preference (layer 1)
		// carries those — see docs/bash-tool-guard.md for the rationale.
		if (classification.category !== "background") {
			return { decision: "allow" }
		}

		// Explicit user request: "run it in the background", "use nohup",
		// etc. The user knows what they're asking for; don't override.
		if (this.isExplicitlyRequested(classification.matchedSegment)) {
			return { decision: "allow", reason: "user-request" }
		}

		const threshold = this.warnThresholds[classification.category]
		const count = (this.categoryCounts.get(classification.category) ?? 0) + 1
		this.categoryCounts.set(classification.category, count)

		if (count > threshold) {
			// Hard blocking is opt-in. When disabled, the guard keeps
			// steering on every occurrence instead of refusing the call.
			// The downstream `tool_call` handler falls back to a warn in
			// that case so the LLM keeps getting nudged without losing
			// the ability to proceed.
			if (!this.blockOnThreshold) {
				return {
					decision: "warn",
					category: classification.category,
					suggestion: classification.suggestion,
					matchedSegment: classification.matchedSegment,
					tool: classification.tool,
					count,
				}
			}
			return {
				decision: "block",
				category: classification.category,
				suggestion: classification.suggestion,
				matchedSegment: classification.matchedSegment,
				tool: classification.tool,
				count,
			}
		}

		return {
			decision: "warn",
			category: classification.category,
			suggestion: classification.suggestion,
			matchedSegment: classification.matchedSegment,
			tool: classification.tool,
			count,
		}
	}

	/** Build the steer message text for a `warn` decision. */
	formatWarnText(result: BashGuardWarnResult): string {
		return WARN_STEER_BASE.replace("%matchedSegment%", result.matchedSegment).replace("%suggestion%", result.suggestion)
	}

	/** Build the block reason text for a `block` decision. */
	formatBlockReason(result: BashGuardBlockResult): string {
		return BLOCK_REASON_BASE.replace("%matchedSegment%", result.matchedSegment).replace(
			"%suggestion%",
			result.suggestion,
		)
	}
}

export default function bashToolGuardExtension(pi: ExtensionAPI, options?: BashGuardOptions): void {
	let ctx: ExtensionContext | undefined
	let warnOnlySteerSentThisTurn = false

	const guard = new BashToolGuard({
		...options,
		isEnabled: () => {
			// Caller predicate (if any) is consulted first so users can
			// disable the guard from their own config. Plan mode then
			// short-circuits because inspection should never be enforced,
			// regardless of what the caller asked for.
			if (options?.isEnabled && !options.isEnabled()) return false
			// Kill switch: the env flag wires into this same off-path
			// rather than adding a second disable route.
			if (isSteerDisabled("bash_tool_guard")) return false
			const sessionId = ctx?.sessionManager.getSessionId()
			if (!sessionId) return true
			// Plan mode is for inspection; the existing exploration-guard
			// precedent disables itself there. We follow suit so deep
			// reads during scoping aren't blocked.
			return getPermissionMode(sessionId)?.mode !== "plan"
		},
	})

	// Domain event helper: emit a `warn` / `block` / `user-request-allow`
	// event. No-ops silently when `pi.events` is unavailable on the host.
	function emitGuardEvent(channel: string, payload: unknown): void {
		try {
			pi.events.emit(channel, payload)
		} catch {
			// Older pi-coding-agent versions may not expose `events`. The
			// guard still functions correctly without telemetry.
		}
	}

	// Outcome tracking: after a block/warn intervenes on a
	// category, watch the next N bash calls. If the same category recurs
	// within the window the steer was ignored ("repeated"); if the window
	// closes without a recurrence it held ("complied"). Windows are keyed
	// PER CATEGORY — an interleaved intervention on a different category
	// must not silently abandon the first category's window (that would
	// systematically drop outcome events and bias the compliance metric).
	const GUARD_OUTCOME_WINDOW = 3
	const pendingOutcomes = new Map<BashCategory, number>()

	function recordGuardIntervention(category: BashCategory): void {
		// A same-category intervention while a window is still open means the
		// previous steer was ignored — report "repeated", then re-arm so a
		// further recurrence is also measured.
		if (pendingOutcomes.has(category)) {
			emitOutcome("repeated")
		}
		pendingOutcomes.set(category, GUARD_OUTCOME_WINDOW)
	}

	function resetOutcomeTracking(): void {
		pendingOutcomes.clear()
	}

	/** Watch an allowed bash call against every open outcome window. */
	function observeAllowedCallForOutcome(): void {
		for (const [category, remaining] of pendingOutcomes) {
			if (remaining <= 1) {
				pendingOutcomes.delete(category)
				emitOutcome("complied")
			} else {
				pendingOutcomes.set(category, remaining - 1)
			}
		}
	}

	function emitOutcome(outcome: "complied" | "repeated"): void {
		if (!isSteerDisabled("bash_tool_guard")) {
			emitSteerOutcome(pi, "bash_tool_guard", outcome, {
				interactive: ctx?.hasUI,
				sessionId: ctx?.sessionManager.getSessionId(),
			})
		}
	}

	pi.on("session_start", (_event, sessionCtx) => {
		ctx = sessionCtx
		guard.reset()
		warnOnlySteerSentThisTurn = false
		resetOutcomeTracking()

		// Re-register the bash tool with the overridden description.
		// `registerTool()` writes into the real tool-definition registry
		// (upstream's documented way to override a built-in tool), so it
		// is visible to every later `pi.getAllTools()` call — including
		// the one the kimchi prompt-enrichment handler makes to build the
		// system prompt. Re-created on every `session_start` (not once at
		// factory-load time) so `cwd` tracks the actual resolved session
		// cwd across resumes/forks, and so a fresh bash tool object is
		// registered even if a previous session already registered one.
		pi.registerTool(applyDescriptionOverride(createBashToolDefinition(sessionCtx.cwd)))
	})

	pi.on("turn_start", () => {
		warnOnlySteerSentThisTurn = false
	})

	pi.on("input", (event: InputEvent) => {
		if (event.source === "extension") return
		// Capture the prompt text BEFORE reset so isExplicitlyRequested can
		// still see it after the counters clear.
		const prompt = typeof event.text === "string" ? event.text : ""
		guard.reset()
		guard.setLastUserPrompt(prompt)
	})

	pi.on("tool_call", (event) => {
		if (!event.toolName) return { block: false }
		if (event.toolName !== "bash") return { block: false }

		// Dynamic resource toggle: consult the resource store on every
		// bash call so users can disable the guard mid-session from the
		// /resources UI without a restart. Startup-time disablement is
		// still handled by the extension filter; this is a no-op there.
		if (!isResourceEnabled(RESOURCE_ID)) return { block: false }

		const input = event.input as { command?: unknown }
		const command = typeof input.command === "string" ? input.command : ""
		if (!command) return { block: false }

		const result = guard.recordCommand(command)
		if (result.decision === "allow") {
			observeAllowedCallForOutcome()
			// Surface user-request overrides so we can measure how often
			// users explicitly ask for bash usage.
			if (result.reason === "user-request") {
				const classification = classifyBashCommand(command)
				if (classification) {
					const payload: BashToolGuardAllowedByUserRequestPayload = {
						category: classification.category,
						tool: classification.tool,
					}
					emitGuardEvent(BASH_TOOL_GUARD_EVENTS.ALLOWED_BY_USER_REQUEST, payload)
				}
			}
			return { block: false }
		}

		if (result.decision === "block") {
			const payload: BashToolGuardBlockPayload = {
				category: result.category,
				tool: result.tool ?? "",
				count: result.count,
				interactive: ctx?.hasUI ?? true,
			}
			emitGuardEvent(BASH_TOOL_GUARD_EVENTS.BLOCK, payload)
			recordGuardIntervention(result.category)
			return {
				block: true,
				reason: guard.formatBlockReason(result),
			}
		}

		// decision === "warn"
		const payload: BashToolGuardWarnPayload = {
			category: result.category,
			tool: result.tool ?? "",
			count: result.count,
			interactive: ctx?.hasUI ?? true,
		}
		emitGuardEvent(BASH_TOOL_GUARD_EVENTS.WARN, payload)
		recordGuardIntervention(result.category)

		// Warn-only mode must not enqueue one steer per parallel bash call.
		// Upstream drains queued steers one per turn, so duplicates can keep
		// the agent running long after the task is complete. Hard-block mode
		// keeps its existing per-category warn/block behavior. Telemetry above
		// still records every warn decision, including coalesced steers.
		if (!options?.blockOnThreshold) {
			if (warnOnlySteerSentThisTurn) return { block: false }
			warnOnlySteerSentThisTurn = true
		}
		pi.sendMessage(
			{
				customType: STEER_MESSAGE_TYPE,
				content: [{ type: "text", text: markHarnessSteer(guard.formatWarnText(result)) }],
				display: false,
			},
			{ deliverAs: "steer" },
		)
		// Register the fire so the steer:outcome self-attributes back to this
		// warn (the guard's own domain warn event stays on its channel).
		emitSteerFired(pi, "bash_tool_guard", "warn", {
			interactive: ctx?.hasUI,
			sessionId: ctx?.sessionManager.getSessionId(),
		})
		return { block: false }
	})
}
