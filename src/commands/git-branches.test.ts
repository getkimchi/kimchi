import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { branchFromLabel, branchLabel, listLocalBranches } from "./git-branches.js"

describe("local branches seen in the folder", () => {
	const dirs: string[] = []
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
	})
	function repo(): string {
		const dir = mkdtempSync(join(tmpdir(), "branches-"))
		dirs.push(dir)
		const run = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" })
		run("init", "-q", "-b", "main")
		run("config", "user.email", "t@example.com")
		run("config", "user.name", "T")
		writeFileSync(join(dir, "a.txt"), "a")
		run("add", "a.txt")
		run("commit", "-q", "-m", "init")
		return dir
	}

	it("lists the current branch first, then the rest alphabetically", () => {
		const dir = repo()
		for (const name of ["zeta", "alpha"]) execFileSync("git", ["-C", dir, "branch", name], { stdio: "ignore" })
		expect(listLocalBranches(dir)).toEqual({ branches: ["main", "alpha", "zeta"], current: "main" })
	})

	it("is empty outside a git repo so the picker is skipped", () => {
		const dir = mkdtempSync(join(tmpdir(), "nogit-"))
		dirs.push(dir)
		expect(listLocalBranches(dir)).toEqual({ branches: [], current: undefined })
	})

	it("does not offer a detached HEAD as a branch", () => {
		const dir = repo()
		execFileSync("git", ["-C", dir, "checkout", "-q", "--detach"], { stdio: "ignore" })
		const result = listLocalBranches(dir)
		expect(result.current).toBeUndefined()
		expect(result.branches).toEqual(["main"])
	})

	it("round-trips the picker label", () => {
		expect(branchLabel("main", "main")).toBe("main (current)")
		expect(branchLabel("dev", "main")).toBe("dev")
		expect(branchFromLabel("main (current)")).toBe("main")
		expect(branchFromLabel("dev")).toBe("dev")
	})
})
