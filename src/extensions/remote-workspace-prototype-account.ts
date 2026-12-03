import { existsSync, readFileSync } from "node:fs"

/** Browser host page: file the sidebar uses to flip the mock account between its three states. */
export const ACCOUNT_PATH_ENV = "KIMCHI_REMOTE_PROTOTYPE_ACCOUNT"

/**
 * - `some`: the user already has workspaces to reuse.
 * - `none`: new to Remote Workspaces; creating one is the next step.
 * - `created`: came back from the console having created exactly one workspace.
 */
export type AccountWorkspaces = "some" | "none" | "created"

/**
 * Prototype-only stand-in for "which Remote Workspaces does this user have?".
 * Production asks the cloud API; here the answer is in-memory mock data that
 * defaults to "some" unless the host page says otherwise.
 */
export function accountWorkspaces(filePath = process.env[ACCOUNT_PATH_ENV]): AccountWorkspaces {
	if (!filePath || !existsSync(filePath)) return "some"
	try {
		const data: unknown = JSON.parse(readFileSync(filePath, "utf8"))
		const value = data && typeof data === "object" ? (data as { workspaces?: unknown }).workspaces : undefined
		return value === "none" || value === "created" ? value : "some"
	} catch {
		return "some"
	}
}

export function accountHasWorkspaces(filePath = process.env[ACCOUNT_PATH_ENV]): boolean {
	return accountWorkspaces(filePath) !== "none"
}
