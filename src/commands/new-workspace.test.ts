import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { note } from "@clack/prompts"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ACCOUNT_PATH_ENV } from "../extensions/remote-workspace-prototype-account.js"
import {
	clearRemoteWorkspacePresentation,
	readRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"
import { NO_WORKSPACE_MESSAGE, newWorkspaceConsoleUrl, runNewWorkspacePrototype } from "./new-workspace.js"

vi.mock("@clack/prompts", async (importOriginal) => ({
	...(await importOriginal()),
	note: vi.fn(),
	log: { info: vi.fn() },
}))

describe("workspace configuration in the console", () => {
	beforeEach(() => {
		clearRemoteWorkspacePresentation()
		vi.unstubAllEnvs()
		vi.mocked(note).mockClear()
	})

	it("opens the console's workspaces page rather than reproducing workspace setup in the CLI", async () => {
		const openConsole = vi.fn(async () => undefined)
		const code = await runNewWorkspacePrototype("/repo/project", { openConsole })
		expect(openConsole).toHaveBeenCalledWith("https://app.kimchi.dev/remote-sessions")
		expect(code).toBe(130)
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
	})

	it("follows the configured console, e.g. the EU region", () => {
		vi.stubEnv("KIMCHI_WEB_APP_URL", "https://app.eu.kimchi.dev")
		expect(newWorkspaceConsoleUrl()).toBe("https://app.eu.kimchi.dev/remote-sessions")
	})

	it("tolerates a trailing slash on the console base", () => {
		expect(newWorkspaceConsoleUrl("https://console.example.com/")).toBe("https://console.example.com/remote-sessions")
	})

	it("tells someone who has workspaces to create or configure one, then return and choose it", async () => {
		await runNewWorkspacePrototype("/repo/project", { openConsole: vi.fn(async () => undefined) })
		expect(vi.mocked(note).mock.calls[0]?.[0]).toContain("start Kimchi again and choose it")
	})

	describe("for someone with no workspace yet", () => {
		let dir: string
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "account-"))
			writeFileSync(join(dir, "account.json"), JSON.stringify({ workspaces: "none" }))
			vi.stubEnv(ACCOUNT_PATH_ENV, join(dir, "account.json"))
		})
		afterEach(() => {
			vi.unstubAllEnvs()
			rmSync(dir, { recursive: true, force: true })
		})

		it("says so plainly: no workspace yet, go to the console, create one, come back", async () => {
			const openConsole = vi.fn(async () => undefined)
			await runNewWorkspacePrototype("/repo/project", { openConsole })
			const [message, title] = vi.mocked(note).mock.calls[0] ?? []
			expect(NO_WORKSPACE_MESSAGE).toBe(
				"You don't have a workspace yet.\nGo to the console, create a workspace, then come back here.",
			)
			expect(message).toContain(NO_WORKSPACE_MESSAGE)
			expect(message).toContain("https://app.kimchi.dev/remote-sessions")
			expect(title).toBe("No workspace yet")
			expect(openConsole).toHaveBeenCalledOnce()
		})
	})
})
