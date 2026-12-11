import type { Theme } from "@earendil-works/pi-coding-agent"
import type { WorkspaceTemplateSummary } from "../../../sandbox/cloud/types.js"
import type { GitApp } from "../git-connect/client.js"
import { canSignIn, type GitRow, gitRows } from "../git-connect/rows.js"

/** Keys after the component decoded the raw terminal input. */
export type WizardKey =
	| { kind: "prev" }
	| { kind: "next" }
	| { kind: "up" }
	| { kind: "down" }
	| { kind: "enter" }
	| { kind: "escape" }
	| { kind: "backspace" }
	| { kind: "text"; text: string }

export type TemplatesState =
	| { status: "loading" }
	| { status: "loaded"; items: WorkspaceTemplateSummary[] }
	| { status: "failed"; message: string }

export type GitAppsState =
	| { status: "loading" }
	| { status: "loaded"; apps: GitApp[] }
	| { status: "failed"; message: string }

/** A browser sign-in in progress. */
export type GitSignIn = { app: GitApp; phase: "opening" } | { app: GitApp; phase: "waiting"; url: string }

export type TemplateChoice = { kind: "default" } | { kind: "template"; template: WorkspaceTemplateSummary }

export interface WizardState {
	title: string
	stepIndex: number
	name: string
	/** Shown under the name input after the user tried to go on with an empty name. */
	nameError?: string
	templates: TemplatesState
	filter: string
	templateCursor: number
	template?: TemplateChoice
	git: GitAppsState
	gitCursor: number
	gitSignIn?: GitSignIn
	/** The end of the last sign-in that did not connect, or a note on the row Enter was pressed on. */
	gitMessage?: { text: string; severity: "info" | "warning" | "error" }
	credentialsCursor: number
	credentialsDone: boolean
	/** The mapped error of the last failed create, shown on the Create tab. */
	createError?: string
}

/** Work the component runs; the reducer stays free of I/O. */
export type WizardEffect =
	| { kind: "cancel" }
	| { kind: "submit" }
	| { kind: "open-templates-console" }
	| { kind: "open-secrets" }
	| { kind: "git-sign-in"; app: GitApp }
	| { kind: "git-cancel-sign-in" }

export interface WizardResult {
	state: WizardState
	effects: WizardEffect[]
}

export const NAME_REQUIRED_MESSAGE = "Enter a name for the workspace."

export function initialWizardState(input: { firstWorkspace: boolean; name: string }): WizardState {
	return {
		title: input.firstWorkspace ? "Create your first workspace" : "Create a workspace",
		stepIndex: 0,
		name: input.name,
		templates: { status: "loading" },
		filter: "",
		templateCursor: 0,
		git: { status: "loading" },
		gitCursor: 0,
		credentialsCursor: 0,
		credentialsDone: false,
	}
}

export function withTemplates(state: WizardState, templates: TemplatesState): WizardState {
	return { ...state, templates, templateCursor: 0 }
}

function rowsFor(git: GitAppsState): GitRow[] {
	return gitRows(git.status === "loaded" ? git.apps : [])
}

/** The first row that needs a sign-in, or Continue when none does. */
export function nextSignInCursor(git: GitAppsState): number {
	const rows = rowsFor(git)
	const first = rows.findIndex((r) => canSignIn(r))
	return first === -1 ? rows.length - 1 : first
}

/** The cursor starts on Continue: connecting is optional, and Enter on an app opens the browser. */
export function withGitApps(state: WizardState, git: GitAppsState): WizardState {
	return { ...state, git, gitCursor: rowsFor(git).length - 1 }
}

export type TemplateRow =
	| { kind: "template"; template: WorkspaceTemplateSummary }
	| { kind: "default" }
	| { kind: "console" }

/** Case-insensitive substring on name or description, in catalog order. */
export function filterTemplates(templates: WorkspaceTemplateSummary[], query: string): WorkspaceTemplateSummary[] {
	const q = query.trim().toLowerCase()
	if (!q) return templates
	return templates.filter((t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q))
}

/**
 * The template step's rows. "Default" appears only when the org has no
 * templates (or they did not load); the console row is always last.
 */
export function templateRows(state: WizardState): TemplateRow[] {
	const { templates } = state
	if (templates.status === "loading") return []
	if (templates.status === "failed" || templates.items.length === 0) return [{ kind: "default" }, { kind: "console" }]
	return [
		...filterTemplates(templates.items, state.filter).map((template) => ({ kind: "template" as const, template })),
		{ kind: "console" },
	]
}

export type WizardStepId = "name" | "template" | "git" | "credentials" | "create"

export interface WizardStep {
	id: WizardStepId
	/** Tab label, without the done box. */
	label: string
	/** The Create tab stays blocked until every required step is complete. */
	required: boolean
	isComplete(state: WizardState): boolean
	render(state: WizardState, theme: Theme, width: number): string[]
	/** Returns undefined for a key the step does not use; the wizard then applies its default. */
	reduce(state: WizardState, key: WizardKey, steps: readonly WizardStep[]): WizardResult | undefined
}

export function firstIncompleteStep(state: WizardState, steps: readonly WizardStep[]): number {
	return steps.findIndex((step) => step.required && !step.isComplete(state))
}

/** Move to another tab. Leaving the Create tab drops its error: the user is changing something. */
export function goToStep(state: WizardState, index: number, steps: readonly WizardStep[]): WizardState {
	const stepIndex = Math.max(0, Math.min(steps.length - 1, index))
	if (stepIndex === state.stepIndex) return state
	return { ...state, stepIndex, createError: undefined }
}

export function reduceWizard(state: WizardState, key: WizardKey, steps: readonly WizardStep[]): WizardResult {
	const step = steps[state.stepIndex]
	const handled = step?.reduce(state, key, steps)
	if (handled) return handled
	if (key.kind === "next") return { state: goToStep(state, (state.stepIndex + 1) % steps.length, steps), effects: [] }
	if (key.kind === "prev") {
		return { state: goToStep(state, (state.stepIndex - 1 + steps.length) % steps.length, steps), effects: [] }
	}
	if (key.kind === "escape") return { state, effects: [{ kind: "cancel" }] }
	return { state, effects: [] }
}
