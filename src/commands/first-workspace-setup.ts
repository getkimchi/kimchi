import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import open from "open"
import { writeAccountWorkspaces } from "../extensions/remote-workspace-prototype-account.js"
import { rememberLastWorkspace, saveStartLocation } from "../extensions/remote-workspace-prototype-preferences.js"
import {
	credentialsConsoleUrl,
	GIT_AUTH_URL,
	PROTOTYPE_OAUTH_APPS,
	PROTOTYPE_TEMPLATES,
	promptWorkspaceCreationBeforeSession,
	runWorkspaceCreationFlow,
	SSH_INTO_WORKSPACE,
	START_REMOTE_KIMCHI,
	templatesConsoleUrl,
	type WorkspaceCreationResult,
} from "../extensions/workspace-creation-flow.js"

export { GIT_AUTH_URL }

/** How long the prototype pretends GitHub auth / console steps take. */
export const FIRST_WORKSPACE_STEP_MS = 2_000

/** Hidden default when a flow still needs a template id without asking. */
export const DEFAULT_TEMPLATE_NAME = "kimchi-default"

export const LOG_IN_TO_GITHUB = "Log in to GitHub"
export const START_REMOTE_SESSION = START_REMOTE_KIMCHI
export const NOT_NOW = "Not now"
export { SSH_INTO_WORKSPACE, START_REMOTE_KIMCHI }

export interface FirstWorkspaceAnswers {
	workspaceName: string
	templateName: string
	branch?: string
	cloned: boolean
	/** How the user wants to enter the workspace after create. */
	entry: "kimchi" | "ssh"
}

export interface FirstWorkspaceSetupDependencies {
	openBrowser(url: string): Promise<unknown>
	wait?(ms: number): Promise<void>
}

/** Labels for the no-workspace choice (pre-session and in-TUI). */
export const SETUP_WITH_KIMCHI = "Set up with Kimchi"
export const OPEN_CONSOLE_INSTEAD = "Open the console in my browser"

/** Minimal UI surface for first-workspace setup (tests can stub this). */
export type FirstWorkspaceSessionUi = {
	cwd: string
	ui: {
		custom: ExtensionContext["ui"]["custom"]
		notify: ExtensionContext["ui"]["notify"]
		select: ExtensionContext["ui"]["select"]
	}
}

async function defaultWait(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms))
}

/** Suggest a workspace name from a folder, repo URL, or owner/repo string. */
export function suggestWorkspaceName(repoOrFolder: string): string {
	const cleaned = repoOrFolder
		.trim()
		.replace(/\.git$/i, "")
		.replace(/\/+$/, "")
	const segment = cleaned.split(/[/:]/).filter(Boolean).at(-1) ?? "workspace"
	return (
		segment
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "") || "workspace"
	)
}

/** Persist account + Remote defaults after a successful create. */
export function rememberCreatedWorkspace(answers: Pick<FirstWorkspaceAnswers, "workspaceName" | "templateName">): void {
	writeAccountWorkspaces("one")
	saveStartLocation("remote")
	rememberLastWorkspace({
		workspaceName: answers.workspaceName,
		templateName: answers.templateName,
	})
}

function toAnswers(
	result: Extract<WorkspaceCreationResult, { action: "ssh" | "start-kimchi" }>,
): FirstWorkspaceAnswers {
	return {
		workspaceName: result.workspaceName,
		templateName: result.templateName,
		cloned: result.action === "start-kimchi" ? result.cloned : false,
		...(result.action === "start-kimchi" && result.branch ? { branch: result.branch } : {}),
		entry: result.action === "ssh" ? "ssh" : "kimchi",
	}
}

/**
 * In-session path: stepped bottom flow (template → name → OAuth/Git → credentials → create → SSH|Kimchi).
 */
export async function runFirstWorkspaceSetupInSession(
	ctx: FirstWorkspaceSessionUi,
	deps: FirstWorkspaceSetupDependencies,
): Promise<FirstWorkspaceAnswers | undefined> {
	const wait = deps.wait ?? defaultWait
	const result = await runWorkspaceCreationFlow(
		ctx as ExtensionContext,
		{ cwd: ctx.cwd },
		{
			openBrowser: deps.openBrowser,
			wait,
			notify: (message, level) => ctx.ui.notify(message, level),
		},
	)

	if (result.action === "cancelled") {
		ctx.ui.notify("No workspace was created. Run /remote-workspaces when you're ready.", "info")
		return undefined
	}

	if (result.action === "open-templates-console") {
		const url = templatesConsoleUrl()
		await deps.openBrowser(url)
		ctx.ui.notify(
			`Opened templates in the console:\n${url}\nCreate a template there, then run /remote-workspaces again.`,
			"info",
		)
		return undefined
	}

	const answers = toAnswers(result)
	rememberCreatedWorkspace(answers)

	if (answers.entry === "ssh") {
		ctx.ui.notify(
			`Workspace “${answers.workspaceName}” is ready.\n(Prototype) SSH would open into this workspace — no real shell yet.`,
			"info",
		)
		return answers
	}

	ctx.ui.notify(`Workspace “${answers.workspaceName}” is ready.`, "info")
	return answers
}

const DEFAULT_DEPS: FirstWorkspaceSetupDependencies = {
	openBrowser: async (url) => open(url),
}

/** After the workspace exists: offer to start a Remote session now (legacy helper for console path). */
export async function offerStartRemoteSession(ctx: Pick<FirstWorkspaceSessionUi, "ui">): Promise<boolean> {
	const choice = await ctx.ui.select("Your workspace is ready. Start a Remote Kimchi session now?", [
		START_REMOTE_KIMCHI,
		NOT_NOW,
	])
	return choice === START_REMOTE_KIMCHI
}

/**
 * Pre-session “Set up with Kimchi”: run the stepped creation flow in the terminal.
 * Returns answers when the user wants a Kimchi session; undefined for cancel / SSH / templates console
 * (SSH and templates still persist or open as needed).
 */
export async function runFirstWorkspaceSetupBeforeSession(
	cwd: string,
	deps: FirstWorkspaceSetupDependencies = DEFAULT_DEPS,
): Promise<FirstWorkspaceAnswers | undefined> {
	const wait = deps.wait ?? defaultWait
	const result = await promptWorkspaceCreationBeforeSession({ cwd }, { openBrowser: deps.openBrowser, wait })

	if (result.action === "cancelled") return undefined

	if (result.action === "open-templates-console") {
		const url = templatesConsoleUrl()
		await deps.openBrowser(url)
		console.log(`Opened templates in the console:\n${url}`)
		return undefined
	}

	const answers = toAnswers(result)
	rememberCreatedWorkspace(answers)

	if (answers.entry === "ssh") {
		console.log(
			`Workspace “${answers.workspaceName}” is ready.\n(Prototype) SSH would open into this workspace — no real shell yet.`,
		)
		return undefined
	}

	console.log(`Workspace “${answers.workspaceName}” is ready. Starting a Remote Kimchi session…`)
	return answers
}

/**
 * Legacy: defer into a local Kimchi session that runs creation there.
 * Prefer {@link runFirstWorkspaceSetupBeforeSession} for new call sites.
 */
export async function deferFirstWorkspaceSetupToSession(): Promise<undefined> {
	const { setStartupChoice } = await import("../extensions/remote-workspace-prototype-context.js")
	setStartupChoice("first-workspace")
	return undefined
}

export function runFirstWorkspaceSetupInSessionDefault(
	ctx: FirstWorkspaceSessionUi,
): Promise<FirstWorkspaceAnswers | undefined> {
	return runFirstWorkspaceSetupInSession(ctx, DEFAULT_DEPS)
}

/** Exported for docs/tests — mock catalog the creation flow shows. */
export function prototypeTemplateIds(): string[] {
	return PROTOTYPE_TEMPLATES.map((template) => template.id)
}

export function prototypeOauthAppIds(): string[] {
	return PROTOTYPE_OAUTH_APPS.map((app) => app.id)
}

export { credentialsConsoleUrl, templatesConsoleUrl }
