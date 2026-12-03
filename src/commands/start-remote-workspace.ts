import { isCancel, note, select } from "@clack/prompts"
import { accountWorkspaces } from "../extensions/remote-workspace-prototype-account.js"
import {
	type RemoteWorkspacePresentation,
	setRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"
import { rememberLastWorkspace, saveStartLocation } from "../extensions/remote-workspace-prototype-preferences.js"
import { runNewWorkspace } from "./new-workspace.js"
import { decideRemoteStart } from "./remote-start-decision.js"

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
	chooseWorkspace(): Promise<number | "new" | symbol>
	/** Pick one of the labelled options (branch, then worktree or main checkout). Only asked for a git folder. */
	chooseStartOption?(title: string, labels: string[]): Promise<string | symbol>
}

async function chooseStartOption(title: string, labels: string[]): Promise<string | symbol> {
	return select<string>({
		message: title,
		options: labels.map((label) => ({ value: label, label })),
		initialValue: labels[0],
	})
}

async function chooseWorkspace(): Promise<number | "new" | symbol> {
	return select<number | "new">({
		message: "Where should this new Remote Workspace session run?",
		options: [
			...existingWorkspaces().map((workspace, index) => ({
				value: index,
				label: workspace.workspaceName,
				hint: `${workspace.status} · template: ${workspace.templateName}`,
			})),
			{ value: "new", label: "+ Create new Remote Workspace", hint: "Choose a base template and name it" },
		],
		initialValue: 0,
	})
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

	let workspace: MockWorkspace | undefined = soleWorkspace()
	if (workspace) {
		// One workspace: nothing to choose, so say which one is being used and move on.
		note(`Using your workspace: ${workspace.workspaceName}.`, "Remote Workspace")
	} else {
		const selection = await deps.chooseWorkspace()
		if (isCancel(selection)) return 130
		if (selection === "new") return runNewWorkspace(cwd)
		if (typeof selection !== "number") return 130
		workspace = workspaces[selection]
	}
	if (!workspace) return 130

	const target = { workspaceName: workspace.workspaceName, templateName: workspace.templateName }
	const start = await decideRemoteStart(cwd, {
		say: (message, title) => note(message, title),
		pick: async (title, labels) => {
			const picked = await (deps.chooseStartOption ?? chooseStartOption)(title, labels)
			return isCancel(picked) || typeof picked !== "string" ? undefined : picked
		},
	})
	if (!start) return 130
	const presentation: RemoteWorkspacePresentation = { ...target, ...start }

	setRemoteWorkspacePresentation(presentation)
	saveStartLocation("remote")
	// Remember only the workspace: the branch is chosen per session and must not leak into the saved default.
	rememberLastWorkspace(target)
	return undefined
}

/** Remote and a workspace are remembered: apply the folder rule with pre-session prompts (the scripted flows). */
export async function startInRememberedWorkspace(
	cwd: string,
	workspace: { workspaceName: string; templateName: string },
): Promise<number | undefined> {
	const start = await decideRemoteStart(cwd, {
		say: (message, title) => note(message, title),
		pick: async (title, labels) => {
			const picked = await chooseStartOption(title, labels)
			return isCancel(picked) || typeof picked !== "string" ? undefined : picked
		},
	})
	if (!start) return 130
	setRemoteWorkspacePresentation({
		workspaceName: workspace.workspaceName,
		templateName: workspace.templateName,
		...start,
	})
	return undefined
}

export function runStartRemoteWorkspace(cwd: string): Promise<number | undefined> {
	return runStartRemoteWorkspacePrototype(cwd, { chooseWorkspace })
}
