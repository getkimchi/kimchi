import { log, note } from "@clack/prompts"
import open from "open"

export interface NewWorkspacePromptDependencies {
	openConsole(url: string): Promise<unknown>
}

/** Point users at the console's existing workspace/template configuration surface. */
export function newWorkspaceConsoleUrl(
	env: Partial<Record<"KIMCHI_WEB_APP_URL", string | undefined>> = process.env,
): string {
	const base = env.KIMCHI_WEB_APP_URL || "https://app.kimchi.dev"
	return new URL("remote-sessions", base.endsWith("/") ? base : `${base}/`).toString()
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
	await deps.openConsole(url)
	log.info(`Configure your workspace and template in the console: ${url}`)
	note(
		"Created or configured your workspace in the console?\nStart Kimchi again and choose it from your existing workspaces.",
		"Almost ready",
	)
	return 130
}

const DEFAULT_DEPENDENCIES: NewWorkspacePromptDependencies = {
	openConsole: async (url) => open(url),
}

export function runNewWorkspace(cwd: string): Promise<number | undefined> {
	return runNewWorkspacePrototype(cwd, DEFAULT_DEPENDENCIES)
}
