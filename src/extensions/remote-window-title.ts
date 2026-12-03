import { basename } from "node:path"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { InteractiveMode } from "@earendil-works/pi-coding-agent"
import { startFolderLabel } from "../commands/remote-start-decision.js"
import { displayBranch, readRemoteWorkspacePresentation } from "./remote-workspace-prototype-context.js"

/** The cloud shown in the terminal window/tab title while the session runs in a Remote Workspace. */
export const REMOTE_TITLE_ICON = "\u2601\uFE0F"

/**
 * Local: upstream's own title, `kimchi - <session name> - <folder>` (just the folder without a name).
 *
 * Remote: `kimchi - ☁️ Remote - <branch> - <directory>`, with the session name after Remote when there is one.
 * The directory is where the session runs on the workspace (`~/shop`, `~/shop-feature`, `~`, or the empty
 * `~/sandbox/kimchi-studio/<folder>` of a start from a non-git folder), not the local folder, and the branch
 * is left out when no repository was cloned. Rebuilt here so the title can change without waiting for upstream to repaint.
 */
export function buildWindowTitle(sessionName: string | undefined, cwd: string): string {
	const remote = readRemoteWorkspacePresentation()
	if (!remote) {
		const folder = basename(cwd)
		return sessionName ? `kimchi - ${sessionName} - ${folder}` : `kimchi - ${folder}`
	}
	const parts = ["kimchi", `${REMOTE_TITLE_ICON} Remote`]
	if (sessionName) parts.push(sessionName)
	if (remote.branch) parts.push(displayBranch(remote.branch))
	parts.push(startFolderLabel(remote))
	return parts.join(" - ")
}

/** True for C0/C1 control characters, which in a terminal title could start an escape sequence. */
function isControlCharacter(char: string): boolean {
	const code = char.codePointAt(0) ?? 0
	return code <= 0x1f || (code >= 0x7f && code <= 0x9f)
}

/** A session name must not be able to inject terminal escape sequences through the title. */
export function sanitizeTitle(text: string): string {
	return Array.from(text, (char) => (isControlCharacter(char) ? " " : char)).join("")
}

export function applyWindowTitle(ctx: ExtensionContext, sessionName: string | undefined): void {
	if (!ctx.hasUI) return
	// Same folder source as upstream's own title (the session manager's cwd).
	ctx.ui.setTitle(sanitizeTitle(buildWindowTitle(sessionName, ctx.sessionManager.getCwd())))
}

/**
 * Keep the macOS/terminal window title in step with the environment: the cloud, branch and folder while remote.
 * Runs on session start and whenever the session name or the environment (ctrl+e, /remote) changes.
 */
export function remoteWindowTitle(pi: ExtensionAPI, onChange: (listener: () => void) => () => void): void {
	let latest: ExtensionContext | undefined
	let unsubscribe: (() => void) | undefined
	const refresh = () => {
		if (latest) applyWindowTitle(latest, latest.sessionManager.getSessionName())
	}
	pi.on("session_start", (_event, ctx) => {
		latest = ctx
		unsubscribe?.()
		unsubscribe = onChange(refresh)
		refresh()
	})
	pi.on("session_info_changed", (event) => {
		if (latest) applyWindowTitle(latest, event.name)
	})
	pi.on("session_shutdown", () => {
		unsubscribe?.()
		unsubscribe = undefined
		latest = undefined
	})
}

/**
 * Upstream rewrites the terminal title on its own (startup, renames, session switches, reloads), and its
 * title has no cloud, so a title set from an extension is overwritten moments later. Wrap the method that
 * builds it instead, so every repaint carries the cloud while the session is remote. Same
 * prototype-mutation approach as remote-settings.ts. Anything unexpected falls back to upstream's title.
 */
export function applyRemoteWindowTitlePatch(): void {
	// biome-ignore lint/suspicious/noExplicitAny: private upstream prototype mutation
	const proto = InteractiveMode.prototype as any
	if (proto.__kimchiRemoteTitlePatched || typeof proto.updateTerminalTitle !== "function") return
	proto.__kimchiRemoteTitlePatched = true

	const original = proto.updateTerminalTitle
	proto.updateTerminalTitle = function patchedUpdateTerminalTitle(this: {
		sessionManager: { getCwd(): string; getSessionName(): string | undefined }
		ui: { terminal: { setTitle(title: string): void } }
	}): void {
		if (!readRemoteWorkspacePresentation()) {
			original.call(this)
			return
		}
		try {
			const title = buildWindowTitle(this.sessionManager.getSessionName(), this.sessionManager.getCwd())
			this.ui.terminal.setTitle(sanitizeTitle(title))
		} catch {
			original.call(this)
		}
	}
}
