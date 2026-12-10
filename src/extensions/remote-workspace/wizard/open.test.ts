import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../../__mocks__/context.js"
import { createFakeRemoteWorkspaceService } from "../../__mocks__/remote-workspace-service.js"
import type { TeleportContext } from "../../teleport/types.js"
import { openCreateWizard } from "./open.js"

function makeCtx(): TeleportContext {
	const { ui } = createContext()
	return { credentials: { token: "tok" }, cwd: "/work/proj", mode: "tui", ui }
}

function infoTexts(ctx: TeleportContext): string[] {
	return vi
		.mocked(ctx.ui.notify)
		.mock.calls.filter(([, s]) => s === "info")
		.map(([t]) => t)
}

beforeEach(() => {
	vi.stubEnv("KIMCHI_WEB_APP_URL", "https://console.example.com")
	vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
})

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("openCreateWizard (console hand-off)", () => {
	it("opens the workspaces page of the user's org and explains the next step", async () => {
		const ctx = makeCtx()
		const service = createFakeRemoteWorkspaceService({ orgId: "org-7" })
		await expect(openCreateWizard(ctx, service, { firstWorkspace: false })).resolves.toEqual({ kind: "handed-off" })
		// One notice: the TUI shows only the latest, so a second one would hide the link.
		expect(infoTexts(ctx)).toEqual([
			"Opening the Kimchi console in your browser: https://console.example.com/workspaces?org=org-7\nCreate the workspace in the console, then run /remote-workspace again.",
		])
	})

	it("first says there are no workspaces yet for a first workspace", async () => {
		const ctx = makeCtx()
		const service = createFakeRemoteWorkspaceService()
		await openCreateWizard(ctx, service, { firstWorkspace: true })
		expect(infoTexts(ctx)).toHaveLength(1)
		expect(infoTexts(ctx)[0]).toMatch(
			/^You have no remote workspaces yet\.\nOpening the Kimchi console in your browser: \S+\nCreate the workspace/,
		)
	})

	it("fails without opening anything when the identity is unknown", async () => {
		const ctx = makeCtx()
		const service = createFakeRemoteWorkspaceService({ failures: { identity: new Error("401") } })
		await expect(openCreateWizard(ctx, service, { firstWorkspace: true })).rejects.toThrow("401")
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})
})
