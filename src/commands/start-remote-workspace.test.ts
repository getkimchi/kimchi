import { beforeEach, describe, expect, it, vi } from "vitest"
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
})
