import { isCancel, note, select } from "@clack/prompts"
import { getParsedCliArgs, hasPrintFlag } from "../cli-args.js"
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
	firstTimeSetup?: () => void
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

async function chooseLocation(remoteByDefault: boolean): Promise<"local" | "remote" | symbol> {
	return select<"local" | "remote">({
		message: "Where should this new Kimchi session run?",
		options: LOCATION_OPTIONS.map((option) => ({ ...option })),
		initialValue: remoteByDefault ? "remote" : "local",
	})
}

const DEFAULT_DEPENDENCIES: ExecutionLocationPromptDependencies = {
	chooseLocation,
	firstTimeSetup: () =>
		note(
			"This is your first session. Kimchi will remember your location and workspace as defaults. pin another workspace later from the session browser if you need to switch.",
			"First-time setup",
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
	if (preferences.startLocation === "ask" && !preferences.defaultWorkspace) deps.firstTimeSetup?.()
	if (preferences.startLocation === "local") return undefined
	if (preferences.startLocation === "remote" && preferences.defaultWorkspace) {
		if (!availableWorkspace(preferences.defaultWorkspace.workspaceName)) {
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
