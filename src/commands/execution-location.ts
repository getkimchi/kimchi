import { isCancel, note, select } from "@clack/prompts"
import { getParsedCliArgs, hasPrintFlag } from "../cli-args.js"
import { accountHasWorkspaces } from "../extensions/remote-workspace-prototype-account.js"
import {
	clearRemoteWorkspaceBrowserRequested,
	clearRemoteWorkspacePresentation,
	setRemoteWorkspaceBrowserRequested,
	setRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"
import {
	readWorkspacePreferences,
	saveStartLocation,
	type WorkspacePreferences,
} from "../extensions/remote-workspace-prototype-preferences.js"
import { availableWorkspace } from "./start-remote-workspace.js"

export interface ExecutionLocationContext {
	cwd: string
	args: string[]
	io: { stdinIsTTY: boolean; stdoutIsTTY: boolean }
	/** ACP and any other protocol/automation launch mode. */
	nonInteractiveMode: boolean
	preferences?: WorkspacePreferences
}

export interface ExecutionLocationPromptDependencies {
	chooseLocation(remoteByDefault: boolean): Promise<"local" | "remote" | symbol>
	/** Shown before the Local/Remote question, only while no start location has been chosen. */
	explainChoice?: () => void
}

function isResumeArg(arg: string): boolean {
	return (
		["--continue", "-c", "--resume", "-r", "--session", "--fork"].includes(arg) ||
		arg.startsWith("--resume=") ||
		arg.startsWith("--session=") ||
		arg.startsWith("--fork=")
	)
}

/** Only fresh interactive launches should ever show the location prompt. */
export function shouldShowExecutionLocationPrompt(options: ExecutionLocationContext): boolean {
	if (options.nonInteractiveMode || hasPrintFlag(options.args)) return false
	if (!options.io.stdinIsTTY || !options.io.stdoutIsTTY) return false
	return !options.args.some(isResumeArg)
}

export const LOCATION_OPTIONS = [
	{ value: "local", label: "On this computer", hint: "Use your local tools and fine-grained approvals." },
	{
		value: "remote",
		label: "In a Remote Workspace",
		hint: "Run long-running or parallel agents in an isolated cloud VM. They keep working when you close your laptop.",
	},
] as const

/**
 * Someone who already has a workspace picks Remote and reuses it; someone with none yet is told up
 * front that Remote starts with creating one in the console.
 */
export function locationOptionsFor(
	hasWorkspaces: boolean,
): Array<{ value: "local" | "remote"; label: string; hint: string }> {
	return LOCATION_OPTIONS.map((option) =>
		option.value === "remote" && !hasWorkspaces
			? {
					...option,
					hint: "You don't have a workspace yet. We'll take you to the console to create one, then you come back here.",
				}
			: { ...option },
	)
}

async function chooseLocation(remoteByDefault: boolean): Promise<"local" | "remote" | symbol> {
	return select<"local" | "remote">({
		message: "Where should this new Kimchi session run?",
		options: locationOptionsFor(accountHasWorkspaces()),
		initialValue: remoteByDefault ? "remote" : "local",
	})
}

const DEFAULT_DEPENDENCIES: ExecutionLocationPromptDependencies = {
	chooseLocation,
	explainChoice: () =>
		note(
			"Kimchi remembers where you start new sessions, and your workspace, so you aren't asked again. You can change both in /settings, and switch a session with ctrl+e until you send its first message.",
			"Where sessions start",
		),
}

/** Runs before main() creates an agent session, without any cloud mutation. */
export async function runExecutionLocationPrototype(
	context: ExecutionLocationContext,
	deps: ExecutionLocationPromptDependencies = DEFAULT_DEPENDENCIES,
): Promise<number | undefined> {
	if (!shouldShowExecutionLocationPrompt(context)) return undefined

	const requestedRemote = getParsedCliArgs().options.remote
	clearRemoteWorkspacePresentation()
	clearRemoteWorkspaceBrowserRequested()
	// --local is a one-shot override; it must not discard the user's Remote preference.
	if (requestedRemote === false || getParsedCliArgs().options.local === true) return undefined
	// --remote always opens the independent session browser.
	if (requestedRemote === true) {
		setRemoteWorkspaceBrowserRequested(true)
		return undefined
	}

	const preferences = context.preferences ?? readWorkspacePreferences()
	if (preferences.startLocation === "ask" && !preferences.defaultWorkspace) deps.explainChoice?.()
	if (preferences.startLocation === "local") return undefined
	if (preferences.startLocation === "remote") {
		// Remote was chosen before but no workspace is remembered (e.g. the user went to the console to
		// create one and is back): skip the Local/Remote question and go to choosing/creating a workspace.
		if (!preferences.defaultWorkspace || !availableWorkspace(preferences.defaultWorkspace.workspaceName)) {
			const alternative = await import("./start-remote-workspace.js")
			return alternative.runStartRemoteWorkspace(context.cwd)
		}
		clearRemoteWorkspaceBrowserRequested()
		setRemoteWorkspacePresentation(preferences.defaultWorkspace)
		return undefined
	}

	const location = await deps.chooseLocation(false)
	if (isCancel(location)) return 130
	saveStartLocation(location)
	if (location === "remote") {
		const { runStartRemoteWorkspace } = await import("./start-remote-workspace.js")
		return runStartRemoteWorkspace(context.cwd)
	}
	return undefined
}
