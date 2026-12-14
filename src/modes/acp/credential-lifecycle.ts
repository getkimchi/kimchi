// Owner of the ACP credential lifecycle: the FIFO mutation gate, the
// credential epoch, and the login/logout session sweeps. The server
// (`server.ts`) constructs one instance over its live session map and
// delegates through thin wrappers; nothing else coordinates credential
// mutation ordering.

import { RequestError } from "@agentclientprotocol/sdk/unstable"
import { removeKimchiRuntimeApiKeys } from "../../environment-models.js"
import { cancelPendingPrompts, type SessionRecord } from "./session-record.js"

export const AUTH_REQUIRED_HINT = "Call session/authenticate to log in, then retry."

/** A credential mutation completed after the requesting session/request captured its
 * credential epoch: the runtime's auth snapshot is pre-mutation and must never be used,
 * so the request rejects through the auth-required path (-32000) and the client
 * re-authenticates / retries. */
export function sessionCredentialEpochStaleError(): RequestError {
	return RequestError.authRequired({ kind: "auth" }, `credentials changed: auth required. ${AUTH_REQUIRED_HINT}`)
}

/** Result of {@link AcpCredentialLifecycle.recoverStaleSession}: the epoch the
 * session's record is stamped with afterwards, and whether its runtime resolved
 * usable configured auth. */
export interface RecoveredStaleSession {
	epoch: number
	usable: boolean
}

/**
 * Single owner of the credential-mutation gate and epoch sweeps.
 *
 * The gate tail guarantees only one durable credential mutation (browser
 * login persistence, settled-SSO, an active prompt's refresh or fan-out,
 * logout) executes at a time, so their durable writes never interleave. The
 * epoch stamps each live session's runtime auth snapshot; a session whose
 * stamp no longer matches the published epoch is stale and rejects through
 * the auth-required path instead of submitting provider work.
 */
export class AcpCredentialLifecycle {
	/**
	 * FIFO tail of in-flight credential mutations: only one durable tail
	 * executes at a time; always re-armed with callbacks absorbed so one
	 * failure cannot wedge a later login/logout or the shutdown join.
	 */
	private authGateTail: Promise<void> = Promise.resolve()
	/**
	 * Monotonic credential generation: incremented after each completed
	 * mutation; sessions compare their captured stamp against it to detect a
	 * stale pre-mutation snapshot.
	 */
	private credentialEpoch = 0

	/**
	 * @param sessions live view of the host's session records. The logout
	 * sweeps iterate it fresh per pass (not a snapshot), so map mutations
	 * during a sweep are observed; the login sweep snapshots it once up
	 * front, matching the original server behavior.
	 */
	constructor(private readonly sessions: () => Iterable<SessionRecord>) {}

	/** Currently published credential epoch. */
	get epoch(): number {
		return this.credentialEpoch
	}

	/** True when the record's runtime auth snapshot predates the current epoch. */
	isStale(record: SessionRecord): boolean {
		return record.credentialEpoch !== this.credentialEpoch
	}

	/**
	 * Run `fn` as the next credential mutation, strictly FIFO with every other
	 * gated mutation: the returned promise settles with `fn`'s value/error,
	 * while `authGateTail` is always re-armed to a callback-absorbed promise so
	 * one failing mutation can never wedge a later login/logout (or the
	 * shutdown join). Only durable credential-mutation tails may enter here;
	 * browser waits and session lifetimes stay outside the gate.
	 */
	withGate<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.authGateTail.then(fn)
		this.authGateTail = run.then(
			() => undefined,
			() => undefined,
		)
		return run
	}

	/**
	 * Wait for every currently queued credential mutation to settle. The tail
	 * absorbs gate errors by construction, so this never rejects.
	 */
	join(): Promise<void> {
		return this.authGateTail
	}

	/**
	 * Complete a credential mutation: refresh every live session's ModelRuntime
	 * snapshot without network, stamp the sessions whose refresh SUCCEEDED with
	 * the next credential epoch, then publish the epoch. Sessions whose refresh
	 * failed keep their old stamp, so they stay stale and their prompt preflight
	 * rejects with auth-required instead of submitting provider work with the
	 * pre-mutation credential. Sessions created while the mutation ran are not
	 * in `sessions` yet and are stamped stale by construction.
	 */
	async stampAfterMutation(): Promise<void> {
		const nextEpoch = this.credentialEpoch + 1
		await Promise.all(
			[...this.sessions()].map((record) =>
				record.session.modelRuntime.refresh({ allowNetwork: false }).then(
					() => {
						record.credentialEpoch = nextEpoch
					},
					() => {
						// A failing refresh must not fail the login; the session stays stamped
						// stale (see above).
					},
				),
			),
		)
		this.credentialEpoch = nextEpoch
	}

	/**
	 * Recover one session whose creation/load window straddled a credential
	 * mutation: the host captured the epoch before its factory/loader ran and
	 * calls this from inside `withGate`, so the published epoch is stable for the
	 * whole call. This is NOT a credential mutation: it never increments the
	 * epoch and never refreshes other sessions.
	 *
	 * - Fast path: the epoch is unchanged, so the runtime's snapshot is current —
	 *   return without touching the runtime (no overlay removal, no refresh).
	 * - Otherwise sequentially detach the runtime's Kimchi API-key overlays and
	 *   refresh it exactly once without network, mirroring the logout sweep. A
	 *   rejected removal or refresh returns the captured epoch/unusable without
	 *   throwing: the record stays stamped stale, so its prompt preflight keeps
	 *   rejecting through the auth-required path instead of submitting provider
	 *   work with the pre-mutation credential.
	 * - After a successful removal+refresh, stamp the CURRENT epoch only when the
	 *   caller's `hasUsableAuth()` is true. A logout that left no durable
	 *   configured auth therefore returns the captured epoch/unusable — a refresh
	 *   alone must never authenticate a session whose credentials were revoked.
	 */
	async recoverStaleSession(
		record: SessionRecord,
		capturedEpoch: number,
		hasUsableAuth: () => boolean,
	): Promise<RecoveredStaleSession> {
		if (this.credentialEpoch === capturedEpoch) {
			return { epoch: this.credentialEpoch, usable: true }
		}
		try {
			// Kimchi overlays must be gone before the no-network refresh.
			await removeKimchiRuntimeApiKeys(record.session.modelRuntime)
			await record.session.modelRuntime.refresh({ allowNetwork: false })
		} catch {
			record.credentialEpoch = capturedEpoch
			return { epoch: capturedEpoch, usable: false }
		}
		if (!hasUsableAuth()) {
			record.credentialEpoch = capturedEpoch
			return { epoch: capturedEpoch, usable: false }
		}
		const currentEpoch = this.credentialEpoch
		record.credentialEpoch = currentEpoch
		return { epoch: currentEpoch, usable: true }
	}

	/**
	 * Runtime-invalidation callback for performKimchiLogout, running after the
	 * disk clears were attempted:
	 *
	 * 1. Publish the next credential epoch first, so every live session's stamp
	 *    is immediately stale even if the sweep below fails partway.
	 * 2. Cancel parked prompts and latch the unsolicited-cancel wake ramp.
	 *    Already-started turns are deliberately NOT aborted (their bearer may
	 *    already have left the process); the epoch/preflight gate is what keeps
	 *    every new or parked turn from starting with pre-logout runtime auth.
	 * 3. Sequentially detach each live session's Kimchi runtime API-key
	 *    overlays and refresh its runtime without network, stamping the
	 *    post-logout epoch only after both succeed. A failed removal or refresh
	 *    leaves that session stamped stale (its prompt preflight returns the
	 *    existing -32000 auth-required error) and fails the callback with one
	 *    generic, secret-free error so no pre-logout runtime auth survives.
	 */
	async invalidateAfterLogout(): Promise<void> {
		this.credentialEpoch += 1
		const logoutEpoch = this.credentialEpoch
		for (const entry of this.sessions()) {
			cancelPendingPrompts(entry)
			// A wake still ramping (steer submitted, agent_start not yet arrived) has neither
			// context to mark — latch the cancel so the run it starts is cancelled immediately.
			if (!entry.turn && !entry.unsolicitedTurn) entry.unsolicitedCancelRequested = true
		}
		let refreshFailed = false
		for (const entry of this.sessions()) {
			try {
				// Kimchi overlays must be gone before the no-network refresh; a rejected removal fails this sweep.
				await removeKimchiRuntimeApiKeys(entry.session.modelRuntime)
				await entry.session.modelRuntime.refresh({ allowNetwork: false })
				entry.credentialEpoch = logoutEpoch
			} catch {
				// Stamped stale by construction — see the doc comment above.
				refreshFailed = true
			}
		}
		if (refreshFailed) {
			throw new Error("Kimchi logout could not invalidate one or more live session runtimes")
		}
	}
}
