import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { defaultAgentDir } from "../../agent-dir.js"
import { prepareActivePromptKimchiCredential } from "../../auth/active-prompt-refresh.js"
import {
	rememberPreparedOAuthCredential,
	shouldReusePreparedOAuthCredential,
} from "../../auth/short-lived-credential-handoff.js"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { createModel } from "../__mocks__/model-registry.js"
import loginExtension from "./index.js"

// The package exports omit the scope resolver; use its pinned dist module as the upstream contract tests do.
const { resolveModelScopeFromModels } = await import(
	"../../../node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js"
)

const { acpMode, loadConfigMock, prepareActivePromptMock, refreshBillingStatusFromConfigMock } = vi.hoisted(() => ({
	acpMode: { current: false },
	loadConfigMock: vi.fn(),
	prepareActivePromptMock: vi.fn(),
	refreshBillingStatusFromConfigMock: vi.fn(),
}))

vi.mock("../../modes/acp/state.js", async (importOriginal) => ({
	...(await importOriginal()),
	get IS_ACP_MODE() {
		return acpMode.current
	},
}))

vi.mock("../../auth/active-prompt-refresh.js", () => ({
	prepareActivePromptKimchiCredential: prepareActivePromptMock,
}))

vi.mock("../../config.js", () => ({
	loadConfig: loadConfigMock,
	writeApiKey: vi.fn(),
}))

vi.mock("../billing/status.js", () => ({
	refreshBillingStatusFromConfig: refreshBillingStatusFromConfigMock,
}))

// Keep the real chatCompletionsApi (URL builder + scheme normalization) so baseUrl assertions
// exercise the real behavior; stub only the network/fs helpers the extension imports here.
vi.mock("../../models.js", async (importActual) => ({
	...(await importActual<typeof import("../../models.js")>()),
	updateModelsConfig: vi.fn(),
	validateApiKey: vi.fn(),
}))

type ProviderConfig = Parameters<ModelRegistry["registerProvider"]>[1]

const tempDirs: string[] = []
const cacheVariants = [
	{ syntax: "plain JSON", transform: (json: string) => json },
	{ syntax: "comments", transform: (json: string) => `// startup cache comment\n${json}` },
	{ syntax: "trailing commas", transform: (json: string) => json.replace(/\n(\s*)}/g, ",\n$1}") },
	{ syntax: "BOM", transform: (json: string) => `\uFEFF${json}` },
]

function runtimeProvider(models: ReturnType<typeof createModel>[]) {
	return {
		baseUrl: "https://example.invalid/openai/v1",
		apiKey: "$KIMCHI_API_KEY",
		api: "openai-completions",
		authHeader: true,
		models,
	}
}

// Capture the provider config the extension registers for a given customLlmEndpoint.
function providerConfigFor(customLlmEndpoint: string | undefined): ProviderConfig {
	loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint })
	const { api, registerProvider } = createExtensionApi()
	loginExtension(api)
	const [providerId, providerConfig] = registerProvider.mock.calls.find(([provider]) => provider === "kimchi-dev") ?? []
	if (providerId !== "kimchi-dev" || !providerConfig) throw new Error("Kimi provider was not registered")
	return providerConfig
}

describe("loginExtension", () => {
	beforeEach(() => {
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", "/tmp/kimchi-login-extension-test")
		acpMode.current = false
		loadConfigMock.mockReset()
	})

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
		vi.unstubAllEnvs()
		vi.clearAllMocks()
	})

	it("registers an in-memory baseUrl override for a custom endpoint, keeping /login", () => {
		const config = providerConfigFor("https://override.example/") // trailing slash must collapse
		expect(config.baseUrl).toBe("https://override.example/openai/v1")
		expect(config.oauth?.name).toBe("Sign in with SSO")
	})

	it("prefixes a scheme-less endpoint with https:// so the override is a valid URL", () => {
		// A bare "example.com" would otherwise be an invalid baseUrl that the HTTP layer drops,
		// silently falling back to the gateway (the #814 bug).
		const config = providerConfigFor("example.com")
		expect(config.baseUrl).toBe("https://example.com/openai/v1")
	})

	it("registers no baseUrl override when no custom endpoint is set, leaving models.json in charge", () => {
		const config = providerConfigFor(undefined)
		expect(config.baseUrl).toBeUndefined()
		expect(config.oauth?.name).toBe("Sign in with SSO")
	})

	it("restores OpenAI Codex subscription login while builtin API-key providers stay disabled", () => {
		loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: undefined })
		const { api, registerProvider } = createExtensionApi()
		loginExtension(api)

		// Stock pi login flow, re-labelled without "(legacy)", with no hardcoded
		// models (the gateway feed supplies them).
		const provider = registerProvider.mock.calls[0]?.[0]
		expect(provider).toMatchObject({
			id: "kimchi-dev/openai-codex",
			name: "OpenAI Codex",
			auth: { oauth: { name: "OpenAI (ChatGPT Plus/Pro)" } },
		})
		expect(provider.getModels()).toEqual([])
	})

	it("runs Kimchi credential preparation for a Codex TUI prompt", async () => {
		loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: undefined })
		vi.mocked(prepareActivePromptKimchiCredential).mockResolvedValue("ready")
		const { api, getHandler } = createExtensionApi()
		loginExtension(api)
		const ctx = createContext({
			model: { provider: "kimchi-dev/openai-codex", id: "gpt-test", input: ["text"] },
		})

		await getHandler("input")({ source: "interactive" }, ctx)

		expect(prepareActivePromptKimchiCredential).toHaveBeenCalledWith(
			expect.anything(),
			expect.any(Function),
			"kimchi-dev/openai-codex",
			ctx.modelRegistry,
		)
	})

	it("stops the prompt after transient canonical failure and requests a retry, not sign-in", async () => {
		loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: undefined })
		vi.mocked(prepareActivePromptKimchiCredential).mockResolvedValue("oauth_refresh_failed")
		const { api, getHandler } = createExtensionApi()
		const notify = vi.fn()
		loginExtension(api)

		await expect(getHandler("input")({ source: "interactive" }, createContext({ ui: { notify } }))).resolves.toEqual({
			action: "handled",
		})
		expect(notify).toHaveBeenCalledWith("OAuth refresh failed. Retry this prompt; sign-in is not required.", "error")
	})

	it("handles a credential-sync failure without submitting or requesting sign-in", async () => {
		loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: undefined })
		vi.mocked(prepareActivePromptKimchiCredential).mockResolvedValue("credential_sync_failed")
		const { api, getHandler } = createExtensionApi()
		const notify = vi.fn()
		loginExtension(api)

		await expect(getHandler("input")({ source: "interactive" }, createContext({ ui: { notify } }))).resolves.toEqual({
			action: "handled",
		})
		expect(notify).toHaveBeenCalledWith(
			"OAuth refresh succeeded, but the active credential could not be saved. Retry this prompt; sign-in is not required.",
			"error",
		)
	})

	it("releases a short-lived credential when the TUI prompt is fully settled", () => {
		loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: undefined })
		const { api, getHandler } = createExtensionApi()
		loginExtension(api)
		const ctx = createContext({ modelRegistry: { getAll: () => [] } })
		const authPath = join(defaultAgentDir(), "auth.json")
		const credential = { access: "short-replacement", refresh: "short-grant", expires: 1 }
		rememberPreparedOAuthCredential(authPath, credential, ctx.modelRegistry)
		expect(shouldReusePreparedOAuthCredential(authPath, credential, ctx.modelRegistry)).toBe(true)

		getHandler("agent_settled")({ aborted: false }, ctx)

		expect(shouldReusePreparedOAuthCredential(authPath, credential, ctx.modelRegistry)).toBe(false)
	})

	it("leaves ACP handoff release to its own prompt boundary", () => {
		acpMode.current = true
		loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: undefined })
		const { api, getHandler } = createExtensionApi()
		loginExtension(api)
		const ctx = createContext({ modelRegistry: { getAll: () => [] } })
		const authPath = join(defaultAgentDir(), "auth.json")
		const credential = { access: "short-replacement", refresh: "short-grant", expires: 1 }
		rememberPreparedOAuthCredential(authPath, credential, ctx.modelRegistry)

		getHandler("agent_settled")({ aborted: false }, ctx)

		expect(shouldReusePreparedOAuthCredential(authPath, credential, ctx.modelRegistry)).toBe(true)
	})

	it.each(
		["SSO", "API key"].flatMap((mode) => cacheVariants.map((variant) => ({ mode, ...variant }))),
	)("resolves cached nested models with $syntax before session_start with $mode", async ({ mode, transform }) => {
		const dir = mkdtempSync(join(tmpdir(), "kimchi-login-startup-scope-"))
		tempDirs.push(dir)
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", dir)
		vi.stubEnv("KIMCHI_DISABLE_BUILTIN_PROVIDERS", "1")
		vi.stubEnv("KIMCHI_API_KEY", mode === "SSO" ? undefined : "test")
		loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: undefined })
		writeFileSync(
			join(dir, "models.json"),
			transform(
				JSON.stringify(
					{
						providers: {
							"kimchi-dev": runtimeProvider([createModel("auto")]),
							"other-provider": runtimeProvider([createModel("other-model", "other-provider")]),
							"kimchi-dev/anthropic": runtimeProvider([createModel("claude-sonnet-5-5", "kimchi-dev/anthropic")]),
						},
					},
					null,
					2,
				),
			),
		)
		const credential =
			mode === "SSO"
				? { type: "oauth", access: "test", refresh: "test", expires: Date.now() + 60_000 }
				: { type: "api_key", key: "test" }
		writeFileSync(
			join(dir, "auth.json"),
			JSON.stringify({ "kimchi-dev": credential, "kimchi-dev/anthropic": credential }),
		)
		const runtime = await ModelRuntime.create({
			authPath: join(dir, "auth.json"),
			modelsPath: join(dir, "models.json"),
			allowModelNetwork: false,
			refreshOnCreate: false,
		})
		const { api, registerProvider } = createExtensionApi()

		loginExtension(api)
		for (const [providerId, config] of registerProvider.mock.calls) {
			if (typeof providerId === "string") runtime.registerProvider(providerId, config)
		}

		const { scopedModels, diagnostics } = resolveModelScopeFromModels(
			["kimchi-dev/anthropic/claude-sonnet-5-5"],
			await runtime.getAvailable(),
		)
		expect(diagnostics).toEqual([])
		expect(scopedModels.map(({ model }) => model.id)).toEqual(["claude-sonnet-5-5"])
		expect(registerProvider).not.toHaveBeenCalledWith("other-provider", expect.anything())
	})

	it("keeps ACP's session-owned provider callbacks on session_start", () => {
		acpMode.current = true
		loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: undefined })
		const { api, getHandler, registerProvider } = createExtensionApi()
		loginExtension(api)
		registerProvider.mockClear()

		getHandler("session_start")({}, createContext({ mode: "rpc", modelRegistry: { getAll: () => [] } }))

		expect(registerProvider).not.toHaveBeenCalled()
	})

	it("registers canonical and child OAuth handlers for native RPC session_start", () => {
		loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: undefined })
		const { api, getHandler, registerProvider } = createExtensionApi()
		loginExtension(api)
		registerProvider.mockClear()

		getHandler("session_start")(
			{},
			createContext({
				mode: "rpc",
				modelRegistry: { getAll: () => [createModel("child-model", "kimchi-dev/openai")] },
			}),
		)

		expect(registerProvider).toHaveBeenCalledTimes(2)
		for (const providerId of ["kimchi-dev", "kimchi-dev/openai"]) {
			expect(registerProvider).toHaveBeenCalledWith(
				providerId,
				expect.objectContaining({
					oauth: expect.objectContaining({
						name: "Sign in with SSO",
						refreshToken: expect.any(Function),
						getApiKey: expect.any(Function),
					}),
				}),
			)
		}
	})

	it("refreshes billing when an authenticated session starts", () => {
		loadConfigMock.mockReturnValue({ apiKey: "", customLlmEndpoint: undefined })
		const { api, getHandler } = createExtensionApi()
		loginExtension(api)
		loadConfigMock.mockReturnValue({ apiKey: "configured-api-key", customLlmEndpoint: undefined })

		getHandler("session_start")({}, createContext({ modelRegistry: { getAll: () => [] } }))

		expect(refreshBillingStatusFromConfigMock).toHaveBeenCalledOnce()
		expect(refreshBillingStatusFromConfigMock).toHaveBeenCalledWith({ mode: "forced" })
	})
})
