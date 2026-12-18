import type { Theme } from "@earendil-works/pi-coding-agent"
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui"
import { cpuQuantityToMillicores } from "../../../sandbox/cloud/resources.js"
import type { WorkspaceTemplateSummary } from "../../../sandbox/cloud/types.js"
import { WORKSPACE_FILE_NAME } from "../../../sandbox/cloud/workspace-file.js"
import { formatVcpu } from "../../teleport/ui/format-bytes.js"
import { gitSummary } from "../git-connect/rows.js"
import { credentialsLabel, credentialsStep } from "./credentials-step.js"
import { gitStep } from "./git-step.js"
import { row, windowStart, wrap } from "./render.js"
import {
	firstIncompleteStep,
	goToStep,
	NAME_REQUIRED_MESSAGE,
	type TemplateRow,
	templateRows,
	type WizardState,
	type WizardStep,
} from "./state.js"

export const TEMPLATE_PROMPT = "Which template should this workspace use?"
export const CONSOLE_TEMPLATE_ROW = "+ Create new template…"
export const DEFAULT_TEMPLATE_ROW = "Default"
const DEFAULT_SERVER_HINT = "server defaults"
const DEFAULT_FILE_HINT = `from ${WORKSPACE_FILE_NAME}`
const DEFAULT_FILE_INVALID_HINT = `${WORKSPACE_FILE_NAME} has errors`
/** The file is read when the wizard opens, so a fix shows only after it opens again. */
const WORKSPACE_FILE_FIX_HINT = `Fix ${WORKSPACE_FILE_NAME}, then run /remote-workspaces again.`
const TEMPLATE_ROWS_VISIBLE = 8

/** "4 vCPU · 8Gi": only the parts the template sets. */
export function templateSizeText(template: WorkspaceTemplateSummary): string | undefined {
	const resources = template.spec?.resources
	const millicores = cpuQuantityToMillicores(resources?.cpu)
	const parts = [millicores !== undefined ? formatVcpu(millicores) : undefined, resources?.memory].filter(Boolean)
	return parts.length > 0 ? parts.join(" · ") : undefined
}

export function templateLabel(state: WizardState): string {
	const choice = state.template
	if (!choice) return "Not chosen"
	if (choice.kind === "template") return choice.template.name
	return state.workspaceFile.status === "found"
		? `${DEFAULT_TEMPLATE_ROW} (${DEFAULT_FILE_HINT})`
		: DEFAULT_TEMPLATE_ROW
}

export function gitLabel(git: WizardState["git"]): string {
	if (git.status === "loading") return "Loading…"
	if (git.status === "failed") return "Could not load"
	return gitSummary(git.apps)
}

const nameStep: WizardStep = {
	id: "name",
	label: "Name",
	required: true,
	isComplete: (state) => state.name.trim().length > 0,
	render(state, theme, width) {
		const lines = [...wrap(theme.fg("text", "Workspace name"), width), ""]
		lines.push(truncateToWidth(`${theme.fg("accent", "> ")}${state.name}█`, Math.max(1, width)))
		if (state.nameError) lines.push("", ...wrap(theme.fg("error", state.nameError), width))
		return lines
	},
	reduce(state, key, steps) {
		if (key.kind === "text")
			return { state: { ...state, name: state.name + key.text, nameError: undefined }, effects: [] }
		if (key.kind === "backspace") {
			return { state: { ...state, name: [...state.name].slice(0, -1).join(""), nameError: undefined }, effects: [] }
		}
		if (key.kind === "enter") {
			if (!state.name.trim()) return { state: { ...state, nameError: NAME_REQUIRED_MESSAGE }, effects: [] }
			return { state: goToStep(state, state.stepIndex + 1, steps), effects: [] }
		}
		return undefined
	},
}

function defaultRowHint(theme: Theme, file: WizardState["workspaceFile"]): string {
	if (file.status === "found") return theme.fg("dim", DEFAULT_FILE_HINT)
	if (file.status === "invalid") return theme.fg("error", DEFAULT_FILE_INVALID_HINT)
	return theme.fg("dim", DEFAULT_SERVER_HINT)
}

function renderTemplateRow(
	theme: Theme,
	state: WizardState,
	templateRow: TemplateRow,
	selected: boolean,
	width: number,
): string {
	if (templateRow.kind === "console") return row(theme, selected, theme.fg("accent", CONSOLE_TEMPLATE_ROW), width)
	if (templateRow.kind === "default") {
		return row(theme, selected, `${DEFAULT_TEMPLATE_ROW}  ${defaultRowHint(theme, state.workspaceFile)}`, width)
	}
	const { template } = templateRow
	const size = templateSizeText(template)
	const name = selected ? theme.fg("accent", template.name) : template.name
	// Shorten a long description first, so the size stays visible.
	const sizeWidth = size ? visibleWidth(size) + 2 : 0
	const descriptionRoom = width - 2 - visibleWidth(template.name) - 2 - sizeWidth
	const description =
		template.description && descriptionRoom >= 4 ? truncateToWidth(template.description, descriptionRoom) : ""
	const extra = [description, size].filter(Boolean).join("  ")
	return row(theme, selected, extra ? `${name}  ${theme.fg("dim", extra)}` : name, width)
}

const templateStep: WizardStep = {
	id: "template",
	label: "Template",
	required: true,
	isComplete: (state) => state.template !== undefined,
	render(state, theme, width) {
		const lines = [...wrap(theme.fg("text", TEMPLATE_PROMPT), width), ""]
		if (state.templates.status === "loading") {
			lines.push(theme.fg("dim", "Loading templates…"))
			return lines
		}
		if (state.templates.status === "failed") {
			lines.push(...wrap(theme.fg("error", `Could not load templates: ${state.templates.message}`), width))
		}
		lines.push(truncateToWidth(theme.fg("muted", `Filter: ${state.filter}█`), Math.max(1, width)))
		const rows = templateRows(state)
		if (state.templates.status === "loaded" && state.templates.items.length > 0 && rows.length === 1) {
			lines.push(theme.fg("dim", "No templates match."))
		}
		const start = windowStart(state.templateCursor, rows.length, TEMPLATE_ROWS_VISIBLE)
		const end = Math.min(rows.length, start + TEMPLATE_ROWS_VISIBLE)
		for (let i = start; i < end; i++) {
			const templateRow = rows[i]
			if (templateRow) lines.push(renderTemplateRow(theme, state, templateRow, i === state.templateCursor, width))
		}
		if (rows.length > TEMPLATE_ROWS_VISIBLE) {
			lines.push(theme.fg("dim", truncateToWidth(`${start + 1}-${end} of ${rows.length}`, Math.max(1, width))))
		}
		// Shown with the Default row, so the user sees why Enter does nothing on it.
		if (state.workspaceFile.status === "invalid" && rows.some((r) => r.kind === "default")) {
			lines.push("")
			// The spec check lists one problem per line.
			for (const problem of state.workspaceFile.message.split("\n"))
				lines.push(...wrap(theme.fg("error", problem), width))
			lines.push(...wrap(theme.fg("dim", WORKSPACE_FILE_FIX_HINT), width))
		}
		return lines
	},
	reduce(state, key, steps) {
		const rows = templateRows(state)
		if (key.kind === "text")
			return { state: { ...state, filter: state.filter + key.text, templateCursor: 0 }, effects: [] }
		if (key.kind === "backspace") {
			return { state: { ...state, filter: [...state.filter].slice(0, -1).join(""), templateCursor: 0 }, effects: [] }
		}
		// Esc first clears the filter, so a stray Esc does not throw the answers away.
		if (key.kind === "escape" && state.filter)
			return { state: { ...state, filter: "", templateCursor: 0 }, effects: [] }
		if (key.kind === "up")
			return { state: { ...state, templateCursor: Math.max(0, state.templateCursor - 1) }, effects: [] }
		if (key.kind === "down") {
			return { state: { ...state, templateCursor: Math.min(rows.length - 1, state.templateCursor + 1) }, effects: [] }
		}
		if (key.kind === "enter") {
			const picked = rows[state.templateCursor]
			if (!picked) return { state, effects: [] }
			if (picked.kind === "console") return { state, effects: [{ kind: "open-templates-console" }] }
			// A broken file must not fall back to server defaults the user did not ask for.
			if (picked.kind === "default" && state.workspaceFile.status === "invalid") return { state, effects: [] }
			const template = picked.kind === "default" ? { kind: "default" as const } : picked
			return { state: goToStep({ ...state, template }, state.stepIndex + 1, steps), effects: [] }
		}
		return undefined
	},
}

/** What Enter does on the Create tab. The order matches the tabs, because Enter goes to the first missing one. */
function createPrompt(state: WizardState): string {
	if (!nameStep.isComplete(state)) return "Enter a name first. Press Enter to go there."
	if (!templateStep.isComplete(state)) return "Choose a template first. Press Enter to go there."
	return "Press Enter to create workspace"
}

const createStep: WizardStep = {
	id: "create",
	label: "Create",
	required: false,
	isComplete: () => false,
	render(state, theme, width) {
		const lines = [
			...wrap(`${theme.fg("muted", "Name:")} ${state.name.trim() || theme.fg("dim", "Not set")}`, width),
			...wrap(`${theme.fg("muted", "Template:")} ${templateLabel(state)}`, width),
			...wrap(`${theme.fg("muted", "Connections:")} ${gitLabel(state.git)}`, width),
			...wrap(`${theme.fg("muted", "Credentials:")} ${credentialsLabel(state)}`, width),
			"",
			...wrap(theme.fg("text", createPrompt(state)), width),
		]
		if (state.createError) lines.push("", ...wrap(theme.fg("error", state.createError), width))
		return lines
	},
	reduce(state, key, steps) {
		if (key.kind !== "enter") return undefined
		const missing = firstIncompleteStep(state, steps)
		if (missing === -1) return { state, effects: [{ kind: "submit" }] }
		const moved = goToStep(state, missing, steps)
		const next = steps[missing]?.id === "name" ? { ...moved, nameError: NAME_REQUIRED_MESSAGE } : moved
		return { state: next, effects: [] }
	},
}

/** The wizard's tabs, in order. A new step is one more entry here. */
export const WIZARD_STEPS: readonly WizardStep[] = [nameStep, templateStep, gitStep, credentialsStep, createStep]
