import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isCancel, note, select } from "@clack/prompts"
import {
	clearRemoteWorkspaceBrowserRequested,
	clearRemoteWorkspacePresentation,
	type RemoteWorkspacePresentation,
	readRemoteWorkspaceBrowserRequested,
	readRemoteWorkspacePresentation,
	setRemoteWorkspaceBrowserRequested,
} from "../extensions/remote-workspace-prototype-context.js"
import {
	setPreferencesPathOverride,
	updateWorkspacePreferences,
	type WorkspacePreferences,
} from "../extensions/remote-workspace-prototype-preferences.js"
import { PRE_SESSION_PROMPTS, runExecutionLocationPrototype } from "./execution-location.js"
import { runStartRemoteWorkspace } from "./start-remote-workspace.js"

export interface FlowScenario {
	id: string
	label: string
	hint: string
	/** Saved preferences the scenario starts from. */
	preferences: WorkspacePreferences
	/** Skip the startup decision and open the ongoing-session browser (`/remote-workspaces`). */
	browse?: boolean
	/** Skip the location choice and go straight to "pick or create a workspace". */
	workspaceStep?: boolean
}

export const FLOW_SCENARIOS: FlowScenario[] = [
	{
		id: "not-chosen",
		label: "No start location chosen yet: choose Local or Remote",
		hint: "kimchi, no saved start location",
		preferences: { startLocation: "ask" },
	},
	{
		id: "returning-remote",
		label: "Returning Remote user",
		hint: "kimchi, remembered default workspace starts immediately",
		preferences: {
			startLocation: "remote",
			defaultWorkspace: { workspaceName: "storefront-redesign", templateName: "team-frontend", pinned: true },
		},
	},
	{
		id: "returning-local",
		label: "Returning Local user",
		hint: "kimchi, remembered Local starts immediately",
		preferences: { startLocation: "local" },
	},
	{
		id: "workspace-step",
		label: "Remote chosen: reuse a workspace or create one",
		hint: "existing workspaces, or hand off to the console",
		preferences: { startLocation: "remote" },
		workspaceStep: true,
	},
	{
		id: "missing-default",
		label: "Remembered workspace no longer exists",
		hint: "falls back to reuse / create",
		preferences: {
			startLocation: "remote",
			defaultWorkspace: { workspaceName: "legacy-sandbox", templateName: "team-legacy", pinned: false },
		},
	},
	{
		id: "browse",
		label: "Browse ongoing sessions",
		hint: "/remote-workspaces",
		preferences: { startLocation: "remote" },
		browse: true,
	},
]

export type FlowOutcome =
	| { kind: "remote"; workspace: RemoteWorkspacePresentation }
	| { kind: "local" }
	| { kind: "stopped"; code: number }
	| { kind: "closed" }

export interface FlowDependencies {
	chooseScenario(): Promise<string | symbol>
	chooseNext(outcome: FlowOutcome): Promise<"menu" | "launch" | "quit" | symbol>
	runBrowser(): Promise<void>
	showOutcome(outcome: FlowOutcome): void
}

export function describeOutcome(outcome: FlowOutcome): string {
	switch (outcome.kind) {
		case "remote":
			return `Starts a Remote Workspace session in ${outcome.workspace.workspaceName} (${outcome.workspace.templateName}).`
		case "local":
			return "Starts a normal Local session on this computer."
		case "stopped":
			return "No session started. Kimchi exits here (console handoff or cancelled prompt)."
		case "closed":
			return "Session browser closed without choosing a session."
	}
}

export async function runScenario(
	scenario: FlowScenario,
	cwd: string,
	runBrowser: () => Promise<void>,
): Promise<FlowOutcome> {
	const dir = mkdtempSync(join(tmpdir(), "kimchi-flows-"))
	try {
		setPreferencesPathOverride(join(dir, "preferences.json"))
		const preferences = updateWorkspacePreferences(scenario.preferences)
		clearRemoteWorkspacePresentation()
		clearRemoteWorkspaceBrowserRequested()

		if (scenario.browse) {
			setRemoteWorkspaceBrowserRequested(true)
		} else {
			const code = scenario.workspaceStep
				? await runStartRemoteWorkspace(cwd)
				: await runExecutionLocationPrototype(
						{
							cwd,
							args: [],
							io: { stdinIsTTY: true, stdoutIsTTY: true },
							nonInteractiveMode: false,
							preferences,
						},
						PRE_SESSION_PROMPTS,
					)
			if (code !== undefined) return { kind: "stopped", code }
		}
		if (readRemoteWorkspaceBrowserRequested()) {
			await runBrowser()
			clearRemoteWorkspaceBrowserRequested()
		}
		const workspace = readRemoteWorkspacePresentation()
		if (workspace) return { kind: "remote", workspace }
		return scenario.browse ? { kind: "closed" } : { kind: "local" }
	} finally {
		setPreferencesPathOverride(undefined)
		rmSync(dir, { recursive: true, force: true })
	}
}

const DEFAULT_DEPENDENCIES: FlowDependencies = {
	chooseScenario: () =>
		select<string>({
			message: "Remote Workspace prototype: pick a flow to try",
			options: [
				...FLOW_SCENARIOS.map((scenario) => ({ value: scenario.id, label: scenario.label, hint: scenario.hint })),
				{ value: "quit", label: "Quit", hint: "leave the prototype" },
			],
		}),
	chooseNext: (outcome) => {
		const canLaunch = outcome.kind === "remote" || outcome.kind === "local"
		return select<"menu" | "launch" | "quit">({
			message: "What next?",
			options: [
				{ value: "menu", label: "Back to flows" },
				...(canLaunch
					? [{ value: "launch" as const, label: "Launch Kimchi this way", hint: "enter the real session UI" }]
					: []),
				{ value: "quit", label: "Quit" },
			],
		})
	},
	runBrowser: async () => {
		const { runRemoteWorkspaceBrowserBeforeSession } = await import("../extensions/remote-workspace-browser.js")
		await runRemoteWorkspaceBrowserBeforeSession()
	},
	showOutcome: (outcome) => note(describeOutcome(outcome), "Result"),
}

/**
 * Interactive flow navigator. Scenarios run against throwaway preferences, so
 * the user's saved defaults are never modified. Returns "launch" when the user
 * wants to continue into a real session with the selected presentation.
 */
export async function runPrototypeFlows(
	cwd: string,
	deps: FlowDependencies = DEFAULT_DEPENDENCIES,
): Promise<"launch" | "quit"> {
	for (;;) {
		const choice = await deps.chooseScenario()
		if (isCancel(choice) || choice === "quit") return "quit"
		const scenario = FLOW_SCENARIOS.find((candidate) => candidate.id === choice)
		if (!scenario) continue

		const outcome = await runScenario(scenario, cwd, deps.runBrowser)
		deps.showOutcome(outcome)
		const next = await deps.chooseNext(outcome)
		if (isCancel(next) || next === "quit") return "quit"
		if (next === "launch") return "launch"
		clearRemoteWorkspacePresentation()
	}
}

/**
 * Run one scenario by id (`kimchi --flow=<id>`), for hosts that pick the flow
 * outside the terminal. Returns an exit code when Kimchi should stop (console
 * handoff, cancelled prompt, or an unknown id); undefined means start a session.
 */
export async function runFlowById(
	id: string,
	cwd: string,
	runBrowser: () => Promise<void>,
	showOutcome: (outcome: FlowOutcome) => void = (outcome) => note(describeOutcome(outcome), "Result"),
): Promise<number | undefined> {
	const scenario = FLOW_SCENARIOS.find((candidate) => candidate.id === id)
	if (!scenario) {
		note(`Unknown flow "${id}". Available: ${FLOW_SCENARIOS.map((candidate) => candidate.id).join(", ")}`, "Flow")
		return 2
	}
	const outcome = await runScenario(scenario, cwd, runBrowser)
	if (outcome.kind === "stopped") {
		showOutcome(outcome)
		return outcome.code
	}
	if (outcome.kind === "closed") {
		showOutcome(outcome)
		return 0
	}
	return undefined
}
