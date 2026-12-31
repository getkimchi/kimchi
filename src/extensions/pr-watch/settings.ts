import { join } from "node:path"
import { getAgentDir } from "@earendil-works/pi-coding-agent"
import { readJson, readJsonCached, writeJson } from "../../config/json.js"

function settingsPath(): string {
	return join(getAgentDir(), "pr-watch.json")
}

export function readPRWatchPreference(): boolean | undefined {
	try {
		const value = readJsonCached(settingsPath()).enabled
		return typeof value === "boolean" ? value : undefined
	} catch {
		return undefined
	}
}

export function writePRWatchPreference(enabled: boolean): void {
	const path = settingsPath()
	// Refuse malformed state instead of overwriting it with a new decision.
	writeJson(path, { ...readJson(path), enabled })
}

/** Whether finished repairs may answer and resolve the review threads they fixed. Defaults to yes. */
export function readPRWatchReplies(): boolean {
	try {
		const { replies } = readJsonCached(settingsPath())
		// Only an absent key keeps the default; a present but malformed value must not open the writes.
		if (replies === undefined) return true
		return typeof replies === "boolean" ? replies : false
	} catch {
		// A corrupt settings file must not open the reply writes; only a readable file may allow them.
		return false
	}
}
