/**
 * Prototype stand-in for per-workspace connections (GitHub / GitLab OAuth apps).
 * Production would read/write through the cloud API; here state is in-memory and
 * reset per process unless tests clear it.
 */

/** Prototype GitHub OAuth — select-account entry (nothing real is authenticated). */
export const GIT_AUTH_URL =
	"https://github.com/login/oauth/select_account?client_id=Iv23ctyZcC4tO2BPCByD"

/** Mock OAuth apps the admin configured in the console. */
export const PROTOTYPE_OAUTH_APPS = [
	{ id: "github" as const, label: "GitHub", authUrl: GIT_AUTH_URL },
	{
		id: "gitlab" as const,
		label: "GitLab",
		authUrl: "https://gitlab.com/oauth/authorize?client_id=prototype",
	},
]

export type WorkspaceConnectionId = (typeof PROTOTYPE_OAUTH_APPS)[number]["id"]

export interface WorkspaceConnection {
	id: WorkspaceConnectionId
	label: string
	connected: boolean
	/** Shown when connected — e.g. the GitHub account login. */
	account?: string
}

const DEFAULT_GITHUB_ACCOUNT = "acme"
const DEFAULT_GITLAB_ACCOUNT = "acme"

type ConnectionState = { connected: boolean; account?: string }

/** workspaceName → connection id → state */
const byWorkspace = new Map<string, Map<WorkspaceConnectionId, ConnectionState>>([
	[
		"storefront-redesign",
		new Map([
			["github", { connected: true, account: DEFAULT_GITHUB_ACCOUNT }],
			["gitlab", { connected: false }],
		]),
	],
	[
		"payments-api",
		new Map([
			["github", { connected: false }],
			["gitlab", { connected: false }],
		]),
	],
])

function stateFor(workspaceName: string, id: WorkspaceConnectionId): ConnectionState {
	return byWorkspace.get(workspaceName)?.get(id) ?? { connected: false }
}

function setState(workspaceName: string, id: WorkspaceConnectionId, next: ConnectionState): void {
	let workspace = byWorkspace.get(workspaceName)
	if (!workspace) {
		workspace = new Map()
		byWorkspace.set(workspaceName, workspace)
	}
	workspace.set(id, next)
}

/** Connections shown on Edit / create Connections step. */
export function connectionsFor(workspaceName: string): WorkspaceConnection[] {
	const github = stateFor(workspaceName, "github")
	const gitlab = stateFor(workspaceName, "gitlab")
	return [
		{
			id: "github",
			label: "GitHub",
			connected: github.connected,
			...(github.connected && github.account ? { account: github.account } : {}),
		},
		{
			id: "gitlab",
			label: "GitLab",
			connected: gitlab.connected,
			...(gitlab.connected && gitlab.account ? { account: gitlab.account } : {}),
		},
	]
}

export function isGitHubConnected(workspaceName: string): boolean {
	return stateFor(workspaceName, "github").connected
}

export function isGitLabConnected(workspaceName: string): boolean {
	return stateFor(workspaceName, "gitlab").connected
}

/** Prototype: mark GitHub connected after the OAuth browser round-trip. */
export function markGitHubConnected(workspaceName: string, account = DEFAULT_GITHUB_ACCOUNT): void {
	setState(workspaceName, "github", { connected: true, account })
}

/** Prototype: mark GitLab connected after the OAuth browser round-trip. */
export function markGitLabConnected(workspaceName: string, account = DEFAULT_GITLAB_ACCOUNT): void {
	setState(workspaceName, "gitlab", { connected: true, account })
}

/** Prototype: disconnect GitHub (tests / host demos). */
export function markGitHubDisconnected(workspaceName: string): void {
	setState(workspaceName, "github", { connected: false })
}

/** Prototype: disconnect GitLab (tests / host demos). */
export function markGitLabDisconnected(workspaceName: string): void {
	setState(workspaceName, "gitlab", { connected: false })
}

/** Connected app ids for a workspace (create-flow summary). */
export function connectedConnectionIds(workspaceName: string): string[] {
	return connectionsFor(workspaceName)
		.filter((connection) => connection.connected)
		.map((connection) => connection.id)
}

/** Reset mock connection state between tests. */
export function resetWorkspaceConnections(): void {
	byWorkspace.clear()
	byWorkspace.set(
		"storefront-redesign",
		new Map([
			["github", { connected: true, account: DEFAULT_GITHUB_ACCOUNT }],
			["gitlab", { connected: false }],
		]),
	)
	byWorkspace.set(
		"payments-api",
		new Map([
			["github", { connected: false }],
			["gitlab", { connected: false }],
		]),
	)
}
