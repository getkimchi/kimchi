import type { Theme } from "@earendil-works/pi-coding-agent"
import {
	type Component,
	decodeKittyPrintable,
	Key,
	matchesKey,
	type TUI,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui"
import { truncateLinesToWidth } from "../../../truncate-lines.js"
import type { GitApp } from "../git-connect/client.js"
import type { WizardUpdate } from "./git-sign-in.js"
import { gitCursorRow } from "./git-step.js"
import { credentialCursorRow, reduceWizard, type WizardKey, type WizardState, type WizardStep } from "./state.js"

export const WIZARD_HELP = "←→ steps · ↑↓ select · enter next · esc cancel"
/** While a sign-in runs, every key but Esc is ignored. */
export const SIGN_IN_HELP = "esc: cancel sign-in"
/** On an app row Enter starts a sign-in, not the next tab. */
export const CONNECTIONS_HELP = "←→ steps · ↑↓ select · enter connect · esc cancel"
/** Enter does nothing on a connected app, so the help leaves it out. */
export const CONNECTED_HELP = "←→ steps · ↑↓ select · esc cancel"

export const CREDENTIALS_HELP = "←→ steps · ↑↓ select · space toggle · enter next · r refresh · esc cancel"
/** Without credentials there is nothing to toggle. */
export const CREDENTIALS_CONTINUE_HELP = "←→ steps · ↑↓ select · enter next · r refresh · esc cancel"
export const CREDENTIALS_ADD_HELP = "←→ steps · ↑↓ select · enter open console · r refresh · esc cancel"

/** The help line names only the keys that work in the current state. */
export function wizardHelp(state: WizardState, steps: readonly WizardStep[]): string {
	if (state.gitSignIn) return SIGN_IN_HELP
	const step = steps[state.stepIndex]?.id
	if (step === "credentials") {
		const kind = credentialCursorRow(state)?.kind
		if (kind === "credential") return CREDENTIALS_HELP
		return kind === "add" ? CREDENTIALS_ADD_HELP : CREDENTIALS_CONTINUE_HELP
	}
	if (step === "git") {
		const gitRow = gitCursorRow(state)
		if (gitRow?.kind === "app") return gitRow.status === "connected" ? CONNECTED_HELP : CONNECTIONS_HELP
	}
	return WIZARD_HELP
}

/** How the wizard ended. `state` keeps every answer, so the caller can show it again. */
export type WizardExit =
	/** Without `state` when the session ended the wizard, not the user. */
	| { kind: "cancel"; state?: WizardState }
	| { kind: "submit"; state: WizardState }
	| { kind: "open-templates-console"; state: WizardState }

/** Decode raw terminal input. Returns undefined for keys the wizard ignores. */
export function decodeWizardKey(data: string): WizardKey | undefined {
	if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) return { kind: "escape" }
	if (matchesKey(data, Key.enter)) return { kind: "enter" }
	if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) return { kind: "prev" }
	if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) return { kind: "next" }
	if (matchesKey(data, Key.up)) return { kind: "up" }
	if (matchesKey(data, Key.down)) return { kind: "down" }
	if (matchesKey(data, Key.backspace)) return { kind: "backspace" }
	const decoded = decodeKittyPrintable(data)
	if (decoded !== undefined) return { kind: "text", text: decoded }
	// A paste arrives as one chunk inside bracketed-paste markers.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: the markers start with ESC
	const text = data.replace(/\x1b\[20[01]~/g, "").replace(/[\r\n\t]+/g, " ")
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters must not reach the text fields
	if (text.length === 0 || /[\x00-\x1f\x7f-\x9f]/.test(text)) return undefined
	return { kind: "text", text }
}

function renderTabBar(state: WizardState, steps: readonly WizardStep[], theme: Theme): string {
	const tabs = steps.map((step, i) => {
		const active = i === state.stepIndex
		const isCreate = step.id === "create"
		const done = step.isComplete(state)
		const text = isCreate ? ` ${step.label} ` : ` ${done ? "■" : "□"} ${step.label} `
		if (active) return theme.bg("selectedBg", theme.fg("text", text))
		return theme.fg(done ? "success" : isCreate ? "dim" : "muted", text)
	})
	return `← ${tabs.join(" ")} →`
}

export function renderWizard(state: WizardState, steps: readonly WizardStep[], theme: Theme, width: number): string[] {
	const w = Math.max(1, width)
	const inner = Math.max(1, w - 1)
	const indent = (lines: string[]) => lines.map((line) => ` ${line}`)
	const step = steps[state.stepIndex]
	const lines = [
		theme.fg("accent", "─".repeat(w)),
		...indent(wrapTextWithAnsi(theme.fg("text", theme.bold(state.title)), inner)),
		"",
		...indent(wrapTextWithAnsi(renderTabBar(state, steps, theme), inner)),
		"",
		...indent(step ? step.render(state, theme, inner) : []),
		"",
		...indent(wrapTextWithAnsi(theme.fg("dim", wizardHelp(state, steps)), inner)),
	]
	return truncateLinesToWidth(lines, w)
}

export interface WizardComponentOptions {
	initial: WizardState
	steps: readonly WizardStep[]
	/** Opening the secrets page keeps the wizard open. */
	onOpenSecrets: () => void
	/** Loads the credentials list again. */
	reloadCredentials: (update: WizardUpdate) => void
	/** Runs an OAuth app browser sign-in. The signal aborts on Esc, on a newer sign-in, and when the wizard closes. */
	signInGit: (app: GitApp, signal: AbortSignal, update: WizardUpdate) => Promise<void>
	/** Lets the caller update the state from outside, for example when templates load. */
	subscribe?: (update: WizardUpdate) => void
}

export function createWizardComponent(
	tui: Pick<TUI, "requestRender">,
	theme: Theme,
	options: WizardComponentOptions,
	done: (exit: WizardExit) => void,
): Component & { dispose(): void } {
	let state = options.initial
	let finished = false
	let cache: { width: number; lines: string[] } | undefined
	let signIn: AbortController | undefined

	const refresh = () => {
		cache = undefined
		tui.requestRender()
	}

	const update: WizardUpdate = (fn) => {
		if (finished) return
		state = fn(state)
		refresh()
	}
	options.subscribe?.(update)

	// No poll loop may outlive the wizard.
	const stopSignIn = () => {
		signIn?.abort()
		signIn = undefined
	}

	const finish = (exit: WizardExit) => {
		if (finished) return
		finished = true
		stopSignIn()
		done(exit)
	}

	return {
		render(width) {
			if (cache?.width !== width) cache = { width, lines: renderWizard(state, options.steps, theme, width) }
			return cache.lines
		},
		invalidate() {
			cache = undefined
		},
		dispose() {
			finished = true
			stopSignIn()
		},
		handleInput(data) {
			if (finished) return
			const key = decodeWizardKey(data)
			if (!key) return
			const result = reduceWizard(state, key, options.steps)
			state = result.state
			refresh()
			for (const effect of result.effects) {
				if (effect.kind === "cancel") finish({ kind: "cancel", state })
				else if (effect.kind === "submit") finish({ kind: "submit", state })
				else if (effect.kind === "open-templates-console") finish({ kind: "open-templates-console", state })
				else if (effect.kind === "git-sign-in") {
					stopSignIn()
					signIn = new AbortController()
					const signal = signIn.signal
					options.signInGit(effect.app, signal, update).catch((err: unknown) => {
						if (signal.aborted) return
						const text = err instanceof Error ? err.message : String(err)
						update((s) => ({ ...s, gitSignIn: undefined, gitMessage: { text, severity: "error" } }))
					})
				} else if (effect.kind === "git-cancel-sign-in") stopSignIn()
				else if (effect.kind === "reload-credentials") options.reloadCredentials(update)
				else options.onOpenSecrets()
			}
		},
	}
}
