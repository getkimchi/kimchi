import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { note } from "@clack/prompts"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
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
			// "/repo/project" does not exist, so there is no repo to clone: the session starts in the workspace home.
			expect(readRemoteWorkspacePresentation()).toEqual({
				workspaceName: "billing-webhooks",
				templateName: "team-backend",
				startsInHome: true,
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

		it("git + origin: asks which branch of that repo to start from and carries it", async () => {
			// The current branch comes first, then the rest alphabetically: main, dev. Choose the second one.
			const chooseBranch = vi.fn(async (branches: string[]) => branches[1] as string)
			await runStartRemoteWorkspacePrototype(folder("repo-with-origin"), {
				chooseWorkspace: async () => 0,
				chooseBranch,
			})
			expect(chooseBranch).toHaveBeenCalledWith(["main", "dev"], "main")
			expect(readRemoteWorkspacePresentation()?.branch).toBe("dev")
			expect(readRemoteWorkspacePresentation()?.startsInHome).toBeUndefined()
		})

		it("git + origin: does not save the branch as part of the remembered default", async () => {
			await runStartRemoteWorkspacePrototype(folder("repo-with-origin"), {
				chooseWorkspace: async () => 0,
				chooseBranch: async (branches) => branches[0] as string,
			})
			expect(readWorkspacePreferences().defaultWorkspace).not.toHaveProperty("branch")
		})

		it("git + origin: cancels without starting a session when the branch prompt is cancelled", async () => {
			const code = await runStartRemoteWorkspacePrototype(folder("repo-with-origin"), {
				chooseWorkspace: async () => 0,
				chooseBranch: async () => Symbol("cancel"),
			})
			expect(code).toBe(130)
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
		})

		it("not a git folder: no branch question, nothing copied, starts in the workspace home with a message", async () => {
			const chooseBranch = vi.fn()
			await runStartRemoteWorkspacePrototype(folder("plain"), { chooseWorkspace: async () => 0, chooseBranch })
			expect(chooseBranch).not.toHaveBeenCalled()
			expect(readRemoteWorkspacePresentation()).toMatchObject({ startsInHome: true })
			expect(readRemoteWorkspacePresentation()).not.toHaveProperty("branch")
			expect(vi.mocked(note)).toHaveBeenCalledWith(
				expect.stringContaining("isn't a git folder"),
				"Starting in the workspace's home folder",
			)
		})

		it("git without an origin: treated the same, and the message says it has no remote", async () => {
			const chooseBranch = vi.fn()
			await runStartRemoteWorkspacePrototype(folder("repo-no-origin"), { chooseWorkspace: async () => 0, chooseBranch })
			expect(chooseBranch).not.toHaveBeenCalled()
			expect(readRemoteWorkspacePresentation()).toMatchObject({ startsInHome: true })
			expect(vi.mocked(note)).toHaveBeenCalledWith(expect.stringContaining("no remote (origin)"), expect.any(String))
		})
	})

	asAccount("one", () => {
		it("is the default, expected case", () => {
			expect(existingWorkspaces()).toEqual([SINGLE_WORKSPACE])
			expect(soleWorkspace()).toEqual(SINGLE_WORKSPACE)
		})

		it("uses the one workspace without a chooser, then asks for the branch", async () => {
			const chooseWorkspace = vi.fn(async () => 1)
			const chooseBranch = vi.fn(async (branches: string[]) => branches[0] as string)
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
			await runStartRemoteWorkspacePrototype(dir, { chooseWorkspace, chooseBranch })
			rmSync(dir, { recursive: true, force: true })
			expect(chooseWorkspace).not.toHaveBeenCalled()
			expect(chooseBranch).toHaveBeenCalledOnce()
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
