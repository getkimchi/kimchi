import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { FINDING_TEXT_LIMITS, type FindingInput, type ReviewSubmitContext, submitFinding } from "./store.js"

const NOW = () => new Date("2026-11-17T12:00:00Z")

function validFinding(): FindingInput {
	return {
		path: "src/value.ts",
		line: 1,
		title: "The fallback drops valid input",
		description: "Users submitting valid records receive an error instead of the expected saved result.",
		explanation: "Static inspection of parseRecord shows that the empty-object case reaches the rejection branch.",
		suggestion: "Accept the empty-object case before validating optional properties and add a regression test.",
		priority: "P1",
		type: "bug",
	}
}

const textCases = [
	{ field: "title", limit: FINDING_TEXT_LIMITS.title },
	{ field: "description", limit: FINDING_TEXT_LIMITS.description },
	{ field: "explanation", limit: FINDING_TEXT_LIMITS.explanation },
	{ field: "suggestion", limit: FINDING_TEXT_LIMITS.suggestion },
] as const

describe("review-finding/v1 field validation", () => {
	let sandbox: string
	let context: ReviewSubmitContext

	beforeEach(async () => {
		sandbox = mkdtempSync(join(tmpdir(), "kimchi-finding-validation-"))
		const contextDir = join(sandbox, "review-context")
		await mkdir(contextDir, { recursive: true })
		context = { contextDir, outputDir: join(sandbox, "review-output"), writer: "final", now: NOW }
	})

	afterEach(() => rmSync(sandbox, { recursive: true, force: true }))

	function submitRaw(input: Record<string, unknown>) {
		return submitFinding(input as unknown as FindingInput, context)
	}

	function outputText(): string {
		return readFileSync(join(sandbox, "review-output", "findings", "final.jsonl"), "utf8")
	}

	it.each(textCases)("validates $field missing, empty, over-limit, exact-limit, and trimmed values", async ({
		field,
		limit,
	}) => {
		const missing = validFinding() as unknown as Record<string, unknown>
		delete missing[field]
		expect(await submitRaw(missing)).toMatchObject({ accepted: false, reason: "invalid_field", field })

		for (const empty of ["", "   "]) {
			expect(await submitRaw({ ...validFinding(), [field]: empty })).toMatchObject({
				accepted: false,
				field,
				limit,
				actual_length: 0,
			})
		}

		const overLimit = await submitRaw({ ...validFinding(), [field]: "x".repeat(limit + 1) })
		expect(overLimit).toMatchObject({ accepted: false, field, limit, actual_length: limit + 1 })
		expect(overLimit.message).toContain(`actual length is ${limit + 1}`)
		expect(overLimit.message).toContain(`${limit} Unicode code points`)

		const exact = "🙂".repeat(limit)
		expect(await submitRaw({ ...validFinding(), [field]: `  ${exact}  ` })).toMatchObject({ accepted: true })
		const record = JSON.parse(outputText().trim()) as Record<string, unknown>
		expect(record[field]).toBe(exact)
		expect(Array.from(record[field] as string)).toHaveLength(limit)
	})

	it("asks for a fresh description rewrite toward the drafting target instead of trimming", async () => {
		const result = await submitRaw({
			...validFinding(),
			description: "d".repeat(FINDING_TEXT_LIMITS.description + 1),
		})

		expect(result).toMatchObject({ accepted: false, field: "description", actual_length: 251 })
		expect(result.message).toContain("Start a fresh rewrite of description toward the 200-code-point drafting target")
		expect(result.message).toContain("instead of trimming the rejected text")
	})

	it("returns every finding text field error with exact lengths and limits together", async () => {
		const result = await submitRaw({
			...validFinding(),
			title: "t".repeat(FINDING_TEXT_LIMITS.title + 1),
			description: "d".repeat(FINDING_TEXT_LIMITS.description + 1),
			explanation: "e".repeat(FINDING_TEXT_LIMITS.explanation + 1),
			suggestion: "s".repeat(FINDING_TEXT_LIMITS.suggestion + 1),
		})

		expect(result).toMatchObject({ accepted: false, reason: "invalid_field", field: "title" })
		expect(result.errors).toEqual([
			{ field: "title", message: expect.any(String), limit: 80, actual_length: 81 },
			{ field: "description", message: expect.any(String), limit: 250, actual_length: 251 },
			{ field: "explanation", message: expect.any(String), limit: 2000, actual_length: 2001 },
			{ field: "suggestion", message: expect.any(String), limit: 500, actual_length: 501 },
		])
		for (const field of ["title", "description", "explanation", "suggestion"]) {
			expect(result.message).toContain(field)
		}
	})

	it.each([
		"line\nbreak",
		"carriage\rreturn",
		"tab\tseparated",
		"nul\0character",
		"control\u0085character",
		"separator\u2028line",
	])("rejects control characters and multiple lines in title: %s", async (title) => {
		expect(await submitRaw({ ...validFinding(), title })).toMatchObject({
			accepted: false,
			reason: "invalid_field",
			field: "title",
		})
	})

	it("rejects NUL in the other bounded text fields", async () => {
		for (const field of ["description", "explanation", "suggestion"] as const) {
			expect(await submitRaw({ ...validFinding(), [field]: `bad\0${field}` })).toMatchObject({
				accepted: false,
				field,
			})
		}
	})

	it("requires priority and type", async () => {
		for (const field of ["priority", "type"] as const) {
			const missing = validFinding() as unknown as Record<string, unknown>
			delete missing[field]
			expect(await submitRaw(missing)).toMatchObject({ accepted: false, reason: "invalid_field", field })
			expect(await submitRaw({ ...validFinding(), [field]: "" })).toMatchObject({
				accepted: false,
				reason: "invalid_field",
				field,
			})
		}
	})

	it.each([
		{ field: "priority", value: "P5" },
		{ field: "priority", value: "critical" },
		{ field: "type", value: "maintainability" },
	])("rejects the invalid $field enum $value", async ({ field, value }) => {
		const result = await submitRaw({ ...validFinding(), [field]: value })
		expect(result).toMatchObject({ accepted: false, reason: "invalid_field", field })
		expect(result.message).toContain(field)
	})

	it.each([
		{ field: "severity", value: "critical" },
		{ field: "evidence", value: "static" },
	])("rejects the legacy $field field without an alias", async ({ field, value }) => {
		expect(await submitRaw({ ...validFinding(), [field]: value })).toMatchObject({
			accepted: false,
			reason: "invalid_field",
			field,
		})
	})

	it.each([
		{ field: "id", value: "wrong" },
		{ field: "created_at", value: "" },
	])("rejects invalid stored $field before appending", async ({ field, value }) => {
		expect((await submitFinding(validFinding(), context)).accepted).toBe(true)
		const original = JSON.parse(outputText().trim()) as Record<string, unknown>
		const malformed = `${JSON.stringify({ ...original, [field]: value })}\n`
		writeFileSync(join(sandbox, "review-output", "findings", "final.jsonl"), malformed)

		expect(await submitFinding(validFinding(), context)).toMatchObject({ accepted: false, reason: "output_read" })
		expect(outputText()).toBe(malformed)
	})

	it("stores each origin and emits only true deferral markers", async () => {
		expect(await submitRaw({ ...validFinding(), origin: "introduced" })).toMatchObject({ accepted: true })
		expect(await submitRaw({ ...validFinding(), origin: "unknown", deferred: true })).toMatchObject({ accepted: true })
		expect(await submitRaw({ ...validFinding(), origin: "pre_existing" })).toMatchObject({ accepted: true })

		const records = outputText()
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
		expect(records[0]).toMatchObject({ origin: "introduced" })
		expect(records[0]).not.toHaveProperty("deferred")
		expect(records[1]).toMatchObject({ origin: "unknown", deferred: true })
		expect(records[2]).toMatchObject({ origin: "pre_existing" })
		expect(records[2]).not.toHaveProperty("deferred")
	})

	it.each([
		[{ origin: "stale" }, "origin"],
		[{ origin: "" }, "origin"],
		[{ origin: null }, "origin"],
		[{ deferred: false }, "deferred"],
		[{ deferred: null }, "deferred"],
		[{ deferred: "true" }, "deferred"],
		[{ origin: "pre_existing", deferred: true }, "deferred"],
	])("rejects invalid finding triage metadata %j", async (bad, field) => {
		expect(await submitRaw({ ...validFinding(), ...bad })).toMatchObject({
			accepted: false,
			reason: "invalid_field",
			field,
		})
		expect(existsSync(join(sandbox, "review-output", "findings", "final.jsonl"))).toBe(false)
	})

	it("accepts design findings through the same v1 schema and preserves the type", async () => {
		const result = await submitRaw({ ...validFinding(), type: "design" })

		expect(result).toMatchObject({ accepted: true })
		expect(JSON.parse(outputText().trim())).toMatchObject({
			schema_version: "review-finding/v1",
			type: "design",
		})
	})

	it("revalidates stored findings before appending and leaves malformed output unchanged", async () => {
		expect((await submitFinding(validFinding(), context)).accepted).toBe(true)
		const original = JSON.parse(outputText().trim()) as Record<string, unknown>
		const malformed = `${JSON.stringify({ ...original, title: "x".repeat(FINDING_TEXT_LIMITS.title + 1) })}\n`
		writeFileSync(join(sandbox, "review-output", "findings", "final.jsonl"), malformed)

		expect(await submitFinding(validFinding(), context)).toMatchObject({ accepted: false, reason: "output_read" })
		expect(outputText()).toBe(malformed)
	})
})
