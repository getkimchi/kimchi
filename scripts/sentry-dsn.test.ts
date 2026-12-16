import { describe, expect, it } from "vitest"
import { parseSentryDsn } from "./sentry-dsn.js"

const validDsn = "https://0123456789abcdef@o1.ingest.example.com/42"

describe("parseSentryDsn", () => {
	it("returns undefined when the variable is unset", () => {
		expect(parseSentryDsn(undefined)).toBeUndefined()
	})

	it("returns undefined when the variable is empty", () => {
		expect(parseSentryDsn("")).toBeUndefined()
	})

	it("returns undefined when the variable contains only blanks", () => {
		expect(parseSentryDsn(" \t\n ")).toBeUndefined()
	})

	it("accepts and trims a valid DSN", () => {
		expect(parseSentryDsn(validDsn)).toBe(validDsn)
		expect(parseSentryDsn(` \n${validDsn}\t `)).toBe(validDsn)
	})

	it.each([
		"http://0123456789abcdef@o1.ingest.example.com/42",
		"https://not-hex@o1.ingest.example.com/42",
		"https://0123456789abcdef@o1.ingest.example.com/not-a-number",
		"https://0123456789abcdef@o1.ingest.example.com/42/extra",
		"https://0123456789abcdef@o1.ingest.example.com/42?query=secret",
	])("rejects an invalid DSN without exposing its value: %s", (value) => {
		const parse = () => parseSentryDsn(value)
		expect(parse).toThrow("KIMCHI_SENTRY_DSN is set but is not a Sentry DSN")
		expect(parse).not.toThrow(value)
	})
})
