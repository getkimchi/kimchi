import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { populateCliArgs } from "../cli-args.js"
import { stubAccount } from "../extensions/__mocks__/account.js"
import {
	clearRemoteWorkspaceBrowserRequested,
	clearRemoteWorkspacePresentation,
	setRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"
import { readWorkspacePreferences } from "../extensions/remote-workspace-prototype-preferences.js"
import {
	describeOutcome,
	FLOW_SCENARIOS,
	type FlowDependencies,
	type FlowScenario,
	runFlowById,
	runPrototypeFlows,
	runScenario,
} from "./prototype-flows.js"

const prompts = vi.hoisted(() => ({ answers: [] as unknown[] }))
vi.mock("@clack/prompts", () => ({
	select: vi.fn(async () => prompts.answers.shift()),
	note: vi.fn(),
	log: { info: vi.fn() },
	isCancel: (value: unknown) => value === "cancel",
}))
vi.mock("./new-workspace.js", () => ({ runNewWorkspace: vi.fn(async () => 130) }))
vi.mock("./remote-start-terminal-questionnaire.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./remote-start-terminal-questionnaire.js")>()
	return {
		...actual,
		askStartLocationBeforeSession: vi.fn(async () => {
			const next = prompts.answers.shift()
			return next === "local" || next === "remote" ? next : undefined
		}),
	}
})

let restoreAccount = () => {}
beforeEach(() => {
	restoreAccount = stubAccount("one")
})
afterEach(() => restoreAccount())

function scenario(id: string): FlowScenario {
	const found = FLOW_SCENARIOS.find((candidate) => candidate.id === id)
	if (!found) throw new Error(`missing scenario ${id}`)
	return found
}

describe("prototype flow scenarios", () => {
	beforeEach(() => {
		prompts.answers = []
		clearRemoteWorkspacePresentation()
		clearRemoteWorkspaceBrowserRequested()
		populateCliArgs([])
	})

	it("starts a returning Remote user directly in the remembered workspace", async () => {
		const outcome = await runScenario(scenario("returning-remote"), "/repo", async () => {})
		expect(outcome).toMatchObject({
			kind: "remote",
			workspace: { workspaceName: "storefront-redesign", templateName: "team-frontend" },
		})
	})

	it("starts a returning Local user locally without prompting", async () => {
		expect(await runScenario(scenario("returning-local"), "/repo", async () => {})).toEqual({ kind: "local" })
	})

	it("walks a user who has not chosen a start location from the location choice into their one workspace", async () => {
		prompts.answers = ["remote"]
		const outcome = await runScenario(scenario("not-chosen"), "/repo", async () => {})
		// The prototype runs from a folder that is not a git repo with an origin, so no repo is cloned.
		expect(outcome).toMatchObject({
			kind: "remote",
			workspace: { workspaceName: "storefront-redesign", templateName: "team-frontend", emptyFolder: "repo" },
		})
	})

	it("falls back to workspace selection when the remembered workspace is gone", async () => {
		prompts.answers = [0]
		const outcome = await runScenario(scenario("missing-default"), "/repo", async () => {})
		expect(outcome).toMatchObject({ kind: "remote", workspace: { workspaceName: "storefront-redesign" } })
	})

	it("stops at the console handoff when the user has no workspace yet", async () => {
		restoreAccount()
		restoreAccount = stubAccount("none")
		expect(await runScenario(scenario("workspace-step"), "/repo", async () => {})).toEqual({
			kind: "stopped",
			code: 130,
		})
	})

	it("opens the ongoing-session browser and reports the chosen session's workspace", async () => {
		const runBrowser = vi.fn(async () => {
			setRemoteWorkspacePresentation({ workspaceName: "storefront-redesign", templateName: "team-frontend" })
		})
		const outcome = await runScenario(scenario("browse"), "/repo", runBrowser)
		expect(runBrowser).toHaveBeenCalledOnce()
		expect(outcome).toMatchObject({ kind: "remote", workspace: { workspaceName: "storefront-redesign" } })
	})

	it("reports a closed browser when no session was chosen", async () => {
		expect(await runScenario(scenario("browse"), "/repo", async () => {})).toEqual({ kind: "closed" })
	})

	it("never modifies the user's saved preferences", async () => {
		const before = JSON.stringify(readWorkspacePreferences())
		prompts.answers = ["remote"]
		await runScenario(scenario("not-chosen"), "/repo", async () => {})
		expect(JSON.stringify(readWorkspacePreferences())).toBe(before)
	})

	it("describes every outcome in plain language", () => {
		expect(describeOutcome({ kind: "local" })).toContain("Local")
		expect(describeOutcome({ kind: "stopped", code: 130 })).toContain("console")
		expect(describeOutcome({ kind: "closed" })).toContain("closed")
	})
})

describe("prototype flow navigator", () => {
	beforeEach(() => {
		prompts.answers = []
		clearRemoteWorkspacePresentation()
		populateCliArgs([])
	})

	function deps(scenarios: string[], nexts: Array<"menu" | "launch" | "quit">): FlowDependencies {
		return {
			chooseScenario: vi.fn(async () => scenarios.shift() ?? "quit"),
			chooseNext: vi.fn(async () => nexts.shift() ?? "quit"),
			runBrowser: vi.fn(async () => {}),
			showOutcome: vi.fn(),
		}
	}

	it("lets the user try several flows before launching one", async () => {
		const d = deps(["returning-local", "returning-remote"], ["menu", "launch"])
		expect(await runPrototypeFlows("/repo", d)).toBe("launch")
		expect(d.showOutcome).toHaveBeenCalledTimes(2)
	})

	it("quits from the menu", async () => {
		expect(await runPrototypeFlows("/repo", deps(["quit"], []))).toBe("quit")
	})
})

describe("direct flow launch (--flow=<id>)", () => {
	beforeEach(() => {
		prompts.answers = []
		clearRemoteWorkspacePresentation()
		clearRemoteWorkspaceBrowserRequested()
		populateCliArgs([])
	})

	it("continues into a session after a flow that picked an environment", async () => {
		expect(await runFlowById("returning-remote", "/repo", async () => {}, vi.fn())).toBeUndefined()
		expect(await runFlowById("returning-local", "/repo", async () => {}, vi.fn())).toBeUndefined()
	})

	it("stops with the console-handoff exit code", async () => {
		restoreAccount()
		restoreAccount = stubAccount("none")
		const show = vi.fn()
		expect(await runFlowById("workspace-step", "/repo", async () => {}, show)).toBe(130)
		expect(show).toHaveBeenCalledWith({ kind: "stopped", code: 130 })
	})

	it("exits cleanly when the session browser is closed without a choice", async () => {
		expect(await runFlowById("browse", "/repo", async () => {}, vi.fn())).toBe(0)
	})

	it("rejects an unknown flow id", async () => {
		expect(await runFlowById("nope", "/repo", async () => {}, vi.fn())).toBe(2)
	})
})

describe("a user with a single workspace", () => {
	beforeEach(() => {
		restoreAccount()
		restoreAccount = stubAccount("one")
		prompts.answers = []
		clearRemoteWorkspacePresentation()
		clearRemoteWorkspaceBrowserRequested()
		populateCliArgs([])
	})

	it("goes from the Local/Remote question straight to their workspace, with no workspace chooser", async () => {
		prompts.answers = ["remote"]
		const outcome = await runScenario(scenario("not-chosen"), "/nonexistent-folder", async () => {})
		expect(outcome).toMatchObject({ kind: "remote", workspace: { workspaceName: "storefront-redesign" } })
		expect(prompts.answers).toEqual([])
	})

	it("uses the workspace directly when the remembered one has gone, instead of listing choices", async () => {
		const outcome = await runScenario(scenario("missing-default"), "/nonexistent-folder", async () => {})
		expect(outcome).toMatchObject({ kind: "remote", workspace: { workspaceName: "storefront-redesign" } })
	})
})
