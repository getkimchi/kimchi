/**
 * `kimchi workspaces` — list Remote workspaces, or open the interactive picker
 * to switch / create a workspace and start Remote. Sessions live in `/resume`.
 */
import { existingWorkspaces } from "./start-remote-workspace.js"

/** Sentinel: subcommand prepared a Remote session; cli should continue into the harness. */
export const WORKSPACES_HANDOFF = Symbol("workspaces-handoff")

export type WorkspacesRunResult = number | typeof WORKSPACES_HANDOFF

/** Plain-text listing of workspaces (non-interactive / `list`). */
export function formatWorkspacesList(): string {
	const workspaces = existingWorkspaces()
	if (workspaces.length === 0) {
		return [
			"No Remote workspaces yet.",
			"",
			"Create one with: kimchi workspaces   (interactive)",
			"Or open a session with /remote-workspaces inside Kimchi.",
		].join("\n")
	}

	const lines: string[] = [`${workspaces.length} workspace${workspaces.length === 1 ? "" : "s"}`, ""]

	for (const workspace of workspaces) {
		lines.push(`${workspace.workspaceName}  (${workspace.templateName} · ${workspace.status})`)
	}

	lines.push("")
	lines.push("Start interactively: kimchi workspaces")
	lines.push("Browse workspaces and sessions: /remote-workspaces")
	lines.push("Resume sessions: /resume")
	return lines.join("\n").trimEnd()
}

function usage(code: number): number {
	const out = code === 0 ? console.log : console.error
	out("Usage: kimchi workspaces           Interactive browser — list workspaces or start new")
	out("       kimchi workspaces list      Print workspaces")
	out("       kimchi workspaces --help")
	return code
}

/**
 * CLI entry. Interactive (TTY, no subcommand): browser, then hand off into a Kimchi
 * Remote session when the user starts or opens one. `list`: print and exit.
 */
export async function runWorkspaces(args: string[]): Promise<WorkspacesRunResult> {
	const [sub] = args
	if (sub === "--help" || sub === "-h" || sub === "help") return usage(0)
	if (sub === "list") {
		console.log(formatWorkspacesList())
		return 0
	}
	if (sub !== undefined) return usage(2)

	if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
		console.log(formatWorkspacesList())
		return 0
	}

	const { runWorkspacesBrowserHandoff } = await import("../extensions/remote-workspace-browser.js")
	const handoff = await runWorkspacesBrowserHandoff(process.cwd())
	return handoff ? WORKSPACES_HANDOFF : 0
}
