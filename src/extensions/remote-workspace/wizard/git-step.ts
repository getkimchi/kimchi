import type { Theme } from "@earendil-works/pi-coding-agent"
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui"
import { canSignIn, doneHosts, GIT_STATUS_TEXT, type GitRow, gitRows } from "../git-connect/rows.js"
import { itemRange, row, windowStart, wrap } from "./render.js"
import { goToStep, type WizardState, type WizardStep } from "./state.js"

export const GIT_PROMPT = "Connect your accounts before you create the workspace."
export const GIT_NOTE = "A workspace only gets the tokens that exist when it is created."
export const GIT_LOADING = "Loading OAuth apps…"
export const GIT_NO_APPS =
	"Your organization has no OAuth apps yet. Ask an admin to add one in Kimchi Console → Connectors."
export const GIT_CONTINUE_ROW = "Continue"
/** A real reconnect is not possible: the sign-in wait counts a connected app as done at once. */
export const GIT_CONNECTED_NOTE = "To use a different account, disconnect the app in the Kimchi console first."

export function gitOpeningText(provider: string): string {
	return `Opening ${provider} in your browser…`
}

export function gitWaitingText(provider: string): string {
	return `Waiting for ${provider} in the browser. Come back here when you're done. (Esc to cancel)`
}

export function gitTimeoutText(provider: string): string {
	return `${provider} sign-in did not finish in time. Try again.`
}

function rowsOf(state: WizardState): GitRow[] {
	return gitRows(state.git.status === "loaded" ? state.git.apps : [])
}

/** The Connections row under the cursor. */
export function gitCursorRow(state: WizardState): GitRow | undefined {
	return rowsOf(state)[state.gitCursor]
}

const MESSAGE_COLOR = { info: "muted", warning: "warning", error: "error" } as const

/** A note about one row is stale once the cursor moves; a sign-in result stays. */
function moveCursor(state: WizardState, gitCursor: number): WizardState {
	const gitMessage = state.gitMessage?.severity === "info" ? undefined : state.gitMessage
	return { ...state, gitCursor, gitMessage }
}

const STATUS_COLOR = {
	connected: "success",
	reconnect: "warning",
	"not-connected": "muted",
} as const

/** An app row takes two lines, like a credential row, so the same 5 rows keep the tabs on a 24-line screen. */
const ROWS_VISIBLE = 5
/** The sign-in text and its link take the room of two rows. Keys cannot move the cursor meanwhile. */
const SIGN_IN_ROWS_VISIBLE = 3

/** Below this room a cut status is only dots, so it is left out. */
const MIN_STATUS_ROOM = 4

function renderGitRow(theme: Theme, gitRow: GitRow, selected: boolean, width: number): string[] {
	if (gitRow.kind === "continue") {
		return [row(theme, selected, selected ? theme.fg("accent", GIT_CONTINUE_ROW) : GIT_CONTINUE_ROW, width)]
	}
	const status = GIT_STATUS_TEXT[gitRow.status]
	// Shorten the title first, so the status stays visible. At tiny widths the title keeps its first
	// characters and the status is cut instead: a status without its app says nothing.
	const minTitle = Math.min(visibleWidth(gitRow.title), 6)
	const titleRoom = Math.max(minTitle, width - 2 - 2 - visibleWidth(status))
	const title = truncateToWidth(gitRow.title, titleRoom)
	const statusRoom = width - 2 - 2 - visibleWidth(title)
	const shownTitle = selected ? theme.fg("accent", title) : title
	const text =
		statusRoom < MIN_STATUS_ROOM
			? shownTitle
			: `${shownTitle}  ${theme.fg(STATUS_COLOR[gitRow.status], truncateToWidth(status, statusRoom))}`
	return [row(theme, selected, text, width), row(theme, false, `    ${theme.fg("dim", gitRow.description)}`, width)]
}

/** The last line of the step: a sign-in result first, then the note for a connected row. */
function slotText(theme: Theme, state: WizardState): string {
	const { gitMessage } = state
	if (gitMessage) return theme.fg(MESSAGE_COLOR[gitMessage.severity], gitMessage.text)
	const cursorRow = gitCursorRow(state)
	if (cursorRow?.kind === "app" && cursorRow.status === "connected") return theme.fg("dim", GIT_CONNECTED_NOTE)
	return ""
}

export const gitStep: WizardStep = {
	id: "git",
	label: "Connections",
	required: false,
	isComplete: (state) => state.git.status === "loaded" && doneHosts(state.git.apps).size > 0,
	render(state, theme, width) {
		const lines = [...wrap(theme.fg("text", GIT_PROMPT), width), ...wrap(theme.fg("dim", GIT_NOTE), width), ""]
		const { git } = state
		if (git.status === "loading") lines.push(...wrap(theme.fg("dim", GIT_LOADING), width))
		if (git.status === "failed") {
			lines.push(...wrap(theme.fg("error", `Could not load OAuth apps: ${git.message}`), width))
		}
		if (git.status === "loaded" && git.apps.length === 0) lines.push(...wrap(theme.fg("muted", GIT_NO_APPS), width))
		if (git.status !== "loaded" || git.apps.length === 0) lines.push("")
		const rows = rowsOf(state)
		const visible = state.gitSignIn ? SIGN_IN_ROWS_VISIBLE : ROWS_VISIBLE
		const start = windowStart(state.gitCursor, rows.length, visible)
		const end = Math.min(rows.length, start + visible)
		rows.slice(start, end).forEach((gitRow, i) => {
			lines.push(...renderGitRow(theme, gitRow, start + i === state.gitCursor, width))
		})
		if (rows.length > visible) {
			const appCount = rows.filter((gitRow) => gitRow.kind === "app").length
			lines.push(...wrap(theme.fg("dim", itemRange(start, end, appCount)), width))
		}
		const { gitSignIn, gitMessage } = state
		if (gitSignIn) {
			const provider = gitSignIn.app.name
			lines.push("")
			if (gitSignIn.phase === "opening") lines.push(...wrap(theme.fg("text", gitOpeningText(provider)), width))
			else {
				lines.push(...wrap(theme.fg("text", gitWaitingText(provider)), width))
				// Wrapped, not cut: over SSH the user has to copy the whole link.
				lines.push(...wrap(theme.fg("dim", gitSignIn.url), width))
			}
		} else if (gitMessage || (git.status === "loaded" && git.apps.length > 0)) {
			// With apps listed the slot is always there, so the step keeps its height as the cursor moves.
			const slot = slotText(theme, state)
			lines.push("", ...(slot ? wrap(slot, width) : [""]))
		}
		return lines
	},
	reduce(state, key, steps) {
		if (state.gitSignIn) {
			// Esc stops the wait only; the wizard stays open. Other keys must not move away mid sign-in.
			if (key.kind === "escape")
				return { state: { ...state, gitSignIn: undefined }, effects: [{ kind: "git-cancel-sign-in" }] }
			return { state, effects: [] }
		}
		const rows = rowsOf(state)
		if (key.kind === "up") return { state: moveCursor(state, Math.max(0, state.gitCursor - 1)), effects: [] }
		if (key.kind === "down") {
			return { state: moveCursor(state, Math.min(rows.length - 1, state.gitCursor + 1)), effects: [] }
		}
		if (key.kind === "enter") {
			const picked = rows[state.gitCursor]
			if (picked?.kind === "continue") return { state: goToStep(state, state.stepIndex + 1, steps), effects: [] }
			if (!canSignIn(picked)) return { state, effects: [] }
			return {
				state: { ...state, gitSignIn: { app: picked.app, phase: "opening" }, gitMessage: undefined },
				effects: [{ kind: "git-sign-in", app: picked.app }],
			}
		}
		return undefined
	},
}
