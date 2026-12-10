import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { note, spinner } from "@clack/prompts"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ACCOUNT_PATH_ENV, accountWorkspaces } from "../extensions/remote-workspace-prototype-account.js"
import {
	clearRemoteWorkspacePresentation,
	readRemoteWorkspacePresentation,
	setRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"
import { PREFERENCES_PATH_ENV, readWorkspacePreferences } from "../extensions/remote-workspace-prototype-preferences.js"
import {
	CREATE_WORKSPACE_PATH,
	NO_WORKSPACE_MESSAGE,
	newWorkspaceConsoleUrl,
	runNewWorkspacePrototype,
	WORKSPACE_CREATE_WAIT_MS,
	WORKSPACES_PAGE_PATH,
	workspacesPageUrl,
} from "./new-workspace.js"

vi.mock("@clack/prompts", async (importOriginal) => ({
	...(await importOriginal()),
	note: vi.fn(),
	spinner: vi.fn(() => ({ start: vi.fn(), stop: vi.fn() })),
	log: { info: vi.fn() },
}))

describe("workspace configuration in the console", () => {
	beforeEach(() => {
		clearRemoteWorkspacePresentation()
		vi.unstubAllEnvs()
		vi.mocked(note).mockClear()
		vi.mocked(spinner).mockClear()
	})

	it("points creation at its own constant, currently the workspaces page", () => {
		expect(CREATE_WORKSPACE_PATH).toBe(WORKSPACES_PAGE_PATH)
		expect(newWorkspaceConsoleUrl("https://console.example.com")).toBe(
			`https://console.example.com/${CREATE_WORKSPACE_PATH}`,
		)
		expect(workspacesPageUrl("https://console.example.com/")).toBe(
			`https://console.example.com/${WORKSPACES_PAGE_PATH}`,
		)
	})

	it("follows the configured console, e.g. the EU region", () => {
		vi.stubEnv("KIMCHI_WEB_APP_URL", "https://app.eu.kimchi.dev")
		expect(newWorkspaceConsoleUrl()).toBe("https://app.eu.kimchi.dev/workspaces")
	})

	it("tolerates a trailing slash on the console base", () => {
		expect(newWorkspaceConsoleUrl("https://console.example.com/")).toBe("https://console.example.com/workspaces")
	})

	describe("when the account already has a workspace (create another)", () => {
		it("opens the console only after confirm, then exits without starting a session", async () => {
			const openConsole = vi.fn(async () => undefined)
			const confirmOpen = vi.fn(async () => true)
			const code = await runNewWorkspacePrototype("/repo/project", { openConsole, confirmOpen })
			expect(confirmOpen).toHaveBeenCalledWith("https://app.kimchi.dev/workspaces")
			expect(openConsole).toHaveBeenCalledWith("https://app.kimchi.dev/workspaces")
			expect(code).toBe(130)
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
			expect(vi.mocked(note).mock.calls[0]?.[0]).toContain("start Kimchi again and choose it")
		})

		it("never opens the browser when the user declines", async () => {
			const openConsole = vi.fn(async () => undefined)
			const code = await runNewWorkspacePrototype("/repo/project", { openConsole, confirmOpen: async () => false })
			expect(openConsole).not.toHaveBeenCalled()
			expect(code).toBe(130)
		})
	})

	describe("first workspace (account has none)", () => {
		let dir: string
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "account-"))
			writeFileSync(join(dir, "account.json"), JSON.stringify({ workspaces: "none" }))
			writeFileSync(join(dir, "prefs.json"), JSON.stringify({ startLocation: "ask" }))
			vi.stubEnv(ACCOUNT_PATH_ENV, join(dir, "account.json"))
			vi.stubEnv(PREFERENCES_PATH_ENV, join(dir, "prefs.json"))
		})
		afterEach(() => {
			vi.unstubAllEnvs()
			rmSync(dir, { recursive: true, force: true })
		})

		it("console path: explains, opens the console, waits, marks the workspace ready, and can continue into setup", async () => {
			const openConsole = vi.fn(async () => undefined)
			const waitForWorkspace = vi.fn(async () => undefined)
			const confirmStartSession = vi.fn(async () => true)
			const continueSetup = vi.fn(async () => {
				setRemoteWorkspacePresentation({
					workspaceName: "storefront-redesign",
					templateName: "team-frontend",
					branch: "main",
					repoFolder: "shop",
				})
				return undefined
			})
			const code = await runNewWorkspacePrototype("/repo/project", {
				openConsole,
				confirmOpen: async () => true,
				waitForWorkspace,
				confirmStartSession,
				continueSetup,
				chooseSetupPath: async () => "console",
			})
			expect(NO_WORKSPACE_MESSAGE).toContain("We'll open the console")
			expect(vi.mocked(note).mock.calls[0]?.[0]).toContain(NO_WORKSPACE_MESSAGE)
			expect(openConsole).toHaveBeenCalledOnce()
			expect(waitForWorkspace).toHaveBeenCalledWith(WORKSPACE_CREATE_WAIT_MS)
			expect(accountWorkspaces()).toBe("one")
			expect(JSON.parse(readFileSync(join(dir, "account.json"), "utf8"))).toEqual({ workspaces: "one" })
			expect(readWorkspacePreferences()).toMatchObject({
				startLocation: "remote",
				defaultWorkspace: { workspaceName: "storefront-redesign", templateName: "team-frontend" },
			})
			expect(confirmStartSession).toHaveBeenCalledOnce()
			expect(continueSetup).toHaveBeenCalledWith("/repo/project")
			expect(code).toBeUndefined()
			expect(readRemoteWorkspacePresentation()?.workspaceName).toBe("storefront-redesign")
		})

		it("console path: saves Remote + workspace and exits when the user declines starting a session", async () => {
			const code = await runNewWorkspacePrototype("/repo/project", {
				openConsole: vi.fn(async () => undefined),
				confirmOpen: async () => true,
				waitForWorkspace: async () => undefined,
				confirmStartSession: async () => false,
				continueSetup: vi.fn(),
				chooseSetupPath: async () => "console",
			})
			expect(code).toBe(130)
			expect(accountWorkspaces()).toBe("one")
			expect(readWorkspacePreferences().startLocation).toBe("remote")
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
		})

		it("console path: never opens or waits when the user declines the console", async () => {
			const openConsole = vi.fn(async () => undefined)
			const waitForWorkspace = vi.fn(async () => undefined)
			const code = await runNewWorkspacePrototype("/repo/project", {
				openConsole,
				confirmOpen: async () => false,
				waitForWorkspace,
				chooseSetupPath: async () => "console",
			})
			expect(openConsole).not.toHaveBeenCalled()
			expect(waitForWorkspace).not.toHaveBeenCalled()
			expect(code).toBe(130)
			expect(accountWorkspaces()).toBe("none")
		})

		it("Kimchi path: runs stepped create before session and hands off Remote presentation", async () => {
			const openConsole = vi.fn(async () => undefined)
			const runKimchiSetup = vi.fn(async () => ({
				workspaceName: "project",
				templateName: "team-frontend",
				branch: "main",
			}))
			const code = await runNewWorkspacePrototype("/repo/project", {
				openConsole,
				chooseSetupPath: async () => "kimchi",
				runKimchiSetup,
			})
			expect(runKimchiSetup).toHaveBeenCalledWith("/repo/project")
			expect(code).toBeUndefined()
			expect(readRemoteWorkspacePresentation()).toMatchObject({
				workspaceName: "project",
				templateName: "team-frontend",
				branch: "main",
			})
		})

		it("exits when the setup-path choice is cancelled", async () => {
			const openConsole = vi.fn(async () => undefined)
			const code = await runNewWorkspacePrototype("/repo/project", {
				openConsole,
				chooseSetupPath: async () => undefined,
			})
			expect(code).toBe(130)
			expect(openConsole).not.toHaveBeenCalled()
			expect(accountWorkspaces()).toBe("none")
		})
	})
})
