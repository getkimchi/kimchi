import { isCancel, select } from "@clack/prompts"
import { getParsedCliArgs, hasPrintFlag } from "../cli-args.js"
import {
	clearRemoteWorkspaceBrowserRequested,
	clearRemoteWorkspacePresentation,
	setRemoteWorkspaceBrowserRequested,
} from "../extensions/remote-workspace-prototype-context.js"

export interface ExecutionLocationContext {
	cwd: string
	args: string[]
	io: { stdinIsTTY: boolean; stdoutIsTTY: boolean }
	/** ACP and any other protocol/automation launch mode. */
	nonInteractiveMode: boolean
}

export interface ExecutionLocationPromptDependencies {
	chooseLocation(remoteByDefault: boolean): Promise<"local" | "remote" | symbol>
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

const DEFAULT_DEPENDENCIES: ExecutionLocationPromptDependencies = { chooseLocation }

/**
 * Runs before main() creates an agent session. The choice is only about
 * presentation/navigation — no VM, repository, or network operation is started.
 */
export async function runExecutionLocationPrototype(
	context: ExecutionLocationContext,
	deps: ExecutionLocationPromptDependencies = DEFAULT_DEPENDENCIES,
): Promise<number | undefined> {
	if (!shouldShowExecutionLocationPrompt(context)) return undefined

	const requestedRemote = getParsedCliArgs().options.remote
	// Explicit false is an opt-out for scripted/manual previews of old behavior.
	if (requestedRemote === false) return undefined
	clearRemoteWorkspacePresentation()
	clearRemoteWorkspaceBrowserRequested()

	// --remote is the independent session browser, not a new-session location selector.
	if (requestedRemote === true) {
		setRemoteWorkspaceBrowserRequested(true)
		return undefined
	}

	const location = await deps.chooseLocation(false)
	if (isCancel(location)) return 130
	if (location === "remote") {
		const { runStartRemoteWorkspace } = await import("./start-remote-workspace.js")
		return runStartRemoteWorkspace(context.cwd)
	}
	return undefined
}
