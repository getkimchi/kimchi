import { describe, expect, it } from "vitest"
import { describeError, describeErrorText } from "./error-facts.js"

class OwnFixedError extends Error {
	name = "OwnFixedError"
}

describe("describeError messages", () => {
	it.each([
		["ENOENT: no such file or directory, open '/Users/a/b.ts'", "ENOENT: no such file or directory, open <text>"],
		['Unexpected token \'h\', "{"a": hello world}" is not valid JSON', "Unexpected token <text> is not valid JSON"],
		["SQLITE_ERROR: no such table: acme_customers", "SQLITE_ERROR: no such table"],
		["Command failed: git commit -m my private text", "Command failed"],
		["can't read column 42", "can't read column <n>"],
		["Cannot read properties of undefined (reading 'x')", "Cannot read properties of undefined"],
		["getaddrinfo ENOTFOUND db.internal.acme.corp", "getaddrinfo ENOTFOUND <host>"],
		["connect ECONNREFUSED 10.0.0.4:5432", "connect ECONNREFUSED <address>"],
		["unable to open file C:\\Users\\bob\\My Docs\\a.txt", "unable to open file <path> <path>"],
		["SECRET: my prompt text here", "SECRET"],
		["No such container:acme-db-1", "No such container"],
		["Error parsing (my prompt: hello)", "Error parsing"],
		["cannot open ../secret-project/a.ts", "cannot open <path>"],
		["request to https://u:p@acme.com/x?k=1 failed, reason:bad", "request to <url> failed, reason"],
	])("redacts %s", (message, expected) => {
		expect(describeError(new Error(message)).message).toBe(expected)
	})

	it("scrubs but otherwise preserves fixed messages from our own errors", () => {
		const error = new OwnFixedError("Failed: read 42 at /Users/alice/private.ts")
		expect(describeError(error, new Set(["OwnFixedError"]))).toMatchObject({
			type: "OwnFixedError",
			message: "Failed: read 42 at <path>",
		})
	})

	it("uses only the first line and bounds the result", () => {
		const error = new Error(`${"x".repeat(1500)}\nsecond line`)
		expect(describeError(error).message).toHaveLength(200)
		expect(describeError(error).message).not.toContain("second line")
	})

	it("treats a single quote as the start of user text", () => {
		expect(describeError(new Error("open '/Users/alice/private")).message).toBe("open <text>")
	})
})

describe("describeError metadata", () => {
	it("uses a safe error type and code", () => {
		const error = new Error("failure") as Error & { code?: unknown }
		error.name = "GatewayError"
		error.code = "ERR_BAD_REQUEST"
		expect(describeError(error)).toMatchObject({ type: "GatewayError", code: "ERR_BAD_REQUEST" })
		error.code = 503
		expect(describeError(error).code).toBe("503")
		error.code = "lowercase-secret"
		expect(describeError(error).code).toBeUndefined()
		error.name = "not a safe type"
		expect(describeError(error).type).toBe("Error")
	})

	it("falls back to a safe constructor name", () => {
		const error = new OwnFixedError("failure")
		error.name = ""
		expect(describeError(error).type).toBe("OwnFixedError")
	})

	it("does not describe thrown strings or other non-errors", () => {
		expect(describeError("private prompt")).toEqual({ type: "NonError" })
		expect(describeError({ message: "private prompt" })).toEqual({ type: "NonError" })
	})
})

describe("describeError stack frames", () => {
	it("keeps only V8 file frames, reduces paths, and preserves innermost order", () => {
		const error = new Error("hidden first line")
		error.stack = [
			"Error: private prompt in the stack heading",
			"    at inner (/Users/alice/project/src/inner.ts:10:20)",
			"    at async outer (C:\\Users\\bob\\project\\outer.ts:30:40)",
			"    at file:///Users/alice/project/src/main.ts?query=secret:50:60",
			"    at plain prose that is not a frame",
			"    at eval (wrapped text)",
		].join("\n")
		expect(describeError(error).frames).toEqual([
			{ function: "inner", filename: "inner.ts", lineno: 10, colno: 20 },
			{ function: "outer", filename: "outer.ts", lineno: 30, colno: 40 },
			{ filename: "main.ts", lineno: 50, colno: 60 },
		])
	})

	it("drops unsafe function names and caps frames at 50", () => {
		const error = new Error("failure")
		error.stack = [
			"    at bad()name (/tmp/first.ts:1:2)",
			...Array.from({ length: 55 }, (_, index) => `    at fn (/tmp/file${index}.ts:${index + 1}:2)`),
		].join("\n")
		const frames = describeError(error).frames
		expect(frames).toHaveLength(50)
		expect(frames?.[0]).toEqual({ filename: "first.ts", lineno: 1, colno: 2 })
	})

	it("limits stack scanning and discards oversized lines", () => {
		const error = new Error("failure")
		error.stack = [`    at ${"x".repeat(1001)} (/tmp/ignored.ts:1:2)`, "    at kept (/tmp/kept.ts:3:4)"].join("\n")
		expect(describeError(error).frames).toEqual([{ function: "kept", filename: "kept.ts", lineno: 3, colno: 4 }])

		error.stack = `${"x".repeat(64_001)}\n    at late (/tmp/late.ts:1:2)`
		expect(describeError(error).frames).toBeUndefined()
	})
})

describe("describeErrorText", () => {
	it("takes the type from the stack and shares message and frame cleaning", () => {
		expect(
			describeErrorText(
				"Command failed: private 42",
				"ExtensionError: private heading\n    at run (/Users/alice/private/runner.ts:10:20)",
			),
		).toEqual({
			type: "ExtensionError",
			message: "Command failed",
			frames: [{ function: "run", filename: "runner.ts", lineno: 10, colno: 20 }],
		})
	})

	it("falls back to Error and omits non-string message and stack fields", () => {
		expect(describeErrorText("private 42", "not a class heading\nplain text")).toEqual({
			type: "Error",
			message: "private <n>",
		})
		expect(describeErrorText(undefined, null)).toEqual({ type: "Error" })
		expect(describeErrorText(42, { stack: "private" })).toEqual({ type: "Error" })
	})
})

describe("describeError hostile inputs", () => {
	it("returns a minimal fact object when a getter throws", () => {
		const error = new Error("private")
		Object.defineProperty(error, "message", {
			get() {
				throw new Error("hostile")
			},
		})
		expect(describeError(error)).toEqual({ type: "Error" })
	})

	it("does not leak proxy traps to the caller", () => {
		const error = new Proxy(new Error("private"), {
			getPrototypeOf() {
				throw new Error("hostile")
			},
		})
		expect(describeError(error)).toEqual({ type: "Error" })
	})
})
