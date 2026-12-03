import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { populateCliArgs } from "../cli-args.js"
import {
	clearRemoteWorkspaceBrowserRequested,
	clearRemoteWorkspacePresentation,
	readRemoteWorkspaceBrowserRequested,
	readRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"
import { DEFAULT_WORKSPACE_PREFERENCES } from "../extensions/remote-workspace-prototype-preferences.js"
import {
	LOCATION_OPTIONS,
	locationOptionsFor,
	runExecutionLocationPrototype,
	shouldShowExecutionLocationPrompt,
} from "./execution-location.js"

vi.mock("@clack/prompts", async (importOriginal) => ({
	...(await importOriginal()),
	isCancel: (value: unknown) => value === "cancel",
}))
vi.mock("./start-remote-workspace.js", async (importOriginal) => ({
	...(await importOriginal()),
	runStartRemoteWorkspace: vi.fn(async () => undefined),
}))

const context = {
	cwd: "/repo/project",
	preferences: DEFAULT_WORKSPACE_PREFERENCES,
	args: [],
	io: { stdinIsTTY: true, stdoutIsTTY: true },
	nonInteractiveMode: false,
}

describe("execution location startup prompt", () => {
	beforeEach(() => {
		clearRemoteWorkspacePresentation()
		clearRemoteWorkspaceBrowserRequested()
		populateCliArgs([])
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

	it("explains the benefits of each execution location", () => {
		expect(LOCATION_OPTIONS[0]?.hint).toContain("local tools")
		expect(LOCATION_OPTIONS[1]?.hint).toContain("isolated cloud VM")
		expect(LOCATION_OPTIONS[1]?.hint).toContain("close your laptop")
	})

	it("warns a user with no workspace before they choose Remote", () => {
		const withWorkspaces = locationOptionsFor(true).find((option) => option.value === "remote")
		const none = locationOptionsFor(false).find((option) => option.value === "remote")
		expect(withWorkspaces?.hint).toContain("isolated cloud VM")
		expect(none?.hint).toContain("You don't have a workspace yet")
		expect(none?.hint).toContain("console")
		expect(locationOptionsFor(false).find((option) => option.value === "local")).toEqual(LOCATION_OPTIONS[0])
	})

	it("never calls the not-chosen-yet state a first session or first-time setup", async () => {
		const { readFileSync } = await import("node:fs")
		const source = readFileSync(new URL("./execution-location.ts", import.meta.url), "utf8")
		expect(source).not.toMatch(/first[- ]time|first session|First-time setup/i)
		expect(source).toContain("Where sessions start")
	})

	it("keeps a Local choice local and opens no remote browser", async () => {
		const chooseLocation = vi.fn(() => Promise.resolve("local" as const))
		await runExecutionLocationPrototype(context, { chooseLocation })
		expect(readRemoteWorkspaceBrowserRequested()).toBe(false)
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
		expect(chooseLocation).toHaveBeenCalledWith(false)
	})

	it("explains the choice only while no start location has been chosen and no workspace is remembered", async () => {
		const explainChoice = vi.fn()
		await runExecutionLocationPrototype(context, { chooseLocation: async () => "local", explainChoice })
		expect(explainChoice).toHaveBeenCalledTimes(1)

		explainChoice.mockClear()
		await runExecutionLocationPrototype(
			{
				...context,
				preferences: {
					startLocation: "remote",
					defaultWorkspace: { workspaceName: "storefront-redesign", templateName: "team-frontend", pinned: true },
				},
			},
			{ chooseLocation: async () => "local", explainChoice },
		)
		expect(explainChoice).not.toHaveBeenCalled()
	})

	it("starts a new workspace with template and name after a Remote choice", async () => {
		const { runStartRemoteWorkspace } = await import("./start-remote-workspace.js")
		const chooseLocation = vi.fn(() => Promise.resolve("remote" as const))
		const code = await runExecutionLocationPrototype(context, { chooseLocation })
		expect(code).toBeUndefined()
		expect(runStartRemoteWorkspace).toHaveBeenCalledWith("/repo/project")
		expect(readRemoteWorkspaceBrowserRequested()).toBe(false)
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
	})

	it("starts directly in a remembered Remote Workspace without prompting again", async () => {
		const chooseLocation = vi.fn()
		await runExecutionLocationPrototype({
			...context,
			preferences: {
				startLocation: "remote",
				defaultWorkspace: { workspaceName: "storefront-redesign", templateName: "team-frontend", pinned: true },
			},
		})
		expect(chooseLocation).not.toHaveBeenCalled()
		expect(readRemoteWorkspacePresentation()).toMatchObject({
			workspaceName: "storefront-redesign",
			templateName: "team-frontend",
		})
	})

	it("returns 130 on cancellation without changing state", async () => {
		const code = await runExecutionLocationPrototype(context, {
			chooseLocation: async () => "cancel" as unknown as symbol,
		})
		expect(code).toBe(130)
		expect(readRemoteWorkspaceBrowserRequested()).toBe(false)
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
	})

	it("does not open a browser directly when startup happens locally by preference", async () => {
		await runExecutionLocationPrototype({
			...context,
			preferences: {
				startLocation: "local",
				defaultWorkspace: { workspaceName: "storefront-redesign", templateName: "team-frontend", pinned: true },
			},
		})
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
		expect(readRemoteWorkspaceBrowserRequested()).toBe(false)
	})

	it("falls back to the workspace selector when a saved workspace no longer exists", async () => {
		const { runStartRemoteWorkspace } = await import("./start-remote-workspace.js")
		await runExecutionLocationPrototype({
			...context,
			preferences: {
				startLocation: "remote",
				defaultWorkspace: { workspaceName: "retired-project", templateName: "team-frontend", pinned: true },
			},
		})
		expect(runStartRemoteWorkspace).toHaveBeenCalledWith(context.cwd)
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
	})

	it("returns from the console straight to choosing a workspace, without asking Local vs Remote again", async () => {
		const { runStartRemoteWorkspace } = await import("./start-remote-workspace.js")
		vi.mocked(runStartRemoteWorkspace).mockClear()
		const chooseLocation = vi.fn()
		await runExecutionLocationPrototype(
			{ ...context, preferences: { startLocation: "remote" } },
			{ chooseLocation, explainChoice: vi.fn() },
		)
		expect(chooseLocation).not.toHaveBeenCalled()
		expect(runStartRemoteWorkspace).toHaveBeenCalledWith(context.cwd)
	})

	it("offers Local once with --local without erasing the saved workspace", async () => {
		populateCliArgs(["--local"])
		await runExecutionLocationPrototype({
			...context,
			preferences: {
				startLocation: "remote",
				defaultWorkspace: { workspaceName: "storefront-redesign", templateName: "team-frontend", pinned: true },
			},
		})
		expect(readRemoteWorkspacePresentation()).toBeUndefined()
		expect(readRemoteWorkspaceBrowserRequested()).toBe(false)
	})

	it("goes straight to the remote session browser for --remote", async () => {
		populateCliArgs(["--remote"])
		const chooseLocation = vi.fn()
		await runExecutionLocationPrototype(context, { chooseLocation })
		expect(chooseLocation).not.toHaveBeenCalled()
		expect(readRemoteWorkspaceBrowserRequested()).toBe(true)
	})

	it("allows --remote=false to skip the experimental startup prompt", async () => {
		populateCliArgs(["--remote=false"])
		const chooseLocation = vi.fn()
		await runExecutionLocationPrototype(context, { chooseLocation })
		expect(chooseLocation).not.toHaveBeenCalled()
		expect(readRemoteWorkspaceBrowserRequested()).toBe(false)
	})
})
