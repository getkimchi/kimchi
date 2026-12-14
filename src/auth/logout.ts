import type { OAuthCredentials } from "@earendil-works/pi-ai/oauth"
import { revokeKimchiRefreshToken } from "../cli-auth/oauth.js"
import { clearApiKey, forgetRuntimeApiKey } from "../config.js"
import { clearExperimentalApiKey } from "../models.js"
import { clearPiAuth, collectDistinctKimchiOAuthCredentials } from "../pi-auth.js"

/**
 * Server-side confirmation state of refresh-token revocation at logout.
 *
 * - `not_required`: no saved Kimchi OAuth refresh tokens existed, so the
 *   identity provider was never contacted (API-key-only logout).
 * - `confirmed`: at least one token existed and every distinct revocation
 *   succeeded.
 * - `unconfirmed`: at least one revocation attempt (or the credential-store
 *   read needed to attempt it) failed, so the provider may still honor the
 *   refresh token. Local cleanup still ran.
 */
export type KimchiLogoutRevocation = { status: "not_required" } | { status: "confirmed" } | { status: "unconfirmed" }

export interface KimchiLogoutResult {
	/** Honest server-side revocation outcome; never carries token material. */
	revocation: KimchiLogoutRevocation
}

export interface KimchiLogoutOptions {
	/** Path to the pi auth.json credential store. */
	authPath: string
	/** Independent path to the agent-dir models.json whose experimental
	 *  provider key must be scrubbed. Never derived from `authPath`: an
	 *  explicit-dir login may resolve the auth store to a home fallback. */
	modelsPath: string
	/** Optional config.json path whose saved API key should be cleared. */
	configPath?: string
	/**
	 * Invalidates live in-process auth runtimes (model runtimes, registries)
	 * after disk cleanup, so no cached credential survives the logout.
	 */
	invalidateRuntime: () => Promise<void>
	/** Optional caller cancellation signal, forwarded to revocation requests. */
	signal?: AbortSignal
}

/** Local cleanup steps, in required execution order. */
type KimchiLogoutLocalStep =
	| "forget_runtime_api_key"
	| "clear_config_api_key"
	| "clear_auth_file"
	| "clear_experimental_models_key"
	| "invalidate_runtime"

/**
 * Fixed, secret-free failure messages per local step. Collected failures are
 * reported through these labels only: the underlying primitive's message may
 * embed filesystem paths or raw error text, and nothing in a thrown logout
 * failure may repeat credential values (see the CASA 2.2.1 constraints).
 */
const LOCAL_STEP_FAILURE_MESSAGES: Record<KimchiLogoutLocalStep, string> = {
	forget_runtime_api_key: "Forgetting the runtime-captured Kimchi API key failed",
	clear_config_api_key: "Clearing the saved Kimchi API key from the config file failed",
	clear_auth_file: "Clearing the saved Kimchi OAuth credentials from the auth file failed",
	clear_experimental_models_key: "Clearing the Kimchi API key from the models file failed",
	invalidate_runtime: "Invalidating live Kimchi auth runtimes failed",
}

/** Fixed label for the combined local+server uncertainty: appended to the
 * AggregateError's top-level message and retained as an inner entry. */
const REVOCATION_UNCONFIRMED_LABEL = "server-side revocation could not be confirmed"

/**
 * Shared transactional Kimchi logout coordinator (used by both ACP and TUI).
 *
 * Ordering (do not weaken):
 * 1. Read the distinct saved Kimchi OAuth credentials first, before any
 *    mutation — the tokens must be captured while they still exist.
 * 2. Detach local and active-process credentials in order:
 *    `forgetRuntimeApiKey()`, `clearApiKey(configPath)`,
 *    `clearPiAuth(authPath)` (which returns the credentials it actually
 *    removed under its lock), then `invalidateRuntime()`. Every step runs
 *    even if an earlier one fails; failures are collected, never skipped.
 * 3. Attempt every distinct refresh-token revocation in the union of the
 *    initial snapshot and the credentials the clear actually removed,
 *    sequentially, even if local cleanup or an earlier revocation failed.
 *    No saved refresh tokens means no provider call at all.
 * 4. After all cleanup and revocation attempts, throw one generic
 *    `AggregateError` covering the collected local/runtime failures so
 *    callers cannot report a successful local logout. Revocation failures
 *    alone never throw — they surface as `unconfirmed` in the result.
 *
 * API keys are detached on this device and forgotten by this process only;
 * they are never centrally revoked. They may be user-managed and shared
 * across devices, and there is no authorized backend revocation API for
 * them — a later explicit login or process restart with a user-supplied key
 * may authenticate again (see `forgetRuntimeApiKey`).
 *
 * The result and every thrown error are secret-free: no token values,
 * hashes, provider response bodies, or raw request errors are exposed.
 */
export async function performKimchiLogout(options: KimchiLogoutOptions): Promise<KimchiLogoutResult> {
	// Step 1 — collect first, before any mutation, so revocation still has the
	// token material after the auth file is cleared. A malformed/unreadable
	// credential store is classified as unconfirmed rather than fabricated
	// fallback revocation targets.
	let initialCredentials: OAuthCredentials[] = []
	let credentialReadFailed = false
	try {
		initialCredentials = await collectDistinctKimchiOAuthCredentials(options.authPath)
	} catch {
		credentialReadFailed = true
	}

	// Step 2 — local detachment and runtime invalidation. All steps run; local
	// errors are collected rather than skipping later cleanup. The locked clear
	// also reports the credentials it actually removed — the second half of the
	// revocation union below.
	let removedByClear: OAuthCredentials[] = []
	const localFailures: KimchiLogoutLocalStep[] = []
	const localSteps: { step: KimchiLogoutLocalStep; run: () => void | Promise<void> }[] = [
		{ step: "forget_runtime_api_key", run: () => forgetRuntimeApiKey() },
		{ step: "clear_config_api_key", run: () => clearApiKey(options.configPath) },
		{
			step: "clear_auth_file",
			run: async () => {
				removedByClear = await clearPiAuth(options.authPath)
			},
		},
		{
			step: "clear_experimental_models_key",
			run: () => clearExperimentalApiKey(options.modelsPath),
		},
		{ step: "invalidate_runtime", run: options.invalidateRuntime },
	]
	for (const { step, run } of localSteps) {
		try {
			await run()
		} catch {
			localFailures.push(step)
		}
	}

	// Union of the pre-mutation snapshot and the credentials actually removed
	// by the locked clear, deduplicated by raw refresh string (first seen wins:
	// initial order first, then genuinely newly removed entries). This closes
	// the cross-process A→B replacement race — a login that swapped the store
	// between the snapshot and the clear can no longer erase its token from
	// revocation — without moving network revocation ahead of local cleanup.
	// Bounded guarantee: a credential first written after that clear released
	// its lock is deliberately not revoked, and a process crash between the
	// local clear and the revocation below still loses the attempt; both
	// residual concerns would need a separate durable revocation design and
	// are not guaranteed by this transaction.
	const credentials: OAuthCredentials[] = []
	const seenRefreshTokens = new Set<string>()
	for (const credential of [...initialCredentials, ...removedByClear]) {
		if (seenRefreshTokens.has(credential.refresh)) continue
		seenRefreshTokens.add(credential.refresh)
		credentials.push(credential)
	}

	// Step 3 — sequential best-effort revocation of every distinct token,
	// regardless of local cleanup results. Each failure only downgrades the
	// outcome to `unconfirmed`; the token material itself is never rethrown.
	let revocationFailed = false
	for (const credential of credentials) {
		try {
			await revokeKimchiRefreshToken(credential, options.signal)
		} catch {
			revocationFailed = true
		}
	}

	// Step 4 — one generic AggregateError for local/runtime failures. Its
	// message and errors carry only fixed step labels, never credential
	// values or raw underlying error text.
	const serverSideUnconfirmed = credentialReadFailed || (credentials.length > 0 && revocationFailed)
	if (localFailures.length > 0) {
		const errors = localFailures.map((step) => new Error(LOCAL_STEP_FAILURE_MESSAGES[step]))
		// Combined failure: the server-side outcome is also unknown (the store
		// could not be read, or a revocation attempt failed), so a fixed
		// secret-free suffix is appended to the aggregate's top-level message —
		// both existing error paths (ACP error propagation and the TUI error
		// surface) carry it to the user — while the fixed inner entry is
		// retained. Never carries provider response bodies, status text, or raw
		// error text.
		if (serverSideUnconfirmed) {
			errors.push(new Error(REVOCATION_UNCONFIRMED_LABEL))
		}
		throw new AggregateError(
			errors,
			serverSideUnconfirmed
				? `Kimchi logout could not complete local credential cleanup; ${REVOCATION_UNCONFIRMED_LABEL}`
				: "Kimchi logout could not complete local credential cleanup",
		)
	}

	let revocation: KimchiLogoutRevocation
	if (serverSideUnconfirmed) {
		revocation = { status: "unconfirmed" }
	} else if (credentials.length > 0) {
		revocation = { status: "confirmed" }
	} else {
		revocation = { status: "not_required" }
	}

	return { revocation }
}
