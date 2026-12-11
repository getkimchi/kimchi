import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { isBranchOnOrigin } from "./origin-branch.js"

describe("isBranchOnOrigin", () => {
	let repo: string
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" })

	beforeAll(() => {
		repo = mkdtempSync(join(tmpdir(), "rw-origin-"))
		git("init", "-q", "-b", "main")
		git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init")
		// A remote-tracking ref without a real remote: the check is offline.
		git("update-ref", "refs/remotes/origin/main", "HEAD")
	})

	afterAll(() => {
		rmSync(repo, { recursive: true, force: true })
	})

	it("is true for a branch with a remote-tracking ref", async () => {
		await expect(isBranchOnOrigin(repo, "main")).resolves.toBe(true)
	})

	it("is false for a local-only branch", async () => {
		await expect(isBranchOnOrigin(repo, "feature")).resolves.toBe(false)
	})

	it("is false outside a git repo", async () => {
		const plain = mkdtempSync(join(tmpdir(), "rw-plain-"))
		writeFileSync(join(plain, "f"), "x")
		try {
			await expect(isBranchOnOrigin(plain, "main")).resolves.toBe(false)
		} finally {
			rmSync(plain, { recursive: true, force: true })
		}
	})
})
