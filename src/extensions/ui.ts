import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Api, Model } from "@earendil-works/pi-ai"
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { getAgentDir, isEditToolResult, isWriteToolResult } from "@earendil-works/pi-coding-agent"
import type { Component, TUI } from "@earendil-works/pi-tui"
import { isKeyRelease, Key, matchesKey } from "@earendil-works/pi-tui"
import { RST_FG, resolvedAccentFg } from "../ansi.js"
import { PromptEditor } from "../components/editor.js"
import { LOGO_SNOW_INTERVAL_MS, LogoHeader } from "../components/logo.js"
import {
	buildControlsLineSegments,
	buildScriptPayload,
	readStatusLineCommand,
	renderFittedLine,
	StatusLine,
	StatusLineScript,
} from "../components/status-line.js"
import { readStatusLineConfig } from "../config/status-line-config.js"
import { collapseAll, expandNext, resetState } from "../expand-state.js"
import { getActiveAnchor } from "../shared/active-anchor.js"
import { refreshGitBranch } from "../utils.js"
import { getCommunityTierHeaderNotice, subscribeBillingStatus } from "./billing/status.js"
import { isBareExitAlias } from "./exit-utils.js"
import { formatDuration } from "./format.js"
import { isUserBashRunning } from "./interactive-user-bash.js"
import { sessionHasImages } from "./model-guard.js"
import { getHeaderPromo } from "./remote-workspace/promo.js"
import { isReviewTerminalInputActive } from "./review-command/active-runs.js"
import { isRawInputCaptureActive } from "./shared-input.js"
import {
	isSessionModeOnboardingStatusLineSuppressed,
	registerSharedStatusLineRenderer,
	setSessionModeOnboardingStatusLineSuppressed,
} from "./shared-status-line.js"
import { createWorkingAnimator, type WorkingAnimator } from "./spinner.js"
import { createStopBackgroundPrompt } from "./stop-background/prompt.js"
import { createBranchPoller } from "./ui-branch-poll.js"
import { invalidateFoldPlans, lastFrameHadCurrentTurnRow } from "./work-collapse/fold-units.js"
import { getCollapseWorkMode } from "./work-collapse/mode.js"
import { pressExpandKey } from "./work-collapse/view-state.js"

export { requestSharedStatusLineRender, setSessionModeOnboardingStatusLineSuppressed } from "./shared-status-line.js"

function modelsAreEqual(a: Model<Api>, b: Model<Api>): boolean {
	return a.provider === b.provider && a.id === b.id
}

/** Reason a model was skipped during ctrl+p cycle. */
export interface SkippedModel {
	model: Model<Api>
	reason: string
}

/** Result of findNextCompatibleModel — the selected model plus any skipped candidates. */
export interface NextModelResult {
	model: Model<Api> | undefined
	skipped: SkippedModel[]
}

/**
 * Iterates through the model list starting after currentIndex, wrapping around,
 * and returns the first model compatible with the current context (token count
 * and vision requirements). Also collects a list of all skipped models with
 * human-readable reasons, which the caller can surface in a notification.
 */
export function findNextCompatibleModel(
	available: readonly Model<Api>[],
	currentIndex: number,
	currentTokens: number | null,
	hasImages: boolean,
	currentModel?: Model<Api> | null,
): NextModelResult {
	const len = available.length
	if (len === 0) return { model: undefined, skipped: [] }

	const currentModelHasVision = currentModel?.input.includes("image") ?? false
	const skipped: SkippedModel[] = []

	for (let offset = 1; offset < len; offset++) {
		const idx = (currentIndex + offset) % len
		const candidate = available[idx]

		if (currentTokens !== null && candidate.contextWindow < currentTokens) {
			skipped.push({
				model: candidate,
				reason: `${(candidate.contextWindow / 1000).toFixed(0)}K context \u2014 current usage (${(currentTokens / 1000).toFixed(0)}K tokens) exceeds its window`,
			})
			continue
		}

		if (hasImages && !candidate.input.includes("image") && currentModelHasVision) {
			skipped.push({
				model: candidate,
				reason: "no vision support \u2014 run /strip-images to unlock",
			})
			continue
		}

		return { model: candidate, skipped }
	}

	return { model: undefined, skipped }
}

const HARNESS_SETTINGS_PATH = join(getAgentDir(), "settings.json")

function getEnabledModelIds(): Set<string> | null {
	try {
		const raw = readFileSync(HARNESS_SETTINGS_PATH, "utf-8")
		const parsed = JSON.parse(raw)
		if (Array.isArray(parsed.enabledModels) && parsed.enabledModels.length > 0) {
			return new Set(parsed.enabledModels as string[])
		}
	} catch {
		// settings absent or unreadable
	}
	return null
}

// Track current editor for indicator updates
let currentEditor: PromptEditor | undefined
let pasteImageHandler: (() => void) | undefined
let currentSessionIndicatorText: string | null = null
let currentIdeSelectionIndicatorText: string | null = null

// Own timer for the exit stage — upstream's lastSigintTime isn't updated when
// the abort stage consumes the event, so we can't rely on it.
let lastCtrlCTime = 0
const CTRL_C_EXIT_WINDOW_MS = 500

// Working animation controller — replaced every turn_start. Module-level so
// helpers outside `uiExtension` (e.g. `withWorkingHidden`) can pause/resume it
// without owning it.
let workingAnimator: WorkingAnimator | undefined
let workingAnimationPauseDepth = 0
const workingIndicatorHolds = new Set<symbol>()
const workedForMessageHolds = new Set<symbol>()

// Module-level so `holdWorkingIndicator` can re-arm the animator itself when it
// isn't already running — extension handler order relative to this file's
// `message_end` (which stops the animator) isn't guaranteed, so a caller taking
// a hold can't assume the animator is still alive.
function startWorkingIndicator(ctx: Pick<ExtensionContext, "ui">): void {
	ctx.ui.setWorkingVisible(true)
	workingAnimator?.stop()
	workingAnimationPauseDepth = 0
	workingAnimator = createWorkingAnimator((char, message) => {
		const accent = resolvedAccentFg(ctx.ui.theme)
		ctx.ui.setWorkingIndicator({ frames: [`${accent}${char}${RST_FG}`] })
		ctx.ui.setWorkingMessage(`${accent}${message}${RST_FG}`)
	})
}

function stopWorkingIndicator(ctx: Pick<ExtensionContext, "ui">): void {
	if (workingIndicatorHolds.size > 0) return
	workingAnimator?.stop()
	workingAnimator = undefined
	workingAnimationPauseDepth = 0
	ctx.ui.setWorkingVisible(false)
}

export function holdWorkingIndicator(ctx: Pick<ExtensionContext, "ui">): () => void {
	const hold = Symbol("working-indicator-hold")
	workingIndicatorHolds.add(hold)
	if (workingAnimator) ctx.ui.setWorkingVisible(true)
	else startWorkingIndicator(ctx)
	return () => {
		if (!workingIndicatorHolds.delete(hold)) return
		if (workingIndicatorHolds.size > 0) return
		stopWorkingIndicator(ctx)
	}
}

/**
 * One ctrl+o press. Subagent output follows only the "full" step, so "open"
 * never shows it in full.
 */
export function handleExpandKey(
	ui: Pick<ExtensionUIContext, "getToolsExpanded" | "setToolsExpanded">,
	requestRender: () => void,
	collapseOff: boolean,
): void {
	const expanded = pressExpandKey(ui, { collapseOff, hasRows: lastFrameHadCurrentTurnRow() })
	if (expanded === true) expandNext()
	if (expanded === false) collapseAll()
	invalidateFoldPlans()
	// The "open" step changes no upstream state, so nothing else repaints.
	requestRender()
}

export function holdWorkedForMessage(): () => void {
	const hold = Symbol("worked-for-message-hold")
	workedForMessageHolds.add(hold)
	return () => {
		workedForMessageHolds.delete(hold)
	}
}

export function pauseWorkingAnimation(): void {
	if (workingAnimationPauseDepth === 0) {
		workingAnimator?.pause()
	}
	workingAnimationPauseDepth++
}

export function resumeWorkingAnimation(): void {
	if (workingAnimationPauseDepth === 0) return
	workingAnimationPauseDepth--
	if (workingAnimationPauseDepth === 0) {
		workingAnimator?.resume()
	}
}

/**
 * @internal — test-only override for the working animation controller.
 * Production callers must not touch this; `startWorkingIndicator` /
 * `stopWorkingIndicator` own the controller lifecycle.
 */
export function __setWorkingAnimatorForTest(controller: WorkingAnimator | undefined): void {
	workingAnimator = controller
	workingIndicatorHolds.clear()
	workedForMessageHolds.clear()
}

/** Cascade: text → clear, streaming → abort, otherwise → exit. */
export type CtrlCAction = "clear" | "abort" | "exit"
export function ctrlCCascadeDecision(hasText: boolean, isStreaming: boolean): CtrlCAction {
	if (hasText) return "clear"
	if (isStreaming) return "abort"
	return "exit"
}

const branchPoller = createBranchPoller({
	refreshBranch: (cb) => refreshGitBranch(cb, getActiveAnchor()),
})

type DisposableComponent = Component & { dispose?(): void }

class SuppressibleStatusLine implements Component {
	private readonly requestRender: () => void
	private readonly unregisterRequestRender: () => void

	constructor(
		private readonly inner: DisposableComponent,
		tui: TUI,
	) {
		this.requestRender = () => tui.requestRender()
		this.unregisterRequestRender = registerSharedStatusLineRenderer(this.requestRender)
	}

	dispose(): void {
		this.unregisterRequestRender()
		this.inner.dispose?.()
	}

	invalidate(): void {
		this.inner.invalidate()
	}

	render(width: number): readonly string[] {
		return isSessionModeOnboardingStatusLineSuppressed() ? [] : this.inner.render(width)
	}
}

export function setPasteImageHandler(handler: () => void): void {
	pasteImageHandler = handler
}

// Registered by the clipboard-image extension: given a complete bracketed
// paste payload (typically a file drop) and the current session cwd, return
// true to consume it before the editor inserts it as text. The cwd is
// threaded through from the editor's session — drops never resolve against
// the long-lived process cwd.
let imageDropHandler: ((pastedText: string, cwd: string) => boolean) | undefined

export function setImageDropHandler(handler: (pastedText: string, cwd: string) => boolean): void {
	imageDropHandler = handler
}

// Registered by the clipboard-image extension: notified with the full set of
// `[Image #N]` markers whenever an edit changes them, so pending drops can be
// detached (or a restored marker re-armed) immediately. The optional cause
// tells the extension HOW the markers changed: "atomic-marker-delete" means
// the user deleted one whole marker with (shift+)backspace/forward-delete,
// which lets the extension restore the consumed drop's path text in place.
let imageMarkersEditedHandler: ((presentIds: Set<number>, cause?: "atomic-marker-delete") => void) | undefined

export function setImageMarkersEditedHandler(
	handler: (presentIds: Set<number>, cause?: "atomic-marker-delete") => void,
): void {
	imageMarkersEditedHandler = handler
}

/** Insert text at the prompt editor's cursor (used for inline image markers). */
export function insertTextAtPromptCursor(text: string): void {
	currentEditor?.insertTextAtCursor(text)
}

/**
 * Show or clear a short status string right-aligned on the prompt's first row,
 * next to the placeholder. Used by the clipboard-image extension to surface
 * pending pasted attachments. Pass `null` to clear.
 */
export function setPendingImageIndicator(text: string | null): void {
	currentEditor?.setPendingImageIndicator(text)
}

/**
 * Show or clear the current IDE selection (e.g. `@src/foo.ts:10-20`) on the
 * prompt's first row, as a separate segment from the pending-image indicator.
 * Used by the ide-adapter extension to surface the live selection. Pass `null`
 * to clear.
 */
export function setIdeSelectionIndicator(text: string | null): void {
	currentIdeSelectionIndicatorText = text
	currentEditor?.setIdeSelectionIndicator(text)
}

/**
 * Show or clear a short session label right-aligned on the prompt's first row.
 * Used by the teleport extension to surface a persistent "(host)" indicator
 * while attached to a remote worker. Pass `null` to clear.
 */
export function setSessionIndicator(text: string | null): void {
	currentSessionIndicatorText = text
	currentEditor?.setSessionIndicator(text)
}

function runScript(
	scriptPath: string,
	payload: object,
	tui: TUI,
	scriptStatusLine: StatusLineScript,
	onDone: () => void,
): void {
	const child = spawn(scriptPath, [], {
		env: process.env,
		timeout: 1000,
	})

	let stdout = ""
	let stderr = ""
	child.stdout.on("data", (d: Buffer) => {
		stdout += d.toString()
	})
	child.stderr.on("data", (d: Buffer) => {
		stderr += d.toString()
	})
	// A statusline script that ignores its stdin and exits makes the write fail
	// with a broken pipe (EPIPE). That is benign here, so swallow it rather than
	// letting it surface as an unhandled stream error that crashes the process.
	child.stdin.on("error", () => {})
	child.stdin.write(JSON.stringify(payload))
	child.stdin.end()

	let settled = false
	const settle = (lines: string[] | null) => {
		if (settled) return
		settled = true
		if (lines) scriptStatusLine.setLines(lines)
		tui.requestRender()
		onDone()
	}

	child.on("error", (err) => settle([`\x1b[31m[statusline error] ${err.message}\x1b[0m`]))

	child.on("close", (code) => {
		if (code === 0 && stdout) {
			const lines = stdout.split("\n")
			while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop()
			settle(lines)
		} else if (stderr) {
			settle([`\x1b[31m[statusline error] ${stderr.trim()}\x1b[0m`])
		} else {
			settle(null)
		}
	})
}

/**
 * Hide the cooking animation while an interactive prompt (ui.custom,
 * ui.select, ui.input, ui.confirm) has keyboard focus, then restore it.
 *
 * Only needed for prompts shown *during a turn* (tool execute(),
 * permission prompts, remote-run prompts). Command handlers run when the
 * agent is idle and don't need this.
 *
 * Pauses the cooking animator's timers so `setWorkingIndicator` /
 * `setWorkingMessage` stop firing while the prompt has focus — otherwise
 * upstream would call `requestRender()` every 40–200 ms, producing visible
 * full-screen redraws behind a static prompt. Uses try/finally so the
 * animator is restored even if the prompt throws or the user cancels.
 *
 * `keepHidden` is for a prompt that gave way to another dialog: that dialog
 * now owns the indicator's visibility, so only the animator pause is released.
 */
export async function withWorkingHidden<T>(
	ctx: Pick<ExtensionContext, "ui"> | { ui?: { setWorkingVisible?: (visible: boolean) => void } },
	fn: () => Promise<T>,
	options: { keepHidden?: () => boolean } = {},
): Promise<T> {
	pauseWorkingAnimation()
	ctx.ui?.setWorkingVisible?.(false)
	try {
		return await fn()
	} finally {
		if (!options.keepHidden?.()) ctx.ui?.setWorkingVisible?.(true)
		resumeWorkingAnimation()
	}
}

export default function uiExtension(pi: ExtensionAPI) {
	let unsubModelCycleInput: (() => void) | null = null
	let scriptStatusLine: StatusLineScript | null = null
	let scriptTui: TUI | null = null
	let uiTui: TUI | null = null
	let headerTui: TUI | null = null
	let unregisterBillingStatus: (() => void) | undefined
	let scriptCmd: string | null = null
	let scriptPending = false
	let scriptGeneration = 0
	let currentCtx: ExtensionContext | null = null
	const stopPrompt = createStopBackgroundPrompt(() => currentCtx, isUserBashRunning)
	let sessionStartMs = 0
	let turnStartMs = 0
	let linesAdded = 0
	let linesRemoved = 0
	let workedForTimer: ReturnType<typeof setTimeout> | undefined
	const shownSkipNotices = new Set<string>()

	const refresh = (status: "idle" | "generating") => {
		if (!currentCtx?.hasUI || !scriptStatusLine || !scriptTui || !scriptCmd) return
		if (scriptPending) return
		scriptPending = true
		const gen = scriptGeneration
		runScript(
			scriptCmd,
			buildScriptPayload(currentCtx, status, sessionStartMs, linesAdded, linesRemoved),
			scriptTui,
			scriptStatusLine,
			() => {
				if (scriptGeneration === gen) scriptPending = false
			},
		)
	}

	pi.on("session_start", (_event, ctx) => {
		shownSkipNotices.clear()
		setSessionModeOnboardingStatusLineSuppressed(false)
		workingIndicatorHolds.clear()
		workedForMessageHolds.clear()
		workingAnimator?.stop()
		workingAnimator = undefined
		resetState()
		currentCtx = ctx
		sessionStartMs = Date.now()
		linesAdded = 0
		linesRemoved = 0
		scriptGeneration++
		scriptPending = false
		unregisterBillingStatus?.()
		unregisterBillingStatus = subscribeBillingStatus(() => {
			headerTui?.requestRender()
			uiTui?.requestRender()
		})

		ctx.ui.setHeader((tui, theme) => {
			headerTui = tui
			branchPoller.start(() => tui.requestRender())
			const logo = new LogoHeader(theme, {
				getBranch: () => branchPoller.getBranch(),
				getRightColumnNotice: getCommunityTierHeaderNotice,
				getPromo: (theme) => getHeaderPromo((s) => theme.fg("accent", s)),
			})
			// Christmas snowfall: while the season (or the forced mode) lasts,
			// advance the header animation — the pompom twinkle and drifting
			// snow. Same cadence family as the todo strip spinner; cleared with
			// the header. The timer stops itself once the season observably
			// ends so a post-Christmas session doesn't keep ticking forever.
			// Known limitation: the season is evaluated at header mount — a
			// session started before Dec 1 stays snow-less until restart (the
			// alternative is a months-long idle render loop for pre-season
			// sessions, which costs more than the midnight moment is worth).
			let snowTimer: ReturnType<typeof setInterval> | undefined
			if (logo.isChristmas()) {
				snowTimer = setInterval(() => {
					const stillChristmas = logo.tick()
					tui.requestRender()
					if (!stillChristmas && snowTimer !== undefined) {
						clearInterval(snowTimer)
						snowTimer = undefined
					}
				}, LOGO_SNOW_INTERVAL_MS)
				snowTimer.unref?.()
			}
			const header: DisposableComponent = {
				render: (w) => logo.render(w),
				invalidate: () => logo.invalidate(),
				dispose: () => {
					if (snowTimer !== undefined) {
						clearInterval(snowTimer)
						snowTimer = undefined
					}
					if (headerTui === tui) headerTui = null
					branchPoller.stop()
				},
			}
			return header
		})
		ctx.ui.setFooter((tui, theme, statusLineData) => {
			uiTui = tui
			const cmd = readStatusLineCommand()
			if (!cmd) {
				scriptCmd = null
				return new SuppressibleStatusLine(new StatusLine(ctx, theme, statusLineData), tui)
			}
			scriptCmd = cmd
			// The controls line runs through the same segment pipeline as the
			// built-in status line: permissions and model lead, the compaction
			// ladder and priority shedding apply at narrow widths.
			const getControlsLine = (width: number): string | null => {
				// Stat-gated cached read — the controls line rebuilds on render.
				const segments = buildControlsLineSegments(
					{ ctx, theme, statusLineData },
					new Set(readStatusLineConfig().hidden),
				)
				if (segments.length === 0) return null
				return renderFittedLine(segments, width, theme)
			}
			scriptStatusLine = new StatusLineScript(getControlsLine)
			scriptTui = tui
			scriptPending = true
			const gen = scriptGeneration
			runScript(
				cmd,
				buildScriptPayload(ctx, "idle", sessionStartMs, linesAdded, linesRemoved),
				tui,
				scriptStatusLine,
				() => {
					if (scriptGeneration === gen) scriptPending = false
				},
			)
			return new SuppressibleStatusLine(scriptStatusLine, tui)
		})

		ctx.ui.setEditorComponent((tui, editorTheme, keybindings) => {
			tui.setShowHardwareCursor(true)
			const editor = new PromptEditor(tui, editorTheme, keybindings, ctx.ui.theme)
			editor.setExpandHandler(() => handleExpandKey(ctx.ui, () => tui.requestRender(), getCollapseWorkMode() === "off"))
			editor.setAfterEscapeHandler((state) => stopPrompt.onEscape(state))
			currentEditor = editor
			if (pasteImageHandler) {
				editor.onPasteImage = pasteImageHandler
			}
			if (imageDropHandler) {
				const dropHandler = imageDropHandler
				// Capture this session's cwd with the handler — the editor is
				// rebuilt per session, so the closure always resolves drops
				// against the session they belong to.
				editor.onImagePathDrop = (text) => dropHandler(text, ctx.cwd)
			}
			if (imageMarkersEditedHandler) {
				editor.onImageMarkersEdited = imageMarkersEditedHandler
			}
			if (currentSessionIndicatorText) {
				editor.setSessionIndicator(currentSessionIndicatorText)
			}
			if (currentIdeSelectionIndicatorText !== null) {
				editor.setIdeSelectionIndicator(currentIdeSelectionIndicatorText)
			}
			return editor
		})

		// Register a global terminal input listener so ctrl+p (model cycle forward)
		// works even when a permission prompt or other dialog has focus.
		if (unsubModelCycleInput) unsubModelCycleInput()
		if (ctx.hasUI) {
			unsubModelCycleInput = ctx.ui.onTerminalInput((data) => {
				// Ctrl+C cascade: clear text → abort agent → exit app.
				// The exit stage is handled here (not upstream) because the abort
				// stage consumes the event, leaving upstream's lastSigintTime stale.
				if (matchesKey(data, Key.ctrl("c")) && !isKeyRelease(data)) {
					if (isRawInputCaptureActive()) return undefined
					if (isReviewTerminalInputActive((currentCtx ?? ctx).sessionManager.getSessionId())) return undefined
					const now = Date.now()
					const hasText = (currentEditor?.getText().trim().length ?? 0) > 0
					const streaming = currentCtx ? !currentCtx.isIdle() : false

					switch (ctrlCCascadeDecision(hasText, streaming)) {
						case "clear": {
							// Let upstream clearEditor() via app.clear.
							if (streaming) {
								currentCtx?.ui.setStatus("__ctrl_c_hint", "Ctrl+C again to abort")
							}
							lastCtrlCTime = now
							return undefined
						}
						case "abort": {
							// Consume so upstream's handleCtrlC doesn't fire.
							currentCtx?.abort()
							currentCtx?.ui.setStatus("__ctrl_c_hint", undefined)
							lastCtrlCTime = now
							return { consume: true }
						}
						case "exit": {
							// Check own timer; consume so upstream doesn't set a competing lastSigintTime.
							currentCtx?.ui.setStatus("__ctrl_c_hint", undefined)
							if (now - lastCtrlCTime < CTRL_C_EXIT_WINDOW_MS) {
								currentCtx?.shutdown()
							}
							lastCtrlCTime = now
							return { consume: true }
						}
					}
				}
				if (matchesKey(data, "ctrl+p")) {
					// Defer to a foreground UI that is forwarding raw terminal input
					// (e.g. the teleport overlay), so its consumer sees Ctrl+P.
					if (isRawInputCaptureActive()) return undefined
					if (!isKeyRelease(data)) {
						const allAvailable = ctx.modelRegistry.getAvailable()
						const enabledIds = getEnabledModelIds()
						const available = enabledIds
							? allAvailable.filter((m) => enabledIds.has(`${m.provider}/${m.id}`))
							: allAvailable
						const current = ctx.model
						if (available.length > 0 && current) {
							let idx = available.findIndex((m) => modelsAreEqual(m, current))
							if (idx === -1) idx = 0

							const usage = ctx.getContextUsage()
							const { model: next, skipped } = findNextCompatibleModel(
								available,
								idx,
								usage?.tokens ?? null,
								sessionHasImages(),
								current,
							)

							if (next && !modelsAreEqual(next, current)) {
								if (skipped.length > 0) {
									const lines = skipped.map((s) => `  • ${s.model.id}: ${s.reason}`)
									const notice = `Skipped ${skipped.length} model${skipped.length > 1 ? "s" : ""}:\n${lines.join("\n")}\n\nUse /compact to unlock models blocked by context size, or /strip-images for models without vision support.`
									const noticeKey = skipped
										.map(({ model }) => model.id)
										.sort()
										.join(",")
									if (!shownSkipNotices.has(noticeKey)) {
										shownSkipNotices.add(noticeKey)
										ctx.ui.notify(notice, "info")
									}
								}
								pi.setModel(next, { persist: true }).catch((err) => {
									ctx.ui.notify(`Failed to cycle model: ${err instanceof Error ? err.message : String(err)}`, "warning")
								})
							}
						}
					}
					return { consume: true }
				}
				return undefined
			})
		}
	})

	pi.on("session_shutdown", () => {
		workingIndicatorHolds.clear()
		workedForMessageHolds.clear()
		workingAnimator?.stop()
		workingAnimator = undefined
		stopPrompt.dispose()
		currentCtx = null
		branchPoller.stop()
	})

	pi.on("input", (event, ctx) => {
		if (isBareExitAlias(event.text)) {
			ctx.shutdown()
			return { action: "handled" as const }
		}
	})

	// ── Indicator lifecycle ──────────────────────────────────────────────────
	//
	// The cooking animation is ON whenever the assistant is mid-turn. It starts
	// at turn_start and stops at message_end / turn_end / agent_end.
	// tool_execution_end is a no-op — the indicator keeps running through the
	// tool-result gap because the turn is still active.
	//
	// Interactive prompts (ui.custom, ui.select, ui.input, ui.confirm) are the
	// one exception: while they have keyboard focus the spinner must be hidden
	// so it doesn't show behind the form. Each tool that shows an interactive
	// prompt during a turn wraps the call in `withWorkingHidden(ctx, fn)`
	// (exported below) — it pauses the cooking animator AND calls
	// setWorkingVisible(false), runs the prompt, then resumes the animator and
	// restores setWorkingVisible(true) in a finally block. Pausing the animator
	// (not just hiding the indicator) is required: the animator's onUpdate
	// callback unconditionally calls setWorkingIndicator/setWorkingMessage, and
	// upstream turns those into requestRender() — a hidden indicator that keeps
	// firing still redraws the screen behind a static prompt. Currently:
	//   - questionnaire       (questionnaire.ts)
	//   - permission prompts  (permissions/prompts.ts)
	// Command handlers (/agents, /theme, /mcp, etc.) do NOT need this — they run
	// when the agent is idle, so the indicator is already off.
	// Ferment V2 can hold this same indicator across its settled evaluator call;
	// normal message_end / agent_end teardown resumes when that hold is released.

	pi.on("turn_start", (_, ctx) => {
		clearTimeout(workedForTimer)
		workedForTimer = undefined
		currentCtx = ctx
		turnStartMs = Date.now()
		refresh("generating")
		startWorkingIndicator(ctx)
	})
	pi.on("message_update", (event, ctx) => {
		const evt = event.assistantMessageEvent as { type: string }
		if (evt.type === "thinking_start" && ctx) {
			// Re-arm: a permission prompt or tool result may have stopped the
			// spinner. Reasoning is in flight — keep the cooking animation visible.
			startWorkingIndicator(ctx)
		}
	})
	pi.on("message_start", (event, ctx) => {
		if (event.message.role !== "assistant") return
		// Re-arm the spinner. The upstream TUI only creates its loader once
		// session.isStreaming is true (which becomes true around message_start),
		// so the setWorkingVisible(true) call at turn_start was a rendering
		// no-op. This call triggers loader creation, making the cooking animation
		// visible during the message_start → first-content-event gap.
		// message_end stops it again once the assistant finishes.
		startWorkingIndicator(ctx)
	})
	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant") return
		// Assistant finished its message. Stop the spinner so the response can
		// render cleanly. turn_end will follow up with the "Worked for Xs" display.
		stopWorkingIndicator(ctx)
	})
	pi.on("tool_execution_start", (_, ctx) => {
		// Re-arm: a permission prompt may have stopped the spinner during the
		// tool's argument-collection phase. The turn is still in flight.
		startWorkingIndicator(ctx)
	})
	pi.on("tool_execution_end", () => {
		// The turn is still active — keep the indicator running. It stops at the
		// next message_end (assistant text follows) or turn_end (model stops).
	})
	pi.on("turn_end", (_, ctx) => {
		currentCtx = ctx
		// Clear any lingering Ctrl+C hint — the agent is no longer streaming
		// so the cascade's "press again to abort" guidance is stale.
		if (ctx.hasUI) ctx.ui.setStatus("__ctrl_c_hint", undefined)
		refresh("idle")
		if (ctx.hasUI && turnStartMs > 0 && workingIndicatorHolds.size === 0 && workedForMessageHolds.size === 0) {
			clearTimeout(workedForTimer)
			const elapsed = Date.now() - turnStartMs
			ctx.ui.setWorkingVisible(true)
			ctx.ui.setWorkingMessage(ctx.ui.theme.fg("dim", `✻ Worked for ${formatDuration(elapsed)}`))
			workedForTimer = setTimeout(() => {
				workedForTimer = undefined
				ctx.ui.setWorkingVisible(false)
			}, 2500)
		}
	})
	// Upstream is busy from the moment a run starts, but agent_start comes only
	// after every before_agent_start handler. An Esc in that gap must be remembered.
	pi.on("before_agent_start", () => {
		stopPrompt.onRunStart()
	})
	pi.on("agent_start", () => {
		stopPrompt.onRunStart()
	})
	pi.on("agent_settled", (_event, ctx) => {
		stopPrompt.onRunSettled(ctx)
	})
	pi.on("agent_end", (_, ctx) => {
		clearTimeout(workedForTimer)
		workedForTimer = undefined
		stopWorkingIndicator(ctx)
	})
	pi.on("model_select", (_, ctx) => {
		currentCtx = ctx
		refresh("idle")
		uiTui?.requestRender()
	})
	pi.on("session_shutdown", () => {
		setSessionModeOnboardingStatusLineSuppressed(false)
		unregisterBillingStatus?.()
		unregisterBillingStatus = undefined
		headerTui = null
	})

	pi.on("tool_result", (event) => {
		if (isEditToolResult(event) && event.details?.diff) {
			for (const line of event.details.diff.split("\n")) {
				if (line.startsWith("+") && !line.startsWith("+++")) linesAdded++
				else if (line.startsWith("-") && !line.startsWith("---")) linesRemoved++
			}
		} else if (isWriteToolResult(event)) {
			const content = event.input.content
			if (typeof content === "string") linesAdded += content.split("\n").length
		}
	})

	pi.registerCommand("exit", {
		description: "Exit the application (alias for /quit)",
		handler: async (_args, ctx) => {
			ctx.shutdown()
		},
	})

	pi.registerCommand("clear", {
		description: "Start a new session (alias for /new)",
		handler: async (_args, ctx) => {
			await ctx.newSession({
				withSession: async (replacementCtx) => {
					replacementCtx.ui.notify("New session started", "info")
				},
			})
		},
	})
}
