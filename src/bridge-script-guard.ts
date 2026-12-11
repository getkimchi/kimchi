import { basename, dirname, isAbsolute, sep } from "node:path"

const BRIDGE_DIRECTORY = "kimchi-bridge"
const BRIDGE_SCRIPT_NAMES = new Set(["current.mjs", "kimchi-bridge.mjs"])

/** True for bridge script paths in the install directory or a release layout; they only work as BUN_BE_BUN=1. */
export function isBridgeScriptInvocation(args: readonly string[]): boolean {
	const scriptPath = args[0]
	if (!scriptPath || !isAbsolute(scriptPath)) return false

	return (
		(BRIDGE_SCRIPT_NAMES.has(basename(scriptPath)) && scriptPath.split(sep).includes(BRIDGE_DIRECTORY)) ||
		(basename(scriptPath) === "kimchi-bridge.mjs" &&
			basename(dirname(scriptPath)) === "lib" &&
			basename(dirname(dirname(dirname(scriptPath)))) === "releases")
	)
}
