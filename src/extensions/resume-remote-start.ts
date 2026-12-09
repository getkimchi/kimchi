import { InteractiveMode, SessionSelectorComponent } from "@earendil-works/pi-coding-agent"
import { setRemoteWorkspacePresentation } from "./remote-workspace-prototype-context.js"
import { rememberLastWorkspace, saveStartLocation } from "./remote-workspace-prototype-preferences.js"
import type { MockRemoteSession } from "./remote-workspace-prototype-sessions.js"

/** What the /resume Remote tab needs from the app: close the selector, then start a fresh session. */
export interface ResumeRemoteHost {
	done(): void
	newSession(): Promise<void>
}

/** Hosts registered per selector instance; absent when the selector was not opened from the TUI (e.g. --resume). */
const hosts = new WeakMap<object, ResumeRemoteHost>()

export function registerResumeRemoteHost(selector: object, host: ResumeRemoteHost): void {
	hosts.set(selector, host)
}

export function resumeRemoteHostFor(selector: object): ResumeRemoteHost | undefined {
	return hosts.get(selector)
}

/**
 * Enter on a Remote session in /resume — resume / connect to that session. The prototype has no real remote
 * session to reattach to, so this starts a fresh session presented as that workspace (and branch), and
 * remembers the workspace as the default. Starting a brand-new Remote session is `/remote-start`, not this path.
 */
export async function startRemoteSessionOnWorkspace(session: MockRemoteSession, host: ResumeRemoteHost): Promise<void> {
	const target = { workspaceName: session.workspaceName, templateName: session.templateName }
	setRemoteWorkspacePresentation(session.branch ? { ...target, branch: session.branch } : target)
	saveStartLocation("remote")
	rememberLastWorkspace(target)
	host.done()
	await host.newSession()
}

interface SelectorCreation {
	component: unknown
	focus?: unknown
	dispose?: () => void
}

/**
 * /resume is built inside InteractiveMode.showSelector. Wrap it so the selector it builds can start a new
 * session (`/new`) and close itself. Same guarded prototype-mutation approach as remote-settings.ts;
 * every other selector passes through untouched.
 */
export function applyResumeRemotePatch(): void {
	// biome-ignore lint/suspicious/noExplicitAny: private upstream prototype mutation
	const proto = InteractiveMode.prototype as any
	if (proto.__kimchiResumeRemotePatched || typeof proto.showSelector !== "function") return
	proto.__kimchiResumeRemotePatched = true

	const original = proto.showSelector
	proto.showSelector = function patchedShowSelector(
		this: { handleClearCommand(): Promise<void> },
		create: (done: () => void) => SelectorCreation,
	): void {
		original.call(this, (done: () => void) => {
			const created = create(done)
			if (created.component instanceof SessionSelectorComponent) {
				registerResumeRemoteHost(created.component, { done, newSession: () => this.handleClearCommand() })
			}
			return created
		})
	}
}
