// Owner tests for AcpCredentialLifecycle: pin the gate FIFO/failure-release,
// the login/preparation snapshot + concurrent refresh + delayed epoch
// publication + per-success stamping, the logout two-pass sweep ordering
// (epoch first, full cancellation pass, then sequential removal/refresh with
// live iterators), the fixed secret-free logout error, and join(). These are
// the unique contracts; the broad integration behavior stays in server.test.ts.

import type { RequestError } from "@agentclientprotocol/sdk/unstable"
import type { ModelRuntime } from "@earendil-works/pi-coding-agent"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { removeKimchiRuntimeApiKeys } from "../../environment-models.js"
import { AcpCredentialLifecycle, sessionCredentialEpochStaleError } from "./credential-lifecycle.js"
import type { SessionRecord } from "./session-record.js"
import { createPendingPrompt } from "./session-record.js"

vi.mock("../../environment-models.js", () => ({
	removeKimchiRuntimeApiKeys: vi.fn(),
}))

const removeKeys = vi.mocked(removeKimchiRuntimeApiKeys)

type RefreshFn = () => Promise<void>
/** Minimal SessionRecord stand-in exposing exactly the lifecycle's surface. */
function fakeRecord(options?: { refresh?: RefreshFn; turn?: object; unsolicitedTurn?: object }): {
	record: SessionRecord
	refresh: ReturnType<typeof vi.fn<RefreshFn>>
} {
	const refresh = vi.fn(options?.refresh ?? (async () => {}))
	const record = {
		session: { modelRuntime: { refresh } },
		credentialEpoch: 0,
		turn: options?.turn,
		unsolicitedTurn: options?.unsolicitedTurn,
		unsolicitedCancelRequested: false,
		pendingPrompts: new Set(),
	}
	return { record: record as unknown as SessionRecord, refresh }
}

/** Deferred refresh: controllable start/settle for concurrency assertions. */
function deferredRefresh(): { refresh: ReturnType<typeof vi.fn<RefreshFn>>; resolve: () => void } {
	let settle!: () => void
	const promise = new Promise<void>((resolve) => {
		settle = resolve
	})
	return { refresh: vi.fn(() => promise), resolve: settle }
}

function lifecycleOver(sessions: Map<string, SessionRecord>): AcpCredentialLifecycle {
	return new AcpCredentialLifecycle(() => sessions.values())
}

beforeEach(() => {
	removeKeys.mockReset()
	removeKeys.mockResolvedValue()
})

describe("withGate", () => {
	it("runs mutations strictly FIFO and propagates the value", async () => {
		const lifecycle = new AcpCredentialLifecycle(() => [])
		const order: string[] = []
		let releaseFirst!: () => void
		const first = lifecycle.withGate(
			() =>
				new Promise<string>((resolve) => {
					order.push("first:start")
					releaseFirst = () => resolve("first-value")
				}),
		)
		const second = lifecycle.withGate(async () => {
			order.push("second:start")
			return "second-value"
		})
		await vi.waitFor(() => expect(order).toEqual(["first:start"]))
		releaseFirst()
		await expect(first).resolves.toBe("first-value")
		await expect(second).resolves.toBe("second-value")
		expect(order).toEqual(["first:start", "second:start"])
	})

	it("propagates the mutation's error but never wedges a later mutation", async () => {
		const lifecycle = new AcpCredentialLifecycle(() => [])
		const failure = new Error("durable write failed")
		const first = lifecycle.withGate(() => Promise.reject(failure))
		const second = lifecycle.withGate(() => Promise.resolve("after-failure"))
		await expect(first).rejects.toBe(failure)
		await expect(second).resolves.toBe("after-failure")
	})

	it("join() resolves after all queued mutations settle, even when one failed", async () => {
		const lifecycle = new AcpCredentialLifecycle(() => [])
		let release!: () => void
		const pending = lifecycle.withGate(
			() =>
				new Promise<void>((resolve) => {
					release = resolve
				}),
		)
		lifecycle.withGate(() => Promise.reject(new Error("absorbed by the tail"))).catch(() => {})
		let joined = false
		const joinPromise = lifecycle.join().then(() => {
			joined = true
		})
		await vi.waitFor(() => expect(joined).toBe(false)) // still queued behind `pending`
		expect(joined).toBe(false)
		release()
		await pending
		await joinPromise
		expect(joined).toBe(true)
	})
})

describe("epoch / staleness", () => {
	it("isStale compares a record's stamp against the published epoch", () => {
		const { record } = fakeRecord()
		const lifecycle = new AcpCredentialLifecycle(() => [record])
		expect(lifecycle.epoch).toBe(0)
		expect(lifecycle.isStale(record)).toBe(false)
		record.credentialEpoch = -1
		expect(lifecycle.isStale(record)).toBe(true)
	})

	it("sessionCredentialEpochStaleError is the fixed auth-required error", () => {
		const error = sessionCredentialEpochStaleError() as RequestError
		expect(error.code).toBe(-32000)
		expect(error.message).toBe(
			"Authentication required: credentials changed: auth required. Call session/authenticate to log in, then retry.",
		)
	})
})

describe("stampAfterMutation (login/preparation sweep)", () => {
	it("starts every refresh before either settles, stamps per success, and delays the epoch until all settle", async () => {
		const a = fakeRecord({ refresh: () => Promise.resolve() })
		const b = fakeRecord({ refresh: () => Promise.resolve() })
		const aDeferred = deferredRefresh()
		const bDeferred = deferredRefresh()
		a.refresh.mockImplementation(aDeferred.refresh)
		b.refresh.mockImplementation(bDeferred.refresh)
		const sessions = new Map<string, SessionRecord>([
			["a", a.record],
			["b", b.record],
		])
		const lifecycle = lifecycleOver(sessions)

		const stamped = lifecycle.stampAfterMutation()
		// Both refreshes started before either settled (Promise.all, not sequential).
		expect(a.refresh).toHaveBeenCalledWith({ allowNetwork: false })
		expect(b.refresh).toHaveBeenCalledWith({ allowNetwork: false })
		// Epoch is not published while refreshes are in flight.
		expect(lifecycle.epoch).toBe(0)

		aDeferred.resolve() // first record succeeds: stamped…
		await vi.waitFor(() => expect(a.record.credentialEpoch).toBe(1))
		expect(lifecycle.epoch).toBe(0) // …but the epoch stays unpublished until all settle
		bDeferred.resolve()
		await stamped
		expect(lifecycle.epoch).toBe(1)
		expect(b.record.credentialEpoch).toBe(1)
		expect(lifecycle.isStale(a.record)).toBe(false)
		expect(lifecycle.isStale(b.record)).toBe(false)
	})

	it("absorbs a failing refresh, leaves that session stale, and still publishes the epoch", async () => {
		const ok = fakeRecord()
		const failing = fakeRecord()
		failing.refresh.mockRejectedValue(new Error("stale provider cache"))
		const sessions = new Map<string, SessionRecord>([
			["ok", ok.record],
			["failing", failing.record],
		])
		const lifecycle = lifecycleOver(sessions)

		await expect(lifecycle.stampAfterMutation()).resolves.toBeUndefined()
		expect(lifecycle.epoch).toBe(1)
		expect(ok.record.credentialEpoch).toBe(1)
		expect(failing.record.credentialEpoch).toBe(0)
		expect(lifecycle.isStale(failing.record)).toBe(true)
		expect(lifecycle.isStale(ok.record)).toBe(false)
	})

	it("does not refresh or stamp sessions added while the sweep runs (snapshot semantics)", async () => {
		const existing = fakeRecord()
		const deferred = deferredRefresh()
		existing.refresh.mockImplementation(deferred.refresh)
		const sessions = new Map<string, SessionRecord>([["existing", existing.record]])
		const lifecycle = lifecycleOver(sessions)

		const stamped = lifecycle.stampAfterMutation()
		expect(existing.refresh).toHaveBeenCalled()
		const late = fakeRecord()
		sessions.set("late", late.record)
		deferred.resolve()
		await stamped

		expect(late.refresh).not.toHaveBeenCalled()
		expect(late.record.credentialEpoch).toBe(0)
		expect(lifecycle.isStale(late.record)).toBe(true)
	})
})

describe("recoverStaleSession (creation/load-window reconciliation)", () => {
	it("returns the current epoch untouched when nothing mutated since capture", async () => {
		const { record, refresh } = fakeRecord()
		const lifecycle = new AcpCredentialLifecycle(() => [record])

		await expect(lifecycle.recoverStaleSession(record, 0, () => true)).resolves.toEqual({ epoch: 0, usable: true })
		// Fast path: no overlay removal, no refresh, no stamp churn.
		expect(removeKeys).not.toHaveBeenCalled()
		expect(refresh).not.toHaveBeenCalled()
		expect(record.credentialEpoch).toBe(0)
		expect(lifecycle.isStale(record)).toBe(false)
	})

	it("removes overlays before exactly one no-network refresh and stamps the current epoch", async () => {
		const { record, refresh } = fakeRecord()
		const lifecycle = lifecycleOver(new Map<string, SessionRecord>())
		await lifecycle.stampAfterMutation() // publishes epoch 1 with no live sessions
		const order: string[] = []
		removeKeys.mockImplementation(async () => {
			order.push("remove")
		})
		refresh.mockImplementation(async () => {
			order.push("refresh")
		})

		await expect(lifecycle.recoverStaleSession(record, 0, () => true)).resolves.toEqual({ epoch: 1, usable: true })
		// Kimchi overlays must be gone before the refresh; exactly one refresh,
		// without network.
		expect(order).toEqual(["remove", "refresh"])
		expect(refresh).toHaveBeenCalledTimes(1)
		expect(refresh).toHaveBeenCalledWith({ allowNetwork: false })
		// Stamped with the CURRENT epoch, not the captured one.
		expect(record.credentialEpoch).toBe(1)
		expect(lifecycle.isStale(record)).toBe(false)
		// Recovery is not a mutation: the epoch itself did not advance.
		expect(lifecycle.epoch).toBe(1)
	})

	it("returns the captured epoch unusable when the overlay removal rejects, without throwing or refreshing", async () => {
		const { record, refresh } = fakeRecord()
		const lifecycle = lifecycleOver(new Map<string, SessionRecord>())
		await lifecycle.stampAfterMutation() // epoch 1
		removeKeys.mockRejectedValue(new Error("overlay removal failed"))

		await expect(lifecycle.recoverStaleSession(record, 0, () => true)).resolves.toEqual({ epoch: 0, usable: false })
		expect(refresh).not.toHaveBeenCalled()
		// The record keeps its captured stamp: stale, so its prompt preflight
		// rejects through the auth-required path instead of submitting.
		expect(record.credentialEpoch).toBe(0)
		expect(lifecycle.isStale(record)).toBe(true)
		expect(lifecycle.epoch).toBe(1)
	})

	it("returns the captured epoch unusable when the refresh rejects, without throwing", async () => {
		const { record, refresh } = fakeRecord()
		const lifecycle = lifecycleOver(new Map<string, SessionRecord>())
		await lifecycle.stampAfterMutation() // epoch 1
		removeKeys.mockResolvedValue()
		refresh.mockRejectedValue(new Error("stale provider cache"))

		await expect(lifecycle.recoverStaleSession(record, 0, () => true)).resolves.toEqual({ epoch: 0, usable: false })
		expect(removeKeys).toHaveBeenCalledTimes(1)
		expect(refresh).toHaveBeenCalledTimes(1)
		expect(record.credentialEpoch).toBe(0)
		expect(lifecycle.isStale(record)).toBe(true)
	})

	it("never authenticates a post-logout session by refresh alone: unusable auth keeps the captured epoch", async () => {
		const { record, refresh } = fakeRecord()
		const lifecycle = lifecycleOver(new Map<string, SessionRecord>())
		await lifecycle.stampAfterMutation() // epoch 1
		removeKeys.mockResolvedValue()
		refresh.mockResolvedValue()

		// The removal and refresh both succeed, but the caller's predicate sees
		// no durable configured auth (a logout emptied the stores): a refresh
		// alone must never authenticate the session.
		await expect(lifecycle.recoverStaleSession(record, 0, () => false)).resolves.toEqual({
			epoch: 0,
			usable: false,
		})
		expect(removeKeys).toHaveBeenCalledTimes(1)
		expect(refresh).toHaveBeenCalledWith({ allowNetwork: false })
		expect(record.credentialEpoch).toBe(0)
		expect(lifecycle.isStale(record)).toBe(true)
	})
})

describe("invalidateAfterLogout (logout sweep)", () => {
	it("publishes the epoch and cancels/latches every session before any removal", async () => {
		const idle = fakeRecord()
		const parked = fakeRecord()
		const active = fakeRecord({ turn: { cancelled: false } })
		const ramping = fakeRecord({ unsolicitedTurn: { cancelled: false } })
		const pendingPrompt = createPendingPrompt()
		parked.record.pendingPrompts?.add(pendingPrompt)
		const sessions = new Map<string, SessionRecord>([
			["idle", idle.record],
			["parked", parked.record],
			["active", active.record],
			["ramping", ramping.record],
		])
		const shared = deferredRefresh()
		for (const entry of sessions.values()) {
			entry.session.modelRuntime.refresh = shared.refresh as unknown as ModelRuntime["refresh"]
		}
		const lifecycle = lifecycleOver(sessions)

		let removals = 0
		let releaseFirstRemoval!: () => void
		removeKeys.mockImplementation(() => {
			removals += 1
			// Only the FIRST removal blocks: it proves the cancellation pass finished
			// before any removal started; later ones resolve so the sweep can finish.
			if (removals === 1) return new Promise<void>((resolve) => (releaseFirstRemoval = resolve))
			return Promise.resolve()
		})

		const invalidated = lifecycle.invalidateAfterLogout()
		await vi.waitFor(() => expect(removals).toBe(1)) // first removal started

		// Epoch published immediately, before the sweep completed.
		expect(lifecycle.epoch).toBe(1)
		// Cancellation pass completed for EVERY session before the first removal began.
		expect(pendingPrompt.cancelled).toBe(true)
		await expect(pendingPrompt.released).resolves.toBeUndefined()
		expect(idle.record.unsolicitedCancelRequested).toBe(true)
		expect(parked.record.unsolicitedCancelRequested).toBe(true)
		// Already-started turns are deliberately not aborted; a ramping wake has its turn context.
		expect(active.record.unsolicitedCancelRequested).toBe(false)
		expect(ramping.record.unsolicitedCancelRequested).toBe(false)
		// Every session is instantly stale against the published epoch.
		for (const entry of sessions.values()) expect(lifecycle.isStale(entry)).toBe(true)

		releaseFirstRemoval()
		shared.resolve()
		await invalidated
	})

	it("removes overlays before refreshing, one session at a time", async () => {
		const a = fakeRecord()
		const b = fakeRecord()
		const sessions = new Map<string, SessionRecord>([
			["a", a.record],
			["b", b.record],
		])
		const order: string[] = []
		removeKeys.mockImplementation(async (runtime) => {
			order.push(`remove:${runtime === a.record.session.modelRuntime ? "a" : "b"}`)
		})
		a.refresh.mockImplementation(async () => {
			order.push("refresh:a")
		})
		b.refresh.mockImplementation(async () => {
			order.push("refresh:b")
		})
		const lifecycle = lifecycleOver(sessions)

		await lifecycle.invalidateAfterLogout()

		expect(order).toEqual(["remove:a", "refresh:a", "remove:b", "refresh:b"])
		expect(a.refresh).toHaveBeenCalledWith({ allowNetwork: false })
		expect(b.refresh).toHaveBeenCalledWith({ allowNetwork: false })
		expect(lifecycle.epoch).toBe(1)
		expect(a.record.credentialEpoch).toBe(1)
		expect(b.record.credentialEpoch).toBe(1)
	})

	it("attempts every session despite failures and throws the fixed secret-free error after the sweep", async () => {
		const a = fakeRecord()
		const b = fakeRecord()
		const sessions = new Map<string, SessionRecord>([
			["a", a.record],
			["b", b.record],
		])
		const removals: unknown[] = []
		removeKeys.mockImplementation(async (runtime) => {
			removals.push(runtime)
			if (runtime === a.record.session.modelRuntime)
				throw new Error("overlay removal failed: sk-live-REMOVAL-SENTINEL-do-not-leak")
		})
		const lifecycle = lifecycleOver(sessions)

		const error = await lifecycle.invalidateAfterLogout().then(
			() => undefined,
			(cause: unknown) => cause,
		)
		expect(error).toBeInstanceOf(Error)
		expect((error as Error).message).toBe("Kimchi logout could not invalidate one or more live session runtimes")
		expect((error as Error).message).not.toContain("sk-live-REMOVAL-SENTINEL-do-not-leak")
		// The failure did not stop the sweep: b's removal AND refresh were still attempted.
		expect(removals).toHaveLength(2)
		expect(b.refresh).toHaveBeenCalledWith({ allowNetwork: false })
		// The failed session is stamped stale; b (both steps succeeded) got the logout epoch.
		expect(a.record.credentialEpoch).toBe(0)
		expect(b.record.credentialEpoch).toBe(1)
		expect(lifecycle.isStale(a.record)).toBe(true)
		expect(lifecycle.isStale(b.record)).toBe(false)
	})

	it("treats a failed refresh like a failed removal: no stamp, error after the sweep", async () => {
		const a = fakeRecord()
		a.refresh.mockRejectedValue(new Error("refresh denied: sk-live-REFRESH-SENTINEL-do-not-leak"))
		const sessions = new Map<string, SessionRecord>([["a", a.record]])
		const lifecycle = lifecycleOver(sessions)

		const error = await lifecycle.invalidateAfterLogout().then(
			() => undefined,
			(cause: unknown) => cause,
		)
		expect(error).toBeInstanceOf(Error)
		expect((error as Error).message).toBe("Kimchi logout could not invalidate one or more live session runtimes")
		expect((error as Error).message).not.toContain("sk-live-REFRESH-SENTINEL-do-not-leak")
		expect(a.record.credentialEpoch).toBe(0)
		expect(lifecycle.isStale(a.record)).toBe(true)
	})

	it("uses the live map for the removal pass, not a snapshot taken at sweep start", async () => {
		const a = fakeRecord()
		const b = fakeRecord()
		const sessions = new Map<string, SessionRecord>([
			["a", a.record],
			["b", b.record],
		])
		const removals: string[] = []
		removeKeys.mockImplementation(async (runtime) => {
			const id = runtime === a.record.session.modelRuntime ? "a" : "b"
			removals.push(id)
			if (id === "a") {
				// A concurrent close removes b from the live map mid-sweep: the live
				// iterator must skip it (a snapshot taken earlier would still visit it).
				sessions.delete("b")
			}
		})
		const lifecycle = lifecycleOver(sessions)

		await expect(lifecycle.invalidateAfterLogout()).resolves.toBeUndefined()
		expect(removals).toEqual(["a"])
		expect(b.refresh).not.toHaveBeenCalled()
		expect(b.record.credentialEpoch).toBe(0)
	})
})
