import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { stubAccount } from "../extensions/__mocks__/account.js"
import { stubStartFolder } from "../extensions/__mocks__/folder.js"
import { remoteSetupQuestions } from "../extensions/remote-start-questionnaire.js"
import {
	clearRemoteWorkspacePresentation,
	readRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"
import { readWorkspacePreferences } from "../extensions/remote-workspace-prototype-preferences.js"
import { runNewWorkspace } from "./new-workspace.js"
import {
	existingWorkspaces,
	resolveDefaultRemoteWorkspace,
	runStartRemoteWorkspacePrototype,
	SINGLE_WORKSPACE,
	soleWorkspace,
	startInRememberedWorkspace,
	startRemoteSessionImmediately,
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
	it("keeps exactly one workspace out of the dialog but still asks Branch", async () => {
		const restore = stubAccount("one")
		try {
			const { chooseSetup, seen } = answers({ branch: "dev" })
			await runStartRemoteWorkspacePrototype(folder(true), { chooseSetup })
			expect(seen).toEqual(["Branch"])
			expect(readRemoteWorkspacePresentation()).toMatchObject({
				workspaceName: SINGLE_WORKSPACE.workspaceName,
				branch: "dev",
				repoFolder: "shop",
			})
		} finally {
			restore()
		}
	})

	it("does not save branch as part of the remembered workspace", async () => {
		const restore = stubAccount("one")
		try {
			const { chooseSetup } = answers({ branch: "dev" })
			await runStartRemoteWorkspacePrototype(folder(true), { chooseSetup })
			expect(readWorkspacePreferences().startLocation).toBe("remote")
			expect(readWorkspacePreferences().defaultWorkspace).not.toHaveProperty("branch")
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

	it("a remembered workspace stays fixed; the question is only branch for git", async () => {
		const workspace = SINGLE_WORKSPACE
		await startInRememberedWorkspace("/nonexistent-project", workspace)
		expect(readRemoteWorkspacePresentation()).toMatchObject({
			workspaceName: workspace.workspaceName,
			emptyFolder: "nonexistent-project",
		})
	})

	it("workspace discovery: exactly one is used, or none when the account has none", () => {
		const one = stubAccount("one")
		expect(existingWorkspaces()).toEqual([SINGLE_WORKSPACE])
		expect(soleWorkspace()).toEqual(SINGLE_WORKSPACE)
		one()
		const none = stubAccount("none")
		expect(existingWorkspaces()).toEqual([])
		expect(soleWorkspace()).toBeUndefined()
		none()
	})
})

describe("immediate Remote start", () => {
	it("uses the remembered default workspace with current-branch defaults and asks nothing", async () => {
		const restore = stubAccount("many")
		try {
			const dir = folder(true)
			const code = await startRemoteSessionImmediately(dir, {
				startLocation: "remote",
				defaultWorkspace: {
					workspaceName: "payments-api",
					templateName: "team-backend",
					pinned: true,
				},
			})
			expect(code).toBeUndefined()
			expect(readRemoteWorkspacePresentation()).toMatchObject({
				workspaceName: "payments-api",
				templateName: "team-backend",
				branch: "main",
				repoFolder: "shop",
			})
			expect(readWorkspacePreferences().defaultWorkspace?.workspaceName).toBe("payments-api")
		} finally {
			restore()
		}
	})

	it("falls back to the sole workspace when nothing is remembered", async () => {
		const restore = stubAccount("one")
		try {
			expect(resolveDefaultRemoteWorkspace({ startLocation: "ask" })).toEqual({
				workspaceName: SINGLE_WORKSPACE.workspaceName,
				templateName: SINGLE_WORKSPACE.templateName,
			})
			await startRemoteSessionImmediately("/nonexistent-plain-folder", { startLocation: "ask" })
			expect(readRemoteWorkspacePresentation()).toMatchObject({
				workspaceName: SINGLE_WORKSPACE.workspaceName,
				emptyFolder: "nonexistent-plain-folder",
			})
		} finally {
			restore()
		}
	})

	it("hands off to create when the account has no workspaces", async () => {
		const restore = stubAccount("none")
		try {
			await startRemoteSessionImmediately("/repo/project", { startLocation: "ask" })
			expect(runNewWorkspace).toHaveBeenCalledWith("/repo/project")
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
		} finally {
			restore()
		}
	})
})
