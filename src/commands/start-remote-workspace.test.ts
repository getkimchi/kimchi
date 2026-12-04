import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { stubAccount } from "../extensions/__mocks__/account.js"
import { stubStartFolder } from "../extensions/__mocks__/folder.js"
import { CREATE_WORKSPACE_CHOICE, remoteSetupQuestions } from "../extensions/remote-start-questionnaire.js"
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
	startInRememberedWorkspace,
} from "./start-remote-workspace.js"

vi.mock("./new-workspace.js", () => ({ runNewWorkspace: vi.fn(async () => undefined) }))

const dirs: string[] = []
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
	vi.unstubAllEnvs()
	vi.mocked(runNewWorkspace).mockClear()
	clearRemoteWorkspacePresentation()
})

function folder(origin: boolean): string {
	const dir = mkdtempSync(join(tmpdir(), "questionnaire-start-"))
	dirs.push(dir)
	const run = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" })
	run("init", "-q", "-b", "main")
	run("config", "user.email", "t@example.com")
	run("config", "user.name", "T")
	writeFileSync(join(dir, "a.txt"), "a")
	run("add", "a.txt")
	run("commit", "-q", "-m", "init")
	run("branch", "dev")
	if (origin) run("remote", "add", "origin", "https://github.com/acme/shop.git")
	return dir
}

/** Answer the real question definitions with stable IDs; no old clack selectors or label matching. */
function answers(values: Record<string, string> = {}, cancelled = false) {
	const seen: string[] = []
	const chooseSetup = vi.fn(async (cwd: string) => {
		const { questions, finish } = remoteSetupQuestions(cwd)
		seen.push(...questions.map((question) => question.label))
		if (cancelled) return undefined
		return finish(new Map(questions.map((question) => [question.id, values[question.id] ?? question.options[0].id])))
	})
	return { chooseSetup, seen }
}

describe("the shared new-Remote-session questionnaire", () => {
	it("shows Workspace, Branch, and Worktree together for several workspaces", async () => {
		const restore = stubAccount("many")
		try {
			const { chooseSetup, seen } = answers({ workspace: "billing-webhooks", branch: "dev", worktree: "yes" })
			await runStartRemoteWorkspacePrototype(folder(true), { chooseSetup })
			expect(seen).toEqual(["Workspace", "Branch", "Worktree"])
			expect(readRemoteWorkspacePresentation()).toEqual({
				workspaceName: "billing-webhooks",
				templateName: "team-backend",
				branch: "dev",
				worktree: true,
				repoFolder: "shop",
			})
		} finally {
			restore()
		}
	})

	it("keeps exactly one workspace out of the dialog but still asks Branch and Worktree", async () => {
		const restore = stubAccount("one")
		try {
			const { chooseSetup, seen } = answers({ branch: "dev", worktree: "yes" })
			await runStartRemoteWorkspacePrototype(folder(true), { chooseSetup })
			expect(seen).toEqual(["Branch", "Worktree"])
			expect(readRemoteWorkspacePresentation()).toMatchObject({
				workspaceName: SINGLE_WORKSPACE.workspaceName,
				branch: "dev",
				worktree: true,
				repoFolder: "shop",
			})
		} finally {
			restore()
		}
	})

	it("main checkout does not set worktree", async () => {
		const restore = stubAccount("one")
		try {
			const { chooseSetup } = answers({ branch: "main", worktree: "no" })
			await runStartRemoteWorkspacePrototype(folder(true), { chooseSetup })
			expect(readRemoteWorkspacePresentation()).toMatchObject({ branch: "main", repoFolder: "shop" })
			expect(readRemoteWorkspacePresentation()).not.toHaveProperty("worktree")
		} finally {
			restore()
		}
	})

	it("does not save branch/worktree as part of the remembered workspace", async () => {
		const restore = stubAccount("one")
		try {
			const { chooseSetup } = answers({ branch: "dev", worktree: "yes" })
			await runStartRemoteWorkspacePrototype(folder(true), { chooseSetup })
			expect(readWorkspacePreferences().startLocation).toBe("remote")
			expect(readWorkspacePreferences().defaultWorkspace).not.toHaveProperty("branch")
			expect(readWorkspacePreferences().defaultWorkspace).not.toHaveProperty("worktree")
		} finally {
			restore()
		}
	})

	it("Escape cancels the whole setup and starts nothing", async () => {
		const restore = stubAccount("one")
		try {
			const { chooseSetup } = answers({}, true)
			expect(await runStartRemoteWorkspacePrototype(folder(true), { chooseSetup })).toBe(130)
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
		} finally {
			restore()
		}
	})

	it("New workspace uses the existing console handoff", async () => {
		const restore = stubAccount("many")
		try {
			const chooseSetup = vi.fn(async () => CREATE_WORKSPACE_CHOICE as typeof CREATE_WORKSPACE_CHOICE)
			await runStartRemoteWorkspacePrototype("/repo/project", { chooseSetup })
			expect(runNewWorkspace).toHaveBeenCalledWith("/repo/project")
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
		} finally {
			restore()
		}
	})

	it("no workspace yet: console setup, no creation questionnaire", async () => {
		const restore = stubAccount("none")
		try {
			const { chooseSetup } = answers()
			await runStartRemoteWorkspacePrototype("/repo/project", { chooseSetup })
			expect(chooseSetup).not.toHaveBeenCalled()
			expect(runNewWorkspace).toHaveBeenCalledWith("/repo/project")
		} finally {
			restore()
		}
	})

	it("non-git folder: no questions, just its empty workspace folder", async () => {
		const restore = stubAccount("one")
		try {
			const dir = mkdtempSync(join(tmpdir(), "plain-start-"))
			dirs.push(dir)
			const { chooseSetup, seen } = answers()
			await runStartRemoteWorkspacePrototype(dir, { chooseSetup })
			expect(seen).toEqual([])
			expect(readRemoteWorkspacePresentation()).toMatchObject({ emptyFolder: basename(dir) })
			expect(readRemoteWorkspacePresentation()).not.toHaveProperty("branch")
		} finally {
			restore()
		}
	})

	it("git without an origin starts in the workspace home without questions", async () => {
		const restore = stubAccount("one")
		try {
			const { chooseSetup, seen } = answers()
			await runStartRemoteWorkspacePrototype(folder(false), { chooseSetup })
			expect(seen).toEqual([])
			expect(readRemoteWorkspacePresentation()).toMatchObject({ startsInHome: true, homeReason: "no-origin" })
		} finally {
			restore()
		}
	})

	it("home-folder setting skips the questions even in a git repository", async () => {
		const restoreAccount = stubAccount("one")
		const restoreFolder = stubStartFolder("home")
		try {
			const { chooseSetup, seen } = answers()
			await runStartRemoteWorkspacePrototype(folder(true), { chooseSetup })
			expect(seen).toEqual([])
			expect(readRemoteWorkspacePresentation()).toMatchObject({ startsInHome: true, homeReason: "setting" })
		} finally {
			restoreFolder()
			restoreAccount()
		}
	})

	it("a remembered workspace stays fixed; the question is only branch/worktree for git, or nothing otherwise", async () => {
		const workspace = SINGLE_WORKSPACE
		await startInRememberedWorkspace("/nonexistent-project", workspace)
		expect(readRemoteWorkspacePresentation()).toMatchObject({
			workspaceName: workspace.workspaceName,
			emptyFolder: "nonexistent-project",
		})
	})

	it("workspace discovery is unchanged: exactly one is used, several are offered", () => {
		const one = stubAccount("one")
		expect(existingWorkspaces()).toEqual([SINGLE_WORKSPACE])
		expect(soleWorkspace()).toEqual(SINGLE_WORKSPACE)
		one()
		const many = stubAccount("many")
		expect(existingWorkspaces()).toEqual(EXISTING_WORKSPACES)
		expect(soleWorkspace()).toBeUndefined()
		many()
	})
})
