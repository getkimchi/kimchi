import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { changedSince, stampSource } from "./source.ts"

function repo(): { dir: string; git: (...args: string[]) => string } {
	const dir = mkdtempSync(join(tmpdir(), "pi-source-"))
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
			cwd: dir,
			encoding: "utf8",
		}).trim()
	git("init", "-q", "-b", "master")
	writeFileSync(join(dir, "a.ts"), "1")
	git("add", "-A")
	git("commit", "-qm", "one", "--no-verify")
	git("update-ref", "refs/remotes/origin/master", "HEAD")
	return { dir, git }
}

describe("source stamp", () => {
	it("records the commit, the master base and an unchanged tree", () => {
		const { dir, git } = repo()
		const stamp = stampSource(dir)
		expect(stamp.commit).toBe(git("rev-parse", "HEAD"))
		expect(stamp.base).toBe(git("rev-parse", "origin/master"))
		expect(changedSince(dir, stamp)).toEqual([])
		expect(git("status", "--porcelain")).toBe("")
	})

	it("reports committed, uncommitted and new files", () => {
		const { dir, git } = repo()
		const stamp = stampSource(dir)
		writeFileSync(join(dir, "a.ts"), "2")
		git("commit", "-qam", "two", "--no-verify")
		writeFileSync(join(dir, "b.ts"), "new")
		expect(changedSince(dir, stamp)).toEqual(["a.ts", "b.ts"])
	})

	it("ignores the review files and docs an upgrade writes after its checks", () => {
		const { dir } = repo()
		const stamp = stampSource(dir)
		mkdirSync(join(dir, "scripts/pi-upgrade"), { recursive: true })
		writeFileSync(join(dir, "scripts/pi-upgrade/surface.lock.json"), "{}")
		writeFileSync(join(dir, "NOTES.md"), "x")
		expect(changedSince(dir, stamp)).toEqual([])
	})

	it("names the commit when the recorded tree is gone", () => {
		const { dir } = repo()
		const stamp = { ...stampSource(dir), tree: "0".repeat(40) }
		expect(changedSince(dir, stamp)).toEqual(["(tested tree is no longer in this repository)"])
	})
})
