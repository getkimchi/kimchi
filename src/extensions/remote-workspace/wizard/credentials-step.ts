import type { Theme } from "@earendil-works/pi-coding-agent"
import { itemRange, row, windowStart, wrap } from "./render.js"
import {
	type CredentialRow,
	type CredentialStepRow,
	credentialCursorRow,
	credentialStepRows,
	credentialTitle,
	goToStep,
	type WizardState,
	type WizardStep,
} from "./state.js"

export const CREDENTIALS_PROMPT = "Choose which credentials to add to this workspace."
export const CREDENTIALS_FIXED_NOTE = "This list is fixed when the workspace is created."
export const CREDENTIALS_LOADING = "Loading credentials…"
export const CREDENTIALS_NONE = "You have no credentials yet."
export const CREDENTIALS_FALLBACK = "All your credentials will be added."
export const CREDENTIALS_STALE = "The list above may be out of date."
export const CREDENTIALS_CONTINUE_ROW = "Continue"
export const CREDENTIALS_ADD_ROW = "Add more…"
export const CREDENTIALS_ADD_NOTE = "Opens credentials in the console"
export const CREDENTIALS_REFRESH_NOTE = "Added a credential? Press r to refresh the list."

/** A row takes two lines, so 5 rows keep the tabs on a 24-line screen. */
const ROWS_VISIBLE = 5

/** The Create tab's summary of the choice. */
export function credentialsLabel(state: WizardState): string {
	if (state.credentials.status !== "loaded") return "all"
	const { rows } = state.credentials
	const checked = rows.filter((r) => !state.credentialsUnchecked.has(r.secretId)).length
	if (checked === 0) return "none"
	return checked === rows.length ? `all (${rows.length})` : `${checked} of ${rows.length}`
}

function withoutFullStop(text: string): string {
	return text.trim().replace(/\.$/, "")
}

function detailText(credential: CredentialRow): string {
	if (!credential.name) return credential.host ?? ""
	return [credential.env, credential.host].filter(Boolean).join(" · ")
}

function renderRow(
	theme: Theme,
	stepRow: CredentialStepRow,
	selected: boolean,
	checked: boolean,
	width: number,
): string[] {
	const label = (text: string) => (selected ? theme.fg("accent", text) : text)
	const line = (text: string) => row(theme, selected, text, width)
	const detail = (text: string, indent: string) => row(theme, false, `${indent}${theme.fg("dim", text)}`, width)
	if (stepRow.kind === "continue") return [line(label(CREDENTIALS_CONTINUE_ROW))]
	if (stepRow.kind === "add") return [line(label(CREDENTIALS_ADD_ROW)), detail(CREDENTIALS_ADD_NOTE, "")]
	const text = detailText(stepRow.credential)
	const lines = [line(label(`${checked ? "[x]" : "[ ]"} ${credentialTitle(stepRow.credential)}`))]
	if (text) lines.push(detail(text, "    "))
	return lines
}

function toggle(unchecked: ReadonlySet<string>, secretId: string): ReadonlySet<string> {
	const next = new Set(unchecked)
	if (!next.delete(secretId)) next.add(secretId)
	return next
}

export const credentialsStep: WizardStep = {
	id: "credentials",
	label: "Credentials",
	required: false,
	isComplete: (state) => state.credentials.status !== "loading",
	render(state, theme, width) {
		const { credentials } = state
		const lines = [
			...wrap(theme.fg("text", CREDENTIALS_PROMPT), width),
			...wrap(theme.fg("dim", CREDENTIALS_FIXED_NOTE), width),
			"",
		]
		if (credentials.status === "loading") lines.push(...wrap(theme.fg("dim", CREDENTIALS_LOADING), width), "")
		if (credentials.status === "failed") {
			const error = theme.fg("error", `Could not load credentials: ${withoutFullStop(credentials.message)}.`)
			lines.push(...wrap(`${error} ${theme.fg("dim", CREDENTIALS_FALLBACK)}`, width), "")
		}
		if (credentials.status === "loaded" && credentials.rows.length === 0) {
			lines.push(...wrap(theme.fg("muted", CREDENTIALS_NONE), width), "")
		}

		const rows = credentialStepRows(state)
		const start = windowStart(state.credentialsCursor, rows.length, ROWS_VISIBLE)
		const end = Math.min(rows.length, start + ROWS_VISIBLE)
		rows.slice(start, end).forEach((stepRow, i) => {
			const checked = stepRow.kind === "credential" && !state.credentialsUnchecked.has(stepRow.credential.secretId)
			lines.push(...renderRow(theme, stepRow, start + i === state.credentialsCursor, checked, width))
		})
		if (rows.length > ROWS_VISIBLE) {
			const credentialCount = rows.filter((stepRow) => stepRow.kind === "credential").length
			lines.push(...wrap(theme.fg("dim", itemRange(start, end, credentialCount)), width))
		}

		if (credentials.status === "loaded" && credentials.reloadError !== undefined) {
			const error = theme.fg("error", `Could not refresh credentials: ${withoutFullStop(credentials.reloadError)}.`)
			lines.push("", ...wrap(`${error} ${theme.fg("dim", CREDENTIALS_STALE)}`, width))
		}
		if (state.credentialsConsoleOpened) lines.push("", ...wrap(theme.fg("dim", CREDENTIALS_REFRESH_NOTE), width))
		return lines
	},
	reduce(state, key, steps) {
		const last = credentialStepRows(state).length - 1
		const picked = credentialCursorRow(state)
		if (key.kind === "up") {
			return { state: { ...state, credentialsCursor: Math.max(0, state.credentialsCursor - 1) }, effects: [] }
		}
		if (key.kind === "down") {
			return { state: { ...state, credentialsCursor: Math.min(last, state.credentialsCursor + 1) }, effects: [] }
		}
		if (key.kind === "text" && key.text === "r") return { state, effects: [{ kind: "reload-credentials" }] }
		if (key.kind === "text" && key.text === " " && picked?.kind === "credential") {
			const credentialsUnchecked = toggle(state.credentialsUnchecked, picked.credential.secretId)
			return { state: { ...state, credentialsUnchecked }, effects: [] }
		}
		if (key.kind === "enter") {
			// The user may add several credentials, so opening the console keeps the wizard on this step.
			if (picked?.kind === "add") {
				return { state: { ...state, credentialsConsoleOpened: true }, effects: [{ kind: "open-secrets" }] }
			}
			return { state: goToStep(state, state.stepIndex + 1, steps), effects: [] }
		}
		return undefined
	},
}
