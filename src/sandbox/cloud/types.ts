/** `archived` is a deleted workspace (restorable in the console); only unfiltered listings return it. */
export type WorkspaceStatus =
	| "active"
	| "starting"
	| "idle"
	| "hibernated"
	| "archived"
	| "completed"
	| "deleting"
	| "failed"
	| "terminated"

export interface Workspace {
	id: string
	name: string
	createdAt: Date
	lastActivityAt: Date
	status: WorkspaceStatus
	host?: string
	/** Pod CPU request in millicores (1500 = 1.5 vCPU). Provisioned size, not live utilization. */
	cpuMillicores?: number
	/** Pod memory request in bytes. Provisioned size, not live utilization. */
	ramBytes?: number
	/** Persistent-volume claim size in bytes. */
	pvcSizeBytes?: number
}

/**
 * Current consumption vs. limits for one quota scope (organization or user).
 * Mirrors the server's `ResourceUsage` proto message. Fields are optional so
 * partial responses from older control planes degrade gracefully.
 */
export interface ResourceUsage {
	/** Sandboxes (workspaces) currently counted against the quota. */
	currentSandboxes?: number
	maxSandboxes?: number
	currentCpuMillicores?: number
	maxCpuMillicores?: number
	currentRamBytes?: number
	maxRamBytes?: number
	/** Persistent-volume storage currently counted against the quota, in bytes. */
	currentPvcSizeBytes?: number
	/** Maximum persistent-volume storage allowed by the quota, in bytes. */
	maxPvcSizeBytes?: number
}

/** Org/user quota usage returned by the control plane's `quotas:usage` endpoint. */
export interface QuotaUsage {
	orgUsage?: ResourceUsage
	userUsage?: ResourceUsage
}

/**
 * Workspace resource requests — Kubernetes quantity strings
 * (e.g. "250m", "1Gi", "20Gi"). Carries both the raw form as authored in
 * `kimchi_workspace.yaml` and the validated/normalized form sent on the wire.
 */
export interface WorkspaceResourcesConfig {
	cpu?: string
	memory?: string
	pvcSize?: string
}

/** Field names accepted under `resources:` — single source of truth for file parsing and quantity validation. */
export const WORKSPACE_RESOURCE_FIELDS = ["cpu", "memory", "pvcSize"] as const

/** Field names accepted under `egressPolicy:` — single source of truth for file parsing and validation. */
export const EGRESS_POLICY_FIELDS = ["denyByDefault", "allowed", "denied"] as const

/**
 * Outbound network policy of a workspace, enforced by the in-pod sidekick
 * proxy. `denyByDefault` is tri-state: absent keeps the server's default
 * (fail-closed — only `allowed` destinations pass); explicit `false`
 * requests the default-allow posture. `denied` always wins over `allowed`.
 */
export interface EgressPolicyConfig {
	denyByDefault?: boolean
	allowed?: string[]
	denied?: string[]
}

/**
 * Create-time workspace parameters sent under `spec` on workspace upserts.
 * Mirrors the control-plane WorkspaceSpec message (workspaces_api.proto):
 * resources / dependencies / egressPolicy.
 */
export interface WorkspaceSpecConfig {
	resources?: WorkspaceResourcesConfig
	dependencies?: string[]
	egressPolicy?: EgressPolicyConfig
}

export interface WorkspaceCredentials {
	connectToken: string
	expiresAt: string
	wsUrl: string
	host: string
}

export interface AuthenticateOptions {
	/**
	 * Override the cloud API endpoint (used by tests). Resolution order:
	 * 1. this option
	 * 2. `KIMCHI_REMOTE_ENDPOINT` env-var (for dev / mock-server testing)
	 * 3. the region's API origin (`https://api.cast.ai` for the US region)
	 */
	endpoint?: string
	/**
	 * Override global fetch (used by tests).
	 */
	fetch?: typeof globalThis.fetch
	/**
	 * Git personal access token to forward to the workspace so it
	 * can push/pull on behalf of the user.
	 */
	gitToken?: string
	/**
	 * Create-time workspace spec (resources, dependencies, egress policy)
	 * sent nested under `spec` on workspace-create PUTs. All three sections
	 * are create-time-only server-side: resources are immutable (a re-PUT
	 * with changed values 400s), dependencies and egressPolicy are silently
	 * ignored on upsert — only pass when minting a new workspace, never on
	 * re-auth of an existing one.
	 */
	spec?: WorkspaceSpecConfig
	/**
	 * Name of the organization workspace template to base the workspace on.
	 * The server resolves it to a snapshot of the template's values at
	 * creation time (workspaces_api.proto: template_name). Create-time-only
	 * and immutable afterwards; the server rejects it together with
	 * `spec` on create, except for `spec.secretMappings`. Only pass when minting a new
	 * workspace.
	 */
	templateName?: string
	/**
	 * The credentials to inject, as env name → secret id (create-time-only,
	 * sent as `spec.secretMappings`). Unset injects every credential of the
	 * caller; an empty map injects none. May be combined with `templateName`.
	 */
	secretMappings?: Record<string, string>
}

export interface AuthenticateWorkspaceProbeOptions extends AuthenticateOptions {
	/** Cancels the read-only verify, workspace lookup, and token exchange. */
	signal?: AbortSignal
}

/** Identity resolved by verifying an API key (`workspace-tokens:verifyKey`). */
export interface VerifiedKey {
	/** Organization the key is scoped to. */
	organizationId: string
	/**
	 * The key owner's user id — the value the workspaces API filters on as
	 * `creatorId`. Optional: older control planes may omit it; consumers that
	 * need it (listWorkspaces) enforce presence at the point of use.
	 */
	userId?: string
}

export interface ListWorkspacesOptions extends AuthenticateOptions {
	signal?: AbortSignal
	/**
	 * Pre-resolved organization id. The ids are consumed atomically: unless
	 * BOTH are provided, both are re-resolved from a fresh verifyKey call — a
	 * caller can never pair its own userId with the key's orgId (or vice versa).
	 * The ids only build the URL. The SSO org header always comes from the
	 * credentials, so the gatekeeper authorizes in the org the user picked.
	 */
	orgId?: string
	/** Pre-resolved user id — the listing is creator-filtered to this workspace owner. See orgId. */
	userId?: string
	/** Server-side status filter, one `statuses` param per value. Unset or empty lists every status. */
	statuses?: readonly string[]
}

export interface GetQuotaUsageOptions extends AuthenticateOptions {
	signal?: AbortSignal
	/** Pre-resolved organization id — skips the verifyKey round-trip. */
	orgId?: string
}

/**
 * Preset creation parameters carried by a workspace template (TemplateSpec in
 * workspacetemplates_api.proto). Surfaced read-only when a template is
 * selected in the setup dialog; the server expands the full spec (including
 * initScript/files, not mapped here) at workspace creation time.
 */
export interface WorkspaceTemplateSpecPreview {
	resources?: WorkspaceResourcesConfig
	dependencies?: string[]
	egressPolicy?: EgressPolicyConfig
}

/**
 * Organization-scoped workspace template (curated preset of workspace
 * creation parameters). Only the picker-relevant fields are mapped; the
 * server expands the full TemplateSpec when a workspace references the
 * template by name at creation time.
 */
export interface WorkspaceTemplateSummary {
	id: string
	/** Unique within the organization; workspaces reference it by this name. */
	name: string
	/** Free-form purpose, shown when listing. */
	description: string
	/** The template's preset parameters (catalog content; read on list). */
	spec?: WorkspaceTemplateSpecPreview
}

export interface ListWorkspaceTemplatesOptions extends AuthenticateOptions {
	signal?: AbortSignal
	/** Pre-resolved organization id — skips the verifyKey round-trip. */
	orgId?: string
}

export interface ListSecretsOptions extends AuthenticateOptions {
	signal?: AbortSignal
	orgId: string
}

/** Display metadata of a stored secret. */
export interface SecretSummary {
	id: string
	name: string
	hostPattern: string
}

export interface WaitForWorkspaceReadyOptions {
	connectToken: string
	wsUrl: string
	signal?: AbortSignal
	timeoutMs?: number
	pollIntervalMs?: number
	probeTimeoutMs?: number
	wsPath?: string
	onTick?: (info: { elapsedMs: number; lastError?: string }) => void
	// biome-ignore lint/suspicious/noExplicitAny: tests inject a fake WebSocket constructor
	_WebSocket?: any
}

export class RemoteAuthError extends Error {
	constructor(
		message: string,
		public readonly statusCode: number,
		/** The server's own `message` from a JSON error body, when it sent one. */
		public readonly serverMessage?: string,
	) {
		super(message)
		this.name = "RemoteAuthError"
	}
}

export class RemoteNetworkError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "RemoteNetworkError"
	}
}

/**
 * Thrown when the cloud API rejects a request because the user's resource
 * quota is exhausted (HTTP 429 with a quota body, e.g. "user CPU limit
 * exceeded"). Carries an already user-facing message — surfaced verbatim
 * instead of being wrapped in "Authentication failed: ...".
 */
export class RemoteQuotaError extends RemoteNetworkError {
	constructor(
		message: string,
		public readonly statusCode: number,
	) {
		super(message)
		this.name = "RemoteQuotaError"
	}
}
