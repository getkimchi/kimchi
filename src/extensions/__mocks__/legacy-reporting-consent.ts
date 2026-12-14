import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import type { ReportingConsent, ReportingState } from "@getkimchi/kimchi-bridge/reconcile"
import { expect } from "vitest"

/** Run the public Bun-only consent writer without duplicating its storage schema. */
export function writeLegacyReportingConsent(
	agentDir: string,
	choice: ReportingConsent,
	options: { expectedLegacyVersion?: number } = {},
): Promise<ReportingState> {
	const request = JSON.stringify({ agentDir, choice, ...options })
	const result = spawnSync(
		"bun",
		[
			"--eval",
			`import { installKimchiHostPorts } from "./src/extensions/work-attribution/host-ports.ts"
import { setReportingConsent } from "@getkimchi/kimchi-bridge/reconcile"
const request = JSON.parse(process.argv.at(-1))
installKimchiHostPorts()
const state = await setReportingConsent(request.agentDir, request.choice, {
	expectedLegacyVersion: request.expectedLegacyVersion,
})
console.log(JSON.stringify(state))`,
			"--",
			request,
		],
		{ cwd: fileURLToPath(new URL("../../../", import.meta.url)), encoding: "utf8" },
	)

	expect(result.status, result.stderr || result.error?.message).toBe(0)
	// stdout is the public SDK's own serialized ReportingState.
	const state = JSON.parse(result.stdout) as ReportingState
	return Promise.resolve(state)
}

/** Seed legacy reporting through the same public Bun-only setter. */
export async function seedLegacyReportingEnabled(agentDir: string, enabled: boolean): Promise<ReportingState> {
	return writeLegacyReportingConsent(agentDir, enabled ? "on" : "off")
}
