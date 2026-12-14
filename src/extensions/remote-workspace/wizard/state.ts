import type { Theme } from "@earendil-works/pi-coding-agent"
import type { WorkspaceSpecConfig, WorkspaceTemplateSummary } from "../../../sandbox/cloud/types.js"
import type { GitApp } from "../git-connect/client.js"
import { canSignIn, doneHosts, type GitRow, gitRows } from "../git-connect/rows.js"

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

/** One credential a new workspace can get. `name` and `host` are display text. */
export interface CredentialRow {
	env: string
	secretId: string
	name?: string
	host?: string
}

/** The title a credential row shows: the name reads better than the env var, so it leads when there is one. */
export function credentialTitle(credential: CredentialRow): string {
	return credential.name || credential.env
}

export type CredentialsState =
	| { status: "loading" }
	/** `reloadError`: the last refresh failed, so the rows are the older ones. */
	| { status: "loaded"; rows: CredentialRow[]; reloadError?: string }
	| { status: "failed"; message: string }

/** A browser sign-in in progress. */
export type GitSignIn = { app: GitApp; phase: "opening" } | { app: GitApp; phase: "waiting"; url: string }

export type TemplateChoice = { kind: "default" } | { kind: "template"; template: WorkspaceTemplateSummary }

/** `kimchi_workspace.yaml`, used only by Default: the API takes a template or a spec, never both. */
export type WorkspaceFileState =
	| { status: "none" }
	| { status: "found"; spec: WorkspaceSpecConfig }
	| { status: "invalid"; message: string }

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
	workspaceFile: WorkspaceFileState
	git: GitAppsState
	gitCursor: number
	gitSignIn?: GitSignIn
	/** The end of the last sign-in that did not connect, or a note on the row Enter was pressed on. */
	gitMessage?: { text: string; severity: "info" | "warning" | "error" }
	credentials: CredentialsState
	/** Secret ids the user unchecked. By id, so a reload keeps the choice. */
	credentialsUnchecked: ReadonlySet<string>
	credentialsCursor: number
	/** The user opened the console from this step, so it explains how to refresh. */
	credentialsConsoleOpened: boolean
	/** The mapped error of the last failed create, shown on the Create tab. */
	createError?: string
}

/** Work the component runs; the reducer stays free of I/O. */
export type WizardEffect =
	| { kind: "cancel" }
	| { kind: "submit" }
	| { kind: "open-templates-console" }
	| { kind: "open-secrets" }
	| { kind: "reload-credentials" }
	| { kind: "git-sign-in"; app: GitApp }
	| { kind: "git-cancel-sign-in" }

export interface WizardResult {
	state: WizardState
	effects: WizardEffect[]
}

export const NAME_REQUIRED_MESSAGE = "Enter a name for the workspace."

export function initialWizardState(input: {
	firstWorkspace: boolean
	name: string
	workspaceFile?: WorkspaceFileState
}): WizardState {
	return {
		title: input.firstWorkspace ? "Create your first workspace" : "Create a workspace",
		stepIndex: 0,
		name: input.name,
		templates: { status: "loading" },
		filter: "",
		templateCursor: 0,
		workspaceFile: input.workspaceFile ?? { status: "none" },
		git: { status: "loading" },
		gitCursor: 0,
		credentials: { status: "loading" },
		credentialsUnchecked: new Set(),
		credentialsCursor: 0,
		credentialsConsoleOpened: false,
	}
}

export function withTemplates(state: WizardState, templates: TemplatesState): WizardState {
	return { ...state, templates, templateCursor: 0 }
}

function rowsFor(git: GitAppsState): GitRow[] {
	return gitRows(git.status === "loaded" ? git.apps : [])
}

/**
 * The first app of a host without a token, or Continue when every host has one. Enter can still
 * sign in to a second app of a host, but the cursor does not suggest it.
 */
export function nextSignInCursor(git: GitAppsState): number {
	const rows = rowsFor(git)
	const done = doneHosts(git.status === "loaded" ? git.apps : [])
	const first = rows.findIndex((r) => canSignIn(r) && !done.has(r.app.host))
	return first === -1 ? rows.length - 1 : first
}

/** The cursor starts on Continue: connecting is optional, and Enter on an app opens the browser. */
export function withGitApps(state: WizardState, git: GitAppsState): WizardState {
	return { ...state, git, gitCursor: rowsFor(git).length - 1 }
}

export type CredentialStepRow =
	| { kind: "credential"; credential: CredentialRow }
	/** Only without credentials, so Enter still has a way to the next tab. */
	| { kind: "continue" }
	| { kind: "add" }

export function credentialStepRows({ credentials }: WizardState): CredentialStepRow[] {
	const rows = credentials.status === "loaded" ? credentials.rows : []
	if (rows.length === 0) return [{ kind: "continue" }, { kind: "add" }]
	return [...rows.map((credential) => ({ kind: "credential" as const, credential })), { kind: "add" }]
}

export function credentialCursorRow(state: WizardState): CredentialStepRow | undefined {
	return credentialStepRows(state)[state.credentialsCursor]
}

/**
 * Set the credentials list. The choices and the row under the cursor stay. A
 * failed refresh keeps the loaded list: without it, the user's unchecked
 * credentials would be added after all.
 */
export function withCredentials(state: WizardState, next: CredentialsState): WizardState {
	const current = state.credentials
	if (next.status === "failed" && current.status === "loaded") {
		return { ...state, credentials: { ...current, reloadError: next.message } }
	}
	const picked = credentialCursorRow(state)
	const updated: WizardState = { ...state, credentials: next }
	if (next.status === "loaded") {
		const ids = new Set(next.rows.map((r) => r.secretId))
		updated.credentialsUnchecked = new Set([...state.credentialsUnchecked].filter((id) => ids.has(id)))
	}
	const rows = credentialStepRows(updated)
	const same = rows.findIndex((r) =>
		r.kind === "credential"
			? picked?.kind === "credential" && r.credential.secretId === picked.credential.secretId
			: r.kind === picked?.kind,
	)
	updated.credentialsCursor = same === -1 ? Math.min(state.credentialsCursor, rows.length - 1) : same
	return updated
}

/**
 * What the create request sends. Undefined means every credential: the server
 * then also adds one that was created after the list loaded. An empty list sends
 * an empty map, because the Create tab shows "none".
 */
export function selectedSecretMappings(state: WizardState): Record<string, string> | undefined {
	if (state.credentials.status !== "loaded") return undefined
	const { rows } = state.credentials
	const checked = rows.filter((r) => !state.credentialsUnchecked.has(r.secretId))
	if (rows.length > 0 && checked.length === rows.length) return undefined
	return Object.fromEntries(checked.map((r) => [r.env, r.secretId]))
}

/** The spec a create sends: the file's values, only when Default was picked. */
export function selectedSpec(state: WizardState): WorkspaceSpecConfig | undefined {
	if (state.template?.kind !== "default" || state.workspaceFile.status !== "found") return undefined
	return state.workspaceFile.spec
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
