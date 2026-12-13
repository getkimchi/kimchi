import type { GitApp, GitProvider } from "./client.js"

export type GitRowStatus = "connected" | "reconnect" | "not-connected"

/** An app row: the app name as the title, its host as the description. */
export type GitRow =
	| { kind: "app"; app: GitApp; title: string; description: string; status: GitRowStatus }
	| { kind: "continue" }

export const GIT_STATUS_TEXT: Record<GitRowStatus, string> = {
	connected: "✓ connected",
	reconnect: "reconnect",
	"not-connected": "not connected",
}

export function providerName(provider: Exclude<GitProvider, "other">): string {
	return provider === "github" ? "GitHub" : "GitLab"
}

/** A host has a token when any app for it is connected: that token reaches new workspaces. */
export function doneHosts(apps: readonly GitApp[]): Set<string> {
	return new Set(apps.filter((app) => app.state === "connected").map((app) => app.host))
}

function rowStatus(app: GitApp): GitRowStatus {
	if (app.state === "connected") return "connected"
	if (app.state === "disconnected" || app.state === "error") return "reconnect"
	return "not-connected"
}

/**
 * One row per app, then Continue. A host can have several apps, and each one is connected on its own,
 * so a row shows only the state of its own app.
 */
export function gitRows(apps: readonly GitApp[]): GitRow[] {
	return [
		...apps.map((app) => ({
			kind: "app" as const,
			app,
			title: app.name,
			description: app.host,
			status: rowStatus(app),
		})),
		{ kind: "continue" },
	]
}

/** Enter starts a sign-in on any app that is not connected, also when another app for its host is. */
export function canSignIn(row: GitRow | undefined): row is Extract<GitRow, { kind: "app" }> {
	return row?.kind === "app" && (row.status === "not-connected" || row.status === "reconnect")
}

/**
 * One line: "GitHub connected, GitLab not connected, +2 more connected".
 * GitHub and GitLab show only when the org has apps for them; other apps count only when connected.
 */
export function gitSummary(apps: readonly GitApp[]): string {
	if (apps.length === 0) return "none"
	const done = doneHosts(apps)
	const parts = (["github", "gitlab"] as const)
		.filter((p) => apps.some((app) => app.provider === p))
		.map((p) => {
			const host = p === "github" ? "github.com" : "gitlab.com"
			return `${providerName(p)} ${done.has(host) ? "connected" : "not connected"}`
		})
	const others = apps.filter((app) => app.provider === "other" && app.state === "connected").length
	if (others > 0) parts.push(parts.length > 0 ? `+${others} more connected` : `${others} connected`)
	return parts.length > 0 ? parts.join(", ") : "none connected"
}
