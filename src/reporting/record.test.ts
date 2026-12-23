import { afterEach, describe, expect, it } from "vitest"
import { setLogTextsForTests } from "./log-texts.js"
import {
	cleanClientName,
	cleanCommandName,
	cleanSessionId,
	cleanSystemFacts,
	cleanTraceId,
	type ProblemRecord,
	parseRecord,
	recordMessage,
} from "./record.js"

const at = "2026-01-02T03:04:05.006Z"
const sessionId = "123e4567-e89b-42d3-a456-426614174000"
const traceId = "0123456789abcdef0123456789ABCDEF"

afterEach(() => {
	setLogTextsForTests(undefined)
})

function validRecord(): ProblemRecord {
	return {
		v: 1,
		at,
		site: "model_request",
		reason: "bad_request",
		class: "issue",
		sessionId,
		traceId: traceId.toLowerCase(),
		values: { httpStatusCode: 400, retryable: false, model: "kimi-k3.1-pro" },
		error: {
			type: "Error",
			code: "ERR_BAD_REQUEST",
			frames: [{ function: "run", filename: "runner.ts", lineno: 10, colno: 20 }],
		},
		facts: {
			version: "1.2.3",
			channel: "release",
			os: "darwin",
			arch: "arm64",
			runMode: "acp",
			clientName: "Editor/1.0",
		},
		session: { model: "kimi-k3.1-pro", thirdPartyProvider: false, turnCount: 3, contextPercent: 42 },
		trail: [
			{ at, kind: "turn_started", values: {} },
			{ at, kind: "model_response", values: { status: 400 } },
		],
	}
}

describe("record identifier cleaners", () => {
	it("accepts only UUID-shaped session ids", () => {
		expect(cleanSessionId(sessionId)).toBe(sessionId)
		expect(cleanSessionId(sessionId.toUpperCase())).toBe(sessionId.toUpperCase())
		expect(cleanSessionId("my-chosen-session")).toBeUndefined()
		expect(cleanSessionId(42)).toBeUndefined()
	})

	it("normalizes trace ids and rejects zeroes", () => {
		expect(cleanTraceId(traceId)).toBe(traceId.toLowerCase())
		expect(cleanTraceId("0".repeat(32))).toBeUndefined()
		expect(cleanTraceId("xyz")).toBeUndefined()
	})

	it("accepts bounded plain client names only", () => {
		expect(cleanClientName("Editor test/1.0@local")).toBe("Editor test/1.0@local")
		expect(cleanClientName("/Users/alice/editor")).toBeUndefined()
		expect(cleanClientName("https://example.com")).toBeUndefined()
		expect(cleanClientName("x".repeat(65))).toBeUndefined()
	})

	it("accepts only bounded lower-case subcommand names", () => {
		expect(cleanCommandName("login")).toBe("login")
		expect(cleanCommandName("setup-tools")).toBe("setup-tools")
		expect(cleanCommandName("mcp")).toBe("mcp")
		for (const command of ["Login", "log in", "a/b", "", "a".repeat(33), 42]) {
			expect(cleanCommandName(command)).toBeUndefined()
		}
	})
})

describe("system facts", () => {
	const valid = {
		osRelease: "25.6.0",
		cpuCount: 8,
		memoryGb: 16,
		runtime: "node",
		runtimeVersion: "22.14.0",
		uptimeSeconds: 3600,
		rssMb: 512,
		heapUsedMb: 128,
		terminalColumns: 120,
		terminalRows: 40,
	}

	it("keeps every valid field and drops unknown keys", () => {
		expect(cleanSystemFacts(valid)).toEqual(valid)
		expect(cleanSystemFacts({ ...valid, unknown: "discard" })).toEqual(valid)
	})

	it.each([
		{ cpuCount: 0 },
		{ cpuCount: -1 },
		{ cpuCount: 1.5 },
		{ cpuCount: "8" },
		{ osRelease: "/Users/privateSeed" },
		{ osRelease: "not a release" },
		{ runtime: "deno" },
		{ uptimeSeconds: 31_536_001 },
		{ terminalRows: 0 },
	])("drops only the invalid field in $toString()", (change) => {
		const cleaned = cleanSystemFacts({ ...valid, ...change })
		for (const key of Object.keys(change)) expect(cleaned).not.toHaveProperty(key)
		for (const [key, value] of Object.entries(valid)) {
			if (!(key in change)) expect(cleaned?.[key as keyof typeof valid]).toEqual(value)
		}
	})

	it("returns undefined when no valid field remains", () => {
		expect(cleanSystemFacts({ cpuCount: 0 })).toBeUndefined()
		expect(cleanSystemFacts("not an object")).toBeUndefined()
	})
})

describe("ProblemRecord", () => {
	it("round-trips a valid record through JSON exactly", () => {
		const record = validRecord()
		expect(parseRecord(JSON.parse(JSON.stringify(record)))).toEqual(record)
		expect(recordMessage(record)).toBe("model_request: bad_request")
	})

	it.each([
		{ v: 2 },
		{ site: "toString" },
		{ reason: "not_declared" },
		{ class: "other" },
		{ at: "not-a-time" },
	])("rejects an invalid identity field $toString()", (change) => {
		expect(parseRecord({ ...validRecord(), ...change })).toBeUndefined()
	})

	it("rebuilds fields and drops unknown keys and invalid values", () => {
		const raw = {
			v: 1,
			at,
			site: "model_request",
			reason: "bad_request",
			class: "issue",
			sessionId,
			traceId,
			unknown: "discard",
			values: { attempts: 2, unknown: "discard", retryable: "false" },
		}
		expect(parseRecord(raw)).toEqual({
			v: 1,
			at,
			site: "model_request",
			reason: "bad_request",
			class: "issue",
			sessionId,
			traceId: traceId.toLowerCase(),
			values: { attempts: 2 },
		})
	})

	it("cleans optional identifiers instead of trusting them", () => {
		const record = parseRecord({ ...validRecord(), sessionId: "user-chosen", traceId: "0".repeat(32) })
		expect(record?.sessionId).toBeUndefined()
		expect(record?.traceId).toBeUndefined()
	})

	it("drops only an invalid stored session or trail", () => {
		const invalidSession = parseRecord({ ...validRecord(), session: { turnCount: -1 } })
		expect(invalidSession?.session).toBeUndefined()
		expect(invalidSession?.trail).toHaveLength(2)

		const invalidTrail = parseRecord({ ...validRecord(), trail: "not-a-trail" })
		expect(invalidTrail?.trail).toBeUndefined()
		expect(invalidTrail?.session?.turnCount).toBe(3)
	})

	it("ignores old messages and rechecks codes and frames", () => {
		const record = parseRecord({
			...validRecord(),
			error: {
				type: "Error",
				code: "not-safe",
				message: "privateStoredMessageToken749",
				frames: [
					{ function: "safe", filename: "/Users/alice/private.ts", lineno: 1, colno: 2 },
					{ function: "unsafe()", filename: "file.ts", lineno: 1, colno: 2 },
					{ function: "droppedPath", filename: "../secret private.ts", lineno: 2, colno: 3 },
				],
			},
		})
		expect(record?.error?.code).toBeUndefined()
		expect(record?.error).not.toHaveProperty("message")
		expect(JSON.stringify(record)).not.toContain("privateStoredMessageToken749")
		expect(record?.error?.frames).toEqual([
			{ function: "safe", filename: "private.ts", lineno: 1, colno: 2 },
			{ filename: "file.ts", lineno: 1, colno: 2 },
			{ function: "droppedPath", filename: "kimchi", lineno: 2, colno: 3 },
		])
	})

	it("rejects unsafe stored type names and numeric codes", () => {
		expect(parseRecord({ ...validRecord(), error: { type: "private-type", code: "ENOENT" } })?.error).toBeUndefined()
		expect(parseRecord({ ...validRecord(), error: { type: "Error", code: 503 } })?.error?.code).toBeUndefined()
		expect(parseRecord({ ...validRecord(), error: { type: "NonError" } })?.error?.type).toBe("NonError")
	})

	it("keeps command run facts", () => {
		const record = {
			...validRecord(),
			facts: { ...validRecord().facts, runMode: "command" as const, command: "login" },
		}
		expect(parseRecord(JSON.parse(JSON.stringify(record)))).toEqual(record)
	})

	it.each(["Login", "log in", "a/b", "", "a".repeat(33), 42])("rejects facts with invalid subcommand %s", (command) => {
		const record = parseRecord({
			...validRecord(),
			facts: { ...validRecord().facts, runMode: "command", command },
		})
		expect(record?.facts).toBeUndefined()
	})

	it("keeps facts without a subcommand", () => {
		expect(parseRecord(validRecord())?.facts).toEqual(validRecord().facts)
	})

	it("drops the complete facts object when any fact is invalid", () => {
		const record = parseRecord({
			...validRecord(),
			facts: { ...validRecord().facts, clientName: "/Users/alice/editor" },
		})
		expect(record?.facts).toBeUndefined()
	})

	it("drops an invalid stored system while keeping the other facts", () => {
		const record = parseRecord({
			...validRecord(),
			facts: { ...validRecord().facts, system: { cpuCount: 0, unknown: "discard" } },
		})
		expect(record?.facts).toEqual(validRecord().facts)
	})

	it("revalidates stored log renderings and their fixed enums and counts", () => {
		setLogTextsForTests([["[memory] ", " timed out after ", "ms"]])
		const valid = {
			at,
			level: "warn",
			text: "[memory] <…> timed out after 30ms",
			count: 140,
		}
		const parsed = parseRecord({
			...validRecord(),
			logLines: [
				valid,
				{ ...valid, text: "[memory] privateStoredLogSeed timed out after 30ms" },
				{ ...valid, level: "critical" },
				{ ...valid, count: -1 },
				{ ...valid, at: "not-a-time" },
			],
			unmatchedLogLines: 3,
		})
		expect(parsed?.logLines).toEqual([valid])
		expect(parsed?.unmatchedLogLines).toBe(3)
		expect(JSON.stringify(parsed)).not.toContain("privateStoredLogSeed")

		const handled = parseRecord({ ...validRecord(), class: "handled", logLines: [valid], unmatchedLogLines: 3 })
		expect(handled).not.toHaveProperty("logLines")
		expect(handled).not.toHaveProperty("unmatchedLogLines")

		setLogTextsForTests([])
		expect(parseRecord({ ...validRecord(), logLines: [valid], unmatchedLogLines: 3 })).toMatchObject({
			unmatchedLogLines: 3,
		})
		expect(parseRecord({ ...validRecord(), logLines: [valid] })?.logLines).toBeUndefined()
	})

	it("returns undefined for hostile objects instead of throwing", () => {
		const hostile = new Proxy(
			{},
			{
				get() {
					throw new Error("hostile")
				},
			},
		)
		expect(parseRecord(hostile)).toBeUndefined()
		expect(parseRecord(null)).toBeUndefined()
		expect(parseRecord("record")).toBeUndefined()
	})
})
