import { isCancel, note, select } from "@clack/prompts"
import { accountWorkspaces } from "../extensions/remote-workspace-prototype-account.js"
import { setRemoteWorkspacePresentation } from "../extensions/remote-workspace-prototype-context.js"
import { rememberLastWorkspace, saveStartLocation } from "../extensions/remote-workspace-prototype-preferences.js"
import { branchLabel, listLocalBranches } from "./git-branches.js"
import { runNewWorkspace } from "./new-workspace.js"

export const EXISTING_WORKSPACES = [
	{ workspaceName: "storefront-redesign", templateName: "team-frontend", status: "active" },
	{ workspaceName: "billing-webhooks", templateName: "team-backend", status: "suspended · resumes when opened" },
] as const

/** The one workspace of a user who just came back from creating their first one in the console. */
export const JUST_CREATED_WORKSPACE = {
	workspaceName: "my-first-workspace",
	templateName: "starter",
	status: "active · just created",
} as const

type MockWorkspace = (typeof EXISTING_WORKSPACES)[number] | typeof JUST_CREATED_WORKSPACE

/** Workspaces the (mock) account currently has; empty when the user is new to Remote Workspaces. */
export function existingWorkspaces(): readonly MockWorkspace[] {
	const state = accountWorkspaces()
	if (state === "none") return []
	return state === "created" ? [JUST_CREATED_WORKSPACE] : EXISTING_WORKSPACES
}

export interface StartRemoteWorkspacePromptDependencies {
	chooseWorkspace(): Promise<number | "new" | symbol>
	/** Pick which local branch the Remote session starts from. Only asked when the folder has branches. */
	chooseBranch?(branches: string[], current: string | undefined): Promise<string | symbol>
}

async function chooseBranch(branches: string[], current: string | undefined): Promise<string | symbol> {
	return select<string>({
		message: "Which branch should this Remote session start from?",
		options: branches.map((branch) => ({
			value: branch,
			label: branchLabel(branch, current),
		})),
		initialValue: current ?? branches[0],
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
 * Reuse an existing workspace or send the user to the console to create one, then (if the folder has
 * git branches) ask which branch to start from, before main() starts a session.
 */
export async function runStartRemoteWorkspacePrototype(
	cwd: string,
	deps: StartRemoteWorkspacePromptDependencies,
): Promise<number | undefined> {
	const workspaces = existingWorkspaces()
	// New to Remote Workspaces: nothing to reuse, so go straight to console setup.
	if (workspaces.length === 0) return runNewWorkspace(cwd)

	let workspace: MockWorkspace | undefined
	if (accountWorkspaces() === "created") {
		// Back from the console with exactly one new workspace: no list to choose from.
		workspace = workspaces[0]
		note(`Found your new workspace: ${workspace?.workspaceName}.`, "Welcome back")
	} else {
		const selection = await deps.chooseWorkspace()
		if (isCancel(selection)) return 130
		if (selection === "new") return runNewWorkspace(cwd)
		if (typeof selection !== "number") return 130
		workspace = workspaces[selection]
	}
	if (!workspace) return 130

	const target = { workspaceName: workspace.workspaceName, templateName: workspace.templateName }
	let branch: string | undefined
	const { branches, current } = listLocalBranches(cwd)
	if (branches.length > 0) {
		const picked = await (deps.chooseBranch ?? chooseBranch)(branches, current)
		if (isCancel(picked) || typeof picked !== "string") return 130
		branch = picked
	}

	setRemoteWorkspacePresentation(branch ? { ...target, branch } : target)
	saveStartLocation("remote")
	// Remember only the workspace: the branch is chosen per session and must not leak into the saved default.
	rememberLastWorkspace(target)
	return undefined
}

export function runStartRemoteWorkspace(cwd: string): Promise<number | undefined> {
	return runStartRemoteWorkspacePrototype(cwd, { chooseWorkspace })
}
