import { existsSync, readFileSync } from "node:fs"

/** Browser host page: file the sidebar uses to flip the mock account between "has workspaces" and "none yet". */
export const ACCOUNT_PATH_ENV = "KIMCHI_REMOTE_PROTOTYPE_ACCOUNT"

/**
 * Prototype-only stand-in for "does this user already have a Remote Workspace?".
 * Production asks the cloud API; here the answer is in-memory mock data that
 * defaults to "yes" unless the host page says otherwise.
 */
export function accountHasWorkspaces(filePath = process.env[ACCOUNT_PATH_ENV]): boolean {
	if (!filePath || !existsSync(filePath)) return true
	try {
		const data: unknown = JSON.parse(readFileSync(filePath, "utf8"))
		return !(data && typeof data === "object" && (data as { workspaces?: unknown }).workspaces === "none")
	} catch {
		return true
	}
}
