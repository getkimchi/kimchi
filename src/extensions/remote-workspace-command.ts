import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import open from "open"
import { NO_WORKSPACE_MESSAGE, newWorkspaceConsoleUrl } from "../commands/new-workspace.js"
import { existingWorkspaces } from "../commands/start-remote-workspace.js"
import { IS_ACP_MODE } from "../modes/acp/state.js"
import {
	clearRemoteWorkspacePresentation,
	setRemoteWorkspacePresentation,
} from "./remote-workspace-prototype-context.js"
import { rememberLastWorkspace, saveStartLocation } from "./remote-workspace-prototype-preferences.js"

export interface RemoteCommandDependencies {
	openConsole(url: string): Promise<unknown>
}

const OPEN_IN_BROWSER = "Open the console in my browser"

const CREATE_OPTION = "+ Create new Remote Workspace"
const NOT_NOW = "Not now"

/** Always asks first: nothing opens a browser without an explicit choice. */
async function handOffToConsole(ctx: ExtensionCommandContext, deps: RemoteCommandDependencies): Promise<void> {
	const url = newWorkspaceConsoleUrl()
	const choice = await ctx.ui.select(`Create your workspace in the console?\n${url}`, [OPEN_IN_BROWSER, NOT_NOW])
	if (choice !== OPEN_IN_BROWSER) return
	await deps.openConsole(url)
	ctx.ui.notify(
		`Opened the console: ${url}\nCreate your workspace there, then come back and run /remote to start a session in it.`,
		"info",
	)
}

/**
 * `/remote`: start a Remote Workspace session from a local one.
 * Has workspaces -> choose one (or create). None yet -> console setup.
 * Prototype only: the "remote session" is a fresh session carrying the Remote
 * presentation; no VM is created and nothing is transferred.
 */
export async function runRemoteCommand(
	ctx: ExtensionCommandContext,
	deps: RemoteCommandDependencies = { openConsole: (url) => open(url) },
): Promise<void> {
	const workspaces = existingWorkspaces()

	if (workspaces.length === 0) {
		ctx.ui.notify(NO_WORKSPACE_MESSAGE.replace("\n", " "), "info")
		await handOffToConsole(ctx, deps)
		return
	}

	const labels = workspaces.map(
		(workspace) => `${workspace.workspaceName} · ${workspace.status} · template: ${workspace.templateName}`,
	)
	const choice = await ctx.ui.select("Where should this Remote Workspace session run?", [...labels, CREATE_OPTION])
	if (choice === undefined) return
	if (choice === CREATE_OPTION) {
		await handOffToConsole(ctx, deps)
		return
	}
	const workspace = workspaces[labels.indexOf(choice)]
	if (!workspace) return

	const target = { workspaceName: workspace.workspaceName, templateName: workspace.templateName }
	setRemoteWorkspacePresentation(target)
	saveStartLocation("remote")
	rememberLastWorkspace(target)
	const result = await ctx.newSession({
		withSession: async (next) => {
			next.ui.notify(
				`Remote Workspace session started in ${target.workspaceName}. (Prototype: no VM was created.)`,
				"info",
			)
		},
	})
	if (result.cancelled) clearRemoteWorkspacePresentation()
}

/** TUI-only prototype command; the ACP surface has no equivalent yet. */
export default function remoteWorkspaceCommandExtension(pi: ExtensionAPI): void {
	if (IS_ACP_MODE) return
	pi.registerCommand("remote", {
		description: "Start a Remote Workspace session: choose a workspace, or set one up in the console",
		handler: async (_args, ctx) => runRemoteCommand(ctx),
	})
}
