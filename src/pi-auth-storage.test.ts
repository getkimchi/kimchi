import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	AUTH_STORE_MALFORMED_MESSAGE,
	clearPiAuth,
	collectDistinctKimchiOAuthCredentials,
	syncOAuthCredentialToKimchiProviders,
} from "./pi-auth.js"

/**
 * Regression tests for the "Auth-storage lock-free reads" hunk in
 * patches/@earendil-works__pi-coding-agent@0.85.1.patch.
 *
 * After an external auth.json revision change (another process's syncPiAuth
 * write or chmod), read(provider) must resolve the bare credential map — the
 * hunk originally returned the callback's `{ result }` shape, so the first
 * read resolved undefined and request auth fell back to models.json's
 * $KIMCHI_API_KEY (stripped from process.env at startup): "API key auth
 * failed for provider kimchi-dev". Torn reads (upstream modify() is
 * non-atomic truncate-then-write) must retry inside the backoff window.
 */

const tempDirs: string[] = []

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
	vi.unstubAllEnvs()
})

function seedDir(dir: string): { authPath: string; modelsPath: string } {
	const authPath = join(dir, "auth.json")
	const modelsPath = join(dir, "models.json")
	writeFileSync(authPath, `${JSON.stringify({ "kimchi-dev": { type: "api_key", key: "stored-key" } }, null, 2)}\n`)
	writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				"kimchi-dev": {
					baseUrl: "https://example.invalid/openai/v1",
					apiKey: "$KIMCHI_API_KEY",
					api: "openai-completions",
					models: [],
				},
			},
		}),
	)
	return { authPath, modelsPath }
}

async function createRegistry(authPath: string, modelsPath: string): Promise<ModelRegistry> {
	const runtime = await ModelRuntime.create({
		authPath,
		modelsPath,
		allowModelNetwork: false,
		refreshOnCreate: false,
	})
	return new ModelRegistry(runtime)
}

const PARTIAL = '{ "kimchi-dev": { "type": "api_key", "key": "sto'

function seedOAuthDir(credentials: Record<string, unknown>): { authPath: string; before: string } {
	const dir = mkdtempSync(join(tmpdir(), "kimchi-pi-auth-collect-"))
	tempDirs.push(dir)
	const authPath = join(dir, "auth.json")
	const before = `${JSON.stringify(credentials, null, 2)}\n`
	writeFileSync(authPath, before, { mode: 0o600 })
	return { authPath, before }
}

/** Seed a raw (possibly malformed) auth.json document and return its path
 * plus the exact bytes, so tests can assert the file is preserved. */
function seedRawAuthDir(content: string): { authPath: string; content: string } {
	const dir = mkdtempSync(join(tmpdir(), "kimchi-pi-auth-malformed-"))
	tempDirs.push(dir)
	const authPath = join(dir, "auth.json")
	writeFileSync(authPath, content, { mode: 0o600 })
	return { authPath, content }
}

/** Malformed top-level store shapes: parse failures and every non-object
 * JSON primitive. All tokens/keys below are fake test data. */
const MALFORMED_STORE_CONTENTS: Array<[string, string]> = [
	["null document", "null"],
	["array document", '[{ "kimchi-dev": { "type": "oauth" } }]'],
	["string document", '"not an auth store"'],
	["number document", "42"],
	["boolean document", "false"],
	["truncated JSON", '{ "kimchi-dev": { "type": "oauth", "key": "sto'],
]

describe("collectDistinctKimchiOAuthCredentials (logout revocation input)", () => {
	// All tokens below are fake test data; never real credentials.

	it("deduplicates fan-out entries that share one refresh token, retaining the first full credential", async () => {
		const first = {
			type: "oauth",
			access: "fake-access-token-first",
			refresh: "fake-refresh-token-shared",
			expires: 1893456000000,
			region: "eu",
			tokenUrl: "https://example.eu.auth0.com/oauth/token",
			clientId: "fake-client-id",
			useIdToken: false,
		}
		const { authPath, before } = seedOAuthDir({
			"kimchi-dev": first,
			"kimchi-dev/anthropic": { ...first, access: "fake-access-token-second" },
			"kimchi-experimental": { ...first, access: "fake-access-token-third" },
		})

		const collected = await collectDistinctKimchiOAuthCredentials(authPath)

		expect(collected).toHaveLength(1)
		// The first fan-out entry is retained so its regional/token-flow extras stay available.
		expect(collected[0]).toEqual(first)
		// Read-only: the file is untouched.
		expect(readFileSync(authPath, "utf-8")).toBe(before)
	})

	it("keeps multiple genuinely distinct refresh credentials distinct", async () => {
		const a = {
			type: "oauth",
			access: "fake-access-token-a",
			refresh: "fake-refresh-token-a",
			expires: 1893456000000,
			region: "us",
			tokenUrl: "https://example.us.auth0.com/oauth/token",
			clientId: "fake-client-id",
		}
		const b = {
			type: "oauth",
			access: "fake-access-token-b",
			refresh: "fake-refresh-token-b",
			expires: 1893456000001,
			region: "eu",
			tokenUrl: "https://example.eu.auth0.com/oauth/token",
			clientId: "fake-client-id",
		}
		const { authPath } = seedOAuthDir({
			"kimchi-dev": a,
			"kimchi-dev/anthropic": b,
		})

		const collected = await collectDistinctKimchiOAuthCredentials(authPath)

		expect(collected).toEqual([a, b])
	})

	it("excludes API-key-only and empty/no-refresh OAuth records while leaving them untouched", async () => {
		const noToken = {
			type: "oauth",
			access: "fake-access-token",
			refresh: "",
			expires: 1893456000000,
		}
		const whitespaceOnly = {
			type: "oauth",
			access: "fake-access-token",
			refresh: "   ",
			expires: 1893456000000,
		}
		const { authPath, before } = seedOAuthDir({
			"kimchi-dev": { type: "api_key", key: "fake-api-key" },
			"kimchi-dev/anthropic": noToken,
			"kimchi-experimental": whitespaceOnly,
		})

		await expect(collectDistinctKimchiOAuthCredentials(authPath)).resolves.toEqual([])
		expect(readFileSync(authPath, "utf-8")).toBe(before)
	})

	it("excludes non-Kimchi providers (including the ChatGPT codex block) and preserves them", async () => {
		const kimchi = {
			type: "oauth",
			access: "fake-access-token-kimchi",
			refresh: "fake-refresh-token-kimchi",
			expires: 1893456000000,
		}
		const codex = {
			type: "oauth",
			access: "fake-access-token-codex",
			refresh: "fake-refresh-token-codex",
			expires: 1893456000000,
		}
		const { authPath, before } = seedOAuthDir({
			github: { type: "api_key", key: "fake-github-key" },
			"openai-codex": codex,
			"kimchi-dev/openai-codex": codex,
			"kimchi-dev": kimchi,
		})

		const collected = await collectDistinctKimchiOAuthCredentials(authPath)

		expect(collected).toEqual([kimchi])
		expect(readFileSync(authPath, "utf-8")).toBe(before)
	})

	it("resolves empty for a missing auth.json without creating one", async () => {
		const dir = mkdtempSync(join(tmpdir(), "kimchi-pi-auth-collect-missing-"))
		tempDirs.push(dir)
		await expect(collectDistinctKimchiOAuthCredentials(join(dir, "auth.json"))).resolves.toEqual([])
		expect(existsSync(join(dir, "auth.json"))).toBe(false)
	})
})

describe("malformed auth store shapes fail closed (no primitive spreading)", () => {
	it.each(
		MALFORMED_STORE_CONTENTS,
	)("the collector rejects a %s before enumeration and preserves the file", async (_description, content) => {
		const { authPath } = seedRawAuthDir(content)

		await expect(collectDistinctKimchiOAuthCredentials(authPath)).rejects.toThrow(AUTH_STORE_MALFORMED_MESSAGE)
		// No mutation before a valid read: the malformed bytes survive.
		expect(readFileSync(authPath, "utf-8")).toBe(content)
	})

	it.each(
		MALFORMED_STORE_CONTENTS,
	)("clearPiAuth rejects a %s instead of silently rewriting it to {}", async (_description, content) => {
		const { authPath } = seedRawAuthDir(content)

		// Previously `{ ...null }` (and the other primitives) spread to an
		// empty store and the malformed file was replaced by a valid rewrite.
		await expect(clearPiAuth(authPath)).rejects.toThrow(AUTH_STORE_MALFORMED_MESSAGE)
		expect(readFileSync(authPath, "utf-8")).toBe(content)
	})

	it.each(
		MALFORMED_STORE_CONTENTS,
	)("syncOAuthCredentialToKimchiProviders rejects a %s without writing", async (_description, content) => {
		const { authPath } = seedRawAuthDir(content)
		const modelsPath = join(dirname(authPath), "models.json")
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"kimchi-dev": {
						baseUrl: "https://example.invalid/openai/v1",
						api: "openai-completions",
						models: [],
					},
				},
			}),
		)

		await expect(
			syncOAuthCredentialToKimchiProviders(authPath, modelsPath, {
				type: "oauth",
				access: "fake-access",
				refresh: "fake-refresh",
				expires: 1893456000000,
			}),
		).rejects.toThrow(AUTH_STORE_MALFORMED_MESSAGE)
		expect(readFileSync(authPath, "utf-8")).toBe(content)
	})

	it("valid stores keep their behavior: clearPiAuth still clears Kimchi entries and preserves non-Kimchi ones", async () => {
		const { authPath } = seedOAuthDir({
			"kimchi-dev": { type: "oauth", access: "fake-access", refresh: "fake-refresh", expires: 1893456000000 },
			"kimchi-dev/anthropic": { type: "api_key", key: "fake-key" },
			anthropic: { type: "api_key", key: "fake-keep-key" },
		})

		// The clear reports the OAuth credential it actually removed (the
		// API-key sibling carries no refresh token and contributes nothing).
		await expect(clearPiAuth(authPath)).resolves.toEqual([
			{ type: "oauth", access: "fake-access", refresh: "fake-refresh", expires: 1893456000000 },
		])

		const after = JSON.parse(readFileSync(authPath, "utf-8")) as Record<string, unknown>
		expect(Object.keys(after)).toEqual(["anthropic"])
	})
})

describe("AuthStorage reads after external auth.json mutation (pi patch regression)", () => {
	it("resolves the stored credential after another process rewrites auth.json", async () => {
		vi.stubEnv("KIMCHI_DISABLE_BUILTIN_PROVIDERS", "1")
		vi.stubEnv("KIMCHI_API_KEY", undefined)
		const dir = mkdtempSync(join(tmpdir(), "kimchi-auth-storage-patch-"))
		tempDirs.push(dir)
		const { authPath, modelsPath } = seedDir(dir)
		const registry = await createRegistry(authPath, modelsPath)

		// Another process rewrites auth.json with a rotated credential.
		writeFileSync(authPath, `${JSON.stringify({ "kimchi-dev": { type: "api_key", key: "stored-key-2" } }, null, 2)}\n`)
		chmodSync(authPath, 0o600)

		expect(await registry.getApiKeyForProvider("kimchi-dev")).toBe("stored-key-2")
	})

	it("resolves the stored credential after another process only touches auth.json metadata", async () => {
		vi.stubEnv("KIMCHI_DISABLE_BUILTIN_PROVIDERS", "1")
		vi.stubEnv("KIMCHI_API_KEY", undefined)
		const dir = mkdtempSync(join(tmpdir(), "kimchi-auth-storage-patch-"))
		tempDirs.push(dir)
		const { authPath, modelsPath } = seedDir(dir)
		const registry = await createRegistry(authPath, modelsPath)

		// Another process chmods auth.json; only the revision changes.
		chmodSync(authPath, 0o600)

		expect(await registry.getApiKeyForProvider("kimchi-dev")).toBe("stored-key")
	})

	it("heals a transient torn read by retrying inside the backoff window", async () => {
		vi.stubEnv("KIMCHI_DISABLE_BUILTIN_PROVIDERS", "1")
		vi.stubEnv("KIMCHI_API_KEY", undefined)
		const dir = mkdtempSync(join(tmpdir(), "kimchi-auth-storage-patch-"))
		tempDirs.push(dir)
		const { authPath, modelsPath } = seedDir(dir)
		const registry = await createRegistry(authPath, modelsPath)
		// Establish a snapshot so the torn-read branch is exercised after an
		// external revision change.
		expect(await registry.getApiKeyForProvider("kimchi-dev")).toBe("stored-key")

		// Simulate upstream modify(): partial file with a fresh revision,
		// healed 5ms later — inside the first 10ms backoff — so the read must
		// observe the repaired value. Timer tracked so afterEach can cancel it.
		writeFileSync(authPath, PARTIAL)
		chmodSync(authPath, 0o600)
		const repairTimer = setTimeout(() => {
			writeFileSync(
				authPath,
				`${JSON.stringify({ "kimchi-dev": { type: "api_key", key: "stored-key-2" } }, null, 2)}\n`,
			)
			chmodSync(authPath, 0o600)
		}, 5)
		try {
			expect(await registry.getApiKeyForProvider("kimchi-dev")).toBe("stored-key-2")
		} finally {
			clearTimeout(repairTimer)
		}
	})

	it("heals a 0-byte tear (truncate window) by retrying instead of resolving empty credentials", async () => {
		vi.stubEnv("KIMCHI_DISABLE_BUILTIN_PROVIDERS", "1")
		vi.stubEnv("KIMCHI_API_KEY", undefined)
		const dir = mkdtempSync(join(tmpdir(), "kimchi-auth-storage-patch-"))
		tempDirs.push(dir)
		const { authPath, modelsPath } = seedDir(dir)
		const registry = await createRegistry(authPath, modelsPath)
		// Establish a snapshot so the torn-read branch is exercised after an
		// external revision change.
		expect(await registry.getApiKeyForProvider("kimchi-dev")).toBe("stored-key")

		// Truncate auth.json to 0 bytes — the window between a non-atomic
		// writer's open(O_TRUNC) and its first write. parseStorageData() maps
		// empty content to {} WITHOUT throwing, so without the hunk the read
		// would silently resolve "no credentials" (request auth then falls
		// back to models.json's $KIMCHI_API_KEY and fails). The read must
		// treat the empty file as a tear and retry inside the backoff window.
		writeFileSync(authPath, "")
		chmodSync(authPath, 0o600)
		const repairTimer = setTimeout(() => {
			writeFileSync(
				authPath,
				`${JSON.stringify({ "kimchi-dev": { type: "api_key", key: "stored-key-2" } }, null, 2)}\n`,
			)
			chmodSync(authPath, 0o600)
		}, 5)
		try {
			expect(await registry.getApiKeyForProvider("kimchi-dev")).toBe("stored-key-2")
		} finally {
			clearTimeout(repairTimer)
		}
	})

	it("a persistently corrupt file resolves undefined on fresh storage, and repair is picked up immediately after", async () => {
		vi.stubEnv("KIMCHI_DISABLE_BUILTIN_PROVIDERS", "1")
		vi.stubEnv("KIMCHI_API_KEY", undefined)
		const dir = mkdtempSync(join(tmpdir(), "kimchi-auth-storage-patch-"))
		tempDirs.push(dir)
		const { authPath, modelsPath } = seedDir(dir)
		const registry = await createRegistry(authPath, modelsPath)
		// Establish a snapshot.
		expect(await registry.getApiKeyForProvider("kimchi-dev")).toBe("stored-key")

		// Persistent corruption resolves undefined: upstream readLatestData()
		// swallows the reload failure, and ModelRegistry builds a fresh
		// AuthStorage per read (no stale snapshot). Retry cannot heal — the
		// failure never goes away inside the window.
		writeFileSync(authPath, PARTIAL)
		chmodSync(authPath, 0o600)
		await expect(registry.getApiKeyForProvider("kimchi-dev")).resolves.toBeUndefined()

		// No bad state is cached (revision left stale), so the next read
		// picks the repair up immediately.
		writeFileSync(authPath, `${JSON.stringify({ "kimchi-dev": { type: "api_key", key: "stored-key-2" } }, null, 2)}\n`)
		chmodSync(authPath, 0o600)
		expect(await registry.getApiKeyForProvider("kimchi-dev")).toBe("stored-key-2")
	})

	it("a persistently corrupt file on fresh storage resolves undefined without stale state", async () => {
		vi.stubEnv("KIMCHI_DISABLE_BUILTIN_PROVIDERS", "1")
		vi.stubEnv("KIMCHI_API_KEY", undefined)
		const dir = mkdtempSync(join(tmpdir(), "kimchi-auth-storage-patch-"))
		tempDirs.push(dir)
		const authPath = join(dir, "auth.json")
		const modelsPath = join(dir, "models.json")
		// auth.json is corrupt from the start; no snapshot exists anywhere.
		writeFileSync(authPath, PARTIAL)
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"kimchi-dev": {
						baseUrl: "https://example.invalid/openai/v1",
						apiKey: "$KIMCHI_API_KEY",
						api: "openai-completions",
						models: [],
					},
				},
			}),
		)
		const registry = await createRegistry(authPath, modelsPath)

		// Fresh storage, no snapshot: same undefined, no stale credential.
		await expect(registry.getApiKeyForProvider("kimchi-dev")).resolves.toBeUndefined()
	})
})
