import { beforeEach, describe, expect, it, vi } from "vitest"
import {
	clearRemoteWorkspacePresentation,
	readRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"
import { runNewWorkspacePrototype, validateWorkspaceName } from "./new-workspace.js"

vi.mock("@clack/prompts", async (importOriginal) => ({
	...(await importOriginal()),
	isCancel: (value: unknown) => value === "template-cancelled",
}))

describe("new workspace creation", () => {
	beforeEach(() => clearRemoteWorkspacePresentation())

	it("selects a template before asking for the workspace name and shows it on the remote session", async () => {
		const nameWorkspace = vi.fn(async () => "my-service")
		const calls: string[] = []
		await runNewWorkspacePrototype("/repo/my-service", {
			chooseTemplate: async () => {
				calls.push("template")
				return "team-backend"
			},
			nameWorkspace: async (defaultName) => {
				calls.push("name")
				expect(defaultName).toBe("my-service")
				return nameWorkspace()
			},
		})
		expect(calls).toEqual(["template", "name"])
		expect(readRemoteWorkspacePresentation()).toEqual({ workspaceName: "my-service", templateName: "team-backend" })
	})

	it("accepts the current directory basename as the default name", async () => {
		const nameWorkspace = vi.fn(async () => "custom-name")
		await runNewWorkspacePrototype("/repo/project", { chooseTemplate: async () => "team-frontend", nameWorkspace })
		expect(nameWorkspace).toHaveBeenCalledWith("project")
	})

	it("cancels without setting a workspace when naming is cancelled", async () => {
		const code = await runNewWorkspacePrototype("/repo/project", {
			chooseTemplate: async () => "team-frontend",
			nameWorkspace: async () => "",
		})
		expect(code).toBe(130)
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
	})

	it("does not ask for a name if template selection is cancelled", async () => {
		const nameWorkspace = vi.fn()
		const code = await runNewWorkspacePrototype("/repo/project", {
			chooseTemplate: async () => "template-cancelled" as unknown as symbol,
			nameWorkspace,
		})
		expect(code).toBe(130)
		expect(nameWorkspace).not.toHaveBeenCalled()
	})

	it("requires a non-blank workspace name", () => {
		expect(validateWorkspaceName("   ")).toBeInstanceOf(Error)
		expect(validateWorkspaceName("remote-api")).toBeUndefined()
	})
})
