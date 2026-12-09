import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const CONSENT_CONFLICT_WARNING = "Stored PR-reporting consent choices conflict. Reporting is paused."

export function resetPrReportingForMixedVersion(homeDir: string): void {
	const configPath = join(homeDir, ".config", "kimchi", "config.json")
	const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>
	writeFileSync(configPath, `${JSON.stringify({ ...config, prReporting: "on" }, null, 2)}\n`)
}

/** A valid older explicit opt-out with a synced revision sidecar. */
export function writeLegacyOptOut(agentDir: string): void {
	const directory = join(agentDir, "pr-cost-reporting")
	mkdirSync(directory, { recursive: true, mode: 0o700 })
	writeFileSync(
		join(directory, "state.json"),
		`${JSON.stringify({ version: 1, enabled: false, producerId: "55555555-5555-4555-8555-555555555555", entries: {} })}\n`,
	)
	writeFileSync(join(directory, "state.version"), "1\n")
}
