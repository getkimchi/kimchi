import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import open from "open"
import { newWorkspaceConsoleUrl } from "../commands/new-workspace.js"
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

const CREATE_OPTION = "+ Create new Remote Workspace"
const CREATE_IN_CONSOLE = "Create one in the console"
const NOT_NOW = "Not now"

async function handOffToConsole(ctx: ExtensionCommandContext, deps: RemoteCommandDependencies): Promise<void> {
	const url = newWorkspaceConsoleUrl()
	await deps.openConsole(url)
	ctx.ui.notify(
		`Configure your workspace and template in the console: ${url}\nWhen it's ready, come back and run /remote to start a session in it.`,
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
		const choice = await ctx.ui.select("You don't have a Remote Workspace yet", [CREATE_IN_CONSOLE, NOT_NOW])
		if (choice === CREATE_IN_CONSOLE) await handOffToConsole(ctx, deps)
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
