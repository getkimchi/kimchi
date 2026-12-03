import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { Key, matchesKey } from "@earendil-works/pi-tui"
import open from "open"
import { NO_WORKSPACE_MESSAGE, newWorkspaceConsoleUrl } from "../commands/new-workspace.js"
import {
	decideRemoteStart,
	emptyFolderReason,
	homeFolderReason,
	startFolderLabel,
} from "../commands/remote-start-decision.js"
import { existingWorkspaces, soleWorkspace } from "../commands/start-remote-workspace.js"
import { IS_ACP_MODE } from "../modes/acp/state.js"
import { remoteWindowTitle } from "./remote-window-title.js"
import {
	clearRemoteWorkspacePresentation,
	displayBranch,
	isEnvironmentSwitchOpen,
	onRemoteWorkspacePresentationChange,
	type RemoteWorkspacePresentation,
	readRemoteWorkspacePresentation,
	type StartupChoice,
	setEnvironmentSwitchOpen,
	setRemoteWorkspacePresentation,
	takeRemoteWorkspaceAnnouncement,
	takeStartupChoice,
} from "./remote-workspace-prototype-context.js"
import { rememberLastWorkspace, saveStartLocation } from "./remote-workspace-prototype-preferences.js"

export interface RemoteCommandDependencies {
	openConsole(url: string): Promise<unknown>
}

/** ctrl+e: change environment. The editor's own "end of line" is also ctrl+e (the end key still works). */
export const SWITCH_ENVIRONMENT_SHORTCUT = "ctrl+e"

const CREATE_OPTION = "+ Create new Remote Workspace"
const OPEN_IN_BROWSER = "Open the console in my browser"
const NOT_NOW = "Not now"

const DEFAULT_DEPS: RemoteCommandDependencies = { openConsole: (url) => open(url) }

/** Always asks first: nothing opens a browser without an explicit choice. */
async function handOffToConsole(ctx: ExtensionContext, deps: RemoteCommandDependencies): Promise<void> {
	const url = newWorkspaceConsoleUrl()
	const choice = await ctx.ui.select(`Create your workspace in the console?\n${url}`, [OPEN_IN_BROWSER, NOT_NOW])
	if (choice !== OPEN_IN_BROWSER) return
	await deps.openConsole(url)
	ctx.ui.notify(
		`Opened the console: ${url}\nCreate your workspace there, then come back and run /remote (or ctrl+e) to start a session in it.`,
		"info",
	)
}

/** The shared start decision, with this session's UI as the way to ask. */
function decideStart(ctx: ExtensionContext) {
	return decideRemoteStart(ctx.cwd, {
		// No separate notice: a session shows one status line at a time, so the explanation for a home-folder
		// start is part of the announcement (describeRemoteStart) and would only be overwritten here.
		say: () => {},
		pick: (title, labels) => ctx.ui.select(title, labels),
	})
}

/**
 * Shared by `/remote` and ctrl+e. No workspace -> console (confirmed first). Exactly one workspace -> used
 * directly, no chooser. Several -> pick one. Then the shared start decision: git + origin -> branch, then worktree
 * or main checkout; anything else (or the "home" setting) -> the workspace's home folder.
 * Returns undefined when nothing should start.
 */
async function chooseRemoteTarget(
	ctx: ExtensionContext,
	deps: RemoteCommandDependencies,
): Promise<RemoteWorkspacePresentation | undefined> {
	const workspaces = existingWorkspaces()

	if (workspaces.length === 0) {
		ctx.ui.notify(NO_WORKSPACE_MESSAGE.replace("\n", " "), "info")
		await handOffToConsole(ctx, deps)
		return undefined
	}

	let workspace: (typeof workspaces)[number] | undefined = soleWorkspace()
	if (workspace) {
		ctx.ui.notify(`Using your workspace: ${workspace.workspaceName}.`, "info")
	} else {
		const labels = workspaces.map((item) => `${item.workspaceName} · ${item.status} · template: ${item.templateName}`)
		const choice = await ctx.ui.select("Where should this Remote Workspace session run?", [...labels, CREATE_OPTION])
		if (choice === undefined) return undefined
		if (choice === CREATE_OPTION) {
			await handOffToConsole(ctx, deps)
			return undefined
		}
		workspace = workspaces[labels.indexOf(choice)]
	}
	if (!workspace) return undefined

	const target: RemoteWorkspacePresentation = {
		workspaceName: workspace.workspaceName,
		templateName: workspace.templateName,
	}
	const start = await decideStart(ctx)
	if (!start) return undefined
	return { ...target, ...start }
}

function remember(target: RemoteWorkspacePresentation): void {
	saveStartLocation("remote")
	// The branch is per-session and must not leak into the saved default.
	rememberLastWorkspace({ workspaceName: target.workspaceName, templateName: target.templateName })
}

export function describeRemoteStart(target: RemoteWorkspacePresentation): string {
	const folder = startFolderLabel(target)
	const prototype = "(Prototype: no VM was created.)"
	const head = `Remote Workspace session started in ${target.workspaceName}`
	if (target.emptyFolder) {
		// The reason ends in a full stop already, so it follows the folder directly.
		return `${head} in an empty folder (${folder}). ${emptyFolderReason()} ${prototype}`
	}
	if (target.startsInHome) {
		// The reason ends in a full stop already, so it follows the folder directly.
		return `${head} in its home folder (${folder}). ${homeFolderReason(target.homeReason)} ${prototype}`
	}
	let where = ""
	if (target.branch) {
		const branch = displayBranch(target.branch)
		// Without a known project folder (a resumed remote session) the folder is not claimed.
		if (!target.repoFolder) where = ` on branch ${branch}`
		else
			where = target.worktree
				? ` on branch ${branch} in a new worktree (${folder})`
				: ` on branch ${branch} in ${folder}`
	} else if (target.repoFolder) where = ` in ${folder}`
	return `${head}${where}. ${prototype}`
}

/**
 * `/remote`: start a Remote Workspace session from a local one, as a fresh session.
 * Prototype only: the "remote session" carries the Remote presentation; no VM is created.
 */
export async function runRemoteCommand(
	ctx: ExtensionCommandContext,
	deps: RemoteCommandDependencies = DEFAULT_DEPS,
): Promise<void> {
	const target = await chooseRemoteTarget(ctx, deps)
	if (!target) return

	// The new session's session_start announces it, once.
	setRemoteWorkspacePresentation(target)
	remember(target)
	const result = await ctx.newSession()
	if (result.cancelled) clearRemoteWorkspacePresentation()
}

/** True once the user has sent a message: from then on the environment is fixed for the session. */
export function hasUserMessage(ctx: ExtensionContext): boolean {
	return ctx.sessionManager.getEntries().some((entry) => entry.type === "message" && entry.message.role === "user")
}

/**
 * ctrl+e: switch this session between Local and Remote in place. Only before the first message,
 * because after it the conversation (and any local changes) belong to the environment it ran in.
 */
export async function switchEnvironment(
	ctx: ExtensionContext,
	deps: RemoteCommandDependencies = DEFAULT_DEPS,
): Promise<void> {
	if (hasUserMessage(ctx)) {
		setEnvironmentSwitchOpen(false)
		ctx.ui.notify(
			"This session already has messages, so its environment is fixed. Start a new session to use a different one.",
			"warning",
		)
		return
	}

	if (readRemoteWorkspacePresentation()) {
		clearRemoteWorkspacePresentation()
		ctx.ui.notify("Switched to Local. This session now runs on this computer.", "info")
		return
	}

	const target = await chooseRemoteTarget(ctx, deps)
	if (!target) return
	setRemoteWorkspacePresentation(target, false)
	remember(target)
	ctx.ui.notify(describeRemoteStart(target), "info")
}

const LOCAL_CHOICE = "On this computer: local tools, fine-grained approvals"
const REMOTE_CHOICE = "In a Remote Workspace: an isolated cloud VM that keeps working when you close your laptop"
const REMOTE_CHOICE_NO_WORKSPACE =
	"In a Remote Workspace: you don't have one yet, we'll take you to the console to create it"

/**
 * The startup question, asked inside Kimchi once the session exists (not in a prompt before it).
 * `ask`: Local or Remote, remembered for next time. `remote`: Remote was already chosen but there is no
 * usable workspace yet, so go straight to choosing or creating one. Backing out leaves the session local.
 */
export async function askWhereToRun(
	ctx: ExtensionContext,
	pending: StartupChoice,
	deps: RemoteCommandDependencies = DEFAULT_DEPS,
): Promise<void> {
	if (hasUserMessage(ctx)) return

	// Already remote (remembered): only the start decision is left.
	if (pending === "start") {
		const current = readRemoteWorkspacePresentation()
		if (!current) return
		const start = await decideStart(ctx)
		if (!start) {
			// Backing out of the branch question leaves the session local, like Escape on the other questions.
			clearRemoteWorkspacePresentation()
			ctx.ui.notify("Staying on this computer. Press ctrl+e to try Remote again.", "info")
			return
		}
		const next: RemoteWorkspacePresentation = { ...current, ...start }
		setRemoteWorkspacePresentation(next, false)
		ctx.ui.notify(describeRemoteStart(next), "info")
		return
	}

	if (readRemoteWorkspacePresentation()) return

	if (pending === "ask") {
		const remoteChoice = existingWorkspaces().length === 0 ? REMOTE_CHOICE_NO_WORKSPACE : REMOTE_CHOICE
		const choice = await ctx.ui.select(
			"Where should this session run?\nKimchi remembers your choice. Change it in /settings, or press ctrl+e until you send a message.",
			[LOCAL_CHOICE, remoteChoice],
		)
		if (choice === undefined) return
		if (choice === LOCAL_CHOICE) {
			saveStartLocation("local")
			return
		}
		saveStartLocation("remote")
	}
	await switchEnvironment(ctx, deps)
}

/** TUI-only prototype command; the ACP surface has no equivalent yet. */
export default function remoteWorkspaceCommandExtension(pi: ExtensionAPI): void {
	if (IS_ACP_MODE) return

	pi.registerCommand("remote", {
		description: "Start a Remote Workspace session: choose a workspace, or set one up in the console",
		handler: async (_args, ctx) => runRemoteCommand(ctx),
	})

	// ctrl+e is NOT registered with registerShortcut: it is the editor's built-in "end of line", and a
	// static registration prints an "Extension shortcut conflict" notice at every launch. Listening to raw
	// input claims the key only while switching is allowed; once a message is sent (or the session is a
	// resumed conversation) the key passes through untouched and goes back to moving the cursor.
	let unsubscribe: (() => void) | undefined
	const stopListening = () => {
		unsubscribe?.()
		unsubscribe = undefined
	}
	const listen = (ctx: ExtensionContext) => {
		stopListening()
		unsubscribe = ctx.ui.onTerminalInput((data: string) => {
			if (!isEnvironmentSwitchOpen() || !matchesKey(data, Key.ctrl("e"))) return undefined
			void switchEnvironment(ctx).catch((err: unknown) => {
				ctx.ui.notify(`Could not switch environment: ${err instanceof Error ? err.message : String(err)}`, "error")
			})
			return { consume: true }
		})
	}

	pi.on("session_start", (event, ctx) => {
		setEnvironmentSwitchOpen(!hasUserMessage(ctx))
		listen(ctx)
		const started = takeRemoteWorkspaceAnnouncement()
		if (started) ctx.ui.notify(describeRemoteStart(started), "info")

		// A pending startup choice is asked here, inside the TUI. Not awaited: the session keeps starting
		// underneath the dialog, like the other first-run prompts.
		const pending = takeStartupChoice()
		if (pending && event.reason === "startup" && ctx.hasUI) {
			void askWhereToRun(ctx, pending).catch((err: unknown) => {
				ctx.ui.notify(`Could not ask where to run: ${err instanceof Error ? err.message : String(err)}`, "error")
			})
		}
	})
	pi.on("input", () => {
		setEnvironmentSwitchOpen(false)
		return { action: "continue" }
	})
	pi.on("session_shutdown", () => stopListening())

	// Cloud in the window/tab title while this session is remote.
	remoteWindowTitle(pi, onRemoteWorkspacePresentationChange)
}
