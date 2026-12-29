import { join } from "node:path"

/**
 * Patches the upstream pi SDK's `/login` slash command to offer Kimchi browser
 * authentication first, while preserving upstream subscription login.
 *
 * This module is imported for side effects. It must be loaded **before** any
 * `InteractiveMode` instance is constructed so the prototype patch takes effect.
 */

import {
	CredentialSynchronizationError,
	InteractiveMode,
	ModelRegistry,
	type ModelRuntime,
	OAuthSelectorComponent,
} from "@earendil-works/pi-coding-agent"
import { Spacer, Text } from "@earendil-works/pi-tui"
import { defaultAgentDir } from "./agent-dir.js"
import { performKimchiLogout } from "./auth/logout.js"
import {
	ensureOrgPolicyCurrent,
	refreshOrgPolicyAfterLogin,
	withOrgPolicySignInTransition,
} from "./auth/org-policy-lifecycle.js"
import { getParsedCliArgs } from "./cli-args.js"
import {
	endpointsForRegion,
	loadConfig,
	readTmuxKeyboardWarningSeenText,
	writeTmuxKeyboardWarningSeenAt,
} from "./config.js"
import { removeKimchiRuntimeApiKeys } from "./environment-models.js"
import { refreshBillingStatusFromConfig } from "./extensions/billing/status.js"
import { filterCodexSubscription } from "./extensions/login/codex-gateway.js"
import {
	completeKimchiSsoLogin,
	createLoginChoiceSelector,
	createRegionSelector,
	formatBrowserLoginMessage,
	formatSubscriptionCatalogRefreshMessage,
	formatSubscriptionNoModelsMessage,
	getKimchiAuthPath,
	performKimchiApiKeyLogin,
	performKimchiBrowserLogin,
	prePopulateSubscriptionModels,
	promptSelfHostedEndpoints,
	syncKimchiAuth,
} from "./extensions/login/flow.js"
import { isKimchiProvider, KIMCHI_PROVIDER_ID } from "./kimchi-provider.js"
import { setPendingOAuthRegion, ssoAvailableRegions } from "./oauth-config.js"
import type { RegionId, SelfHostedEndpoints } from "./regions.js"
import { needsOrgPolicyRebind } from "./resources/filter.js"
import { logTuiNotice } from "./tui-console.js"

// ---------------------------------------------------------------------------
// Intercept the upstream login flow to add the Kimchi browser auth choice
// ---------------------------------------------------------------------------

interface ModelLike {
	id: string
	provider: string
}

interface SessionLike {
	modelRuntime: ModelRuntime
	sessionManager?: object
	isStreaming?: boolean
	isCompacting?: boolean
	isBashRunning?: boolean
	setModel(model: ModelLike, options?: { persist?: boolean }): Promise<void>
	model?: ModelLike | undefined
}

/** Wraps `session.modelRuntime` (a `ModelRuntime`) in a `ModelRegistry` so the login
 * flow can use the public extension-facing registry API. */
function asLoginRegistry(runtime: ModelRuntime): ModelRegistry {
	return new ModelRegistry(runtime)
}

type ChatContainerLike = {
	addChild(child: unknown): void
}

type UiLike = {
	requestRender(): void
}

type SelectorResult = { component: unknown; focus?: unknown }
type ShowSelector = (build: (done: () => void) => SelectorResult) => void
type AuthSelectorProvider = ConstructorParameters<typeof OAuthSelectorComponent>[1][number]

type LoginModeLike = {
	showSelector?: ShowSelector
	showStatus?: (msg: string) => void
	showLoginDialog?: (providerId: string, providerName: string, onBack?: () => void) => Promise<void>
	completeProviderAuthentication?: (
		providerId: string,
		providerName: string,
		authType: "oauth" | "api_key",
		previousModel: unknown,
	) => Promise<void>
	showExtensionInput?: (title: string, placeholder?: string) => Promise<string | undefined>
	getLoginProviderOptions?: (authType: "oauth" | "api_key") => AuthSelectorProvider[]
	getLogoutProviderOptions?: () => Promise<AuthSelectorProvider[]>
	updateAvailableProviderCount?: () => Promise<void>
	handleReloadCommand?: () => Promise<void>
	defaultEditor?: { onSubmit?: (text: string) => void | Promise<void> }
	session: SessionLike
	ui?: UiLike
}

/**
 * Add a standalone chat line that is not merged with upstream status lines.
 *
 * NOTE: This accesses undocumented upstream internals (`chatContainer`, `ui`).
 * If upstream renames these, the guard below causes a silent no-op rather than
 * a crash. Pin the upstream dependency version when bumping to catch breakage.
 */
function addLoginFeedback(im: InteractiveMode, text: string): void {
	const modeLike = im as unknown as { chatContainer: ChatContainerLike; ui: UiLike }
	const container = modeLike.chatContainer
	const ui = modeLike.ui
	if (!container) {
		// Upstream internals missing — fall back gracefully without crashing
		return
	}
	container.addChild(new Spacer(1))
	container.addChild(new Text(text, 1, 0))
	container.addChild(new Spacer(1))
	ui?.requestRender()
}

// biome-ignore lint/suspicious/noExplicitAny: private upstream prototype mutation
const imProto = InteractiveMode.prototype as any

const originalGetLoginProviderOptions = imProto.getLoginProviderOptions as (
	// biome-ignore lint/suspicious/noExplicitAny: `this` context type for upstream prototype method is unknown
	this: any,
	authType?: "oauth" | "api_key",
) => AuthSelectorProvider[]
const originalGetLogoutProviderOptions = imProto.getLogoutProviderOptions as (
	// biome-ignore lint/suspicious/noExplicitAny: `this` context type for upstream prototype method is unknown
	this: any,
) => Promise<AuthSelectorProvider[]>

/**
 * Mutable delegate for the original upstream showOAuthSelector.
 * Exposed as a writable object property so tests can stub the logout
 * delegation path without relying on ESM live-binding reassignment.
 */
export const oauthDelegate = {
	// biome-ignore lint/suspicious/noExplicitAny: `this` context type for upstream prototype method is unknown
	original: imProto.showOAuthSelector as (this: any, mode: "login" | "logout") => Promise<void>,
}

export const loginDelegate = {
	// biome-ignore lint/suspicious/noExplicitAny: `this` context type for upstream prototype method is unknown
	original: imProto.handleLoginCommand as (this: any, providerRef?: string) => Promise<void>,
}

export const warningDelegate = {
	// biome-ignore lint/suspicious/noExplicitAny: `this` context type for upstream prototype method is unknown`
	original: imProto.showWarning as (this: any, warningMessage: string) => void,
}

/** Exported for testing: applies the prototype patch (idempotent re-apply is safe). */
export function applyLoginCommandPatch(): void {
	imProto.completeProviderAuthentication = patchedCompleteProviderAuthentication
	imProto.setupEditorSubmitHandler = patchedSetupEditorSubmitHandler
	imProto.init = patchedInit
	imProto.getLoginProviderOptions = patchedGetLoginProviderOptions
	imProto.getLogoutProviderOptions = patchedGetLogoutProviderOptions
	imProto.handleLoginCommand = patchedHandleLoginCommand
	imProto.showOAuthSelector = patchedShowOAuthSelector
	imProto.showWarning = patchedShowWarning
}

const providerAuthentication = imProto.completeProviderAuthentication as (
	this: InteractiveMode,
	providerId: string,
	providerName: string,
	authType: "oauth" | "api_key",
	previousModel: unknown,
) => Promise<void>
const setupEditorSubmit = imProto.setupEditorSubmitHandler as (this: InteractiveMode) => void
const initInteractive = InteractiveMode.prototype.init
const loginTransitions = new WeakSet<InteractiveMode>()

async function applyTuiPolicy(im: InteractiveMode): Promise<boolean> {
	const host = im as unknown as LoginModeLike
	if (!host.session?.sessionManager || !needsOrgPolicyRebind(host.session.sessionManager)) return true
	if (!host.session.isStreaming && !host.session.isCompacting && !host.session.isBashRunning) {
		await host.session.modelRuntime.refresh({ allowNetwork: false })
		await host.handleReloadCommand?.()
	}
	if (!needsOrgPolicyRebind(host.session.sessionManager)) return true
	im.showWarning("Organization policy changed. Finish the current work, then run /reload before continuing.")
	return false
}

async function patchedInit(this: InteractiveMode): Promise<void> {
	await initInteractive.call(this)
	await applyTuiPolicy(this)
}

function patchedSetupEditorSubmitHandler(this: InteractiveMode): void {
	setupEditorSubmit.call(this)
	const host = this as unknown as LoginModeLike
	const editor = host.defaultEditor
	const submit = editor?.onSubmit
	if (!editor || !submit) return
	editor.onSubmit = async (text) => {
		const command = text.trim().split(/\s+/, 1)[0]
		if (command === "/reload" || command === "/status" || command === "/quit") return submit.call(editor, text)
		if (loginTransitions.has(this)) {
			this.showWarning("Wait for Kimchi sign-in to finish before continuing.")
			return
		}
		if (command !== "/login" && command !== "/logout") {
			await ensureOrgPolicyCurrent()
			if (!(await applyTuiPolicy(this))) return
		}
		return submit.call(editor, text)
	}
}

async function patchedCompleteProviderAuthentication(
	this: InteractiveMode,
	providerId: string,
	providerName: string,
	authType: "oauth" | "api_key",
	previousModel: unknown,
): Promise<void> {
	if (providerId !== KIMCHI_PROVIDER_ID || authType !== "oauth") {
		return providerAuthentication.call(this, providerId, providerName, authType, previousModel)
	}
	const host = this as unknown as LoginModeLike
	await completeKimchiSsoLogin({
		modelRegistry: asLoginRegistry(host.session.modelRuntime),
		setModel: (model) => host.session.setModel(model, { persist: true }),
		getCurrentModel: () => host.session.model,
		showStatus: host.showStatus?.bind(host),
		showError: this.showError.bind(this),
		addFeedback: (message) => addLoginFeedback(this, message),
	})
	await host.updateAvailableProviderCount?.()
	await applyTuiPolicy(this)
}

function isTuiAuthBusy(im: InteractiveMode): boolean {
	const { session } = im as unknown as LoginModeLike
	if (!session?.isStreaming && !session?.isCompacting && !session?.isBashRunning && !loginTransitions.has(im))
		return false
	im.showWarning("Wait for the current work to finish before changing your Kimchi sign-in.")
	return true
}

async function runTuiLogin(im: InteractiveMode, action: () => Promise<unknown>): Promise<boolean> {
	if (isTuiAuthBusy(im)) return false
	loginTransitions.add(im)
	try {
		await withOrgPolicySignInTransition(async () => {
			await action()
			await applyTuiPolicy(im)
		})
		return true
	} finally {
		loginTransitions.delete(im)
	}
}

function visibleAuthProviders(providers: AuthSelectorProvider[]): AuthSelectorProvider[] {
	return providers.filter((provider) => provider.id === KIMCHI_PROVIDER_ID || !isKimchiProvider(provider.id))
}

function patchedGetLoginProviderOptions(this: InteractiveMode, authType?: "oauth" | "api_key"): AuthSelectorProvider[] {
	return visibleAuthProviders(originalGetLoginProviderOptions.call(this, authType))
}

async function patchedGetLogoutProviderOptions(this: InteractiveMode): Promise<AuthSelectorProvider[]> {
	return visibleAuthProviders(await originalGetLogoutProviderOptions.call(this))
}

/** Prompt for the self-hosted console URL through InteractiveMode's extension
 * input, mirroring the API-key endpoint prompt. Returns undefined on Esc,
 * re-prompting on invalid input, and resolves the install's endpoints via the
 * discovery document (see promptSelfHostedEndpoints). Notices render as
 * persistent chat feedback, not showStatus — consecutive showStatus calls
 * coalesce into one line, so the "Opening browser…" status would otherwise
 * replace them before the user reads them. */
async function promptSelfHostedEndpointsViaIm(im: InteractiveMode): Promise<SelfHostedEndpoints | undefined> {
	const modeLike = im as unknown as LoginModeLike
	const input = modeLike.showExtensionInput?.bind(modeLike)
	if (!input) return undefined
	return promptSelfHostedEndpoints({
		prompt: (title, placeholder) => input(title, placeholder),
		notifyError: (message) => im.showError(message),
		notifyStatus: (message) => addLoginFeedback(im, message),
		storedUrl: loadConfig().selfHostedEndpoints?.console,
	})
}

async function startKimchiBrowserLogin(im: InteractiveMode, region: RegionId): Promise<void> {
	const modeLike = im as unknown as LoginModeLike
	const showStatus = modeLike.showStatus?.bind(modeLike)
	const showError = im.showError.bind(im)
	const session = modeLike.session
	const runtime = session?.modelRuntime
	if (!runtime) {
		showError("Kimchi login failed: model registry is unavailable")
		return
	}

	// Self-hosted needs its console URL before the browser flow can target
	// the right web app; Esc returns to the auth-method selector, like the
	// API-key prompts. The prompt resolves the install's endpoints (discovered
	// or base-derived) that drive every derived endpoint.
	let selfHostedEndpoints: SelfHostedEndpoints | undefined
	if (region === "self-hosted") {
		if (!modeLike.showExtensionInput) {
			showError("Kimchi login failed: text input is unavailable")
			return
		}
		selfHostedEndpoints = await promptSelfHostedEndpointsViaIm(im)
		if (selfHostedEndpoints === undefined) {
			if (modeLike.showSelector) showLoginChoiceSelector(im)
			return
		}
	}

	await runTuiLogin(im, () =>
		performKimchiBrowserLogin(
			{
				modelRegistry: asLoginRegistry(runtime),
				// The user picked this model during login, so save it as their default.
				setModel: (model) => session.setModel(model, { persist: true }),
				// Preserve the active Kimchi provider model across login instead of
				// forcing a switch — login is a credential refresh, not a model change.
				getCurrentModel: () => session.model,
				showStatus,
				showError,
				addFeedback: (message) => addLoginFeedback(im, message),
				// Surface the generated browser-login URL in the TUI. The auto-open can land
				// in the wrong browser or Chrome profile (and still "succeed"), so the user
				// needs the URL to copy into the right one. console.log is swallowed under the TUI.
				onBrowserUrl: (url) => addLoginFeedback(im, formatBrowserLoginMessage(url)),
			},
			{ region, selfHostedEndpoints },
		),
	)
}

/**
 * Account login starts with a region choice: the selector drives both the
 * browser-auth web-app URL and the persisted `region` config. Esc returns to
 * the auth-method selector. Without selector support (headless surfaces) the
 * configured region applies with no extra prompt.
 */
async function handleKimchiLogin(im: InteractiveMode): Promise<void> {
	const modeLike = im as unknown as LoginModeLike
	const currentRegion = loadConfig().region
	if (!modeLike.showSelector) {
		await startKimchiBrowserLogin(im, currentRegion)
		return
	}

	modeLike.showSelector((done) => {
		const selector = createRegionSelector({
			currentRegion,
			onSelect: (region) => {
				done()
				void startKimchiBrowserLogin(im, region)
			},
			onBack: () => {
				done()
				showLoginChoiceSelector(im)
			},
		})
		return { component: selector, focus: selector }
	})
}

async function handleKimchiApiKeyLogin(im: InteractiveMode): Promise<void> {
	const modeLike = im as unknown as LoginModeLike
	// Mirror the account login: region first when selector support exists, then
	// the key/endpoint inputs.
	const currentRegion = loadConfig().region
	if (!modeLike.showSelector) {
		await runKimchiApiKeyLogin(im, currentRegion)
		return
	}

	modeLike.showSelector((done) => {
		const selector = createRegionSelector({
			currentRegion,
			onSelect: (region) => {
				done()
				void runKimchiApiKeyLogin(im, region)
			},
			onBack: () => {
				done()
				showLoginChoiceSelector(im)
			},
		})
		return { component: selector, focus: selector }
	})
}

async function runKimchiApiKeyLogin(im: InteractiveMode, region: RegionId): Promise<void> {
	const modeLike = im as unknown as LoginModeLike
	const showStatus = modeLike.showStatus?.bind(modeLike)
	const showError = im.showError.bind(im)
	const session = modeLike.session
	const runtime = session?.modelRuntime
	if (!runtime) {
		showError("Kimchi API-key login failed: model registry is unavailable")
		return
	}
	if (!modeLike.showExtensionInput) {
		showError("Kimchi API-key login failed: text input is unavailable")
		return
	}
	const registry = asLoginRegistry(runtime)

	// Self-hosted needs its console URL before the endpoint default can be
	// derived; Esc returns to the auth-method selector, like the key prompt.
	// The prompt resolves the install's endpoints (discovered or base-derived)
	// that drive the gateway derivation.
	let selfHostedEndpoints: SelfHostedEndpoints | undefined
	if (region === "self-hosted") {
		selfHostedEndpoints = await promptSelfHostedEndpointsViaIm(im)
		if (selfHostedEndpoints === undefined) {
			if (modeLike.showSelector) showLoginChoiceSelector(im)
			return
		}
	}

	const apiKey = await modeLike.showExtensionInput("Kimchi API Key:", "Enter your Kimchi API key")
	if (apiKey === undefined) {
		if (modeLike.showSelector) showLoginChoiceSelector(im)
		return
	}
	let endpoint = ""
	if (region !== "self-hosted") {
		// Self-hosted derives the gateway from the base URL; a separate endpoint
		// prompt would invite a divergence that is never persisted (see
		// performKimchiApiKeyLogin in the login flow).
		const defaultEndpoint = endpointsForRegion(region).llmBaseUrl
		const endpointInput = await modeLike.showExtensionInput(
			`Kimchi endpoint (press Enter to use ${defaultEndpoint}):`,
			"",
		)
		if (endpointInput === undefined) {
			if (modeLike.showSelector) showLoginChoiceSelector(im)
			return
		}
		endpoint = endpointInput.trim()
	}

	await runTuiLogin(im, () =>
		performKimchiApiKeyLogin(
			{
				modelRegistry: registry,
				setModel: (model) => session.setModel(model, { persist: true }),
				getCurrentModel: () => session.model,
				showStatus,
				showError,
				addFeedback: (message) => addLoginFeedback(im, message),
			},
			{
				apiKey,
				endpoint,
				region,
				selfHostedEndpoints,
			},
		),
	)
}

const activeSubscriptionLogins = new WeakSet<InteractiveMode>()

function showSubscriptionLogin(im: InteractiveMode): void {
	const modeLike = im as unknown as LoginModeLike
	if (
		!modeLike.showSelector ||
		!modeLike.getLoginProviderOptions ||
		!modeLike.showLoginDialog ||
		!modeLike.session?.modelRuntime
	) {
		void oauthDelegate.original.call(im, "login")
		return
	}

	const providerOptions = filterCodexSubscription(
		modeLike.getLoginProviderOptions("oauth").filter((provider) => !isKimchiProvider(provider.id)),
	)
	if (providerOptions.length === 0) {
		modeLike.showStatus?.("No subscription providers available.")
		return
	}

	modeLike.showSelector((done) => {
		const selector = new OAuthSelectorComponent(
			"login",
			providerOptions,
			async (providerId) => {
				done()
				// One instance shares completeProviderAuthentication across providers.
				// Serialize the entire dialog/post-processing tail so nested flows
				// cannot capture and restore another attempt's temporary wrapper.
				if (activeSubscriptionLogins.has(im)) return
				activeSubscriptionLogins.add(im)
				try {
					const providerOption = providerOptions.find((provider) => provider.id === providerId)
					if (!providerOption) return

					// Pre-populate models.json before upstream login so that when
					// upstream calls completeProviderAuthentication → refresh() the
					// subscription models are already discoverable through models.json.
					await prePopulateSubscriptionModels(providerOption.id)

					// Upstream catches cancellation and login failures and resolves the dialog
					// normally. Its completion hook is the only reliable success boundary,
					// including when stale credentials survive a failed re-login.
					const completeAuthentication = modeLike.completeProviderAuthentication
					let loginCompleted = false
					const trackCompletedAuthentication = completeAuthentication
						? async (...args: Parameters<NonNullable<LoginModeLike["completeProviderAuthentication"]>>) => {
								await completeAuthentication.apply(im, args)
								if (args[0] === providerOption.id) loginCompleted = true
							}
						: undefined
					if (trackCompletedAuthentication) {
						modeLike.completeProviderAuthentication = trackCompletedAuthentication
					}
					try {
						await modeLike.showLoginDialog?.(providerOption.id, providerOption.name)
					} finally {
						if (modeLike.completeProviderAuthentication === trackCompletedAuthentication) {
							modeLike.completeProviderAuthentication = completeAuthentication
						}
					}

					// After upstream login returns, refresh the registry so the models
					// from models.json become available without requiring a manual /reload.
					const registry = modeLike.session?.modelRuntime
					if (registry && typeof registry.refresh === "function") {
						let refreshFailed = false
						let refreshResult: Awaited<ReturnType<ModelRuntime["refresh"]>> | undefined
						try {
							refreshResult = await registry.refresh()
						} catch {
							refreshFailed = true
						}
						const providerModels = asLoginRegistry(registry)
							.getAvailable()
							.filter((model) => model.provider === providerOption.id)
						refreshFailed ||= Boolean(refreshResult?.aborted || (refreshResult?.errors.size ?? 0) > 0)
						if (loginCompleted && providerModels.length === 0) {
							addLoginFeedback(
								im,
								refreshFailed
									? formatSubscriptionCatalogRefreshMessage(providerOption.name)
									: formatSubscriptionNoModelsMessage(providerOption.name),
							)
						}
					}
				} catch (error) {
					im.showError(`Subscription login failed: ${error instanceof Error ? error.message : String(error)}`)
				} finally {
					activeSubscriptionLogins.delete(im)
				}
			},
			() => {
				done()
				showLoginChoiceSelector(im)
			},
		)
		return { component: selector, focus: selector }
	})
}

function showLoginChoiceSelector(im: InteractiveMode): void {
	const modeLike = im as unknown as LoginModeLike
	if (!modeLike.showSelector) {
		void handleKimchiLogin(im)
		return
	}

	// SSO is offered wherever a region has an Auth0 tenant (always: US + EU).
	const ssoAvailable = ssoAvailableRegions().length > 0

	modeLike.showSelector((done) => {
		const selector = createLoginChoiceSelector({
			onKimchiSso: ssoAvailable
				? () => {
						done()
						void handleKimchiSsoLogin(im)
					}
				: undefined,
			onKimchiAccount: () => {
				done()
				void handleKimchiLogin(im)
			},
			onKimchiApiKey: () => {
				done()
				void handleKimchiApiKeyLogin(im)
			},
			onSubscription: () => {
				done()
				showSubscriptionLogin(im)
			},
			onCancel: () => {
				done()
				modeLike.ui?.requestRender()
			},
		})
		return { component: selector, focus: selector }
	})
}

/** Kimchi SSO: region (with OAuth tenant) first, then the upstream login
 * dialog driving the provider's OAuth login. */
async function handleKimchiSsoLogin(im: InteractiveMode): Promise<void> {
	const modeLike = im as unknown as LoginModeLike
	const currentRegion = loadConfig().region
	const ssoRegions = ssoAvailableRegions()

	if (!modeLike.showSelector || ssoRegions.length <= 1) {
		await runKimchiSsoLogin(im, ssoRegions[0]?.id ?? currentRegion)
		return
	}

	modeLike.showSelector((done) => {
		const selector = createRegionSelector({
			currentRegion,
			regions: ssoRegions,
			onSelect: (region) => {
				done()
				void runKimchiSsoLogin(im, region)
			},
			onBack: () => {
				done()
				showLoginChoiceSelector(im)
			},
		})
		return { component: selector, focus: selector }
	})
}

async function runKimchiSsoLogin(im: InteractiveMode, region: RegionId): Promise<void> {
	const modeLike = im as unknown as LoginModeLike
	const showError = im.showError.bind(im)
	const session = modeLike.session
	const runtime = session?.modelRuntime
	if (!runtime) {
		showError("Kimchi SSO login failed: model registry is unavailable")
		return
	}
	if (!modeLike.showLoginDialog) {
		showError("Kimchi SSO login failed: the login dialog is unavailable on this surface")
		return
	}

	// The dialog drives the provider's registered OAuth login; the region the
	// user just picked is handed over through the pending-region slot.
	setPendingOAuthRegion(region)
	await runTuiLogin(
		im,
		() =>
			modeLike.showLoginDialog?.(KIMCHI_PROVIDER_ID, "Kimchi", () => showLoginChoiceSelector(im)) ?? Promise.resolve(),
	)
}

async function patchedShowOAuthSelector(this: InteractiveMode, mode: "login" | "logout") {
	if (mode === "login") {
		showLoginChoiceSelector(this)
		return
	}
	return showLogoutSelector(this)
}

async function showLogoutSelector(im: InteractiveMode): Promise<void> {
	const modeLike = im as unknown as LoginModeLike
	if (!modeLike.showSelector || !modeLike.getLogoutProviderOptions || !modeLike.session?.modelRuntime) {
		await oauthDelegate.original.call(im, "logout")
		return
	}

	let providerOptions: AuthSelectorProvider[]
	try {
		providerOptions = await modeLike.getLogoutProviderOptions()
	} catch (error) {
		im.showError(`Could not read stored credentials: ${error instanceof Error ? error.message : String(error)}`)
		return
	}
	if (providerOptions.length === 0) {
		modeLike.showStatus?.("No stored credentials to remove.")
		return
	}

	modeLike.showSelector((done) => {
		const selector = new OAuthSelectorComponent(
			"logout",
			providerOptions,
			async (providerId) => {
				done()
				const providerOption = providerOptions.find((provider) => provider.id === providerId)
				if (!providerOption) return

				try {
					if (isKimchiProvider(providerOption.id)) {
						// Shared logout coordinator (also used by ACP): captures the saved
						// OAuth refresh tokens before mutation, detaches local/process
						// credentials, revokes the tokens at the identity provider, and
						// reports the outcome honestly. An unconfirmed revocation is not a
						// local failure: cleanup succeeded, only the provider could not
						// confirm the revocation, so it is reported as a warning.
						// The login store is resolved once and reused for runtime sync:
						// after the local clear a fresh loginAuthPath lookup could fall
						// back to the default harness store and clear that instead.
						// The runtime's Kimchi API-key overlays are removed and awaited
						// before the registry sync: a surviving overlay would keep
						// authenticating after logout and fail the sync below.
						// The coordinator runs inside the upstream login-transition
						// wrapper: while the session is busy it refuses with a warning
						// instead of claiming success, and the org policy refresh
						// follows the coordinator in a finally.
						const logoutAuthPath = getKimchiAuthPath()
						// Canonical startup-discovery models path (cli.ts's exact
						// KIMCHI_CODING_AGENT_DIR resolution), never the login auth
						// path: an explicit-dir login may resolve the auth store to
						// the default-home fallback.
						const logoutModelsPath = join(process.env.KIMCHI_CODING_AGENT_DIR ?? defaultAgentDir(), "models.json")
						let revocation: Awaited<ReturnType<typeof performKimchiLogout>>["revocation"] | undefined
						const loggedOut = await runTuiLogin(im, async () => {
							try {
								const result = await performKimchiLogout({
									authPath: logoutAuthPath,
									modelsPath: logoutModelsPath,
									invalidateRuntime: async () => {
										await removeKimchiRuntimeApiKeys(modeLike.session.modelRuntime)
										await syncKimchiAuth(asLoginRegistry(modeLike.session.modelRuntime), "", logoutAuthPath)
									},
								})
								revocation = result.revocation
							} finally {
								await refreshOrgPolicyAfterLogin()
							}
						})
						if (!loggedOut) return
						void refreshBillingStatusFromConfig({ mode: "forced" })
						await modeLike.updateAvailableProviderCount?.()
						modeLike.showStatus?.("Logged out of Kimchi")
						if (revocation?.status === "unconfirmed") {
							modeLike.showStatus?.(
								"Signed out locally; the identity provider could not confirm refresh-token revocation.",
							)
						}
						return
					}

					await modeLike.session.modelRuntime.logout(providerOption.id, {
						signal: AbortSignal.timeout(15_000),
					})
					await modeLike.updateAvailableProviderCount?.()
					const message =
						providerOption.authType === "oauth"
							? `Logged out of ${providerOption.name}`
							: `Removed stored API key for ${providerOption.name}. Environment variables and models.json config are unchanged.`
					modeLike.showStatus?.(message)
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error)
					im.showError(
						error instanceof CredentialSynchronizationError
							? `Credentials removed for ${providerOption.name}, but local model state could not be synchronized: ${message}`
							: `Logout failed: ${message}`,
					)
				}
			},
			() => {
				done()
				modeLike.ui?.requestRender()
			},
		)
		return { component: selector, focus: selector }
	})
}

async function patchedHandleLoginCommand(this: InteractiveMode, providerRef?: string) {
	if (!providerRef) {
		showLoginChoiceSelector(this)
		return
	}
	if (providerRef === KIMCHI_PROVIDER_ID) {
		await runTuiLogin(this, () => loginDelegate.original.call(this, providerRef))
		return
	}
	return loginDelegate.original.call(this, providerRef)
}

function patchedShowWarning(this: InteractiveMode, warningMessage: string): void {
	if (warningMessage.startsWith("Migrated credentials to auth.json:")) {
		logTuiNotice(warningMessage)
		return
	}
	if (warningMessage.startsWith("No models match pattern ")) {
		try {
			if (!getParsedCliArgs().options.models) {
				logTuiNotice(warningMessage)
				return
			}
		} catch {
			// If the arguments cannot be read, keep the upstream warning visible.
		}
	}
	if (warningMessage.startsWith("tmux extended-keys")) {
		if (readTmuxKeyboardWarningSeenText() === warningMessage) {
			logTuiNotice(warningMessage)
			return
		}
		try {
			writeTmuxKeyboardWarningSeenAt(new Date().toISOString(), warningMessage)
		} catch {
			// If the config cannot be written, keep showing the warning on later launches.
		}
	}
	if (warningMessage.startsWith("No models available.") && hasModelsAfterStartupAuth(this)) {
		return
	}
	warningDelegate.original.call(this, warningMessage)
}

function hasModelsAfterStartupAuth(im: InteractiveMode): boolean {
	const modeLike = im as unknown as {
		session?: { model?: unknown; modelRuntime?: { getAvailable?: () => unknown[] } }
	}
	if (modeLike.session?.model) return true
	try {
		return (modeLike.session?.modelRuntime?.getAvailable?.().length ?? 0) > 0
	} catch {
		return false
	}
}

// Apply patch on module load
applyLoginCommandPatch()
