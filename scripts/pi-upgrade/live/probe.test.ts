import { describe, expect, it } from "vitest"
import { compareProbes, type ProbeOutcome } from "./probe.ts"

const outcome = (over: Partial<ProbeOutcome> = {}): ProbeOutcome => ({
	server: "server",
	sdk: "test-sdk",
	transport: "stdio",
	gating: true,
	ok: true,
	toolCount: 1,
	tools: ["echo"],
	schemaHash: "schema-a",
	callOk: true,
	callExcerpt: "ok",
	error: null,
	durationMs: 1,
	...over,
})

describe("compareProbes", () => {
	it("passes identical successful inventories and schemas", () => {
		expect(compareProbes([outcome()], [outcome()])[0].verdict).toBe("pass")
	})

	it("reports drift when schemas differ despite identical tool names", () => {
		const result = compareProbes([outcome()], [outcome({ schemaHash: "schema-b" })])[0]
		expect(result).toMatchObject({ sameTools: true, sameSchemas: false, verdict: "drift" })
	})

	it("reports drift when tool names differ despite identical schema hashes", () => {
		const result = compareProbes([outcome()], [outcome({ tools: ["different"], schemaHash: "schema-a" })])[0]
		expect(result).toMatchObject({ sameTools: false, sameSchemas: true, verdict: "drift" })
	})

	it("reports a regression when the candidate is missing entirely", () => {
		const result = compareProbes([outcome()], [])[0]
		expect(result).toMatchObject({
			candidate: false,
			sameTools: false,
			sameSchemas: false,
			verdict: "regression",
		})
	})

	it("distinguishes fixed and already-failing probes", () => {
		const [fixed, bothFail] = compareProbes(
			[outcome({ server: "fixed", ok: false }), outcome({ server: "both-fail", ok: false })],
			[outcome({ server: "fixed" }), outcome({ server: "both-fail", ok: false })],
		)
		expect(fixed.verdict).toBe("fixed")
		expect(bothFail.verdict).toBe("both-fail")
	})
})
