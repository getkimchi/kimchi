import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ACCOUNT_PATH_ENV } from "../extensions/remote-workspace-prototype-account.js"
import {
	clearRemoteWorkspacePresentation,
	readRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"
import { runNewWorkspace } from "./new-workspace.js"
import { runStartRemoteWorkspacePrototype } from "./start-remote-workspace.js"

vi.mock("./new-workspace.js", () => ({ runNewWorkspace: vi.fn(async () => undefined) }))

describe("start a remote session", () => {
	beforeEach(() => clearRemoteWorkspacePresentation())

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
})
