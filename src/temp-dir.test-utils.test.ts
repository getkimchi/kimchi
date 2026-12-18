import { existsSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import { testTempDir } from "./temp-dir.test-utils.js"

describe("testTempDir", () => {
	let created: string | undefined

	it("creates a fresh directory under the OS temp dir", () => {
		created = testTempDir("temp-dir-test-utils-")
		expect(existsSync(created)).toBe(true)
		expect(dirname(created)).toBe(tmpdir())
		writeFileSync(join(created, "file.txt"), "contents")
	})

	it("removes that directory, contents included, once the test that created it finishes", () => {
		expect(created).toBeDefined()
		expect(existsSync(created ?? "")).toBe(false)
	})
})
