import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { Key, matchesKey } from "@earendil-works/pi-tui"
import open from "open"
import {
	offerStartRemoteSession,
	OPEN_CONSOLE_INSTEAD,
	runFirstWorkspaceSetupInSession,
	SETUP_WITH_KIMCHI,
} from "../commands/first-workspace-setup.js"
import { NO_WORKSPACE_MESSAGE, newWorkspaceConsoleUrl } from "../commands/new-workspace.js"
import { emptyFolderReason, homeFolderReason, startFolderLabel } from "../commands/remote-start-decision.js"
import { existingWorkspaces } from "../commands/start-remote-workspace.js"
import { IS_ACP_MODE } from "../modes/acp/state.js"
import { askRemoteSetup, askStartLocation, CREATE_WORKSPACE_CHOICE } from "./remote-start-questionnaire.js"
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
	takeStartupChoice,
} from "./remote-workspace-prototype-context.js"
import { rememberLastWorkspace, saveStartLocation } from "./remote-workspace-prototype-preferences.js"

export interface RemoteCommandDependencies {
	openConsole(url: string): Promise<unknown>
	/** Prototype stand-in for template creation / Git auth waits (in-TUI first-workspace path). */
	waitForStep?(ms: number): Promise<void>
}

/** ctrl+e: change environment. The editor's own "end of line" is also ctrl+e (the end key still works). */
export const SWITCH_ENVIRONMENT_SHORTCUT = "ctrl+e"

const OPEN_IN_BROWSER = OPEN_CONSOLE_INSTEAD
const NOT_NOW = "Not now"

const DEFAULT_DEPS: RemoteCommandDependencies = { openConsole: (url) => open(url) }

/** Always asks first: nothing opens a browser without an explicit choice. */
async function handOffToConsole(ctx: ExtensionContext, deps: RemoteCommandDependencies): Promise<void> {
	const url = newWorkspaceConsoleUrl()
	const choice = await ctx.ui.select(`Create your workspace in the console?\n${url}`, [OPEN_IN_BROWSER, NOT_NOW])
	if (choice !== OPEN_IN_BROWSER) return
	await deps.openConsole(url)
	ctx.ui.notify(
		`Opened the console: ${url}\nCreate your workspace there, then come back and press ctrl+e (or /resume) to start a session in it.`,
		"info",
	)
}

/**
 * To-be: set up the first workspace inside Kimchi (repo → GitHub login → ready → optional Remote start).
 * Used from /remote-start and from a deferred startup choice after “Set up with Kimchi”.
 */
async function setUpFirstWorkspaceInKimchi(
	ctx: ExtensionContext,
	deps: RemoteCommandDependencies,
): Promise<RemoteWorkspacePresentation | undefined> {
	const ready = await runFirstWorkspaceSetupInSession(ctx, {
		openBrowser: deps.openConsole,
		wait: deps.waitForStep,
	})
	if (!ready) return undefined
	if (!(await offerStartRemoteSession(ctx))) {
		ctx.ui.notify("Remote and this workspace are saved. Press ctrl+e or /remote-start when you're ready.", "info")
		return undefined
	}
	// Initial Remote after first-workspace setup — no current-folder vs scratch question.
	const target = await askRemoteSetup(ctx, {
		workspaceName: ready.workspaceName,
		templateName: ready.templateName,
	})
	return target && target !== CREATE_WORKSPACE_CHOICE ? target : undefined
}

/**
 * Shared by `/remote-start` and ctrl+e. No workspace → Kimchi setup (to-be) or console. Exactly one
 * workspace → used directly, no chooser. Then the shared start decision: git + origin → repo-detected note,
 * branch, then worktree or main checkout; anything else (or the "home" setting) → the workspace's home folder.
 * Returns undefined when nothing should start.
 */
async function chooseRemoteTarget(
	ctx: ExtensionContext,
	deps: RemoteCommandDependencies,
): Promise<RemoteWorkspacePresentation | undefined> {
	const workspaces = existingWorkspaces()

	if (workspaces.length === 0) {
		const choice = await ctx.ui.select("You don't have a workspace yet. How do you want to create one?", [
			SETUP_WITH_KIMCHI,
			OPEN_IN_BROWSER,
			NOT_NOW,
		])
		if (choice === SETUP_WITH_KIMCHI) return setUpFirstWorkspaceInKimchi(ctx, deps)
		if (choice === OPEN_IN_BROWSER) {
			ctx.ui.notify(NO_WORKSPACE_MESSAGE.replace("\n", " "), "info")
			const url = newWorkspaceConsoleUrl()
			await deps.openConsole(url)
			ctx.ui.notify(
				`Opened the console: ${url}\nCreate your workspace there, then come back and press ctrl+e (or /resume) to start a session in it.`,
				"info",
			)
		}
		return undefined
	}

	if (workspaces.length === 1) {
		ctx.ui.notify(`Using your workspace: ${workspaces[0].workspaceName}.`, "info")
	}
	// The hotkey uses defaults without asking about folder/branch/worktree; different workspaces remain a real choice.
	const target = await askRemoteSetup(ctx, undefined, { skipBranchAndWorktree: true })
	if (target === CREATE_WORKSPACE_CHOICE) {
		await handOffToConsole(ctx, deps)
		return undefined
	}
	return target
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
 * `/remote-start`: start a new Remote session for this folder. Shows the repo-detected / branch / worktree
 * questionnaire (same as ctrl+e and `kimchi --remote`). Ongoing sessions live in `/resume` (Local + Remote tabs).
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
	// The header identifies the environment; do not post a second "Remote session started" notice.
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
}

/**
 * Opt-in startup question when a pending choice was deferred into the TUI.
 * Default bare `kimchi` asks in the terminal before any session exists; this path remains for
 * deferred starts and for the in-session switch. `ask`: Local or Remote. `remote`: Remote was
 * already chosen but there is no usable workspace yet. `first-workspace`: Set up with Kimchi was
 * chosen pre-session — run repo + GitHub setup here, then optionally switch to Remote.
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
		const start = await askRemoteSetup(ctx, current)
		if (!start) {
			// Backing out of the branch question leaves the session local, like Escape on the other questions.
			clearRemoteWorkspacePresentation()
			ctx.ui.notify("Staying on this computer. Press ctrl+e to try Remote again.", "info")
			return
		}
		if (start === CREATE_WORKSPACE_CHOICE) return
		const next: RemoteWorkspacePresentation = { ...current, ...start }
		setRemoteWorkspacePresentation(next, false)
		return
	}

	if (pending === "first-workspace") {
		const target = await setUpFirstWorkspaceInKimchi(ctx, deps)
		if (!target) return
		setRemoteWorkspacePresentation(target, false)
		remember(target)
		return
	}

	if (readRemoteWorkspacePresentation()) return

	if (pending === "ask") {
		const choice = await askStartLocation(ctx)
		if (choice === undefined) return
		if (choice === "local") {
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

	pi.registerCommand("remote-start", {
		description: "Start a new Remote session for this folder",
		handler: async (_args, ctx) => runRemoteCommand(ctx),
	})
	// Alias kept so typed /remote still works while the tip teaches /remote-start.
	pi.registerCommand("remote", {
		description: "Start a new Remote session for this folder (same as /remote-start)",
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
		// The Remote header is enough; no startup or user-skill-style "session started" toast.

		// Only when startup explicitly deferred a choice into the TUI (opt-in). Bare `kimchi` asks
		// before the session, so there is usually nothing pending here.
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
