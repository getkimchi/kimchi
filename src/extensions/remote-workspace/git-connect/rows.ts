import type { GitApp, GitHost, GitProvider } from "./client.js"

export type GitRowStatus = "connected" | "not-needed" | "reconnect" | "not-connected"

export type GitRow = { kind: "app"; app: GitApp; label: string; status: GitRowStatus } | { kind: "continue" }

export const GIT_STATUS_TEXT: Record<GitRowStatus, string> = {
	connected: "✓ connected",
	"not-needed": "not needed",
	reconnect: "reconnect",
	"not-connected": "not connected",
}

export function providerName(provider: GitProvider): string {
	return provider === "github" ? "GitHub" : "GitLab"
}

/** A host is done when any app for it is connected: its token reaches new workspaces. */
export function doneHosts(apps: readonly GitApp[]): Set<GitHost> {
	return new Set(apps.filter((app) => app.state === "connected").map((app) => app.host))
}

function rowStatus(app: GitApp, done: Set<GitHost>): GitRowStatus {
	if (app.state === "connected") return "connected"
	if (done.has(app.host)) return "not-needed"
	if (app.state === "disconnected" || app.state === "error") return "reconnect"
	return "not-connected"
}

/** One row per app, then Continue. */
export function gitRows(apps: readonly GitApp[]): GitRow[] {
	const done = doneHosts(apps)
	return [
		...apps.map((app) => ({
			kind: "app" as const,
			app,
			label: `${app.name} · ${app.host}`,
			status: rowStatus(app, done),
		})),
		{ kind: "continue" },
	]
}

/** Enter starts a sign-in only where one is needed: a connected host is never asked again. */
export function canSignIn(row: GitRow | undefined): row is Extract<GitRow, { kind: "app" }> {
	return row?.kind === "app" && (row.status === "not-connected" || row.status === "reconnect")
}

/** "GitHub connected, GitLab not connected", only for hosts the org has apps for; "none" without apps. */
export function gitSummary(apps: readonly GitApp[]): string {
	const done = doneHosts(apps)
	const providers = (["github", "gitlab"] as const).filter((p) => apps.some((app) => app.provider === p))
	if (providers.length === 0) return "none"
	return providers
		.map((p) => {
			const host: GitHost = p === "github" ? "github.com" : "gitlab.com"
			return `${providerName(p)} ${done.has(host) ? "connected" : "not connected"}`
		})
		.join(", ")
}
