// src/extensions/lsp/utils.test.ts
import { describe, expect, it } from "vitest"
import { detectLanguageId, fileToUri, formatDiagnostic, normalizeFileUri, uriToFile } from "./utils.js"

describe("fileToUri", () => {
	it("converts absolute unix path to file URI", () => {
		expect(fileToUri("/home/user/foo.ts")).toBe("file:///home/user/foo.ts")
	})

	it("resolves relative paths", () => {
		const result = fileToUri("foo.ts")
		expect(result).toMatch(/^file:\/\/\//)
		expect(result).toMatch(/foo\.ts$/)
	})
})

describe("uriToFile", () => {
	it("converts file URI back to path", () => {
		expect(uriToFile("file:///home/user/foo.ts")).toBe("/home/user/foo.ts")
	})

	it("passes through non-file URIs", () => {
		expect(uriToFile("untitled:foo")).toBe("untitled:foo")
	})

	it("round-trips with fileToUri", () => {
		const path = "/tmp/test/bar.go"
		expect(uriToFile(fileToUri(path))).toBe(path)
	})
})

describe("detectLanguageId", () => {
	it("detects TypeScript", () => {
		expect(detectLanguageId("foo.ts")).toBe("typescript")
	})

	it("detects TypeScript JSX", () => {
		expect(detectLanguageId("foo.tsx")).toBe("typescriptreact")
	})

	it("detects Go", () => {
		expect(detectLanguageId("foo.go")).toBe("go")
	})

	it("detects JavaScript", () => {
		expect(detectLanguageId("foo.js")).toBe("javascript")
	})

	it("falls back to plaintext for unknown", () => {
		expect(detectLanguageId("foo.xyz")).toBe("plaintext")
	})
})

describe("formatDiagnostic", () => {
	it("formats an error diagnostic", () => {
		const result = formatDiagnostic({
			range: { start: { line: 4, character: 2 }, end: { line: 4, character: 10 } },
			severity: 1,
			message: "Cannot find name 'foo'",
		})
		expect(result).toBe("5:3 error: Cannot find name 'foo'")
	})

	it("formats a warning diagnostic with code", () => {
		const result = formatDiagnostic({
			range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
			severity: 2,
			code: "TS2345",
			message: "Type mismatch",
		})
		expect(result).toBe("1:1 warning [TS2345]: Type mismatch")
	})

	it("defaults to error severity when missing", () => {
		const result = formatDiagnostic({
			range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
			message: "something wrong",
		})
		expect(result).toContain("error")
	})
})

describe("fileToUri special characters (#2211)", () => {
	it("percent-encodes spaces, #, and % in paths", () => {
		expect(fileToUri("/tmp/my app/a.go")).toBe("file:///tmp/my%20app/a.go")
		expect(fileToUri("/tmp/c#/a.go")).toBe("file:///tmp/c%23/a.go")
		expect(fileToUri("/tmp/100%/a.go")).toBe("file:///tmp/100%25/a.go")
	})

	it("round-trips paths with spaces, #, and % through uriToFile", () => {
		for (const p of ["/tmp/my app/a.go", "/tmp/c#/a.go", "/tmp/100%/a.go"]) {
			expect(uriToFile(fileToUri(p))).toBe(p)
		}
	})
})

describe("normalizeFileUri", () => {
	it("canonicalizes percent-encoding hex case and decodes RFC 3986 unreserved characters", () => {
		expect(normalizeFileUri("file:///tmp/%c3%a9.go")).toBe("file:///tmp/%C3%A9.go")
		expect(normalizeFileUri("file:///tmp/%C3%A9.go")).toBe("file:///tmp/%C3%A9.go")
		expect(normalizeFileUri("file:///tmp/%7Ea.go")).toBe("file:///tmp/~a.go")
		expect(normalizeFileUri("file:///tmp/~a.go")).toBe("file:///tmp/~a.go")
		expect(normalizeFileUri("file:///tmp/%41%2d%2e%5f%7e.go")).toBe("file:///tmp/A-._~.go")
		// Must not decode encoded path separators or reserved characters
		expect(normalizeFileUri("file:///tmp/a%2fb.go")).toBe("file:///tmp/a%2Fb.go")
		expect(normalizeFileUri("file:///tmp/c%23/a.go")).toBe("file:///tmp/c%23/a.go")
	})

	it("normalizes Windows drive-letter casing and encoded colons only on win32", () => {
		expect(normalizeFileUri("file:///c%3A/Users/my%20app/a.py", "win32")).toBe("file:///C:/Users/my%20app/a.py")
		expect(normalizeFileUri("file:///C%3a/Users/a.py", "win32")).toBe("file:///C:/Users/a.py")
		expect(normalizeFileUri("file:///C:/Users/a.py", "win32")).toBe("file:///C:/Users/a.py")
		// Non-Windows POSIX paths starting with /c:/ must not be rewritten
		expect(normalizeFileUri("file:///c:/project/a.ts", "linux")).toBe("file:///c:/project/a.ts")
		expect(normalizeFileUri("file:///c%3a/project/a.ts", "linux")).toBe("file:///c%3A/project/a.ts")
		if (process.platform !== "win32") {
			expect(uriToFile(fileToUri("/c:/project/a.ts"))).toBe("/c:/project/a.ts")
		}
	})

	it("passes through non-file URIs unchanged", () => {
		expect(normalizeFileUri("untitled:foo")).toBe("untitled:foo")
	})
})
