import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

/** Browser host: whether the user already connected GitHub/GitLab for this demo. */
export const GIT_AUTH_PATH_ENV = "KIMCHI_REMOTE_PROTOTYPE_GIT_AUTH"

/**
 * - `connected`: git remotes work — no in-context connect prompt.
 * - `disconnected`: agent git clone/fetch/pull should prompt to connect GitHub/GitLab.
 */
export type PrototypeGitAuth = "connected" | "disconnected"

/** Workspaces that completed an in-context connect during this process. */
const sessionConnectedWorkspaces = new Set<string>()

export function prototypeGitAuth(filePath = process.env[GIT_AUTH_PATH_ENV]): PrototypeGitAuth {
	if (!filePath || !existsSync(filePath)) return "connected"
	try {
		const data: unknown = JSON.parse(readFileSync(filePath, "utf8"))
		const value = data && typeof data === "object" ? (data as { gitAuth?: unknown }).gitAuth : undefined
		return value === "disconnected" ? "disconnected" : "connected"
	} catch {
		return "connected"
	}
}

export function writePrototypeGitAuth(state: PrototypeGitAuth, filePath = process.env[GIT_AUTH_PATH_ENV]): void {
	if (!filePath) return
	mkdirSync(dirname(filePath), { recursive: true })
	const tmp = `${filePath}.tmp`
	writeFileSync(tmp, `${JSON.stringify({ gitAuth: state })}\n`, { mode: 0o600 })
	renameSync(tmp, filePath)
}

/** True when the host default is disconnected and this workspace hasn't connected in-session yet. */
export function needsInContextGitConnect(workspaceName: string): boolean {
	if (prototypeGitAuth() !== "disconnected") return false
	return !sessionConnectedWorkspaces.has(workspaceName)
}

export function markSessionGitConnected(workspaceName: string): void {
	sessionConnectedWorkspaces.add(workspaceName)
}

/** Tests / host demos. */
export function clearSessionGitConnected(): void {
	sessionConnectedWorkspaces.clear()
}

/** Bash commands that typically need git hosting credentials. */
export function looksLikeRemoteGitAuthCommand(command: string): boolean {
	const normalized = command.replace(/\n/g, " ").trim()
	if (!/\bgit\b/i.test(normalized)) return false
	return /\b(clone|fetch|pull|push|ls-remote|submodule\s+update)\b/i.test(normalized)
}
