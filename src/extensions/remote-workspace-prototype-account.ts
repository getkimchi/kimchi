import { existsSync, readFileSync } from "node:fs"

/** Browser host page: file the sidebar uses to flip the mock account between its states. */
export const ACCOUNT_PATH_ENV = "KIMCHI_REMOTE_PROTOTYPE_ACCOUNT"

/**
 * - `one`: exactly one workspace. The expected case: it is used everywhere without asking.
 * - `many`: several workspaces, so choosing between them is a real question.
 * - `none`: new to Remote Workspaces; creating one in the console is the next step.
 */
export type AccountWorkspaces = "one" | "many" | "none"

/**
 * Prototype-only stand-in for "which Remote Workspaces does this user have?".
 * Production asks the cloud API; here the answer is in-memory mock data that
 * defaults to `one` unless the host page says otherwise. Older state files used
 * `some` (two workspaces) and `created` (one), which still read as they did.
 */
export function accountWorkspaces(filePath = process.env[ACCOUNT_PATH_ENV]): AccountWorkspaces {
	if (!filePath || !existsSync(filePath)) return "one"
	try {
		const data: unknown = JSON.parse(readFileSync(filePath, "utf8"))
		const value = data && typeof data === "object" ? (data as { workspaces?: unknown }).workspaces : undefined
		if (value === "none" || value === "many") return value
		if (value === "some") return "many"
		return "one"
	} catch {
		return "one"
	}
}

export function accountHasWorkspaces(filePath = process.env[ACCOUNT_PATH_ENV]): boolean {
	return accountWorkspaces(filePath) !== "none"
}
