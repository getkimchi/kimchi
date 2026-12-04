import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { branchLabel, planRemoteFolder } from "../commands/git-branches.js"
import { existingWorkspaces } from "../commands/start-remote-workspace.js"
import { createQuestionForm, type Question, type QuestionFormResult } from "./questionnaire/index.js"
import type { RemoteWorkspacePresentation } from "./remote-workspace-prototype-context.js"
import { startFolder } from "./remote-workspace-prototype-folder.js"
import { repoBasename } from "./teleport/provisioning/paths.js"

export const CREATE_WORKSPACE_CHOICE = "new-workspace"
export const CREATE_WORKTREE = "yes"
export const USE_MAIN_CHECKOUT = "no"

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
				id: "worktree",
				label: "Worktree",
				prompt: "Create a worktree for this branch?",
				type: "single",
				options: [
					{
						id: CREATE_WORKTREE,
						label: "Create a worktree",
						description: "A separate checkout; leave the main checkout alone.",
					},
					{ id: USE_MAIN_CHECKOUT, label: "Use the main checkout", description: `Work in ~/${repoFolder}.` },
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
				const worktree = answers.get("worktree")
				if (!branch || (worktree !== CREATE_WORKTREE && worktree !== USE_MAIN_CHECKOUT)) return undefined
				return {
					...workspace,
					branch,
					repoFolder,
					...(worktree === CREATE_WORKTREE ? { worktree: true } : {}),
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

/** The only parts of the extension context this prompt needs (also available before AgentSession starts). */
export interface RemoteSetupContext {
	cwd: string
	ui: Pick<ExtensionUIContext, "custom">
}

/** Local / Remote uses the same component as a new Remote session, but only the one question it needs. */
export function startLocationQuestion(hasWorkspace: boolean): Question {
	return {
		id: "location",
		label: "Location",
		prompt: "Local or remote?",
		type: "single",
		options: [
			{ id: "local", label: "Local", description: "Use tools and approvals on this computer." },
			{
				id: "remote",
				label: "Remote Workspace",
				description: hasWorkspace
					? "An isolated cloud VM that keeps working when you close your laptop."
					: "You don't have a workspace yet — create one in the console first.",
			},
		],
		allowOther: false,
		required: true,
	}
}

export async function askStartLocation(ctx: RemoteSetupContext): Promise<"local" | "remote" | undefined> {
	const result = await ctx.ui.custom<QuestionFormResult>((tui, theme, _kb, done) =>
		createQuestionForm(
			tui,
			theme,
			[startLocationQuestion(existingWorkspaces().length > 0)],
			{
				title: "Start a session",
				description: "Your choice is remembered. Change it in /settings or with ctrl+e before the first message.",
			},
			done,
		),
	)
	if (result.cancelled) return undefined
	const choice = result.answers.find((answer) => answer.id === "location")?.value
	return choice === "local" || choice === "remote" ? choice : undefined
}

/** One compact form, instead of separate dialogs for workspace, branch, and worktree. */
export async function askRemoteSetup(
	ctx: RemoteSetupContext,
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
