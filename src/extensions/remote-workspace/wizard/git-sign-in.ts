import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import type { GitApp, GitClient } from "../git-connect/client.js"
import { providerName } from "../git-connect/rows.js"
import { openUrlWithFallback } from "../open-url.js"
import { gitTimeoutText } from "./git-step.js"
import { type WizardState, withGitApps } from "./state.js"

export type WizardUpdate = (fn: (state: WizardState) => WizardState) => void

export interface GitSignInDeps {
	client: Pick<GitClient, "startLogin" | "waitForConnected">
	ui: Pick<ExtensionUIContext, "notify">
	/** Test seam for the browser opener. */
	open?: (url: string) => Promise<unknown>
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err)
}

function markConnected(state: WizardState, app: GitApp): WizardState {
	if (state.git.status !== "loaded") return state
	const apps = state.git.apps.map((a) => (a.id === app.id ? { ...a, state: "connected" as const } : a))
	const git = { status: "loaded" as const, apps }
	// A late result of a cancelled run must not end a newer sign-in or move its cursor.
	if (state.gitSignIn && state.gitSignIn.app.id !== app.id) return { ...state, git }
	return withGitApps({ ...state, gitSignIn: undefined }, git)
}

/**
 * Start the browser sign-in for one app and wait until the backend reports it
 * connected. Progress goes into the wizard state; the step shows it.
 */
export async function runGitSignIn(
	deps: GitSignInDeps,
	app: GitApp,
	signal: AbortSignal,
	update: WizardUpdate,
): Promise<void> {
	const provider = providerName(app.provider)
	// An aborted run was cancelled or replaced by a newer sign-in; it must not touch the state.
	const apply = (fn: (state: WizardState) => WizardState) => {
		if (!signal.aborted) update(fn)
	}
	const fail = (text: string, severity: "warning" | "error") =>
		apply((s) => ({ ...s, gitSignIn: undefined, gitMessage: { text, severity } }))

	let url: string
	try {
		url = (await deps.client.startLogin(app.id, signal)).authorizeUri
	} catch (err) {
		fail(`Could not start the ${provider} sign-in: ${errorText(err)}`, "error")
		return
	}
	if (signal.aborted) return
	await openUrlWithFallback(deps.ui, url, { what: provider, _open: deps.open })
	apply((s) => ({ ...s, gitSignIn: { app, phase: "waiting", url } }))

	const result = await deps.client.waitForConnected(app.id, { signal })
	if (result === "connected") {
		// The backend has the connection even if Esc came in the same moment, so show it.
		update((s) => markConnected(s, app))
		deps.ui.notify(`${provider} connected.`, "info")
	} else if (result === "timeout") {
		fail(gitTimeoutText(provider), "warning")
	}
	// Cancelled: Esc already cleared the status, or the wizard closed.
}
