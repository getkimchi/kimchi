import { ModelsError } from "@earendil-works/pi-ai/utils/models-error"
import type { ModelRuntime } from "@earendil-works/pi-coding-agent"
import { readStoredCredential } from "@earendil-works/pi-coding-agent"
import { effectiveStoredOAuthExpiryMs, isInvalidGrantError } from "../cli-auth/oauth.js"
import { clearRefreshedCredentialStale, isCredentialKeyRejected } from "../credential-staleness.js"
import { CODEX_PROVIDER_ID, isKimchiProvider, KIMCHI_PROVIDER_ID } from "../kimchi-provider.js"
import { syncOAuthCredentialToKimchiProviders } from "../pi-auth.js"
import {
	CredentialCommitRefusedError,
	hasStoredOAuthRefreshConfiguration,
	KIMCHI_OAUTH_MINIMUM_VALIDITY_MS,
	type RefreshAwareCredentialPaths,
	type RefreshAwareCredentialResolution,
	resolveRefreshAwareKimchiAuth,
} from "./refresh-aware-credential.js"
import { rememberPreparedOAuthCredential } from "./short-lived-credential-handoff.js"

/**
 * True when the error chain contains the coordinated commit-refusal sentinel.
 * The refusal is thrown inside the credential store's refresh callback, so it
 * may surface wrapped in upstream `ModelsError` instances.
 */
function isCredentialCommitRefusal(error: unknown): boolean {
	let current: unknown = error
	while (current instanceof Error) {
		if (current instanceof CredentialCommitRefusedError) return true
		current = (current as Error & { cause?: unknown }).cause
	}
	return false
}

/**
 * Narrow coordination hooks for callers that gate this preparation behind
 * their own credential-mutation serialization (ACP's auth gate). Both are
 * optional: uncoordinated surfaces (TUI) pass nothing and keep the
 * historical behavior.
 */
export interface ActivePromptPreparationHooks {
	/**
	 * Synchronous validation at each durable-write boundary (the canonical
	 * refresh and every fan-out write). Returning false aborts the preparation
	 * before that write — used when the prompt was cancelled or its session's
	 * credential epoch went stale while the preparation was queued or running.
	 */
	shouldContinue?: () => boolean
	/**
	 * Invoked at most once, after the first durable credential write completed
	 * (a persisted canonical rotation or a successful fan-out), so the caller
	 * can advance its credential epoch and re-stamp live runtimes with the
	 * same per-success semantics as a login. A no-op cache hit never reports
	 * a mutation.
	 */
	onDurableCredentialMutation?: () => void
}

export type ActivePromptPreparationStatus =
	| "ready"
	| "oauth_revoked"
	| "oauth_refresh_failed"
	| "credential_sync_failed"
	/** Durable work was refused by `shouldContinue` before a write boundary. */
	| "preparation_aborted"

/**
 * Refresh canonical Kimchi OAuth state before an active TUI/ACP user prompt.
 *
 * ModelRuntime keeps ownership of the five-minute window, locking, coalescing,
 * and persist-before-use. The fan-out is necessary because prompt requests
 * resolve their concrete kimchi-dev/* provider while auth_status and other
 * shared-store readers use the canonical kimchi-dev entry. Refreshing only
 * the concrete entry leaves the other entries presenting the retired grant.
 *
 * Transient canonical-preflight failures require a retry; falling through to
 * an active-provider-only rotation could retire the grant still held by the
 * canonical entry. They are not proof of rejection and must not mark credentials
 * stale. A definitive invalid_grant returns oauth_revoked for the surface's
 * existing sign-in handling. After a durable canonical rotation, failed fan-out
 * instead returns credential_sync_failed: submitting with an active provider's
 * retired grant could turn a local store failure into invalid_grant. The next
 * prompt retries synchronization, including creating a missing active entry.
 */
export async function prepareActivePromptKimchiCredential(
	paths: RefreshAwareCredentialPaths,
	installOAuth: (runtime: ModelRuntime, owner?: object) => void,
	activeProviderId = KIMCHI_PROVIDER_ID,
	owner?: object,
	hooks: ActivePromptPreparationHooks = {},
): Promise<ActivePromptPreparationStatus> {
	// Pre-write validation at every durable boundary, plus one-shot reporting
	// of the first completed durable write. Both stay inert without hooks.
	const mayWriteDurableCredentials = (): boolean => hooks.shouldContinue?.() ?? true
	let reportedDurableMutation = false
	const reportDurableCredentialMutation = (): void => {
		if (reportedDurableMutation) return
		reportedDurableMutation = true
		hooks.onDurableCredentialMutation?.()
	}
	// Codex keeps ChatGPT's provider credential separate, but its additional
	// gateway bearer is the canonical Kimchi OAuth credential. Refresh only
	// canonical state for these prompts: never fan Kimchi auth into the Codex
	// provider entry, where stock Codex OAuth expects ChatGPT credentials.
	const codexUsesCanonicalCredential = activeProviderId === CODEX_PROVIDER_ID
	if (activeProviderId !== undefined && !isKimchiProvider(activeProviderId) && !codexUsesCanonicalCredential)
		return "ready"
	if (codexUsesCanonicalCredential) activeProviderId = KIMCHI_PROVIDER_ID
	try {
		const storedCredential = readStoredCredential(KIMCHI_PROVIDER_ID, paths.authPath)
		if (storedCredential?.type !== "oauth") return "ready"
		// Missing issuer metadata is not proof of revocation. Preserve existing
		// request-time handling for externally-created or legacy OAuth entries.
		// Freshness follows the bearer actually sent to the gateway, so a legacy
		// ID-token bearer that expired while its stored response-derived schedule
		// is still fresh no longer skips resolution (opaque/raw credentials and
		// records without refresh metadata keep the previous outcome).
		if (
			Date.now() + KIMCHI_OAUTH_MINIMUM_VALIDITY_MS >= effectiveStoredOAuthExpiryMs(storedCredential) &&
			!hasStoredOAuthRefreshConfiguration(storedCredential)
		) {
			return "ready"
		}
		// An HTML 401 can arrive for a token that is still well outside the
		// proactive refresh window. Only the exact rejected access-token
		// fingerprint may force a rotation; provider-wide stale state or an
		// unrelated key must not retire the current grant.
		const storedTokenRejected = isCredentialKeyRejected(storedCredential.access, KIMCHI_PROVIDER_ID)
		const remainingLifetimeMs = storedCredential.expires - Date.now()
		// Inside the five-minute window the resolver already refreshes, so no
		// override is passed and refresh/error behavior stays unchanged. Outside
		// it, force exactly one refresh by requiring one millisecond more than
		// the remaining lifetime. The value must stay finite: the resolver
		// applies the explicit minimum to the refreshed token too, and Infinity
		// would fail every replacement.
		const forceRejectedTokenRefresh =
			storedTokenRejected &&
			Number.isFinite(remainingLifetimeMs) &&
			remainingLifetimeMs > KIMCHI_OAUTH_MINIMUM_VALIDITY_MS
		const getAuthOverrides = forceRejectedTokenRefresh ? { minOAuthValidityMs: remainingLifetimeMs + 1 } : undefined
		const activeCredentialBeforeCanonical =
			activeProviderId === KIMCHI_PROVIDER_ID ? undefined : readStoredCredential(activeProviderId, paths.authPath)
		// The active sub-provider may hold the very same canonical grant,
		// including the exact rejected access token. That shared entry is not an
		// independent credential: a far-future expiry copied from the canonical
		// entry must not mask the rejection that both providers share.
		const activeSharesRejectedStoredToken =
			storedTokenRejected &&
			activeCredentialBeforeCanonical?.type === "oauth" &&
			activeCredentialBeforeCanonical.access === storedCredential.access
		// Pre-write boundary for the canonical refresh: a caller whose prompt was
		// cancelled or whose session went stale while queued must not rotate or
		// fan out credentials at all.
		if (!mayWriteDurableCredentials()) return "preparation_aborted"
		let resolution: RefreshAwareCredentialResolution | undefined
		try {
			// The commit guard runs synchronously immediately before ModelRuntime's
			// canonical persist-before-use write: a cancellation (or staleness)
			// that lands while the refresh token exchange is in flight discards the
			// rotated credential without committing it to the credential store.
			resolution = await resolveRefreshAwareKimchiAuth(paths, installOAuth, owner, getAuthOverrides, {
				shouldCommit: mayWriteDurableCredentials,
			})
		} catch (error) {
			// A refusal at the commit boundary is a coordinated abort, not a
			// refresh failure: exit without any durable write, even when an
			// independently usable active provider would otherwise mask the error.
			if (isCredentialCommitRefusal(error)) return "preparation_aborted"
			// An inaccessible canonical grant must not block an independently
			// authenticated active provider that needs no refresh itself.
			if (
				activeCredentialBeforeCanonical?.type === "api_key" ||
				(activeCredentialBeforeCanonical?.type === "oauth" &&
					!activeSharesRejectedStoredToken &&
					Date.now() + KIMCHI_OAUTH_MINIMUM_VALIDITY_MS < effectiveStoredOAuthExpiryMs(activeCredentialBeforeCanonical))
			) {
				resolution = undefined
			} else {
				throw error
			}
		}
		if (resolution === undefined) return "ready"
		// The canonical rotation, if any, is already durable once the resolution
		// settles: report it before the fan-out so an aborted fan-out still lets
		// the caller advance its credential epoch for the persisted replacement.
		if (resolution.refreshed) reportDurableCredentialMutation()
		const credential = readStoredCredential(KIMCHI_PROVIDER_ID, paths.authPath)
		if (credential?.type !== "oauth" || !resolution.auth?.auth.apiKey) return "ready"
		const activeCredential =
			activeProviderId === KIMCHI_PROVIDER_ID ? undefined : readStoredCredential(activeProviderId, paths.authPath)
		// A coalesced peer may have persisted the canonical replacement after
		// this call started but before its own fan-out finished. Close that gap
		// without another grant. Never replace a fresh, distinct active entry.
		// Freshness follows the selected bearer actually sent to the gateway, so
		// a legacy entry whose stored response-derived schedule outlives an
		// expired ID-token bearer counts as stale and receives the replacement.
		const staleActiveCredential =
			activeCredential?.type === "oauth" &&
			(activeCredential.access !== credential.access ||
				activeCredential.refresh !== credential.refresh ||
				activeCredential.expires !== credential.expires) &&
			Date.now() + KIMCHI_OAUTH_MINIMUM_VALIDITY_MS >= effectiveStoredOAuthExpiryMs(activeCredential)
		// Recovery must also create a child entry removed by an earlier failed
		// fan-out. An api_key child is not missing and must retain its identity.
		const synchronizationNeeded =
			resolution.refreshed ||
			staleActiveCredential ||
			(activeProviderId !== KIMCHI_PROVIDER_ID && activeCredential === undefined)
		if (Date.now() + KIMCHI_OAUTH_MINIMUM_VALIDITY_MS >= credential.expires) {
			rememberPreparedOAuthCredential(paths.authPath, credential, owner)
		}
		if (!synchronizationNeeded) return "ready"
		// Canonical rotation must not replace an independent active identity.
		// Missing or stale active entries still receive the replacement. Sharing
		// is revalidated against the post-resolution entry: the pre-resolution
		// observation above stays valid for the error fallback, but a distinct
		// independent OAuth credential installed while the canonical refresh was
		// in flight must remain protected instead of being overwritten by the
		// rotation of a token it no longer shares.
		const activeStillSharesRejectedStoredToken =
			storedTokenRejected && activeCredential?.type === "oauth" && activeCredential.access === storedCredential.access
		const protectedProviderId =
			activeProviderId !== KIMCHI_PROVIDER_ID &&
			activeCredential !== undefined &&
			!staleActiveCredential &&
			!activeStillSharesRejectedStoredToken
				? activeProviderId
				: undefined
		// Pre-write boundary for the fan-out: the same validation as above, at the
		// actual durable write rather than only before the preparation started.
		if (!mayWriteDurableCredentials()) return "preparation_aborted"
		try {
			await syncOAuthCredentialToKimchiProviders(
				paths.authPath,
				paths.modelsPath,
				{ ...credential },
				protectedProviderId,
			)
		} catch {
			// Canonical refresh is already durable. A sub-provider left with the
			// retired grant must not consume it because a store write was transient.
			console.error({ event: "kimchi.oauth.refresh", outcome: "sync_retry" })
			if (!mayWriteDurableCredentials()) return "preparation_aborted"
			try {
				await syncOAuthCredentialToKimchiProviders(
					paths.authPath,
					paths.modelsPath,
					{ ...credential },
					protectedProviderId,
				)
			} catch (error) {
				const errorType = error instanceof Error ? error.name : typeof error
				console.error({ event: "kimchi.oauth.refresh", outcome: "sync_failed", errorType })
				return "credential_sync_failed"
			}
		}
		// A successful fan-out is itself a durable credential mutation (it may
		// be the only one, when a coalesced peer persisted the canonical entry).
		reportDurableCredentialMutation()
		if (resolution.refreshed) {
			clearRefreshedCredentialStale(resolution.previousAccessToken, resolution.auth.auth.apiKey, KIMCHI_PROVIDER_ID)
		}
		if (Date.now() + KIMCHI_OAUTH_MINIMUM_VALIDITY_MS >= credential.expires) {
			rememberPreparedOAuthCredential(paths.authPath, credential, owner)
		}
		return "ready"
	} catch (error) {
		const errorType = error instanceof Error ? error.name : typeof error
		if (error instanceof ModelsError && error.code === "oauth" && isInvalidGrantError(error.cause)) {
			console.error({ event: "kimchi.oauth.refresh", outcome: "grant_rejected", errorType })
			return "oauth_revoked"
		}
		// Error text and stacks can contain provider-supplied credential material.
		// Log only the category so unexpected failures remain diagnosable safely.
		console.error({ event: "kimchi.oauth.refresh", outcome: "preflight_failed", errorType })
		// Do not let the original prompt refresh only its active provider. A
		// retry can safely synchronize the canonical replacement on success.
		return "oauth_refresh_failed"
	}
}
