import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

/** Browser host page: file the sidebar uses to flip the mock account between its states. */
export const ACCOUNT_PATH_ENV = "KIMCHI_REMOTE_PROTOTYPE_ACCOUNT"

/**
 * - `one`: exactly one workspace. The expected case: it is used everywhere without asking.
 * - `many`: more than one workspace (list / choose).
 * - `none`: new to Remote Workspaces; creating one is the next step.
 *
 * Legacy `some` reads as `many`; `created` reads as `one`.
 */
export type AccountWorkspaces = "one" | "many" | "none"

/**
 * Prototype-only stand-in for "which Remote Workspaces does this user have?".
 * Production asks the cloud API; here the answer is in-memory mock data that
 * defaults to `one` unless the host page says otherwise.
 */
export function accountWorkspaces(filePath = process.env[ACCOUNT_PATH_ENV]): AccountWorkspaces {
	if (!filePath || !existsSync(filePath)) return "one"
	try {
		const data: unknown = JSON.parse(readFileSync(filePath, "utf8"))
		const value = data && typeof data === "object" ? (data as { workspaces?: unknown }).workspaces : undefined
		if (value === "none") return "none"
		if (value === "many" || value === "some") return "many"
		return "one"
	} catch {
		return "one"
	}
}

export function accountHasWorkspaces(filePath = process.env[ACCOUNT_PATH_ENV]): boolean {
	return accountWorkspaces(filePath) !== "none"
}

/**
 * Prototype-only: after the console handoff "creates" a workspace, flip the mock account so the
 * sidebar and the next prompts see one workspace. No-op when no account file is configured.
 */
export function writeAccountWorkspaces(
	state: AccountWorkspaces,
	filePath = process.env[ACCOUNT_PATH_ENV],
): void {
	if (!filePath) return
	mkdirSync(dirname(filePath), { recursive: true })
	const tmp = `${filePath}.tmp`
	writeFileSync(tmp, `${JSON.stringify({ workspaces: state })}\n`, { mode: 0o600 })
	renameSync(tmp, filePath)
}
