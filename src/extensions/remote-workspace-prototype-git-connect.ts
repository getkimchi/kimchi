/**
 * Prototype: in-context “connect GitHub/GitLab” prompt.
 * Trigger with `/demo-git-connect` (does not depend on the agent running git).
 */
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent"
import open from "open"
import { readRemoteWorkspacePresentation } from "./remote-workspace-prototype-context.js"
import {
	GIT_AUTH_URL,
	markGitHubConnected,
	markGitLabConnected,
	PROTOTYPE_OAUTH_APPS,
} from "./remote-workspace-prototype-connections.js"
import {
	markSessionGitConnected,
	needsInContextGitConnect,
	prototypeGitAuth,
} from "./remote-workspace-prototype-git-auth.js"
import { isRemoteWorkspacePrototype } from "./remote-workspace-prototype-quiet.js"

const CONNECT_GITHUB = "Connect GitHub"
const CONNECT_GITLAB = "Connect GitLab"
const NOT_NOW = "Not now"
const WAIT_MS = 1_200
const DEMO_COMMAND = "demo-git-connect"

function workspaceNameForPrompt(): string {
	return readRemoteWorkspacePresentation()?.workspaceName ?? "this workspace"
}

export async function promptConnectInContext(
	ctx: Pick<ExtensionContext, "hasUI" | "ui">,
	workspaceName = workspaceNameForPrompt(),
): Promise<boolean> {
	if (!ctx.hasUI) return false
	const choice = await ctx.ui.select(
		`Couldn't reach the git remote for ${workspaceName}.\nConnect an account so Kimchi can clone and push.`,
		[CONNECT_GITHUB, CONNECT_GITLAB, NOT_NOW],
	)
	if (choice === NOT_NOW || choice === undefined) {
		ctx.ui.notify("Git stays disconnected. Connect later from the workspace Connections step.", "info")
		return false
	}
	const app = PROTOTYPE_OAUTH_APPS.find((item) =>
		choice === CONNECT_GITHUB ? item.id === "github" : item.id === "gitlab",
	)
	const url = app?.authUrl ?? GIT_AUTH_URL
	await open(url)
	ctx.ui.notify(
		choice === CONNECT_GITHUB
			? "Waiting for GitHub in the browser…\nCome back here when you're done."
			: "Waiting for GitLab in the browser…\nCome back here when you're done.",
		"info",
	)
	await new Promise<void>((resolve) => setTimeout(resolve, WAIT_MS))
	if (choice === CONNECT_GITHUB) markGitHubConnected(workspaceName)
	else markGitLabConnected(workspaceName)
	markSessionGitConnected(workspaceName)
	ctx.ui.notify(
		choice === CONNECT_GITHUB
			? `GitHub connected for ${workspaceName}.`
			: `GitLab connected for ${workspaceName}.`,
		"info",
	)
	return true
}

export default function remoteWorkspacePrototypeGitConnectExtension(pi: ExtensionAPI): void {
	if (!isRemoteWorkspacePrototype()) return

	pi.registerCommand(DEMO_COMMAND, {
		description: "Prototype: show the in-context GitHub/GitLab connect prompt",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			await promptConnectInContext(ctx)
		},
	})

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return
		if (prototypeGitAuth() !== "disconnected") return
		const workspaceName = workspaceNameForPrompt()
		if (!needsInContextGitConnect(workspaceName)) return
		ctx.ui.notify(
			`Git not connected (prototype). Type /${DEMO_COMMAND} to try the connect prompt.`,
			"info",
		)
	})
}
