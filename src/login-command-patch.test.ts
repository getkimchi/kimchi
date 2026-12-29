import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getModels } from "@earendil-works/pi-ai/compat"
import type { OAuthCredentials } from "@earendil-works/pi-ai/oauth"
import { InteractiveMode, initTheme, ModelRuntime } from "@earendil-works/pi-coding-agent"
import { Text } from "@earendil-works/pi-tui"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { defaultAgentDir } from "./agent-dir.js"
import { loginAuthPath } from "./auth/gateway-credentials.js"
import { getParsedCliArgs } from "./cli-args.js"
import { revokeKimchiRefreshToken } from "./cli-auth/oauth.js"
import * as configModule from "./config.js"
import { discoverEnvironmentModels, withEnvironmentModels } from "./environment-models.js"
import { setExperimentalFeaturesEnabled } from "./extensions/experimental.js"
import * as loginPatch from "./login-command-patch.js"
import * as modelsModule from "./models.js"
import * as piAuthModule from "./pi-auth.js"
import { fetchSelfHostedEndpoints } from "./self-hosted-discovery.js"

const { oauthDelegate, warningDelegate } = loginPatch

let synchronizedApiKey = ""

vi.mock("@earendil-works/pi-ai/compat", async () => {
	const actual = await vi.importActual("@earendil-works/pi-ai/compat")
	return {
		...(actual as object),
		getModels: vi.fn().mockReturnValue([]),
	}
})

// The self-hosted login prompt resolves the install's endpoints via the
// discovery document; unit tests must not hit the network.
const { codexAvailableMock } = vi.hoisted(() => ({ codexAvailableMock: vi.fn(() => true) }))
vi.mock("./extensions/login/codex-gateway.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./extensions/login/codex-gateway.js")>()),
	filterCodexSubscription: <T extends { id: string }>(providers: T[]) =>
		providers.filter((provider) => provider.id !== "kimchi-dev/openai-codex" || codexAvailableMock()),
}))

vi.mock("./cli-args.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./cli-args.js")>()
	return { ...actual, getParsedCliArgs: vi.fn(actual.getParsedCliArgs) }
})

vi.mock("./self-hosted-discovery.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./self-hosted-discovery.js")>()
	return { ...actual, fetchSelfHostedEndpoints: vi.fn() }
})

// The Kimchi logout branch runs the real shared coordinator, but unit tests
// must never reach the Auth0 revocation endpoint: only the revocation
// primitive is replaced, and it is only ever fed fake token material.
vi.mock("./cli-auth/oauth.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./cli-auth/oauth.js")>()),
	revokeKimchiRefreshToken: vi.fn(),
}))

const revokeSpy = vi.mocked(revokeKimchiRefreshToken)

// Captured at module load, before beforeEach replaces the export with a spy:
// the logout store-stability regression delegates the spied syncPiAuth to the
// real implementation so the actual file writes prove which store was
// processed.
const realSyncPiAuth = piAuthModule.syncPiAuth

beforeAll(() => {
	initTheme("default")
})

beforeEach(() => {
	// The self-hosted region is gated behind experimental features; these login
	// tests exercise the ungated (flag-on) behaviour unless stated otherwise.
	setExperimentalFeaturesEnabled(true)
	vi.stubEnv("KIMCHI_API_KEY", undefined)
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-api-login-test")
	// Auth tests should be independent of the developer machine's real config.
	vi.spyOn(configModule, "loadConfig").mockReturnValue({ apiKey: "", region: "us" } as ReturnType<
		typeof configModule.loadConfig
	>)
	vi.spyOn(configModule, "writeApiKey").mockImplementation(() => {})
	vi.spyOn(configModule, "clearApiKey").mockImplementation(() => {})
	vi.spyOn(modelsModule, "updateModelsConfig").mockResolvedValue({ models: [] })
	synchronizedApiKey = ""
	vi.spyOn(piAuthModule, "syncPiAuth").mockImplementation(async (_authPath, _modelsPath, apiKey) => {
		synchronizedApiKey = apiKey
	})
	// Default: the install predates discovery (no /env/endpoints.json), so the
	// self-hosted prompt falls back to the manual single-base derivation.
	// Individual tests override this to exercise the discovered path.
	vi.mocked(fetchSelfHostedEndpoints).mockReset()
	vi.mocked(fetchSelfHostedEndpoints).mockResolvedValue({
		status: "unavailable",
		cause: "not-found",
		reason: "no discovery document at /env/endpoints.json (HTTP 404)",
	})
	// Reset the fake Auth0 revocation primitive between tests: its default,
	// implementation-free call resolves, i.e. a confirmed revocation.
	revokeSpy.mockReset()
})

afterEach(() => {
	setExperimentalFeaturesEnabled(false)
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
	vi.mocked(getModels).mockReturnValue([])
})

function makeFakeModelRegistry() {
	// ModelRegistry delegates getAll()→runtime.getModels() and
	// getAvailable()→runtime.getAvailableSnapshot(). Tests set expectations on
	// the runtime methods; the registry-level aliases share the same mock fn so
	// pre-wrapper assertions still work.
	const getAllMock = vi.fn().mockReturnValue([])
	const getAvailableMock = vi.fn().mockReturnValue([])
	return {
		getAuth: vi.fn(async () =>
			synchronizedApiKey ? { auth: { apiKey: synchronizedApiKey, headers: {} }, env: {} } : undefined,
		),
		logout: vi.fn().mockResolvedValue(undefined),
		refresh: vi.fn().mockResolvedValue({ aborted: false, errors: new Map() }),
		getModels: getAllMock,
		getAvailableSnapshot: getAvailableMock,
		getAll: getAllMock,
		getAvailable: getAvailableMock,
		getProviderAuthStatus: vi.fn().mockReturnValue({ configured: false }),
		getProviders: vi.fn().mockReturnValue([]),
		removeRuntimeApiKey: vi.fn().mockResolvedValue(undefined),
	}
}

// biome-ignore lint/suspicious/noExplicitAny: intentionally permissive fake object for testing prototype patches
type FakeIm = Record<string, any>

function makeFakeInteractiveMode(registry: ReturnType<typeof makeFakeModelRegistry>) {
	const children: unknown[] = []
	const fakeIm: FakeIm = {
		showError: vi.fn(),
		showStatus: vi.fn(),
		completeProviderAuthentication: vi.fn().mockResolvedValue(undefined),
		showLoginDialog: vi.fn(),
		showExtensionInput: vi.fn(),
		getLoginProviderOptions: vi.fn().mockReturnValue([]),
		getLogoutProviderOptions: vi.fn().mockResolvedValue([]),
		updateAvailableProviderCount: vi.fn().mockResolvedValue(undefined),
		chatContainer: {
			addChild: vi.fn((child: unknown) => children.push(child)),
			children,
		},
		ui: {
			requestRender: vi.fn(),
		},
		session: {
			modelRuntime: registry,
			setModel: vi.fn().mockResolvedValue(undefined),
			model: undefined,
		},
		showSelector: vi.fn((build: (done: () => void) => { component: unknown; focus?: unknown }) => {
			const result = build(() => {
				fakeIm.selectorDone = true
			})
			fakeIm.selectorComponent = result.component
			fakeIm.selectorFocus = result.focus
		}),
	}
	// Upstream resolves the dialog after cancellation and failure too; only a
	// successful login reaches completeProviderAuthentication.
	fakeIm.showLoginDialog.mockImplementation(async (providerId: string, providerName: string) =>
		fakeIm.completeProviderAuthentication(providerId, providerName, "oauth", fakeIm.session.model),
	)
	return fakeIm
}

function getFeedbackMessages(fakeIm: FakeIm): string[] {
	return fakeIm.chatContainer.children
		.filter((c: unknown): c is Text => c instanceof Text)
		.map((c: Text) => (c as unknown as { text: string }).text)
}

async function flushAsyncLogin(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0))
	await Promise.resolve()
}

function waitForMockCall(spy: { mock: { calls: unknown[][] } }, timeout = 1000): Promise<void> {
	return new Promise((resolve, reject) => {
		const start = Date.now()
		const interval = setInterval(() => {
			if (spy.mock.calls.length > 0) {
				clearInterval(interval)
				resolve()
			} else if (Date.now() - start > timeout) {
				clearInterval(interval)
				reject(new Error(`Timeout waiting for mock call after ${timeout}ms`))
			}
		}, 2)
	})
}

async function selectCurrentLoginOption(fakeIm: FakeIm): Promise<void> {
	// Account login is one down (SSO is first); account leads to the region
	// selector, so confirm the default (US).
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("\n")
	await flushAsyncLogin()
	fakeIm.selectorComponent.handleInput("\n")
	await flushAsyncLogin()
}

async function selectApiKeyLoginOption(fakeIm: FakeIm, regionOffset = 0): Promise<void> {
	// API-key login is two down (SSO, account, then API key).
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("\n")
	await flushAsyncLogin()
	// API-key login leads to the region selector (same as account login);
	// confirm the region (default US unless regionOffset moves the cursor).
	for (let i = 0; i < regionOffset; i += 1) fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("\n")
	await flushAsyncLogin()
}

async function selectSubscriptionLoginOption(fakeIm: FakeIm): Promise<void> {
	// Subscription is three down (SSO, account, API key, then subscription).
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("\n")
	await Promise.resolve()
}

it("intercepts the user-facing /login command and runs Kimchi browser auth", async () => {
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-login-test")
	const cliAuthModule = await import("./cli-auth/index.js")
	const authSpy = vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockResolvedValue({ token: "test-token-123" })

	const registry = makeFakeModelRegistry()
	let refreshed = false
	registry.refresh.mockImplementation(async () => {
		await Promise.resolve()
		refreshed = true
	})
	registry.getAvailable.mockImplementation(() => (refreshed ? [{ id: "kimi-k2.6", provider: "kimchi-dev" }] : []))

	const fakeIm = makeFakeInteractiveMode(registry)
	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).handleLoginCommand
	await patched.call(fakeIm)
	await selectCurrentLoginOption(fakeIm)

	expect(fakeIm.showSelector).toHaveBeenCalledTimes(2)
	expect(authSpy).toHaveBeenCalledOnce()
	expect(fakeIm.showStatus).toHaveBeenCalledWith("Opening browser for Kimchi login...")
	expect(piAuthModule.syncPiAuth).toHaveBeenCalledWith(
		join(defaultAgentDir(), "auth.json"),
		"/tmp/kimchi-login-test/models.json",
		"test-token-123",
	)
	expect(registry.refresh).toHaveBeenCalledOnce()
	expect(fakeIm.session.setModel).toHaveBeenCalledWith({ id: "kimi-k2.6", provider: "kimchi-dev" }, { persist: true })
	expect(getFeedbackMessages(fakeIm)).toContain(
		`Logged in to Kimchi. Selected kimi-k2.6. Credentials saved to ${join(defaultAgentDir(), "auth.json")}`,
	)
})

it("does not reuse a saved Kimchi key for explicit /login", async () => {
	vi.mocked(configModule.loadConfig).mockReturnValue({
		apiKey: "stale-saved-token",
		region: "us",
	} as ReturnType<typeof configModule.loadConfig>)
	const cliAuthModule = await import("./cli-auth/index.js")
	const authSpy = vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockResolvedValue({ token: "fresh-token" })

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "kimi-k2.6", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectCurrentLoginOption(fakeIm)

	expect(authSpy).toHaveBeenCalledOnce()
	expect(fakeIm.showStatus).toHaveBeenCalledWith("Opening browser for Kimchi login...")
	expect(fakeIm.showStatus).not.toHaveBeenCalledWith("Refreshing Kimchi models with existing login...")
	expect(configModule.writeApiKey).toHaveBeenCalledWith("fresh-token", undefined, { region: "us" })
	expect(piAuthModule.syncPiAuth).toHaveBeenCalledWith(
		join(defaultAgentDir(), "auth.json"),
		"/tmp/kimchi-api-login-test/models.json",
		"fresh-token",
	)
	expect(fakeIm.session.setModel).toHaveBeenCalledWith({ id: "kimi-k2.6", provider: "kimchi-dev" }, { persist: true })
})

it("surfaces the login URL in the TUI so it can be copied into the right browser/profile", async () => {
	const loginUrl = "https://app.kimchi.dev/cli-auth?callback=http%3A%2F%2Flocalhost%3A51234&state=abc123"
	const cliAuthModule = await import("./cli-auth/index.js")
	vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockImplementation(async (options) => {
		options?.onBrowserUrl?.(loginUrl)
		return { token: "test-token-url" }
	})

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "kimi-k2.6", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectCurrentLoginOption(fakeIm)

	// Must be an intact OSC 8 hyperlink target (BEL-terminated, like upstream
	// showAuth) so "Copy Link" yields the full URL even when the visible text
	// wraps; a raw wrapped URL injects a newline that corrupts the state param.
	// The `id=` param groups the wrapped rows so the whole URL highlights as one link.
	const msg = getFeedbackMessages(fakeIm).find((m) => m.includes(`;${loginUrl}\x07`))
	expect(msg).toBeDefined()
	expect(msg).toContain("\x1b]8;id=kimchi-login-")
})

it("falls back to the first available model when the default is not present", async () => {
	const cliAuthModule = await import("./cli-auth/index.js")
	vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockResolvedValue({
		token: "test-token-456",
	})

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "other-model", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectCurrentLoginOption(fakeIm)

	expect(fakeIm.session.setModel).toHaveBeenCalledWith({ id: "other-model", provider: "kimchi-dev" }, { persist: true })
	expect(getFeedbackMessages(fakeIm)).toContainEqual(
		expect.stringContaining("Logged in to Kimchi. Selected other-model. Credentials saved to "),
	)
})

it("announces the auto-selected model when no prior Kimchi model is active", async () => {
	const cliAuthModule = await import("./cli-auth/index.js")
	vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockResolvedValue({
		token: "test-token-default",
	})

	const registry = makeFakeModelRegistry()
	// The login default is the first model in the registry, so the success
	// message announces which model was auto-selected.
	registry.getAvailable.mockReturnValue([{ id: "minimax-m3", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectCurrentLoginOption(fakeIm)

	expect(fakeIm.session.setModel).toHaveBeenCalledWith({ id: "minimax-m3", provider: "kimchi-dev" }, { persist: true })
	const messages = getFeedbackMessages(fakeIm)
	expect(messages).toContainEqual(
		expect.stringContaining("Logged in to Kimchi. Selected minimax-m3. Credentials saved to "),
	)
})

it("defaults to the Auto router when the catalog serves it", async () => {
	const cliAuthModule = await import("./cli-auth/index.js")
	vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockResolvedValue({
		token: "test-token-auto",
	})

	const registry = makeFakeModelRegistry()
	// The catalog serves the routed virtual model alongside concrete models —
	// login must prefer the router, matching the fresh-session default policy.
	registry.getAvailable.mockReturnValue([
		{ id: "glm-5.3", provider: "kimchi-dev" },
		{ id: "auto", provider: "kimchi-dev" },
	])

	const fakeIm = makeFakeInteractiveMode(registry)
	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectCurrentLoginOption(fakeIm)

	expect(fakeIm.session.setModel).toHaveBeenCalledWith({ id: "auto", provider: "kimchi-dev" }, { persist: true })
	expect(getFeedbackMessages(fakeIm)).toContainEqual(
		expect.stringContaining("Logged in to Kimchi. Selected auto. Credentials saved to "),
	)
})

it("preserves a Kimchi provider model that is already active across login", async () => {
	const cliAuthModule = await import("./cli-auth/index.js")
	vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockResolvedValue({
		token: "test-token-preserve",
	})

	const registry = makeFakeModelRegistry()
	// Registry returns the default, but the session already runs a different
	// Kimchi model — login should not clobber the user's choice.
	registry.getAvailable.mockReturnValue([
		{ id: "minimax-m3", provider: "kimchi-dev" },
		{ id: "kimi-k2.6", provider: "kimchi-dev" },
	])

	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.session.model = { id: "kimi-k2.6", provider: "kimchi-dev" }
	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectCurrentLoginOption(fakeIm)

	// Login refreshes the credential but does not switch the model away from
	// the user's prior Kimchi pick.
	expect(fakeIm.session.setModel).not.toHaveBeenCalled()
	const messages = getFeedbackMessages(fakeIm)
	expect(messages).toContainEqual(expect.stringContaining("Logged in to Kimchi. Credentials saved to "))
	expect(messages).not.toContainEqual(expect.stringContaining("Selected "))
})

it("still switches the model when the prior session model is non-Kimchi", async () => {
	const cliAuthModule = await import("./cli-auth/index.js")
	vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockResolvedValue({
		token: "test-token-switch",
	})

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "minimax-m3", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	// The prior model is from a different provider — login must switch to a
	// Kimchi model so the new credential is actually usable.
	fakeIm.session.model = { id: "gpt-4o", provider: "openai" }
	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectCurrentLoginOption(fakeIm)

	expect(fakeIm.session.setModel).toHaveBeenCalledWith({ id: "minimax-m3", provider: "kimchi-dev" }, { persist: true })
})

it("reports failure when no models are available for the provider", async () => {
	const cliAuthModule = await import("./cli-auth/index.js")
	vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockResolvedValue({
		token: "test-token-789",
	})

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([])

	const fakeIm = makeFakeInteractiveMode(registry)
	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectCurrentLoginOption(fakeIm)

	expect(fakeIm.showError).toHaveBeenCalledWith(
		"Kimchi login did not configure any available models. Your API key was saved; try again.",
	)
	expect(getFeedbackMessages(fakeIm)).not.toContain("✓ Login successful. API key saved.")
	expect(fakeIm.session.setModel).not.toHaveBeenCalled()
})

it("shows error when browser auth fails", async () => {
	const cliAuthModule = await import("./cli-auth/index.js")
	vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockRejectedValue(new Error("Browser closed"))

	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectCurrentLoginOption(fakeIm)

	expect(fakeIm.showError).toHaveBeenCalledWith("Kimchi login failed: Browser closed")
	expect(piAuthModule.syncPiAuth).not.toHaveBeenCalled()
})

it("shows the region selector after account login and runs EU browser auth when Europe is chosen", async () => {
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-login-test")
	const cliAuthModule = await import("./cli-auth/index.js")
	const authSpy = vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockResolvedValue({ token: "eu-token" })

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "kimi-k2.6", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	// First selector: auth methods. Choose "Use a Kimchi account".
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("\n")
	await flushAsyncLogin()
	// Second selector: regions. Navigate down to Europe and confirm.
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(authSpy)
	await flushAsyncLogin()

	const authOptions = authSpy.mock.calls[0]?.[0]
	expect(authOptions?.webAppUrl).toBe("https://app.eu.kimchi.dev")
	expect(configModule.writeApiKey).toHaveBeenCalledWith("eu-token", undefined, { region: "eu" })
	expect(fakeIm.session.setModel).toHaveBeenCalledWith({ id: "kimi-k2.6", provider: "kimchi-dev" }, { persist: true })
})

it("returns to the auth-method selector when Esc is pressed on the region selector", async () => {
	const cliAuthModule = await import("./cli-auth/index.js")
	// Mock the resolution: an unmocked spy would call through to the real
	// authenticateViaBrowser, which starts a callback server and opens a browser.
	const authSpy = vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockResolvedValue({ token: "test-token" })

	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	// SSO is the first option; account is one down.
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("\n")
	await flushAsyncLogin()
	// Region selector now showing; Esc back out.
	fakeIm.selectorComponent.handleInput("\x1b")
	await flushAsyncLogin()

	expect(authSpy).not.toHaveBeenCalled()
	// Back on the auth-method selector: choosing account again shows the region selector once more.
	expect(fakeIm.selectorComponent.handleInput).toBeDefined()
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("\n")
	await flushAsyncLogin()
	fakeIm.selectorComponent.handleInput("\n")
	await flushAsyncLogin()
	expect(authSpy).toHaveBeenCalledOnce()
})

it("shows the region selector without the experimental flag and logs in to the chosen EU region", async () => {
	setExperimentalFeaturesEnabled(false)
	const cliAuthModule = await import("./cli-auth/index.js")
	const authSpy = vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockResolvedValue({ token: "eu-token" })

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "kimi-k2.6", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	// Auth-method selector: "Use a Kimchi account". The region selector follows
	// even with the flag off — EU is generally available.
	// SSO is the first option; account is one down.
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("\n")
	await flushAsyncLogin()
	// Region selector: move down to Europe and confirm.
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(authSpy)
	await flushAsyncLogin()

	expect(authSpy.mock.calls[0]?.[0]?.webAppUrl).toBe("https://app.eu.kimchi.dev")
	expect(configModule.writeApiKey).toHaveBeenCalledWith("eu-token", undefined, { region: "eu" })
})

it("falls back to browser login in the configured region without a selector UI", async () => {
	vi.stubEnv("KIMCHI_WEB_APP_URL", undefined)
	vi.mocked(configModule.loadConfig).mockReturnValue({
		apiKey: "",
		region: "eu",
	} as ReturnType<typeof configModule.loadConfig>)
	const cliAuthModule = await import("./cli-auth/index.js")
	const authSpy = vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockResolvedValue({ token: "test-token" })

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "kimi-k2.6", provider: "kimchi-dev" }])
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.showSelector = undefined

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await waitForMockCall(authSpy)
	await flushAsyncLogin()

	expect(authSpy.mock.calls[0]?.[0]?.webAppUrl).toBe("https://app.eu.kimchi.dev")
	expect(configModule.writeApiKey).toHaveBeenCalledWith("test-token", undefined, { region: "eu" })
	expect(fakeIm.session.setModel).toHaveBeenCalledWith({ id: "kimi-k2.6", provider: "kimchi-dev" }, { persist: true })
})

it("prompts for Kimchi API key and endpoint with the default endpoint", async () => {
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-api-login-test")

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "kimi-k2.6", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.showExtensionInput.mockResolvedValueOnce("api-key-123").mockResolvedValueOnce("")

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectApiKeyLoginOption(fakeIm)
	await waitForMockCall(fakeIm.session.setModel)

	expect(fakeIm.showExtensionInput).toHaveBeenNthCalledWith(1, "Kimchi API Key:", "Enter your Kimchi API key")
	expect(fakeIm.showExtensionInput).toHaveBeenNthCalledWith(
		2,
		"Kimchi endpoint (press Enter to use https://llm.kimchi.dev):",
		"",
	)
	expect(fakeIm.showStatus).toHaveBeenCalledWith("Refreshing Kimchi models from https://llm.kimchi.dev...")
	expect(configModule.writeApiKey).toHaveBeenCalledWith("api-key-123", undefined, {
		llmEndpoint: "https://llm.kimchi.dev",
		region: "us",
	})
	expect(modelsModule.updateModelsConfig).toHaveBeenCalledWith(
		"/tmp/kimchi-api-login-test/models.json",
		"api-key-123",
		{
			allowCachedFallback: false,
			endpoint: "https://llm.kimchi.dev",
		},
	)
	expect(piAuthModule.syncPiAuth).toHaveBeenCalledWith(
		join(defaultAgentDir(), "auth.json"),
		"/tmp/kimchi-api-login-test/models.json",
		"api-key-123",
	)
	expect(fakeIm.session.setModel).toHaveBeenCalledWith({ id: "kimi-k2.6", provider: "kimchi-dev" }, { persist: true })
})

it("uses a custom Kimchi endpoint for API-key model discovery and config persistence", async () => {
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-api-login-test")

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "custom-model", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.showExtensionInput.mockResolvedValueOnce(" api-key-456 ").mockResolvedValueOnce(" https://custom.example/ ")

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectApiKeyLoginOption(fakeIm)
	await waitForMockCall(fakeIm.session.setModel)

	expect(fakeIm.showStatus).toHaveBeenCalledWith("Refreshing Kimchi models from https://custom.example/...")
	expect(modelsModule.updateModelsConfig).toHaveBeenCalledWith(
		"/tmp/kimchi-api-login-test/models.json",
		"api-key-456",
		{
			allowCachedFallback: false,
			endpoint: "https://custom.example/",
		},
	)
	expect(configModule.writeApiKey).toHaveBeenCalledWith("api-key-456", undefined, {
		llmEndpoint: "https://custom.example/",
		region: "us",
	})
	expect(piAuthModule.syncPiAuth).toHaveBeenCalledWith(
		join(defaultAgentDir(), "auth.json"),
		"/tmp/kimchi-api-login-test/models.json",
		"api-key-456",
	)
	expect(fakeIm.session.setModel).toHaveBeenCalledWith(
		{ id: "custom-model", provider: "kimchi-dev" },
		{ persist: true },
	)
})

it("selecting Europe for API-key login defaults the endpoint to the EU gateway", async () => {
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-api-login-test")

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "kimi-k2.6", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.showExtensionInput.mockResolvedValueOnce("eu-key-789").mockResolvedValueOnce("")

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectApiKeyLoginOption(fakeIm, 1) // Europe region
	await waitForMockCall(fakeIm.session.setModel)

	expect(fakeIm.showExtensionInput).toHaveBeenNthCalledWith(
		2,
		"Kimchi endpoint (press Enter to use https://llm.eu.kimchi.dev):",
		"",
	)
	expect(configModule.writeApiKey).toHaveBeenCalledWith("eu-key-789", undefined, {
		llmEndpoint: "https://llm.eu.kimchi.dev",
		region: "eu",
	})
	expect(modelsModule.updateModelsConfig).toHaveBeenCalledWith("/tmp/kimchi-api-login-test/models.json", "eu-key-789", {
		allowCachedFallback: false,
		endpoint: "https://llm.eu.kimchi.dev",
	})
})

it("shows the region selector for API-key login without the experimental flag and defaults the endpoint to the EU gateway", async () => {
	setExperimentalFeaturesEnabled(false)
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-api-login-test")

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "kimi-k2.6", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.showExtensionInput.mockResolvedValueOnce("eu-key-789").mockResolvedValueOnce("")

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	// The region selector follows even with the flag off — EU is generally available.
	await selectApiKeyLoginOption(fakeIm, 1) // Europe region
	await waitForMockCall(fakeIm.session.setModel)

	expect(fakeIm.showExtensionInput).toHaveBeenNthCalledWith(
		2,
		"Kimchi endpoint (press Enter to use https://llm.eu.kimchi.dev):",
		"",
	)
	expect(configModule.writeApiKey).toHaveBeenCalledWith("eu-key-789", undefined, {
		llmEndpoint: "https://llm.eu.kimchi.dev",
		region: "eu",
	})
})

it("selecting Self-hosted for API-key login prompts for the console URL, not a separate endpoint", async () => {
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-api-login-test")
	vi.mocked(fetchSelfHostedEndpoints).mockResolvedValue({
		status: "discovered",
		endpoints: {
			api: "https://kimchi.example.com/api",
			console: "https://kimchi.example.com",
			llm: "https://kimchi.example.com/llm",
		},
	})

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "kimi-k2.6", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	// Console URL prompt first, then the API key — no endpoint prompt: the
	// console URL is the single source every endpoint derives from.
	fakeIm.showExtensionInput
		.mockResolvedValueOnce(" https://kimchi.example.com/ ")
		.mockResolvedValueOnce("self-hosted-key")

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectApiKeyLoginOption(fakeIm, 2) // Self-hosted region
	await waitForMockCall(fakeIm.session.setModel)

	expect(fakeIm.showExtensionInput).toHaveBeenNthCalledWith(
		1,
		"Self-hosted Kimchi console URL:",
		"https://your-kimchi-host.example.com",
	)
	expect(fakeIm.showExtensionInput).toHaveBeenNthCalledWith(2, "Kimchi API Key:", "Enter your Kimchi API key")
	expect(fakeIm.showExtensionInput).toHaveBeenCalledTimes(2)
	// The discovery outcome is surfaced as persistent chat feedback (showStatus
	// would be coalesced away by the next status line).
	expect(
		getFeedbackMessages(fakeIm).some(
			(m) =>
				m === "Discovered endpoints — API https://kimchi.example.com/api, LLM gateway https://kimchi.example.com/llm.",
		),
	).toBe(true)
	expect(fakeIm.showStatus).toHaveBeenCalledWith("Refreshing Kimchi models from https://kimchi.example.com/llm...")
	// Self-hosted persists region + the discovered endpoints only — a stored
	// llmEndpoint would override the endpoint derivation.
	expect(configModule.writeApiKey).toHaveBeenCalledWith("self-hosted-key", undefined, {
		region: "self-hosted",
		selfHostedEndpoints: {
			api: "https://kimchi.example.com/api",
			console: "https://kimchi.example.com",
			llm: "https://kimchi.example.com/llm",
		},
	})
	expect(modelsModule.updateModelsConfig).toHaveBeenCalledWith(
		"/tmp/kimchi-api-login-test/models.json",
		"self-hosted-key",
		{
			allowCachedFallback: false,
			endpoint: "https://kimchi.example.com/llm",
		},
	)
})

it("re-prompts for the self-hosted console URL until it parses", async () => {
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-api-login-test")
	vi.mocked(fetchSelfHostedEndpoints).mockResolvedValue({
		status: "discovered",
		endpoints: {
			api: "https://kimchi.example.com/api",
			console: "https://kimchi.example.com",
			llm: "https://kimchi.example.com/llm",
		},
	})

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "kimi-k2.6", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.showExtensionInput
		.mockResolvedValueOnce("not a url")
		.mockResolvedValueOnce("https://kimchi.example.com")
		.mockResolvedValueOnce("self-hosted-key")

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectApiKeyLoginOption(fakeIm, 2) // Self-hosted region
	await waitForMockCall(fakeIm.session.setModel)

	expect(fakeIm.showError).toHaveBeenCalledWith(
		'Invalid console URL "not a url" (expected an http(s) URL, e.g. https://kimchi.example.com)',
	)
	expect(configModule.writeApiKey).toHaveBeenCalledWith("self-hosted-key", undefined, {
		region: "self-hosted",
		selfHostedEndpoints: {
			api: "https://kimchi.example.com/api",
			console: "https://kimchi.example.com",
			llm: "https://kimchi.example.com/llm",
		},
	})
})

it("Esc on the self-hosted console URL prompt returns to the auth-method selector without logging in", async () => {
	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.showExtensionInput.mockResolvedValueOnce(undefined)

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	// Account login → region selector → Self-hosted → Esc on the base URL.
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("\n")
	await flushAsyncLogin()
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("\n")
	await flushAsyncLogin()

	expect(fakeIm.showError).not.toHaveBeenCalled()
	expect(configModule.writeApiKey).not.toHaveBeenCalled()
})

it("a console URL without the discovery document errors and re-prompts without logging in", async () => {
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-api-login-test")

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "kimi-k2.6", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	// A first URL whose install serves no document, then Esc out of the
	// re-prompt: no login may happen (nothing is derived from the URL).
	fakeIm.showExtensionInput.mockResolvedValueOnce("https://kimchi.example.com").mockResolvedValueOnce(undefined)

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectApiKeyLoginOption(fakeIm, 2) // Self-hosted region
	await flushAsyncLogin()

	expect(fakeIm.showError).toHaveBeenCalledWith(
		"Endpoint discovery failed: no discovery document at /env/endpoints.json (HTTP 404). A self-hosted install must serve /env/endpoints.json.",
	)
	expect(fakeIm.showExtensionInput).toHaveBeenCalledTimes(2)
	expect(configModule.writeApiKey).not.toHaveBeenCalled()
	expect(modelsModule.updateModelsConfig).not.toHaveBeenCalled()
})

it("selecting Self-hosted for account login prompts for the console URL and targets its web app", async () => {
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-login-test")
	vi.mocked(fetchSelfHostedEndpoints).mockResolvedValue({
		status: "discovered",
		endpoints: {
			api: "https://kimchi.example.com/api",
			console: "https://kimchi.example.com",
			llm: "https://kimchi.example.com/llm",
		},
	})
	const cliAuthModule = await import("./cli-auth/index.js")
	const authSpy = vi.spyOn(cliAuthModule, "authenticateViaBrowser").mockResolvedValue({ token: "self-hosted-token" })

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "kimi-k2.6", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.showExtensionInput.mockResolvedValueOnce("https://kimchi.example.com")

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	// Auth-method selector: "Use a Kimchi account".
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("\n")
	await flushAsyncLogin()
	// Region selector: navigate down twice to Self-hosted and confirm.
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("j")
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(authSpy)
	await flushAsyncLogin()

	expect(fakeIm.showExtensionInput).toHaveBeenCalledWith(
		"Self-hosted Kimchi console URL:",
		"https://your-kimchi-host.example.com",
	)
	expect(authSpy.mock.calls[0]?.[0]?.webAppUrl).toBe("https://kimchi.example.com")
	expect(configModule.writeApiKey).toHaveBeenCalledWith("self-hosted-token", undefined, {
		region: "self-hosted",
		selfHostedEndpoints: {
			api: "https://kimchi.example.com/api",
			console: "https://kimchi.example.com",
			llm: "https://kimchi.example.com/llm",
		},
	})
})

it("a discovered self-hosted install drives the LLM gateway from the document and persists the endpoints", async () => {
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-api-login-test")
	vi.mocked(fetchSelfHostedEndpoints).mockResolvedValue({
		status: "discovered",
		endpoints: {
			api: "https://kimchi.example.com",
			console: "https://kimchi.example.com",
			llm: "https://llm.example.com",
		},
	})

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "kimi-k2.6", provider: "kimchi-dev" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.showExtensionInput.mockResolvedValueOnce("https://kimchi.example.com").mockResolvedValueOnce("self-hosted-key")

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectApiKeyLoginOption(fakeIm, 2) // Self-hosted region
	await waitForMockCall(fakeIm.session.setModel)

	expect(getFeedbackMessages(fakeIm).some((m) => m === "Checking https://kimchi.example.com/env/endpoints.json…")).toBe(
		true,
	)
	expect(
		getFeedbackMessages(fakeIm).some(
			(m) => m === "Discovered endpoints — API https://kimchi.example.com, LLM gateway https://llm.example.com.",
		),
	).toBe(true)
	// The models refresh targets the DISCOVERED gateway origin, not base/llm.
	expect(fakeIm.showStatus).toHaveBeenCalledWith("Refreshing Kimchi models from https://llm.example.com...")
	expect(modelsModule.updateModelsConfig).toHaveBeenCalledWith(
		"/tmp/kimchi-api-login-test/models.json",
		"self-hosted-key",
		{
			allowCachedFallback: false,
			endpoint: "https://llm.example.com",
		},
	)
	// The endpoints are persisted next to the console URL.
	expect(configModule.writeApiKey).toHaveBeenCalledWith("self-hosted-key", undefined, {
		region: "self-hosted",
		selfHostedEndpoints: {
			api: "https://kimchi.example.com",
			console: "https://kimchi.example.com",
			llm: "https://llm.example.com",
		},
	})
})

it("Esc on the API-key region selector returns to the auth-method selector", async () => {
	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	fakeIm.selectorComponent.handleInput("j") // SSO first
	fakeIm.selectorComponent.handleInput("j") // API key option
	fakeIm.selectorComponent.handleInput("\n")
	await flushAsyncLogin()

	// Region selector is up; Esc goes back to the auth-method selector.
	fakeIm.selectorComponent.handleInput("\x1b")
	await flushAsyncLogin()

	expect(fakeIm.showSelector).toHaveBeenCalledTimes(3)
	expect(fakeIm.showExtensionInput).not.toHaveBeenCalled()
	expect(configModule.writeApiKey).not.toHaveBeenCalled()
})

it("does not persist API-key login when model discovery rejects an invalid key", async () => {
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-api-login-test")
	vi.mocked(modelsModule.updateModelsConfig).mockRejectedValueOnce(
		new modelsModule.ModelsFetchError("Failed to fetch models: 401 Unauthorized", {
			status: 401,
			transient: false,
		}),
	)

	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.showExtensionInput.mockResolvedValueOnce("bad-key").mockResolvedValueOnce("https://llm.kimchi.dev")

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectApiKeyLoginOption(fakeIm)
	await waitForMockCall(fakeIm.showError)

	expect(fakeIm.showError).toHaveBeenCalledWith(
		"Invalid API key. Please check your key and try again. No changes were saved.",
	)
	expect(configModule.writeApiKey).not.toHaveBeenCalled()
	expect(piAuthModule.syncPiAuth).not.toHaveBeenCalled()
	expect(registry.refresh).not.toHaveBeenCalled()
	expect(fakeIm.session.setModel).not.toHaveBeenCalled()
})

it("does not persist API-key login when the endpoint is unreachable", async () => {
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-api-login-test")
	vi.mocked(modelsModule.updateModelsConfig).mockRejectedValueOnce(
		new modelsModule.ModelsFetchError("Failed to fetch models: network down", { transient: true }),
	)

	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.showExtensionInput.mockResolvedValueOnce("api-key-123").mockResolvedValueOnce("https://offline.example")

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectApiKeyLoginOption(fakeIm)
	await waitForMockCall(fakeIm.showError)

	expect(fakeIm.showError).toHaveBeenCalledWith(
		"Kimchi endpoint is unreachable or temporarily unavailable (Failed to fetch models: network down). Check the endpoint and try again. No changes were saved.",
	)
	expect(configModule.writeApiKey).not.toHaveBeenCalled()
	expect(piAuthModule.syncPiAuth).not.toHaveBeenCalled()
	expect(registry.refresh).not.toHaveBeenCalled()
	expect(fakeIm.session.setModel).not.toHaveBeenCalled()
})

it("keeps the validated API key persisted when registry refresh rejects", async () => {
	const registry = makeFakeModelRegistry()
	registry.getAll.mockReturnValue([{ id: "kimi-k2.6", provider: "kimchi-dev/castai" }])
	registry.refresh.mockRejectedValue(new Error("registry refresh failed"))

	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.showExtensionInput.mockResolvedValueOnce("api-key-123").mockResolvedValueOnce("https://llm.kimchi.dev")

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectApiKeyLoginOption(fakeIm)
	await waitForMockCall(fakeIm.showError)

	expect(fakeIm.showError).toHaveBeenCalledWith(
		"Kimchi model refresh failed: registry refresh failed. Your API key was saved; wait a moment and try again.",
	)
	expect(piAuthModule.syncPiAuth).toHaveBeenCalledWith(
		join(defaultAgentDir(), "auth.json"),
		"/tmp/kimchi-api-login-test/models.json",
		"api-key-123",
	)
	expect(configModule.writeApiKey).toHaveBeenCalledWith("api-key-123", undefined, {
		llmEndpoint: "https://llm.kimchi.dev",
		region: "us",
	})
})

it("keeps the validated API key persisted when no Kimchi models become available", async () => {
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-api-login-test")

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockReturnValue([{ id: "gpt-4", provider: "openai" }])

	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.showExtensionInput.mockResolvedValueOnce("api-key-123").mockResolvedValueOnce("https://llm.kimchi.dev")

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectApiKeyLoginOption(fakeIm)
	await waitForMockCall(fakeIm.showError)

	expect(fakeIm.showError).toHaveBeenCalledWith(
		"Kimchi login did not configure any available models. Your API key was saved; try again.",
	)
	expect(piAuthModule.syncPiAuth).toHaveBeenCalledWith(
		join(defaultAgentDir(), "auth.json"),
		"/tmp/kimchi-api-login-test/models.json",
		"api-key-123",
	)
	expect(configModule.writeApiKey).toHaveBeenCalledWith("api-key-123", undefined, {
		llmEndpoint: "https://llm.kimchi.dev",
		region: "us",
	})
	expect(fakeIm.session.setModel).not.toHaveBeenCalled()
})

it("routes the subscription option to OpenAI Codex without showing internal Kimchi providers", async () => {
	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLoginProviderOptions.mockReturnValue([
		{ id: "kimchi-dev", name: "Kimchi", authType: "oauth" },
		{ id: "kimchi-dev/openai", name: "Kimchi", authType: "oauth" },
		{ id: "kimchi-dev/anthropic", name: "Kimchi", authType: "oauth" },
		{ id: "kimchi-dev/openai-codex", name: "OpenAI Codex", authType: "oauth" },
	])

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectSubscriptionLoginOption(fakeIm)
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(fakeIm.showLoginDialog)

	expect(fakeIm.getLoginProviderOptions).toHaveBeenCalledWith("oauth")
	expect(fakeIm.showLoginDialog).toHaveBeenCalledWith("kimchi-dev/openai-codex", "OpenAI Codex")
})

it("shows actionable account feedback after Codex login when the feed has no models", async () => {
	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLoginProviderOptions.mockReturnValue([
		{ id: "kimchi-dev/openai-codex", name: "OpenAI Codex", authType: "oauth" },
	])

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectSubscriptionLoginOption(fakeIm)
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(registry.refresh)
	await flushAsyncLogin()

	expect(getFeedbackMessages(fakeIm)).toContain(
		"OpenAI Codex login completed, but no models are available for your account. Check your subscription or contact your Kimchi administrator.",
	)
})

it.each([
	{
		outcome: "provider errors",
		refresh: async () => ({ aborted: false, errors: new Map([["kimchi-dev/openai-codex", new Error("offline")]]) }),
	},
	{ outcome: "aborted", refresh: async () => ({ aborted: true, errors: new Map() }) },
	{ outcome: "thrown", refresh: async () => Promise.reject(new Error("offline")) },
])("reports a catalog refresh failure instead of an account restriction after $outcome refresh", async ({
	refresh,
}) => {
	const registry = makeFakeModelRegistry()
	registry.refresh.mockImplementation(refresh)
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLoginProviderOptions.mockReturnValue([
		{ id: "kimchi-dev/openai-codex", name: "OpenAI Codex", authType: "oauth" },
	])

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectSubscriptionLoginOption(fakeIm)
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(registry.refresh)
	await flushAsyncLogin()

	expect(getFeedbackMessages(fakeIm)).toContain(
		"OpenAI Codex login completed, but its model catalog could not be refreshed. Retry or run /reload.",
	)
	expect(getFeedbackMessages(fakeIm)).not.toContain(
		"OpenAI Codex login completed, but no models are available for your account. Check your subscription or contact your Kimchi administrator.",
	)
})

it("does not start a second subscription login or replace the original hook while one is active", async () => {
	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLoginProviderOptions.mockReturnValue([
		{ id: "kimchi-dev/openai-codex", name: "OpenAI Codex", authType: "oauth" },
	])
	const originalCompletion = fakeIm.completeProviderAuthentication
	let finishFirstLogin!: () => void
	const firstLogin = new Promise<void>((resolve) => {
		finishFirstLogin = resolve
	})
	fakeIm.showLoginDialog.mockReturnValue(firstLogin)

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectSubscriptionLoginOption(fakeIm)
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(fakeIm.showLoginDialog)

	await patched.call(fakeIm, "login")
	await selectSubscriptionLoginOption(fakeIm)
	fakeIm.selectorComponent.handleInput("\n")
	await flushAsyncLogin()
	expect(fakeIm.showLoginDialog).toHaveBeenCalledTimes(1)

	finishFirstLogin()
	await waitForMockCall(registry.refresh)
	await flushAsyncLogin()
	expect(fakeIm.completeProviderAuthentication).toBe(originalCompletion)
	expect(getFeedbackMessages(fakeIm)).toEqual([])
})

it("does not complete Codex tracking when another provider finishes during its pending dialog", async () => {
	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLoginProviderOptions.mockReturnValue([
		{ id: "kimchi-dev/openai-codex", name: "OpenAI Codex", authType: "oauth" },
	])
	let finishCodexLogin!: () => void
	const codexLogin = new Promise<void>((resolve) => {
		finishCodexLogin = resolve
	})
	fakeIm.showLoginDialog.mockReturnValue(codexLogin)

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectSubscriptionLoginOption(fakeIm)
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(fakeIm.showLoginDialog)
	await fakeIm.completeProviderAuthentication("anthropic", "Anthropic", "oauth", undefined)

	finishCodexLogin()
	await waitForMockCall(registry.refresh)
	await flushAsyncLogin()
	expect(getFeedbackMessages(fakeIm)).toEqual([])
})

it.each([
	{ outcome: "cancelled", login: async () => undefined },
	{
		outcome: "failed",
		login: async () => {
			// Upstream reports the error internally and resolves without completing authentication.
		},
	},
])("does not report a completed Codex login after a $outcome login", async ({ login }) => {
	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.showLoginDialog.mockImplementation(login)
	fakeIm.getLoginProviderOptions.mockReturnValue([
		{ id: "kimchi-dev/openai-codex", name: "OpenAI Codex", authType: "oauth" },
	])

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectSubscriptionLoginOption(fakeIm)
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(registry.refresh)
	await flushAsyncLogin()

	expect(fakeIm.completeProviderAuthentication).not.toHaveBeenCalled()
	expect(getFeedbackMessages(fakeIm)).not.toContain(
		"OpenAI Codex login completed, but no models are available for your account. Check your subscription or contact your Kimchi administrator.",
	)
})

it("shows the empty-list status when no subscription provider is available", async () => {
	codexAvailableMock.mockReturnValueOnce(false)
	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLoginProviderOptions.mockReturnValue([
		{ id: "kimchi-dev/openai-codex", name: "OpenAI Codex", authType: "oauth" },
	])

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectSubscriptionLoginOption(fakeIm)

	expect(fakeIm.showStatus).toHaveBeenCalledWith("No subscription providers available.")
	expect(fakeIm.showLoginDialog).not.toHaveBeenCalled()
})

it("shows one Kimchi entry in generic configure and logout provider lists", async () => {
	const providers = [
		{ id: "kimchi-dev", name: "Kimchi", auth: { apiKey: { name: "API key" } } },
		{ id: "kimchi-dev/openai", name: "Kimchi", auth: { apiKey: { name: "API key" } } },
		{ id: "kimchi-dev/anthropic", name: "Kimchi", auth: { apiKey: { name: "API key" } } },
		{ id: "anthropic", name: "Anthropic", auth: { apiKey: { name: "API key" } } },
	]
	const modelRuntime = {
		getProvider: (providerId: string) => providers.find((provider) => provider.id === providerId),
		getProviderAuthStatus: () => ({ configured: false }),
		getProviders: () => providers,
		isUsingOAuth: () => false,
		listCredentials: async () => providers.map((provider) => ({ providerId: provider.id, type: "api_key" as const })),
	}
	const mode = { session: { modelRuntime } }
	// biome-ignore lint/suspicious/noExplicitAny: private upstream prototype methods are patched by design
	const prototype = InteractiveMode.prototype as any

	expect(
		prototype.getLoginProviderOptions
			.call(mode, "api_key")
			.map(({ id }: { id: string }) => id)
			.sort(),
	).toEqual(["anthropic", "kimchi-dev"])
	expect((await prototype.getLogoutProviderOptions.call(mode)).map(({ id }: { id: string }) => id).sort()).toEqual([
		"anthropic",
		"kimchi-dev",
	])
})

it("pre-populates subscription provider models in models.json before upstream login", async () => {
	const piAi = await import("@earendil-works/pi-ai/compat")
	const getModelsMock = vi.mocked(piAi.getModels)
	getModelsMock.mockReturnValue([
		{
			id: "codex",
			name: "Codex",
			provider: "openai",
			api: "openai-chat",
			baseUrl: "https://api.openai.com/v1/chat/completions",
			input: ["text"],
			contextWindow: 200000,
			maxTokens: 8192,
			reasoning: false,
			cost: { input: 3, output: 12, cacheRead: 0, cacheWrite: 0 },
		},
	] as ReturnType<typeof getModelsMock>)

	const modelsModule = await import("./models.js")
	const syncSpy = vi.spyOn(modelsModule, "syncProviderModels").mockImplementation(() => {})

	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLoginProviderOptions.mockReturnValue([{ id: "openai", name: "OpenAI", authType: "oauth" }])

	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-test-models")

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectSubscriptionLoginOption(fakeIm)
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(fakeIm.showLoginDialog)

	expect(fakeIm.showLoginDialog).toHaveBeenCalledWith("openai", "OpenAI")
	expect(syncSpy).toHaveBeenCalledOnce()
	const [_path, providerId, configs, providerConfig] = syncSpy.mock.calls[0] as unknown as [
		string,
		string,
		unknown[],
		unknown,
	]
	expect(providerId).toBe("openai")
	expect(providerConfig).toMatchObject({
		api: "openai-chat",
		baseUrl: "https://api.openai.com/v1/chat/completions",
	})
	expect(configs).toHaveLength(1)
	expect(configs[0]).toMatchObject({
		id: "codex",
		name: "Codex",
		provider: "openai",
		input: ["text"],
		contextWindow: 200000,
		maxTokens: 8192,
		reasoning: false,
	})
	syncSpy.mockRestore()
	getModelsMock.mockReturnValue([])
})

it("does not crash when registry.getAvailable returns empty after subscription login", async () => {
	const modelsModule = await import("./models.js")
	const syncSpy = vi.spyOn(modelsModule, "syncProviderModels").mockImplementation(() => {})

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockResolvedValue([])

	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLoginProviderOptions.mockReturnValue([{ id: "openai", name: "OpenAI", authType: "oauth" }])

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectSubscriptionLoginOption(fakeIm)
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(fakeIm.showLoginDialog)

	expect(fakeIm.showLoginDialog).toHaveBeenCalled()
	expect(syncSpy).not.toHaveBeenCalled()

	syncSpy.mockRestore()
})

it("does not crash when registry.getAvailable throws after subscription login", async () => {
	const modelsModule = await import("./models.js")
	const syncSpy = vi.spyOn(modelsModule, "syncProviderModels").mockImplementation(() => {})

	const registry = makeFakeModelRegistry()
	registry.getAvailable.mockRejectedValue(new Error("registry unavailable"))

	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLoginProviderOptions.mockReturnValue([{ id: "openai", name: "OpenAI", authType: "oauth" }])

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "login")
	await selectSubscriptionLoginOption(fakeIm)
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(fakeIm.showLoginDialog)

	expect(fakeIm.showLoginDialog).toHaveBeenCalled()
	expect(syncSpy).not.toHaveBeenCalled()

	syncSpy.mockRestore()
})

it("clears every persisted Kimchi credential from the running session on logout", async () => {
	const registry = makeFakeModelRegistry()
	registry.getAll.mockReturnValue([
		{ id: "sol", provider: "kimchi-dev" },
		{ id: "claude", provider: "kimchi-dev/anthropic" },
	])
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLogoutProviderOptions.mockResolvedValue([
		{ id: "kimchi-dev", name: "Kimchi", authType: "api_key", status: { configured: true } },
	])

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "logout")
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(fakeIm.showStatus)

	expect(configModule.clearApiKey).toHaveBeenCalledOnce()
	expect(piAuthModule.syncPiAuth).toHaveBeenCalledWith(
		join(defaultAgentDir(), "auth.json"),
		"/tmp/kimchi-api-login-test/models.json",
		"",
	)
	expect(registry.refresh).toHaveBeenCalledOnce()
	expect(registry.logout).not.toHaveBeenCalled()
	expect(fakeIm.showStatus).toHaveBeenCalledWith("Logged out of Kimchi")
})

it("does not report a successful Kimchi logout while the session is busy", async () => {
	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.session.isStreaming = true
	fakeIm.showWarning = vi.fn()
	fakeIm.getLogoutProviderOptions.mockResolvedValue([
		{ id: "kimchi-dev", name: "Kimchi", authType: "api_key", status: { configured: true } },
	])

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "logout")
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(fakeIm.showWarning)

	expect(configModule.clearApiKey).not.toHaveBeenCalled()
	expect(piAuthModule.syncPiAuth).not.toHaveBeenCalled()
	expect(fakeIm.updateAvailableProviderCount).not.toHaveBeenCalled()
	expect(fakeIm.showStatus).not.toHaveBeenCalled()
})

/** Fake OAuth credential handed to the shared logout coordinator's revocation
 * step. Fake token material only — never a real credential. */
function fakeOAuthCredential(refresh: string): OAuthCredentials {
	return {
		type: "oauth",
		access: `fake-access-${refresh}`,
		refresh,
		expires: 1893456000000,
		region: "eu",
		tokenUrl: "https://fake-eu.example.auth0.com/oauth/token",
		clientId: "fake-client-id",
	}
}

it("revokes the saved refresh token through the shared coordinator and reports a clean logout when confirmed", async () => {
	const credential = fakeOAuthCredential("fake-refresh-confirmed")
	// Hermetic coordinator coverage: the collector serves a fake credential and
	// the auth-file clear is a no-op; the Auth0 primitive is the module mock.
	vi.spyOn(piAuthModule, "collectDistinctKimchiOAuthCredentials").mockResolvedValue([credential])
	vi.spyOn(piAuthModule, "clearPiAuth").mockResolvedValue([])

	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLogoutProviderOptions.mockResolvedValue([
		{ id: "kimchi-dev", name: "Kimchi", authType: "api_key", status: { configured: true } },
	])

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "logout")
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(fakeIm.showStatus)
	await flushAsyncLogin()

	expect(revokeSpy).toHaveBeenCalledOnce()
	expect(revokeSpy).toHaveBeenCalledWith(credential, undefined)
	expect(fakeIm.showStatus).toHaveBeenCalledWith("Logged out of Kimchi")
	expect(fakeIm.showStatus).not.toHaveBeenCalledWith(
		"Signed out locally; the identity provider could not confirm refresh-token revocation.",
	)
	expect(fakeIm.showError).not.toHaveBeenCalled()
	// Local cleanup still ran through the shared coordinator.
	expect(configModule.clearApiKey).toHaveBeenCalledOnce()
	expect(piAuthModule.syncPiAuth).toHaveBeenCalledWith(
		loginAuthPath("/tmp/kimchi-api-login-test"),
		"/tmp/kimchi-api-login-test/models.json",
		"",
	)
})

it("reports an unconfirmed revocation as an uncertainty warning, not a local failure", async () => {
	const credential = fakeOAuthCredential("fake-refresh-unconfirmed")
	vi.spyOn(piAuthModule, "collectDistinctKimchiOAuthCredentials").mockResolvedValue([credential])
	vi.spyOn(piAuthModule, "clearPiAuth").mockResolvedValue([])
	// The provider could not confirm the revocation (e.g. timeout); local
	// cleanup itself succeeded.
	revokeSpy.mockRejectedValueOnce(new Error("fake auth0 unreachable"))

	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLogoutProviderOptions.mockResolvedValue([
		{ id: "kimchi-dev", name: "Kimchi", authType: "api_key", status: { configured: true } },
	])

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "logout")
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(fakeIm.showStatus)
	await flushAsyncLogin()

	expect(revokeSpy).toHaveBeenCalledOnce()
	// Successful local logout plus an explicit uncertainty warning — an
	// unconfirmed revocation must not be misclassified as a local failure.
	expect(fakeIm.showStatus).toHaveBeenCalledWith("Logged out of Kimchi")
	expect(fakeIm.showStatus).toHaveBeenCalledWith(
		"Signed out locally; the identity provider could not confirm refresh-token revocation.",
	)
	expect(fakeIm.showError).not.toHaveBeenCalled()
	expect(configModule.clearApiKey).toHaveBeenCalledOnce()
	expect(piAuthModule.syncPiAuth).toHaveBeenCalledWith(
		loginAuthPath("/tmp/kimchi-api-login-test"),
		"/tmp/kimchi-api-login-test/models.json",
		"",
	)
})

it("makes no Auth0 revocation call at all when only an API key was saved", async () => {
	// A fresh temp agent dir keeps the real credential collector hermetic: the
	// seeded auth.json holds only an API-key record for Kimchi (plus a
	// non-Kimchi OAuth entry the collector must exclude), so no refresh token
	// exists to revoke and the identity provider is never contacted.
	const dir = mkdtempSync(join(tmpdir(), "kimchi-tui-logout-api-key-only-"))
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", dir)
	const seed = {
		"kimchi-dev": { type: "api_key", key: "fake-api-key-only" },
		anthropic: { type: "oauth", access: "fake-anthropic-access", refresh: "fake-anthropic-refresh" },
	}
	writeFileSync(join(dir, "auth.json"), `${JSON.stringify(seed, null, 2)}\n`, { mode: 0o600 })

	try {
		const registry = makeFakeModelRegistry()
		const fakeIm = makeFakeInteractiveMode(registry)
		fakeIm.getLogoutProviderOptions.mockResolvedValue([
			{ id: "kimchi-dev", name: "Kimchi", authType: "api_key", status: { configured: true } },
		])

		// biome-ignore lint/suspicious/noExplicitAny: not present in public type
		const patched = (InteractiveMode.prototype as any).showOAuthSelector
		await patched.call(fakeIm, "logout")
		fakeIm.selectorComponent.handleInput("\n")
		await waitForMockCall(fakeIm.showStatus)

		expect(revokeSpy).not.toHaveBeenCalled()
		expect(fakeIm.showStatus).toHaveBeenCalledWith("Logged out of Kimchi")
		expect(fakeIm.showStatus).not.toHaveBeenCalledWith(
			"Signed out locally; the identity provider could not confirm refresh-token revocation.",
		)
		expect(fakeIm.showError).not.toHaveBeenCalled()
		// Local cleanup still ran on disk: the Kimchi API-key record is gone
		// while the non-Kimchi credential survives.
		const after = JSON.parse(readFileSync(join(dir, "auth.json"), "utf-8")) as Record<string, unknown>
		expect(Object.keys(after).filter((id) => id.startsWith("kimchi"))).toEqual([])
		expect(after.anthropic).toBeDefined()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

it("still attempts revocation and reports the local failure when runtime invalidation fails", async () => {
	const credential = fakeOAuthCredential("fake-refresh-local-failure")
	vi.spyOn(piAuthModule, "collectDistinctKimchiOAuthCredentials").mockResolvedValue([credential])
	vi.spyOn(piAuthModule, "clearPiAuth").mockResolvedValue([])
	// The runtime refresh rejects, so the coordinator's invalidateRuntime local
	// step fails while every other cleanup step still runs.
	const registry = makeFakeModelRegistry()
	registry.refresh.mockRejectedValue(new Error("registry refresh failed"))

	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLogoutProviderOptions.mockResolvedValue([
		{ id: "kimchi-dev", name: "Kimchi", authType: "api_key", status: { configured: true } },
	])

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "logout")
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(fakeIm.showError)
	await flushAsyncLogin()

	// Revocation is still attempted despite the local/runtime failure.
	expect(revokeSpy).toHaveBeenCalledOnce()
	expect(revokeSpy.mock.calls[0]?.[0]).toBe(credential)
	expect(fakeIm.showError).toHaveBeenCalledWith(
		"Logout failed: Kimchi logout could not complete local credential cleanup",
	)
	expect(fakeIm.showStatus).not.toHaveBeenCalledWith("Logged out of Kimchi")
	expect(fakeIm.showStatus).not.toHaveBeenCalledWith(
		"Signed out locally; the identity provider could not confirm refresh-token revocation.",
	)
	// Every local step still ran: the shared coordinator collects failures
	// instead of skipping later cleanup.
	expect(configModule.clearApiKey).toHaveBeenCalledOnce()
	expect(piAuthModule.syncPiAuth).toHaveBeenCalledWith(
		loginAuthPath("/tmp/kimchi-api-login-test"),
		"/tmp/kimchi-api-login-test/models.json",
		"",
	)
})

it("reports the combined local-failure and revocation-uncertainty message without leaking secrets", async () => {
	// Both failure classes at once: the runtime refresh rejects (the local
	// invalidateRuntime step fails) and the revocation primitive rejects with
	// raw provider text that must never reach the user.
	const credential = fakeOAuthCredential("fake-refresh-combined-failure")
	vi.spyOn(piAuthModule, "collectDistinctKimchiOAuthCredentials").mockResolvedValue([credential])
	vi.spyOn(piAuthModule, "clearPiAuth").mockResolvedValue([])
	const registry = makeFakeModelRegistry()
	registry.refresh.mockRejectedValue(new Error("registry refresh failed"))
	revokeSpy.mockRejectedValueOnce(new Error("raw Auth0 500 Internal Server Error: fake-refresh-combined-failure"))

	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLogoutProviderOptions.mockResolvedValue([
		{ id: "kimchi-dev", name: "Kimchi", authType: "api_key", status: { configured: true } },
	])

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "logout")
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(fakeIm.showError)
	await flushAsyncLogin()

	// Revocation was still attempted despite the local failure.
	expect(revokeSpy).toHaveBeenCalledOnce()
	expect(revokeSpy.mock.calls[0]?.[0]).toBe(credential)
	// The exact combined visible message: local cleanup failed AND the
	// server-side revocation outcome is unknown.
	expect(fakeIm.showError).toHaveBeenCalledWith(
		"Logout failed: Kimchi logout could not complete local credential cleanup; server-side revocation could not be confirmed",
	)
	// No error surface ever repeats the refresh token, the raw provider
	// response, or the runtime's underlying error text.
	for (const call of fakeIm.showError.mock.calls) {
		expect(String(call[0])).not.toContain("fake-refresh-combined-failure")
		expect(String(call[0])).not.toContain("Auth0")
		expect(String(call[0])).not.toContain("500")
		expect(String(call[0])).not.toContain("registry refresh failed")
	}
	expect(fakeIm.showStatus).not.toHaveBeenCalledWith("Logged out of Kimchi")
	expect(fakeIm.showStatus).not.toHaveBeenCalledWith(
		"Signed out locally; the identity provider could not confirm refresh-token revocation.",
	)
})

it("keeps the resolved logout store stable: the explicit local store is cleared, the default fallback store is untouched", async () => {
	// Regression for the TUI logout store-stability bug. With an explicit agent
	// dir whose auth.json holds the Kimchi credential, the logout coordinator
	// resolves and clears that local store. The runtime sync must process that
	// same store: re-resolving loginAuthPath after the local clear would select
	// the default harness fallback store and wipe the fallback credentials
	// instead. Both stores below hold distinct fake credentials so a wrong
	// target is observable in the file contents, not just the call arguments.
	const dir = mkdtempSync(join(tmpdir(), "kimchi-tui-logout-store-stability-"))
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", dir)
	const fallbackAuthPath = join(defaultAgentDir(), "auth.json")
	mkdirSync(defaultAgentDir(), { recursive: true })
	const fallbackSeed = {
		"kimchi-dev": fakeOAuthCredential("fake-fallback-refresh"),
		anthropic: { type: "oauth", access: "fake-fallback-anthropic", refresh: "fake-fallback-anthropic-refresh" },
	}
	writeFileSync(fallbackAuthPath, `${JSON.stringify(fallbackSeed, null, 2)}\n`, { mode: 0o600 })
	const localSeed = {
		"kimchi-dev": fakeOAuthCredential("fake-local-refresh"),
		anthropic: { type: "oauth", access: "fake-local-anthropic", refresh: "fake-local-anthropic-refresh" },
	}
	writeFileSync(join(dir, "auth.json"), `${JSON.stringify(localSeed, null, 2)}\n`, { mode: 0o600 })

	// Delegate the spied syncPiAuth to the real implementation so pointing the
	// runtime sync at the fallback store would actually clear it on disk.
	const syncCalls: Array<[string, string, string]> = []
	vi.spyOn(piAuthModule, "syncPiAuth").mockImplementation(async (authPath, modelsPath, apiKey) => {
		syncCalls.push([authPath, modelsPath, apiKey])
		await realSyncPiAuth(authPath, modelsPath, apiKey)
	})

	try {
		const registry = makeFakeModelRegistry()
		const fakeIm = makeFakeInteractiveMode(registry)
		fakeIm.getLogoutProviderOptions.mockResolvedValue([
			{ id: "kimchi-dev", name: "Kimchi", authType: "api_key", status: { configured: true } },
		])

		// biome-ignore lint/suspicious/noExplicitAny: not present in public type
		const patched = (InteractiveMode.prototype as any).showOAuthSelector
		await patched.call(fakeIm, "logout")
		fakeIm.selectorComponent.handleInput("\n")
		await waitForMockCall(fakeIm.showStatus)
		await flushAsyncLogin()

		// The local store's credential was collected and revoked.
		expect(revokeSpy).toHaveBeenCalledOnce()
		expect(revokeSpy.mock.calls[0]?.[0].refresh).toBe("fake-local-refresh")
		// The runtime sync processed exactly the resolved local store — never
		// the default fallback store.
		expect(syncCalls).toEqual([[join(dir, "auth.json"), join(dir, "models.json"), ""]])
		// The local store was cleared of Kimchi credentials; non-Kimchi survives.
		const localAfter = JSON.parse(readFileSync(join(dir, "auth.json"), "utf-8")) as Record<string, unknown>
		expect(Object.keys(localAfter).filter((id) => id.startsWith("kimchi"))).toEqual([])
		expect(localAfter.anthropic).toBeDefined()
		// The fallback store is untouched: its credentials survive verbatim.
		const fallbackAfter = JSON.parse(readFileSync(fallbackAuthPath, "utf-8")) as Record<string, unknown>
		expect(fallbackAfter["kimchi-dev"]).toEqual(fallbackSeed["kimchi-dev"])
		expect(fallbackAfter.anthropic).toEqual(fallbackSeed.anthropic)
		expect(fakeIm.showStatus).toHaveBeenCalledWith("Logged out of Kimchi")
		expect(fakeIm.showError).not.toHaveBeenCalled()
	} finally {
		rmSync(dir, { recursive: true, force: true })
		rmSync(fallbackAuthPath, { force: true })
	}
})

it("scrubs the experimental models key through the canonical agent-dir models path, never the login auth fallback", async () => {
	// The explicit local dir holds both a raw experimental key in models.json
	// and the Kimchi credential in auth.json, so loginAuthPath resolves the
	// local store. The models scrub must target this dir's models.json —
	// deriving it from the auth store could silently point elsewhere.
	const dir = mkdtempSync(join(tmpdir(), "kimchi-tui-logout-models-scrub-"))
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", dir)
	const seed = {
		providers: {
			"kimchi-dev": { baseUrl: "https://llm.kimchi.dev/openai/v1", apiKey: "$KIMCHI_API_KEY", models: [] },
			"kimchi-experimental": {
				baseUrl: "https://llm.kimchi.dev/experimental/openai/v1",
				apiKey: "fake-legacy-raw-key",
				models: [],
			},
			"my-custom": { baseUrl: "https://custom.example.com", apiKey: "fake-unrelated-key", models: [] },
		},
	}
	writeFileSync(join(dir, "models.json"), JSON.stringify(seed, null, 2))
	writeFileSync(
		join(dir, "auth.json"),
		`${JSON.stringify({ "kimchi-dev": { type: "api_key", key: "fake-stored-key" } }, null, 2)}\n`,
		{ mode: 0o600 },
	)

	try {
		const registry = makeFakeModelRegistry()
		const fakeIm = makeFakeInteractiveMode(registry)
		fakeIm.getLogoutProviderOptions.mockResolvedValue([
			{ id: "kimchi-dev", name: "Kimchi", authType: "api_key", status: { configured: true } },
		])

		// biome-ignore lint/suspicious/noExplicitAny: not present in public type
		const patched = (InteractiveMode.prototype as any).showOAuthSelector
		await patched.call(fakeIm, "logout")
		fakeIm.selectorComponent.handleInput("\n")
		await waitForMockCall(fakeIm.showStatus)
		await flushAsyncLogin()

		expect(fakeIm.showStatus).toHaveBeenCalledWith("Logged out of Kimchi")
		expect(fakeIm.showError).not.toHaveBeenCalled()
		// The raw key is gone and the placeholder is in; every unrelated
		// provider and field survives byte-for-value.
		const after = JSON.parse(readFileSync(join(dir, "models.json"), "utf-8")) as {
			providers: Record<string, { apiKey?: string }>
		}
		expect(after.providers["kimchi-experimental"]?.apiKey).toBe("$KIMCHI_API_KEY")
		expect(after.providers["my-custom"]).toEqual(seed.providers["my-custom"])
		expect(readFileSync(join(dir, "models.json"), "utf-8")).not.toContain("fake-legacy-raw-key")
		// The local auth store's Kimchi entry was cleared by the same logout.
		const authAfter = JSON.parse(readFileSync(join(dir, "auth.json"), "utf-8")) as Record<string, unknown>
		expect(Object.keys(authAfter).filter((id) => id.startsWith("kimchi"))).toEqual([])
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

it("reports the fixed clear_experimental_models_key failure while still completing every other cleanup step", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kimchi-tui-logout-models-fail-"))
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", dir)
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({ providers: { "kimchi-experimental": { apiKey: "fake-legacy-raw-key", models: [] } } }),
	)
	writeFileSync(
		join(dir, "auth.json"),
		`${JSON.stringify({ "kimchi-dev": { type: "api_key", key: "fake-stored-key" } }, null, 2)}\n`,
		{ mode: 0o600 },
	)
	vi.spyOn(modelsModule, "clearExperimentalApiKey").mockRejectedValueOnce(
		new Error("models scrub failed for fake-legacy-raw-key"),
	)
	// Resolved BEFORE the logout clears auth.json: a later loginAuthPath(dir)
	// re-computation would fall back to the default home store.
	const expectedAuthPath = loginAuthPath(dir)

	try {
		const registry = makeFakeModelRegistry()
		const fakeIm = makeFakeInteractiveMode(registry)
		fakeIm.getLogoutProviderOptions.mockResolvedValue([
			{ id: "kimchi-dev", name: "Kimchi", authType: "api_key", status: { configured: true } },
		])

		// biome-ignore lint/suspicious/noExplicitAny: not present in public type
		const patched = (InteractiveMode.prototype as any).showOAuthSelector
		await patched.call(fakeIm, "logout")
		fakeIm.selectorComponent.handleInput("\n")
		await waitForMockCall(fakeIm.showError)
		await flushAsyncLogin()

		// The caller-visible failure is the fixed secret-free aggregate label.
		expect(fakeIm.showError).toHaveBeenCalledWith(
			"Logout failed: Kimchi logout could not complete local credential cleanup",
		)
		for (const call of fakeIm.showError.mock.calls) {
			expect(String(call[0])).not.toContain("fake-legacy-raw-key")
		}
		// Every other local cleanup step still ran.
		expect(configModule.clearApiKey).toHaveBeenCalledOnce()
		const authAfter = JSON.parse(readFileSync(join(dir, "auth.json"), "utf-8")) as Record<string, unknown>
		expect(Object.keys(authAfter).filter((id) => id.startsWith("kimchi"))).toEqual([])
		expect(piAuthModule.syncPiAuth).toHaveBeenCalledWith(expectedAuthPath, join(dir, "models.json"), "")
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

it("preserves upstream logout behavior for non-Kimchi providers", async () => {
	const registry = makeFakeModelRegistry()
	const fakeIm = makeFakeInteractiveMode(registry)
	fakeIm.getLogoutProviderOptions.mockResolvedValue([
		{ id: "kimchi-dev/openai-codex", name: "OpenAI Codex", authType: "oauth", status: { configured: true } },
	])

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "logout")
	fakeIm.selectorComponent.handleInput("\n")
	await waitForMockCall(registry.logout)

	expect(registry.logout).toHaveBeenCalledWith("kimchi-dev/openai-codex", { signal: expect.any(AbortSignal) })
	expect(configModule.clearApiKey).not.toHaveBeenCalled()
	expect(piAuthModule.syncPiAuth).not.toHaveBeenCalled()
	expect(fakeIm.showStatus).toHaveBeenCalledWith("Logged out of OpenAI Codex")
})

it("delegates logout to upstream when required selector internals are unavailable", async () => {
	const stub = vi.fn().mockResolvedValue(undefined)
	const saved = oauthDelegate.original
	oauthDelegate.original = stub

	try {
		const fakeIm = makeFakeInteractiveMode(makeFakeModelRegistry())
		fakeIm.showSelector = undefined

		// biome-ignore lint/suspicious/noExplicitAny: not present in public type
		const patched = (InteractiveMode.prototype as any).showOAuthSelector
		await patched.call(fakeIm, "logout")

		expect(stub).toHaveBeenCalledOnce()
		expect(stub).toHaveBeenCalledWith("logout")
	} finally {
		oauthDelegate.original = saved
	}
})

it("reports when there are no stored credentials to remove", async () => {
	const fakeIm = makeFakeInteractiveMode(makeFakeModelRegistry())

	// biome-ignore lint/suspicious/noExplicitAny: not present in public type
	const patched = (InteractiveMode.prototype as any).showOAuthSelector
	await patched.call(fakeIm, "logout")

	expect(fakeIm.showStatus).toHaveBeenCalledWith("No stored credentials to remove.")
	expect(fakeIm.showSelector).not.toHaveBeenCalled()
})

describe("filtered upstream warnings", () => {
	const warningStub = vi.fn()
	let savedWarning: typeof warningDelegate.original
	let fakeIm: FakeIm

	beforeEach(() => {
		savedWarning = warningDelegate.original
		warningStub.mockClear()
		warningDelegate.original = warningStub
		vi.mocked(getParsedCliArgs).mockReturnValue({ options: {}, positionals: [] })
		fakeIm = makeFakeInteractiveMode(makeFakeModelRegistry())
	})

	afterEach(() => {
		warningDelegate.original = savedWarning
	})

	function showWarning(message: string): void {
		// biome-ignore lint/suspicious/noExplicitAny: not present in public type
		const patched = (InteractiveMode.prototype as any).showWarning
		patched.call(fakeIm, message)
	}

	it("logs credential migration warnings without showing them", () => {
		const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const warning = "Migrated credentials to auth.json: OAuth credentials"

		showWarning(warning)

		expect(warningStub).not.toHaveBeenCalled()
		expect(consoleWarn).toHaveBeenCalledWith(`kimchi: ${warning}`)
	})

	it("logs a no-match warning for a saved model list without showing it", () => {
		const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const warning = 'No models match pattern "kimchi-dev/retired-model"'

		showWarning(warning)

		expect(warningStub).not.toHaveBeenCalled()
		expect(consoleWarn).toHaveBeenCalledWith('kimchi: No models match pattern "kimchi-dev/retired-model"')
	})

	it("keeps a no-match warning when --models was passed", () => {
		vi.mocked(getParsedCliArgs).mockReturnValue({ options: { models: "kimchi-dev/retired-model" }, positionals: [] })
		const warning = 'No models match pattern "kimchi-dev/retired-model"'

		showWarning(warning)

		expect(warningStub).toHaveBeenCalledWith(warning)
	})

	it("still shows other model-scope warnings", () => {
		const warning = 'Pattern "x" matches several providers: a, b. Use provider/id to choose one.'

		showWarning(warning)

		expect(warningStub).toHaveBeenCalledWith(warning)
	})

	it("shows the tmux extended-keys warning once, then only logs it", () => {
		vi.spyOn(configModule, "readTmuxKeyboardWarningSeenText")
			.mockReturnValueOnce(undefined)
			.mockReturnValueOnce("tmux extended-keys support is unavailable; keyboard input may be limited")
		const writeSeenAt = vi.spyOn(configModule, "writeTmuxKeyboardWarningSeenAt").mockImplementation(() => {})
		const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const warning = "tmux extended-keys support is unavailable; keyboard input may be limited"

		showWarning(warning)
		showWarning(warning)

		expect(warningStub).toHaveBeenCalledOnce()
		expect(warningStub).toHaveBeenCalledWith(warning)
		expect(writeSeenAt).toHaveBeenCalledOnce()
		expect(writeSeenAt).toHaveBeenCalledWith(expect.any(String), warning)
		expect(consoleWarn).toHaveBeenCalledOnce()
		expect(consoleWarn).toHaveBeenCalledWith(`kimchi: ${warning}`)
	})

	it("keeps showing the tmux warning when its seen timestamp cannot be saved", () => {
		vi.spyOn(configModule, "readTmuxKeyboardWarningSeenText").mockReturnValue(undefined)
		const writeSeenAt = vi.spyOn(configModule, "writeTmuxKeyboardWarningSeenAt").mockImplementation(() => {
			throw new Error("config is read-only")
		})
		const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const warning = "tmux extended-keys support is unavailable; keyboard input may be limited"

		expect(() => {
			showWarning(warning)
			showWarning(warning)
		}).not.toThrow()

		expect(warningStub).toHaveBeenCalledTimes(2)
		expect(writeSeenAt).toHaveBeenCalledTimes(2)
		expect(consoleWarn).not.toHaveBeenCalled()
	})

	it("shows a new tmux warning text once and replaces the stored text", () => {
		const first = "tmux extended-keys is off. Keyboard input may be limited."
		const second = "tmux extended-keys-format is xterm. Keyboard input may be limited."
		vi.spyOn(configModule, "readTmuxKeyboardWarningSeenText").mockReturnValueOnce(first).mockReturnValueOnce(second)
		const writeSeenAt = vi.spyOn(configModule, "writeTmuxKeyboardWarningSeenAt").mockImplementation(() => {})
		const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {})

		showWarning(second)
		showWarning(second)

		expect(warningStub).toHaveBeenCalledOnce()
		expect(warningStub).toHaveBeenCalledWith(second)
		expect(writeSeenAt).toHaveBeenCalledExactlyOnceWith(expect.any(String), second)
		expect(consoleWarn).toHaveBeenCalledExactlyOnceWith(`kimchi: ${second}`)
	})

	it("still shows unrelated warnings", () => {
		const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const warning = "An unrelated upstream warning"

		showWarning(warning)

		expect(warningStub).toHaveBeenCalledWith(warning)
		expect(consoleWarn).not.toHaveBeenCalled()
	})
})

it("suppresses stale startup no-model warning after startup auth selected a model", () => {
	const stub = vi.fn()
	const saved = warningDelegate.original
	warningDelegate.original = stub

	try {
		const fakeIm = makeFakeInteractiveMode(makeFakeModelRegistry())
		fakeIm.session.model = { id: "kimi-k2.6", provider: "kimchi-dev" }

		// biome-ignore lint/suspicious/noExplicitAny: not present in public type
		const patched = (InteractiveMode.prototype as any).showWarning
		patched.call(fakeIm, "No models available. Use /login to log into a provider via OAuth or API key.")

		expect(stub).not.toHaveBeenCalled()
	} finally {
		warningDelegate.original = saved
	}
})

it("keeps real no-model warnings when no model became available", () => {
	const stub = vi.fn()
	const saved = warningDelegate.original
	warningDelegate.original = stub

	try {
		const fakeIm = makeFakeInteractiveMode(makeFakeModelRegistry())

		// biome-ignore lint/suspicious/noExplicitAny: not present in public type
		const patched = (InteractiveMode.prototype as any).showWarning
		patched.call(fakeIm, "No models available. Use /login to log into a provider via OAuth or API key.")

		expect(stub).toHaveBeenCalledOnce()
	} finally {
		warningDelegate.original = saved
	}
})

describe("logout runtime API-key overlay detachment", () => {
	const runtimeModel = {
		slug: "runtime-model",
		display_name: "Runtime Model",
		provider: "ai-enabler",
		reasoning: false,
		input_modalities: ["text"] as ("text" | "image")[],
		is_serverless: true,
		limits: { context_window: 1000, max_output_tokens: 100 },
	} as const

	it("removes the session runtime's Kimchi API-key overlays before the registry sync", async () => {
		const registry = makeFakeModelRegistry()
		registry.getProviders.mockReturnValue([{ id: "kimchi-dev" }, { id: "kimchi-dev/anthropic" }, { id: "anthropic" }])
		const fakeIm = makeFakeInteractiveMode(registry)
		fakeIm.getLogoutProviderOptions.mockResolvedValue([
			{ id: "kimchi-dev", name: "Kimchi", authType: "api_key", status: { configured: true } },
		])

		// biome-ignore lint/suspicious/noExplicitAny: not present in public type
		const patched = (InteractiveMode.prototype as any).showOAuthSelector
		await patched.call(fakeIm, "logout")
		fakeIm.selectorComponent.handleInput("\n")
		await waitForMockCall(fakeIm.showStatus)
		await flushAsyncLogin()

		// Every Kimchi provider id was detached; non-Kimchi providers keep theirs.
		expect(registry.removeRuntimeApiKey).toHaveBeenCalledTimes(2)
		expect(registry.removeRuntimeApiKey).toHaveBeenCalledWith("kimchi-dev")
		expect(registry.removeRuntimeApiKey).toHaveBeenCalledWith("kimchi-dev/anthropic")
		expect(registry.removeRuntimeApiKey).not.toHaveBeenCalledWith("anthropic")
		expect(registry.refresh).toHaveBeenCalledOnce()
		expect(fakeIm.showStatus).toHaveBeenCalledWith("Logged out of Kimchi")
	})

	it("fails the logout honestly when the runtime overlay removal is rejected", async () => {
		const registry = makeFakeModelRegistry()
		registry.getProviders.mockReturnValue([{ id: "kimchi-dev" }])
		registry.removeRuntimeApiKey.mockRejectedValueOnce(new Error("overlay sync failed"))
		const fakeIm = makeFakeInteractiveMode(registry)
		fakeIm.getLogoutProviderOptions.mockResolvedValue([
			{ id: "kimchi-dev", name: "Kimchi", authType: "api_key", status: { configured: true } },
		])

		// biome-ignore lint/suspicious/noExplicitAny: not present in public type
		const patched = (InteractiveMode.prototype as any).showOAuthSelector
		await patched.call(fakeIm, "logout")
		fakeIm.selectorComponent.handleInput("\n")
		await waitForMockCall(fakeIm.showError)
		await flushAsyncLogin()

		expect(fakeIm.showError).toHaveBeenCalledWith(
			"Logout failed: Kimchi logout could not complete local credential cleanup",
		)
		expect(fakeIm.showStatus).not.toHaveBeenCalledWith("Logged out of Kimchi")
	})

	it("detaches a real environment-key runtime and never re-seeds it after logout", async () => {
		const dir = mkdtempSync(join(tmpdir(), "kimchi-tui-logout-runtime-"))
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", dir)
		vi.stubEnv("KIMCHI_API_KEY", "environment-key")
		// Simulate the startup --api-key/KIMCHI_API_KEY capture: the key moves
		// into the process's startup slot and out of the environment.
		expect(configModule.captureApiKeyFromEnvironment()).toBe("environment-key")
		// Seed a Kimchi credential so the logout store resolves to this local
		// auth.json instead of the default harness fallback store.
		writeFileSync(
			join(dir, "auth.json"),
			`${JSON.stringify({ "kimchi-dev": { type: "api_key", key: "saved-seed" } }, null, 2)}\n`,
			{ mode: 0o600 },
		)
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string | URL | Request) =>
				Response.json(String(url).includes("/metadata") ? { models: [runtimeModel] } : { models: [] }),
			),
		)
		try {
			const providers = modelsModule.buildModelsConfig([runtimeModel], "https://example.invalid").providers
			const discover = () =>
				discoverEnvironmentModels(join(dir, "models.json"), "environment-key", { experimental: false })
			const runtime = await withEnvironmentModels(
				ModelRuntime.create.bind(ModelRuntime),
				"environment-key",
				providers,
				discover,
				() => configModule.getEnvironmentApiKey(),
			)({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json") })
			expect((await runtime.getAuth("kimchi-dev"))?.auth.apiKey).toBe("environment-key")
			const fakeIm = makeFakeInteractiveMode(runtime as unknown as ReturnType<typeof makeFakeModelRegistry>)
			fakeIm.getLogoutProviderOptions.mockResolvedValue([
				{ id: "kimchi-dev", name: "Kimchi", authType: "api_key", status: { configured: true } },
			])

			// biome-ignore lint/suspicious/noExplicitAny: not present in public type
			const patched = (InteractiveMode.prototype as any).showOAuthSelector
			await patched.call(fakeIm, "logout")
			fakeIm.selectorComponent.handleInput("\n")
			await waitForMockCall(fakeIm.showStatus)
			await flushAsyncLogin()

			expect(fakeIm.showStatus).toHaveBeenCalledWith("Logged out of Kimchi")
			expect(fakeIm.showError).not.toHaveBeenCalled()
			// The runtime no longer authenticates: overlay detached, saved seed
			// cleared — not just the config-module variable.
			await expect(runtime.getAuth("kimchi-dev")).rejects.toThrow(/API key auth failed/)
			// A later online refresh (rediscovery included) cannot rehydrate it.
			await runtime.refresh()
			await expect(runtime.getAuth("kimchi-dev")).rejects.toThrow(/API key auth failed/)
			// Nor an offline one.
			await runtime.refresh({ allowNetwork: false })
			await expect(runtime.getAuth("kimchi-dev")).rejects.toThrow(/API key auth failed/)
			expect(runtime.getProviderAuthStatus("kimchi-dev")).toMatchObject({ configured: false })
		} finally {
			configModule.forgetRuntimeApiKey()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
