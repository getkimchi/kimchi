import { performance } from "node:perf_hooks"
import { describe, expect, it } from "vitest"
import { redactPaths, scrubSecrets, scrubText, toBasename } from "./scrub.js"

describe("redactPaths", () => {
	it.each([
		["Error at /Users/alice/project/src/index.ts:42", "Error at <path>"],
		["Error at /home/bob/app/src/main.ts:10", "Error at <path>"],
		["Temp file at /tmp/build-cache/foo.tmp", "Temp file at <path>"],
		["open /Users/Alice Smith/secret.txt", "open <path>"],
		["Error at C:\\Users\\alice\\app\\src\\index.ts", "Error at <path>"],
		["Data at D:/projects/kimchi/config.json", "Data at <path>"],
		["Loading from \\\\server\\share\\app\\src\\main.ts", "Loading from <path>"],
		["Loading from //server/share/app/src/main.ts", "Loading from <path>"],
		["Source: file:///Users/alice/app/src/index.ts", "Source: <path>"],
		["Source: file://server/share/app/src/main.ts", "Source: <path>"],
		["Error at %2FUsers%2Falice%2Fapp%2Fsrc%2Findex.ts", "Error at <path>"],
		["Error at %5CUsers%5Calice%5Capp%5Csrc%5Cindex.ts", "Error at <path>"],
	])("redacts %s", (input, expected) => {
		expect(redactPaths(input)).toBe(expected)
	})

	it("leaves relative paths and ordinary URLs unchanged", () => {
		expect(redactPaths("./src/index.ts ../utils/helper.ts")).toBe("./src/index.ts ../utils/helper.ts")
		expect(redactPaths("https://api.example.com/v1/health")).toBe("https://api.example.com/v1/health")
	})
})

describe("toBasename", () => {
	it("handles POSIX, Windows, UNC, file URLs, and trailing separators", () => {
		expect(toBasename("/Users/alice/project/src/index.ts")).toBe("index.ts")
		expect(toBasename("/Users/alice/project/")).toBe("project")
		expect(toBasename("C:\\Users\\bob\\app\\")).toBe("app")
		expect(toBasename("\\\\server\\share\\app\\src\\main.ts")).toBe("main.ts")
		expect(toBasename("file:///Users/alice/project/")).toBe("project")
		expect(toBasename("index.ts")).toBe("index.ts")
	})

	it("never falls back to a path when nothing remains", () => {
		expect(toBasename("/")).toBe("<path>")
		expect(toBasename("file:///")).toBe("<path>")
		expect(toBasename("")).toBe("<path>")
	})
})

describe("scrubSecrets", () => {
	it("removes every secret rule without redacting user-chosen paths, URLs, or addresses", () => {
		const input = [
			"-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----",
			"alice@example.com",
			"Bearer abcdef123456",
			"eyJhbGciOiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123",
			"sk-exampleSeed1234567890",
			"password=hunter2",
			"abcDEF1234567890abcdef12",
		].join(" ")
		const scrubbed = scrubSecrets(input)
		expect(scrubbed).not.toContain("abc123")
		expect(scrubbed).not.toContain("alice@example.com")
		expect(scrubbed).not.toContain("abcdef123456")
		expect(scrubbed).not.toContain("sk-exampleSeed1234567890")
		expect(scrubbed).not.toContain("hunter2")
		expect(scrubbed).not.toContain("abcDEF1234567890abcdef12")
		expect(scrubbed).toContain("<secret>")
		expect(scrubbed).toContain("<email>")
	})

	it("preserves slash commands, ordinary and absolute URLs, paths, and addresses", () => {
		const input =
			"/model doesn't switch; see https://example.com/docs, file:///Users/alice/a.ts, ./src/index.ts, /Users/alice/a.ts, and 192.0.2.1"
		expect(scrubSecrets(input)).toBe(input)
	})

	it.each([
		"https://github.com/getkimchi/kimchi/pull/2131",
		"src/extensions/ferment-v2/verifier.ts",
	])("keeps %s in a note", (input) => {
		expect(scrubSecrets(input)).toBe(input)
	})

	it("still removes a 40-character run of letters and digits from a note", () => {
		expect(scrubSecrets("a1".repeat(20))).toBe("<secret>")
	})

	it("removes a long base64-like run that contains plus signs from a note", () => {
		const value = ["Ab1", "+", "Cd2"].join("").repeat(6) // 42 characters, a plus sign every seventh character
		expect(scrubSecrets(`value ${value} end`)).toBe("value <secret> end")
	})

	it("removes a long run together with its padding from a note", () => {
		const value = `${"a1".repeat(14)}==`
		expect(scrubSecrets(`value ${value} end`)).toBe("value <secret> end")
	})

	it("removes only a token-like path segment from a note", () => {
		const token = "a1".repeat(15)
		expect(scrubSecrets(`https://example.test/${token}`)).toBe("https://example.test/<secret>")
	})

	it("is idempotent and capped at 4,000 characters", () => {
		const once = scrubSecrets(`prefix ${"a".repeat(5000)}`)
		expect(once).toHaveLength(4000)
		expect(scrubSecrets(once)).toBe(once)
	})

	it.each(["a", "/a", "a.", '"'])("handles 100,000 repetitions of %j in bounded time", (part) => {
		const input = part.repeat(100_000)
		const started = performance.now()
		scrubSecrets(input)
		expect(performance.now() - started).toBeLessThan(500)
	})

	it.each([
		["token-", ""],
		["a.", "@"],
		["a.", " token"],
		["a-", ""],
		["/a b", ""],
		["a:", ""],
		["-----BEGIN A-----", ""],
		["eyJa.", ""],
		["C:\\a ", ""],
		["%2F", ""],
	])("handles 100,000 characters of %j followed by %j in bounded time", (part, suffix) => {
		const prefixLength = 100_000 - suffix.length
		const input = part.repeat(Math.ceil(prefixLength / part.length)).slice(0, prefixLength) + suffix
		const started = performance.now()
		scrubSecrets(input)
		expect(performance.now() - started).toBeLessThan(200)
	})
})

describe("scrubText", () => {
	it.each([
		["https://github.com/getkimchi/kimchi/pull/2131", "<url>"],
		["src/extensions/ferment-v2/verifier.ts", "<secret>.ts"],
	])("keeps its existing replacement for %s", (input, expected) => {
		expect(scrubText(input)).toBe(expected)
	})

	it("removes terminated and unterminated PEM blocks", () => {
		expect(scrubText("before\n-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----\nafter")).toBe(
			"before\n<secret>\nafter",
		)
		expect(scrubText("before -----BEGIN PRIVATE KEY-----\nabc123")).toBe("before <secret>")
	})

	it("removes every non-file URL, including credentials and Kimchi hosts", () => {
		expect(scrubText("https://user:pass@example.com/private")).toBe("<url>")
		expect(scrubText("custom+v1://app.kimchi.dev/private")).toBe("<url>")
		expect(scrubText("file:///Users/alice/private.txt")).toBe("<path>")
	})

	it("removes emails, authorization values, JWTs, and known token prefixes", () => {
		expect(scrubText("alice@example.com")).toBe("<email>")
		expect(scrubText("Bearer abcdef123456 Basic dXNlcjpwYXNz")).toBe("Bearer <secret> Basic <secret>")
		expect(scrubText("eyJhbGciOiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123")).toBe("<secret>")
		const prefixes = [
			"sk-",
			"pk-",
			"rk_",
			"sk_",
			"ghp_",
			"gho_",
			"ghu_",
			"ghs_",
			"ghr_",
			"github_pat_",
			"glpat-",
			"xoxa-",
			"xoxb-",
			"xoxp-",
			"xoxr-",
			"xoxs-",
			"npm_",
			"hf_",
			"AKIA",
			"ASIA",
			"AIza",
		]
		for (const prefix of prefixes) expect(scrubText(`${prefix}abcDEF123456`)).toBe("<secret>")
	})

	it("removes sensitive assignment values", () => {
		expect(scrubText("password=hunter2 api_key: abcdef123 passphrase=abc private_key=def")).toBe(
			"password=<secret> api_key: <secret> passphrase=<secret> private_key=<secret>",
		)
		expect(scrubText('"credential": "private value"')).toBe('"credential": <secret>')
	})

	it("removes IPv4 and IPv6 addresses with at least three groups", () => {
		expect(scrubText("192.168.1.20 and 2001:db8::1")).toBe("<address> and <address>")
		expect(scrubText("fe80::1 has two groups")).toBe("fe80::1 has two groups")
	})

	it("removes long mixed letter-and-digit tokens", () => {
		expect(scrubText("abcDEF1234567890abcdef12")).toBe("<secret>")
		expect(scrubText("aaaaaaaaaaaaaaaaaaaaaaaa")).toBe("aaaaaaaaaaaaaaaaaaaaaaaa")
		expect(scrubText("123456789012345678901234")).toBe("123456789012345678901234")
	})

	it("is idempotent across all rule classes", () => {
		const input =
			"https://alice:password@example.com/file /Users/alice/a.ts alice@example.com Bearer abcdef123456 " +
			" password=hunter2 192.168.1.2 abcDEF1234567890abcdef12"
		const once = scrubText(input)
		expect(scrubText(once)).toBe(once)
	})

	it.each(["a", "/a", "a.", '"'])("handles 100,000 repetitions of %j without pathological backtracking", (part) => {
		const input = part.repeat(100_000)
		const started = performance.now()
		scrubText(input)
		expect(performance.now() - started).toBeLessThan(500)
	})

	it.each([
		["token-", ""],
		["a.", "@"],
		["a.", " token"],
		["a-", ""],
		["/a b", ""],
		["a:", ""],
		["-----BEGIN A-----", ""],
		["eyJa.", ""],
		["C:\\a ", ""],
		["%2F", ""],
	])("handles 100,000 characters of %j followed by %j in bounded time", (part, suffix) => {
		const prefixLength = 100_000 - suffix.length
		const input = part.repeat(Math.ceil(prefixLength / part.length)).slice(0, prefixLength) + suffix
		const started = performance.now()
		scrubText(input)
		expect(performance.now() - started).toBeLessThan(200)
	})
})
