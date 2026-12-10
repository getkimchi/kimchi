import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

// The event builder and the delivery worker now live in the kimchi-bridge library, whose own tests
// feed them fixtures. These two scenarios drive them from a real SDK capture, which only Kimchi
// has, through the ledger driver the end-to-end suite uses.

it("uploads real SDK capture through the worker with exact legacy drainage and account/consent-safe retries", {
	timeout: 30_000,
}, () => {
	const directory = mkdtempSync(join(tmpdir(), "kimchi-worker-events-"))
	try {
		const driver = fileURLToPath(new URL("../../../tests/e2e/tui/support/ledger-driver.ts", import.meta.url))
		const result = JSON.parse(
			execFileSync("bun", [driver, "native-common-delivery", directory], { encoding: "utf8", timeout: 30_000 }),
		)
		expect(result).toMatchObject({
			initialPending: 0,
			finalPending: 0,
			legacyExact: true,
			legacyFirst: true,
			noNewLegacy: true,
			reopened: true,
			backoff: true,
			idle: true,
			replayed: true,
			invalidAckRetained: true,
			optOutRetained: true,
			accountFenced: true,
			otherBackoff: true,
			rejectedBackoff: true,
			keyFenced: true,
			redirectsRejected: true,
			legacyBeside: true,
			failedPassAborted: true,
			abandonedRetained: true,
		})
		expect(result.capturedByWorker).toHaveLength(2)
		expect(
			result.capturedByWorker.filter((event: { usage: { schema: string } }) => event.usage.schema === "unknown"),
		).toHaveLength(1)
		const native = result.capturedByWorker.find(
			(event: { usage: { schema: string } }) => event.usage.schema === "anthropic-messages-v1",
		)
		expect(native.usage).toMatchObject({
			serviceTier: "standard",
			region: "global",
			attemptsComplete: false,
			iterations: [
				{ model: "sdk-primary", raw: { inputTokens: "100", outputTokens: "0" } },
				{ model: "sdk-fallback", raw: { inputTokens: "90", outputTokens: "7" } },
			],
		})
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

it("feeds both physical requests from an actual SDK retry into the durable common outbox", () => {
	const agent = mkdtempSync(join(tmpdir(), "kimchi-sdk-common-events-"))
	try {
		const driver = fileURLToPath(new URL("../../../tests/e2e/tui/support/ledger-driver.ts", import.meta.url))
		const result = JSON.parse(
			execFileSync("bun", [driver, "native-common-events", agent], { encoding: "utf8", timeout: 30_000 }),
		)
		expect(result.reopened).toBe(true)
		expect(result.claimReads).toBe(1)
		expect(result.calls).toHaveLength(2)
		const events = result.body.batch.events as {
			usage?: {
				requestId: string
				raw: unknown
				attemptsComplete: boolean
				iterations?: { id: string; model: string; raw: unknown }[]
				finalIterationId?: string
			}
		}[]
		const usage = events.flatMap((event) => (event.usage ? [event.usage] : []))
		expect(usage).toHaveLength(2)
		expect(usage.find((value) => value.requestId === result.calls[0].id)).toMatchObject({
			raw: {},
			schema: "unknown",
			attemptsComplete: false,
		})
		const success = usage.find((value) => value.requestId === result.calls[1].id)
		expect(success).toMatchObject({
			attemptsComplete: false,
			iterations: [
				{ model: "sdk-primary", raw: { inputTokens: "100", outputTokens: "0" } },
				{ model: "sdk-fallback", raw: { inputTokens: "90", outputTokens: "7" } },
			],
		})
		expect(success?.finalIterationId).toBe(success?.iterations?.[1].id)
		expect(result.unresolved).toEqual([])
		expect(JSON.stringify(result.body)).not.toContain("Say ok")
	} finally {
		rmSync(agent, { recursive: true, force: true })
	}
})
