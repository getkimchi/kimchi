import { note } from "@clack/prompts"
import { CREATE_WORKSPACE_CHOICE, remoteSetupQuestions } from "../extensions/remote-start-questionnaire.js"
import { accountWorkspaces } from "../extensions/remote-workspace-prototype-account.js"
import {
	type RemoteWorkspacePresentation,
	setRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"
import {
	readWorkspacePreferences,
	rememberLastWorkspace,
	saveStartLocation,
	type WorkspacePreferences,
} from "../extensions/remote-workspace-prototype-preferences.js"
import { runNewWorkspace } from "./new-workspace.js"
import { askRemoteSetupBeforeSession } from "./remote-start-terminal-questionnaire.js"

/** The expected case: the user has exactly one workspace, and every flow just uses it. */
export const SINGLE_WORKSPACE = {
	workspaceName: "storefront-redesign",
	templateName: "team-frontend",
	status: "active",
} as const

/** Second mock workspace when the account is set to `many`. */
export const SECOND_WORKSPACE = {
	workspaceName: "payments-api",
	templateName: "team-backend",
	status: "active",
} as const

export const ALL_MOCK_WORKSPACES = [SINGLE_WORKSPACE, SECOND_WORKSPACE] as const

type MockWorkspace = (typeof ALL_MOCK_WORKSPACES)[number]

/** Workspaces the (mock) account currently has; empty when the user is new to Remote Workspaces. */
export function existingWorkspaces(): readonly MockWorkspace[] {
	const account = accountWorkspaces()
	if (account === "none") return []
	if (account === "many") return ALL_MOCK_WORKSPACES
	return [SINGLE_WORKSPACE]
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
 * Use the user's workspace (exactly one, when they have any) or send them to the console to create one, then
 * decide what the session starts from: a git folder with an origin gets that repo (the user picks the branch),
 * anything else starts in the workspace's home folder with a clear message. Runs before main() starts a session.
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

/** Remote and a workspace are remembered: the same branch questionnaire, with that workspace fixed. */
export async function startInRememberedWorkspace(
	cwd: string,
	workspace: { workspaceName: string; templateName: string },
): Promise<number | undefined> {
	const presentation = await askRemoteSetupBeforeSession(cwd, workspace)
	if (!presentation || presentation === CREATE_WORKSPACE_CHOICE) return 130
	setRemoteWorkspacePresentation(presentation)
	return undefined
}

/**
 * Resolve the default Remote workspace: pinned/remembered default if it still
 * exists, otherwise the sole workspace on the account.
 */
export function resolveDefaultRemoteWorkspace(
	preferences: WorkspacePreferences = readWorkspacePreferences(),
): { workspaceName: string; templateName: string } | undefined {
	const preferred = preferences.defaultWorkspace
	if (preferred && availableWorkspace(preferred.workspaceName)) {
		return { workspaceName: preferred.workspaceName, templateName: preferred.templateName }
	}
	const sole = soleWorkspace()
	return sole ? { workspaceName: sole.workspaceName, templateName: sole.templateName } : undefined
}

/**
 * Start immediately in the default workspace with the current branch — no questionnaire.
 * Falls back to create/choose when there is no usable default.
 */
export async function startRemoteSessionImmediately(
	cwd: string,
	preferences: WorkspacePreferences = readWorkspacePreferences(),
): Promise<number | undefined> {
	const workspaces = existingWorkspaces()
	if (workspaces.length === 0) return runNewWorkspace(cwd)

	const workspace = resolveDefaultRemoteWorkspace(preferences)
	if (!workspace) {
		// Several workspaces and nothing remembered — need an explicit pick.
		return runStartRemoteWorkspacePrototype(cwd, {})
	}

	const presentation = remoteSetupQuestions(cwd, workspace, true).finish(new Map())
	if (!presentation || presentation === CREATE_WORKSPACE_CHOICE) return 130

	setRemoteWorkspacePresentation(presentation)
	saveStartLocation("remote")
	rememberLastWorkspace({
		workspaceName: presentation.workspaceName,
		templateName: presentation.templateName,
	})
	return undefined
}

export function runStartRemoteWorkspace(cwd: string): Promise<number | undefined> {
	return runStartRemoteWorkspacePrototype(cwd, {})
}
