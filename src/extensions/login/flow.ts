import { resolve } from "node:path"
import type { Api, Model } from "@earendil-works/pi-ai"
import { getModels } from "@earendil-works/pi-ai/compat"
import {
	type ExtensionAPI,
	type ExtensionContext,
	ExtensionSelectorComponent,
	LoginDialogComponent,
	type ModelRuntime,
	OAuthSelectorComponent,
	type ModelRegistry as PiModelRegistry,
	readStoredCredential,
} from "@earendil-works/pi-coding-agent"
import { type Component, Container, type TUI } from "@earendil-works/pi-tui"
import { loginAuthPath } from "../../auth/gateway-credentials.js"
import { refreshOrgPolicyAfterLogin } from "../../auth/org-policy-lifecycle.js"
import { shouldReusePreparedOAuthCredential } from "../../auth/short-lived-credential-handoff.js"
import { authenticateViaBrowser } from "../../cli-auth/index.js"
import { kimchiSsoExtensionOAuth, loginWithKimchiOauth } from "../../cli-auth/oauth.js"
import {
	clearApiKey,
	endpointsForRegion,
	getApiKeyMismatchWarning,
	getApiKeySource,
	loadConfig,
	type WriteApiKeyOptions,
	writeApiKey,
	writeRegion,
} from "../../config.js"
import { markCredentialStale } from "../../credential-staleness.js"
import { CODEX_PROVIDER_ID, isKimchiProvider, KIMCHI_PROVIDER_ID } from "../../kimchi-provider.js"
import {
	applyOrganizationHeader,
	isTransientModelsError,
	ModelsFetchError,
	type PiModelConfig,
	syncProviderModels,
	updateModelsConfig,
} from "../../models.js"
import { resolveOAuthLoginConfig, setPendingOAuthRegion } from "../../oauth-config.js"
import { syncOAuthCredentialToKimchiProviders, syncPiAuth } from "../../pi-auth.js"
import {
	isRegionId,
	type KimchiRegion,
	normalizeSelfHostedBaseUrl,
	REGIONS,
	type RegionId,
	type SelfHostedEndpoints,
	selectableRegions,
} from "../../regions.js"
import { discoveryFailureMessage, fetchSelfHostedEndpoints } from "../../self-hosted-discovery.js"
import { GATED_DEFAULT_MODEL_CANDIDATES, isAutoRoutedModel } from "../auto-model/constants.js"
import { refreshBillingStatusFromConfig } from "../billing/status.js"
import { requestStatusIdentityRefresh } from "../status/refresh.js"
import { filterCodexSubscription } from "./codex-gateway.js"

export const KIMCHI_ACCOUNT_LABEL = "Use a Kimchi account"
export const KIMCHI_API_KEY_LABEL = "Use a Kimchi API key"
export const KIMCHI_SSO_LABEL = "Sign in with SSO"
export const SUBSCRIPTION_LABEL = "Use a subscription"

let browserLoginLinkSeq = 0

export function getKimchiAuthPath(): string {
	const agentDir = process.env.KIMCHI_CODING_AGENT_DIR
	return agentDir ? loginAuthPath(agentDir) : "auth.json"
}

export function formatKimchiLoginSuccessMessage(modelId?: string): string {
	const selectedModel = modelId ? ` Selected ${modelId}.` : ""
	return `Logged in to Kimchi.${selectedModel} Credentials saved to ${getKimchiAuthPath()}`
}

/**
 * Format the browser-login URL as a feedback message the user can act on when
 * the auto-opened browser landed in the wrong app/profile.
 *
 * The URL is wrapped as an OSC 8 terminal hyperlink so the user can right-click
 * "Copy Link" (or Cmd/Ctrl-click) and get the *complete* URL; selecting the
 * raw wrapped text injects a newline at the wrap point that corrupts the `state`
 * query param on paste.
 *
 * Two details make the wrapped link behave as a single link:
 *  - BEL terminator (`\x07`), mirroring upstream `LoginDialogComponent.showAuth`,
 *    rather than pi-tui's exported `hyperlink()` which uses the ST terminator
 *    (`\x1b\\`); pi-tui's own line-wrapper documents that ST leaves only the
 *    first wrapped physical line clickable in some terminals.
 *  - a unique `id=` param so the terminal treats the wrapped rows as ONE link
 *    and highlights the whole URL on hover (without it, each wrapped segment is a
 *    separate link and only the row under the cursor lights up). pi-tui's wrapper
 *    preserves the param when it re-opens the link on continuation rows.
 */
export function formatKimchiLoginLink(url: string): string {
	browserLoginLinkSeq += 1
	const id = `kimchi-login-${browserLoginLinkSeq}`
	return `\x1b]8;id=${id};${url}\x07${url}\x1b]8;;\x07`
}

export function formatBrowserLoginMessage(url: string): string {
	return `If the wrong browser or profile opened, right-click this link, choose "Copy Link", and open it in the correct one:\n${formatKimchiLoginLink(url)}`
}

export type ExtensionOAuthConfig = NonNullable<Parameters<ExtensionAPI["registerProvider"]>[1]>["oauth"]

/**
 * Kimchi provider auth for `kimchi-dev` and `kimchi-dev/*` sub-providers.
 *
 * `refreshToken`/`getApiKey` are credential-shape driven and shared by every
 * login method: real OAuth refresh against the region's Auth0 token endpoint.
 */
export function createKimchiProviderOAuth(authPath: string, owner?: object): ExtensionOAuthConfig {
	const ssoOAuth = kimchiSsoExtensionOAuth(() => loadConfig().region, {
		shouldReuseCredential: owner
			? (credential) => shouldReusePreparedOAuthCredential(authPath, credential, owner)
			: undefined,
		onInvalidGrant: (credential) => {
			// The refresh token is dead — requests will start 401ing. Mark the
			// provider (and the concrete key) stale so auth_status and warnings
			// surface "sign in again" instead of silently failing turns.
			markCredentialStale(undefined, KIMCHI_PROVIDER_ID)
			if (credential.access) markCredentialStale(credential.access, KIMCHI_PROVIDER_ID)
		},
	})
	return {
		name: "Sign in with SSO",
		login: (callbacks) => ssoOAuth.login(callbacks),
		refreshToken: ssoOAuth.refreshToken,
		getApiKey: (credentials) => credentials.access,
	}
}

/**
 * Activate OAuth credentials for every Kimchi provider on a standalone
 * ModelRuntime — the wiring the TUI gets from the login extension's
 * `pi.registerProvider(..., { oauth })` calls. Without it, pi's auth
 * resolution (`checkProviderAuth`) only activates providers whose
 * `auth.oauth` is declared, so an SSO login would see zero available Kimchi
 * models on a bare runtime. Idempotent; wraps `refresh` so sub-providers
 * created by a catalog refresh (updateModelsConfig) get registered too.
 */
/**
 * The installOAuth callback for mid-session model-config refreshes — the
 * startup's own wiring, reusable after boot (see refreshModelConfigForLookup).
 */
export function sessionInstallOAuth(agentDir: string): (runtime: ModelRuntime) => void {
	const authPath = loginAuthPath(agentDir)
	return (runtime) => installKimchiOAuth(runtime, authPath)
}

export function installKimchiOAuth(runtime: ModelRuntime, authPath: string, owner: object = runtime): void {
	const kimchiOAuth = createKimchiProviderOAuth(authPath, owner)
	const registered = new Set<string>()
	const ensureRegistered = (): void => {
		const providerIds = new Set(
			runtime
				.getProviders()
				.map((provider) => provider.id)
				.filter(isKimchiProvider),
		)
		providerIds.add(KIMCHI_PROVIDER_ID)
		for (const providerId of providerIds) {
			if (registered.has(providerId)) continue
			runtime.registerProvider(providerId, { oauth: kimchiOAuth })
			registered.add(providerId)
		}
	}
	ensureRegistered()
	const baseRefresh = runtime.refresh.bind(runtime)
	runtime.refresh = async (options) => {
		const result = await baseRefresh(options)
		const registeredBefore = registered.size
		ensureRegistered()
		// registerProvider requeues availability asynchronously; settle it with a
		// second offline refresh so the returned snapshot reflects the new
		// registrations.
		if (registered.size > registeredBefore) await baseRefresh({ ...options, allowNetwork: false })
		return result
	}
}

type AuthSelectorProvider = ConstructorParameters<typeof OAuthSelectorComponent>[1][number]
type AuthStatus = ReturnType<PiModelRegistry["getProviderAuthStatus"]>

interface AuthStorageLike {
	getOAuthProviders?(): Array<{ id: string; name: string; usesCallbackServer?: boolean }>
	login?(
		provider: string,
		callbacks: {
			onAuth(info: { url: string; instructions?: string }): void
			onDeviceCode(info: Parameters<LoginDialogComponent["showDeviceCode"]>[0]): void
			onPrompt(prompt: { message: string; placeholder?: string }): Promise<string>
			onProgress?(message: string): void
			onManualCodeInput?(): Promise<string>
			onSelect(prompt: { message: string; options: Array<{ id: string; label: string }> }): Promise<string | undefined>
			signal?: AbortSignal
		},
	): Promise<unknown>
}

interface ProviderModelLike {
	id: string
	provider: string
}

interface ModelRegistryLike<TModel extends ProviderModelLike = ProviderModelLike> {
	authStorage?: AuthStorageLike
	refresh(): Promise<unknown>
	getAll(): TModel[]
	getAvailable(): TModel[]
	getProviderAuthStatus(providerId: string): AuthStatus
	getProvider?(
		providerId: string,
	): { id?: string; name?: string; auth?: { oauth?: { name?: string; login?: unknown } } } | undefined
	getRegisteredProviderIds?(): readonly string[]
	/** Resolve the credential Pi will use for a provider. */
	getApiKeyForProvider?(providerId: string): Promise<string | undefined>
}

export const REGION_SELECTOR_TITLE = "Select region:"

/** Title of the self-hosted console-URL prompt (no stored URL to offer). */
export const SELF_HOSTED_CONSOLE_URL_PROMPT = "Self-hosted Kimchi console URL:"

/**
 * Prompt for the self-hosted console URL, re-prompting until the input parses
 * as an http(s) URL AND the install serves its discovery document at
 * `<url>/env/endpoints.json` (see src/self-hosted-discovery.ts) — the only
 * self-hosted flow: without the document there are no endpoints to log in
 * with, so a missing/incomplete/unreachable one is an error, not a fallback.
 * Mirrors the API-key endpoint prompt: Esc (undefined) backs out; Enter on an
 * empty input keeps the stored console URL when one exists. Invalid input is
 * normalized exactly like KIMCHI_SELF_HOSTED_URL (trim, strip trailing
 * slashes, require http(s)).
 */
export async function promptSelfHostedEndpoints(options: {
	prompt: (title: string, placeholder?: string) => Promise<string | undefined>
	notifyError: (message: string) => void
	/** Progress notices: discovery check, discovered endpoints. */
	notifyStatus?: (message: string) => void
	/** Stored console URL offered as the Enter default, when one exists. */
	storedUrl?: string
	/** Test seam for the discovery fetch. */
	discoverEndpoints?: typeof fetchSelfHostedEndpoints
}): Promise<SelfHostedEndpoints | undefined> {
	const discover = options.discoverEndpoints ?? fetchSelfHostedEndpoints
	for (;;) {
		const title = options.storedUrl
			? `Self-hosted console URL (press Enter to use ${options.storedUrl}):`
			: SELF_HOSTED_CONSOLE_URL_PROMPT
		const input = await options.prompt(title, options.storedUrl ? "" : "https://your-kimchi-host.example.com")
		if (input === undefined) return undefined
		const normalized = normalizeSelfHostedBaseUrl(input)
		const consoleUrl = normalized ?? (!input.trim() && options.storedUrl ? options.storedUrl : undefined)
		if (!consoleUrl) {
			options.notifyError(
				input.trim()
					? `Invalid console URL "${input}" (expected an http(s) URL, e.g. https://kimchi.example.com)`
					: "A console URL is required for the self-hosted region, e.g. https://kimchi.example.com",
			)
			continue
		}

		options.notifyStatus?.(`Checking ${consoleUrl}/env/endpoints.json…`)
		const result = await discover(consoleUrl)
		if (result.status === "discovered") {
			options.notifyStatus?.(`Discovered endpoints — API ${result.endpoints.api}, LLM gateway ${result.endpoints.llm}.`)
			return result.endpoints
		}
		options.notifyError(discoveryFailureMessage(result))
	}
}

/**
 * Region selector shown before a Kimchi login, listing the current region first.
 * Esc returns to the auth-method selector.
 */
export function createRegionSelector(options: {
	currentRegion: RegionId
	onSelect: (region: RegionId) => void
	onBack: () => void
	/** Region list override (e.g. SSO login limits to regions with an OAuth tenant). */
	regions?: KimchiRegion[]
}): ExtensionSelectorComponent {
	const current = REGIONS[options.currentRegion]
	const regions = orderedLoginRegions(options.currentRegion, options.regions)
	const labels = regions.map((region) => (region === current ? `${region.label} \u2014 current` : region.label))
	return new ExtensionSelectorComponent(
		REGION_SELECTOR_TITLE,
		labels,
		(option) => options.onSelect(regions[labels.indexOf(option)]?.id ?? current.id),
		options.onBack,
	)
}

/**
 * Current region first, then the remaining selectable regions — the shared
 * ordering for the `/login` region selector and the `kimchi login` CLI menu.
 * `regions` overrides the candidate list (e.g. SSO login limits to regions
 * with an OAuth tenant).
 */
export function orderedLoginRegions(currentRegion: RegionId, regions?: KimchiRegion[]): KimchiRegion[] {
	const current = REGIONS[currentRegion]
	return [current, ...(regions ?? selectableRegions()).filter((region) => region.id !== current.id)]
}

/**
 * Whether the region selector presents an actual choice. Callers skip the
 * selector UI when false and use the configured region directly (e.g. `eu`
 * experimental-gated and the configured region already the default).
 */
export function regionChoiceRequired(currentRegion: RegionId): boolean {
	return selectableRegions().some((region) => region.id !== currentRegion)
}

/** Title of the auth-method selector — shared by the TUI selector and the
 * `kimchi login` CLI menu so both prompt with identical wording. */
export const LOGIN_METHOD_SELECTOR_TITLE = "Select authentication method:"

export type LoginMethodId = "sso" | "account" | "api-key" | "subscription"

export interface LoginMethodChoice {
	id: LoginMethodId
	label: string
}

/**
 * Shared auth-method menu for `/login` (and the startup gate) and the
 * `kimchi login` CLI: Kimchi SSO first (the recommended browser login) when
 * available, then account and API key. Keeping the ordering in one place
 * prevents the TUI and CLI menus from drifting apart.
 */
export function loginMethodChoices(options: {
	ssoAvailable: boolean
	/** Every caller passes its surface's capability explicitly. */
	includeApiKey: boolean
	/** Subscription OAuth needs a live-session dialog — TUI-only. */
	includeSubscription?: boolean
}): LoginMethodChoice[] {
	const choices: LoginMethodChoice[] = []
	if (options.ssoAvailable) choices.push({ id: "sso", label: KIMCHI_SSO_LABEL })
	choices.push({ id: "account", label: KIMCHI_ACCOUNT_LABEL })
	if (options.includeApiKey) choices.push({ id: "api-key", label: KIMCHI_API_KEY_LABEL })
	if (options.includeSubscription) choices.push({ id: "subscription", label: SUBSCRIPTION_LABEL })
	return choices
}

export function createLoginChoiceSelector(options: {
	onKimchiAccount: () => void
	onKimchiApiKey?: () => void
	/** Kimchi SSO: the recommended browser login. */
	onKimchiSso?: () => void
	onSubscription: () => void
	onCancel: () => void
}): ExtensionSelectorComponent {
	const choices = loginMethodChoices({
		ssoAvailable: !!options.onKimchiSso,
		includeApiKey: !!options.onKimchiApiKey,
		includeSubscription: true,
	})
	return new ExtensionSelectorComponent(
		LOGIN_METHOD_SELECTOR_TITLE,
		choices.map((choice) => choice.label),
		(option) => {
			switch (choices.find((choice) => choice.label === option)?.id) {
				case "sso":
					options.onKimchiSso?.()
					return
				case "subscription":
					options.onSubscription()
					return
				case "api-key":
					options.onKimchiApiKey?.()
					return
				default:
					options.onKimchiAccount()
			}
		},
		options.onCancel,
	)
}

function upstreamModelToPiConfig(m: Model<Api>, providerId: string): PiModelConfig {
	return {
		id: m.id,
		name: m.name,
		api: m.api,
		baseUrl: m.baseUrl,
		reasoning: m.reasoning,
		input: m.input,
		contextWindow: m.contextWindow,
		maxTokens: m.maxTokens,
		cost: m.cost,
		provider: providerId,
		compat: m.compat as PiModelConfig["compat"],
	}
}

export function formatSubscriptionNoModelsMessage(providerName: string): string {
	return `${providerName} login completed, but no models are available for your account. Check your subscription or contact your Kimchi administrator.`
}

export function formatSubscriptionCatalogRefreshMessage(providerName: string): string {
	return `${providerName} login completed, but its model catalog could not be refreshed. Retry or run /reload.`
}

export async function prePopulateSubscriptionModels(providerId: string): Promise<void> {
	// Codex models come from the gateway feed, never pi's hardcoded list.
	if (providerId === CODEX_PROVIDER_ID) return
	const piModels = getModels?.(providerId as Parameters<typeof getModels>[0]) ?? []
	if (piModels.length === 0) return

	const agentDir = process.env.KIMCHI_CODING_AGENT_DIR
	if (!agentDir) {
		console.warn("KIMCHI_CODING_AGENT_DIR environment variable is missing. Models cannot be cached.")
		return
	}

	const modelsJsonPath = resolve(agentDir, "models.json")
	const configs = piModels.map((m) => upstreamModelToPiConfig(m, providerId))
	const firstModel = piModels[0]
	syncProviderModels(modelsJsonPath, providerId, configs, {
		api: firstModel.api,
		baseUrl: firstModel.baseUrl,
	})
}

async function refreshKimchiModels(
	token: string,
	endpoint?: string,
	options: { allowCachedFallback?: boolean; requireActiveModels?: boolean; organizationId?: string } = {},
): Promise<void> {
	const agentDir = process.env.KIMCHI_CODING_AGENT_DIR
	if (!agentDir) return
	await updateModelsConfig(resolve(agentDir, "models.json"), token, { endpoint, ...options })
}

export function getKimchiProviderIds(modelRegistry: ModelRegistryLike): Set<string> {
	return new Set([
		KIMCHI_PROVIDER_ID,
		...modelRegistry
			.getAll()
			.map((model) => model.provider)
			.filter((providerId) => providerId.startsWith(`${KIMCHI_PROVIDER_ID}/`) && providerId !== CODEX_PROVIDER_ID),
	])
}

/** Persist Kimchi credentials for every provider in models.json and refresh Pi's
 * current registry. Pi's AuthStorage notices the auth.json revision change, so the
 * same running session resolves the new key without reaching into private runtime
 * fields or requiring a restart. */
export async function syncKimchiAuth(
	modelRegistry: ModelRegistryLike,
	token: string,
	/** Explicit login auth store, e.g. the one a logout coordinator already
	 *  resolved. Defaults to the current `loginAuthPath` resolution. */
	authPath?: string,
): Promise<void> {
	const agentDir = process.env.KIMCHI_CODING_AGENT_DIR
	if (!agentDir) {
		throw new Error("KIMCHI_CODING_AGENT_DIR is missing; Kimchi credentials cannot be synchronized")
	}

	await syncPiAuth(authPath ?? loginAuthPath(agentDir), resolve(agentDir, "models.json"), token)
	await modelRegistry.refresh()

	if (!modelRegistry.getApiKeyForProvider) return
	const unresolvedProviders: string[] = []
	const expectedKey = (getApiKeySource() === "environment" ? loadConfig().apiKey : token) || undefined
	for (const providerId of getKimchiProviderIds(modelRegistry)) {
		const resolvedKey = await modelRegistry.getApiKeyForProvider(providerId)
		if (resolvedKey !== expectedKey) {
			unresolvedProviders.push(providerId)
		}
	}
	if (unresolvedProviders.length > 0) {
		// This can happen when Kimchi was started with `--api-key`. That key stays in memory and takes
		// priority over auth.json, so logging in or out updates the file while the running session keeps
		// using the command-line key.
		throw new Error(`Kimchi did not activate the updated credentials for: ${unresolvedProviders.join(", ")}`)
	}
}

export interface KimchiBrowserLoginHost {
	modelRegistry: ModelRegistryLike
	setModel?: (model: ProviderModelLike) => Promise<unknown> | unknown
	/** Currently active model, used to decide whether login should keep it
	 *  (when it's already a Kimchi provider) or pick a fresh one. Returning
	 *  `undefined` means "nothing active" — login will then set the default. */
	getCurrentModel?: () => { provider: string; id?: string } | undefined
	showStatus?: (message: string) => void
	showError?: (message: string) => void
	addFeedback?: (message: string) => void
	onBrowserUrl?: (url: string) => void
	/** Abort the in-flight browser login (e.g. the login dialog was cancelled). */
	signal?: AbortSignal
}

export interface KimchiBrowserLoginOptions {
	reuseExistingToken?: boolean
	/** Region to log in to; persisted with the token. */
	region: RegionId
	/** Self-hosted endpoints (see src/self-hosted-discovery.ts): the
	 *  discovery document's values, or base-derived ones on the manual
	 *  fallback. Required when region is self-hosted — the login surfaces
	 *  resolve them via the console-URL prompt and pass them through. */
	selfHostedEndpoints?: SelfHostedEndpoints
}

export interface KimchiApiKeyLoginOptions {
	apiKey: string
	endpoint: string
	/** Region to log in to; persisted with the token. `endpoint` still wins for the LLM gateway. */
	region: RegionId
	/** Self-hosted endpoints (see src/self-hosted-discovery.ts): the
	 *  discovery document's values, or base-derived ones on the manual
	 *  fallback. Persisted instead of `llmEndpoint` (see
	 *  performKimchiApiKeyLogin) when region is self-hosted. */
	selfHostedEndpoints?: SelfHostedEndpoints
}

function formatKimchiTokenError(error: unknown, options: { saved: boolean }): string {
	const detail = error instanceof Error ? error.message : String(error)
	const savedSuffix = options.saved
		? " Your API key was saved; wait a moment and try again."
		: " No changes were saved."
	if (isTransientModelsError(error)) {
		return `Kimchi endpoint is unreachable or temporarily unavailable (${detail}). Check the endpoint and try again.${savedSuffix}`
	}
	if (error instanceof ModelsFetchError && error.status === 401) {
		return `Invalid API key. Please check your key and try again.${savedSuffix}`
	}
	return `Kimchi model refresh failed: ${detail}.${savedSuffix}`
}

/**
 * Apply the post-login model selection: keep a prior Kimchi model (login is a
 * credential/registry refresh, not a model switch), otherwise select the
 * catalog default and announce it. A preserved prior model stays silent — the
 * user already knows what they're running.
 */
async function applyPostLoginModel(host: KimchiBrowserLoginHost, providerModels: ProviderModelLike[]): Promise<void> {
	const priorModel = host.getCurrentModel?.()
	const priorKimchiModel = priorModel && isKimchiProvider(priorModel.provider) ? priorModel : undefined
	const selectedModel = priorKimchiModel
		? ({ id: priorKimchiModel.id ?? "", provider: priorKimchiModel.provider } as ProviderModelLike)
		: defaultLoginModel(providerModels)
	if (!priorKimchiModel) {
		await host.setModel?.(selectedModel)
	}
	// Announce the model whenever login auto-selected one: the catalog default
	// is dynamic, so the user can't predict it.
	const announceModel = priorKimchiModel ? undefined : selectedModel.id
	host.addFeedback?.(formatKimchiLoginSuccessMessage(announceModel))
}

/**
 * Resolve the catalog default for login, mirroring the auto-model extension's
 * fresh-session heir order: the Auto router when the catalog serves it, else
 * the gated flash candidates (orgs not served `auto`), else the first served
 * model. Keeping the order aligned means login and the next fresh session
 * land on the same default instead of login installing a model the fresh
 * session then rolls back.
 */
function defaultLoginModel(providerModels: ProviderModelLike[]): ProviderModelLike {
	return (
		providerModels.find((m) => isAutoRoutedModel(m)) ??
		GATED_DEFAULT_MODEL_CANDIDATES.reduce<ProviderModelLike | undefined>(
			(found, id) => found ?? providerModels.find((m) => m.id === id),
			undefined,
		) ??
		providerModels[0]
	)
}

async function configureKimchiToken(
	host: KimchiBrowserLoginHost,
	token: string,
	endpoint?: string,
	options: { strictFreshDiscovery?: boolean; persistConfig?: () => void; organizationId?: string } = {},
): Promise<boolean> {
	let refreshError: unknown
	try {
		await refreshKimchiModels(token, endpoint, {
			allowCachedFallback: !options.strictFreshDiscovery,
		})
	} catch (error) {
		refreshError = error
	}

	// Key-based logins carry no organization: drop a stale X-CastAi-Organization-Id
	// a previous Kimchi SSO login left in models.json (no-op when absent —
	// also covers the cached-fallback path that skips the rewrite).
	{
		const agentDir = process.env.KIMCHI_CODING_AGENT_DIR
		if (agentDir) applyOrganizationHeader(resolve(agentDir, "models.json"), options.organizationId)
	}

	if (refreshError && options.strictFreshDiscovery) {
		host.showError?.(formatKimchiTokenError(refreshError, { saved: false }))
		return false
	}

	// Metadata authentication succeeded (or browser login is using cached metadata),
	// so make config.json and Pi's auth.json agree before refreshing the live registry.
	// If the process stops between these writes, startup sync repairs auth.json from
	// config.json on the next launch.
	options.persistConfig?.()
	await refreshOrgPolicyAfterLogin()
	let authSynchronized = false
	try {
		await syncKimchiAuth(host.modelRegistry, token)
		authSynchronized = true
	} catch (error) {
		refreshError ??= error
	}

	let providerModels: ProviderModelLike[] = []
	try {
		providerModels = host.modelRegistry.getAvailable().filter((m) => isKimchiProvider(m.provider))
	} catch (error) {
		refreshError ??= error
	}
	if (authSynchronized && providerModels.length > 0) {
		void refreshBillingStatusFromConfig({ mode: "forced" })
		// Warm /status identity rows for the new credential (no-op in surfaces
		// without a live status extension instance).
		requestStatusIdentityRefresh()
		await applyPostLoginModel(host, providerModels)
		const warning = getApiKeyMismatchWarning(token)
		if (warning) host.addFeedback?.(warning)
		return true
	}

	if (refreshError) {
		host.showError?.(formatKimchiTokenError(refreshError, { saved: true }))
	} else {
		host.showError?.("Kimchi login did not configure any available models. Your API key was saved; try again.")
	}
	return false
}

/**
 * Complete a Kimchi SSO login after the provider OAuth dialog stored the
 * credential in auth.json:
 *
 * 1. Persist the credential's region so endpoint derivation (models metadata
 *    refresh, gateway base) matches the tenant the user signed in to.
 * 2. Refresh the models metadata with the fresh bearer (cached fallback
 *    allowed, like the browser-key flow).
 * 3. Fan the credential out to every Kimchi-managed provider in models.json
 *    (sub-providers resolve auth per provider id — see
 *    syncOAuthCredentialToKimchiProviders).
 * 4. Refresh the registry, select the default model, and report success.
 *
 * Returns false when there is nothing to complete (user cancelled, or a
 * non-OAuth credential — e.g. the API-key method ran instead); callers treat
 * false as "no completion needed" unless the user visibly failed.
 */
export async function completeKimchiSsoLogin(host: KimchiBrowserLoginHost): Promise<boolean> {
	const agentDir = process.env.KIMCHI_CODING_AGENT_DIR
	if (!agentDir) {
		host.showError?.("KIMCHI_CODING_AGENT_DIR is missing; Kimchi credentials cannot be synchronized")
		return false
	}
	const authPath = loginAuthPath(agentDir)
	const modelsPath = resolve(agentDir, "models.json")

	const credential = readStoredCredential(KIMCHI_PROVIDER_ID, authPath)
	if (credential?.type !== "oauth") {
		return false
	}

	// The credential now lives in auth.json (type: "oauth"). A stale
	// config.json apiKey from an earlier key login must go: the startup sync
	// (cli.ts) mirrors config.apiKey into auth.json and would otherwise
	// overwrite the OAuth entries with api_key ones at the next launch.
	clearApiKey()

	let refreshError: unknown
	const region = (credential as { region?: unknown }).region
	const organizationId = (credential as { orgId?: string }).orgId
	try {
		if (isRegionId(region)) writeRegion(region)
		await refreshOrgPolicyAfterLogin()
		host.showStatus?.("Refreshing Kimchi models…")
		await refreshKimchiModels(credential.access, undefined, {
			allowCachedFallback: true,
			organizationId,
		})
	} catch (error) {
		refreshError = error
	}

	// Stamp the selected organization onto every Kimchi provider entry — the
	// gateway routes SSO requests by X-CastAi-Organization-Id. Covers the cached-fallback
	// path where the refresh above did not rewrite models.json.
	applyOrganizationHeader(modelsPath, organizationId)

	let authSynchronized = false
	try {
		await syncOAuthCredentialToKimchiProviders(authPath, modelsPath, { ...credential })
		authSynchronized = true
	} catch (error) {
		refreshError ??= error
	}

	try {
		await host.modelRegistry.refresh()
	} catch (error) {
		refreshError ??= error
	}

	let providerModels: ProviderModelLike[] = []
	try {
		providerModels = host.modelRegistry.getAvailable().filter((m) => isKimchiProvider(m.provider))
	} catch (error) {
		refreshError ??= error
	}
	if (authSynchronized && providerModels.length > 0) {
		void refreshBillingStatusFromConfig({ mode: "forced" })
		// Warm /status identity rows for the new credential (no-op in surfaces
		// without a live status extension instance).
		requestStatusIdentityRefresh()
		await applyPostLoginModel(host, providerModels)
		return true
	}

	if (refreshError) {
		host.showError?.(formatKimchiTokenError(refreshError, { saved: true }))
	} else {
		host.showError?.("Kimchi SSO login did not configure any available models. Your sign-in was saved; try again.")
	}
	return false
}

export async function performKimchiApiKeyLogin(
	host: KimchiBrowserLoginHost,
	options: KimchiApiKeyLoginOptions,
): Promise<boolean> {
	const token = options.apiKey.trim()
	const endpoints = endpointsForRegion(options.region, { endpoints: options.selfHostedEndpoints })
	const endpoint = options.endpoint.trim() || endpoints.llmBaseUrl
	if (!token) {
		host.showError?.("Kimchi API key is required.")
		return false
	}

	try {
		host.showStatus?.(`Refreshing Kimchi models from ${endpoint}...`)
		// Self-hosted logins persist region + the resolved endpoints only: a
		// stored llmEndpoint overrides the region (documented precedence), and
		// the endpoints must stay the single source every URL derives from.
		// Dropping llmEndpoint also clears a stale custom endpoint from a
		// previous region.
		const persistOptions =
			options.region === "self-hosted"
				? { region: options.region, selfHostedEndpoints: options.selfHostedEndpoints }
				: { llmEndpoint: endpoint, region: options.region }
		return await configureKimchiToken(host, token, endpoint, {
			strictFreshDiscovery: true,
			persistConfig: () => writeApiKey(token, undefined, persistOptions),
		})
	} catch (error) {
		host.showError?.(`Kimchi API-key login failed: ${error instanceof Error ? error.message : String(error)}`)
		return false
	}
}

export async function performKimchiBrowserLogin(
	host: KimchiBrowserLoginHost,
	options: KimchiBrowserLoginOptions,
): Promise<boolean> {
	const cfg = loadConfig()
	// A key only works in its own region, so a newly picked region needs a fresh
	// login. The same goes for a self-hosted console change: the stored key was
	// issued by a different install.
	const regionChanged = options.region !== cfg.region
	const baseChanged =
		options.region === "self-hosted" && options.selfHostedEndpoints?.console !== cfg.selfHostedEndpoints?.console
	const existingToken = options.reuseExistingToken && !regionChanged && !baseChanged ? cfg.apiKey : ""
	if (existingToken) {
		host.showStatus?.("Refreshing Kimchi models with existing login...")
		return configureKimchiToken(host, existingToken)
	}

	let browserUrl: string | undefined
	try {
		host.showStatus?.("Opening browser for Kimchi login...")

		const { token } = await authenticateViaBrowser({
			webAppUrl: endpointsForRegion(options.region, { endpoints: options.selfHostedEndpoints }).webAppUrl,
			onBrowserUrl: (url) => {
				browserUrl = url
				host.onBrowserUrl?.(url)
			},
			signal: host.signal,
		})

		const persist: WriteApiKeyOptions = { region: options.region }
		if (options.selfHostedEndpoints) persist.selfHostedEndpoints = options.selfHostedEndpoints
		writeApiKey(token, undefined, persist)
		return configureKimchiToken(host, token)
	} catch (error) {
		// User cancelled (Esc in the login dialog aborts host.signal); that's not a
		// failure, so stay silent instead of flashing an error toast and a misleading
		// "Couldn't open browser" hint. Mirrors the subscription path, which ignores
		// the "Login cancelled" error from authStorage.login.
		if (host.signal?.aborted) return false
		if (browserUrl) {
			host.addFeedback?.(`Couldn't open browser automatically. Visit: ${browserUrl}`)
		}
		host.showError?.(`Kimchi login failed: ${error instanceof Error ? error.message : String(error)}`)
		return false
	}
}

export type KimchiBrowserLoginDialogResult = "success" | "failed" | "cancelled"

/**
 * Run the Kimchi browser login inside pi's `LoginDialogComponent`, mirroring how
 * subscription login is presented (`showOAuthLoginDialogWithExtensionUI`). We reuse
 * the dialog for its chrome and lifecycle: bordered "Log in to Kimchi" box, focus,
 * and Esc-to-cancel (wired to abort the callback server). We feed it our own
 * `formatKimchiLoginLink` via `showInfo` rather than the dialog's `showAuth`, which
 * renders the URL without the `id=` grouping that keeps the wrapped link clickable
 * and fully highlighted.
 */
export async function performKimchiBrowserLoginWithDialog(
	ctx: ExtensionContext,
	setModel: (model: ProviderModelLike) => Promise<unknown> | unknown,
	options: { region: RegionId },
): Promise<KimchiBrowserLoginDialogResult> {
	// Self-hosted needs its console URL before the browser flow can target
	// the right web app; Esc here backs out to the selector that launched the
	// login. The prompt resolves the install's endpoints (discovered or
	// base-derived) that drive every derived endpoint.
	let selfHostedEndpoints: SelfHostedEndpoints | undefined
	if (options.region === "self-hosted") {
		selfHostedEndpoints = await promptSelfHostedEndpoints({
			prompt: (title, placeholder) => ctx.ui.input(title, placeholder),
			notifyError: (message) => ctx.ui.notify(message, "error"),
			notifyStatus: (message) => ctx.ui.notify(message, "info"),
			storedUrl: loadConfig().selfHostedEndpoints?.console,
		})
		if (selfHostedEndpoints === undefined) return "cancelled"
	}
	return ctx.ui.custom<KimchiBrowserLoginDialogResult>((tui, _theme, _keybindings, done) => {
		let finished = false
		let cancelled = false
		const finish = (result: KimchiBrowserLoginDialogResult) => {
			if (finished) return
			finished = true
			done(result)
		}

		const dialog = new LoginDialogComponent(
			tui,
			KIMCHI_PROVIDER_ID,
			// Fires when the dialog is cancelled (Esc). The abort below tears down the
			// callback server; closing the dialog here resolves the surrounding custom.
			(success) => {
				if (!success) {
					cancelled = true
					finish("cancelled")
				}
			},
			"Kimchi",
			"Log in to Kimchi",
		)

		void (async () => {
			const ok = await performKimchiBrowserLogin(
				{
					modelRegistry: ctx.modelRegistry,
					setModel,
					getCurrentModel: () => ctx.model,
					showStatus: (message) => dialog.showProgress(message),
					showError: (message) => ctx.ui.notify(message, "error"),
					addFeedback: (message) => dialog.showProgress(message),
					onBrowserUrl: (url) =>
						dialog.showDetails([
							'If the wrong browser or profile opened, right-click this link, choose "Copy Link", and open it in the correct one:',
							"",
							formatKimchiLoginLink(url),
						]),
					signal: dialog.signal,
				},
				{ region: options.region, selfHostedEndpoints, reuseExistingToken: true },
			)
			if (cancelled || dialog.signal.aborted) finish("cancelled")
			else finish(ok ? "success" : "failed")
		})()

		return dialog
	})
}

/**
 * Kimchi SSO login driven through the extension UI (startup gate), mirroring
 * `performKimchiBrowserLoginWithDialog`: LoginDialogComponent for chrome and
 * Esc-to-cancel, with the OAuth callbacks adapted to the dialog. The org
 * selection renders as a numbered text prompt — the dialog has no list
 * selector, and numbering keeps any org count on screen.
 */
export async function performKimchiSsoLoginWithExtensionUI(
	ctx: ExtensionContext,
	setModel: (model: ProviderModelLike) => Promise<unknown> | unknown,
	options: { region: RegionId },
): Promise<KimchiBrowserLoginDialogResult> {
	setPendingOAuthRegion(options.region)
	const config = resolveOAuthLoginConfig(options.region)
	if (!config) {
		ctx.ui.notify("Kimchi SSO login is not available for the current region", "error")
		return "failed"
	}

	return ctx.ui.custom<KimchiBrowserLoginDialogResult>((tui, _theme, _keybindings, done) => {
		let finished = false
		let cancelled = false
		const finish = (result: KimchiBrowserLoginDialogResult) => {
			if (finished) return
			finished = true
			done(result)
		}

		const dialog = new LoginDialogComponent(
			tui,
			KIMCHI_PROVIDER_ID,
			// Esc: aborts the OAuth flow through dialog.signal below.
			(success) => {
				if (!success) {
					cancelled = true
					finish("cancelled")
				}
			},
			"Kimchi",
			"Sign in with SSO",
		)

		void (async () => {
			try {
				const credential = await loginWithKimchiOauth(config, {
					onAuth: (info) => dialog.showAuth(info.url, info.instructions),
					onProgress: (message) => dialog.showProgress(message),
					onPrompt: (prompt) => dialog.showPrompt(prompt.message, prompt.placeholder),
					onManualCodeInput: () => dialog.showManualInput("Paste the final redirect URL:"),
					onSelect: (prompt) => selectOrganizationViaDialog(dialog, prompt),
					onDeviceCode: () => {},
					signal: dialog.signal,
				})

				const agentDir = process.env.KIMCHI_CODING_AGENT_DIR
				if (!agentDir) throw new Error("KIMCHI_CODING_AGENT_DIR is missing; the credential cannot be saved")
				await syncOAuthCredentialToKimchiProviders(loginAuthPath(agentDir), resolve(agentDir, "models.json"), {
					...credential,
				})
				const ok = await completeKimchiSsoLogin({
					modelRegistry: ctx.modelRegistry,
					setModel,
					getCurrentModel: () => ctx.model,
					showStatus: (message) => dialog.showProgress(message),
					showError: (message) => ctx.ui.notify(message, "error"),
					addFeedback: (message) => dialog.showProgress(message),
				})
				if (cancelled || dialog.signal.aborted) finish("cancelled")
				else finish(ok ? "success" : "failed")
			} catch (error) {
				if (dialog.signal.aborted || cancelled) {
					finish("cancelled")
					return
				}
				ctx.ui.notify(`Kimchi SSO login failed: ${error instanceof Error ? error.message : String(error)}`, "error")
				finish("failed")
			}
		})()

		return dialog
	})
}

/** Org selection inside the login dialog: a numbered text prompt. Invalid
 * input re-prompts; Esc rejects the prompt, which the caller treats as a
 * cancelled login. */
async function selectOrganizationViaDialog(
	dialog: LoginDialogComponent,
	prompt: { message: string; options: Array<{ id: string; label: string }> },
): Promise<string> {
	const lines = prompt.options.map((option, index) => `${index + 1}) ${option.label}`)
	for (;;) {
		const input = await dialog.showPrompt(`${prompt.message}\n${lines.join("\n")}`, "Enter a number")
		const index = Number.parseInt(input.trim(), 10)
		if (Number.isInteger(index) && index >= 1 && index <= prompt.options.length) {
			const selected = prompt.options[index - 1]
			if (selected) return selected.id
		}
		dialog.showProgress(`Enter a number between 1 and ${prompt.options.length}.`)
	}
}

export async function performKimchiApiKeyLoginViaExtensionUI(
	ctx: ExtensionContext,
	setModel: (model: ProviderModelLike) => Promise<unknown> | unknown,
	options: { region: RegionId },
): Promise<"success" | "failed" | "cancelled"> {
	// Self-hosted needs its console URL up front; Esc backs out to the
	// selector that launched the login. The prompt resolves the install's
	// endpoints (discovered or base-derived) that drive the gateway
	// derivation.
	let selfHostedEndpoints: SelfHostedEndpoints | undefined
	if (options.region === "self-hosted") {
		selfHostedEndpoints = await promptSelfHostedEndpoints({
			prompt: (title, placeholder) => ctx.ui.input(title, placeholder),
			notifyError: (message) => ctx.ui.notify(message, "error"),
			notifyStatus: (message) => ctx.ui.notify(message, "info"),
			storedUrl: loadConfig().selfHostedEndpoints?.console,
		})
		if (selfHostedEndpoints === undefined) return "cancelled"
	}
	const apiKey = await ctx.ui.input("Kimchi API Key:")
	if (!apiKey?.trim()) return "cancelled"
	let endpoint = ""
	if (options.region !== "self-hosted") {
		// Self-hosted derives the gateway from the console URL / discovered
		// endpoints; a separate endpoint prompt would invite a divergence that
		// is never persisted (see performKimchiApiKeyLogin).
		const defaultEndpoint = endpointsForRegion(options.region).llmBaseUrl
		const endpointInput = await ctx.ui.input(`Kimchi endpoint (press Enter to use ${defaultEndpoint}):`)
		endpoint = endpointInput?.trim() || defaultEndpoint
	}
	const ok = await performKimchiApiKeyLogin(
		{
			modelRegistry: ctx.modelRegistry,
			setModel,
			showStatus: (message) => ctx.ui.notify(message, "info"),
			showError: (message) => ctx.ui.notify(message, "error"),
			addFeedback: (message) => ctx.ui.notify(message, "info"),
		},
		{ apiKey: apiKey.trim(), endpoint, region: options.region, selfHostedEndpoints },
	)
	return ok ? "success" : "failed"
}

export function getSubscriptionProviderOptions(
	modelRegistry: ExtensionContext["modelRegistry"],
): AuthSelectorProvider[] {
	const compatRegistry = modelRegistry as ModelRegistryLike
	const providers = compatRegistry.authStorage?.getOAuthProviders
		? compatRegistry.authStorage.getOAuthProviders()
		: Array.from(
				new Set([
					...compatRegistry.getAll().map((model) => model.provider),
					...(compatRegistry.getRegisteredProviderIds?.() ?? []),
				]),
			)
				.map((id) => {
					const provider = compatRegistry.getProvider?.(id)
					if (!provider?.auth?.oauth) return undefined
					return { id, name: provider.name ?? provider.auth.oauth.name ?? id }
				})
				.filter((provider): provider is { id: string; name: string } => provider !== undefined)
	return filterCodexSubscription(providers.filter((provider) => !isKimchiProvider(provider.id)))
		.map((provider) => ({
			id: provider.id,
			name: provider.name,
			authType: "oauth" as const,
		}))
		.sort((a, b) => a.name.localeCompare(b.name))
}

export class SwappableAuthComponent extends Container {
	private current: unknown
	private _focused = false

	constructor(private readonly tui: TUI) {
		super()
	}

	get focused(): boolean {
		return this._focused
	}

	set focused(value: boolean) {
		this._focused = value
		this.setChildFocused(value)
	}

	set(component: unknown): void {
		this.current = component
		this.clear()
		this.addChild(component as Component)
		this.setChildFocused(this._focused)
		this.tui.requestRender()
	}

	handleInput(data: string): void {
		const child = this.current as { handleInput?: (data: string) => void } | undefined
		child?.handleInput?.(data)
	}

	private setChildFocused(focused: boolean): void {
		const maybeFocusable = this.current as { focused?: boolean } | undefined
		if (maybeFocusable && "focused" in maybeFocusable) {
			maybeFocusable.focused = focused
		}
	}
}

function showOAuthLoginSelectInHost(
	host: SwappableAuthComponent,
	dialog: LoginDialogComponent,
	prompt: Parameters<NonNullable<Parameters<NonNullable<AuthStorageLike["login"]>>[1]["onSelect"]>>[0],
): Promise<string | undefined> {
	return new Promise((resolve) => {
		const labels = prompt.options.map((option) => option.label)
		const selector = new ExtensionSelectorComponent(
			prompt.message,
			labels,
			(optionLabel) => {
				host.set(dialog)
				resolve(prompt.options.find((option) => option.label === optionLabel)?.id)
			},
			() => {
				host.set(dialog)
				resolve(undefined)
			},
		)
		host.set(selector)
	})
}

async function showOAuthLoginDialogWithExtensionUI(
	ctx: ExtensionContext,
	providerId: string,
	providerName: string,
): Promise<boolean> {
	const authStorage = (ctx.modelRegistry as ModelRegistryLike).authStorage
	if (!authStorage?.login) {
		ctx.ui.notify(`${providerName} subscription login is unavailable in this Kimchi version. Use /login.`, "error")
		return false
	}
	const login = authStorage.login.bind(authStorage)
	const providerInfo = authStorage.getOAuthProviders?.().find((provider) => provider.id === providerId)
	const usesCallbackServer = providerInfo?.usesCallbackServer ?? false

	return ctx.ui.custom<boolean>((tui, _theme, _keybindings, done) => {
		const host = new SwappableAuthComponent(tui)
		let finished = false
		const finish = (result: boolean) => {
			if (finished) return
			finished = true
			done(result)
		}
		const dialog = new LoginDialogComponent(
			tui,
			providerId,
			(success) => {
				if (!success) finish(false)
			},
			providerName,
		)
		host.set(dialog)

		void (async () => {
			let manualCodeResolve: ((value: string) => void) | undefined
			let manualCodeReject: ((error: Error) => void) | undefined
			const manualCodePromise = new Promise<string>((resolve, reject) => {
				manualCodeResolve = resolve
				manualCodeReject = reject
			})

			try {
				await login(providerId, {
					onAuth: (info) => {
						dialog.showAuth(info.url, info.instructions)
						if (usesCallbackServer) {
							dialog
								.showManualInput("Paste redirect URL below, or complete login in browser:")
								.then((value) => {
									if (value && manualCodeResolve) {
										manualCodeResolve(value)
										manualCodeResolve = undefined
									}
								})
								.catch(() => {
									if (manualCodeReject) {
										manualCodeReject(new Error("Login cancelled"))
										manualCodeReject = undefined
									}
								})
						} else if (providerId === "github-copilot") {
							dialog.showWaiting("Waiting for browser authentication...")
						}
					},
					onDeviceCode: (info) => {
						dialog.showDeviceCode(info)
						dialog.showWaiting("Waiting for authentication...")
					},
					onPrompt: async (prompt) => dialog.showPrompt(prompt.message, prompt.placeholder),
					onProgress: (message) => {
						dialog.showProgress(message)
					},
					onSelect: (prompt) => showOAuthLoginSelectInHost(host, dialog, prompt),
					onManualCodeInput: () => manualCodePromise,
					signal: dialog.signal,
				})
				finish(true)
			} catch (error) {
				const errorMsg = error instanceof Error ? error.message : String(error)
				if (errorMsg !== "Login cancelled") {
					ctx.ui.notify(`Failed to login to ${providerName}: ${errorMsg}`, "error")
				}
				finish(false)
			}
		})()

		return host
	})
}

export async function showSubscriptionLoginWithExtensionUI(
	ctx: ExtensionContext,
	setModel?: (model: Model<Api>) => Promise<unknown> | unknown,
): Promise<boolean> {
	const providerOptions = getSubscriptionProviderOptions(ctx.modelRegistry)
	if (providerOptions.length === 0) {
		ctx.ui.notify("No subscription providers available.", "warning")
		return false
	}

	const providerId = await ctx.ui.custom<string | undefined>((_tui, _theme, _keybindings, done) => {
		const selector = new OAuthSelectorComponent(
			"login",
			providerOptions,
			(selectedProviderId) => done(selectedProviderId),
			() => done(undefined),
		)
		return selector
	})
	if (!providerId) return false

	const providerOption = providerOptions.find((provider) => provider.id === providerId)
	if (!providerOption) return false

	try {
		await prePopulateSubscriptionModels(providerOption.id)
		const success = await showOAuthLoginDialogWithExtensionUI(ctx, providerOption.id, providerOption.name)
		if (!success) return false

		const refreshResult = await ctx.modelRegistry.refresh()
		const providerModels = ctx.modelRegistry.getAvailable().filter((model) => model.provider === providerOption.id)
		const selectedModel = providerModels[0]
		if (selectedModel) {
			await setModel?.(selectedModel)
			ctx.ui.notify(`Logged in to ${providerOption.name}. Model: ${selectedModel.id}`, "info")
		} else if (refreshResult.aborted || refreshResult.errors.size > 0) {
			ctx.ui.notify(formatSubscriptionCatalogRefreshMessage(providerOption.name), "warning")
		} else {
			ctx.ui.notify(formatSubscriptionNoModelsMessage(providerOption.name), "warning")
		}
		return true
	} catch (error) {
		ctx.ui.notify(`Subscription login failed: ${error instanceof Error ? error.message : String(error)}`, "error")
		return false
	}
}
