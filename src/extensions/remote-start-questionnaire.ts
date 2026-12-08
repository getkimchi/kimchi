import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { branchLabel, planRemoteFolder } from "../commands/git-branches.js"
import { existingWorkspaces } from "../commands/start-remote-workspace.js"
import { createQuestionForm, type Question, type QuestionFormResult } from "./questionnaire/index.js"
import type { RemoteWorkspacePresentation } from "./remote-workspace-prototype-context.js"
import { startFolder } from "./remote-workspace-prototype-folder.js"
import { repoBasename } from "./teleport/provisioning/paths.js"

export const CREATE_WORKSPACE_CHOICE = "new-workspace"
export const CREATE_WORKTREE = "yes"
export const USE_MAIN_CHECKOUT = "no"
export const START_IN_FOLDER = "folder"
export const START_FROM_SCRATCH = "scratch"

/** Short owner/repo (or folder) label from an origin URL, for “repo detected” copy. */
export function repoDetectedLabel(originUrl: string): string {
	try {
		const parsed = new URL(originUrl)
		const parts = parsed.pathname.replace(/\.git$/, "").split("/").filter(Boolean)
		if (parts.length >= 2) return `${parts.at(-2)}/${parts.at(-1)}`
		if (parts.length === 1) return parts[0]!
	} catch {
		// SSH-style: git@github.com:acme/shop.git
		const ssh = originUrl.match(/:([^/]+\/[^/]+?)(?:\.git)?$/)
		if (ssh?.[1]) return ssh[1]
	}
	return repoBasename(originUrl)
}

/** True when Remote would clone this folder (project mode + git with origin + branches). */
export function offersStartModeChoice(cwd: string): boolean {
	if (startFolder() !== "project") return false
	const plan = planRemoteFolder(cwd)
	return plan.kind === "repo" && plan.branches.length > 0
}

/**
 * First Remote-start question when the current folder can be cloned: stay with this folder
 * (repo detected → branch / worktree next) or start from scratch in the workspace home.
 */
export function startModeQuestion(cwd: string): Question | undefined {
	if (!offersStartModeChoice(cwd)) return undefined
	const plan = planRemoteFolder(cwd)
	if (plan.kind !== "repo") return undefined
	const repoLabel = repoDetectedLabel(plan.originUrl)
	return {
		id: "startMode",
		label: "Start",
		prompt: "Where should this Remote session start?",
		type: "single",
		options: [
			{
				id: START_IN_FOLDER,
				label: "Current folder",
				description: `Repo detected: ${repoLabel}. Clone it on the workspace and choose a branch.`,
			},
			{
				id: START_FROM_SCRATCH,
				label: "From scratch",
				description: "Empty home folder (~/sandbox). Nothing is cloned.",
			},
		],
		allowOther: false,
		required: false,
	}
}

/** Form subtitle for the remote-setup questionnaire. */
export function remoteSetupDescription(cwd: string): string {
	const plan = startFolder() === "project" ? planRemoteFolder(cwd) : undefined
	if (plan?.kind === "repo") {
		return `Repo detected: ${repoDetectedLabel(plan.originUrl)}. Nothing is copied from your computer — it will be cloned on the workspace.`
	}
	return "Nothing is copied from your computer."
}

/** Questions and their chosen values, kept inspectable in tests without driving raw terminal keys. */
export function remoteSetupQuestions(
	cwd: string,
	fixedWorkspace?: RemoteWorkspacePresentation,
	skipBranchAndWorktree = false,
): {
	questions: Question[]
	finish(answers: Map<string, string>): RemoteWorkspacePresentation | typeof CREATE_WORKSPACE_CHOICE | undefined
} {
	const workspaces = existingWorkspaces()
	// An explicit fixed workspace (first-time setup, remembered default) wins over the sole mock entry.
	let workspace =
		fixedWorkspace ??
		(workspaces.length === 1
			? { workspaceName: workspaces[0].workspaceName, templateName: workspaces[0].templateName }
			: undefined)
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
		const repoLabel = repoDetectedLabel(plan.originUrl)
		if (!skipBranchAndWorktree) questions.push(
			{
				id: "branch",
				label: "Branch",
				prompt: `Which branch of ${repoLabel}?`,
				type: "single",
				options: plan.branches.map((branch) => ({ id: branch, label: branchLabel(branch, plan.current) })),
				allowOther: false,
				// Default to the current branch. Only expand to change it; no answer is required to start.
				required: false,
			},
			{
				id: "worktree",
				label: "Worktree",
				prompt: "Create a worktree for this branch?",
				type: "multi",
				options: [
					{
						id: CREATE_WORKTREE,
						label: "Create a worktree",
						description: "Separate checkout from the main workspace.",
					},
				],
				allowOther: false,
				// Unchecked by default. An optional multi-choice question is a native checkbox.
				required: false,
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
				const branch = plan.branches.find((name) => name === answers.get("branch")) ?? plan.current ?? plan.branches[0]
				if (!branch) return undefined
				return {
					...workspace,
					branch,
					repoFolder,
					...(answers.get("worktree") === CREATE_WORKTREE ? { worktree: true } : {}),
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
export function startLocationQuestion(): Question {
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
				description: "An isolated cloud VM that keeps working when you close your laptop.",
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
			[startLocationQuestion()],
			{
				title: "Start a Kimchi session",
				description: "Your choice is remembered. Change it in /settings or with ctrl+e before the first message.",
			},
			done,
		),
	)
	if (result.cancelled) return undefined
	const choice = result.answers.find((answer) => answer.id === "location")?.value
	return choice === "local" || choice === "remote" ? choice : undefined
}

function resolveFixedWorkspace(
	fixedWorkspace?: RemoteWorkspacePresentation,
): Pick<RemoteWorkspacePresentation, "workspaceName" | "templateName"> | undefined {
	if (fixedWorkspace) {
		return { workspaceName: fixedWorkspace.workspaceName, templateName: fixedWorkspace.templateName }
	}
	const workspaces = existingWorkspaces()
	if (workspaces.length === 1) {
		return { workspaceName: workspaces[0].workspaceName, templateName: workspaces[0].templateName }
	}
	return undefined
}

export interface AskRemoteSetupOptions {
	/** Skip branch/worktree questions for the default path, but use the same current-branch / main-checkout defaults. */
	skipBranchAndWorktree?: boolean
	/**
	 * Ask Current folder vs From scratch first. Only for in-session `/remote-start` / ctrl+e from Local —
	 * not for an initial Remote start (`kimchi --remote`, remembered Remote, first-workspace handoff).
	 */
	offerStartMode?: boolean
}

/** One compact form, instead of separate dialogs for workspace, branch, and worktree. */
export async function askRemoteSetup(
	ctx: RemoteSetupContext,
	fixedWorkspace?: RemoteWorkspacePresentation,
	options: AskRemoteSetupOptions = {},
): Promise<RemoteWorkspacePresentation | typeof CREATE_WORKSPACE_CHOICE | undefined> {
	const modeQuestion =
		options.offerStartMode && !options.skipBranchAndWorktree ? startModeQuestion(ctx.cwd) : undefined
	if (modeQuestion) {
		const modeResult = await ctx.ui.custom<QuestionFormResult>((tui, theme, _kb, done) =>
			createQuestionForm(
				tui,
				theme,
				[modeQuestion],
				{
					title: "Start a Kimchi remote session",
					description: remoteSetupDescription(ctx.cwd),
				},
				done,
			),
		)
		if (modeResult.cancelled) return undefined
		const mode = modeResult.answers.find((answer) => answer.id === "startMode")?.value
		if (mode === START_FROM_SCRATCH) {
			const workspace = resolveFixedWorkspace(fixedWorkspace)
			if (!workspace) return undefined
			return { ...workspace, startsInHome: true, homeReason: "scratch" }
		}
		if (mode !== undefined && mode !== START_IN_FOLDER) return undefined
	}

	const { questions, finish } = remoteSetupQuestions(ctx.cwd, fixedWorkspace, options.skipBranchAndWorktree === true)
	if (questions.length === 0) return finish(new Map())
	const result = await ctx.ui.custom<QuestionFormResult>((tui, theme, _kb, done) =>
		createQuestionForm(
			tui,
			theme,
			questions,
			{
				title: "Start a Kimchi remote session",
				description: remoteSetupDescription(ctx.cwd),
			},
			done,
		),
	)
	if (result.cancelled) return undefined
	return finish(new Map(result.answers.map((answer) => [answer.id, answer.value])))
}
