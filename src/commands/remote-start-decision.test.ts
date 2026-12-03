import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { stubFolder, stubStartFolder } from "../extensions/__mocks__/folder.js"
import {
	decideRemoteStart,
	emptyFolderReason,
	HOME_MODE_MESSAGE,
	homeFolderReason,
	type RemoteStartQuestions,
	startFolderLabel,
	worktreeFolder,
} from "./remote-start-decision.js"

describe("what a Remote session starts in", () => {
	const dirs: string[] = []
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
	})
	function repo(origin: boolean): string {
		const dir = mkdtempSync(join(tmpdir(), "decision-"))
		dirs.push(dir)
		const run = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" })
		run("init", "-q", "-b", "main")
		run("config", "user.email", "t@example.com")
		run("config", "user.name", "T")
		writeFileSync(join(dir, "a.txt"), "a")
		run("add", "a.txt")
		run("commit", "-q", "-m", "init")
		run("branch", "feature/checkout")
		if (origin) run("remote", "add", "origin", "https://github.com/acme/shop.git")
		return dir
	}
	function ask(...picks: Array<string | undefined>) {
		const say = vi.fn()
		const pick = vi.fn(async (_title: string, labels: string[]) => {
			const next = picks.shift()
			return next === undefined ? undefined : (labels.find((label) => label.startsWith(next)) ?? next)
		})
		return { questions: { say, pick } satisfies RemoteStartQuestions, say, pick }
	}

	describe("the reason a session starts where it does", () => {
		it("explains each home-folder case in one line, saying nothing is copied", () => {
			expect(homeFolderReason("no-origin")).toContain("no remote (origin)")
			expect(homeFolderReason("setting")).toContain("set to start in the home folder")
			for (const reason of ["no-origin", "setting", undefined] as const) {
				expect(homeFolderReason(reason).toLowerCase()).toContain("nothing is copied")
			}
		})

		it("the empty-folder start has its own one-line reason", () => {
			expect(emptyFolderReason()).toContain("isn't a git folder")
			expect(emptyFolderReason().toLowerCase()).toContain("nothing is copied")
		})
	})

	describe("folder labels", () => {
		it("names a worktree folder after the repo and branch, safe for a path", () => {
			expect(worktreeFolder("shop", "feature/checkout")).toBe("shop-feature-checkout")
			expect(worktreeFolder("shop", "fix: #12 login!")).toBe("shop-fix-12-login")
		})

		it("uses the displayed branch name, so master's worktree folder matches the branch shown as main", () => {
			expect(worktreeFolder("shop", "master")).toBe("shop-main")
			expect(startFolderLabel({ repoFolder: "shop", branch: "master", worktree: true })).toBe("~/shop-main")
		})

		it("labels the home, empty, main-checkout and worktree starts", () => {
			expect(startFolderLabel({ startsInHome: true })).toBe("~")
			expect(startFolderLabel({})).toBe("~")
			expect(startFolderLabel({ emptyFolder: "notes" })).toBe("~/sandbox/kimchi-studio/notes")
			expect(startFolderLabel({ repoFolder: "shop", branch: "main" })).toBe("~/shop")
			expect(startFolderLabel({ repoFolder: "shop", branch: "feature/checkout", worktree: true })).toBe(
				"~/shop-feature-checkout",
			)
		})
	})

	describe("git folder with an origin", () => {
		it("asks the branch, then worktree or main checkout, and returns both", async () => {
			const { questions, pick } = ask("feature", "Create a worktree")
			const start = await decideRemoteStart(repo(true), questions)
			expect(start).toEqual({ branch: "feature/checkout", repoFolder: "shop", worktree: true })
			expect(pick).toHaveBeenCalledTimes(2)
			expect(pick.mock.calls[1]?.[0]).toContain("~/shop is the main checkout")
		})

		it("main checkout: no worktree flag", async () => {
			const { questions } = ask("main", "Use the main checkout")
			expect(await decideRemoteStart(repo(true), questions)).toEqual({ branch: "main", repoFolder: "shop" })
		})

		it("backing out of either question returns nothing to start", async () => {
			expect(await decideRemoteStart(repo(true), ask(undefined).questions)).toBeUndefined()
			expect(await decideRemoteStart(repo(true), ask("main", undefined).questions)).toBeUndefined()
		})
	})

	describe("a folder with nothing to clone", () => {
		it("not a git folder: starts in an empty folder named after it, with a clear message", async () => {
			const dir = mkdtempSync(join(tmpdir(), "plain-"))
			dirs.push(dir)
			const { questions, say, pick } = ask()
			expect(await decideRemoteStart(dir, questions)).toEqual({ emptyFolder: basename(dir) })
			expect(pick).not.toHaveBeenCalled()
			expect(say).toHaveBeenCalledWith(
				expect.stringContaining(`empty folder (~/sandbox/kimchi-studio/${basename(dir)})`),
				"Starting in an empty folder",
			)
		})

		it("git folder without an origin: starts in the home folder", async () => {
			const { questions, say } = ask()
			expect(await decideRemoteStart(repo(false), questions)).toEqual({ startsInHome: true, homeReason: "no-origin" })
			expect(say).toHaveBeenCalledWith(expect.stringContaining("no remote (origin)"), expect.any(String))
		})
	})

	describe("the Remote-starts-in option", () => {
		it("home: starts in the home folder even inside a git repo with an origin, asking nothing", async () => {
			const restore = stubStartFolder("home")
			try {
				const { questions, say, pick } = ask()
				expect(await decideRemoteStart(repo(true), questions)).toEqual({ startsInHome: true, homeReason: "setting" })
				expect(pick).not.toHaveBeenCalled()
				expect(say).toHaveBeenCalledWith(HOME_MODE_MESSAGE, expect.any(String))
			} finally {
				restore()
			}
		})

		it("project (the default): applies the git rule", async () => {
			const restore = stubStartFolder("project")
			try {
				expect(await decideRemoteStart(repo(true), ask("main", "Use the main checkout").questions)).toMatchObject({
					repoFolder: "shop",
				})
			} finally {
				restore()
			}
		})
	})

	describe("when the demo host pretends the folder", () => {
		it("git: works from a plain folder, with sample branches", async () => {
			const restore = stubFolder("git")
			try {
				const dir = mkdtempSync(join(tmpdir(), "plain-"))
				dirs.push(dir)
				const { questions, pick } = ask("main", "Create a worktree")
				expect(await decideRemoteStart(dir, questions)).toMatchObject({
					branch: "main",
					worktree: true,
					repoFolder: "shop",
				})
				expect(pick.mock.calls[0]?.[1]).toEqual(["main (current)", "feature/checkout"])
			} finally {
				restore()
			}
		})
	})
})
