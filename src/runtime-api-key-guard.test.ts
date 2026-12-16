import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ModelRuntime, type ProviderConfig } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { captureApiKeyFromEnvironment, forgetRuntimeApiKey, isRuntimeApiKeyRetired } from "./config.js"
import { installRuntimeApiKeyGuard, removeKimchiRuntimeApiKeys, withEnvironmentModels } from "./environment-models.js"
import { buildModelsConfig, type ModelMetadata } from "./models.js"

// Scope note / limitation: upstream's TUI factory (pi main.js) re-applies
// parsed.apiKey through `modelRuntime.setRuntimeApiKey(model.provider,
// parsed.apiKey)` on the initial runtime and on every /new, /resume, /fork
// recreation. No current fixture drives an interactive TUI loopback with real
// argv, so these tests assert the exact normalized upstream setter boundary
// the factory invokes — `setRuntimeApiKey(providerId, apiKey)` on a runtime
// produced by the wrapped ModelRuntime.create — rather than claiming
// end-to-end TUI coverage.

let dir: string
let modelsPath: string
let authPath: string
const metadata: ModelMetadata = {
	slug: "guard-model",
	display_name: "Guard Model",
	provider: "ai-enabler",
	reasoning: false,
	input_modalities: ["text"],
	is_serverless: true,
	limits: { context_window: 1000, max_output_tokens: 100 },
}

function providersFor(id: string): Record<string, ProviderConfig> {
	return buildModelsConfig([{ ...metadata, slug: id }], "https://example.invalid").providers
}

// Composition mirrors cli.ts: the environment wrapper installs first, the
// guard wraps it after environment composition is complete.
const originalCreate = ModelRuntime.create

function composeEnvironment(envKey: string, launchKey: string | undefined): () => void {
	const restoreEnvironment = withEnvironmentModelsCreate(envKey)
	const restoreGuard = installRuntimeApiKeyGuard(launchKey)
	return () => {
		restoreGuard()
		restoreEnvironment()
	}
}

function withEnvironmentModelsCreate(
	envKey: string,
	providers: Record<string, ProviderConfig> = providersFor("environment-model"),
): () => void {
	const previous = ModelRuntime.create
	ModelRuntime.create = withEnvironmentModels(
		previous.bind(ModelRuntime),
		envKey,
		providers,
		undefined,
		// The live-key resolver reads the current process state, so a logout
		// (forgetRuntimeApiKey) stops the wrapper from re-seeding overlays.
		() => (isRuntimeApiKeyRetired() ? undefined : envKey),
	)
	return () => {
		ModelRuntime.create = previous
	}
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "kimchi-runtime-api-key-guard-"))
	modelsPath = join(dir, "models.json")
	authPath = join(dir, "auth.json")
	writeFileSync(modelsPath, JSON.stringify({ providers: providersFor("saved-model") }))
	vi.stubEnv("KIMCHI_DISABLE_BUILTIN_PROVIDERS", "1")
	vi.stubEnv("KIMCHI_API_KEY", undefined)
})

afterEach(() => {
	ModelRuntime.create = originalCreate
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
	rmSync(dir, { recursive: true, force: true })
	forgetRuntimeApiKey()
})

describe("runtime API-key guard (launch CLI --api-key replay)", () => {
	it("forwards the launch key before retirement and drops it on every recreated runtime after logout", async () => {
		const restore = composeEnvironment("environment-key", "launch-key")
		try {
			// Pre-retire: upstream applies the launch key exactly as intended —
			// it wins over the environment overlay like a session key must.
			const initial = await ModelRuntime.create({ authPath, modelsPath })
			expect((await initial.getAuth("kimchi-dev"))?.auth.apiKey).toBe("environment-key")
			await initial.setRuntimeApiKey("kimchi-dev", "launch-key")
			expect((await initial.getAuth("kimchi-dev"))?.auth.apiKey).toBe("launch-key")

			// Logout: the startup key is forgotten (retirement bit set) and the
			// live runtime's Kimchi overlays are detached.
			forgetRuntimeApiKey()
			expect(isRuntimeApiKeyRetired()).toBe(true)
			await removeKimchiRuntimeApiKeys(initial)
			await expect(initial.getAuth("kimchi-dev")).rejects.toThrow(/API key auth failed/)

			// /new-style factory recreation: no environment re-seed, and the
			// upstream factory's setRuntimeApiKey replay of the launch key is
			// suppressed — the call resolves but writes nothing.
			const firstRecreation = await ModelRuntime.create({ authPath, modelsPath })
			await expect(firstRecreation.getAuth("kimchi-dev")).rejects.toThrow(/API key auth failed/)
			await expect(firstRecreation.setRuntimeApiKey("kimchi-dev", "launch-key")).resolves.toBeUndefined()
			await expect(firstRecreation.getAuth("kimchi-dev")).rejects.toThrow(/API key auth failed/)
			expect(firstRecreation.getProviderAuthStatus("kimchi-dev")).toMatchObject({ configured: false })

			// Repeated replacement recreations stay detached too.
			const secondRecreation = await ModelRuntime.create({ authPath, modelsPath })
			await expect(secondRecreation.setRuntimeApiKey("kimchi-dev", "launch-key")).resolves.toBeUndefined()
			await expect(secondRecreation.getAuth("kimchi-dev")).rejects.toThrow(/API key auth failed/)
		} finally {
			restore()
		}
	})

	it("keeps non-Kimchi targets (--provider/--model/--models) exact after retirement", async () => {
		const providers = providersFor("environment-model")
		providers.custom = { ...providers["kimchi-dev"], apiKey: "custom-key" }
		const restoreEnvironment = withEnvironmentModelsCreate("environment-key", providers)
		const restoreGuard = installRuntimeApiKeyGuard("launch-key")
		try {
			forgetRuntimeApiKey()
			const runtime = await ModelRuntime.create({ authPath, modelsPath })
			// Upstream resolves the model's actual provider — here a non-Kimchi
			// one — and applies the same launch key to it. The guard must not
			// infer providers from --provider/--model/--models strings: only the
			// actual target provider id is consulted. A provider id the runtime
			// never registered is upstream's own concern — the call forwards
			// verbatim, so the guard cannot silently swallow it.
			await runtime.setRuntimeApiKey("custom", "launch-key")
			expect((await runtime.getAuth("custom"))?.auth.apiKey).toBe("launch-key")
			// And the unrelated Kimchi provider stays exactly as post-logout
			// resolution leaves it: no overlay, so real resolution reports the
			// missing key instead of a configured value.
			await expect(runtime.getAuth("kimchi-dev")).rejects.toThrow(/API key auth failed/)
			expect(runtime.getProviderAuthStatus("kimchi-dev")).toMatchObject({ configured: false })
			// A provider id this runtime never registered — e.g. a --provider
			// string naming something with no config entry — is upstream's own
			// concern: the guard forwards the exact call because the id is not a
			// Kimchi provider, and upstream's own resolution applies.
			await expect(runtime.setRuntimeApiKey("unregistered-provider", "launch-key")).resolves.toBeUndefined()
		} finally {
			restoreGuard()
			restoreEnvironment()
		}
	})

	it("forwards a different fresh key on the Kimchi provider after retirement", async () => {
		const restore = composeEnvironment("environment-key", "launch-key")
		try {
			forgetRuntimeApiKey()
			const runtime = await ModelRuntime.create({ authPath, modelsPath })
			await runtime.setRuntimeApiKey("kimchi-dev", "fresh-deliberate-key")
			expect((await runtime.getAuth("kimchi-dev"))?.auth.apiKey).toBe("fresh-deliberate-key")
		} finally {
			restore()
		}
	})

	it("permits the launch key again after a fresh explicit capture (deliberate reauthentication)", async () => {
		const restore = composeEnvironment("environment-key", "launch-key")
		try {
			forgetRuntimeApiKey()
			expect(isRuntimeApiKeyRetired()).toBe(true)
			// The user re-supplies the key through the existing capture path:
			// retirement resets, so replay of the same value is allowed again.
			vi.stubEnv("KIMCHI_API_KEY", "launch-key")
			expect(captureApiKeyFromEnvironment()).toBe("launch-key")
			expect(isRuntimeApiKeyRetired()).toBe(false)
			const runtime = await ModelRuntime.create({ authPath, modelsPath })
			await runtime.setRuntimeApiKey("kimchi-dev", "launch-key")
			expect((await runtime.getAuth("kimchi-dev"))?.auth.apiKey).toBe("launch-key")
		} finally {
			restore()
		}
	})

	it("returns a scoped cleanup that restores the previous create wrapper", () => {
		const inner = ModelRuntime.create
		const restoreEnvironment = withEnvironmentModelsCreate("environment-key")
		const environmentWrapper = ModelRuntime.create
		expect(environmentWrapper).not.toBe(inner)
		const restoreGuard = installRuntimeApiKeyGuard("launch-key")
		const composed = ModelRuntime.create
		expect(composed).not.toBe(environmentWrapper)
		expect(composed).not.toBe(inner)

		// The guard's cleanup restores exactly the wrapper that was current
		// when it was installed — the environment wrapper — never its inner
		// original: restoring `inner` would wipe an unrelated wrapper.
		restoreGuard()
		expect(ModelRuntime.create).toBe(environmentWrapper)

		// A second composition installs over the current wrapper; its cleanup
		// restores exactly what was current, never the environment wrapper's
		// inner original — wrappers never wipe unrelated wrappers.
		const restoreSecond = installRuntimeApiKeyGuard("other-key")
		expect(ModelRuntime.create).not.toBe(composed)
		restoreSecond()
		expect(ModelRuntime.create).toBe(environmentWrapper)
		restoreEnvironment()
		expect(ModelRuntime.create).toBe(inner)
	})

	it("installs no wrapper without a launch CLI key", () => {
		const previous = ModelRuntime.create
		const restore = installRuntimeApiKeyGuard(undefined)
		try {
			// Nothing can match the filter without a launch key: no wrapper is
			// installed and every existing create wrapper stays untouched.
			expect(ModelRuntime.create).toBe(previous)
		} finally {
			restore()
		}
		expect(ModelRuntime.create).toBe(previous)
	})
})
