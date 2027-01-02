import { existsSync, readFileSync } from "node:fs"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { MCP_STATUS_EVENT, type McpStatusSnapshot } from "pi-mcp-adapter"
import { getMe } from "../../api/me.js"
import type { PromptStorageSource } from "../../api/org-settings.js"
import { getOrganization, type Organization, verifyApiKey } from "../../api/organizations.js"
import { resolveGatewayCredentials } from "../../auth/gateway-credentials.js"
import { type ApiKeySource, getApiKeySource, getEnvironmentApiKey, getSavedApiKey, loadConfig } from "../../config.js"
import { isKimchiProvider, KIMCHI_PROVIDER_ID } from "../../kimchi-provider.js"
import { getOrgPolicy, getOrgPolicyStatus } from "../../org-policy.js"
import { refFromModel } from "../../shared/model-ref.js"
import { getVersion } from "../../utils.js"
import { isAutoRoutedModel } from "../auto-model/constants.js"
import { resolveEffectiveModel } from "../auto-model/state.js"
import { getKimchiAuthPath } from "../login/flow.js"
import { createStatusPanelComponent } from "./panel.js"
import { setActiveStatusIdentityRefresher } from "./refresh.js"

export const STATUS_COMMAND_DESCRIPTION = "Show version, login, session, model, and MCP status"

/** Connected = tools available; cached counts as usable. */
const MCP_CONNECTED_STATUSES = new Set(["connected", "cached"])
const MCP_DISABLED_STATUS = "disabled"
/**
 * The failed bucket: "failed" and "needs-auth" are the two error states;
 * "not-connected" is a server that is present but unusable, so it counts here
 * too rather than disappearing from the summary.
 */
const MCP_FAILED_STATUSES = new Set(["failed", "needs-auth", "not-connected"])

/** Summary counts for the MCP row of the Status panel. */
export interface McpCounts {
	connected: number
	disabled: number
	failed: number
}

interface StatusRowsDeps {
	version: string
	loginMethod: string
	organization: Organization | undefined
	policy?: string
	promptStorage?: string
	email: string | undefined
	sessionName: string | undefined
	sessionId: string | undefined
	cwd: string
	modelRef: string
	isAuto: boolean
	/** Concrete model id the Auto router last resolved for this session, if any. */
	resolvedModelId?: string
	mcp: McpCounts | undefined
}

/** Column width for the `Label:` value gutter. */
const LABEL_WIDTH = 16

/**
 * Two blocks separated by a blank row: identity (version, login, org, email)
 * then session (name, id, cwd, model, MCP). Labels are padded to a fixed
 * gutter; the MCP row points at `/mcp` for details.
 */
export function buildStatusRows(deps: StatusRowsDeps): string[] {
	const row = (label: string, value: string): string => `${label.padEnd(LABEL_WIDTH)}${value}`

	const identityRows = [row("Version:", deps.version), row("Login method:", deps.loginMethod)]
	if (deps.organization) {
		identityRows.push(row("Organization:", `${deps.organization.name} (${deps.organization.id})`))
	}
	if (deps.email) identityRows.push(row("Email:", deps.email))
	identityRows.push(row("Prompt storage:", deps.promptStorage ?? "unavailable"))
	if (deps.policy) identityRows.push(row("Org policy:", deps.policy))

	const sessionRows = [
		row("Session name:", deps.sessionName ?? "(unnamed — use /name to add a name)"),
		row("Session ID:", deps.sessionId ?? "unknown"),
		row("cwd:", deps.cwd),
		row("Model:", `${deps.modelRef}${deps.isAuto ? ` (${deps.resolvedModelId ?? "auto"})` : ""}`),
	]
	if (deps.mcp) {
		sessionRows.push(
			row(
				"MCP servers:",
				`${deps.mcp.connected} connected, ${deps.mcp.disabled} disabled, ${deps.mcp.failed} failed · /mcp`,
			),
		)
	} else {
		sessionRows.push(row("MCP servers:", "unavailable · /mcp"))
	}
	return [...identityRows, "", ...sessionRows]
}

/**
 * Count statuses into the connected/disabled/failed buckets. The status union
 * is closed (see McpServerRuntimeStatus), so connected+disabled+failed always
 * sum to the server total.
 */
export function summarizeMcpSnapshot(snapshot: McpStatusSnapshot): McpCounts {
	let connected = 0
	let disabled = 0
	let failed = 0
	for (const server of snapshot.servers) {
		if (server.status === MCP_DISABLED_STATUS || server.disabled) disabled++
		else if (MCP_CONNECTED_STATUSES.has(server.status)) connected++
		else if (MCP_FAILED_STATUSES.has(server.status)) failed++
	}
	return { connected, disabled, failed }
}

/** Third-party providers from pi's auth.json — kimchi providers excluded. */
function thirdPartyProviders(authPath: string): string[] {
	if (!existsSync(authPath)) return []
	try {
		const creds = JSON.parse(readFileSync(authPath, "utf-8")) as Record<string, unknown>
		return Object.keys(creds).filter((provider) => !isKimchiProvider(provider))
	} catch {
		return []
	}
}

/** True when auth.json holds the kimchi-dev OAuth credential (Kimchi SSO login). */
function hasKimchiSsoCredential(authPath: string): boolean {
	if (!existsSync(authPath)) return false
	try {
		const creds = JSON.parse(readFileSync(authPath, "utf-8")) as Record<string, { type?: unknown } | undefined>
		return creds[KIMCHI_PROVIDER_ID]?.type === "oauth"
	} catch {
		return false
	}
}

/**
 * Browser login and the pasted-key flow both persist the same platform key in
 * config.json, so "Kimchi account" is indistinguishable from a saved key; only
 * an env-only key is recognisably an API-key session.
 *
 * configApiKey must be the key persisted in config files only (see
 * getSavedApiKey) — not loadConfig().apiKey, which already has the env
 * override merged in and would make every env session look like "Kimchi
 * account". A differing KIMCHI_API_KEY overrides the saved key for actual
 * requests (see getApiKeyMismatchWarning in config.ts), so it is surfaced first.
 *
 * Precedence: env override (KIMCHI_API_KEY set and differs from saved key) →
 * Kimchi account (config key present) →
 * Kimchi API key (KIMCHI_API_KEY environment, only when no config key) →
 * Kimchi SSO (kimchi-dev OAuth credential in auth.json) →
 * third-party provider → not logged in.
 */
export function resolveLoginMethod(deps: {
	envApiKey: string | undefined
	configApiKey: string | undefined
	apiKeySource: ApiKeySource
	authPath: string
}): string {
	if (deps.envApiKey && deps.configApiKey && deps.envApiKey !== deps.configApiKey)
		return "Kimchi API key (KIMCHI_API_KEY environment, overrides saved key)"
	if (deps.configApiKey) return "Kimchi account"
	if (deps.apiKeySource === "environment" && deps.envApiKey) return "Kimchi API key (KIMCHI_API_KEY environment)"
	const others = thirdPartyProviders(deps.authPath)
	// SSO login clears the config key and keeps only the auth.json OAuth
	// credential — without this branch an SSO session reported "Not logged in".
	if (hasKimchiSsoCredential(deps.authPath)) {
		return others.length > 0 ? `Kimchi SSO · third-party: ${others.join(", ")}` : "Kimchi SSO"
	}
	if (others.length > 0) return `Third-party provider (${others.join(", ")})`
	return "Not logged in"
}

/** Account identity fetched in the background for the credential currently in use. */
interface Identity {
	apiKey: string
	/** SSO organization routing id — part of the change-detection key with apiKey. */
	organizationId?: string
	email?: string
	organization?: Organization
}

/** Bound on awaiting an in-flight identity refetch before rendering /status. */
const IDENTITY_ROW_WAIT_MS = 3000

/** Data the extension collects between `/status` invocations. */
export interface StatusSources {
	identity?: Pick<Identity, "email" | "organization">
	mcp?: McpStatusSnapshot
}

function isMcpStatusSnapshot(data: unknown): data is McpStatusSnapshot {
	return typeof data === "object" && data !== null && Array.isArray((data as { servers?: unknown }).servers)
}

/** Share MCP status listening without exposing server details to consumers. */
export function listenToMcpStatus(pi: ExtensionAPI, listener: (snapshot: McpStatusSnapshot) => void): () => void {
	return pi.events.on(MCP_STATUS_EVENT, (data) => {
		if (isMcpStatusSnapshot(data)) listener(data)
	})
}

function policyStatusLabel(): string | undefined {
	const status = getOrgPolicyStatus()
	switch (status.kind) {
		case "no-credential":
			return undefined
		case "unavailable":
			return status.reason === "missing-org"
				? "Unavailable — sign in again and select an organization"
				: `Unavailable${status.orgId ? ` (${status.orgId})` : ""}`
		case "fresh":
		case "cached":
			return `${status.kind === "fresh" ? "Fetched" : "Cached"} · ${status.orgId} · ${new Date(status.fetchedAt).toISOString()}${status.kind === "fresh" && status.cacheWriteFailed ? " · cache not saved" : ""}`
	}
}

const PROMPT_STORAGE_SCOPE_LABELS: Record<PromptStorageSource, string> = {
	ORGANIZATION: "organization default",
	TEAM: "team",
	USER: "user",
	API_KEY: "API key",
}

/** Missing and unresolved policy is not a verdict that storage is off. */
function promptStorageStatusLabel(): string {
	const storage = getOrgPolicy()?.promptStorage
	if (!storage) return "unavailable"
	const resolved = `${storage.enabled ? "enabled" : "disabled"} · ${PROMPT_STORAGE_SCOPE_LABELS[storage.source]}`
	const status = getOrgPolicyStatus()
	if (status.kind !== "cached") return resolved
	return `${resolved} · cached, last confirmed ${new Date(status.fetchedAt).toISOString()}; current state unavailable`
}

export function gatherStatusRows(ctx: ExtensionContext, sources: StatusSources = {}): string[] {
	const envApiKey = getEnvironmentApiKey()

	const model = ctx.model
	const modelRef = model ? refFromModel(model) : "(no model selected)"
	// Auto is a virtual model: the backend stamps the concrete pick per response
	// (tracked in auto-model/state.ts). Surface the last resolved pick; the row
	// falls back to "(auto)" until one lands.
	const effective = isAutoRoutedModel(model)
		? resolveEffectiveModel(model, ctx.sessionManager.getSessionId())
		: undefined
	const resolvedModelId = effective && model && effective.id !== model.id ? effective.id : undefined

	return buildStatusRows({
		version: getVersion(),
		loginMethod: resolveLoginMethod({
			envApiKey,
			configApiKey: getSavedApiKey(),
			apiKeySource: getApiKeySource(),
			authPath: getKimchiAuthPath(),
		}),
		organization: sources.identity?.organization,
		policy: policyStatusLabel(),
		promptStorage: promptStorageStatusLabel(),
		email: sources.identity?.email,
		sessionName: ctx.sessionManager.getSessionName(),
		sessionId: ctx.sessionManager.getSessionId(),
		cwd: ctx.cwd,
		modelRef,
		isAuto: isAutoRoutedModel(model),
		resolvedModelId,
		mcp: sources.mcp ? summarizeMcpSnapshot(sources.mcp) : undefined,
	})
}

export default function statusExtension(pi: ExtensionAPI): void {
	// Per-instance state: pi rebinds extensions on /new, /resume, fork and
	// /reload, so each session starts from a clean slate.
	let identity: Identity | undefined
	let mcpSnapshot: McpStatusSnapshot | undefined

	/**
	 * The most recent refetch — an unchanged credential still awaits a login-
	 * triggered refetch that is already in flight, so /status never renders
	 * rows the push was about to fill.
	 */
	let latestIdentityRefresh: Promise<void> = Promise.resolve()

	/**
	 * Best-effort fetch of email and organization for the active credential.
	 * Refetches when the credential changes (e.g. after /login or /logout) and
	 * resolves when the fetches settle so the /status handler can await a
	 * just-triggered refetch instead of showing pre-login rows.
	 */
	const refreshIdentity = async (): Promise<void> => {
		// API key or the SSO credential in auth.json — an OAuth login must show
		// identity rows too (config.apiKey alone is "" for SSO users).
		const credentials = resolveGatewayCredentials({ apiKey: getEnvironmentApiKey() ?? loadConfig().apiKey })
		if (!credentials.token) {
			identity = undefined
			return
		}
		if (identity?.apiKey === credentials.token && identity?.organizationId === credentials.organizationId) {
			return latestIdentityRefresh
		}
		// Writes go to this object, so a fetch for a superseded credential cannot
		// overwrite the identity of the current one. The SSO credential carries
		// the organization picked at login — seed it so the row renders
		// immediately and survives an identity-fetch failure.
		const current: Identity = {
			apiKey: credentials.token,
			organizationId: credentials.organizationId,
			...(credentials.organizationId && credentials.organizationName
				? { organization: { id: credentials.organizationId, name: credentials.organizationName } }
				: {}),
		}
		identity = current
		// SSO requests carry the organization routing header; without it the
		// platform API cannot attribute an OAuth bearer and the rows never land.
		const organizationId = credentials.organizationId
		const refresh = Promise.allSettled([
			getMe(credentials.token, { organizationId }).then((me) => {
				current.email = me.email
			}),
			verifyApiKey(credentials.token, { organizationId })
				.then(({ organizationId: verifiedId }) => getOrganization(credentials.token, verifiedId, { organizationId }))
				.then((organization) => {
					// The detail endpoint ships an empty name for nameless orgs (the
					// personal one — verified against production): keep the
					// credential-seeded organization instead of blanking the row.
					if (organization.name.trim().length > 0) current.organization = organization
				}),
		]).then(() => {})
		latestIdentityRefresh = refresh
		await refresh
	}
	setActiveStatusIdentityRefresher(() => {
		void refreshIdentity()
	})

	pi.on("session_start", () => {
		void refreshIdentity()
	})
	listenToMcpStatus(pi, (snapshot) => {
		mcpSnapshot = snapshot
	})
	pi.registerCommand("status", {
		description: STATUS_COMMAND_DESCRIPTION,
		handler: async (_args, ctx) => {
			// Print and JSON modes have no UI surface; notify would be a no-op.
			if (!ctx.hasUI) return
			// Pick up a credential that changed mid-session (e.g. /login); await
			// the refetch (bounded) so the fresh rows show on this open.
			const boundedWait = new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, IDENTITY_ROW_WAIT_MS)
				timer.unref?.()
			})
			await Promise.race([refreshIdentity(), boundedWait])
			const rows = gatherStatusRows(ctx, { identity, mcp: mcpSnapshot })
			if (ctx.mode === "tui") {
				await ctx.ui.custom<void>((_tui, theme, _kb, done) => createStatusPanelComponent(theme, rows, done))
				return
			}
			ctx.ui.notify(rows.join("\n"), "info")
		},
	})
}
