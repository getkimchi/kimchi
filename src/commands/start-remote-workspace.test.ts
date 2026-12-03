import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { note } from "@clack/prompts"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { stubStartFolder } from "../extensions/__mocks__/folder.js"
import { ACCOUNT_PATH_ENV, type AccountWorkspaces } from "../extensions/remote-workspace-prototype-account.js"
import {
	clearRemoteWorkspacePresentation,
	readRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"
import { readWorkspacePreferences } from "../extensions/remote-workspace-prototype-preferences.js"
import { runNewWorkspace } from "./new-workspace.js"
import {
	EXISTING_WORKSPACES,
	existingWorkspaces,
	runStartRemoteWorkspacePrototype,
	SINGLE_WORKSPACE,
	soleWorkspace,
} from "./start-remote-workspace.js"

vi.mock("@clack/prompts", async (importOriginal) => ({
	...(await importOriginal()),
	isCancel: (value: unknown) => typeof value === "symbol",
	note: vi.fn(),
}))
vi.mock("./new-workspace.js", () => ({ runNewWorkspace: vi.fn(async () => undefined) }))

/** Run a block of tests as an account in the given state. */
function asAccount(state: AccountWorkspaces, body: () => void): void {
	describe(`account with ${state} workspace(s)`, () => {
		let dir: string
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "account-"))
			writeFileSync(join(dir, "account.json"), JSON.stringify({ workspaces: state }))
			vi.stubEnv(ACCOUNT_PATH_ENV, join(dir, "account.json"))
			vi.mocked(runNewWorkspace).mockClear()
		})
		afterEach(() => {
			vi.unstubAllEnvs()
			rmSync(dir, { recursive: true, force: true })
		})
		body()
	})
}

describe("start a remote session", () => {
	beforeEach(() => clearRemoteWorkspacePresentation())

	asAccount("many", () => {
		it("lets the user choose an existing workspace instead of creating a new one", async () => {
			await runStartRemoteWorkspacePrototype("/repo/project", { chooseWorkspace: async () => 1 })
			// "/repo/project" does not exist, so there is no repo to clone: the session starts in an empty folder.
			expect(readRemoteWorkspacePresentation()).toEqual({
				workspaceName: "billing-webhooks",
				templateName: "team-backend",
				emptyFolder: "project",
			})
		})

		it("only asks for a template and name when creating a new workspace", async () => {
			await runStartRemoteWorkspacePrototype("/repo/project", { chooseWorkspace: async () => "new" })
			expect(runNewWorkspace).toHaveBeenCalledWith("/repo/project")
		})

		it("cancels before selecting a workspace", async () => {
			const code = await runStartRemoteWorkspacePrototype("/repo/project", {
				chooseWorkspace: async () => Symbol("cancel"),
			})
			expect(code).toBe(130)
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
		})
	})

	describe("when the account has no workspaces yet", () => {
		let dir: string
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "account-"))
			writeFileSync(join(dir, "account.json"), JSON.stringify({ workspaces: "none" }))
			vi.stubEnv(ACCOUNT_PATH_ENV, join(dir, "account.json"))
			vi.mocked(runNewWorkspace).mockClear()
		})
		afterEach(() => {
			vi.unstubAllEnvs()
			rmSync(dir, { recursive: true, force: true })
		})

		it("skips the workspace chooser and goes straight to console setup", async () => {
			const chooseWorkspace = vi.fn(async () => 0)
			await runStartRemoteWorkspacePrototype("/repo/project", { chooseWorkspace })
			expect(chooseWorkspace).not.toHaveBeenCalled()
			expect(runNewWorkspace).toHaveBeenCalledWith("/repo/project")
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
		})
	})

	describe("what the session starts from, decided by the folder", () => {
		const made: string[] = []
		beforeEach(() => vi.mocked(note).mockClear())
		afterEach(() => {
			for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
		})
		function folder(kind: "repo-with-origin" | "repo-no-origin" | "plain"): string {
			const dir = mkdtempSync(join(tmpdir(), `folder-${kind}-`))
			made.push(dir)
			if (kind === "plain") return dir
			const run = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" })
			run("init", "-q", "-b", "main")
			run("config", "user.email", "t@example.com")
			run("config", "user.name", "T")
			writeFileSync(join(dir, "a.txt"), "a")
			run("add", "a.txt")
			run("commit", "-q", "-m", "init")
			run("branch", "dev")
			if (kind === "repo-with-origin") run("remote", "add", "origin", "https://github.com/acme/shop.git")
			return dir
		}

		/** Answer the start questions in order, recording what was asked. */
		function answers(...picks: Array<string | undefined | symbol>) {
			const asked: Array<{ title: string; labels: string[] }> = []
			const chooseStartOption = vi.fn(async (title: string, labels: string[]) => {
				asked.push({ title, labels })
				const next = picks.shift()
				return (typeof next === "string" ? (labels.find((label) => label.startsWith(next)) ?? next) : next) as
					| string
					| symbol
			})
			return { asked, chooseStartOption }
		}

		it("git + origin: asks the branch, then worktree or main checkout, and carries both", async () => {
			const { asked, chooseStartOption } = answers("dev", "Create a worktree")
			await runStartRemoteWorkspacePrototype(folder("repo-with-origin"), {
				chooseWorkspace: async () => 0,
				chooseStartOption,
			})
			expect(asked).toHaveLength(2)
			expect(asked[0]?.title).toContain("Which branch")
			expect(asked[0]?.labels).toEqual(["main (current)", "dev"])
			expect(asked[1]?.title).toContain("How should dev be set up?")
			expect(asked[1]?.labels).toEqual(["Use the main checkout", "Create a worktree for this branch"])
			expect(readRemoteWorkspacePresentation()).toMatchObject({ branch: "dev", worktree: true, repoFolder: "shop" })
			expect(readRemoteWorkspacePresentation()?.startsInHome).toBeUndefined()
		})

		it("git + origin: main checkout means no worktree", async () => {
			const { chooseStartOption } = answers("main", "Use the main checkout")
			await runStartRemoteWorkspacePrototype(folder("repo-with-origin"), {
				chooseWorkspace: async () => 0,
				chooseStartOption,
			})
			expect(readRemoteWorkspacePresentation()).toMatchObject({ branch: "main", repoFolder: "shop" })
			expect(readRemoteWorkspacePresentation()).not.toHaveProperty("worktree")
		})

		it("git + origin: does not save the branch or worktree choice as part of the remembered default", async () => {
			const { chooseStartOption } = answers("dev", "Create a worktree")
			await runStartRemoteWorkspacePrototype(folder("repo-with-origin"), {
				chooseWorkspace: async () => 0,
				chooseStartOption,
			})
			const saved = readWorkspacePreferences().defaultWorkspace
			expect(saved).not.toHaveProperty("branch")
			expect(saved).not.toHaveProperty("worktree")
		})

		it("git + origin: backing out of either question starts nothing", async () => {
			for (const picks of [[Symbol("cancel")], ["dev", Symbol("cancel")]] as Array<Array<string | symbol>>) {
				clearRemoteWorkspacePresentation()
				const { chooseStartOption } = answers(...picks)
				const code = await runStartRemoteWorkspacePrototype(folder("repo-with-origin"), {
					chooseWorkspace: async () => 0,
					chooseStartOption,
				})
				expect(code).toBe(130)
				expect(readRemoteWorkspacePresentation()).toBeUndefined()
			}
		})

		it("not a git folder: no questions, a clear message, and the session starts in an empty folder", async () => {
			const { chooseStartOption } = answers()
			const dir = folder("plain")
			await runStartRemoteWorkspacePrototype(dir, { chooseWorkspace: async () => 0, chooseStartOption })
			expect(chooseStartOption).not.toHaveBeenCalled()
			expect(readRemoteWorkspacePresentation()).toMatchObject({ emptyFolder: basename(dir) })
			expect(readRemoteWorkspacePresentation()).not.toHaveProperty("branch")
			expect(vi.mocked(note)).toHaveBeenCalledWith(
				expect.stringContaining("isn't a git folder"),
				"Starting in an empty folder",
			)
			expect(vi.mocked(note)).toHaveBeenCalledWith(
				expect.stringContaining(`empty folder (~/sandbox/kimchi-studio/${basename(dir)})`),
				expect.any(String),
			)
		})

		it("git without an origin: starts in the home folder, and the message says it has no remote", async () => {
			const { chooseStartOption } = answers()
			await runStartRemoteWorkspacePrototype(folder("repo-no-origin"), {
				chooseWorkspace: async () => 0,
				chooseStartOption,
			})
			expect(chooseStartOption).not.toHaveBeenCalled()
			expect(readRemoteWorkspacePresentation()).toMatchObject({ startsInHome: true })
			expect(vi.mocked(note)).toHaveBeenCalledWith(expect.stringContaining("no remote (origin)"), expect.any(String))
		})

		describe("the Remote-starts-in setting set to the home folder", () => {
			let restore = () => {}
			beforeEach(() => {
				restore = stubStartFolder("home")
			})
			afterEach(() => restore())

			it("starts in the home folder even inside a git repo with an origin, asking nothing", async () => {
				const { chooseStartOption } = answers()
				await runStartRemoteWorkspacePrototype(folder("repo-with-origin"), {
					chooseWorkspace: async () => 0,
					chooseStartOption,
				})
				expect(chooseStartOption).not.toHaveBeenCalled()
				expect(readRemoteWorkspacePresentation()).toMatchObject({ startsInHome: true })
				expect(vi.mocked(note)).toHaveBeenCalledWith(
					expect.stringContaining("set to start in the workspace's home folder"),
					expect.any(String),
				)
			})
		})
	})

	asAccount("one", () => {
		it("is the default, expected case", () => {
			expect(existingWorkspaces()).toEqual([SINGLE_WORKSPACE])
			expect(soleWorkspace()).toEqual(SINGLE_WORKSPACE)
		})

		it("uses the one workspace without a chooser, then asks for the branch", async () => {
			const chooseWorkspace = vi.fn(async () => 1)
			const chooseStartOption = vi.fn(async (_title: string, labels: string[]) => labels[0] as string)
			const dir = mkdtempSync(join(tmpdir(), "folder-one-"))
			execFileSync("git", ["-C", dir, "init", "-q", "-b", "main"], { stdio: "ignore" })
			execFileSync(
				"git",
				["-C", dir, "-c", "user.email=t@e.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "i"],
				{ stdio: "ignore" },
			)
			execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/acme/shop.git"], {
				stdio: "ignore",
			})
			await runStartRemoteWorkspacePrototype(dir, { chooseWorkspace, chooseStartOption })
			rmSync(dir, { recursive: true, force: true })
			expect(chooseWorkspace).not.toHaveBeenCalled()
			expect(chooseStartOption).toHaveBeenCalledTimes(2)
			expect(readRemoteWorkspacePresentation()).toMatchObject({
				workspaceName: SINGLE_WORKSPACE.workspaceName,
				templateName: SINGLE_WORKSPACE.templateName,
			})
		})

		it("works the same when coming back from creating that workspace in the console", async () => {
			const chooseWorkspace = vi.fn(async () => 0)
			await runStartRemoteWorkspacePrototype("/nonexistent-folder", { chooseWorkspace })
			expect(chooseWorkspace).not.toHaveBeenCalled()
			expect(readWorkspacePreferences()).toMatchObject({
				startLocation: "remote",
				defaultWorkspace: { workspaceName: SINGLE_WORKSPACE.workspaceName },
			})
		})
	})

	asAccount("many", () => {
		it("only asks which workspace when there really are several", async () => {
			expect(existingWorkspaces()).toEqual(EXISTING_WORKSPACES)
			expect(soleWorkspace()).toBeUndefined()
			const chooseWorkspace = vi.fn(async () => 0)
			await runStartRemoteWorkspacePrototype("/nonexistent-folder", { chooseWorkspace })
			expect(chooseWorkspace).toHaveBeenCalledOnce()
		})
	})
})
