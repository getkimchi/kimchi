import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { populateCliArgs } from "../cli-args.js"
import {
	clearRemoteWorkspaceBrowserRequested,
	clearRemoteWorkspacePresentation,
	readRemoteWorkspaceBrowserRequested,
	readRemoteWorkspacePresentation,
	takeStartupChoice,
} from "../extensions/remote-workspace-prototype-context.js"
import { DEFAULT_WORKSPACE_PREFERENCES } from "../extensions/remote-workspace-prototype-preferences.js"
import {
	LOCATION_OPTIONS,
	locationOptionsFor,
	runExecutionLocationPrototype,
	shouldShowExecutionLocationPrompt,
} from "./execution-location.js"

const context = {
	cwd: "/repo/project",
	preferences: DEFAULT_WORKSPACE_PREFERENCES,
	args: [],
	io: { stdinIsTTY: true, stdoutIsTTY: true },
	nonInteractiveMode: false,
}

describe("execution location startup", () => {
	beforeEach(() => {
		clearRemoteWorkspacePresentation()
		clearRemoteWorkspaceBrowserRequested()
		populateCliArgs([])
		takeStartupChoice()
	})
	afterEach(() => {
		clearRemoteWorkspacePresentation()
		clearRemoteWorkspaceBrowserRequested()
	})

	it("skips resumed, headless, and non-interactive launches", () => {
		expect(shouldShowExecutionLocationPrompt({ ...context, args: ["--continue"] })).toBe(false)
		expect(shouldShowExecutionLocationPrompt({ ...context, args: ["--session", "/tmp/x"] })).toBe(false)
		expect(shouldShowExecutionLocationPrompt({ ...context, args: ["--print"] })).toBe(false)
		expect(shouldShowExecutionLocationPrompt({ ...context, nonInteractiveMode: true })).toBe(false)
		expect(shouldShowExecutionLocationPrompt({ ...context, io: { ...context.io, stdoutIsTTY: false } })).toBe(false)
	})

	it("keeps option copy for docs/tests without a startup ask", () => {
		expect(LOCATION_OPTIONS[0]?.hint).toContain("local tools")
		expect(LOCATION_OPTIONS[1]?.hint).toContain("isolated cloud VM")
		expect(locationOptionsFor().find((option) => option.value === "local")).toEqual(LOCATION_OPTIONS[0])
	})

	it("always starts local — no Local/Remote question, even with Remote preferences", async () => {
		const chooseLocation = vi.fn(() => Promise.resolve("remote" as const))
		const explainChoice = vi.fn()
		await runExecutionLocationPrototype(
			{
				...context,
				preferences: {
					startLocation: "remote",
					defaultWorkspace: {
						workspaceName: "storefront-redesign",
						templateName: "team-frontend",
						pinned: true,
					},
				},
			},
			{ chooseLocation, explainChoice },
		)
		expect(chooseLocation).not.toHaveBeenCalled()
		expect(explainChoice).not.toHaveBeenCalled()
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
		expect(readRemoteWorkspaceBrowserRequested()).toBe(false)
		expect(takeStartupChoice()).toBeUndefined()
	})

	it("clears a stale remote presentation on a fresh launch", async () => {
		const { setRemoteWorkspacePresentation } = await import("../extensions/remote-workspace-prototype-context.js")
		setRemoteWorkspacePresentation({ workspaceName: "storefront-redesign", templateName: "team-frontend" })
		await runExecutionLocationPrototype(context)
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
	})
})
