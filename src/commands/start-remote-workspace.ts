import { isCancel, select } from "@clack/prompts"
import { accountHasWorkspaces } from "../extensions/remote-workspace-prototype-account.js"
import { setRemoteWorkspacePresentation } from "../extensions/remote-workspace-prototype-context.js"
import { rememberLastWorkspace, saveStartLocation } from "../extensions/remote-workspace-prototype-preferences.js"
import { runNewWorkspace } from "./new-workspace.js"

export const EXISTING_WORKSPACES = [
	{ workspaceName: "storefront-redesign", templateName: "team-frontend", status: "active" },
	{ workspaceName: "billing-webhooks", templateName: "team-backend", status: "suspended · resumes when opened" },
] as const

/** Workspaces the (mock) account currently has; empty when the user is new to Remote Workspaces. */
export function existingWorkspaces(): readonly (typeof EXISTING_WORKSPACES)[number][] {
	return accountHasWorkspaces() ? EXISTING_WORKSPACES : []
}

export interface StartRemoteWorkspacePromptDependencies {
	chooseWorkspace(): Promise<number | "new" | symbol>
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

/** Reuse an existing workspace or create one with template + name before main() starts a session. */
export async function runStartRemoteWorkspacePrototype(
	cwd: string,
	deps: StartRemoteWorkspacePromptDependencies,
): Promise<number | undefined> {
	// New to Remote Workspaces: nothing to reuse, so go straight to console setup.
	if (existingWorkspaces().length === 0) return runNewWorkspace(cwd)

	const selection = await deps.chooseWorkspace()
	if (isCancel(selection)) return 130
	if (selection === "new") return runNewWorkspace(cwd)
	if (typeof selection !== "number") return 130

	const workspace = existingWorkspaces()[selection]
	if (!workspace) return 130
	const target = { workspaceName: workspace.workspaceName, templateName: workspace.templateName }
	setRemoteWorkspacePresentation(target)
	saveStartLocation("remote")
	rememberLastWorkspace(target)
	return undefined
}

export function runStartRemoteWorkspace(cwd: string): Promise<number | undefined> {
	return runStartRemoteWorkspacePrototype(cwd, { chooseWorkspace })
}
