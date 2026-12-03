import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { mockFolder } from "./remote-workspace-prototype-folder.js"

describe("mock folder override", () => {
	const dirs: string[] = []
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
	})
	function file(contents: string): string {
		const dir = mkdtempSync(join(tmpdir(), "folder-override-"))
		dirs.push(dir)
		const path = join(dir, "folder.json")
		writeFileSync(path, contents)
		return path
	}

	it("uses the real folder when nothing is set", () => {
		expect(mockFolder(undefined)).toBeUndefined()
		expect(mockFolder("/nonexistent/folder.json")).toBeUndefined()
		expect(mockFolder(file("not json"))).toBeUndefined()
		expect(mockFolder(file(JSON.stringify({ folder: "something-else" })))).toBeUndefined()
	})

	it("reads git and not-git", () => {
		expect(mockFolder(file(JSON.stringify({ folder: "git" })))).toBe("git")
		expect(mockFolder(file(JSON.stringify({ folder: "not-git" })))).toBe("not-git")
	})
})
