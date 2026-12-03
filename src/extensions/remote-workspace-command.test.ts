import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createCommandContext } from "./__mocks__/context.js"
import { runRemoteCommand } from "./remote-workspace-command.js"
import { ACCOUNT_PATH_ENV } from "./remote-workspace-prototype-account.js"
import {
	clearRemoteWorkspacePresentation,
	readRemoteWorkspacePresentation,
} from "./remote-workspace-prototype-context.js"
import { readWorkspacePreferences } from "./remote-workspace-prototype-preferences.js"

function setup(answer: string | undefined | ((options: string[]) => string | undefined)) {
	const ctx = createCommandContext()
	vi.mocked(ctx.ui.select).mockImplementation(async (_title, options) =>
		typeof answer === "function" ? answer(options) : answer,
	)
	const openConsole = vi.fn(async () => {})
	return { ctx, openConsole }
}

describe("/remote command", () => {
	beforeEach(() => clearRemoteWorkspacePresentation())

	describe("when the user already has workspaces", () => {
		it("lists existing workspaces plus a create option", async () => {
			const { ctx, openConsole } = setup(undefined)
			await runRemoteCommand(ctx, { openConsole })
			const [title, options] = vi.mocked(ctx.ui.select).mock.calls[0]
			expect(title).toBe("Where should this Remote Workspace session run?")
			expect(options).toEqual([
				expect.stringContaining("storefront-redesign"),
				expect.stringContaining("billing-webhooks"),
				"+ Create new Remote Workspace",
			])
		})

		it("starts a fresh session presented as the chosen workspace and remembers it", async () => {
			const { ctx, openConsole } = setup((options) => options.find((option) => option.startsWith("billing-webhooks")))
			await runRemoteCommand(ctx, { openConsole })
			expect(ctx.newSession).toHaveBeenCalledOnce()
			expect(readRemoteWorkspacePresentation()).toEqual({
				workspaceName: "billing-webhooks",
				templateName: "team-backend",
			})
			expect(readWorkspacePreferences()).toMatchObject({
				startLocation: "remote",
				defaultWorkspace: { workspaceName: "billing-webhooks", pinned: false },
			})
			expect(openConsole).not.toHaveBeenCalled()
		})

		it("announces the new session from the replacement context, not the stale one", async () => {
			const { ctx, openConsole } = setup((options) => options[0])
			await runRemoteCommand(ctx, { openConsole })
			const { withSession } = vi.mocked(ctx.newSession).mock.calls[0][0] ?? {}
			const next = createCommandContext()
			await withSession?.(next as never)
			expect(next.ui.notify).toHaveBeenCalledWith(expect.stringContaining("no VM was created"), "info")
			expect(ctx.ui.notify).not.toHaveBeenCalled()
		})

		it("asks before opening the console, then hands off when the user agrees", async () => {
			const { ctx, openConsole } = setup((options) =>
				options.includes("Open the console in my browser")
					? "Open the console in my browser"
					: "+ Create new Remote Workspace",
			)
			await runRemoteCommand(ctx, { openConsole })
			expect(vi.mocked(ctx.ui.select).mock.calls[1][0]).toContain("Create your workspace in the console?")
			expect(openConsole).toHaveBeenCalledWith("https://app.kimchi.dev/remote-sessions")
			expect(ctx.newSession).not.toHaveBeenCalled()
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
		})

		it("does not open the browser when the user says not now to the console", async () => {
			const { ctx, openConsole } = setup((options) =>
				options.includes("Not now") ? "Not now" : "+ Create new Remote Workspace",
			)
			await runRemoteCommand(ctx, { openConsole })
			expect(openConsole).not.toHaveBeenCalled()
			expect(ctx.newSession).not.toHaveBeenCalled()
		})

		it("does nothing when the selector is dismissed", async () => {
			const { ctx, openConsole } = setup(undefined)
			await runRemoteCommand(ctx, { openConsole })
			expect(ctx.newSession).not.toHaveBeenCalled()
			expect(openConsole).not.toHaveBeenCalled()
		})

		it("drops the Remote presentation if the session switch is cancelled", async () => {
			const { ctx, openConsole } = setup((options) => options[0])
			vi.mocked(ctx.newSession).mockResolvedValue({ cancelled: true })
			await runRemoteCommand(ctx, { openConsole })
			expect(readRemoteWorkspacePresentation()).toBeUndefined()
		})
	})

	describe("when the user has no workspace yet", () => {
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

		it("explains there is nothing to reuse and offers console setup", async () => {
			const { ctx, openConsole } = setup("Open the console in my browser")
			await runRemoteCommand(ctx, { openConsole })
			expect(ctx.ui.notify).toHaveBeenCalledWith(
				"You don't have a workspace yet. Go to the console, create a workspace, then come back here.",
				"info",
			)
			expect(vi.mocked(ctx.ui.select).mock.calls[0][0]).toContain("Create your workspace in the console?")
			expect(openConsole).toHaveBeenCalledOnce()
			expect(openConsole).toHaveBeenCalledWith("https://app.kimchi.dev/remote-sessions")
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("run /remote"), "info")
			expect(ctx.newSession).not.toHaveBeenCalled()
		})

		it("opens nothing when the user says not now", async () => {
			const { ctx, openConsole } = setup("Not now")
			await runRemoteCommand(ctx, { openConsole })
			expect(openConsole).not.toHaveBeenCalled()
		})
	})
})
