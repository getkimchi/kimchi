import { confirm, isCancel, note } from "@clack/prompts"
import open from "open"
import { resolveEndpoints } from "../config.js"
import { accountHasWorkspaces } from "../extensions/remote-workspace-prototype-account.js"

export interface NewWorkspacePromptDependencies {
	openConsole(url: string): Promise<unknown>
	/** Ask before leaving the terminal. Resolves true only on an explicit yes. */
	confirmOpen?(url: string): Promise<boolean>
}

/**
 * Console route of the Remote Workspaces page: it lists the user's workspaces and has "New workspace".
 * Inferred from the docs (the page was formerly labelled "Remote Sessions") and the harness's own
 * IDE deep link (`/remote-sessions/<workspaceId>/ide`); not verified against a signed-in console.
 */
export const WORKSPACES_PAGE_PATH = "remote-sessions"

/**
 * Where the user starts creating a workspace. The docs describe creation as the "New workspace"
 * button on the Remote Workspaces page and mention no separate route, so this is the same page.
 * Kept as its own constant so it can point at a dedicated creation route if the console has one.
 */
export const CREATE_WORKSPACE_PATH = WORKSPACES_PAGE_PATH

/** Shown to a user who has no Remote Workspace at all. */
export const NO_WORKSPACE_MESSAGE =
	"You don't have a workspace yet.\nGo to the console, create a workspace, then come back here."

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

/**
 * Workspace/template configuration stays in the console. Returning 130 means no
 * new harness session is started while configuration is pending; on the next
 * normal startup the new workspace is used directly (or offered, if the user now has several).
 */
export async function runNewWorkspacePrototype(
	_cwd: string,
	deps: NewWorkspacePromptDependencies,
): Promise<number | undefined> {
	const url = newWorkspaceConsoleUrl()
	if (accountHasWorkspaces()) {
		note(
			`Create or configure your workspace in the console:\n${url}\n\nWhen it's ready, start Kimchi again and choose it.`,
			"Almost ready",
		)
	} else {
		note(
			`${NO_WORKSPACE_MESSAGE}\n\nConsole: ${url}\nWhen you're back, run kimchi again and your workspace will be there.`,
			"No workspace yet",
		)
	}
	// Never open a browser unasked. Declining still ends here: there is nothing to start without a workspace.
	if (deps.confirmOpen && !(await deps.confirmOpen(url))) return 130
	await deps.openConsole(url)
	return 130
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
