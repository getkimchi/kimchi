import type { Theme } from "@earendil-works/pi-coding-agent"
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui"
import { cpuQuantityToMillicores } from "../../../sandbox/cloud/resources.js"
import type { WorkspaceTemplateSummary } from "../../../sandbox/cloud/types.js"
import { formatVcpu } from "../../teleport/ui/format-bytes.js"
import { gitSummary } from "../git-connect/rows.js"
import { gitStep } from "./git-step.js"
import { row, wrap } from "./render.js"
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
export const CREDENTIALS_PROMPT =
	"Need API keys or other secrets in the workspace? Add them in the console before you create it."
export const CREDENTIALS_OPTIONS = ["Open secrets in the console…", "Skip"] as const
export const CONSOLE_TEMPLATE_ROW = "+ Create new template…"
export const DEFAULT_TEMPLATE_ROW = "Default"
const TEMPLATE_ROWS_VISIBLE = 8

/** "4 vCPU · 8Gi": only the parts the template sets. */
export function templateSizeText(template: WorkspaceTemplateSummary): string | undefined {
	const resources = template.spec?.resources
	const millicores = cpuQuantityToMillicores(resources?.cpu)
	const parts = [millicores !== undefined ? formatVcpu(millicores) : undefined, resources?.memory].filter(Boolean)
	return parts.length > 0 ? parts.join(" · ") : undefined
}

export function templateLabel(choice: WizardState["template"]): string {
	if (!choice) return "Not chosen"
	return choice.kind === "default" ? DEFAULT_TEMPLATE_ROW : choice.template.name
}

export function gitLabel(git: WizardState["git"]): string {
	if (git.status === "loading") return "Loading…"
	if (git.status === "failed") return "Could not load"
	return gitSummary(git.apps)
}

/** The first row of a window that keeps `cursor` in view. */
function windowStart(cursor: number, total: number, visible: number): number {
	if (total <= visible) return 0
	return Math.max(0, Math.min(cursor - Math.floor(visible / 2), total - visible))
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

function renderTemplateRow(theme: Theme, templateRow: TemplateRow, selected: boolean, width: number): string {
	if (templateRow.kind === "console") return row(theme, selected, theme.fg("accent", CONSOLE_TEMPLATE_ROW), width)
	if (templateRow.kind === "default") {
		return row(theme, selected, `${DEFAULT_TEMPLATE_ROW}  ${theme.fg("dim", "server defaults")}`, width)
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
			if (templateRow) lines.push(renderTemplateRow(theme, templateRow, i === state.templateCursor, width))
		}
		if (rows.length > TEMPLATE_ROWS_VISIBLE) {
			lines.push(theme.fg("dim", truncateToWidth(`${start + 1}-${end} of ${rows.length}`, Math.max(1, width))))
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
			const template = picked.kind === "default" ? { kind: "default" as const } : picked
			return { state: goToStep({ ...state, template }, state.stepIndex + 1, steps), effects: [] }
		}
		return undefined
	},
}

const credentialsStep: WizardStep = {
	id: "credentials",
	label: "Credentials",
	required: false,
	isComplete: (state) => state.credentialsDone,
	render(state, theme, width) {
		const lines = [...wrap(theme.fg("text", CREDENTIALS_PROMPT), width), ""]
		CREDENTIALS_OPTIONS.forEach((option, i) => {
			lines.push(row(theme, i === state.credentialsCursor, option, width))
		})
		return lines
	},
	reduce(state, key, steps) {
		if (key.kind === "up") return { state: { ...state, credentialsCursor: 0 }, effects: [] }
		if (key.kind === "down") return { state: { ...state, credentialsCursor: 1 }, effects: [] }
		if (key.kind === "enter") {
			const done = { ...state, credentialsDone: true }
			// The user may add several secrets, so opening the console keeps the wizard on this step.
			if (state.credentialsCursor === 0) return { state: done, effects: [{ kind: "open-secrets" }] }
			return { state: goToStep(done, state.stepIndex + 1, steps), effects: [] }
		}
		return undefined
	},
}

const createStep: WizardStep = {
	id: "create",
	label: "✓ Create workspace",
	required: false,
	isComplete: () => false,
	render(state, theme, width) {
		const lines = [
			...wrap(`${theme.fg("muted", "Name:")} ${state.name.trim() || theme.fg("dim", "Not set")}`, width),
			...wrap(`${theme.fg("muted", "Template:")} ${templateLabel(state.template)}`, width),
			...wrap(`${theme.fg("muted", "Connections:")} ${gitLabel(state.git)}`, width),
			"",
			...wrap(theme.fg("text", "Press Enter to create workspace"), width),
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
