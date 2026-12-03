import { displayBranch } from "../extensions/remote-workspace-prototype-context.js"
import { startFolder } from "../extensions/remote-workspace-prototype-folder.js"
import { repoBasename } from "../extensions/teleport/provisioning/paths.js"
import {
	branchFromLabel,
	branchLabel,
	emptyFolderLabel,
	emptyFolderMessage,
	homeFolderMessage,
	planRemoteFolder,
	WORKSPACE_HOME_FOLDER,
} from "./git-branches.js"

/** The two ways a branch can be made available on the workspace. */
export type CheckoutMode = "main" | "worktree"

/** What the session starts in, decided once from the folder and the start-folder setting. */
export interface RemoteStart {
	/** Not a git folder: the session starts in an empty folder named after the local one. */
	emptyFolder?: string
	startsInHome?: boolean
	homeReason?: "no-origin" | "setting"
	branch?: string
	repoFolder?: string
	worktree?: boolean
}

/** Questions the decision may ask. Startup answers them with prompts before the TUI, the session with TUI selects. */
export interface RemoteStartQuestions {
	/** Tell the user something (the home-folder message). */
	say(message: string, title: string): void
	/** Pick one of `labels`. Resolves undefined when the user backs out. */
	pick(title: string, labels: string[]): Promise<string | undefined>
}

export const HOME_MODE_MESSAGE = `Remote sessions are set to start in the workspace's home folder (${WORKSPACE_HOME_FOLDER}). Nothing from your computer is copied.`

const MAIN_CHECKOUT = "Use the main checkout"
const NEW_WORKTREE = "Create a worktree for this branch"

/**
 * One line explaining a home-folder start, for the session's announcement. A session shows one status line
 * at a time (a second one replaces the first), so the reason has to be part of the announcement itself.
 */
export function homeFolderReason(reason: "no-origin" | "setting" | undefined): string {
	switch (reason) {
		case "no-origin":
			return "This git folder has no remote (origin), so nothing is copied from your computer."
		case "setting":
			return "Remote sessions are set to start in the home folder, so nothing is copied from your computer."
		default:
			return "Nothing is copied from your computer."
	}
}

/** One line explaining an empty-folder start, for the session's announcement (same one-line rule). */
export function emptyFolderReason(): string {
	return "This isn't a git folder, so nothing is copied from your computer."
}

/**
 * Folder where a worktree for `branch` lives next to the main checkout, e.g. "shop-feature-checkout".
 * Built from the branch name as the user sees it (a repo's `master` is shown as `main`), so the folder in
 * the header never disagrees with the branch in the announcement.
 */
export function worktreeFolder(repoFolder: string, branch: string): string {
	return `${repoFolder}-${displayBranch(branch)
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")}`
}

/** What the header shows as the session's folder: the home folder, the empty folder a non-git
 * folder starts in, or the project folder under it. */
export function startFolderLabel(start: RemoteStart): string {
	if (start.emptyFolder) return emptyFolderLabel(start.emptyFolder)
	if (start.startsInHome || !start.repoFolder) return WORKSPACE_HOME_FOLDER
	const folder = start.worktree && start.branch ? worktreeFolder(start.repoFolder, start.branch) : start.repoFolder
	return `${WORKSPACE_HOME_FOLDER}/${folder}`
}

/**
 * The rule, in one place, for every way into a Remote session:
 * - "home" start-folder setting: the workspace's home folder, no questions.
 * - git folder with an origin: clone that repo, ask the branch, then worktree or main checkout.
 * - not a git folder: nothing is copied; say so; start in an empty folder named after the local folder.
 * - git folder without an origin: nothing is copied; say so; start in the home folder.
 * Returns undefined when the user backs out of a question, so nothing starts.
 */
export async function decideRemoteStart(cwd: string, ask: RemoteStartQuestions): Promise<RemoteStart | undefined> {
	if (startFolder() === "home") {
		ask.say(HOME_MODE_MESSAGE, "Starting in the workspace's home folder")
		return { startsInHome: true, homeReason: "setting" }
	}

	const plan = planRemoteFolder(cwd)
	if (plan.kind === "empty") {
		ask.say(emptyFolderMessage(plan.folder), "Starting in an empty folder")
		return { emptyFolder: plan.folder }
	}
	if (plan.kind === "home") {
		ask.say(homeFolderMessage(), "Starting in the workspace's home folder")
		return { startsInHome: true, homeReason: plan.reason }
	}

	const repoFolder = repoBasename(plan.originUrl)
	if (plan.branches.length === 0) return { repoFolder }

	const labels = plan.branches.map((branch) => branchLabel(branch, plan.current))
	const pickedLabel = await ask.pick("Which branch should this Remote session start from?", labels)
	if (pickedLabel === undefined) return undefined
	const branch = branchFromLabel(pickedLabel, plan.branches, plan.current)
	if (!branch) return undefined

	const folder = `${WORKSPACE_HOME_FOLDER}/${repoFolder}`
	const mode = await ask.pick(
		`How should ${branchLabel(branch, undefined)} be set up?\n${folder} is the main checkout. A worktree is a separate folder for this branch, so other work in ${folder} is not disturbed.`,
		[MAIN_CHECKOUT, NEW_WORKTREE],
	)
	if (mode === undefined) return undefined
	return { branch, repoFolder, ...(mode === NEW_WORKTREE ? { worktree: true } : {}) }
}
