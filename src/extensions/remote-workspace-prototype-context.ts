/** Experimental display state for the `--remote` UX prototype only. */
export interface RemoteWorkspacePresentation {
	workspaceName: string
	templateName: string
	/** Branch of the cloned repository the session starts on. Only set when a repo is cloned. */
	branch?: string
	/** Not a git folder: the session starts in an empty folder named after the local one. */
	emptyFolder?: string
	/** True when the session starts in the workspace's home folder (nothing cloned or copied). */
	startsInHome?: boolean
	/** Why it starts in the home folder, so the announcement can explain it in the one status line it gets. */
	homeReason?: "no-origin" | "setting" | "scratch"
	/** The cloned project's folder name on the workspace, e.g. "shop". Set when a repo is cloned. */
	repoFolder?: string
}

/**
 * Prototype presentation only: show a repo's default branch as "main", whatever it is really called here.
 * Git is never changed. Every real use of a branch name (and the value a picker returns) stays the real
 * name; only Remote-session text the user reads goes through this.
 */
export function displayBranch(name: string): string {
	return name === "master" ? "main" : name
}

let presentation: RemoteWorkspacePresentation | undefined
let announcementPending = false
const listeners = new Set<() => void>()

function notifyChanged(): void {
	for (const listener of listeners) listener()
}

export function readRemoteWorkspacePresentation(): RemoteWorkspacePresentation | undefined {
	return presentation
}

/** `announce: false` for callers that tell the user themselves (the in-place ctrl+e switch). */
export function setRemoteWorkspacePresentation(next: RemoteWorkspacePresentation, announce = true): void {
	presentation = next
	announcementPending = announce
	notifyChanged()
}

export function clearRemoteWorkspacePresentation(): void {
	presentation = undefined
	announcementPending = false
	notifyChanged()
}

/**
 * Re-render hook: the header reads the presentation on every render, so switching environment in
 * place (ctrl+e) only needs a repaint. Returns an unsubscribe function.
 */
export function onRemoteWorkspacePresentationChange(listener: () => void): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}

/**
 * One-shot: returns the Remote presentation the first time it is asked for after it was set, so the
 * session that starts in it can announce itself exactly once (later session replacements stay quiet).
 */
export function takeRemoteWorkspaceAnnouncement(): RemoteWorkspacePresentation | undefined {
	if (!announcementPending) return undefined
	announcementPending = false
	return presentation
}

let environmentSwitchOpen = true

/**
 * Whether ctrl+e may still change the environment: true until the first message is sent. The header
 * reads this to show or hide its hint; the shortcut itself re-checks the session entries.
 */
export function isEnvironmentSwitchOpen(): boolean {
	return environmentSwitchOpen
}

export function setEnvironmentSwitchOpen(open: boolean): void {
	if (environmentSwitchOpen === open) return
	environmentSwitchOpen = open
	notifyChanged()
}

/**
 * A startup choice that has not been made yet and is asked inside the TUI, not before it:
 * - `ask`: no start location was ever chosen, so ask Local or Remote.
 * - `remote`: Remote was chosen but there is no usable workspace yet, so go straight to choosing one.
 * - `start`: Remote and a workspace are both remembered, so the session is already remote; only what it
 *   starts from (branch, or the home folder) is still to be decided.
 * - `first-workspace`: user chose Set up with Kimchi; start a local session and run first-workspace setup there.
 */
export type StartupChoice = "ask" | "remote" | "start" | "first-workspace"

let startupChoice: StartupChoice | undefined

export function setStartupChoice(choice: StartupChoice | undefined): void {
	startupChoice = choice
}

/** One-shot: the first session of the process takes it; later sessions (/new, resume, reload) never re-ask. */
export function takeStartupChoice(): StartupChoice | undefined {
	const choice = startupChoice
	startupChoice = undefined
	return choice
}

let remoteBrowserRequested = false

export function setRemoteWorkspaceBrowserRequested(requested: boolean): void {
	remoteBrowserRequested = requested
}

export function readRemoteWorkspaceBrowserRequested(): boolean {
	return remoteBrowserRequested
}

export function clearRemoteWorkspaceBrowserRequested(): void {
	remoteBrowserRequested = false
}
