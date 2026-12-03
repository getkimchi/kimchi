import type { RemoteWorkspacePresentation } from "./remote-workspace-prototype-context.js"

/** Experimental metadata. Production must collect branch/diff per worktree on refresh. */
export interface MockRemoteSession extends RemoteWorkspacePresentation {
	name: string
	status: "running" | "waiting" | "disconnected" | "completed"
	branch?: string
	changes?: { added: number; removed: number } | "clean" | "unknown"
}

/** Illustrative remote sessions, shared by the `--remote` session browser and the /resume Remote tab. */
export const MOCK_REMOTE_SESSIONS: MockRemoteSession[] = [
	{
		workspaceName: "storefront-redesign",
		templateName: "team-frontend",
		name: "Fix flaky checkout tests",
		status: "running",
		branch: "fix/checkout-tests",
		changes: { added: 187, removed: 32 },
	},
	{
		workspaceName: "storefront-redesign",
		templateName: "team-frontend",
		name: "Investigate bundle size",
		status: "waiting",
		branch: "main",
		changes: "clean",
	},
	{
		workspaceName: "storefront-redesign",
		templateName: "team-frontend",
		name: "Read dependency audit",
		status: "completed",
		changes: "unknown",
	},
	{
		workspaceName: "billing-webhooks",
		templateName: "team-backend",
		name: "Retry webhook delivery",
		status: "disconnected",
		branch: "fix/webhook-retry",
		changes: { added: 42, removed: 18 },
	},
	{
		workspaceName: "billing-webhooks",
		templateName: "team-backend",
		name: "Explore billing schema",
		status: "running",
		branch: "main",
		changes: "clean",
	},
]

/** The sessions of the workspaces the (mock) account actually has. */
export function remoteSessionsFor(workspaceNames: readonly string[]): MockRemoteSession[] {
	return MOCK_REMOTE_SESSIONS.filter((session) => workspaceNames.includes(session.workspaceName))
}
