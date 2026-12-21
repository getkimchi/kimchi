import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import {
	collectFixedErrorMessages,
	collectFixedErrorMessagesFromTree,
	collectSourceFilePaths,
} from "./fixed-error-messages.js"

const directories: string[] = []

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "fixed-error-messages-"))
	directories.push(directory)
	return directory
}

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("collectFixedErrorMessages", () => {
	it("collects string and no-substitution template first arguments of Error classes", () => {
		const source = [
			'throw new Error("plain text")',
			"new TypeError(`no substitution`)",
			'reject(new DocumentError("in a call"))',
			'new errors.FetchError("property access")',
		].join("\n")
		expect(collectFixedErrorMessages(source, "fixture.ts")).toEqual([
			"plain text",
			"no substitution",
			"in a call",
			"property access",
		])
	})

	it("ignores dynamic text; non-error classes; later arguments; and empty, long, or multiline text", () => {
		const source = [
			"new Error(`has ${x}`)",
			'new Error("a" + b)',
			"new Error(message)",
			"new Error()",
			'new Thing("not an error class")',
			'new Error(cause, "second argument")',
			`new Error("${"x".repeat(201)}")`,
			'new Error("first line\\nsecond line")',
			'new Error("")',
		].join("\n")
		expect(collectFixedErrorMessages(source, "fixture.ts")).toEqual([])
	})
})

describe("collectFixedErrorMessagesFromTree", () => {
	it("skips tests; declarations; and support directories, returning unique sorted entries", async () => {
		const root = temporaryDirectory()
		writeFileSync(join(root, "b.ts"), 'new Error("zulu"); new Error("alpha")')
		writeFileSync(join(root, "a.tsx"), 'new TypeError("alpha"); new Error("middle")')
		writeFileSync(join(root, "ignored.test.ts"), 'new Error("test")')
		writeFileSync(join(root, "ignored.test.tsx"), 'new Error("tsx test")')
		writeFileSync(join(root, "ignored.check.ts"), 'new Error("check")')
		writeFileSync(join(root, "ignored.d.ts"), 'new Error("declaration")')
		for (const directory of ["__mocks__", "testdata", "node_modules"]) {
			mkdirSync(join(root, directory))
			writeFileSync(join(root, directory, "ignored.ts"), `new Error("${directory}")`)
		}
		await expect(collectFixedErrorMessagesFromTree(root)).resolves.toEqual(["alpha", "middle", "zulu"])
	})

	it("collects bounded, single-line messages from the real source tree", async () => {
		const sourceDir = fileURLToPath(new URL("../src", import.meta.url))
		const messages = await collectFixedErrorMessagesFromTree(sourceDir)
		expect(messages.length).toBeGreaterThan(100)
		for (const message of messages) {
			expect(message.length).toBeGreaterThan(0)
			expect(message.length).toBeLessThanOrEqual(200)
			expect(message).not.toMatch(/[\r\n\u2028\u2029]/)
		}
	})
})

describe("collectSourceFilePaths", () => {
	it("returns unique sorted forward-slash paths for shipped TypeScript and JavaScript files", async () => {
		const root = temporaryDirectory()
		const rootName = basename(root)
		mkdirSync(join(root, "nested"))
		writeFileSync(join(root, "z.ts"), "")
		writeFileSync(join(root, "a.tsx"), "")
		writeFileSync(join(root, "nested", "code.js"), "")
		writeFileSync(join(root, "nested", "module.mjs"), "")
		writeFileSync(join(root, "ignored.test.ts"), "")
		writeFileSync(join(root, "ignored.test.tsx"), "")
		writeFileSync(join(root, "ignored.check.ts"), "")
		writeFileSync(join(root, "ignored.d.ts"), "")
		writeFileSync(join(root, "ignored.cjs"), "")
		for (const directory of ["__mocks__", "testdata", "node_modules"]) {
			mkdirSync(join(root, directory))
			writeFileSync(join(root, directory, "ignored.js"), "")
		}
		const paths = await collectSourceFilePaths(root)
		expect(paths).toEqual([
			`${rootName}/a.tsx`,
			`${rootName}/nested/code.js`,
			`${rootName}/nested/module.mjs`,
			`${rootName}/z.ts`,
		])
		expect(paths).toEqual([...new Set(paths)].sort())
		for (const path of paths) {
			expect(path.startsWith(`${rootName}/`)).toBe(true)
			expect(path).not.toContain("\\")
		}
	})

	it("collects the real source files relative to the repository", async () => {
		const sourceDir = fileURLToPath(new URL("../src", import.meta.url))
		const paths = await collectSourceFilePaths(sourceDir)
		expect(paths.length).toBeGreaterThan(500)
		expect(paths.every((path) => path.startsWith("src/"))).toBe(true)
		expect(paths).toContain("src/reporting/report.ts")
	})
})
