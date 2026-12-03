import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { accountHasWorkspaces, accountWorkspaces } from "./remote-workspace-prototype-account.js"

describe("prototype account state", () => {
	const dirs: string[] = []
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
	})
	function file(contents: string): string {
		const dir = mkdtempSync(join(tmpdir(), "account-"))
		dirs.push(dir)
		const path = join(dir, "account.json")
		writeFileSync(path, contents)
		return path
	}

	it("assumes the user has workspaces unless told otherwise", () => {
		expect(accountHasWorkspaces(undefined)).toBe(true)
		expect(accountHasWorkspaces("/nonexistent/account.json")).toBe(true)
		expect(accountHasWorkspaces(file("not json"))).toBe(true)
		expect(accountHasWorkspaces(file(JSON.stringify({ workspaces: "some" })))).toBe(true)
	})

	it("reports a new user with no workspaces", () => {
		expect(accountHasWorkspaces(file(JSON.stringify({ workspaces: "none" })))).toBe(false)
	})

	it("recognises a user who just created their first workspace in the console", () => {
		const path = file(JSON.stringify({ workspaces: "created" }))
		expect(accountWorkspaces(path)).toBe("created")
		expect(accountHasWorkspaces(path)).toBe(true)
	})
})
