import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { type CredentialStore, InMemoryModelsStore, type OAuthCredentials } from "@earendil-works/pi-ai"
import { ModelsError } from "@earendil-works/pi-ai/utils/models-error"
import { ModelRuntime, type ModelRuntimeAuthOverrides, readStoredCredential } from "@earendil-works/pi-coding-agent"
import { AuthStorage } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js"
import { effectiveStoredOAuthExpiryMs } from "../cli-auth/oauth.js"
import { KIMCHI_PROVIDER_ID } from "../kimchi-provider.js"

/** Store paths and optional persistence override for resolving the canonical Kimchi credential. */
export type RefreshAwareCredentialPaths = {
	authPath: string
	modelsPath: string
	credentials?: CredentialStore
}

/**
 * Keep aligned with DEFAULT_OAUTH_MINIMUM_VALIDITY_MS in the pinned pi-ai
 * auth/resolve module. Upstream does not export it, so all harness call sites
 * that reason about ModelRuntime's refresh window share this local value.
 */
export const KIMCHI_OAUTH_MINIMUM_VALIDITY_MS = 5 * 60_000

export type RefreshAwareAuth = Awaited<ReturnType<ModelRuntime["getAuth"]>>

type PiStoredCredential = NonNullable<ReturnType<typeof readStoredCredential>>
type StoredOAuthCredential = Extract<PiStoredCredential, { type: "oauth" }> & {
	/** Organization scope stamped by Kimchi login alongside upstream OAuth fields. */
	orgId?: string
	/** Bearer-selection flag persisted by Kimchi login/refresh (see KimchiCredentialExtras). */
	useIdToken?: boolean
}
type StoredCredential = Exclude<PiStoredCredential, { type: "oauth" }> | StoredOAuthCredential

export type RefreshAwareCredentialResolution = {
	auth: RefreshAwareAuth
	/** Canonical credential read after getAuth releases its persist-before-release lock. */
	credential: StoredCredential | undefined
	/** True only when the persisted OAuth credential changed during this resolution. */
	refreshed: boolean
	/** Previous bearer used only for in-memory/persistent rejection bookkeeping; never logged. */
	previousAccessToken?: string
}

/** In-memory correlation for a particular canonical OAuth credential version. */
export function oauthCredentialFingerprint(credential: OAuthCredentials): string {
	return fingerprint([
		credential.access,
		credential.refresh,
		credential.expires,
		credential.orgId,
		credential.tokenUrl,
		credential.clientId,
		credential.audience,
		credential.useIdToken,
	])
}

function fingerprint(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

const recentRenewals = new Map<string, string>()
const MAX_RECENT_RENEWALS = 32

function renewalKey(authPath: string, credential: OAuthCredentials): string {
	return JSON.stringify([authPath, oauthCredentialFingerprint(credential)])
}

/** Only a confirmed refresh carries the reporting identity forward to a rotated grant. */
export function oauthReportingGrant(authPath: string, credential: OAuthCredentials): string {
	return recentRenewals.get(renewalKey(authPath, credential)) ?? fingerprint(credential.refresh || credential.access)
}

function canonicalRefreshStore(paths: RefreshAwareCredentialPaths): CredentialStore {
	const store = paths.credentials ?? AuthStorage.create(paths.authPath)
	return {
		read: store.read.bind(store),
		list: store.list.bind(store),
		delete: store.delete.bind(store),
		modify: (provider, update, options) =>
			store.modify(
				provider,
				async (current) => {
					const next = await update(current)
					if (
						provider === KIMCHI_PROVIDER_ID &&
						current?.type === "oauth" &&
						next?.type === "oauth" &&
						current !== next
					) {
						// Register under the store lock, before the new credential becomes
						// visible to admission. The entry is inert unless that exact
						// credential is subsequently read from the canonical store.
						const key = renewalKey(paths.authPath, next)
						recentRenewals.set(key, oauthReportingGrant(paths.authPath, current))
						if (recentRenewals.size > MAX_RECENT_RENEWALS) {
							const oldest = recentRenewals.keys().next().value
							if (oldest !== undefined) recentRenewals.delete(oldest)
						}
					}
					return next
				},
				options,
			),
	}
}

/** Only issuer-configured credentials can use Kimchi's refresh preflight. */
export function hasStoredOAuthRefreshConfiguration(credential: StoredCredential | undefined): boolean {
	return (
		credential?.type === "oauth" &&
		typeof credential.tokenUrl === "string" &&
		credential.tokenUrl.length > 0 &&
		typeof credential.clientId === "string" &&
		credential.clientId.length > 0
	)
}

/** Exact upstream rejection emitted when an internally forced minimum is not
 * met by the refreshed token (pi-ai auth/resolve, resolveStoredOAuth).
 *
 * pi-ai and pi-coding-agent are exactly pinned to 1.6.0 and ModelsError
 * carries only its coarse `code` — there is no stable subtype or flag that
 * distinguishes this rejection — so the exact message is the only available
 * discriminator. The active-prompt legacy tests exercise this real upstream
 * error through ModelRuntime rather than a synthetic copy, keeping the matcher
 * aligned with the pinned source. */
const FORCED_REFRESH_TOO_SOON_MESSAGE = `OAuth refresh returned a token that expires too soon for ${KIMCHI_PROVIDER_ID}`

function isForcedRefreshTooSoonError(error: unknown): boolean {
	return error instanceof ModelsError && error.code === "oauth" && error.message === FORCED_REFRESH_TOO_SOON_MESSAGE
}

/**
 * Legacy recovery: credentials persisted before the shared bearer-expiry rule
 * can carry a stored response-derived schedule that outlives the selected
 * ID-token bearer actually sent to the gateway. When the stored schedule is
 * outside upstream's ordinary five-minute renewal window while the effective
 * selected-bearer expiry is inside it, an ordinary getAuth treats the
 * credential as fresh and never refreshes. Returning a one-shot minimum equal
 * to the remaining stored schedule makes upstream's expiresSoon predicate
 * refresh the legacy credential under its normal lock, coalescing, and
 * persist-before-release discipline. Every other credential shape — raw
 * access tokens, opaque bearers, already-fresh schedules, or records without
 * issuer refresh metadata — returns undefined so resolution stays ordinary.
 *
 * The minimum is fixed before the call starts, and upstream reuses that same
 * fixed minimum for its under-lock `needsRefresh` re-check (pi-ai
 * resolveStoredOAuth passes its expiresSoon predicate into
 * refreshStoredOAuthCredential). A peer that persists a corrected credential
 * while this resolution is in flight can therefore still fail that under-lock
 * check and cause one bounded redundant grant — including when the peer's
 * replacement arrives inside the ordinary five-minute window. No public
 * dynamic predicate exists and ModelRuntime accepts only a fixed minimum, so
 * re-reading the store would merely move the race; the store lock and
 * coalescing bound the redundancy to a single grant per forced resolution.
 */
function forcedLegacyRefreshMinimumMs(credential: StoredCredential | undefined): number | undefined {
	if (credential?.type !== "oauth" || !hasStoredOAuthRefreshConfiguration(credential)) return undefined
	const nowMs = Date.now()
	if (nowMs + KIMCHI_OAUTH_MINIMUM_VALIDITY_MS >= credential.expires) return undefined
	if (nowMs + KIMCHI_OAUTH_MINIMUM_VALIDITY_MS < effectiveStoredOAuthExpiryMs(credential)) return undefined
	return Math.max(1, credential.expires - nowMs + 1)
}

/**
 * Thrown when a coordinated caller refuses the durable canonical commit
 * while the credential store's refresh write was in flight. Secret-free by
 * construction: it carries a fixed message and no credential material.
 */
export class CredentialCommitRefusedError extends Error {
	constructor() {
		super("Canonical credential commit refused by a coordinated caller")
		this.name = "CredentialCommitRefusedError"
	}
}

/** Optional coordination hooks for the canonical credential resolution. */
export interface RefreshAwareCredentialHooks {
	/**
	 * Synchronous validation immediately before the canonical auth-store
	 * commit. ModelRuntime resolves OAuth refresh through the credential
	 * store's serialized `modify`, running the registered provider's token
	 * exchange inside that read-modify-write callback and persisting its
	 * result before the store lock is released. When this hook returns false
	 * after the token exchange settled, the rotated credential is discarded
	 * before the atomic write: the store callback rejects with
	 * `CredentialCommitRefusedError` and nothing is committed.
	 */
	shouldCommit?: () => boolean
}

/** Same schema as ReadOnlyAuthStorage, but deliberately scoped to Kimchi's
 * canonical entry: unrelated provider records must not block a valid login.
 * ReadOnlyAuthStorage validates the whole file and exposes no single-entry
 * hook; refresh-aware-credential.contract.test.ts pins this compatibility
 * copy against every shape accepted by the pinned upstream reader. */
function isStoredCredential(value: unknown): value is StoredCredential {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false
	const credential = value as Record<string, unknown>
	if (credential.type === "api_key") {
		const validKey = credential.key === undefined || typeof credential.key === "string"
		const validEnv =
			credential.env === undefined ||
			(typeof credential.env === "object" &&
				credential.env !== null &&
				!Array.isArray(credential.env) &&
				Object.values(credential.env).every((entry) => typeof entry === "string"))
		return validKey && validEnv
	}
	return (
		credential.type === "oauth" &&
		typeof credential.access === "string" &&
		typeof credential.refresh === "string" &&
		typeof credential.expires === "number" &&
		Number.isFinite(credential.expires)
	)
}

/**
 * Read and validate the canonical credential without resolving provider fallbacks.
 * A missing store or missing entry returns undefined; malformed JSON, schema
 * mismatches, and I/O failures reject so ACP callers can distinguish repairable
 * store damage from an ordinary signed-out state. Match AuthStorage's bounded
 * torn-read tolerance so an overlapping truncate-then-write refresh does not
 * look like persistent corruption. If the content remains empty or malformed
 * after all retries, it is store damage rather than a signed-out empty store.
 * Validation never retries: only JSON parse failures can heal when a writer
 * finishes. Exported errors are fixed and secret-free, with no raw cause.
 */
export async function readCanonicalKimchiCredential(authPath: string): Promise<StoredCredential | undefined> {
	for (let attempt = 0; ; attempt++) {
		let content: string
		try {
			content = readFileSync(authPath, "utf8")
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
			throw new Error("Failed to read auth.json")
		}

		let parsed: unknown
		try {
			parsed = JSON.parse(content.startsWith("\uFEFF") ? content.slice(1) : content)
		} catch {
			if (attempt >= 3) throw new Error("Invalid auth.json: malformed JSON")
			await sleep(10)
			continue
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new Error("Invalid auth.json: expected an object")
		}
		const credential = (parsed as Record<string, unknown>)[KIMCHI_PROVIDER_ID]
		if (credential === undefined) return undefined
		if (!isStoredCredential(credential)) {
			throw new Error(`Invalid auth.json credential for provider "${KIMCHI_PROVIDER_ID}"`)
		}
		return credential
	}
}

function readCanonicalCredential(authPath: string): StoredCredential | undefined {
	try {
		return readStoredCredential(KIMCHI_PROVIDER_ID, authPath)
	} catch (error) {
		throw new ModelsError("auth", `Credential store read failed for ${KIMCHI_PROVIDER_ID}`, { cause: error })
	}
}

/**
 * Resolve the canonical Kimchi credential through the same lazy-refresh path
 * used for model requests. The caller supplies the production Kimchi OAuth
 * registration (or a test equivalent); ModelRuntime owns the five-minute
 * refresh window, operation coalescing, store lock, and persist-before-release
 * discipline.
 *
 * Provider registration queues asynchronous availability/catalog refreshes.
 * This temporary runtime needs the provider configuration in models.json, but
 * not the persistent dynamic model catalog. Keep that unrelated cache in
 * memory so callers do not have to wait for background model-store locks after
 * credential resolution settles. Authentication still uses the supplied
 * credential store or the file-backed auth path.
 */
type RegisterProviderConfig = Parameters<ModelRuntime["registerProvider"]>[1]
type RegisteredOAuthConfig = NonNullable<RegisterProviderConfig["oauth"]>

/**
 * The canonical commit seam. ModelRuntime resolves OAuth refresh through the
 * credential store's serialized `modify`, calling the registered provider's
 * token exchange inside the store's read-modify-write callback and
 * persisting its result before the lock is released. This
 * `registerProvider` → `refreshToken` → `credentials.modify` seam was
 * verified against Pi 1.6.0 (both pi-ai and pi-coding-agent are exactly
 * pinned to that version) and is guarded by the real-upstream
 * commit-refusal regression test: if a future upgrade moves the refresh
 * write outside the store's serialized callback, that test fails instead of
 * silently letting an unguarded commit through. No public upstream hook
 * exists for refusing the commit, so wrapping the OAuth configuration
 * registered through `installOAuth` is how a coordinated caller refuses
 * synchronously immediately before that atomic write — right after the
 * token exchange settled — without re-implementing any of upstream's
 * refresh, locking, or persistence logic: on refusal the wrapped exchange
 * throws, so the store's callback rejects and no write happens. Only the
 * temporary runtime created here is patched, and only the registrations
 * installed through `installOAuth` are wrapped; uncoordinated callers pass
 * no hook and keep the historical behavior.
 */
function installCanonicalCommitGuard(runtime: ModelRuntime, shouldCommit: () => boolean): void {
	const register = runtime.registerProvider.bind(runtime)
	const guardedRegister: typeof runtime.registerProvider = (providerId, config) => {
		const oauth = config?.oauth
		if (!oauth) return register(providerId, config)
		const refreshToken = oauth.refreshToken.bind(oauth)
		const guardedOAuth: RegisteredOAuthConfig = {
			...oauth,
			refreshToken: async (...args: Parameters<RegisteredOAuthConfig["refreshToken"]>) => {
				const refreshed = await refreshToken(...args)
				// Synchronous revalidation at the commit boundary: the store commits
				// the returned credential immediately after this resolves.
				if (!shouldCommit()) throw new CredentialCommitRefusedError()
				return refreshed
			},
		}
		register(providerId, { ...config, oauth: guardedOAuth })
	}
	runtime.registerProvider = guardedRegister
}

export async function resolveRefreshAwareKimchiAuth(
	paths: RefreshAwareCredentialPaths,
	installOAuth: (runtime: ModelRuntime, owner?: object) => void,
	owner?: object,
	getAuthOverrides?: ModelRuntimeAuthOverrides,
	hooks: RefreshAwareCredentialHooks = {},
): Promise<RefreshAwareCredentialResolution> {
	try {
		const modelRuntime = await ModelRuntime.create({
			authPath: paths.authPath,
			modelsPath: paths.modelsPath,
			modelsStore: new InMemoryModelsStore(),
			// A credential probe must always use the selected store, including an explicit ACP export path.
			credentials: canonicalRefreshStore(paths),
			refreshOnCreate: false,
		})
		if (hooks.shouldCommit) installCanonicalCommitGuard(modelRuntime, hooks.shouldCommit)
		installOAuth(modelRuntime, owner)
		const before = readCanonicalCredential(paths.authPath)
		// A caller-forced minimum (exact rejected access token) wins; otherwise
		// the legacy re-derivation above supplies a one-shot minimum when the
		// stored schedule outlives the selected bearer. Either way a forced
		// minimum only applies when it is non-undefined.
		const forcedMinimumMs = getAuthOverrides?.minOAuthValidityMs ?? forcedLegacyRefreshMinimumMs(before)
		let auth: RefreshAwareAuth
		try {
			if (getAuthOverrides) {
				auth = await modelRuntime.getAuth(KIMCHI_PROVIDER_ID, getAuthOverrides)
			} else if (forcedMinimumMs === undefined) {
				auth = await modelRuntime.getAuth(KIMCHI_PROVIDER_ID)
			} else {
				auth = await modelRuntime.getAuth(KIMCHI_PROVIDER_ID, { minOAuthValidityMs: forcedMinimumMs })
			}
		} catch (error) {
			// Upstream applies the forced minimum after the refresh too and
			// rejects a valid shorter replacement. That refresh is already
			// durable, so re-resolve once without the temporary minimum. A
			// replacement still inside the ordinary five-minute window makes that
			// ordinary re-resolution issue one additional grant before accepting
			// it; one outside the window is accepted with no second grant. Either
			// way, the short-lived-credential handoff is registered only after this
			// resolver returns, so it cannot suppress either grant. This applies
			// to caller-forced rejection refreshes as well: the rejected grant is
			// retired either way and the durable replacement should be accepted.
			// No other error — invalid grants, transient failures, store errors —
			// is caught or remapped here.
			if (forcedMinimumMs === undefined || !isForcedRefreshTooSoonError(error)) throw error
			auth = await modelRuntime.getAuth(KIMCHI_PROVIDER_ID)
		}
		const after = readCanonicalCredential(paths.authPath)
		const refreshed =
			before?.type === "oauth" &&
			after?.type === "oauth" &&
			(before.access !== after.access || before.refresh !== after.refresh || before.expires !== after.expires)
		return {
			auth,
			credential: after,
			refreshed,
			previousAccessToken: refreshed && before?.type === "oauth" ? before.access : undefined,
		}
	} catch (error) {
		// Token refresh failures are logged with typed categories at the OAuth boundary.
		// Every other failure belongs to local credential-store/runtime access.
		if (!(error instanceof ModelsError && error.code === "oauth")) {
			console.error({ event: "kimchi.oauth.refresh", outcome: "store_failed" })
		}
		throw error
	}
}
