import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { stubFolder } from "../extensions/__mocks__/folder.js"
import { displayBranch } from "../extensions/remote-workspace-prototype-context.js"
import {
	branchFromLabel,
	branchLabel,
	emptyFolderMessage,
	homeFolderMessage,
	listLocalBranches,
	planRemoteFolder,
	WORKSPACE_HOME_FOLDER,
} from "./git-branches.js"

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

	it("round-trips the picker label back to the real branch name", () => {
		const branches = ["main", "dev"]
		expect(branchLabel("main", "main")).toBe("main (current)")
		expect(branchLabel("dev", "main")).toBe("dev")
		expect(branchFromLabel("main (current)", branches, "main")).toBe("main")
		expect(branchFromLabel("dev", branches, "main")).toBe("dev")
		expect(branchFromLabel("nope", branches, "main")).toBeUndefined()
	})

	describe("showing master as main (display only)", () => {
		it("renames only the default branch's displayed name", () => {
			expect(displayBranch("master")).toBe("main")
			expect(displayBranch("main")).toBe("main")
			expect(displayBranch("master-backup")).toBe("master-backup")
			expect(displayBranch("feature/master")).toBe("feature/master")
		})

		it("labels master as main, keeping the current marker", () => {
			expect(branchLabel("master", "master")).toBe("main (current)")
			expect(branchLabel("master", "dev")).toBe("main")
		})

		it("still returns the REAL name when the user picks the displayed one", () => {
			const branches = ["dev", "master"]
			expect(branchFromLabel("main", branches, "dev")).toBe("master")
			expect(branchFromLabel("main (current)", ["master", "dev"], "master")).toBe("master")
		})

		it("never changes what git reports", () => {
			const dir = repo()
			execFileSync("git", ["-C", dir, "branch", "-m", "main", "master"], { stdio: "ignore" })
			expect(listLocalBranches(dir)).toEqual({ branches: ["master"], current: "master" })
		})
	})

	describe("what a Remote session gets from the folder", () => {
		it("clones the repo when it is a git folder with an origin, and offers its branches", () => {
			const dir = repo()
			execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/acme/shop.git"], {
				stdio: "ignore",
			})
			expect(planRemoteFolder(dir)).toEqual({
				kind: "repo",
				originUrl: "https://github.com/acme/shop.git",
				branches: ["main"],
				current: "main",
			})
		})

		it("starts in an empty folder named after it when the folder is not a git folder", () => {
			const dir = mkdtempSync(join(tmpdir(), "plain-"))
			dirs.push(dir)
			expect(planRemoteFolder(dir)).toEqual({ kind: "empty", folder: basename(dir) })
		})

		it("starts in the workspace home when it is a git repo without an origin", () => {
			expect(planRemoteFolder(repo())).toEqual({ kind: "home", reason: "no-origin" })
		})

		describe("when the demo host pretends what the folder is", () => {
			let restore = () => {}
			afterEach(() => restore())

			it("not-git: starts in an empty folder even inside a real git repo with an origin", () => {
				const dir = repo()
				execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/acme/shop.git"], {
					stdio: "ignore",
				})
				restore = stubFolder("not-git")
				expect(planRemoteFolder(dir)).toEqual({ kind: "empty", folder: basename(dir) })
			})

			it("git: offers a repo even in a plain folder, using sample branches since it has none", () => {
				const dir = mkdtempSync(join(tmpdir(), "plain-"))
				dirs.push(dir)
				restore = stubFolder("git")
				expect(planRemoteFolder(dir)).toMatchObject({
					kind: "repo",
					branches: ["main", "feature/checkout"],
					current: "main",
				})
			})

			it("git: prefers the folder's real branches when it has them", () => {
				const dir = repo()
				execFileSync("git", ["-C", dir, "branch", "dev"], { stdio: "ignore" })
				restore = stubFolder("git")
				expect(planRemoteFolder(dir)).toMatchObject({ kind: "repo", branches: ["main", "dev"], current: "main" })
			})
		})

		it("says plainly why, that nothing is copied, and where the session starts", () => {
			const noOrigin = homeFolderMessage()
			expect(noOrigin).toContain("no remote (origin)")
			expect(noOrigin).toContain("Nothing from your computer is copied")
			expect(noOrigin).toContain(`home folder (${WORKSPACE_HOME_FOLDER})`)
		})

		it("the not-a-git-folder message names the empty folder after the local one", () => {
			const message = emptyFolderMessage("notes")
			expect(message).toContain("isn't a git folder")
			expect(message).toContain("Nothing from your computer is copied")
			expect(message).toContain("empty folder (~/sandbox/kimchi-studio/notes)")
		})
	})
})
