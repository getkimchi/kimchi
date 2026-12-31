import { afterEach, describe, expect, it } from "vitest"
import {
	cleanReportFrame,
	describeError,
	describeErrorText,
	frameInApp,
	isOwnFramePath,
	parseErrorFacts,
} from "./error-facts.js"
import { setFixedErrorMessagesForTests } from "./fixed-messages.js"
import { setSourceFilesForTests } from "./source-files.js"

const OWN_FILE = "/$bunfs/root/src/reporting/run.js"
const OTHER_OWN_FILE = "B:\\~BUN\\root\\src\\reporting\\outer.js"
const SOURCE_FILE = "src/reporting/report.ts"
const PNPM_DEPENDENCY_FILE =
	"node_modules/.pnpm/@scope+name@1.6.0_patch_hash=abc/node_modules/@scope/name/dist/core/runner.js"
const FRAME_FILENAME_CASES: [string, string][] = [
	[SOURCE_FILE, SOURCE_FILE],
	["src\\reporting\\report.ts?source", SOURCE_FILE],
	[PNPM_DEPENDENCY_FILE, "node_modules/@scope/name/dist/core/runner.js"],
	["node_modules/name/a.js", "node_modules/name/a.js"],
	["node_modules/bad dir/a.js", "a.js"],
	['node_modules/name/a"bad.js', "kimchi"],
	["/$bunfs/root/kimchi", "kimchi"],
	["/Users/privateSeed/src/reporting/report.ts", "report.ts"],
]

afterEach(() => {
	setFixedErrorMessagesForTests(undefined)
	setSourceFilesForTests(undefined)
})

function errorWithStack(stack: string, name = "Error"): Error {
	const error = new Error("private message")
	error.name = name
	error.stack = stack
	return error
}

function cleanFrameFilename(filename: string): string | undefined {
	return cleanReportFrame({ filename, lineno: 1, colno: 2 })?.filename
}

describe("own frame paths", () => {
	it.each([
		"/$bunfs/root/src/run.js",
		"B:\\~BUN\\root\\src\\run.js",
		"B:/~BUN/root/src/run.js",
	])("accepts compiled-binary path %s", (path) => {
		expect(isOwnFramePath(path)).toBe(true)
	})

	it.each([
		"/Users/alice/project/run.ts",
		"file:///$bunfs/root/src/run.js",
		"/prefix/$bunfs/root/src/run.js",
		"C:\\Users\\alice\\run.ts",
	])("rejects path outside the compiled binary %s", (path) => {
		expect(isOwnFramePath(path)).toBe(false)
	})

	it("accepts exact source-file members and relative bundled dependency paths", () => {
		setSourceFilesForTests([SOURCE_FILE])
		expect(isOwnFramePath(SOURCE_FILE)).toBe(true)
		expect(isOwnFramePath("src\\reporting\\report.ts")).toBe(true)
		expect(isOwnFramePath("node_modules/@scope/name/dist/a.js")).toBe(true)
	})

	it.each([
		"src/not-on-the-list.ts",
		`/Users/privateSeed/${SOURCE_FILE}`,
		"node_modules/../secret.ts",
		"/abs/node_modules/x/a.js",
		"../src/reporting/report.ts",
		"",
	])("rejects non-member, absolute, parent-relative, and empty path %s", (path) => {
		setSourceFilesForTests([SOURCE_FILE])
		expect(isOwnFramePath(path)).toBe(false)
	})
})

describe("cleaned frame file names", () => {
	it("keeps own source paths and safe package paths, and bounds all other names", () => {
		setSourceFilesForTests([SOURCE_FILE])
		for (const [path, expected] of FRAME_FILENAME_CASES) expect(cleanFrameFilename(path)).toBe(expected)
	})

	it("cleans every resulting file name repeatably", () => {
		setSourceFilesForTests([SOURCE_FILE])
		for (const [, expected] of FRAME_FILENAME_CASES) expect(cleanFrameFilename(expected)).toBe(expected)
	})

	it("classifies own, dependency, and unknown cleaned file names", () => {
		setSourceFilesForTests([SOURCE_FILE])
		expect(frameInApp(SOURCE_FILE)).toBe(true)
		expect(frameInApp("node_modules/@scope/name/dist/a.js")).toBe(false)
		expect(frameInApp("kimchi")).toBeUndefined()
		expect(frameInApp("runner.js")).toBeUndefined()
	})
})

describe("content-free error facts", () => {
	it("never reads or emits an exception message", () => {
		const error = errorWithStack(`Error message heading\n    at run (${OWN_FILE}:10:20)`, "FailureError")
		Object.defineProperty(error, "message", {
			get() {
				throw new Error("message must not be read")
			},
		})
		expect(describeError(error)).toEqual({
			type: "FailureError",
			frames: [{ function: "run", filename: "run.js", lineno: 10, colno: 20 }],
		})
		expect(JSON.stringify(describeError(error))).not.toContain("private message")
	})

	it("omits multiline messages and frame-looking message lines from serialized facts", () => {
		const messageToken = "privateMessageToken981"
		const fakeFilename = "privateFrameToken742.js"
		const error = errorWithStack(
			[
				`Error first ${messageToken}`,
				`    at messageFrame (/$bunfs/root/${fakeFilename}:8:9)`,
				"last message line anotherPrivateToken653",
				`    at run (${OWN_FILE}:10:20)`,
			].join("\n"),
		)
		const serialized = JSON.stringify(describeError(error))
		expect(serialized).not.toContain(messageToken)
		expect(serialized).not.toContain(fakeFilename)
		expect(serialized).not.toContain("anotherPrivateToken653")
	})

	it("describes stack text without requiring an Error message", () => {
		expect(describeErrorText(`heading privateText\n    at run (${OWN_FILE}:1:2)`)).toEqual({
			type: "Error",
			frames: [{ function: "run", filename: "run.js", lineno: 1, colno: 2 }],
		})
	})

	it("describes stack text with a fixed message only", () => {
		const fixedMessage = "Callback server returned no code"
		setFixedErrorMessagesForTests([fixedMessage])
		const stack = `heading\n    at run (${OWN_FILE}:1:2)`
		expect(describeErrorText(stack, undefined, fixedMessage)).toMatchObject({ message: fixedMessage })

		const seed = ["private", "RuntimeStackMessageSeed"].join("")
		const dynamic = describeErrorText(stack, undefined, `failure: ${seed}`)
		expect(dynamic).not.toHaveProperty("message")
		expect(JSON.stringify(dynamic)).not.toContain(seed)
	})

	it("does not describe thrown strings or other non-errors", () => {
		expect(describeError("private prompt")).toEqual({ type: "NonError" })
		expect(describeError({ message: "private prompt" })).toEqual({ type: "NonError" })
	})

	it("contains proxies and getters that throw for metadata other than message", () => {
		const error = new Proxy(new Error("private"), {
			getPrototypeOf() {
				throw new Error("hostile")
			},
		})
		expect(describeError(error)).toEqual({ type: "Error" })
	})
})

describe("error type and code allowlists", () => {
	it("uses the error name only when the first stack frame is ours", () => {
		const error = errorWithStack(`heading\n    at run (${OWN_FILE}:1:2)`, "GatewayError42")
		expect(describeError(error).type).toBe("GatewayError42")

		error.name = "lowercase-private-name"
		expect(describeError(error).type).toBe("Error")
	})

	it("uses Error when the first frame is foreign or the stack is absent", () => {
		const foreignFirst = errorWithStack(
			`heading\n    at foreign (/Users/alice/first.ts:1:2)\n    at run (${OWN_FILE}:3:4)`,
			"GatewayError",
		)
		expect(describeError(foreignFirst).type).toBe("Error")
		const withoutStack = new Error("private") as Error & { stack?: string }
		withoutStack.name = "GatewayError"
		withoutStack.stack = undefined
		expect(describeError(withoutStack)).toEqual({ type: "Error" })
	})

	it("keeps only the two declared code forms", () => {
		const error = errorWithStack(`heading\n    at run (${OWN_FILE}:1:2)`) as Error & { code?: unknown }
		for (const code of ["ENOENT", "E22", "ERR_BAD_REQUEST", "ERR_A2"]) {
			error.code = code
			expect(describeError(error).code).toBe(code)
		}
		for (const code of [503, "E", "E_ INVALID", "ERR_", "ERR_lower", "not-safe", `E${"A".repeat(21)}`]) {
			error.code = code
			expect(describeError(error).code).toBeUndefined()
		}
	})
})

describe("own trailing stack frames", () => {
	it("keeps only the trailing unbroken frame run and then drops foreign frames", () => {
		const stack = [
			"private heading",
			"    at messageFrame (/$bunfs/root/privateMessageToken.js:1:2)",
			"private message continuation",
			`    at inner (${OWN_FILE}:10:20)`,
			"    at foreign (/Users/alice/project/outer.ts:30:40)",
			`    at async outer (${OTHER_OWN_FILE}:50:60)`,
		].join("\n")
		expect(describeErrorText(stack)).toEqual({
			type: "Error",
			frames: [
				{ function: "inner", filename: "run.js", lineno: 10, colno: 20 },
				{ function: "async outer", filename: "outer.js", lineno: 50, colno: 60 },
			],
		})
	})

	it("supports a test predicate and frame lines without a function", () => {
		const stack = ["heading", "    at first (/test/inner.ts:1:2)", "    at /test/outer.ts:3:4"].join("\n")
		expect(describeErrorText(stack, (path) => path.startsWith("/test/")).frames).toEqual([
			{ function: "first", filename: "inner.ts", lineno: 1, colno: 2 },
			{ filename: "outer.ts", lineno: 3, colno: 4 },
		])
	})

	it("cleans function and filename fields independently", () => {
		const stack = [
			"heading",
			`    at bad()name (${OWN_FILE}:1:2)`,
			`    at new Loader (${OTHER_OWN_FILE}:3:4)`,
			`    at unsafe (/$bunfs/root/not a safe filename.js:5:6)`,
		].join("\n")
		expect(describeErrorText(stack).frames).toEqual([
			{ filename: "run.js", lineno: 1, colno: 2 },
			{ function: "new Loader", filename: "outer.js", lineno: 3, colno: 4 },
			{ function: "unsafe", filename: "kimchi", lineno: 5, colno: 6 },
		])
	})

	it("keeps own source and dependency frames in order and drops an absolute disk frame", () => {
		setSourceFilesForTests([SOURCE_FILE])
		const error = errorWithStack(
			[
				"heading",
				`    at own (${SOURCE_FILE}:10:20)`,
				"    at dependency (node_modules/name/a.js:30:40)",
				"    at foreign (/Users/privateSeed/disk.ts:50:60)",
			].join("\n"),
			"GatewayError",
		)
		expect(describeError(error)).toEqual({
			type: "GatewayError",
			frames: [
				{ function: "own", filename: SOURCE_FILE, lineno: 10, colno: 20 },
				{ function: "dependency", filename: "node_modules/name/a.js", lineno: 30, colno: 40 },
			],
		})
	})

	it("caps the result at 50 own frames", () => {
		const stack = Array.from(
			{ length: 55 },
			(_, index) => `    at fn (/$bunfs/root/file${index}.js:${index + 1}:2)`,
		).join("\n")
		const frames = describeErrorText(stack).frames
		expect(frames).toHaveLength(50)
		expect(frames?.[0]?.filename).toBe("file0.js")
		expect(frames?.[49]?.filename).toBe("file49.js")
	})

	it("returns no frames for an oversized stack or oversized final line", () => {
		expect(describeErrorText(`${"x".repeat(64_001)}\n    at late (${OWN_FILE}:1:2)`).frames).toBeUndefined()
		expect(describeErrorText(`    at ${"x".repeat(1001)} (${OWN_FILE}:1:2)`).frames).toBeUndefined()
	})
})

describe("fixed error messages", () => {
	const fixedMessage = "Callback server returned no code"

	it("describes a message only when it is a fixed text and the error is an Error", () => {
		setFixedErrorMessagesForTests([fixedMessage])
		const fixed = errorWithStack(`${fixedMessage}\n    at run (${OWN_FILE}:1:2)`)
		Object.defineProperty(fixed, "message", { value: fixedMessage })
		expect(describeError(fixed)).toMatchObject({ message: fixedMessage })

		const dynamic = errorWithStack(`heading\n    at run (${OWN_FILE}:1:2)`)
		expect(describeError(dynamic)).not.toHaveProperty("message")
		expect(describeError(fixedMessage)).toEqual({ type: "NonError" })
	})

	it("keeps a fixed message when an Error has no stack", () => {
		setFixedErrorMessagesForTests([fixedMessage])
		const error = new Error(fixedMessage) as Error & { stack?: string }
		error.stack = undefined
		expect(describeError(error)).toEqual({ type: "Error", message: fixedMessage })
	})

	it("keeps only list members when parsing stored facts", () => {
		setFixedErrorMessagesForTests([fixedMessage])
		const base = {
			type: "Error",
			code: "ENOENT",
			frames: [{ function: "run", filename: "runner.ts", lineno: 1, colno: 2 }],
		}
		expect(parseErrorFacts({ ...base, message: fixedMessage })).toEqual({ ...base, message: fixedMessage })
		for (const message of [
			"/Users/privateSeed/file.ts not found",
			"my password is swordfish",
			`${fixedMessage} and more`,
		]) {
			expect(parseErrorFacts({ ...base, message })).toEqual(base)
		}
	})
})
