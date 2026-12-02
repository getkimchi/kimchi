import { note } from "@clack/prompts"
import open from "open"
import { resolveEndpoints } from "../config.js"
import { accountHasWorkspaces } from "../extensions/remote-workspace-prototype-account.js"

export interface NewWorkspacePromptDependencies {
	openConsole(url: string): Promise<unknown>
}

/**
 * Console route of the Remote Workspaces page: it lists the user's workspaces and has "New workspace".
 * Inferred from the docs (the page was formerly labelled "Remote Sessions") and the harness's own
 * IDE deep link (`/remote-sessions/<workspaceId>/ide`); not verified against a signed-in console.
 */
export const WORKSPACES_PAGE_PATH = "remote-sessions"

/** Shown to a user who has no Remote Workspace at all. */
export const NO_WORKSPACE_MESSAGE =
	"You don't have a workspace yet.\nGo to the console, create a workspace, then come back here."

/**
 * Send users to the console's workspaces page. The base is region- and env-aware (EU console,
 * self-hosted, KIMCHI_WEB_APP_URL), the same resolution the web IDE links use.
 */
export function newWorkspaceConsoleUrl(webAppUrl: string = resolveEndpoints().webAppUrl): string {
	const base = webAppUrl.replace(/\/+$/, "")
	return `${base}/${WORKSPACES_PAGE_PATH}`
}

/**
 * Workspace/template configuration stays in the console. Returning 130 means no
 * new harness session is started while configuration is pending; on the next
 * normal startup the reuse selector offers the completed workspace as its target.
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
	await deps.openConsole(url)
	return 130
}

const DEFAULT_DEPENDENCIES: NewWorkspacePromptDependencies = {
	openConsole: async (url) => open(url),
}

export function runNewWorkspace(cwd: string): Promise<number | undefined> {
	return runNewWorkspacePrototype(cwd, DEFAULT_DEPENDENCIES)
}
