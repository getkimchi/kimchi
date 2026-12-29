import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ReadOnlyAuthStorage } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js"
import { KIMCHI_PROVIDER_ID } from "../kimchi-provider.js"
import { readCanonicalKimchiCredential } from "./refresh-aware-credential.js"

const oauth = {
	type: "oauth",
	access: "access-token",
	refresh: "refresh-token",
	expires: 2_000_000_000_000,
}

/**
 * Dependency-upgrade contract for the canonical-only validator. Keep these
 * cases aligned with every provider shape accepted by ReadOnlyAuthStorage:
 * an upgrade that relaxes or changes its schema must update this suite, not
 * silently make ordinary runtime credentials invalid to the ACP methods.
 *
 * list() validates without resolving configured API-key values, which lets the
 * comparison cover env/command-free shapes without executing anything.
 */
describe("canonical Kimchi credential validation contract", () => {
	let dir: string
	let authPath: string

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "kimchi-canonical-auth-contract-"))
		authPath = join(dir, "auth.json")
	})

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true })
	})

	async function acceptedByCanonicalReader(): Promise<boolean> {
		try {
			await readCanonicalKimchiCredential(authPath)
			return true
		} catch {
			return false
		}
	}

	async function acceptedByUpstreamReader(): Promise<boolean> {
		try {
			await new ReadOnlyAuthStorage(authPath).list()
			return true
		} catch {
			return false
		}
	}

	it.each([
		{
			name: "API key with a literal key",
			document: { [KIMCHI_PROVIDER_ID]: { type: "api_key", key: "token" } },
			accepted: true,
		},
		{ name: "API key with no key or env", document: { [KIMCHI_PROVIDER_ID]: { type: "api_key" } }, accepted: true },
		{
			name: "API key with string env values and no key",
			document: { [KIMCHI_PROVIDER_ID]: { type: "api_key", env: { KIMCHI_API_KEY: "token" } } },
			accepted: true,
		},
		{
			name: "API key with null key",
			document: { [KIMCHI_PROVIDER_ID]: { type: "api_key", key: null } },
			accepted: false,
		},
		{
			name: "API key with non-string env value",
			document: { [KIMCHI_PROVIDER_ID]: { type: "api_key", env: { KIMCHI_API_KEY: 42 } } },
			accepted: false,
		},
		{
			name: "API key with array env",
			document: { [KIMCHI_PROVIDER_ID]: { type: "api_key", env: [] } },
			accepted: false,
		},
		{
			name: "OAuth with implementation-specific extras",
			document: { [KIMCHI_PROVIDER_ID]: { ...oauth, orgId: "org" } },
			accepted: true,
		},
		{
			name: "OAuth without refresh",
			document: { [KIMCHI_PROVIDER_ID]: { ...oauth, refresh: undefined } },
			accepted: false,
		},
		{
			name: "OAuth with non-number expiry",
			document: { [KIMCHI_PROVIDER_ID]: { ...oauth, expires: "tomorrow" } },
			accepted: false,
		},
		{
			name: "unknown provider credential type",
			document: { [KIMCHI_PROVIDER_ID]: { type: "bearer", token: "token" } },
			accepted: false,
		},
		{ name: "primitive provider entry", document: { [KIMCHI_PROVIDER_ID]: "token" }, accepted: false },
		{ name: "empty credential store", document: {}, accepted: true },
		{ name: "null top-level document", document: null, accepted: false },
		{ name: "array top-level document", document: [], accepted: false },
	])("matches the upstream reader for $name", async ({ document, accepted }) => {
		writeFileSync(authPath, JSON.stringify(document))
		await expect(acceptedByUpstreamReader()).resolves.toBe(accepted)
		await expect(acceptedByCanonicalReader()).resolves.toBe(accepted)
	})

	it("matches the upstream reader for a BOM-prefixed store", async () => {
		writeFileSync(authPath, `\uFEFF${JSON.stringify({ [KIMCHI_PROVIDER_ID]: oauth })}`)
		await expect(acceptedByUpstreamReader()).resolves.toBe(true)
		await expect(acceptedByCanonicalReader()).resolves.toBe(true)
	})

	it("matches the upstream reader for malformed JSON", async () => {
		writeFileSync(authPath, "{corrupt")
		await expect(acceptedByUpstreamReader()).resolves.toBe(false)
		await expect(acceptedByCanonicalReader()).resolves.toBe(false)
	})

	it("matches the upstream reader for a persistently empty file", async () => {
		writeFileSync(authPath, "")
		await expect(acceptedByUpstreamReader()).resolves.toBe(false)
		await expect(acceptedByCanonicalReader()).resolves.toBe(false)
	})

	it("matches the upstream reader for a missing file", async () => {
		await expect(acceptedByUpstreamReader()).resolves.toBe(true)
		await expect(acceptedByCanonicalReader()).resolves.toBe(true)
	})

	it("deliberately ignores an invalid unrelated provider without accepting schema drift", async () => {
		writeFileSync(authPath, JSON.stringify({ [KIMCHI_PROVIDER_ID]: oauth, unrelated: { type: "oauth", access: 42 } }))

		// This is the one intended departure from whole-file ReadOnlyAuthStorage.
		await expect(acceptedByUpstreamReader()).resolves.toBe(false)
		await expect(acceptedByCanonicalReader()).resolves.toBe(true)
	})
})
