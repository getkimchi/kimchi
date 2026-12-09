import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { PROTOTYPE_OAUTH_APPS } from "./remote-workspace-prototype-connections.js"

/** Browser host: file that flips whether the org has OAuth apps under Connectors. */
export const CONNECTORS_PATH_ENV = "KIMCHI_REMOTE_PROTOTYPE_CONNECTORS"

/**
 * - `configured`: GitHub / GitLab OAuth apps exist (default).
 * - `none`: admin hasn’t set up Connectors yet — create flow shows the ask-admin state.
 */
export type PrototypeConnectors = "configured" | "none"

export const NO_OAUTH_APPS_PROMPT = "You don’t have any OAuth apps in your organization."

export const NO_OAUTH_APPS_DESCRIPTION =
	"Ask your admin to set them up in Kimchi Console / Connectors."

export function prototypeConnectors(filePath = process.env[CONNECTORS_PATH_ENV]): PrototypeConnectors {
	if (!filePath || !existsSync(filePath)) return "configured"
	try {
		const data: unknown = JSON.parse(readFileSync(filePath, "utf8"))
		const value = data && typeof data === "object" ? (data as { connectors?: unknown }).connectors : undefined
		return value === "none" ? "none" : "configured"
	} catch {
		return "configured"
	}
}

/** OAuth apps available for the create-flow Connections step (empty when none configured). */
export function prototypeOauthAppsForCreate() {
	return prototypeConnectors() === "none" ? [] : [...PROTOTYPE_OAUTH_APPS]
}

export function writePrototypeConnectors(
	state: PrototypeConnectors,
	filePath = process.env[CONNECTORS_PATH_ENV],
): void {
	if (!filePath) return
	mkdirSync(dirname(filePath), { recursive: true })
	const tmp = `${filePath}.tmp`
	writeFileSync(tmp, `${JSON.stringify({ connectors: state })}\n`, { mode: 0o600 })
	renameSync(tmp, filePath)
}
