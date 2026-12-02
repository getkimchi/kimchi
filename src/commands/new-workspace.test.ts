import { beforeEach, describe, expect, it, vi } from "vitest"
import {
	clearRemoteWorkspacePresentation,
	readRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"
import { newWorkspaceConsoleUrl, runNewWorkspacePrototype } from "./new-workspace.js"

describe("workspace configuration in the console", () => {
	beforeEach(() => {
		clearRemoteWorkspacePresentation()
		vi.unstubAllEnvs()
	})

	it("opens the console rather than reproducing workspace setup in the CLI", async () => {
		const openConsole = vi.fn(async () => undefined)
		const code = await runNewWorkspacePrototype("/repo/project", { openConsole })
		expect(openConsole).toHaveBeenCalledWith("https://app.kimchi.dev/remote-sessions")
		expect(code).toBe(130)
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
	})

	it("honors a configured regional console URL", () => {
		vi.stubEnv("KIMCHI_WEB_APP_URL", "https://app.eu.kimchi.dev")
		expect(newWorkspaceConsoleUrl()).toBe("https://app.eu.kimchi.dev/remote-sessions")
	})
})
