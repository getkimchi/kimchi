// Integration-style handler tests for `_kimchi.dev/sso_credential` against
// real temp credential stores (config.json + auth.json + models.json), like
// auth-status.test.ts. The lazy-refresh discipline is exercised end to end
// through a real ModelRuntime whose kimchi-dev provider carries a FAKE OAuth
// refresh handler (no network): an expiring stored token must be refreshed
// under the store lock and the refreshed credential persisted to auth.json.

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { RequestError } from "@agentclientprotocol/sdk/unstable"
import { InMemoryModelsStore } from "@earendil-works/pi-ai"
import { ModelRuntime } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as refreshAwareCredential from "../../../auth/refresh-aware-credential.js"
import { OAuthTokenError } from "../../../cli-auth/oauth.js"
import { writeApiKey } from "../../../config.js"
import { KIMCHI_PROVIDER_ID } from "../../../kimchi-provider.js"
import { fakeOAuthDeps } from "./oauth-test-utils.js"
import { handleSsoCredential, type SsoCredentialPaths } from "./sso-credential.js"

const itStorePermissions = process.platform === "win32" || process.geteuid?.() === 0 ? it.skip : it

describe("handleSsoCredential", () => {
	let dir: string
	let paths: SsoCredentialPaths

	beforeEach(() => {
		vi.stubEnv("KIMCHI_API_KEY", undefined)
		dir = mkdtempSync(join(tmpdir(), "kimchi-sso-credential-"))
		paths = {
			authPath: join(dir, "auth.json"),
			modelsPath: join(dir, "models.json"),
			configPath: join(dir, "config.json"),
		}
		writeFileSync(
			paths.modelsPath,
			JSON.stringify({
				providers: {
					[KIMCHI_PROVIDER_ID]: {
						baseUrl: "https://api.cast.ai/v1",
						api: "openai-completions",
						apiKey: "$KIMCHI_API_KEY",
						models: [],
					},
				},
			}),
		)
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		vi.restoreAllMocks()
		// Credential-store initialization can leave asynchronous file cleanup pending on CI.
		// Temp-dir cleanup is best-effort: a concurrent writer can keep recreating
		// entries past the retry budget (ENOTEMPTY on CI runners). A leftover /tmp
		// directory is harmless; failing the test on cleanup is not.
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
		} catch {
			/* best-effort */
		}
	})

	function writeSsoEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		const entry = {
			type: "oauth",
			access: "id-token",
			refresh: "refresh-token",
			expires: Date.now() + 3600_000,
			region: "us",
			useIdToken: true,
			idToken: "id-token",
			accessToken: "access-token",
			orgId: "516442fe-054a-49e2-ac2d-9dc9b104c3d2",
			orgName: "CAST AI",
			...overrides,
		}
		writeFileSync(paths.authPath, JSON.stringify({ [KIMCHI_PROVIDER_ID]: entry }))
		return entry
	}

	async function errorFrom(run: () => Promise<unknown>): Promise<RequestError> {
		try {
			await run()
		} catch (error) {
			return error as RequestError
		}
		throw new Error("expected the handler to throw")
	}

	it("uses an in-memory dynamic model cache for credential-only resolution", async () => {
		const create = vi.spyOn(ModelRuntime, "create")
		writeSsoEntry()
		await handleSsoCredential(fakeOAuthDeps(), paths)
		expect(create.mock.calls[0]?.[0]?.modelsStore).toBeInstanceOf(InMemoryModelsStore)
	})

	it("returns the org-scoped credential for a fresh SSO entry", async () => {
		const entry = writeSsoEntry()
		const result = await handleSsoCredential(fakeOAuthDeps(), paths)
		expect(result).toEqual({
			credential: "id-token",
			orgId: "516442fe-054a-49e2-ac2d-9dc9b104c3d2",
			orgName: "CAST AI",
			region: "us",
			expiry: new Date(entry.expires as number).toISOString(),
		})
	})

	it("ignores an invalid credential for an unrelated provider", async () => {
		writeSsoEntry()
		const stored = JSON.parse(readFileSync(paths.authPath, "utf8")) as Record<string, unknown>
		stored.other = { type: "oauth", access: 42 }
		writeFileSync(paths.authPath, JSON.stringify(stored))
		await expect(handleSsoCredential(fakeOAuthDeps(), paths)).resolves.toMatchObject({ credential: "id-token" })
	})

	it("retries a torn read while a concurrent writer completes the store", async () => {
		writeFileSync(paths.authPath, '{"kimchi-dev":')
		const repaired = new Promise<void>((resolve) => {
			setTimeout(() => {
				writeSsoEntry()
				resolve()
			}, 5)
		})
		try {
			await expect(handleSsoCredential(fakeOAuthDeps(), paths)).resolves.toMatchObject({ credential: "id-token" })
		} finally {
			await repaired
		}
	})

	it("exposes the same bearer the harness sends for its own users-API calls (credential.access, not the raw accessToken extra)", async () => {
		writeSsoEntry({ access: "id-token", accessToken: "raw-access-token" })
		const result = await handleSsoCredential(fakeOAuthDeps(), paths)
		expect(result.credential).toBe("id-token")
		expect(result.credential).not.toBe("raw-access-token")
	})

	it("refreshes an expiring credential and persists the refreshed token to auth.json", async () => {
		// Below the five-minute lazy-refresh window: getAuth must run the
		// refresh (under the store lock) and persist before release — the
		// re-read after it must see the refreshed token and expiry.
		writeSsoEntry({ expires: Date.now() + 60_000 })
		const nextExpiry = Date.now() + 3600_000
		const deps = fakeOAuthDeps((credential) => ({
			...credential,
			access: "refreshed-token",
			expires: nextExpiry,
		}))

		const result = await handleSsoCredential(deps, paths)

		expect(deps.refreshCalls).toHaveLength(1)
		expect(result.credential).toBe("refreshed-token")
		expect(result.expiry).toBe(new Date(nextExpiry).toISOString())
		// Persisted before the handler returned: a direct read of auth.json
		// (what a naive client-side store read would see) now holds the
		// refreshed token too.
		const persisted = JSON.parse(readFileSync(paths.authPath, "utf-8")) as Record<string, Record<string, unknown>>
		expect(persisted[KIMCHI_PROVIDER_ID]?.access).toBe("refreshed-token")
	})

	it("does not refresh a credential inside the validity window", async () => {
		writeSsoEntry()
		const deps = fakeOAuthDeps()
		await handleSsoCredential(deps, paths)
		expect(deps.refreshCalls).toHaveLength(0)
	})

	it("rejects a key-based session with SSO_NOT_AUTHENTICATED (key sessions are out of scope)", async () => {
		writeApiKey("castai_v1_token", paths.configPath)
		const error = await errorFrom(() => handleSsoCredential(fakeOAuthDeps(), paths))
		expect(error.data).toMatchObject({ code: "SSO_NOT_AUTHENTICATED" })
	})

	it("rejects with SSO_NOT_AUTHENTICATED when neither store holds credentials", async () => {
		const error = await errorFrom(() => handleSsoCredential(fakeOAuthDeps(), paths))
		expect(error.data).toMatchObject({ code: "SSO_NOT_AUTHENTICATED" })
	})

	it("rejects an empty auth store with SSO_NOT_AUTHENTICATED even when provider auth uses the environment", async () => {
		writeFileSync(paths.authPath, "{}")
		const error = await errorFrom(() => handleSsoCredential(fakeOAuthDeps(), paths))
		expect(error).toMatchObject({
			code: -32000,
			data: { code: "SSO_NOT_AUTHENTICATED" },
		})
		expect(error.message).not.toContain("KIMCHI_API_KEY")
	})

	it("treats a logout during credential resolution as SSO_NOT_AUTHENTICATED", async () => {
		writeSsoEntry()
		const create = ModelRuntime.create
		vi.spyOn(ModelRuntime, "create").mockImplementationOnce(async (options) => {
			rmSync(paths.authPath)
			return create(options)
		})

		const error = await errorFrom(() => handleSsoCredential(fakeOAuthDeps(), paths))
		expect(error.data).toMatchObject({ code: "SSO_NOT_AUTHENTICATED" })
	})

	it("rejects an auth.json api_key entry (the key-login fan-out shape) with SSO_NOT_AUTHENTICATED", async () => {
		writeFileSync(paths.authPath, JSON.stringify({ [KIMCHI_PROVIDER_ID]: { type: "api_key", key: "castai_v1_token" } }))
		const error = await errorFrom(() => handleSsoCredential(fakeOAuthDeps(), paths))
		expect(error.data).toMatchObject({ code: "SSO_NOT_AUTHENTICATED" })
	})

	it("rejects an SSO entry without an orgId with SSO_NOT_AUTHENTICATED", async () => {
		writeSsoEntry({ orgId: undefined, orgName: undefined })
		const error = await errorFrom(() => handleSsoCredential(fakeOAuthDeps(), paths))
		expect(error.data).toMatchObject({ code: "SSO_NOT_AUTHENTICATED" })
	})

	it("maps a failed refresh to SSO_REFRESH_FAILED with the cause detail", async () => {
		writeSsoEntry({ expires: Date.now() + 60_000 })
		const deps = fakeOAuthDeps(() => {
			throw new OAuthTokenError("Token request failed (400): invalid_grant", { code: "invalid_grant", status: 400 })
		})
		const error = await errorFrom(() => handleSsoCredential(deps, paths))
		expect(error.data).toMatchObject({ code: "SSO_REFRESH_FAILED", detail: "invalid_grant" })
	})

	it("treats a logout during another refresh failure as SSO_NOT_AUTHENTICATED", async () => {
		writeSsoEntry({ expires: Date.now() + 60_000 })
		const deps = fakeOAuthDeps(() => {
			rmSync(paths.authPath)
			throw new Error("offline")
		})

		const error = await errorFrom(() => handleSsoCredential(deps, paths))
		expect(error.data).toMatchObject({ code: "SSO_NOT_AUTHENTICATED" })
	})

	it("maps corruption between resolution and the export snapshot to SSO_STORE_UNAVAILABLE", async () => {
		writeSsoEntry()
		const getAuth = ModelRuntime.prototype.getAuth
		const getAuthSpy = vi.spyOn(ModelRuntime.prototype, "getAuth").mockImplementationOnce(async function (
			this: ModelRuntime,
			providerOrModel: Parameters<ModelRuntime["getAuth"]>[0],
			overrides?: Parameters<ModelRuntime["getAuth"]>[1],
		) {
			const auth = await getAuth.call(this, providerOrModel, overrides)
			writeFileSync(paths.authPath, "{corrupt")
			return auth
		})

		const error = await errorFrom(() => handleSsoCredential(fakeOAuthDeps(), paths))
		expect(error.data).toMatchObject({ code: "SSO_STORE_UNAVAILABLE" })
		expect(getAuthSpy).toHaveBeenCalledTimes(1)
	})

	// Store failures must never escape as raw errors — the typed contract says
	// clients branch on data.code. Corrupt auth.json surfaces through getAuth
	// as ModelsError("auth") ("Credential store read failed"), which maps to
	// SSO_STORE_UNAVAILABLE — NOT SSO_REFRESH_FAILED, which would send the
	// client into a refresh-retry loop against an unreadable store.
	it("maps a corrupt auth.json to SSO_STORE_UNAVAILABLE without leaking the file contents", async () => {
		const diagnostics = vi.spyOn(console, "error").mockImplementation(() => {})
		writeFileSync(paths.authPath, '{"kimchi-dev":{"type":"oauth","access":"secret-bearer"')
		const error = await errorFrom(() => handleSsoCredential(fakeOAuthDeps(), paths))
		expect(error).toMatchObject({
			code: -32000,
			data: { code: "SSO_STORE_UNAVAILABLE" },
		})
		expect(error.message).not.toContain("KIMCHI_API_KEY")
		expect(JSON.stringify(error)).not.toContain("secret-bearer")
		expect(diagnostics).toHaveBeenCalledTimes(1)
		expect(diagnostics).toHaveBeenCalledWith({ event: "kimchi.oauth.refresh", outcome: "store_failed" })
	})

	it("treats a persistently empty auth.json as store damage", async () => {
		writeFileSync(paths.authPath, "")
		const error = await errorFrom(() => handleSsoCredential(fakeOAuthDeps(), paths))
		expect(error.data).toMatchObject({ code: "SSO_STORE_UNAVAILABLE" })
	})

	it("uses fixed errors at the canonical reader boundary", async () => {
		writeFileSync(paths.authPath, '{"kimchi-dev":{"type":"oauth","access":"secret-bearer"')
		await expect(refreshAwareCredential.readCanonicalKimchiCredential(paths.authPath)).rejects.toMatchObject({
			message: "Invalid auth.json: malformed JSON",
		})
	})

	it("maps an invalid credential schema to SSO_STORE_UNAVAILABLE", async () => {
		writeFileSync(paths.authPath, JSON.stringify({ [KIMCHI_PROVIDER_ID]: { type: "oauth", access: 42 } }))
		const error = await errorFrom(() => handleSsoCredential(fakeOAuthDeps(), paths))
		expect(error.data).toMatchObject({ code: "SSO_STORE_UNAVAILABLE" })
	})

	itStorePermissions("maps an unreadable auth.json to SSO_STORE_UNAVAILABLE", async () => {
		writeSsoEntry()
		chmodSync(paths.authPath, 0o000)
		const error = await errorFrom(() => handleSsoCredential(fakeOAuthDeps(), paths))
		expect(error.data).toMatchObject({ code: "SSO_STORE_UNAVAILABLE" })
	})

	it("maps ModelRuntime.create failures to SSO_STORE_UNAVAILABLE without exposing raw error details", async () => {
		writeSsoEntry()
		const create = vi.spyOn(ModelRuntime, "create").mockRejectedValueOnce(new Error("secret runtime failure"))
		const deps = { installOAuth: vi.fn() }

		try {
			const error = await errorFrom(() => handleSsoCredential(deps, paths))

			expect(error.data).toMatchObject({ code: "SSO_STORE_UNAVAILABLE" })
			expect(JSON.stringify(error)).not.toContain("secret runtime failure")
			expect(deps.installOAuth).not.toHaveBeenCalled()
		} finally {
			create.mockRestore()
		}
	})

	// The store is intentionally tolerant: a missing models.json does not break
	// the export (ModelRuntime.create accepts it absent) — the credential comes
	// from auth.json alone.
	it("tolerates a missing models.json and still returns the credential", async () => {
		const entry = writeSsoEntry()
		rmSync(paths.modelsPath)
		await expect(handleSsoCredential(fakeOAuthDeps(), paths)).resolves.toMatchObject({
			credential: "id-token",
			orgId: entry.orgId,
		})
	})
})
