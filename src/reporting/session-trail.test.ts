import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
	cleanSessionFacts,
	cleanTrail,
	countSessionEvent,
	endSessionTrail,
	recordStep,
	resetSessionTrailForTests,
	sessionSnapshot,
	updateSessionFacts,
} from "./session-trail.js"

const AT = Date.parse("2026-01-08T00:00:00.000Z")
const ISO_AT = new Date(AT).toISOString()

function session(id: number): string {
	return `00000000-0000-4000-8000-${id.toString().padStart(12, "0")}`
}

beforeEach(() => {
	resetSessionTrailForTests()
})

afterEach(() => {
	resetSessionTrailForTests()
})

describe("session trail storage", () => {
	it("keeps only a session's last 50 steps without mixing sessions", () => {
		for (let index = 0; index < 55; index++) {
			recordStep(session(1), "model_response", { status: 100 + index }, AT + index)
		}
		recordStep(session(2), "turn_started", {}, AT)

		expect(sessionSnapshot(session(1)).trail).toHaveLength(50)
		expect(sessionSnapshot(session(1)).trail?.[0]).toMatchObject({ values: { status: 105 } })
		expect(sessionSnapshot(session(1)).trail?.[49]).toMatchObject({ values: { status: 154 } })
		expect(sessionSnapshot(session(2)).trail).toEqual([{ at: ISO_AT, kind: "turn_started", values: {} }])
	})

	it("forgets the session touched longest ago beyond 200 sessions", () => {
		for (let id = 1; id <= 200; id++) countSessionEvent(session(id), "turnCount")
		expect(sessionSnapshot(session(1)).session?.turnCount).toBe(1)
		countSessionEvent(session(201), "turnCount")

		expect(sessionSnapshot(session(1)).session?.turnCount).toBe(1)
		expect(sessionSnapshot(session(2))).toEqual({})
		expect(sessionSnapshot(session(201)).session?.turnCount).toBe(1)
	})

	it("accepts and rejects each scalar value rule", () => {
		for (const aborted of [true, false]) recordStep(session(1), "run_settled", { aborted }, AT)
		recordStep(session(1), "run_settled", { aborted: "true" }, AT)

		for (const status of [100, 599, 99, 600, 1.5, "500"]) {
			recordStep(session(1), "model_response", { status }, AT)
		}
		for (const durationMs of [0, 86_400_000, -1, 86_400_001, 1.5, "10"]) {
			recordStep(session(1), "tool", { name: "bash", ok: true, durationMs }, AT)
		}
		for (const reason of ["manual", "threshold", "overflow", "other"]) {
			recordStep(session(1), "compaction", { reason, willRetry: false }, AT)
		}

		const trail = sessionSnapshot(session(1)).trail ?? []
		expect(trail.slice(0, 3).map((step) => step.values)).toEqual([{ aborted: true }, { aborted: false }, {}])
		expect(trail.slice(3, 9).map((step) => step.values)).toEqual([{ status: 100 }, { status: 599 }, {}, {}, {}, {}])
		expect(trail.slice(9, 15).map((step) => step.values.durationMs)).toEqual([
			0,
			86_400_000,
			undefined,
			undefined,
			undefined,
			undefined,
		])
		expect(trail.slice(15, 19).map((step) => step.values)).toEqual([
			{ reason: "manual", willRetry: false },
			{ reason: "threshold", willRetry: false },
			{ reason: "overflow", willRetry: false },
			{ willRetry: false },
		])
	})

	it("allows only the declared tool names", () => {
		const names: unknown[] = [
			"bash",
			"Agent",
			"mcp",
			"third_party",
			"other",
			"create_issue",
			"Bash",
			"mcp__github__create_issue",
			"read file",
			["/Users", "privateSessionToolSeed", "tool"].join("/"),
			42,
		]
		for (const name of names) recordStep(session(1), "tool", { name, ok: true }, AT)

		expect(sessionSnapshot(session(1)).trail?.map((step) => step.values)).toEqual([
			{ name: "bash", ok: true },
			{ name: "Agent", ok: true },
			{ name: "mcp", ok: true },
			{ name: "third_party", ok: true },
			{ name: "other", ok: true },
			...Array.from({ length: 6 }, () => ({ ok: true })),
		])
	})

	it("keeps report scope and reason together only when both are registered", () => {
		recordStep(session(1), "report", { scope: "model_request", errorCode: "bad_request" }, AT)
		recordStep(session(1), "report", { scope: "model_request", errorCode: "made_up" }, AT)
		recordStep(session(1), "report", { scope: "made_up", errorCode: "bad_request" }, AT)

		expect(sessionSnapshot(session(1)).trail?.map((step) => step.values)).toEqual([
			{ scope: "model_request", errorCode: "bad_request" },
			{},
			{},
		])
	})

	it("returns cleaned copies rather than live store objects", () => {
		countSessionEvent(session(1), "turnCount")
		recordStep(session(1), "model_response", { status: 200 }, AT)
		const snapshot = sessionSnapshot(session(1))
		if (snapshot.session) snapshot.session.turnCount = 99
		if (snapshot.trail?.[0]) snapshot.trail[0].values.status = 500

		expect(sessionSnapshot(session(1))).toEqual({
			session: { turnCount: 1 },
			trail: [{ at: ISO_AT, kind: "model_response", values: { status: 200 } }],
		})
	})

	it("never throws for undefined, empty, or malformed session ids", () => {
		for (const id of [undefined, "", "not-a-session", "123"]) {
			expect(() => recordStep(id, "turn_started")).not.toThrow()
			expect(() => updateSessionFacts(id, { turnCount: 1 })).not.toThrow()
			expect(() => countSessionEvent(id, "turnCount")).not.toThrow()
			expect(() => endSessionTrail(id ?? "")).not.toThrow()
			expect(sessionSnapshot(id)).toEqual({})
		}
	})
})

describe("stored trail and fact cleaners", () => {
	it("rebuilds hostile trails and keeps at most 50 valid steps", () => {
		const cleaned = cleanTrail([
			{ at: ISO_AT, kind: "unknown_kind", values: {}, message: "private" },
			{
				at: ISO_AT,
				kind: "tool",
				values: { name: "bash", ok: "true", durationMs: 12, private: "value" },
				message: "private",
			},
			{ at: "yesterday", kind: "turn_started", values: {} },
		])
		expect(cleaned).toEqual([{ at: ISO_AT, kind: "tool", values: { name: "bash", durationMs: 12 } }])

		const many = cleanTrail(
			Array.from({ length: 80 }, (_, index) => ({
				at: new Date(AT + index).toISOString(),
				kind: "model_response",
				values: { status: 100 + (index % 100) },
			})),
		)
		expect(many).toHaveLength(50)
		expect(many?.[0]?.values.status).toBe(130)
		expect(cleanTrail("not-an-array")).toBeUndefined()
	})

	it("keeps every valid session fact and drops invalid or unknown fields", () => {
		const valid = {
			model: "kimi-k3.1-pro",
			thirdPartyProvider: false,
			thinkingLevel: "max",
			subagent: true,
			turnCount: 1,
			toolCount: 2,
			toolFailures: 1,
			compactions: 1,
			contextPercent: 42,
		}
		expect(cleanSessionFacts({ ...valid, unknown: "discard" })).toEqual(valid)

		const invalidValues: Array<Record<string, unknown>> = [
			{ model: ["/Users", "privateSessionModelSeed"].join("/") },
			{ thinkingLevel: "extreme" },
			{ turnCount: -1 },
			{ contextPercent: 101 },
			{ subagent: "yes" },
		]
		for (const invalid of invalidValues) {
			const cleaned = cleanSessionFacts({ ...valid, ...invalid })
			for (const key of Object.keys(invalid)) expect(cleaned).not.toHaveProperty(key)
			for (const [key, value] of Object.entries(valid)) {
				if (!(key in invalid)) expect(cleaned).toHaveProperty(key, value)
			}
		}
		expect(cleanSessionFacts({ unknown: "discard" })).toBeUndefined()
	})
})
