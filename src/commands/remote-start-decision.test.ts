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
			expect(homeFolderReason("scratch")).toContain("from scratch")
			for (const reason of ["no-origin", "setting", "scratch", undefined] as const) {
				expect(homeFolderReason(reason).toLowerCase()).toContain("nothing is copied")
			}
		})

		it("the empty-folder start has its own one-line reason", () => {
			expect(emptyFolderReason()).toContain("isn't a git folder")
			expect(emptyFolderReason().toLowerCase()).toContain("nothing is copied")
		})
	})

	describe("folder labels", () => {
		it("labels the home, empty, and repo clone starts", () => {
			expect(startFolderLabel({ startsInHome: true })).toBe("~/sandbox")
			expect(startFolderLabel({})).toBe("~/sandbox")
			expect(startFolderLabel({ emptyFolder: "notes" })).toBe("~/sandbox/kimchi/notes")
			expect(startFolderLabel({ emptyFolder: "my notes!" })).toBe("~/sandbox/kimchi/my-notes")
			expect(startFolderLabel({ repoFolder: "shop", branch: "main" })).toBe("~/shop")
			expect(startFolderLabel({ repoFolder: "shop", branch: "feature/checkout" })).toBe("~/shop")
		})
	})

	describe("git folder with an origin", () => {
		it("asks the branch and returns it with the repo folder", async () => {
			const { questions, pick } = ask("feature")
			const start = await decideRemoteStart(repo(true), questions)
			expect(start).toEqual({ branch: "feature/checkout", repoFolder: "shop" })
			expect(pick).toHaveBeenCalledTimes(1)
		})

		it("picks main when that branch is chosen", async () => {
			const { questions } = ask("main")
			expect(await decideRemoteStart(repo(true), questions)).toEqual({ branch: "main", repoFolder: "shop" })
		})

		it("backing out of the branch question returns nothing to start", async () => {
			expect(await decideRemoteStart(repo(true), ask(undefined).questions)).toBeUndefined()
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
				expect.stringContaining(`empty folder (~/sandbox/kimchi/${basename(dir)})`),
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
				expect(await decideRemoteStart(repo(true), ask("main").questions)).toMatchObject({
					repoFolder: "shop",
					branch: "main",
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
				const { questions, pick } = ask("main")
				expect(await decideRemoteStart(dir, questions)).toMatchObject({
					branch: "main",
					repoFolder: "shop",
				})
				expect(pick.mock.calls[0]?.[1]).toEqual(["main (current)", "feature/checkout"])
			} finally {
				restore()
			}
		})
	})
})
