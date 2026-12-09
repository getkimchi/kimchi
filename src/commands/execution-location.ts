import { hasPrintFlag } from "../cli-args.js"
import {
	clearRemoteWorkspaceBrowserRequested,
	clearRemoteWorkspacePresentation,
	setStartupChoice,
} from "../extensions/remote-workspace-prototype-context.js"
import type { WorkspacePreferences } from "../extensions/remote-workspace-prototype-preferences.js"

export interface ExecutionLocationContext {
	cwd: string
	args: string[]
	io: { stdinIsTTY: boolean; stdoutIsTTY: boolean }
	/** ACP and any other protocol/automation launch mode. */
	nonInteractiveMode: boolean
	preferences?: WorkspacePreferences
}

export interface ExecutionLocationPromptDependencies {
	chooseLocation(remoteByDefault: boolean): Promise<"local" | "remote" | symbol | undefined>
	/** Shown before the Local/Remote question, only while no start location has been chosen. */
	explainChoice?: () => void
	/**
	 * Opt-in: ask inside the Kimchi TUI once the session exists, instead of in the terminal before it.
	 * Unused: Local/Remote selection was removed — bare kimchi always starts local.
	 */
	deferToTui?: boolean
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

/** Kept for tests that still assert option copy; the startup ask no longer runs. */
export function locationOptionsFor(): Array<{ value: "local" | "remote"; label: string; hint: string }> {
	return LOCATION_OPTIONS.map((option) => ({ ...option }))
}

/** Explicit pre-session prompts (legacy --flows). Local/Remote ask is retired. */
export const PRE_SESSION_PROMPTS: ExecutionLocationPromptDependencies = {
	deferToTui: false,
	chooseLocation: async () => "local",
}

/**
 * Prototype startup: always local. Remote is opt-in via /remote-workspaces or ctrl+e —
 * never a Local/Remote question or remembered remote default.
 */
export async function runExecutionLocationPrototype(
	context: ExecutionLocationContext,
	_deps: ExecutionLocationPromptDependencies = PRE_SESSION_PROMPTS,
): Promise<number | undefined> {
	if (!shouldShowExecutionLocationPrompt(context)) return undefined

	clearRemoteWorkspacePresentation()
	clearRemoteWorkspaceBrowserRequested()
	setStartupChoice(undefined)
	return undefined
}
