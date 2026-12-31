import { afterEach, describe, expect, it } from "vitest"
import { isOwnSourceFile, setSourceFilesForTests } from "./source-files.js"

const SOURCE_FILE = "src/reporting/report.ts"

afterEach(() => {
	setSourceFilesForTests(undefined)
})

describe("own source files", () => {
	it("recognizes nothing without a list", () => {
		setSourceFilesForTests([])
		expect(isOwnSourceFile(SOURCE_FILE)).toBe(false)
	})

	it("recognizes only exact string members of the list", () => {
		setSourceFilesForTests([SOURCE_FILE, "src/reporting/sites.ts"])
		expect(isOwnSourceFile(SOURCE_FILE)).toBe(true)
		expect(isOwnSourceFile("src/reporting/sites.ts")).toBe(true)
		for (const path of [
			"src/reporting/Report.ts",
			`./${SOURCE_FILE}`,
			`${SOURCE_FILE}/`,
			`/Users/privateSeed/${SOURCE_FILE}`,
			"src/reporting/other.ts",
		]) {
			expect(isOwnSourceFile(path)).toBe(false)
		}
		for (const path of [undefined, null, 42, {}, []]) expect(isOwnSourceFile(path)).toBe(false)
	})
})
