import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

/** Browser host: points kimchi at a file that selects the prototype UX (v1 vs v2). */
export const UX_PATH_ENV = "KIMCHI_REMOTE_PROTOTYPE_UX"

export type PrototypeUxVersion = "v1" | "v2"

/**
 * Prototype UX versions (host sidebar). Location ask is retired for both —
 * bare kimchi always starts local; Remote via /remote-workspaces or ctrl+e.
 */
export function readPrototypeUxVersion(filePath = process.env[UX_PATH_ENV]): PrototypeUxVersion {
	if (!filePath || !existsSync(filePath)) return "v1"
	try {
		const value = JSON.parse(readFileSync(filePath, "utf8")).version
		return value === "v2" ? "v2" : "v1"
	} catch {
		return "v1"
	}
}

export function writePrototypeUxVersion(
	version: PrototypeUxVersion,
	filePath = process.env[UX_PATH_ENV],
): PrototypeUxVersion {
	if (!filePath) return version
	mkdirSync(dirname(filePath), { recursive: true })
	const clean: { version: PrototypeUxVersion } = { version: version === "v2" ? "v2" : "v1" }
	const tmp = `${filePath}.tmp`
	writeFileSync(tmp, `${JSON.stringify(clean)}\n`, { mode: 0o600 })
	renameSync(tmp, filePath)
	return clean.version
}

export function isPrototypeUxV2(): boolean {
	return readPrototypeUxVersion() === "v2"
}
