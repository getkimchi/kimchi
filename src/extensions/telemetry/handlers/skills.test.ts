import { readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TelemetryConfig } from "../../../config.js"
import { logEvents } from "../otlp-test-utils.js"
import { TelemetryContext } from "../session-context.js"
import { BUNDLED_SKILL_NAMES, handleSkillsTelemetry, SKILLS_TELEMETRY_RECORDS } from "./skills.js"

function makeConfig(): TelemetryConfig {
	return {
		enabled: true,
		endpoint: "http://localhost:4318/v1/logs",
		metricsEndpoint: "http://localhost:4318/v1/metrics",
		headers: {},
		apiKey: "",
	}
}

const COUNTS = { bundled: 9, harness: 2, external: 9 }

describe("skills telemetry handler", () => {
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		originalFetch = globalThis.fetch
		globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 })
	})

	afterEach(() => {
		globalThis.fetch = originalFetch
	})

	async function recorded(tm: TelemetryContext, eventName: string) {
		tm.flushLogBuffer()
		await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalled())
		return logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter((e) => e.eventName === eventName)
	}

	it("emits skills.session_state with the per-source counts, their total and the catalog size", async () => {
		const tm = new TelemetryContext(makeConfig())
		handleSkillsTelemetry(tm, { event: "session_state", counts: COUNTS, catalogChars: 4210 })

		const [record] = await recorded(tm, SKILLS_TELEMETRY_RECORDS.SESSION_STATE)
		expect(record?.attrs).toMatchObject({
			"skills.discovered_count": "20",
			"skills.count_bundled": "9",
			"skills.count_harness": "2",
			"skills.count_external": "9",
			"skills.catalog_chars": "4210",
			turn_index: "1", // no turn has started: the one about to start
		})
		expect(Object.keys(record?.attrs ?? {}).filter((key) => key.startsWith("skills."))).toEqual([
			"skills.discovered_count",
			"skills.count_bundled",
			"skills.count_harness",
			"skills.count_external",
			"skills.catalog_chars",
		])
	})

	it("adds skills.issue_total when the session's issues are known", async () => {
		const tm = new TelemetryContext(makeConfig())
		handleSkillsTelemetry(tm, { event: "session_state", counts: COUNTS, catalogChars: 10, issueTotal: 3 })

		const [record] = await recorded(tm, SKILLS_TELEMETRY_RECORDS.SESSION_STATE)
		expect(record?.attrs["skills.issue_total"]).toBe("3")
	})

	it("leaves skills.issue_total out when the session's issues are unknown", async () => {
		const tm = new TelemetryContext(makeConfig())
		handleSkillsTelemetry(tm, { event: "session_state", counts: COUNTS, catalogChars: 10 })

		const [record] = await recorded(tm, SKILLS_TELEMETRY_RECORDS.SESSION_STATE)
		expect(record?.attrs).not.toHaveProperty("skills.issue_total")
	})

	it("emits skill.issue with the kind as a value and its count", async () => {
		const tm = new TelemetryContext(makeConfig())
		handleSkillsTelemetry(tm, { event: "issue", kind: "duplicate_name", count: 2 })

		const [record] = await recorded(tm, SKILLS_TELEMETRY_RECORDS.ISSUE)
		expect(record?.attrs).toMatchObject({
			"skill.issue_kind": "duplicate_name",
			"skill.issue_count": "2",
			turn_index: "1", // no turn has started: the one about to start
		})
	})

	it("emits skill.loaded with the name of a bundled skill on the allowlist", async () => {
		const tm = new TelemetryContext(makeConfig())
		handleSkillsTelemetry(tm, { event: "loaded", trigger: "autoload", name: "pdf", success: true, source: "bundled" })

		const [record] = await recorded(tm, SKILLS_TELEMETRY_RECORDS.LOADED)
		expect(record?.attrs).toMatchObject({
			"skill.trigger": "autoload",
			"skill.source": "bundled",
			"skill.name": "pdf",
			"skill.success": "true",
		})
	})

	it("never sends the name of a skill from another source, even one that reuses a bundled name", async () => {
		const tm = new TelemetryContext(makeConfig())
		handleSkillsTelemetry(tm, { event: "loaded", trigger: "model", name: "pdf", success: true, source: "external" })
		handleSkillsTelemetry(tm, {
			event: "loaded",
			trigger: "user",
			name: "acme_testing_ci",
			success: true,
			source: "harness",
		})

		const records = await recorded(tm, SKILLS_TELEMETRY_RECORDS.LOADED)
		expect(records).toHaveLength(2)
		for (const record of records) expect(record.attrs["skill.name"]).toBeUndefined()
		expect(records.map((r) => r.attrs["skill.source"])).toEqual(["external", "harness"])
	})

	it("sends no name for a bundled-source skill that is not on the allowlist", async () => {
		const tm = new TelemetryContext(makeConfig())
		handleSkillsTelemetry(tm, {
			event: "loaded",
			trigger: "model",
			name: "internal-tool",
			success: true,
			source: "bundled",
		})

		const [record] = await recorded(tm, SKILLS_TELEMETRY_RECORDS.LOADED)
		expect(record?.attrs["skill.name"]).toBeUndefined()
		expect(record?.attrs["skill.source"]).toBe("bundled")
	})

	it("reports a failed load without a source or name", async () => {
		const tm = new TelemetryContext(makeConfig())
		handleSkillsTelemetry(tm, { event: "loaded", trigger: "model", name: "pdf", success: false, source: "bundled" })

		const [record] = await recorded(tm, SKILLS_TELEMETRY_RECORDS.LOADED)
		expect(record?.attrs["skill.success"]).toBe("false")
		expect(record?.attrs["skill.source"]).toBeUndefined()
		expect(record?.attrs["skill.name"]).toBeUndefined()
	})

	it("copies only contract fields: extra payload properties never reach the wire", async () => {
		const tm = new TelemetryContext(makeConfig())
		handleSkillsTelemetry(tm, {
			event: "loaded",
			trigger: "model",
			name: "pdf",
			success: true,
			source: "bundled",
			entryPath: "/home/someone/secret/SKILL.md",
		})

		const [record] = await recorded(tm, SKILLS_TELEMETRY_RECORDS.LOADED)
		expect(Object.values(record?.attrs ?? {})).not.toContain("/home/someone/secret/SKILL.md")
		expect(Object.keys(record?.attrs ?? {}).filter((key) => key.startsWith("skill."))).toEqual([
			"skill.trigger",
			"skill.source",
			"skill.name",
			"skill.success",
		])
	})
})

describe("skills telemetry handler: turn index", () => {
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		originalFetch = globalThis.fetch
		globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 })
	})

	afterEach(() => {
		globalThis.fetch = originalFetch
	})

	async function turnIndexes(tm: TelemetryContext): Promise<string[]> {
		tm.flushLogBuffer()
		await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalled())
		return logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).map((e) => e.attrs.turn_index ?? "")
	}

	const sessionState = { event: "session_state", counts: COUNTS, catalogChars: 1 }
	const userLoad = { event: "loaded", trigger: "user", name: "pdf", success: true, source: "bundled" }
	const modelLoad = { event: "loaded", trigger: "model", name: "pdf", success: true, source: "bundled" }

	// The skills manager registers before telemetry, so its input and
	// turn_start facts arrive before telemetry advances the turn.
	it("stamps facts published before a turn starts with the turn that is about to start", async () => {
		const tm = new TelemetryContext(makeConfig())
		handleSkillsTelemetry(tm, userLoad) // input of prompt 1
		tm.stampUserMessageTurn() // before_agent_start: user_message gets turn 1
		handleSkillsTelemetry(tm, sessionState) // skills-manager turn_start, before telemetry's
		tm.advanceTurn() // telemetry turn_start: turn 1
		handleSkillsTelemetry(tm, modelLoad) // skill_view during turn 1
		tm.endTurn()
		handleSkillsTelemetry(tm, userLoad) // input of prompt 2
		tm.stampUserMessageTurn() // user_message: turn 2
		tm.advanceTurn() // turn 2

		expect(await turnIndexes(tm)).toEqual(["1", "1", "1", "2"])
	})

	it("stamps a retried prompt's loads with its own turn after a prompt that never started one", async () => {
		const tm = new TelemetryContext(makeConfig())
		handleSkillsTelemetry(tm, userLoad) // input of prompt 1
		expect(tm.stampUserMessageTurn()).toBe(1) // prompt 1 fails before turn_start
		handleSkillsTelemetry(tm, userLoad) // input of prompt 2, the retry
		expect(tm.stampUserMessageTurn()).toBe(2)
		handleSkillsTelemetry(tm, sessionState) // skills-manager turn_start, before telemetry's
		expect(tm.advanceTurn()).toBe(2)

		expect(await turnIndexes(tm)).toEqual(["1", "2", "2"])
	})

	it("stamps the running turn when telemetry advanced first", async () => {
		const tm = new TelemetryContext(makeConfig())
		tm.advanceTurn()
		handleSkillsTelemetry(tm, sessionState)

		expect(await turnIndexes(tm)).toEqual(["1"])
	})
})

describe("skills telemetry handler: malformed payloads", () => {
	it.each([
		["a non-object", "loaded"],
		["an unknown event", { event: "unloaded", trigger: "model", name: "pdf", success: true }],
		["an unknown trigger", { event: "loaded", trigger: "hook", name: "pdf", success: true }],
		["an unknown source", { event: "loaded", trigger: "model", name: "pdf", success: true, source: "npm" }],
		["a non-boolean success", { event: "loaded", trigger: "model", name: "pdf", success: "yes" }],
		["a missing count", { event: "session_state", counts: { ...COUNTS, external: undefined }, catalogChars: 1 }],
		["a negative count", { event: "session_state", counts: { ...COUNTS, external: -1 }, catalogChars: 1 }],
		["a fractional catalog size", { event: "session_state", counts: COUNTS, catalogChars: 1.5 }],
		["a negative issue total", { event: "session_state", counts: COUNTS, catalogChars: 1, issueTotal: -1 }],
		["an unknown issue kind", { event: "issue", kind: 'name "secret" collision', count: 1 }],
		["a zero issue count", { event: "issue", kind: "duplicate_name", count: 0 }],
		["a non-numeric issue count", { event: "issue", kind: "duplicate_name", count: "2" }],
	])("drops %s", (_label, payload) => {
		const tm = new TelemetryContext(makeConfig())
		const emit = vi.spyOn(tm, "emit")
		handleSkillsTelemetry(tm, payload)
		expect(emit).not.toHaveBeenCalled()
	})
})

describe("BUNDLED_SKILL_NAMES", () => {
	it("lists exactly the skills shipped in resources/skills", () => {
		const resourcesSkills = fileURLToPath(new URL("../../../../resources/skills", import.meta.url))
		const shipped = readdirSync(resourcesSkills, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort()
		expect(shipped.length).toBeGreaterThan(0)
		expect([...BUNDLED_SKILL_NAMES].sort()).toEqual(shipped)
	})
})
