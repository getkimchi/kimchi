import { InMemoryModelsStore } from "@earendil-works/pi-ai"
import { ModelRuntime, type ProviderConfig } from "@earendil-works/pi-coding-agent"
import { getEnvironmentApiKey, isRuntimeApiKeyRetired, resolveEndpoints } from "./config.js"
import { isKimchiProvider } from "./kimchi-provider.js"
import {
	buildModelsConfig,
	discoverModelsConfig,
	isTransientModelsError,
	type ModelMetadata,
	registerAutoDescriptionFallback,
	registerDeprecationMarkers,
	registerModelInfoFromProviders,
} from "./models.js"
import { discoverOllamaProvider, ollamaModelsToMetadata, resolveOllamaHost } from "./ollama.js"

export async function discoverEnvironmentModels(
	modelsPath: string,
	apiKey: string,
	options: { endpoint?: string; experimental: boolean },
) {
	let models: ModelMetadata[] = []
	let providers = buildModelsConfig([], options.endpoint).providers
	let refreshed = false
	try {
		// The shared cache belongs to the config account, not this override.
		const discovered = await discoverModelsConfig(modelsPath, apiKey, { ...options, allowCachedFallback: false })
		;({ models, providers, refreshed } = discovered)
	} catch (error) {
		if (!isTransientModelsError(error)) throw error
		console.warn(
			`Could not load the model list right now (${error.message}). Continuing; models will refresh once the service is reachable.`,
		)
	}
	const root = providers["kimchi-dev"]
	if (options.experimental) {
		providers["kimchi-experimental"] = { ...root, baseUrl: resolveEndpoints().experimentalOpenAiBaseUrl }
	}
	// The kimchi-dev catalog comes straight from the backend — including routed
	// virtual models like `auto`. Register exactly what was fetched.
	providers["kimchi-dev"] = { ...root, models: root.models ?? [] }
	const ollama = await discoverOllamaProvider(resolveOllamaHost())
	providers.ollama = ollama
	// This path replaces updateModelsConfig, which normally fills the /model
	// selector's metadata registries on the config-account path — without
	// this, KIMCHI_API_KEY sessions render the DESCRIPTION column empty.
	// Fresh endpoint data replaces older descriptions and thinking levels; the
	// Auto fallback mirrors the config-account path so a backend-owned auto
	// keeps a description even when the endpoint sends none.
	registerModelInfoFromProviders(providers)
	registerAutoDescriptionFallback()
	registerDeprecationMarkers(modelsPath)
	return {
		providers,
		models: [...models, ...ollamaModelsToMetadata(ollama.models)],
		refreshed,
	}
}

/**
 * Remove every Kimchi API-key overlay the runtime currently holds, so a
 * logout cannot leave a live in-process credential behind.
 *
 * Only provider ids `isKimchiProvider` accepts are touched — non-Kimchi
 * providers (including the ChatGPT-subscription Codex block) keep their own
 * credentials. Removals run sequentially and are awaited; a rejected
 * `removeRuntimeApiKey` (e.g. `CredentialSynchronizationError`) propagates so
 * the caller stamps the session stale instead of reporting a clean logout.
 */
export async function removeKimchiRuntimeApiKeys(runtime: ModelRuntime): Promise<void> {
	for (const provider of runtime.getProviders()) {
		if (isKimchiProvider(provider.id)) {
			await runtime.removeRuntimeApiKey(provider.id)
		}
	}
}

/**
 * Decorate Pi's runtime factory because upstream main() owns TUI runtime creation.
 * ACP and SDK sessions use the same factory. Provider overlays and runtime keys
 * survive registry refreshes without changing shared models.json or auth.json.
 *
 * `resolveApiKey` returns the live environment key (`installEnvironmentModels`
 * supplies `getEnvironmentApiKey`). It is consulted at every overlay site —
 * initial seed, rediscovery, and refresh — so an absent key (forgotten by
 * `forgetRuntimeApiKey` at logout) is never re-seeded. Overlays this wrapper
 * seeded are removed again when the live value turns absent; overlays owned by
 * another caller (an explicit `setRuntimeApiKey`) are left alone.
 *
 * `rediscover` receives the live key at invocation time, so pending recovery
 * authenticates only with a key that is still live. When the live key is
 * absent (post-logout) recovery is skipped entirely — the wrapper never sends
 * the originally captured startup key — but it stays pending for a later
 * intentional re-authentication that supplies a fresh key.
 */
export function withEnvironmentModels(
	create: typeof ModelRuntime.create,
	apiKey: string,
	providers: Record<string, ProviderConfig>,
	rediscover?: (apiKey: string) => ReturnType<typeof discoverEnvironmentModels>,
	resolveApiKey?: () => string | undefined,
): typeof ModelRuntime.create {
	// Live environment key: `installEnvironmentModels` supplies
	// `getEnvironmentApiKey`, so after `forgetRuntimeApiKey` (logout) the
	// wrapper can never re-seed an overlay. The default keeps the initial key
	// for direct callers that pass no resolver.
	const resolveLiveKey = () => (resolveApiKey ? resolveApiKey() : apiKey)
	return async (options = {}) => {
		const runtime = await create({ ...options, modelsStore: new InMemoryModelsStore(), refreshOnCreate: false })
		let activeProviders = providers
		let recover = rediscover
		const hiddenProviders = new Set<string>()
		// Provider ids whose API-key overlay this wrapper seeded. Only these are
		// removed when the live key turns absent — an overlay another caller set
		// explicitly is left alone.
		const ownedKeyProviders = new Set<string>()
		const syncRuntimeKey = async (providerId: string, signal?: AbortSignal): Promise<void> => {
			const liveKey = resolveLiveKey()
			if (liveKey) {
				await runtime.setRuntimeApiKey(providerId, liveKey, { signal })
				ownedKeyProviders.add(providerId)
			} else if (ownedKeyProviders.delete(providerId)) {
				await runtime.removeRuntimeApiKey(providerId, { signal })
			}
		}
		const refresh = runtime.refresh.bind(runtime)
		runtime.refresh = async (refreshOptions) => {
			// Login and reload may recover a failed startup discovery. Registration
			// itself triggers offline refreshes, which must not retry discovery.
			// Recovery authenticates with the live key at invocation time: after
			// logout (live key absent) it is skipped — never retried with the
			// startup key the closure originally captured — and stays pending
			// for a later explicit re-authentication.
			if (recover && (refreshOptions?.allowNetwork ?? options.allowModelNetwork ?? true)) {
				const liveKey = resolveLiveKey()
				if (liveKey) {
					const discovered = await recover(liveKey)
					if (discovered.refreshed) {
						activeProviders = discovered.providers
						for (const providerId of Object.keys(activeProviders).filter(isKimchiProvider)) {
							await syncRuntimeKey(providerId, refreshOptions?.signal)
						}
						for (const [providerId, config] of Object.entries(activeProviders)) {
							runtime.registerProvider(providerId, config)
						}
						recover = undefined
					}
				}
			}
			const result = await refresh(refreshOptions)
			// Another process can add config-account providers while this session
			// is running. Keep those out of this account's catalog on /reload too.
			for (const provider of runtime.getProviders()) {
				if (isKimchiProvider(provider.id) && !activeProviders[provider.id] && !hiddenProviders.has(provider.id)) {
					hiddenProviders.add(provider.id)
					runtime.registerProvider(provider.id, { models: [] })
					await syncRuntimeKey(provider.id, refreshOptions?.signal)
				}
			}
			return result
		}
		const kimchiProviderIds = new Set([
			...runtime
				.getProviders()
				.map((provider) => provider.id)
				.filter(isKimchiProvider),
			...Object.keys(providers).filter(isKimchiProvider),
		])
		// Seed auth before provider registration starts availability refreshes.
		for (const providerId of kimchiProviderIds) {
			await syncRuntimeKey(providerId, options.signal)
		}
		for (const [providerId, config] of Object.entries(providers)) {
			runtime.registerProvider(providerId, config)
		}
		await runtime.refresh({ allowNetwork: false, signal: options.signal })
		return runtime
	}
}

export function installEnvironmentModels(
	apiKey: string,
	providers: Record<string, ProviderConfig>,
	rediscover?: (apiKey: string) => ReturnType<typeof discoverEnvironmentModels>,
): void {
	ModelRuntime.create = withEnvironmentModels(
		ModelRuntime.create.bind(ModelRuntime),
		apiKey,
		providers,
		rediscover,
		getEnvironmentApiKey,
	)
}

/**
 * Guard upstream's launch CLI `--api-key` against post-logout replay.
 *
 * Upstream's session factory re-applies `parsed.apiKey` on every runtime it
 * creates — the initial one and each `/new`, `/resume`, and `/fork`
 * recreation — by calling `modelRuntime.setRuntimeApiKey(model.provider,
 * parsed.apiKey)`. After a Kimchi logout (`forgetRuntimeApiKey` marks the
 * retirement bit) that replay would re-attach the detached launch key to the
 * fresh runtime.
 *
 * The guard wraps the current `ModelRuntime.create` (i.e. it is installed
 * AFTER `installEnvironmentModels`, so the environment wrapper stays
 * innermost and its own seeding/removal behavior is preserved) and, on every
 * returned runtime, wraps `setRuntimeApiKey` so a call is dropped only when
 * ALL of the following hold:
 *
 * - the raw key equals the extracted launch CLI key (a different, fresh key
 *   is deliberate re-authentication and passes through);
 * - the actual target provider `isKimchiProvider` — decided from the
 *   provider id upstream resolved, never inferred from `--provider`/
 *   `--model`/`--models` string patterns, so arbitrary non-Kimchi targets
 *   keep upstream's exact behavior;
 * - `isRuntimeApiKeyRetired()` — before logout the launch key installs
 *   exactly as upstream intends.
 *
 * Suppression drops the replay (`Promise.resolve()`): no value is written
 * and upstream diagnostics are untouched. All other calls — other providers,
 * other keys, pre-retirement installs — forward verbatim, including their
 * options. The returned function restores the previous `ModelRuntime.create`
 * so tests can scope the wrapper.
 *
 * Scope: this is process-local only. It does not revoke the key anywhere,
 * touch the parent shell, or store any key material (the launch key is the
 * already-extracted argv value held by the wrapper closure).
 */
export function installRuntimeApiKeyGuard(launchApiKey: string | undefined): () => void {
	const previousCreate = ModelRuntime.create
	const restore = () => {
		ModelRuntime.create = previousCreate
	}
	// Without a launch CLI key nothing can match the filter — nothing to wrap.
	if (!launchApiKey) return restore
	type SetRuntimeApiKey = ModelRuntime["setRuntimeApiKey"]
	ModelRuntime.create = async (options = {}) => {
		const runtime = await previousCreate(options)
		const upstreamSetter: SetRuntimeApiKey = runtime.setRuntimeApiKey.bind(runtime)
		const guardedSetter = (...args: Parameters<SetRuntimeApiKey>): Promise<void> => {
			const [providerId, apiKey] = args
			if (apiKey === launchApiKey && isKimchiProvider(providerId) && isRuntimeApiKeyRetired()) {
				return Promise.resolve()
			}
			return upstreamSetter(...args)
		}
		runtime.setRuntimeApiKey = guardedSetter
		return runtime
	}
	return restore
}
