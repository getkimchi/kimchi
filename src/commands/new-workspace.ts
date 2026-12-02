import { basename } from "node:path"
import { isCancel, log, select, text } from "@clack/prompts"
import { setRemoteWorkspacePresentation } from "../extensions/remote-workspace-prototype-context.js"

type TemplateName = "team-frontend" | "team-backend"

const TEMPLATES = [
	{
		value: "team-frontend",
		label: "team-frontend",
		hint: "4 vCPU · 8 GB RAM · 40 GB · node@22, pnpm, jq, tmux",
	},
	{
		value: "team-backend",
		label: "team-backend",
		hint: "2 vCPU · 4 GB RAM · 20 GB · go@1.25, git, jq, tmux",
	},
] as const

export interface NewWorkspacePromptDependencies {
	chooseTemplate(): Promise<TemplateName | symbol>
	nameWorkspace(defaultName: string): Promise<string | symbol>
}

async function chooseTemplate(): Promise<TemplateName | symbol> {
	return select<TemplateName>({
		message: "Choose a base template for the new Remote Workspace:",
		options: TEMPLATES.map((template) => ({ ...template })),
		initialValue: "team-frontend",
	})
}

export function validateWorkspaceName(name: string | undefined): string | Error | undefined {
	if (!name?.trim()) return new Error("Enter a name for this Remote Workspace.")
	return undefined
}

/** Select a template, then name the new workspace before a harness session exists. */
export async function runNewWorkspacePrototype(
	cwd: string,
	deps: NewWorkspacePromptDependencies,
): Promise<number | undefined> {
	const template = await deps.chooseTemplate()
	if (isCancel(template) || typeof template !== "string") return 130

	const defaultName = basename(cwd) || "kimchi"
	const name = await deps.nameWorkspace(defaultName)
	if (isCancel(name) || typeof name !== "string" || !name.trim()) return 130

	setRemoteWorkspacePresentation({ workspaceName: name.trim(), templateName: template })
	log.info(`Configured ${name.trim()} from ${template} (UX preview).`)
	return undefined
}

const DEFAULT_DEPENDENCIES: NewWorkspacePromptDependencies = {
	chooseTemplate,
	nameWorkspace: (defaultName) =>
		text({ message: "Name this Remote Workspace:", initialValue: defaultName, validate: validateWorkspaceName }),
}

export function runNewWorkspace(cwd: string): Promise<number | undefined> {
	return runNewWorkspacePrototype(cwd, DEFAULT_DEPENDENCIES)
}
