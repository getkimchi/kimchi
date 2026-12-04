import { note } from "@clack/prompts"
import { CREATE_WORKSPACE_CHOICE } from "../extensions/remote-start-questionnaire.js"
import { accountWorkspaces } from "../extensions/remote-workspace-prototype-account.js"
import {
	type RemoteWorkspacePresentation,
	setRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"
import { rememberLastWorkspace, saveStartLocation } from "../extensions/remote-workspace-prototype-preferences.js"
import { runNewWorkspace } from "./new-workspace.js"
import { askRemoteSetupBeforeSession } from "./remote-start-terminal-questionnaire.js"

/** The expected case: the user has exactly one workspace, and every flow just uses it. */
export const SINGLE_WORKSPACE = {
	workspaceName: "storefront-redesign",
	templateName: "team-frontend",
	status: "active",
} as const

/** Only for the `many` persona, where choosing between workspaces is a real question. */
export const EXISTING_WORKSPACES = [
	SINGLE_WORKSPACE,
	{ workspaceName: "billing-webhooks", templateName: "team-backend", status: "suspended · resumes when opened" },
] as const

type MockWorkspace = (typeof EXISTING_WORKSPACES)[number]

/** Workspaces the (mock) account currently has; empty when the user is new to Remote Workspaces. */
export function existingWorkspaces(): readonly MockWorkspace[] {
	const state = accountWorkspaces()
	if (state === "none") return []
	return state === "one" ? [SINGLE_WORKSPACE] : EXISTING_WORKSPACES
}

/** The workspace to use without asking, when there is exactly one. */
export function soleWorkspace(): MockWorkspace | undefined {
	const workspaces = existingWorkspaces()
	return workspaces.length === 1 ? workspaces[0] : undefined
}

export interface StartRemoteWorkspacePromptDependencies {
	/** Inject the shared tabbed questionnaire in tests/flow hosts; defaults to the real terminal form. */
	chooseSetup?: typeof askRemoteSetupBeforeSession
}

export function availableWorkspace(name: string): boolean {
	return existingWorkspaces().some((workspace) => workspace.workspaceName === name)
}

/**
 * Use the user's workspace (the only one, or chosen when there are several) or send them to the console to
 * create one, then decide what the session starts from: a git folder with an origin gets that repo (the user picks
 * the branch), anything else starts in the workspace's home folder with a clear message. Runs before main() starts a session.
 */
export async function runStartRemoteWorkspacePrototype(
	cwd: string,
	deps: StartRemoteWorkspacePromptDependencies,
): Promise<number | undefined> {
	const workspaces = existingWorkspaces()
	// New to Remote Workspaces: nothing to reuse, so go straight to console setup.
	if (workspaces.length === 0) return runNewWorkspace(cwd)

	const sole = soleWorkspace()
	if (sole) {
		// One workspace: nothing to choose, so say which one is being used and move on.
		note(`Using your workspace: ${sole.workspaceName}.`, "Remote Workspace")
	}
	const presentation = await (deps.chooseSetup ?? askRemoteSetupBeforeSession)(cwd)
	if (presentation === undefined) return 130
	if (presentation === CREATE_WORKSPACE_CHOICE) return runNewWorkspace(cwd)

	setRemoteWorkspacePresentation(presentation)
	saveStartLocation("remote")
	// Remember only the workspace: the branch is chosen per session and must not leak into the saved default.
	rememberLastWorkspace({
		workspaceName: presentation.workspaceName,
		templateName: presentation.templateName,
	})
	return undefined
}

/** Remote and a workspace are remembered: the same branch/worktree questionnaire, with that workspace fixed. */
export async function startInRememberedWorkspace(
	cwd: string,
	workspace: { workspaceName: string; templateName: string },
): Promise<number | undefined> {
	const presentation = await askRemoteSetupBeforeSession(cwd, workspace)
	if (!presentation || presentation === CREATE_WORKSPACE_CHOICE) return 130
	setRemoteWorkspacePresentation(presentation)
	return undefined
}

export function runStartRemoteWorkspace(cwd: string): Promise<number | undefined> {
	return runStartRemoteWorkspacePrototype(cwd, {})
}
