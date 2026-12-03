import { randomUUID } from "node:crypto"
import {
	chmodSync,
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { OAuthCredentials } from "@earendil-works/pi-ai/oauth"
import { lock } from "proper-lockfile"
import { isKimchiProvider, KIMCHI_PROVIDER_ID } from "./kimchi-provider.js"

/**
 * Fixed, secret-free error for an auth.json document that is not a JSON
 * object: a parse failure (truncated/garbage content) or a null, array,
 * string, number, or boolean top-level value. Malformed stores must fail
 * closed — spreading such a primitive (`{ ...null }`) would silently produce
 * an empty store and mask the corruption behind a successful write.
 */
export const AUTH_STORE_MALFORMED_MESSAGE = "Kimchi auth store is malformed"

/**
 * Parse auth.json and validate it is a non-null, non-array object before any
 * enumeration or spread. Shared by every auth read/write path in this module
 * so malformed primitives can never fan out into credentials or survive a
 * rewrite as a silent empty store. Throws a fixed
 * `Kimchi auth store is malformed` Error (no file content, paths, or raw
 * parse text) and never mutates the file.
 */
function readAuthStoreOrThrow(authPath: string): Record<string, unknown> {
	let parsed: unknown
	try {
		parsed = JSON.parse(readFileSync(authPath, "utf-8"))
	} catch {
		throw new Error(AUTH_STORE_MALFORMED_MESSAGE)
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(AUTH_STORE_MALFORMED_MESSAGE)
	}
	return parsed as Record<string, unknown>
}

/**
 * chmod only when the mode is wrong. An unconditional chmod bumps auth.json's
 * ctime on every startup and, since the file is shared, forces every other
 * session's lock-free reader to reload.
 */
function ensureAuthFileMode(authPath: string): void {
	if ((statSync(authPath).mode & 0o777) !== 0o600) chmodSync(authPath, 0o600)
}

/**
 * Atomically write `content` to `path` (same-dir tmp, fsync, rename).
 * Readers are lock-free while writers only lock against writers, so a plain
 * truncate-then-write lets a reader observe a partial file; with rename they
 * only ever see the old or the new complete document.
 */
function writeFileAtomicSync(path: string, content: string, mode: number): void {
	// Resolve a symlinked auth.json so tmp+rename land beside the real file
	// and the link survives (a bare rename over the link would replace it with
	// a regular file).
	const target = existsSync(path) ? realpathSync(path) : path
	const tmp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`)
	try {
		const fd = openSync(tmp, "w", mode)
		try {
			writeFileSync(fd, content, { encoding: "utf-8" })
			fsyncSync(fd)
		} finally {
			closeSync(fd)
		}
		renameSync(tmp, target)
	} catch (error) {
		rmSync(tmp, { force: true })
		throw error
	}
}

/** Remove all Kimchi credentials from auth.json — kimchi-dev, kimchi-dev/*, kimchi-experimental. */
export async function clearPiAuth(authPath: string): Promise<void> {
	await syncPiAuth(authPath, "", "")
}

/**
 * Credential identity for the guarded fan-out: a credential is "the same"
 * when its access token, refresh token, and expiry match. Unrelated metadata
 * (region, issuer fields, key ordering) is ignored, matching the existing
 * definition of a refreshed credential.
 */
function isExpectedCanonical(current: unknown, expected: Record<string, unknown>): boolean {
	if (typeof current !== "object" || current === null) return false
	const record = current as Record<string, unknown>
	return record.access === expected.access && record.refresh === expected.refresh && record.expires === expected.expires
}

/**
 * Collect the distinct saved Kimchi OAuth credentials in auth.json for
 * best-effort refresh-token revocation at logout.
 *
 * Read-only: reuses the auth-file reader/lock conventions and the Kimchi
 * fan-out provider matching used by clearPiAuth/syncPiAuth, but never clears
 * or rewrites the file. Returns only OAuth records with a non-empty string
 * `refresh`; API-key records and non-Kimchi providers are excluded. Fan-out
 * entries share one refresh token, so they are deduplicated by that
 * in-memory string and the first full credential is retained so its
 * regional/token-flow extras stay available. Returned token material is
 * never logged, hashed, or persisted by this function.
 */
export async function collectDistinctKimchiOAuthCredentials(authPath: string): Promise<OAuthCredentials[]> {
	if (!existsSync(authPath)) return []
	const release = await lock(authPath, { realpath: false, retries: 10 })
	try {
		const credentials = readAuthStoreOrThrow(authPath)
		const collected: OAuthCredentials[] = []
		const seenRefreshTokens = new Set<string>()
		for (const [providerId, credential] of Object.entries(credentials)) {
			if (!isKimchiProvider(providerId)) continue
			if (typeof credential !== "object" || credential === null) continue
			if ((credential as { type?: unknown }).type !== "oauth") continue
			const refresh = (credential as { refresh?: unknown }).refresh
			if (typeof refresh !== "string" || refresh.trim() === "") continue
			if (seenRefreshTokens.has(refresh)) continue
			seenRefreshTokens.add(refresh)
			collected.push(credential as OAuthCredentials)
		}
		return collected
	} finally {
		await release()
	}
}

/**
 * Fan an OAuth credential out to every Kimchi-managed provider in models.json
 * (kimchi-dev + kimchi-dev/* sub-providers), mirroring how syncPiAuth fans out
 * API keys: sub-providers resolve auth per provider id, so each needs an
 * auth.json entry. An optional protected active provider retains its existing
 * OAuth or API-key identity while the other providers receive the rotation.
 *
 * Rotation safety: every fanned-out entry shares one refresh token. This is
 * only safe while the Kimchi Auth0 app does NOT rotate refresh tokens —
 * Auth0 rotation makes a refresh token single-use, and sibling entries
 * refreshing with the same token would kill each other (and trip reuse
 * detection). Step-1 registration must keep rotation OFF. When Auth0 rotation
 * is eventually wanted, replace fan-out with a single-entry credential +
 * parent-lookup resolution.
 *
 * Guarded fan-out: a caller that resolved a credential through a refresh can
 * pass that post-refresh snapshot as `options.expectedCanonical`. The snapshot
 * is re-checked against the canonical kimchi-dev entry inside the same lock
 * used for the write, so a superseding login or logout that landed in between
 * wins and the stale snapshot is not resurrected over concrete entries.
 */
export async function syncOAuthCredentialToKimchiProviders(
	authPath: string,
	modelsPath: string,
	credential: Record<string, unknown>,
	protectedProviderId?: string,
	options?: { expectedCanonical?: Record<string, unknown> },
): Promise<void> {
	mkdirSync(dirname(authPath), { recursive: true, mode: 0o700 })
	const release = await lock(authPath, { realpath: false, retries: 10 })
	try {
		const authExists = existsSync(authPath)
		const credentials = authExists ? readAuthStoreOrThrow(authPath) : {}
		// Guarded callers (auth status) pass the post-refresh canonical snapshot
		// they expect to still own the store. Inside this same critical section,
		// a missing or different canonical means a newer login or a logout owns
		// auth.json now: the stale snapshot loses, and no fan-out write happens.
		// Returning here (before the models.json read) also means a losing guard
		// never trips over a malformed models.json or other storage errors.
		if (
			options?.expectedCanonical &&
			!isExpectedCanonical(credentials[KIMCHI_PROVIDER_ID], options.expectedCanonical)
		) {
			return
		}
		const nextCredentials = { ...credentials }

		const models = existsSync(modelsPath)
			? (JSON.parse(readFileSync(modelsPath, "utf-8")) as { providers?: Record<string, unknown> })
			: { providers: {} }
		const kimchiProviderIds = new Set([
			KIMCHI_PROVIDER_ID,
			...Object.keys(models.providers ?? {}).filter(isKimchiProvider),
		])

		for (const providerId of kimchiProviderIds) {
			if (providerId !== protectedProviderId) nextCredentials[providerId] = credential
		}

		if (authExists && isDeepStrictEqual(credentials, nextCredentials)) {
			ensureAuthFileMode(authPath)
			return
		}

		writeFileAtomicSync(authPath, `${JSON.stringify(nextCredentials, null, 2)}\n`, 0o600)
		ensureAuthFileMode(authPath)
	} finally {
		await release()
	}
}

export async function syncPiAuth(authPath: string, modelsPath: string, apiKey: string): Promise<void> {
	mkdirSync(dirname(authPath), { recursive: true, mode: 0o700 })
	const release = await lock(authPath, { realpath: false, retries: 10 })
	try {
		const authExists = existsSync(authPath)
		if (!apiKey && !authExists) return

		const credentials = authExists ? readAuthStoreOrThrow(authPath) : {}
		const nextCredentials = { ...credentials }
		for (const providerId of Object.keys(nextCredentials)) {
			if (isKimchiProvider(providerId)) delete nextCredentials[providerId]
		}

		if (apiKey) {
			if (!existsSync(modelsPath)) {
				throw new Error(`Models configuration is missing at ${modelsPath}`)
			}
			const models = JSON.parse(readFileSync(modelsPath, "utf-8")) as {
				providers?: Record<string, unknown>
			}
			for (const providerId of Object.keys(models.providers ?? {}).filter(isKimchiProvider)) {
				nextCredentials[providerId] = { type: "api_key", key: apiKey }
			}
		}

		if (authExists && isDeepStrictEqual(credentials, nextCredentials)) {
			ensureAuthFileMode(authPath)
			return
		}

		writeFileAtomicSync(authPath, `${JSON.stringify(nextCredentials, null, 2)}\n`, 0o600)
		ensureAuthFileMode(authPath)
	} finally {
		await release()
	}
}
