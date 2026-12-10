/**
 * Antigravity-style workspace creation:
 * Name → Template → Connections → Credentials → create → SSH|Kimchi.
 * All four are steps in one questionnaire (← → / Tab).
 */
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent"
import type { TUI } from "@earendil-works/pi-tui"
import { planRemoteFolder } from "../commands/git-branches.js"
import { promptQuestionnaireBeforeSession } from "../commands/remote-start-terminal-questionnaire.js"
import { resolveEndpoints } from "../config.js"
import {
	createQuestionForm,
	type Question,
	type QuestionFormMultiToggleEvent,
	type QuestionFormResult,
} from "./questionnaire/index.js"
import {
	GIT_AUTH_URL,
	markGitHubConnected,
	markGitHubDisconnected,
	markGitLabConnected,
	markGitLabDisconnected,
	PROTOTYPE_OAUTH_APPS,
} from "./remote-workspace-prototype-connections.js"
import {
	NO_OAUTH_APPS_DESCRIPTION,
	NO_OAUTH_APPS_PROMPT,
	prototypeOauthAppsForCreate,
} from "./remote-workspace-prototype-connectors.js"

export { GIT_AUTH_URL, PROTOTYPE_OAUTH_APPS }

export const CREATE_NEW_TEMPLATE = "+ Create new template…"
export const SSH_INTO_WORKSPACE = "SSH into this workspace"
export const START_REMOTE_KIMCHI = "Start a Remote Kimchi session"

/** Mock org templates (admin-defined). */
export const PROTOTYPE_TEMPLATES = [
	{ id: "team-frontend", label: "team-frontend", hint: "Node + frontend tooling" },
	{ id: "team-backend", label: "team-backend", hint: "Go API + Postgres" },
	{ id: "kimchi-default", label: "kimchi-default", hint: "General-purpose sandbox" },
] as const

export const NEW_TEMPLATE_OPTION_ID = "new-template"

export function templatesConsoleUrl(webAppUrl = resolveEndpoints().webAppUrl): string {
	return `${webAppUrl.replace(/\/+$/, "")}/templates`
}

export function credentialsConsoleUrl(webAppUrl = resolveEndpoints().webAppUrl): string {
	return `${webAppUrl.replace(/\/+$/, "")}/credentials`
}

export type WorkspaceCreationResult =
	| { action: "ssh"; workspaceName: string; templateName: string }
	| { action: "start-kimchi"; workspaceName: string; templateName: string; branch?: string; cloned: boolean }
	| { action: "open-templates-console" }
	| { action: "cancelled" }

export interface WorkspaceCreationFlowOptions {
	cwd: string
}

export interface WorkspaceCreationFlowDeps {
	openBrowser(url: string): Promise<unknown>
	wait(ms: number): Promise<void>
	notify?(message: string, level?: "info" | "warning" | "error"): void
	/** After create: pick entry. Defaults to ui.select when ctx is available. */
	chooseEntry?(workspaceName: string): Promise<"kimchi" | "ssh" | undefined>
}

const CREATE_WAIT_MS = 900
const CREDENTIALS_WAIT_MS = 1_500
const CONNECT_WAIT_MS = 1_500

const OAUTH_APP_DESCRIPTION = "Authenticate git and CLI tools inside remote workspaces"

/** Connections step: OAuth apps when configured, otherwise ask-admin empty state. */
export function connectionsQuestion(): Question {
	const apps = prototypeOauthAppsForCreate()
	if (apps.length === 0) {
		return {
			id: "connections",
			label: "Connections",
			prompt: NO_OAUTH_APPS_PROMPT,
			description: NO_OAUTH_APPS_DESCRIPTION,
			type: "single",
			options: [{ id: "continue", label: "Continue" }],
			allowOther: false,
			required: true,
		}
	}
	return {
		id: "connections",
		label: "Connections",
		prompt:
			"Connect your accounts now to authenticate in the workspace. You can not add them after the workspace is created",
		type: "multi",
		options: apps.map((app) => ({
			id: app.id,
			label: app.label,
			description: OAUTH_APP_DESCRIPTION,
		})),
		allowOther: false,
		required: false,
	}
}

/** Name → Template → Connections → Credentials as one stepped form. */
export function workspaceCreationQuestions(): Question[] {
	return [
		{
			id: "name",
			label: "Name",
			prompt: "Workspace name",
			type: "text",
			options: [],
			allowOther: false,
			required: true,
			placeholder: "Start typing to enter name",
		},
		{
			id: "template",
			label: "Template",
			prompt: "Which template should this workspace use?",
			type: "single",
			options: [
				...PROTOTYPE_TEMPLATES.map((template) => ({
					id: template.id,
					label: template.label,
					description: template.hint,
				})),
				{
					id: NEW_TEMPLATE_OPTION_ID,
					label: CREATE_NEW_TEMPLATE,
				},
			],
			allowOther: false,
			required: true,
		},
		connectionsQuestion(),
		{
			id: "credentials",
			label: "Credentials",
			prompt: "Add credentials now if you need them — you can’t add these after the workspace is created.",
			type: "single",
			options: [
				{
					id: "open-console",
					label: "Open credentials in the console…",
					description: "API keys, secrets, extra providers",
				},
				{
					id: "skip",
					label: "Skip",
				},
			],
			allowOther: false,
			required: true,
		},
	]
}

export function parseWorkspaceCreationAnswers(
	result: QuestionFormResult,
):
	| { kind: "cancelled" }
	| { kind: "new-template" }
	| { kind: "ready"; templateName: string; workspaceName: string; connectionIds: string[]; openCredentials: boolean } {
	if (result.cancelled) return { kind: "cancelled" }
	const answers = Array.isArray(result.answers) ? result.answers : []
	const byId = new Map(answers.map((answer) => [answer.id, answer]))
	const template = byId.get("template")?.value
	if (!template) return { kind: "cancelled" }
	if (template === NEW_TEMPLATE_OPTION_ID) return { kind: "new-template" }
	const workspaceName = byId.get("name")?.value?.trim()
	if (!workspaceName) return { kind: "cancelled" }
	const connections = byId.get("connections")
	const connectionIds =
		connections?.value === "continue" ? [] : (connections?.values ?? (connections?.value ? [connections.value] : []))
	const openCredentials = byId.get("credentials")?.value === "open-console"
	return {
		kind: "ready",
		templateName: template,
		workspaceName,
		connectionIds,
		openCredentials,
	}
}

/** Opens OAuth as soon as an app is toggled on in the Connections step. */
export async function handleConnectionsMultiToggle(
	event: QuestionFormMultiToggleEvent,
	deps: WorkspaceCreationFlowDeps,
): Promise<void> {
	if (event.questionId !== "connections") return
	const workspaceName = event.answers.find((answer) => answer.id === "name")?.value?.trim() || "workspace"
	const app = PROTOTYPE_OAUTH_APPS.find((entry) => entry.id === event.optionId)
	if (!app) return

	if (!event.selected) {
		if (event.optionId === "github") markGitHubDisconnected(workspaceName)
		else if (event.optionId === "gitlab") markGitLabDisconnected(workspaceName)
		deps.notify?.(`${app.label} disconnected.`, "info")
		return
	}

	deps.notify?.(`Opening ${app.label}…`, "info")
	await deps.openBrowser(app.authUrl)
	deps.notify?.(`Waiting for ${app.label} in the browser… Come back here when you’re done.`, "info")
	await deps.wait(CONNECT_WAIT_MS)
	if (event.optionId === "github") markGitHubConnected(workspaceName)
	else if (event.optionId === "gitlab") markGitLabConnected(workspaceName)
	deps.notify?.(`${app.label} connected.`, "info")
}

async function createWorkspace(
	cwd: string,
	workspaceName: string,
	deps: WorkspaceCreationFlowDeps,
): Promise<{ cloned: boolean; branch?: string }> {
	const plan = planRemoteFolder(cwd)
	const lines = [`Creating workspace “${workspaceName}”…`]
	deps.notify?.(lines.join("\n"), "info")
	await deps.wait(CREATE_WAIT_MS)

	if (plan.kind === "repo") {
		lines.push(`Cloning ${plan.originUrl}…`)
		deps.notify?.(lines.join("\n"), "info")
		await deps.wait(CREATE_WAIT_MS)
		const branch = plan.current ?? plan.branches[0]
		lines.push(`Checked out ${branch}.`)
		deps.notify?.(lines.join("\n"), "info")
		await deps.wait(CREATE_WAIT_MS)
		lines.push(`Workspace “${workspaceName}” is ready.`)
		deps.notify?.(lines.join("\n"), "info")
		return { cloned: true, branch }
	}

	lines.push("This folder isn’t a git repo with an origin — skipping clone.")
	deps.notify?.(lines.join("\n"), "info")
	await deps.wait(CREATE_WAIT_MS)
	lines.push(`Workspace “${workspaceName}” is ready.`)
	deps.notify?.(lines.join("\n"), "info")
	return { cloned: false }
}

async function finishCreation(
	parsed: {
		templateName: string
		workspaceName: string
		connectionIds: string[]
		openCredentials: boolean
	},
	options: WorkspaceCreationFlowOptions,
	deps: WorkspaceCreationFlowDeps,
): Promise<WorkspaceCreationResult> {
	// OAuth already ran when the user toggled Connections — don’t open again after create.
	if (parsed.openCredentials) {
		const url = credentialsConsoleUrl()
		deps.notify?.("Opened credentials in the console.", "info")
		await deps.openBrowser(url)
		await deps.wait(CREDENTIALS_WAIT_MS)
	}
	const created = await createWorkspace(options.cwd, parsed.workspaceName, deps)
	const entry = deps.chooseEntry
		? await deps.chooseEntry(parsed.workspaceName)
		: await defaultChooseEntry(parsed.workspaceName)
	if (!entry) return { action: "cancelled" }
	if (entry === "ssh") {
		return { action: "ssh", workspaceName: parsed.workspaceName, templateName: parsed.templateName }
	}
	return {
		action: "start-kimchi",
		workspaceName: parsed.workspaceName,
		templateName: parsed.templateName,
		cloned: created.cloned,
		...(created.branch ? { branch: created.branch } : {}),
	}
}

async function defaultChooseEntry(workspaceName: string): Promise<"kimchi" | "ssh" | undefined> {
	const { select, isCancel } = await import("@clack/prompts")
	const choice = await select({
		message: `Workspace “${workspaceName}” is ready`,
		options: [{ value: "kimchi" as const, label: START_REMOTE_KIMCHI }],
	})
	return isCancel(choice) ? undefined : choice
}

function buildCreationForm(
	tui: TUI,
	theme: Theme,
	done: (result: QuestionFormResult) => void,
	deps: WorkspaceCreationFlowDeps,
) {
	return createQuestionForm(tui, theme, workspaceCreationQuestions(), { title: "Create your first workspace" }, done, {
		onMultiToggle: (event) => handleConnectionsMultiToggle(event, deps),
		submitLabel: "Create workspace",
	})
}

async function promptCreationForm(
	host: { custom: ExtensionContext["ui"]["custom"] },
	deps: WorkspaceCreationFlowDeps,
): Promise<QuestionFormResult> {
	return host.custom<QuestionFormResult>((tui, theme, _kb, done) => buildCreationForm(tui, theme, done, deps))
}

/** In-session: Name → Template → Connections → Credentials → create. */
export async function runWorkspaceCreationFlow(
	ctx: ExtensionContext,
	options: WorkspaceCreationFlowOptions,
	deps: WorkspaceCreationFlowDeps,
): Promise<WorkspaceCreationResult> {
	const notify = deps.notify ?? ((message, level) => ctx.ui.notify(message, level))
	const flowDeps = { ...deps, notify }
	const formResult = await promptCreationForm(ctx.ui, flowDeps)
	const parsed = parseWorkspaceCreationAnswers(formResult)
	if (parsed.kind === "cancelled") return { action: "cancelled" }
	if (parsed.kind === "new-template") return { action: "open-templates-console" }

	const chooseEntry =
		deps.chooseEntry ??
		(async (workspaceName: string) => {
			const choice = await ctx.ui.select(`Workspace “${workspaceName}” is ready`, [
				START_REMOTE_KIMCHI,
				SSH_INTO_WORKSPACE,
			])
			if (choice === START_REMOTE_KIMCHI) return "kimchi"
			if (choice === SSH_INTO_WORKSPACE) return "ssh"
			return undefined
		})

	return finishCreation(parsed, options, { ...flowDeps, chooseEntry })
}

/** Pre-session: same stepped form via the terminal questionnaire host. */
export async function promptWorkspaceCreationBeforeSession(
	options: WorkspaceCreationFlowOptions,
	deps: WorkspaceCreationFlowDeps,
): Promise<WorkspaceCreationResult> {
	const notify =
		deps.notify ??
		((message: string) => {
			console.log(message)
		})
	const flowDeps = { ...deps, notify }
	const formResult = await promptQuestionnaireBeforeSession<QuestionFormResult>((tui, theme, _kb, done) =>
		buildCreationForm(tui, theme, done, flowDeps),
	)

	const parsed = parseWorkspaceCreationAnswers(formResult)
	if (parsed.kind === "cancelled") return { action: "cancelled" }
	if (parsed.kind === "new-template") return { action: "open-templates-console" }

	return finishCreation(parsed, options, flowDeps)
}
