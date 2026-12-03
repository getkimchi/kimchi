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

	it("assumes exactly one workspace unless told otherwise", () => {
		expect(accountWorkspaces(undefined)).toBe("one")
		expect(accountWorkspaces("/nonexistent/account.json")).toBe("one")
		expect(accountWorkspaces(file("not json"))).toBe("one")
		expect(accountWorkspaces(file(JSON.stringify({ workspaces: "one" })))).toBe("one")
		expect(accountHasWorkspaces(undefined)).toBe(true)
	})

	it("reports several workspaces, and a new user with none", () => {
		expect(accountWorkspaces(file(JSON.stringify({ workspaces: "many" })))).toBe("many")
		expect(accountWorkspaces(file(JSON.stringify({ workspaces: "none" })))).toBe("none")
		expect(accountHasWorkspaces(file(JSON.stringify({ workspaces: "none" })))).toBe(false)
		expect(accountHasWorkspaces(file(JSON.stringify({ workspaces: "many" })))).toBe(true)
	})

	it("still reads state files written by the earlier prototype", () => {
		expect(accountWorkspaces(file(JSON.stringify({ workspaces: "some" })))).toBe("many")
		expect(accountWorkspaces(file(JSON.stringify({ workspaces: "created" })))).toBe("one")
	})
})
