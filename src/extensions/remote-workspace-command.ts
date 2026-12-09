import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { Key, matchesKey } from "@earendil-works/pi-tui"
import open from "open"
import {
	FIRST_WORKSPACE_STEP_MS,
	GIT_AUTH_URL,
	LOG_IN_TO_GITHUB,
	NOT_NOW,
	OPEN_CONSOLE_INSTEAD,
	runFirstWorkspaceSetupInSession,
	SSH_INTO_WORKSPACE,
	START_REMOTE_KIMCHI,
} from "../commands/first-workspace-setup.js"
import { newWorkspaceConsoleUrl } from "../commands/new-workspace.js"
import { emptyFolderReason, homeFolderReason, startFolderLabel } from "../commands/remote-start-decision.js"
import { existingWorkspaces } from "../commands/start-remote-workspace.js"
import { IS_ACP_MODE } from "../modes/acp/state.js"
import { isRemoteWorkspacePrototype } from "./remote-workspace-prototype-quiet.js"
import { askRemoteSetup, CREATE_WORKSPACE_CHOICE } from "./remote-start-questionnaire.js"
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
import { markGitHubConnected } from "./remote-workspace-prototype-connections.js"
import { rememberLastWorkspace, saveStartLocation } from "./remote-workspace-prototype-preferences.js"
import {
	pickRemoteWorkspaces,
	type RemoteWorkspacesPickerResult,
} from "./remote-workspaces-picker.js"

export interface RemoteCommandDependencies {
	openConsole(url: string): Promise<unknown>
	/** Prototype stand-in for template creation / Git auth waits (in-TUI first-workspace path). */
	waitForStep?(ms: number): Promise<void>
}

/** ctrl+e: change environment. The editor's own "end of line" is also ctrl+e (the end key still works). */
export const SWITCH_ENVIRONMENT_SHORTCUT = "ctrl+e"

const OPEN_IN_BROWSER = OPEN_CONSOLE_INSTEAD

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
 * To-be: stepped create (template → OAuth/Git → credentials → clone → SSH|Kimchi).
 * Used from /remote-workspaces, /remote-start, and deferred “Set up with Kimchi”.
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
	if (ready.entry === "ssh") {
		// Defaults saved; user chose SSH instead of a Kimchi session.
		return undefined
	}
	const target: RemoteWorkspacePresentation = {
		workspaceName: ready.workspaceName,
		templateName: ready.templateName,
		...(ready.branch ? { branch: ready.branch } : {}),
	}
	return target
}

/**
 * Shared by `/remote-start` and ctrl+e. No workspace → Kimchi setup (to-be) or console. Exactly one
 * workspace → used directly, no chooser. Then the shared start decision: git + origin → repo-detected note,
 * branch; anything else (or the "home" setting) → the workspace's home folder.
 * Returns undefined when nothing should start.
 */
async function chooseRemoteTarget(
	ctx: ExtensionContext,
	deps: RemoteCommandDependencies,
): Promise<RemoteWorkspacePresentation | undefined> {
	const workspaces = existingWorkspaces()

	if (workspaces.length === 0) {
		// Straight into stepped create (template → Git → …). Console is for “new template” / credentials inside that flow.
		return setUpFirstWorkspaceInKimchi(ctx, deps)
	}

	if (workspaces.length === 1) {
		ctx.ui.notify(`Using your workspace: ${workspaces[0].workspaceName}.`, "info")
	}
	// The hotkey uses defaults without asking about folder/branch; different workspaces remain a real choice.
	const target = await askRemoteSetup(ctx, undefined, { skipBranch: true })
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
		else where = ` on branch ${branch} in ${folder}`
	} else if (target.repoFolder) where = ` in ${folder}`
	return `${head}${where}. ${prototype}`
}

/**
 * `/remote-start`: start a new Remote session for this folder. Shows the repo-detected / branch
 * questionnaire (same as ctrl+e).
 * Ongoing sessions live in `/resume` (Local + Remote tabs).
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

/**
 * `/remote-workspaces` (alias `/workspaces`): clean bottom list.
 * Enter connects — SSH or start a Remote Kimchi session. Sessions live in `/resume`.
 */
export async function runWorkspacesCommand(
	ctx: ExtensionCommandContext,
	deps: RemoteCommandDependencies = DEFAULT_DEPS,
): Promise<void> {
	const current = readRemoteWorkspacePresentation()
	const picked = await pickRemoteWorkspaces(ctx, {
		currentWorkspaceName: current?.workspaceName,
	})
	if (!picked) return
	await applyRemoteWorkspacesPickerResult(ctx, picked, deps)
}

export const runRemoteWorkspacesCommand = runWorkspacesCommand

async function connectToWorkspace(
	ctx: ExtensionCommandContext,
	workspace: RemoteWorkspacePresentation,
	deps: RemoteCommandDependencies,
): Promise<void> {
	const choice = await ctx.ui.select(`Connect to ${workspace.workspaceName}`, [
		START_REMOTE_KIMCHI,
		SSH_INTO_WORKSPACE,
		NOT_NOW,
	])
	if (!choice || choice === NOT_NOW) return

	if (choice === SSH_INTO_WORKSPACE) {
		remember(workspace)
		saveStartLocation("remote")
		ctx.ui.notify(
			`(Prototype) SSH would open into ${workspace.workspaceName} — no real shell yet.`,
			"info",
		)
		return
	}

	setRemoteWorkspacePresentation(workspace)
	remember(workspace)
	const result = await ctx.newSession()
	if (result.cancelled) clearRemoteWorkspacePresentation()
}

async function applyRemoteWorkspacesPickerResult(
	ctx: ExtensionCommandContext,
	picked: RemoteWorkspacesPickerResult,
	deps: RemoteCommandDependencies,
): Promise<void> {
	if (picked.action === "new-workspace") {
		const target = await setUpFirstWorkspaceInKimchi(ctx, deps)
		if (!target) return
		setRemoteWorkspacePresentation(target)
		remember(target)
		const result = await ctx.newSession()
		if (result.cancelled) clearRemoteWorkspacePresentation()
		return
	}

	await connectToWorkspace(ctx, picked.workspace, deps)
}

/** Kept for Edit-style GitHub connect from older call sites / tests. */
export async function connectGitHubForWorkspace(
	ctx: ExtensionCommandContext,
	workspace: RemoteWorkspacePresentation,
	deps: RemoteCommandDependencies,
): Promise<boolean> {
	const choice = await ctx.ui.select(
		`Log in to GitHub so Kimchi can access repositories in ${workspace.workspaceName}?\n${GIT_AUTH_URL}`,
		[LOG_IN_TO_GITHUB, NOT_NOW],
	)
	if (choice !== LOG_IN_TO_GITHUB) {
		ctx.ui.notify("GitHub was not connected.", "info")
		return false
	}
	await deps.openConsole(GIT_AUTH_URL)
	ctx.ui.notify("Waiting for GitHub in the browser…\nCome back here when you're done.", "info")
	await (deps.waitForStep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(
		FIRST_WORKSPACE_STEP_MS,
	)
	markGitHubConnected(workspace.workspaceName)
	ctx.ui.notify(`GitHub connected for ${workspace.workspaceName}.`, "info")
	return true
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
 * Deferred startup work inside the TUI. Local/Remote ask is retired (`ask` is a no-op).
 * `start`: remembered Remote — only the start/branch decision remains.
 * `remote`: need to choose/create a workspace.
 * `first-workspace`: Set up with Kimchi was chosen pre-session.
 */
export async function askWhereToRun(
	ctx: ExtensionContext,
	pending: StartupChoice,
	deps: RemoteCommandDependencies = DEFAULT_DEPS,
): Promise<void> {
	if (hasUserMessage(ctx)) return
	if (pending === "ask") return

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
	await switchEnvironment(ctx, deps)
}

/** TUI-only prototype command; the ACP surface has no equivalent yet. */
export default function remoteWorkspaceCommandExtension(pi: ExtensionAPI): void {
	if (IS_ACP_MODE) return

	// Prototype host: /remote owns create + manage. Skip the older split commands.
	if (!isRemoteWorkspacePrototype()) {
		pi.registerCommand("remote-start", {
			description: "Start a new Remote session for this folder",
			handler: async (_args, ctx) => runRemoteCommand(ctx),
		})
		pi.registerCommand("remote-workspaces", {
			description: "Browse Remote workspaces — Enter connects (SSH or Kimchi)",
			handler: async (_args, ctx) => runRemoteWorkspacesCommand(ctx),
		})
		// Short alias for the prototype workspace browser.
		pi.registerCommand("workspaces", {
			description: "Browse Remote workspaces — Enter connects (SSH or Kimchi)",
			handler: async (_args, ctx) => runRemoteWorkspacesCommand(ctx),
		})
	}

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
