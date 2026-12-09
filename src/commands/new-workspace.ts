import { confirm, isCancel, note, spinner } from "@clack/prompts"
import open from "open"
import { resolveEndpoints } from "../config.js"
import { accountHasWorkspaces, writeAccountWorkspaces } from "../extensions/remote-workspace-prototype-account.js"
import { setRemoteWorkspacePresentation } from "../extensions/remote-workspace-prototype-context.js"
import { rememberLastWorkspace, saveStartLocation } from "../extensions/remote-workspace-prototype-preferences.js"

export interface NewWorkspacePromptDependencies {
	openConsole(url: string): Promise<unknown>
	/** Ask before leaving the terminal. Resolves true only on an explicit yes. */
	confirmOpen?(url: string): Promise<boolean>
	/** Prototype stand-in for polling the console until a workspace appears. */
	waitForWorkspace?(ms: number): Promise<void>
	/** After the first workspace is ready: start a session now? */
	confirmStartSession?(): Promise<boolean>
	/** Branch (or empty-folder) setup once the user says start. */
	continueSetup?(cwd: string): Promise<number | undefined>
	/**
	 * First-time choice: set up in Kimchi (to-be) or open the console (as-is).
	 * Defaults to a clack select; inject in tests.
	 */
	chooseSetupPath?(): Promise<"kimchi" | "console" | undefined>
	/** Stepped terminal create (template → Git → …). Inject in tests. */
	runKimchiSetup?(cwd: string): Promise<
		| {
				workspaceName: string
				templateName: string
				branch?: string
		  }
		| undefined
	>
}

/**
 * Console route of the workspaces page: it lists the user's workspaces and has "New workspace".
 * Confirmed by the product owner (https://app.kimchi.dev/workspaces). Not to be confused with the web IDE
 * deep link, which lives under `/remote-sessions/<workspaceId>/ide` and is built elsewhere.
 */
export const WORKSPACES_PAGE_PATH = "workspaces"

/**
 * Where the user starts creating a workspace: the "New workspace" button on the workspaces page.
 * Kept as its own constant so it can point at a dedicated creation route if the console adds one.
 */
export const CREATE_WORKSPACE_PATH = WORKSPACES_PAGE_PATH

/** Shown to a user who has no Remote Workspace at all (console handoff path). */
export const NO_WORKSPACE_MESSAGE =
	"You don't have a workspace yet.\nWe'll open the console so you can create one — stay here, Kimchi will wait."

/** Shown when offering the to-be in-Kimchi first-workspace setup. */
export const NO_WORKSPACE_KIMCHI_SETUP_MESSAGE =
	"You don't have a workspace yet.\nPick a template, connect Git, then create — SSH or start Kimchi when it's ready."

/** How long the prototype pretends the console takes to create the first workspace. */
export const WORKSPACE_CREATE_WAIT_MS = 5_000

function consoleUrl(path: string, webAppUrl: string): string {
	return `${webAppUrl.replace(/\/+$/, "")}/${path}`
}

/**
 * The console's workspaces page. The base is region- and env-aware (EU console,
 * self-hosted, KIMCHI_WEB_APP_URL), the same resolution the web IDE links use.
 */
export function workspacesPageUrl(webAppUrl: string = resolveEndpoints().webAppUrl): string {
	return consoleUrl(WORKSPACES_PAGE_PATH, webAppUrl)
}

/** Where to send someone who needs to create a workspace. */
export function newWorkspaceConsoleUrl(webAppUrl: string = resolveEndpoints().webAppUrl): string {
	return consoleUrl(CREATE_WORKSPACE_PATH, webAppUrl)
}

async function defaultWait(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms))
}

/** Shared after a first workspace exists: branch questionnaire, then Remote presentation. */
export async function defaultContinueSetup(
	cwd: string,
	workspace?: { workspaceName: string; templateName: string },
): Promise<number | undefined> {
	// Dynamic import avoids a cycle with start-remote-workspace → runNewWorkspace.
	const { askRemoteSetupBeforeSession } = await import("./remote-start-terminal-questionnaire.js")
	const { CREATE_WORKSPACE_CHOICE } = await import("../extensions/remote-start-questionnaire.js")
	const { SINGLE_WORKSPACE } = await import("./start-remote-workspace.js")
	const fixed = workspace ?? SINGLE_WORKSPACE
	const presentation = await askRemoteSetupBeforeSession(cwd, fixed)
	if (!presentation || presentation === CREATE_WORKSPACE_CHOICE) return 130
	setRemoteWorkspacePresentation(presentation)
	saveStartLocation("remote")
	rememberLastWorkspace({
		workspaceName: presentation.workspaceName,
		templateName: presentation.templateName,
	})
	return undefined
}

/**
 * First workspace: open the console, wait (prototype: ~5s), mark the account as having one workspace,
 * then offer to start a Remote session (branch / directory next). Returning 130 exits without a session;
 * undefined continues into Kimchi with Remote presentation already set.
 *
 * Someone who already has a workspace and is creating another still gets the short “come back later” handoff.
 */
export async function runNewWorkspacePrototype(
	cwd: string,
	deps: NewWorkspacePromptDependencies,
): Promise<number | undefined> {
	const url = newWorkspaceConsoleUrl()
	const hasWorkspaces = accountHasWorkspaces()

	if (hasWorkspaces) {
		note(
			`Create or configure your workspace in the console:\n${url}\n\nWhen it's ready, start Kimchi again and choose it.`,
			"Almost ready",
		)
		if (deps.confirmOpen && !(await deps.confirmOpen(url))) return 130
		await deps.openConsole(url)
		return 130
	}

	const path =
		deps.chooseSetupPath === undefined
			? await (async () => {
					const { select } = await import("@clack/prompts")
					const { OPEN_CONSOLE_INSTEAD, SETUP_WITH_KIMCHI } = await import("./first-workspace-setup.js")
					const answer = await select({
						message: "You don't have a workspace yet. How do you want to create one?",
						options: [
							{
								value: "kimchi" as const,
								label: SETUP_WITH_KIMCHI,
								hint: "Template → Git → create in the terminal",
							},
							{
								value: "console" as const,
								label: OPEN_CONSOLE_INSTEAD,
								hint: "Create it on the web; Kimchi will wait",
							},
						],
						initialValue: "kimchi",
					})
					return isCancel(answer) ? undefined : answer
				})()
			: await deps.chooseSetupPath()
	if (path === undefined) return 130

	if (path === "kimchi") {
		note(NO_WORKSPACE_KIMCHI_SETUP_MESSAGE, "No workspace yet")
		const runKimchi =
			deps.runKimchiSetup ??
			(async (setupCwd: string) => {
				const { runFirstWorkspaceSetupBeforeSession } = await import("./first-workspace-setup.js")
				return runFirstWorkspaceSetupBeforeSession(setupCwd, {
					openBrowser: deps.openConsole,
					wait: deps.waitForWorkspace,
				})
			})
		const ready = await runKimchi(cwd)
		if (!ready) return 130
		setRemoteWorkspacePresentation({
			workspaceName: ready.workspaceName,
			templateName: ready.templateName,
			...(ready.branch ? { branch: ready.branch } : {}),
		})
		return undefined
	}

	note(`${NO_WORKSPACE_MESSAGE}\n\nConsole: ${url}`, "No workspace yet")
	if (deps.confirmOpen && !(await deps.confirmOpen(url))) return 130
	await deps.openConsole(url)

	const wait = deps.waitForWorkspace ?? defaultWait
	const spin = spinner()
	spin.start("Waiting for your workspace in the console…")
	await wait(WORKSPACE_CREATE_WAIT_MS)
	const { SINGLE_WORKSPACE } = await import("./start-remote-workspace.js")
	writeAccountWorkspaces("one")
	saveStartLocation("remote")
	rememberLastWorkspace({
		workspaceName: SINGLE_WORKSPACE.workspaceName,
		templateName: SINGLE_WORKSPACE.templateName,
	})
	spin.stop(`Workspace ready: ${SINGLE_WORKSPACE.workspaceName}`)

	const start =
		deps.confirmStartSession === undefined
			? await (async () => {
					const answer = await confirm({
						message: "Start a Remote session now?",
						initialValue: true,
					})
					return !isCancel(answer) && answer
				})()
			: await deps.confirmStartSession()
	if (!start) {
		note("Run kimchi again when you're ready — Remote and this workspace are already saved.", "Saved")
		return 130
	}

	return (deps.continueSetup ?? ((setupCwd) => defaultContinueSetup(setupCwd)))(cwd)
}

const DEFAULT_DEPENDENCIES: NewWorkspacePromptDependencies = {
	openConsole: async (url) => open(url),
	confirmOpen: async (url) => {
		const answer = await confirm({
			message: `Open the console in your browser to create a workspace?\n${url}`,
			initialValue: true,
		})
		return !isCancel(answer) && answer
	},
}

export function runNewWorkspace(cwd: string): Promise<number | undefined> {
	return runNewWorkspacePrototype(cwd, DEFAULT_DEPENDENCIES)
}
