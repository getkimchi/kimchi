import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { branchLabel, planRemoteFolder } from "../commands/git-branches.js"
import { existingWorkspaces } from "../commands/start-remote-workspace.js"
import { createQuestionForm, type Question, type QuestionFormResult } from "./questionnaire/index.js"
import type { RemoteWorkspacePresentation } from "./remote-workspace-prototype-context.js"
import { startFolder } from "./remote-workspace-prototype-folder.js"
import { repoBasename } from "./teleport/provisioning/paths.js"

export const CREATE_WORKSPACE_CHOICE = "new-workspace"
export const MAIN_PROJECT_FOLDER = "Main project folder"
export const SEPARATE_PROJECT_FOLDER = "Separate folder for this branch"

/** Questions and their chosen values, kept inspectable in tests without driving raw terminal keys. */
export function remoteSetupQuestions(
	cwd: string,
	fixedWorkspace?: RemoteWorkspacePresentation,
): {
	questions: Question[]
	finish(answers: Map<string, string>): RemoteWorkspacePresentation | typeof CREATE_WORKSPACE_CHOICE | undefined
} {
	const workspaces = existingWorkspaces()
	let workspace = fixedWorkspace
	if (workspaces.length === 1) {
		workspace = { workspaceName: workspaces[0].workspaceName, templateName: workspaces[0].templateName }
	}
	const questions: Question[] = []
	if (!workspace && workspaces.length > 1) {
		questions.push({
			id: "workspace",
			label: "Workspace",
			prompt: "Which workspace?",
			type: "single",
			options: [
				...workspaces.map((item) => ({
					id: item.workspaceName,
					label: item.workspaceName,
					description: `${item.templateName} · ${item.status}`,
				})),
				{ id: CREATE_WORKSPACE_CHOICE, label: "Create a new workspace" },
			],
			allowOther: false,
			required: true,
		})
	}

	const plan = startFolder() === "project" ? planRemoteFolder(cwd) : undefined
	if (plan?.kind === "repo" && plan.branches.length > 0) {
		const repoFolder = repoBasename(plan.originUrl)
		questions.push(
			{
				id: "branch",
				label: "Branch",
				prompt: "Which branch?",
				type: "single",
				options: plan.branches.map((branch) => ({ id: branch, label: branchLabel(branch, plan.current) })),
				allowOther: false,
				required: true,
			},
			{
				id: "folder",
				label: "Folder",
				prompt: "Where should Kimchi work?",
				type: "single",
				options: [
					{ id: MAIN_PROJECT_FOLDER, label: MAIN_PROJECT_FOLDER, description: `Use ~/${repoFolder}.` },
					{
						id: SEPARATE_PROJECT_FOLDER,
						label: SEPARATE_PROJECT_FOLDER,
						description: "Create a worktree; leave the main checkout alone.",
					},
				],
				allowOther: false,
				required: true,
			},
		)
		return {
			questions,
			finish(answers) {
				if (workspace === undefined) {
					const name = answers.get("workspace")
					if (name === CREATE_WORKSPACE_CHOICE) return CREATE_WORKSPACE_CHOICE
					const picked = workspaces.find((item) => item.workspaceName === name)
					if (!picked) return undefined
					workspace = { workspaceName: picked.workspaceName, templateName: picked.templateName }
				}
				const branch = plan.branches.find((name) => name === answers.get("branch"))
				const folder = answers.get("folder")
				if (!branch || (folder !== MAIN_PROJECT_FOLDER && folder !== SEPARATE_PROJECT_FOLDER)) return undefined
				return {
					...workspace,
					branch,
					repoFolder,
					...(folder === SEPARATE_PROJECT_FOLDER ? { worktree: true } : {}),
				}
			},
		}
	}

	const start =
		startFolder() === "home"
			? ({ startsInHome: true, homeReason: "setting" } as const)
			: plan?.kind === "home"
				? ({ startsInHome: true, homeReason: plan.reason } as const)
				: plan?.kind === "repo"
					? { repoFolder: repoBasename(plan.originUrl) }
					: { emptyFolder: plan?.kind === "empty" ? plan.folder : "" }
	return {
		questions,
		finish(answers) {
			if (workspace === undefined) {
				const name = answers.get("workspace")
				if (name === CREATE_WORKSPACE_CHOICE) return CREATE_WORKSPACE_CHOICE
				const picked = workspaces.find((item) => item.workspaceName === name)
				if (!picked) return undefined
				workspace = { workspaceName: picked.workspaceName, templateName: picked.templateName }
			}
			return { ...workspace, ...start }
		},
	}
}

/** One compact form, instead of separate dialogs for workspace, branch, and worktree. */
export async function askRemoteSetup(
	ctx: ExtensionContext,
	fixedWorkspace?: RemoteWorkspacePresentation,
): Promise<RemoteWorkspacePresentation | typeof CREATE_WORKSPACE_CHOICE | undefined> {
	const { questions, finish } = remoteSetupQuestions(ctx.cwd, fixedWorkspace)
	if (questions.length === 0) return finish(new Map())
	const result = await ctx.ui.custom<QuestionFormResult>((tui, theme, _kb, done) =>
		createQuestionForm(
			tui,
			theme,
			questions,
			{
				title: "Start a remote session",
				description: "Nothing is copied from your computer.",
			},
			done,
		),
	)
	if (result.cancelled) return undefined
	return finish(new Map(result.answers.map((answer) => [answer.id, answer.value])))
}
