import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
			expect(readRemoteWorkspacePresentation()).toEqual({
				workspaceName: "billing-webhooks",
				templateName: "team-backend",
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

	describe("choosing a branch from the folder", () => {
		const cwd = process.cwd()
		it("asks which local branch to start from and carries it on the presentation", async () => {
			const chooseBranch = vi.fn(async (branches: string[]) => branches[branches.length - 1] as string)
			await runStartRemoteWorkspacePrototype(cwd, { chooseWorkspace: async () => 0, chooseBranch })
			expect(chooseBranch).toHaveBeenCalledOnce()
			expect(readRemoteWorkspacePresentation()?.branch).toBeTruthy()
		})

		it("does not save the branch as part of the remembered default", async () => {
			await runStartRemoteWorkspacePrototype(cwd, {
				chooseWorkspace: async () => 0,
				chooseBranch: async (branches) => branches[0] as string,
			})
			expect(readWorkspacePreferences().defaultWorkspace).not.toHaveProperty("branch")
		})

		it("cancels without starting a session when the branch prompt is cancelled", async () => {
			const code = await runStartRemoteWorkspacePrototype(cwd, {
				chooseWorkspace: async () => 0,
				chooseBranch: async () => Symbol("cancel"),
			})
			expect(code).toBe(130)
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
		})

		it("skips the branch prompt when the folder has no git branches", async () => {
			const chooseBranch = vi.fn()
			await runStartRemoteWorkspacePrototype("/nonexistent-folder", { chooseWorkspace: async () => 0, chooseBranch })
			expect(chooseBranch).not.toHaveBeenCalled()
			expect(readRemoteWorkspacePresentation()).toMatchObject({ workspaceName: "storefront-redesign" })
			expect(readRemoteWorkspacePresentation()).not.toHaveProperty("branch")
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
			await runStartRemoteWorkspacePrototype(process.cwd(), { chooseWorkspace, chooseBranch })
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
