import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ModelRuntime, readStoredCredential } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { OAuthTokenError } from "../cli-auth/oauth.js"
import {
	isCredentialKeyRejected,
	isCredentialStale,
	markCredentialStale,
	resetCredentialStalenessForTests,
} from "../credential-staleness.js"
import { withGatewayOptions } from "../extensions/login/codex-gateway.js"
import { installKimchiOAuth } from "../extensions/login/flow.js"
import { fakeOAuthDeps } from "../modes/acp/ext-methods/oauth-test-utils.js"
import { syncOAuthCredentialToKimchiProviders } from "../pi-auth.js"
import { prepareActivePromptKimchiCredential } from "./active-prompt-refresh.js"
import {
	FAKE_NOW,
	HOUR_MS,
	installOAuthCountingBrowser,
	jwtWithExp,
	legacyIdTokenEntry,
	readAuthStore,
	STORED_EXPIRES,
	writeLegacyIdTokenCredential,
} from "./oauth-legacy-test-utils.js"
import { shouldReusePreparedOAuthCredential } from "./short-lived-credential-handoff.js"

vi.mock("../pi-auth.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../pi-auth.js")>()
	return { ...actual, syncOAuthCredentialToKimchiProviders: vi.fn(actual.syncOAuthCredentialToKimchiProviders) }
})

// Lets a test install credentials between canonical resolution (including its
// persist-before-release) and the caller's post-resolution reads, modelling
// another actor updating the shared store while resolution is in flight.
const midResolution = vi.hoisted(() => ({ onResolved: undefined as undefined | (() => void) }))
vi.mock("./refresh-aware-credential.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./refresh-aware-credential.js")>()
	return {
		...actual,
		resolveRefreshAwareKimchiAuth: (async (...args: Parameters<typeof actual.resolveRefreshAwareKimchiAuth>) => {
			const resolution = await actual.resolveRefreshAwareKimchiAuth(...args)
			midResolution.onResolved?.()
			return resolution
		}) as typeof actual.resolveRefreshAwareKimchiAuth,
	}
})

describe("active prompt Kimchi credential preparation", () => {
	let agentDir: string
	let paths: { authPath: string; modelsPath: string }

	beforeEach(() => {
		resetCredentialStalenessForTests()
		vi.mocked(syncOAuthCredentialToKimchiProviders).mockClear()
		agentDir = mkdtempSync(join(tmpdir(), "kimchi-active-prompt-refresh-"))
		paths = { authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") }
		writeFileSync(paths.modelsPath, JSON.stringify({ providers: { "kimchi-dev/openai": {} } }))
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		rmSync(agentDir, { recursive: true, force: true })
	})

	it("refreshes once and persists the replacement to canonical and active sub-provider entries", async () => {
		writeOAuthCredential(Date.now() + 60_000)
		const oauth = rotatingOAuthDeps()

		await prepareActivePromptKimchiCredential(paths, oauth.installOAuth)
		await prepareActivePromptKimchiCredential(paths, oauth.installOAuth)

		expect(oauth.refreshCalls).toHaveLength(1)
		const stored = readStore()
		for (const providerId of ["kimchi-dev", "kimchi-dev/openai"]) {
			expect(stored[providerId]).toMatchObject({ access: "replacement-access", refresh: "rotated-refresh" })
		}
	})

	it("refreshes a far-future exactly rejected token once and clears the old rejection after rotation", async () => {
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		writeOAuthCredential(Date.now() + 3_600_000)
		markCredentialStale("expiring-access", "kimchi-dev")
		const oauth = rotatingOAuthDeps()

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth)).resolves.toBe("ready")
		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth)).resolves.toBe("ready")

		expect(oauth.refreshCalls).toHaveLength(1)
		const stored = readStore()
		for (const providerId of ["kimchi-dev", "kimchi-dev/openai"]) {
			expect(stored[providerId]).toMatchObject({ access: "replacement-access", refresh: "rotated-refresh" })
		}
		expect(isCredentialKeyRejected("expiring-access", "kimchi-dev")).toBe(false)
		expect(isCredentialKeyRejected("replacement-access", "kimchi-dev")).toBe(false)
	})

	it("fans out one refresh of a far-future rejected token shared with the active provider", async () => {
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		writeSharedRejectedOAuthCredentials()
		const oauth = rotatingOAuthDeps()

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
			"ready",
		)
		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
			"ready",
		)

		expect(oauth.refreshCalls).toHaveLength(1)
		expect(syncOAuthCredentialToKimchiProviders).toHaveBeenCalledTimes(1)
		expect(syncOAuthCredentialToKimchiProviders).toHaveBeenCalledWith(
			paths.authPath,
			paths.modelsPath,
			expect.objectContaining({ access: "replacement-access" }),
			undefined,
		)
		const stored = readStore()
		for (const providerId of ["kimchi-dev", "kimchi-dev/openai"]) {
			expect(stored[providerId]).toMatchObject({ access: "replacement-access", refresh: "rotated-refresh" })
		}
		expect(isCredentialKeyRejected("expiring-access", "kimchi-dev")).toBe(false)
		expect(isCredentialKeyRejected("replacement-access", "kimchi-dev")).toBe(false)
	})

	it("reports oauth_revoked instead of ready when a shared rejected active grant meets invalid_grant", async () => {
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		writeSharedRejectedOAuthCredentials()
		const oauth = fakeOAuthDeps(() => {
			throw new OAuthTokenError("fake refresh grant revoked", { code: "invalid_grant", status: 400 })
		})

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
			"oauth_revoked",
		)

		expect(oauth.refreshCalls).toHaveLength(1)
		expect(syncOAuthCredentialToKimchiProviders).not.toHaveBeenCalled()
		expect(isCredentialKeyRejected("expiring-access", "kimchi-dev")).toBe(true)
		const stored = readStore()
		for (const providerId of ["kimchi-dev", "kimchi-dev/openai"]) {
			expect(stored[providerId]).toMatchObject({ access: "expiring-access", refresh: "original-refresh" })
		}
	})

	it("reports oauth_refresh_failed instead of ready when a shared rejected active grant meets a transient failure", async () => {
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		writeSharedRejectedOAuthCredentials()
		const oauth = fakeOAuthDeps(() => {
			throw new Error("loopback temporarily unavailable")
		})

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
			"oauth_refresh_failed",
		)

		expect(oauth.refreshCalls).toHaveLength(1)
		expect(syncOAuthCredentialToKimchiProviders).not.toHaveBeenCalled()
		expect(isCredentialKeyRejected("expiring-access", "kimchi-dev")).toBe(true)
		const stored = readStore()
		for (const providerId of ["kimchi-dev", "kimchi-dev/openai"]) {
			expect(stored[providerId]).toMatchObject({ access: "expiring-access", refresh: "original-refresh" })
		}
	})

	it("protects an independent active credential installed during canonical resolution", async () => {
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		writeSharedRejectedOAuthCredentials()
		const replacement = {
			type: "oauth",
			access: "independent-active-access",
			refresh: "independent-active-refresh",
			expires: Date.now() + 10 * 60_000,
		}
		// Another actor installs a distinct active credential after the canonical
		// refresh is durable but before the caller re-reads the shared store.
		midResolution.onResolved = () => {
			const stored = readStore()
			writeFileSync(paths.authPath, JSON.stringify({ ...stored, "kimchi-dev/openai": replacement }))
		}
		const oauth = rotatingOAuthDeps()

		try {
			await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
				"ready",
			)
		} finally {
			midResolution.onResolved = undefined
		}

		expect(oauth.refreshCalls).toHaveLength(1)
		expect(syncOAuthCredentialToKimchiProviders).toHaveBeenCalledTimes(1)
		expect(syncOAuthCredentialToKimchiProviders).toHaveBeenCalledWith(
			paths.authPath,
			paths.modelsPath,
			expect.objectContaining({ access: "replacement-access" }),
			"kimchi-dev/openai",
		)
		expect(readStore()["kimchi-dev"]).toMatchObject({ access: "replacement-access", refresh: "rotated-refresh" })
		expect(readStore()["kimchi-dev/openai"]).toEqual(replacement)
		expect(isCredentialKeyRejected("expiring-access", "kimchi-dev")).toBe(false)
	})

	it("protects a distinct fresh active OAuth credential during a far-future rejected canonical rotation", async () => {
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		writeOAuthCredential(Date.now() + 3_600_000)
		markCredentialStale("expiring-access", "kimchi-dev")
		const activeCredential = {
			type: "oauth",
			access: "independent-active-access",
			refresh: "independent-active-refresh",
			expires: Date.now() + 10 * 60_000,
		}
		writeFileSync(
			paths.authPath,
			JSON.stringify({ "kimchi-dev": readStore()["kimchi-dev"], "kimchi-dev/openai": activeCredential }),
		)
		const oauth = rotatingOAuthDeps()

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
			"ready",
		)

		expect(oauth.refreshCalls).toHaveLength(1)
		expect(syncOAuthCredentialToKimchiProviders).toHaveBeenCalledTimes(1)
		expect(readStore()["kimchi-dev"]).toMatchObject({ access: "replacement-access", refresh: "rotated-refresh" })
		expect(readStore()["kimchi-dev/openai"]).toEqual(activeCredential)
	})

	it.each([
		{
			description: "an API-key after far-future rejected canonical revocation",
			activeCredential: { type: "api_key", key: "independent-active-key" },
			expectedAccessToken: "independent-active-key",
			failure: "revoked",
		},
		{
			description: "an API-key after a far-future rejected canonical transient failure",
			activeCredential: { type: "api_key", key: "independent-active-key" },
			expectedAccessToken: "independent-active-key",
			failure: "transient",
		},
		{
			description: "fresh independent OAuth after far-future rejected canonical revocation",
			activeCredential: {
				type: "oauth",
				access: "independent-active-access",
				refresh: "independent-active-refresh",
				expires: Date.now() + 10 * 60_000,
			},
			expectedAccessToken: "independent-active-access",
			failure: "revoked",
		},
		{
			description: "fresh independent OAuth after a far-future rejected canonical transient failure",
			activeCredential: {
				type: "oauth",
				access: "independent-active-access",
				refresh: "independent-active-refresh",
				expires: Date.now() + 10 * 60_000,
			},
			expectedAccessToken: "independent-active-access",
			failure: "transient",
		},
	])("continues with $description", async ({ activeCredential, expectedAccessToken, failure }) => {
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		writeOAuthCredential(Date.now() + 3_600_000)
		markCredentialStale("expiring-access", "kimchi-dev")
		const canonical = readStore()["kimchi-dev"]
		writeFileSync(paths.authPath, JSON.stringify({ "kimchi-dev": canonical, "kimchi-dev/openai": activeCredential }))
		const oauth = fakeOAuthDeps(() => {
			if (failure === "revoked") {
				throw new OAuthTokenError("fake refresh grant revoked", { code: "invalid_grant", status: 400 })
			}
			throw new Error("fake refresh transport temporarily unavailable")
		})

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
			"ready",
		)

		if (activeCredential.type === "api_key") {
			vi.stubEnv("KIMCHI_API_KEY", undefined)
			writeFileSync(
				paths.modelsPath,
				JSON.stringify({
					providers: {
						"kimchi-dev/openai": {
							baseUrl: "https://example.invalid/openai/v1",
							apiKey: "$KIMCHI_API_KEY",
							api: "openai-completions",
							models: [],
						},
					},
				}),
			)
		}
		const runtime = await ModelRuntime.create({
			authPath: paths.authPath,
			modelsPath: activeCredential.type === "api_key" ? paths.modelsPath : null,
			allowModelNetwork: false,
			refreshOnCreate: false,
		})
		oauth.installOAuth(runtime)
		const canonicalOAuth = runtime.getRegisteredProviderConfig("kimchi-dev")?.oauth
		if (!canonicalOAuth) throw new Error("expected canonical test OAuth")
		runtime.registerProvider("kimchi-dev/openai", { oauth: canonicalOAuth })
		await expect(runtime.getAuth("kimchi-dev/openai")).resolves.toMatchObject({
			auth: { apiKey: expectedAccessToken },
		})
		expect(oauth.refreshCalls).toHaveLength(1)
		expect(syncOAuthCredentialToKimchiProviders).not.toHaveBeenCalled()
		expect(readStore()["kimchi-dev"]).toEqual(canonical)
		expect(readStore()["kimchi-dev/openai"]).toEqual(activeCredential)
		expect(isCredentialKeyRejected("expiring-access", "kimchi-dev")).toBe(true)
	})

	it("does not force a refresh for a far-future token without an exact rejection", async () => {
		writeOAuthCredential(Date.now() + 3_600_000)
		const oauth = rotatingOAuthDeps()

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth)).resolves.toBe("ready")
		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth)).resolves.toBe("ready")

		expect(oauth.refreshCalls).toHaveLength(0)
		expect(readStore()["kimchi-dev"]).toMatchObject({ access: "expiring-access", refresh: "original-refresh" })
	})

	it("does not force a refresh when an unrelated key was rejected", async () => {
		writeOAuthCredential(Date.now() + 3_600_000)
		markCredentialStale("unrelated-rejected-access", "kimchi-dev")
		const oauth = rotatingOAuthDeps()

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth)).resolves.toBe("ready")

		expect(oauth.refreshCalls).toHaveLength(0)
		expect(readStore()["kimchi-dev"]).toMatchObject({ access: "expiring-access", refresh: "original-refresh" })
	})

	it("does not force a refresh for provider-wide-only stale state", async () => {
		writeOAuthCredential(Date.now() + 3_600_000)
		markCredentialStale(undefined, "kimchi-dev")
		const oauth = rotatingOAuthDeps()

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth)).resolves.toBe("ready")

		expect(oauth.refreshCalls).toHaveLength(0)
		expect(readStore()["kimchi-dev"]).toMatchObject({ access: "expiring-access", refresh: "original-refresh" })
		expect(isCredentialStale("expiring-access", "kimchi-dev")).toBe(true)
	})

	it("returns oauth_revoked for a forced invalid_grant outside the window and retains the rejection", async () => {
		writeOAuthCredential(Date.now() + 3_600_000)
		markCredentialStale("expiring-access", "kimchi-dev")
		const oauth = fakeOAuthDeps(() => {
			throw new OAuthTokenError("fake refresh grant revoked", { code: "invalid_grant", status: 400 })
		})

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth)).resolves.toBe("oauth_revoked")

		expect(oauth.refreshCalls).toHaveLength(1)
		expect(isCredentialKeyRejected("expiring-access", "kimchi-dev")).toBe(true)
		expect(readStore()["kimchi-dev"]).toMatchObject({ access: "expiring-access", refresh: "original-refresh" })
	})

	it("returns oauth_refresh_failed for a forced transient failure outside the window, then recovers", async () => {
		writeOAuthCredential(Date.now() + 3_600_000)
		markCredentialStale("expiring-access", "kimchi-dev")
		let failNextRefresh = true
		const oauth = fakeOAuthDeps((credential) => {
			if (failNextRefresh) {
				failNextRefresh = false
				throw new Error("loopback temporarily unavailable")
			}
			return {
				...credential,
				access: "replacement-access",
				refresh: "rotated-refresh",
				expires: credential.expires + 3_600_000,
			}
		})

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth)).resolves.toBe("oauth_refresh_failed")

		expect(oauth.refreshCalls).toHaveLength(1)
		expect(isCredentialKeyRejected("expiring-access", "kimchi-dev")).toBe(true)
		expect(readStore()["kimchi-dev"]).toMatchObject({ access: "expiring-access", refresh: "original-refresh" })

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth)).resolves.toBe("ready")

		expect(oauth.refreshCalls).toHaveLength(2)
		expect(isCredentialKeyRejected("expiring-access", "kimchi-dev")).toBe(false)
		expect(readStore()["kimchi-dev"]).toMatchObject({ access: "replacement-access", refresh: "rotated-refresh" })
	})

	it("fans out refresh-token-only rotation resolved through the canonical ModelRuntime", async () => {
		const expires = Date.now() + 60_000
		writeOAuthCredential(expires)
		const original = readStore()["kimchi-dev"]
		writeFileSync(paths.authPath, JSON.stringify({ "kimchi-dev": original, "kimchi-dev/openai": original }))
		const oauth = fakeOAuthDeps((credential) => ({ ...credential, refresh: "rotated-refresh" }))

		await prepareActivePromptKimchiCredential(paths, oauth.installOAuth)

		expect(oauth.refreshCalls).toHaveLength(1)
		const stored = readStore()
		for (const providerId of ["kimchi-dev", "kimchi-dev/openai"]) {
			expect(stored[providerId]).toMatchObject({ access: "expiring-access", refresh: "rotated-refresh", expires })
		}
	})

	it("fans out a coalesced canonical replacement to a stale active provider without another grant", async () => {
		writeFileSync(
			paths.authPath,
			JSON.stringify({
				"kimchi-dev": {
					type: "oauth",
					access: "replacement-access",
					refresh: "rotated-refresh",
					expires: Date.now() + 3_600_000,
				},
				"kimchi-dev/openai": {
					type: "oauth",
					access: "expiring-access",
					refresh: "original-refresh",
					expires: Date.now() + 60_000,
				},
			}),
		)
		const oauth = fakeOAuthDeps()

		await prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")

		expect(oauth.refreshCalls).toHaveLength(0)
		expect(readStore()["kimchi-dev/openai"]).toMatchObject({ access: "replacement-access", refresh: "rotated-refresh" })
	})

	it("fans out expiry-only active drift before request-time auth without an isolated grant", async () => {
		const canonicalExpires = Date.now() + 3_600_000
		const sharedCredential = { access: "fresh-shared-access", refresh: "shared-refresh" }
		writeFileSync(
			paths.authPath,
			JSON.stringify({
				"kimchi-dev": { type: "oauth", ...sharedCredential, expires: canonicalExpires },
				"kimchi-dev/openai": {
					type: "oauth",
					...sharedCredential,
					expires: Date.now() + 60_000,
				},
			}),
		)
		const oauth = rotatingOAuthDeps()

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
			"ready",
		)

		const runtime = await ModelRuntime.create({ authPath: paths.authPath, modelsPath: null })
		oauth.installOAuth(runtime)
		const canonicalOAuth = runtime.getRegisteredProviderConfig("kimchi-dev")?.oauth
		if (!canonicalOAuth) throw new Error("expected canonical test OAuth")
		runtime.registerProvider("kimchi-dev/openai", {
			oauth: canonicalOAuth,
			baseUrl: "https://example.invalid/openai/v1",
		})
		await expect(runtime.getAuth("kimchi-dev/openai")).resolves.toMatchObject({
			auth: { apiKey: sharedCredential.access },
		})
		expect(oauth.refreshCalls).toHaveLength(0)
		const stored = readStore()
		for (const providerId of ["kimchi-dev", "kimchi-dev/openai"]) {
			expect(stored[providerId]).toMatchObject({ ...sharedCredential, expires: canonicalExpires })
		}
	})

	it("reuses a short-lived replacement across two request-time lookups in one prompt", async () => {
		writeOAuthCredential(Date.now() + 60_000)
		let grantCount = 0
		const oauth = fakeOAuthDeps((credential) => {
			grantCount++
			return {
				...credential,
				access: `replacement-access-${grantCount}`,
				refresh: `rotated-refresh-${grantCount}`,
				expires: Date.now() + 60_000,
			}
		})
		const owner: object = {}
		const installOwnerScopedOAuth = (runtime: ModelRuntime): void => {
			oauth.installOAuth(runtime)
			const providerOAuth = runtime.getRegisteredProviderConfig("kimchi-dev")?.oauth
			const refreshTransport = providerOAuth?.refreshToken
			if (!providerOAuth || !refreshTransport) throw new Error("expected fake refresh transport")
			const refreshToken: typeof refreshTransport = (credential, signal) =>
				shouldReusePreparedOAuthCredential(paths.authPath, credential, owner)
					? Promise.resolve(credential)
					: refreshTransport(credential, signal)
			runtime.registerProvider("kimchi-dev", {
				oauth: Object.assign({}, providerOAuth, { refreshToken }),
			})
		}
		await expect(
			prepareActivePromptKimchiCredential(paths, installOwnerScopedOAuth, "kimchi-dev/openai", owner),
		).resolves.toBe("ready")
		const persistedCanonical = readStoredCredential("kimchi-dev", paths.authPath)
		if (persistedCanonical?.type !== "oauth") throw new Error("expected the canonical replacement")
		expect(shouldReusePreparedOAuthCredential(paths.authPath, persistedCanonical, owner)).toBe(true)
		const runtime = await ModelRuntime.create({ authPath: paths.authPath, modelsPath: null })
		installOwnerScopedOAuth(runtime)
		const canonicalOAuth = runtime.getRegisteredProviderConfig("kimchi-dev")?.oauth
		if (!canonicalOAuth) throw new Error("expected canonical test OAuth")
		runtime.registerProvider("kimchi-dev/openai", { oauth: canonicalOAuth })

		for (let request = 0; request < 2; request++) {
			await expect(runtime.getAuth("kimchi-dev/openai")).resolves.toMatchObject({
				auth: { apiKey: "replacement-access-1" },
			})
		}

		expect(oauth.refreshCalls).toHaveLength(1)
		const stored = readStore()
		for (const field of ["access", "refresh", "expires"]) {
			expect(stored["kimchi-dev/openai"]?.[field]).toBe(stored["kimchi-dev"]?.[field])
		}
	})

	it("preserves fresh active OAuth through canonical refresh while updating a stale sibling", async () => {
		const activeCredential = {
			type: "oauth",
			access: "independent-active-access",
			refresh: "independent-active-refresh",
			expires: Date.now() + 10 * 60_000,
		}
		writeOAuthCredential(Date.now() + 60_000)
		const originalCanonical = readStore()["kimchi-dev"]
		writeFileSync(
			paths.authPath,
			JSON.stringify({
				"kimchi-dev": originalCanonical,
				"kimchi-dev/openai": activeCredential,
				"kimchi-dev/other": originalCanonical,
			}),
		)
		writeFileSync(paths.modelsPath, JSON.stringify({ providers: { "kimchi-dev/openai": {}, "kimchi-dev/other": {} } }))
		const oauth = rotatingOAuthDeps()

		await prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")

		expect(oauth.refreshCalls).toHaveLength(1)
		expect(syncOAuthCredentialToKimchiProviders).toHaveBeenCalledTimes(1)
		const stored = readStore()
		expect(stored["kimchi-dev"]).toMatchObject({ access: "replacement-access", refresh: "rotated-refresh" })
		expect(stored["kimchi-dev/other"]).toMatchObject({ access: "replacement-access", refresh: "rotated-refresh" })
		expect(stored["kimchi-dev/openai"]).toEqual(activeCredential)
	})

	it("preserves an active API-key entry through canonical refresh", async () => {
		writeOAuthCredential(Date.now() + 60_000)
		const apiKey = { type: "api_key", key: "active-api-key" }
		writeFileSync(
			paths.authPath,
			JSON.stringify({ "kimchi-dev": readStore()["kimchi-dev"], "kimchi-dev/openai": apiKey }),
		)
		const oauth = rotatingOAuthDeps()

		await prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")

		expect(oauth.refreshCalls).toHaveLength(1)
		expect(syncOAuthCredentialToKimchiProviders).toHaveBeenCalledTimes(1)
		expect(readStore()["kimchi-dev"]).toMatchObject({ access: "replacement-access", refresh: "rotated-refresh" })
		expect(readStore()["kimchi-dev/openai"]).toEqual(apiKey)
	})

	it.each([
		{
			description: "an API-key after canonical revocation",
			activeCredential: { type: "api_key", key: "independent-active-key" },
			expectedAccessToken: "independent-active-key",
			failure: "revoked",
		},
		{
			description: "an API-key after transient canonical failure",
			activeCredential: { type: "api_key", key: "independent-active-key" },
			expectedAccessToken: "independent-active-key",
			failure: "transient",
		},
		{
			description: "fresh independent OAuth after canonical revocation",
			activeCredential: {
				type: "oauth",
				access: "independent-active-access",
				refresh: "independent-active-refresh",
				expires: Date.now() + 10 * 60_000,
			},
			expectedAccessToken: "independent-active-access",
			failure: "revoked",
		},
		{
			description: "fresh independent OAuth after transient canonical failure",
			activeCredential: {
				type: "oauth",
				access: "independent-active-access",
				refresh: "independent-active-refresh",
				expires: Date.now() + 10 * 60_000,
			},
			expectedAccessToken: "independent-active-access",
			failure: "transient",
		},
	])("continues with $description", async ({ activeCredential, expectedAccessToken, failure }) => {
		writeOAuthCredential(Date.now() + 60_000)
		const canonical = readStore()["kimchi-dev"]
		writeFileSync(paths.authPath, JSON.stringify({ "kimchi-dev": canonical, "kimchi-dev/openai": activeCredential }))
		const oauth = fakeOAuthDeps(() => {
			if (failure === "revoked") {
				throw new OAuthTokenError("fake refresh grant revoked", { code: "invalid_grant", status: 400 })
			}
			throw new Error("fake refresh transport temporarily unavailable")
		})

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
			"ready",
		)

		if (activeCredential.type === "api_key") {
			vi.stubEnv("KIMCHI_API_KEY", undefined)
			writeFileSync(
				paths.modelsPath,
				JSON.stringify({
					providers: {
						"kimchi-dev/openai": {
							baseUrl: "https://example.invalid/openai/v1",
							apiKey: "$KIMCHI_API_KEY",
							api: "openai-completions",
							models: [],
						},
					},
				}),
			)
		}
		const runtime = await ModelRuntime.create({
			authPath: paths.authPath,
			modelsPath: activeCredential.type === "api_key" ? paths.modelsPath : null,
			allowModelNetwork: false,
			refreshOnCreate: false,
		})
		oauth.installOAuth(runtime)
		const canonicalOAuth = runtime.getRegisteredProviderConfig("kimchi-dev")?.oauth
		if (!canonicalOAuth) throw new Error("expected canonical test OAuth")
		runtime.registerProvider("kimchi-dev/openai", { oauth: canonicalOAuth })
		await expect(runtime.getAuth("kimchi-dev/openai")).resolves.toMatchObject({
			auth: { apiKey: expectedAccessToken },
		})
		expect(oauth.refreshCalls).toHaveLength(1)
		expect(syncOAuthCredentialToKimchiProviders).not.toHaveBeenCalled()
		expect(readStore()["kimchi-dev"]).toEqual(canonical)
		expect(readStore()["kimchi-dev/openai"]).toEqual(activeCredential)
	})

	it("renews the canonical SSO bearer before a Codex gateway request without creating a Codex credential", async () => {
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		vi.stubEnv("KIMCHI_API_KEY", undefined)
		vi.stubEnv("KIMCHI_BASE_URL", "https://gw.example")
		writeOAuthCredential(Date.now() - 1)
		const oauth = rotatingOAuthDeps()

		await expect(
			prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai-codex"),
		).resolves.toBe("ready")
		const options = withGatewayOptions(
			{ baseUrl: "https://gw.example/openai/v1" },
			{ headers: { Authorization: "Bearer separate-chatgpt-token" } },
		)

		expect(oauth.refreshCalls).toHaveLength(1)
		expect(options?.headers).toMatchObject({
			Authorization: "Bearer separate-chatgpt-token",
			"X-Kimchi-Authorization": "Bearer replacement-access",
		})
		expect(readStore()["kimchi-dev/openai-codex"]).toBeUndefined()
	})

	it("does not refresh Kimchi credentials for an unrelated active provider", async () => {
		writeOAuthCredential(Date.now() + 60_000)
		const oauth = fakeOAuthDeps()

		await prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "anthropic")

		expect(oauth.refreshCalls).toHaveLength(0)
		expect(syncOAuthCredentialToKimchiProviders).not.toHaveBeenCalled()
		expect(readStore()).toMatchObject({ "kimchi-dev": { access: "expiring-access", refresh: "original-refresh" } })
	})

	it("retries a transient fan-out write and preserves the rotated grant for the active provider", async () => {
		writeOAuthCredential(Date.now() + 60_000)
		const oauth = rotatingOAuthDeps()
		vi.mocked(syncOAuthCredentialToKimchiProviders).mockRejectedValueOnce(new Error("fake transient store write"))

		await prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")

		expect(oauth.refreshCalls).toHaveLength(1)
		expect(syncOAuthCredentialToKimchiProviders).toHaveBeenCalledTimes(2)
		const stored = readStore()
		for (const providerId of ["kimchi-dev", "kimchi-dev/openai"]) {
			expect(stored[providerId]).toMatchObject({ access: "replacement-access", refresh: "rotated-refresh" })
		}
	})

	it("reports one durable mutation after a canonical refresh and fan-out", async () => {
		writeOAuthCredential(Date.now() + 60_000)
		const oauth = rotatingOAuthDeps()
		const mutations: number[] = []

		await expect(
			prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai", undefined, {
				onDurableCredentialMutation: () => {
					mutations.push(1)
				},
			}),
		).resolves.toBe("ready")

		expect(oauth.refreshCalls).toHaveLength(1)
		expect(mutations).toHaveLength(1)
		expect(syncOAuthCredentialToKimchiProviders).toHaveBeenCalledTimes(1)
	})

	it("reports no durable mutation for a no-op cache hit", async () => {
		writeOAuthCredential(Date.now() + 3_600_000)
		const oauth = fakeOAuthDeps()
		const mutations: number[] = []

		await expect(
			prepareActivePromptKimchiCredential(paths, oauth.installOAuth, undefined, undefined, {
				onDurableCredentialMutation: () => {
					mutations.push(1)
				},
			}),
		).resolves.toBe("ready")

		expect(oauth.refreshCalls).toHaveLength(0)
		expect(mutations).toHaveLength(0)
		expect(syncOAuthCredentialToKimchiProviders).not.toHaveBeenCalled()
	})

	it("aborts before any durable write when shouldContinue refuses", async () => {
		writeOAuthCredential(Date.now() + 60_000)
		const oauth = rotatingOAuthDeps()
		const mutations: number[] = []

		await expect(
			prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai", undefined, {
				shouldContinue: () => false,
				onDurableCredentialMutation: () => {
					mutations.push(1)
				},
			}),
		).resolves.toBe("preparation_aborted")

		expect(oauth.refreshCalls).toHaveLength(0)
		expect(mutations).toHaveLength(0)
		expect(syncOAuthCredentialToKimchiProviders).not.toHaveBeenCalled()
		expect(readStore()["kimchi-dev"]).toMatchObject({ access: "expiring-access", refresh: "original-refresh" })
	})

	it("aborts the fan-out after a persisted canonical rotation and still reports the mutation", async () => {
		writeOAuthCredential(Date.now() + 60_000)
		const oauth = rotatingOAuthDeps()
		const mutations: number[] = []
		let allowWrites = true

		await expect(
			prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai", undefined, {
				shouldContinue: () => allowWrites,
				onDurableCredentialMutation: () => {
					mutations.push(1)
					// The canonical rotation persisted before the fan-out boundary.
					allowWrites = false
				},
			}),
		).resolves.toBe("preparation_aborted")

		expect(oauth.refreshCalls).toHaveLength(1)
		// The persisted replacement is reported exactly once, so the caller
		// still advances its epoch and re-stamps live runtimes.
		expect(mutations).toHaveLength(1)
		expect(syncOAuthCredentialToKimchiProviders).not.toHaveBeenCalled()
		expect(readStore()["kimchi-dev"]).toMatchObject({ access: "replacement-access", refresh: "rotated-refresh" })
	})

	it("discards a settled grant at the canonical commit guard when cancellation lands mid-refresh", async () => {
		writeOAuthCredential(Date.now() + 60_000)
		const before = readFileSync(paths.authPath, "utf-8")
		const grantGate = makeDeferred<void>()
		const refreshStarted = makeDeferred<void>()
		const oauth = fakeOAuthDeps((credential) => {
			refreshStarted.resolve()
			return grantGate.promise.then(() => ({
				...credential,
				access: "replacement-access",
				refresh: "rotated-refresh",
				expires: Date.now() + 3_600_000,
			}))
		})
		const mutations: number[] = []
		const commitChecks: boolean[] = []
		let allowWrites = true

		const preparation = prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai", undefined, {
			shouldContinue: () => {
				commitChecks.push(allowWrites)
				return allowWrites
			},
			onDurableCredentialMutation: () => {
				mutations.push(1)
			},
		})

		// The token exchange is in flight, parked on the test's deferred — no
		// sleeps, no real credentials, no network.
		await refreshStarted.promise
		// Cancellation/logout lands while the grant is still pending.
		allowWrites = false
		// Release the pending grant: the exchange settles, then the canonical
		// commit guard (RefreshAwareCredentialHooks.shouldCommit) refuses
		// synchronously at the credential store's write boundary.
		grantGate.resolve()

		await expect(preparation).resolves.toBe("preparation_aborted")
		// The exchange ran once and was discarded at the commit boundary: the
		// guard was consulted before the refresh started and again after the
		// grant settled, refusing only then.
		expect(oauth.refreshCalls).toHaveLength(1)
		expect(commitChecks).toEqual([true, false])
		expect(mutations).toHaveLength(0)
		expect(syncOAuthCredentialToKimchiProviders).not.toHaveBeenCalled()
		// The canonical auth.json is byte-for-byte unchanged.
		expect(readFileSync(paths.authPath, "utf-8")).toBe(before)
	})

	it("a mid-refresh commit refusal is not masked into ready by an independently fresh active provider", async () => {
		writeOAuthCredential(Date.now() + 60_000)
		const canonical = readStore()["kimchi-dev"]
		const activeCredential = {
			type: "oauth",
			access: "independent-active-access",
			refresh: "independent-active-refresh",
			expires: Date.now() + 10 * 60_000,
		}
		writeFileSync(paths.authPath, JSON.stringify({ "kimchi-dev": canonical, "kimchi-dev/openai": activeCredential }))
		const before = readFileSync(paths.authPath, "utf-8")
		const grantGate = makeDeferred<void>()
		const refreshStarted = makeDeferred<void>()
		const oauth = fakeOAuthDeps((credential) => {
			refreshStarted.resolve()
			return grantGate.promise.then(() => ({
				...credential,
				access: "replacement-access",
				refresh: "rotated-refresh",
				expires: Date.now() + 3_600_000,
			}))
		})
		const mutations: number[] = []
		let allowWrites = true

		const preparation = prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai", undefined, {
			shouldContinue: () => allowWrites,
			onDurableCredentialMutation: () => {
				mutations.push(1)
			},
		})

		await refreshStarted.promise
		allowWrites = false
		grantGate.resolve()

		// The coordinated abort wins over the fresh independent active provider:
		// it is never masked into "ready", and no durable write happened.
		await expect(preparation).resolves.toBe("preparation_aborted")
		expect(oauth.refreshCalls).toHaveLength(1)
		expect(mutations).toHaveLength(0)
		expect(syncOAuthCredentialToKimchiProviders).not.toHaveBeenCalled()
		expect(readFileSync(paths.authPath, "utf-8")).toBe(before)
	})

	it("leaves API-key credentials untouched", async () => {
		writeFileSync(paths.authPath, JSON.stringify({ "kimchi-dev": { type: "api_key", key: "configured-key" } }))
		const oauth = fakeOAuthDeps()

		await prepareActivePromptKimchiCredential(paths, oauth.installOAuth)

		expect(oauth.refreshCalls).toHaveLength(0)
		expect(readStore()["kimchi-dev"]).toEqual({ type: "api_key", key: "configured-key" })
	})

	it("rejects unsafe active-only fallback after a transient canonical failure and recovers on retry", async () => {
		writeOAuthCredential(Date.now() + 60_000)
		const original = readStore()["kimchi-dev"]
		writeFileSync(paths.authPath, JSON.stringify({ "kimchi-dev": original, "kimchi-dev/openai": original }))
		let failNextRefresh = true
		const oauth = fakeOAuthDeps((credential) => {
			if (failNextRefresh) {
				failNextRefresh = false
				throw new Error("loopback temporarily unavailable")
			}
			return {
				...credential,
				access: "replacement-access-2",
				refresh: "rotated-refresh-2",
				expires: Date.now() + 3_600_000,
			}
		})

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
			"oauth_refresh_failed",
		)

		expect(isCredentialStale("expiring-access", "kimchi-dev")).toBe(false)
		expect(readStore()["kimchi-dev"]).toEqual(original)
		expect(readStore()["kimchi-dev/openai"]).toEqual(original)
		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
			"ready",
		)
		expect(oauth.refreshCalls).toHaveLength(2)
		const persisted = readStore()
		for (const field of ["access", "refresh", "expires"]) {
			expect(persisted["kimchi-dev/openai"]?.[field]).toBe(persisted["kimchi-dev"]?.[field])
		}
		expect(persisted["kimchi-dev"]).toMatchObject({ access: "replacement-access-2", refresh: "rotated-refresh-2" })
	})

	it("preserves the original prompt path for OAuth without issuer refresh metadata", async () => {
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		writeFileSync(
			paths.authPath,
			JSON.stringify({
				"kimchi-dev": { type: "oauth", access: "legacy-access", refresh: "legacy-refresh", expires: Date.now() + 1000 },
			}),
		)

		await expect(
			prepareActivePromptKimchiCredential(
				paths,
				(runtime) => installKimchiOAuth(runtime, paths.authPath),
				"kimchi-dev/eu",
			),
		).resolves.toBe("ready")
		expect(syncOAuthCredentialToKimchiProviders).not.toHaveBeenCalled()
		expect(readStore()["kimchi-dev"]).toMatchObject({ access: "legacy-access", refresh: "legacy-refresh" })
	})

	it("classifies definitive invalid_grant without throwing into an input hook", async () => {
		writeOAuthCredential(Date.now() + 60_000)
		const oauth = fakeOAuthDeps(() => {
			throw new OAuthTokenError("fake refresh grant revoked", { code: "invalid_grant", status: 400 })
		})

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth)).resolves.toBe("oauth_revoked")
		expect(oauth.refreshCalls).toHaveLength(1)
	})

	it("retries fan-out when the previous failure left the active OAuth entry missing", async () => {
		writeOAuthCredential(Date.now() + 60_000)
		const oauth = rotatingOAuthDeps()
		const sync = vi.mocked(syncOAuthCredentialToKimchiProviders)
		sync
			.mockRejectedValueOnce(new Error("first fan-out failure"))
			.mockRejectedValueOnce(new Error("second fan-out failure"))

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
			"credential_sync_failed",
		)
		expect(readStore()["kimchi-dev/openai"]).toBeUndefined()
		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
			"ready",
		)

		expect(oauth.refreshCalls).toHaveLength(1)
		expect(sync).toHaveBeenCalledTimes(3)
		expect(readStore()["kimchi-dev/openai"]).toMatchObject({ access: "replacement-access", refresh: "rotated-refresh" })
	})

	it("defers a retired active grant until fan-out succeeds, without another token request", async () => {
		writeOAuthCredential(Date.now() + 60_000)
		const original = readStore()["kimchi-dev"]
		writeFileSync(paths.authPath, JSON.stringify({ "kimchi-dev": original, "kimchi-dev/openai": original }))
		const oauth = rotatingOAuthDeps()
		const sync = vi.mocked(syncOAuthCredentialToKimchiProviders)
		const defaultSync = sync.getMockImplementation()
		expect(defaultSync).toBeDefined()
		sync.mockRejectedValue(new TypeError("unexpected error containing original-refresh"))
		const error = vi.spyOn(console, "error").mockImplementation(() => {})

		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
			"credential_sync_failed",
		)

		expect(oauth.refreshCalls).toHaveLength(1)
		expect(sync).toHaveBeenCalledTimes(2)
		expect(readStore()["kimchi-dev/openai"]).toMatchObject({ refresh: "original-refresh" })
		expect(error).toHaveBeenCalledWith({
			event: "kimchi.oauth.refresh",
			outcome: "sync_failed",
			errorType: "TypeError",
		})
		expect(JSON.stringify(error.mock.calls)).not.toContain("original-refresh")

		if (!defaultSync) throw new Error("missing default fan-out")
		sync.mockImplementation(defaultSync)
		await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
			"ready",
		)
		expect(oauth.refreshCalls).toHaveLength(1)
		expect(sync).toHaveBeenCalledTimes(3)
		expect(readStore()["kimchi-dev/openai"]).toMatchObject({ refresh: "rotated-refresh" })
	})

	// ---------------------------------------------------------------------------
	// Legacy ID-token bearer recovery (stored schedule outlives the bearer)
	// ---------------------------------------------------------------------------

	describe("legacy ID-token bearer recovery", () => {
		beforeEach(() => {
			// Only Date is faked, matching the issuance tests in cli-auth/oauth.test.ts:
			// ModelRuntime, the file-backed store, and the fake transports keep real
			// timers while `Date.now()` stays pinned for exact expiry assertions.
			vi.useFakeTimers({ toFake: ["Date"] })
			vi.setSystemTime(FAKE_NOW)
		})

		afterEach(() => {
			vi.useRealTimers()
		})

		it.each([
			{ description: "expired", bearerExpiryMs: FAKE_NOW - 10 * 60_000 },
			{ description: "near-expiry renewal boundary", bearerExpiryMs: FAKE_NOW + 5 * 60_000 },
		])("refreshes a $description legacy ID-token bearer once and persists the corrected expiry", async ({
			bearerExpiryMs,
		}) => {
			writeLegacyIdTokenCredential(paths.authPath, bearerExpiryMs)
			const replacementExpiry = FAKE_NOW + 25 * HOUR_MS
			const replacementAccess = jwtWithExp(replacementExpiry)
			const oauth = fakeOAuthDeps((credential) => ({
				...credential,
				access: replacementAccess,
				expires: replacementExpiry,
			}))
			const browser = installOAuthCountingBrowser(oauth)

			await expect(prepareActivePromptKimchiCredential(paths, browser.installOAuth)).resolves.toBe("ready")

			expect(oauth.refreshCalls).toHaveLength(1)
			expect(browser.browserLoginAttempts()).toBe(0)
			const stored = readStore()
			for (const providerId of ["kimchi-dev", "kimchi-dev/openai"]) {
				expect(stored[providerId]).toMatchObject({
					access: replacementAccess,
					// Non-rotating grant: the issuer kept the existing refresh token.
					refresh: "legacy-refresh",
					expires: replacementExpiry,
					// Preserved metadata fanned out with the replacement.
					useIdToken: true,
					region: "us",
					audience: "https://llm.kimchi.dev",
					orgId: "org-legacy",
					orgName: "Legacy Org",
				})
			}
		})

		it("accepts a replacement shorter than the forced minimum through one re-resolution and a single grant", async () => {
			writeLegacyIdTokenCredential(paths.authPath, FAKE_NOW - 60_000)
			// Outside the ordinary five-minute window, but shorter than the forced
			// minimum implied by the 24h stored schedule: upstream rejects it once
			// on the forced call, then accepts it without the temporary minimum.
			const replacementExpiry = FAKE_NOW + 30 * 60_000
			const replacementAccess = jwtWithExp(replacementExpiry)
			const oauth = fakeOAuthDeps((credential) => ({
				...credential,
				access: replacementAccess,
				expires: replacementExpiry,
			}))
			const browser = installOAuthCountingBrowser(oauth)

			await expect(prepareActivePromptKimchiCredential(paths, browser.installOAuth)).resolves.toBe("ready")

			// The durable refresh already happened on the forced call; the
			// re-resolution performs no second grant and no browser login.
			expect(oauth.refreshCalls).toHaveLength(1)
			expect(browser.browserLoginAttempts()).toBe(0)
			const stored = readStore()
			for (const providerId of ["kimchi-dev", "kimchi-dev/openai"]) {
				expect(stored[providerId]).toMatchObject({
					access: replacementAccess,
					refresh: "legacy-refresh",
					expires: replacementExpiry,
				})
			}
		})

		it("recovers an inside-window legacy replacement with exactly two grants and no third after handoff registration", async () => {
			writeLegacyIdTokenCredential(paths.authPath, FAKE_NOW - 60_000)
			// Inside the ordinary five-minute window and far below the forced minimum:
			// the forced call persists it durably, upstream rejects it once under the
			// forced minimum, and the ordinary re-resolution issues one more grant
			// before accepting the same replacement.
			const replacementExpiry = FAKE_NOW + 3 * 60_000
			const replacementAccess = jwtWithExp(replacementExpiry)
			const oauth = fakeOAuthDeps((credential) => ({
				...credential,
				access: replacementAccess,
				expires: replacementExpiry,
			}))
			const owner: object = {}
			const installOwnerScopedOAuth = (runtime: ModelRuntime): void => {
				oauth.installOAuth(runtime)
				const providerOAuth = runtime.getRegisteredProviderConfig("kimchi-dev")?.oauth
				const refreshTransport = providerOAuth?.refreshToken
				if (!providerOAuth || !refreshTransport) throw new Error("expected fake refresh transport")
				// The wrapper only recognizes this prompt's registered handoff; every
				// other refresh — including both recovery grants below — reaches the
				// recording transport untouched.
				const refreshToken: typeof refreshTransport = (credential, signal) =>
					shouldReusePreparedOAuthCredential(paths.authPath, credential, owner)
						? Promise.resolve(credential)
						: refreshTransport(credential, signal)
				runtime.registerProvider("kimchi-dev", {
					oauth: Object.assign({}, providerOAuth, { refreshToken }),
				})
			}

			await expect(
				prepareActivePromptKimchiCredential(paths, installOwnerScopedOAuth, "kimchi-dev/openai", owner),
			).resolves.toBe("ready")

			// Exactly two grants: the durable forced grant plus the ordinary
			// re-resolution grant that accepts the still-inside-window replacement.
			expect(oauth.refreshCalls).toHaveLength(2)
			const stored = readStore()
			for (const providerId of ["kimchi-dev", "kimchi-dev/openai"]) {
				expect(stored[providerId]).toMatchObject({
					access: replacementAccess,
					// Non-rotating grant: the issuer kept the existing refresh token.
					refresh: "legacy-refresh",
					expires: replacementExpiry,
				})
			}
			const persistedCanonical = readStoredCredential("kimchi-dev", paths.authPath)
			if (persistedCanonical?.type !== "oauth") throw new Error("expected the persisted legacy replacement")
			expect(shouldReusePreparedOAuthCredential(paths.authPath, persistedCanonical, owner)).toBe(true)

			const runtime = await ModelRuntime.create({ authPath: paths.authPath, modelsPath: null })
			installOwnerScopedOAuth(runtime)
			const canonicalOAuth = runtime.getRegisteredProviderConfig("kimchi-dev")?.oauth
			if (!canonicalOAuth) throw new Error("expected canonical test OAuth")
			runtime.registerProvider("kimchi-dev/openai", { oauth: canonicalOAuth })

			const requestAuth = await runtime.getAuth("kimchi-dev/openai")
			expect(requestAuth?.auth.apiKey).toBe(persistedCanonical.access)
			// The owner-scoped handoff supplied the replacement: no third grant.
			expect(oauth.refreshCalls).toHaveLength(2)
		})

		it("fans the corrected replacement to a pre-existing legacy concrete entry", async () => {
			const legacy = legacyIdTokenEntry(FAKE_NOW - 10 * 60_000)
			writeFileSync(paths.authPath, JSON.stringify({ "kimchi-dev": legacy, "kimchi-dev/openai": legacy }))
			const replacementExpiry = FAKE_NOW + 25 * HOUR_MS
			const replacementAccess = jwtWithExp(replacementExpiry)
			const oauth = fakeOAuthDeps((credential) => ({
				...credential,
				access: replacementAccess,
				expires: replacementExpiry,
			}))
			const browser = installOAuthCountingBrowser(oauth)

			await expect(prepareActivePromptKimchiCredential(paths, browser.installOAuth, "kimchi-dev/openai")).resolves.toBe(
				"ready",
			)

			// One refresh recovers the bearer actually sent by the active provider: a
			// pre-existing concrete entry is stale through its expired ID-token bearer
			// even though its stored response-derived schedule is still 24h away, so it
			// is not protected and receives the replacement like the canonical entry.
			expect(oauth.refreshCalls).toHaveLength(1)
			expect(browser.browserLoginAttempts()).toBe(0)
			const stored = readStore()
			for (const providerId of ["kimchi-dev", "kimchi-dev/openai"]) {
				expect(stored[providerId]).toMatchObject({
					access: replacementAccess,
					// Non-rotating grant: the issuer kept the existing refresh token.
					refresh: "legacy-refresh",
					expires: replacementExpiry,
					// Preserved token-selection and org/region/client/audience metadata.
					useIdToken: true,
					region: "us",
					audience: "https://llm.kimchi.dev",
					orgId: "org-legacy",
					orgName: "Legacy Org",
				})
			}
		})

		it("does not continue a prompt on an expired legacy active bearer after a transient canonical failure", async () => {
			const legacy = legacyIdTokenEntry(FAKE_NOW - 10 * 60_000)
			writeFileSync(paths.authPath, JSON.stringify({ "kimchi-dev": legacy, "kimchi-dev/openai": legacy }))
			const oauth = fakeOAuthDeps(() => {
				throw new Error("fake refresh transport temporarily unavailable")
			})

			await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth, "kimchi-dev/openai")).resolves.toBe(
				"oauth_refresh_failed",
			)

			// The active legacy entry's stored response-derived schedule is still 24h
			// away, but its selected bearer is expired: it must not be treated as an
			// independently fresh fallback that bypasses the canonical failure.
			expect(oauth.refreshCalls).toHaveLength(1)
			expect(syncOAuthCredentialToKimchiProviders).not.toHaveBeenCalled()
			expect(readStore()["kimchi-dev/openai"]).toMatchObject({
				refresh: "legacy-refresh",
				expires: STORED_EXPIRES,
			})
		})

		it("does not force a refresh for a fresh legacy ID-token bearer", async () => {
			const bearerExpiryMs = FAKE_NOW + 12 * HOUR_MS
			const legacyAccess = jwtWithExp(bearerExpiryMs)
			writeLegacyIdTokenCredential(paths.authPath, bearerExpiryMs)
			const oauth = fakeOAuthDeps((credential) => ({
				...credential,
				access: jwtWithExp(FAKE_NOW + 48 * HOUR_MS),
				expires: FAKE_NOW + 48 * HOUR_MS,
			}))

			await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth)).resolves.toBe("ready")

			expect(oauth.refreshCalls).toHaveLength(0)
			expect(syncOAuthCredentialToKimchiProviders).not.toHaveBeenCalled()
			expect(readStore()["kimchi-dev"]).toMatchObject({
				access: legacyAccess,
				refresh: "legacy-refresh",
				expires: STORED_EXPIRES,
			})
		})

		it("continues the prompt for a legacy ID-token bearer without issuer refresh metadata", async () => {
			const legacyAccess = jwtWithExp(FAKE_NOW - 60_000)
			writeFileSync(
				paths.authPath,
				JSON.stringify({
					"kimchi-dev": {
						type: "oauth",
						access: legacyAccess,
						refresh: "legacy-refresh",
						expires: STORED_EXPIRES,
						useIdToken: true,
					},
				}),
			)
			const oauth = fakeOAuthDeps()

			await expect(prepareActivePromptKimchiCredential(paths, oauth.installOAuth)).resolves.toBe("ready")

			expect(oauth.refreshCalls).toHaveLength(0)
			expect(syncOAuthCredentialToKimchiProviders).not.toHaveBeenCalled()
			expect(readStore()["kimchi-dev"]).toMatchObject({
				access: legacyAccess,
				refresh: "legacy-refresh",
				expires: STORED_EXPIRES,
			})
		})
	})

	function rotatingOAuthDeps(): ReturnType<typeof fakeOAuthDeps> {
		return fakeOAuthDeps((credential) => ({
			...credential,
			access: "replacement-access",
			refresh: "rotated-refresh",
			expires: credential.expires + 3_600_000,
		}))
	}

	/** Deterministic deferred: resolution is always driven by the test, so
	 * ordering assertions can never pass on timing luck. */
	function makeDeferred<T>() {
		let resolve!: (value: T | PromiseLike<T>) => void
		const promise = new Promise<T>((res) => {
			resolve = res
		})
		return { promise, resolve }
	}

	function writeOAuthCredential(expires: number): void {
		writeFileSync(
			paths.authPath,
			JSON.stringify({
				"kimchi-dev": {
					type: "oauth",
					tokenUrl: "https://issuer.invalid/oauth/token",
					clientId: "fake-issuer-client",
					access: "expiring-access",
					refresh: "original-refresh",
					expires,
				},
			}),
		)
	}

	/** Canonical and active sub-provider hold the same far-future grant whose exact access token was rejected. */
	function writeSharedRejectedOAuthCredentials(): void {
		writeOAuthCredential(Date.now() + 3_600_000)
		const shared = readStore()["kimchi-dev"]
		writeFileSync(paths.authPath, JSON.stringify({ "kimchi-dev": shared, "kimchi-dev/openai": shared }))
		markCredentialStale("expiring-access", "kimchi-dev")
	}

	function readStore(): Record<string, Record<string, unknown>> {
		return readAuthStore(paths.authPath)
	}
})
