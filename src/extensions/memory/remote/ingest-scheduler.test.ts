import { describe, expect, it, vi } from "vitest"
import { RemoteMemoryError } from "./gateway.js"
import { InMemoryIngestScheduler } from "./ingest-scheduler.js"
import type { RemoteIngestSessionPayload } from "./protocol.js"

const SHA = "e".repeat(64)

function request(ingestionId: string, overrides: Partial<RemoteIngestSessionPayload> = {}): RemoteIngestSessionPayload {
	return {
		ingestionId,
		sessionId: "sess-1",
		turns: [{ role: "user", text: "hello" }],
		contentSha256: SHA,
		...overrides,
	}
}

function gatewayStub(responses: Array<"ok" | Error>) {
	const calls: string[] = []
	return {
		calls,
		gateway: {
			ingestSession: async (input: RemoteIngestSessionPayload) => {
				calls.push(input.ingestionId)
				const next = responses.shift()
				if (!next) return
				if (next === "ok") return
				throw next
			},
		},
	}
}

describe("InMemoryIngestScheduler", () => {
	it("marks a definite acceptance and counts no facts", async () => {
		const { gateway, calls } = gatewayStub(["ok"])
		const accepted = vi.fn()
		const scheduler = new InMemoryIngestScheduler({ gateway, maxAttempts: 3, retryDelayMs: 0, onAccepted: accepted })
		expect(scheduler.enqueue({ ingestionId: "ing-1", request: request("ing-1") })).toBe(true)
		await scheduler.settled()
		expect(calls).toEqual(["ing-1"])
		expect(accepted).toHaveBeenCalledWith("ing-1")
		const view = scheduler.view()
		expect(view.accepted).toBe(1)
		expect(view.records[0]).toMatchObject({ state: "accepted", attempts: 1 })
	})

	it("retries retryable failures with the identical frozen request", async () => {
		const bodies: RemoteIngestSessionPayload[] = []
		const gateway = {
			ingestSession: async (input: RemoteIngestSessionPayload) => {
				bodies.push(input)
				if (bodies.length < 2) throw new RemoteMemoryError("unavailable", "503", 503)
			},
		}
		const scheduler = new InMemoryIngestScheduler({ gateway, maxAttempts: 3, retryDelayMs: 0 })
		const frozen = request("ing-2")
		scheduler.enqueue({ ingestionId: "ing-2", request: frozen })
		await scheduler.settled()
		expect(bodies).toHaveLength(2)
		expect(bodies[0]).toBe(frozen)
		expect(bodies[1]).toBe(frozen)
		expect(scheduler.view().accepted).toBe(1)
	})

	it("keeps a retrying state visible between attempts", async () => {
		const gateway = {
			ingestSession: async () => {
				throw new RemoteMemoryError("rate-limited", "429", 429)
			},
		}
		const scheduler = new InMemoryIngestScheduler({ gateway, maxAttempts: 2, retryDelayMs: 0 })
		scheduler.enqueue({ ingestionId: "ing-3", request: request("ing-3") })
		await scheduler.settled()
		const view = scheduler.view()
		expect(view.failed).toBe(1)
		expect(view.records[0]).toMatchObject({ state: "failed", attempts: 2 })
	})

	it("does not retry a nonretryable failure", async () => {
		let calls = 0
		const gateway = {
			ingestSession: async () => {
				calls += 1
				throw new RemoteMemoryError("conflict", "conflict", 409)
			},
		}
		const scheduler = new InMemoryIngestScheduler({ gateway, maxAttempts: 3, retryDelayMs: 0 })
		scheduler.enqueue({ ingestionId: "ing-4", request: request("ing-4") })
		await scheduler.settled()
		expect(calls).toBe(1)
	})

	it("bounds the pending queue instead of growing a hidden outbox", async () => {
		const gateway = { ingestSession: async () => {} }
		const scheduler = new InMemoryIngestScheduler({ gateway, maxPending: 1 })
		expect(scheduler.enqueue({ ingestionId: "ing-a", request: request("ing-a") })).toBe(true)
		expect(scheduler.enqueue({ ingestionId: "ing-b", request: request("ing-b") })).toBe(false)
		await scheduler.settled()
	})

	it("pauses without sending and resumes later", async () => {
		let calls = 0
		const gateway = {
			ingestSession: async () => {
				calls += 1
			},
		}
		let active = false
		const scheduler = new InMemoryIngestScheduler({ gateway, retryDelayMs: 0, isActive: () => active })
		scheduler.enqueue({ ingestionId: "ing-5", request: request("ing-5") })
		await scheduler.settled()
		expect(calls).toBe(0)
		active = true
		scheduler.resume()
		await scheduler.settled()
		expect(calls).toBe(1)
	})

	it("drops unsent bodies on disposal and retains accepted ids for status", async () => {
		const gateway = { ingestSession: async () => {} }
		let active = true
		const scheduler = new InMemoryIngestScheduler({ gateway, isActive: () => active })
		scheduler.enqueue({ ingestionId: "ing-6", request: request("ing-6") })
		await scheduler.settled()
		active = false
		scheduler.enqueue({ ingestionId: "ing-7", request: request("ing-7") })
		scheduler.dispose()
		await scheduler.settled()
		expect(scheduler.acceptedIngestionIds()).toEqual(["ing-6"])
		expect(scheduler.view().failed).toBe(1)
	})

	it("aborts a hung attempt at the configured timeout", async () => {
		const gateway = {
			ingestSession: (_input: RemoteIngestSessionPayload, options?: { signal?: AbortSignal }) =>
				new Promise<void>((_resolve, reject) => {
					options?.signal?.addEventListener("abort", () => reject(new Error("aborted")))
				}),
		}
		const scheduler = new InMemoryIngestScheduler({
			gateway,
			maxAttempts: 1,
			attemptTimeoutMs: 5,
			retryDelayMs: 0,
		})
		scheduler.enqueue({ ingestionId: "ing-8", request: request("ing-8") })
		await scheduler.settled()
		expect(scheduler.view().failed).toBe(1)
	})

	it("applies its bounded defaults when options are explicitly undefined", async () => {
		const { gateway, calls } = gatewayStub(["ok"])
		const accepted = vi.fn()
		const scheduler = new InMemoryIngestScheduler({
			gateway,
			maxAttempts: undefined,
			maxPending: undefined,
			attemptTimeoutMs: undefined,
			retryDelayMs: undefined,
			onAccepted: accepted,
		})
		expect(scheduler.enqueue({ ingestionId: "ing-u", request: request("ing-u") })).toBe(true)
		await scheduler.settled()
		expect(calls).toEqual(["ing-u"])
		expect(accepted).toHaveBeenCalledWith("ing-u")
		// The default pending cap must still hold (8).
		for (let i = 0; i < 8; i += 1) {
			expect(scheduler.enqueue({ ingestionId: `ing-cap-${i}`, request: request(`ing-cap-${i}`) })).toBe(true)
		}
		expect(scheduler.enqueue({ ingestionId: "ing-overflow", request: request("ing-overflow") })).toBe(false)
	})

	it("keeps delivering when an acceptance callback throws", async () => {
		const { gateway, calls } = gatewayStub(["ok", "ok"])
		const scheduler = new InMemoryIngestScheduler({
			gateway,
			maxAttempts: 1,
			retryDelayMs: 0,
			onAccepted: () => {
				throw new Error("telemetry hook failed")
			},
		})
		scheduler.enqueue({ ingestionId: "ing-cb-a", request: request("ing-cb-a") })
		scheduler.enqueue({ ingestionId: "ing-cb-b", request: request("ing-cb-b") })
		await expect(scheduler.settled()).resolves.toBeUndefined()
		expect(calls).toEqual(["ing-cb-a", "ing-cb-b"])
		expect(scheduler.view().accepted).toBe(2)
	})

	it("keeps delivering when a failure callback throws", async () => {
		const { gateway, calls } = gatewayStub([
			new RemoteMemoryError("unavailable", "503", 503),
			new RemoteMemoryError("unavailable", "503", 503),
		])
		const scheduler = new InMemoryIngestScheduler({
			gateway,
			maxAttempts: 1,
			retryDelayMs: 0,
			onFailed: () => {
				throw new Error("telemetry hook failed")
			},
		})
		scheduler.enqueue({ ingestionId: "ing-cb-c", request: request("ing-cb-c") })
		scheduler.enqueue({ ingestionId: "ing-cb-d", request: request("ing-cb-d") })
		await expect(scheduler.settled()).resolves.toBeUndefined()
		expect(calls).toEqual(["ing-cb-c", "ing-cb-d"])
		expect(scheduler.view().failed).toBe(2)
	})

	it("aborts an in-flight attempt on disposal and never commits its late result", async () => {
		let aborted = false
		let markStarted: () => void = () => undefined
		const started = new Promise<void>((resolve) => {
			markStarted = resolve
		})
		const accepted = vi.fn()
		const gateway = {
			ingestSession: (_input: RemoteIngestSessionPayload, options?: { signal?: AbortSignal }) =>
				new Promise<void>((_resolve, reject) => {
					options?.signal?.addEventListener("abort", () => {
						aborted = true
						reject(new Error("aborted"))
					})
					markStarted()
				}),
		}
		const scheduler = new InMemoryIngestScheduler({
			gateway,
			maxAttempts: 3,
			attemptTimeoutMs: 60_000,
			retryDelayMs: 0,
			onAccepted: accepted,
		})
		scheduler.enqueue({ ingestionId: "ing-abort", request: request("ing-abort") })
		await started
		scheduler.dispose()
		await expect(scheduler.settled()).resolves.toBeUndefined()
		expect(aborted).toBe(true)
		expect(accepted).not.toHaveBeenCalled()
		expect(scheduler.view().accepted).toBe(0)
		expect(scheduler.view().failed).toBe(1)
	})
})
