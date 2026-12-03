import { isCancel, note, select } from "@clack/prompts"
import { accountWorkspaces } from "../extensions/remote-workspace-prototype-account.js"
import {
	type RemoteWorkspacePresentation,
	setRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"
import { rememberLastWorkspace, saveStartLocation } from "../extensions/remote-workspace-prototype-preferences.js"
import { branchLabel, homeFolderMessage, planRemoteFolder } from "./git-branches.js"
import { runNewWorkspace } from "./new-workspace.js"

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
	const plan = planRemoteFolder(cwd)
	let presentation: RemoteWorkspacePresentation
	if (plan.kind === "repo") {
		// Git + origin: that repository is cloned on the workspace; the user picks the branch to start on.
		presentation = target
		if (plan.branches.length > 0) {
			const picked = await (deps.chooseBranch ?? chooseBranch)(plan.branches, plan.current)
			if (isCancel(picked) || typeof picked !== "string") return 130
			presentation = { ...target, branch: picked }
		}
	} else {
		// Anything else: nothing is copied, and the session starts in the workspace's home folder.
		note(homeFolderMessage(plan.reason), "Starting in the workspace's home folder")
		presentation = { ...target, startsInHome: true }
	}

	setRemoteWorkspacePresentation(presentation)
	saveStartLocation("remote")
	// Remember only the workspace: the branch is chosen per session and must not leak into the saved default.
	rememberLastWorkspace(target)
	return undefined
}

export function runStartRemoteWorkspace(cwd: string): Promise<number | undefined> {
	return runStartRemoteWorkspacePrototype(cwd, { chooseWorkspace })
}
