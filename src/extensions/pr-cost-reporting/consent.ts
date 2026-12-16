import { resolve } from "node:path"
import { getAgentDir } from "@earendil-works/pi-coding-agent"
import { readReportingConsentSnapshot } from "@getkimchi/kimchi-bridge/reconcile"
import { prReportingConsentAgentDir } from "../../agent-dir.js"
import { type PrReportingConsent, readPrReportingConsent } from "../../config.js"
import { isTelemetryEnabled } from "../../telemetry-policy.js"

/** The agent directory PR-reporting consent lives in. */
function consentAgentDir(): string {
	return prReportingConsentAgentDir(resolve(getAgentDir()))
}

/**
 * The user's saved PR-reporting choice, read live from disk. The PR-cost host port answers reporting
 * consent with this read, so PR-cost uploads and telemetry use one source.
 */
export function readLivePrReportingConsent(agentDir: string = consentAgentDir()): PrReportingConsent | undefined {
	return readPrReportingConsent(undefined, agentDir)
}

/** A choice allows PR reporting when it is "on", or when it follows an enabled telemetry setting. */
function reportingAllowed(choice: PrReportingConsent): boolean {
	if (choice === "on") return true
	if (choice === "follow-telemetry") return isTelemetryEnabled()
	return false
}

/**
 * Whether the user's PR-reporting choice allows a telemetry event to carry a PR URL.
 *
 * The live answer comes from readLivePrReportingConsent, never cached, so an explicit choice
 * applies to the next event. The decision mirrors what PR-cost uploads do with
 * that answer: "on" and "off" decide outright, "follow-telemetry" follows telemetry consent, and
 * an unset answer leaves the decision to the legacy reporting-state mirror (a missing mirror
 * follows telemetry, exactly as a fresh reporting state does).
 *
 * A read that fails answers false: consent never changes the run, so the event goes out without
 * the URL rather than not at all.
 */
export async function prUrlTelemetryAllowed(): Promise<boolean> {
	try {
		const agentDir = consentAgentDir()
		const choice = readLivePrReportingConsent(agentDir)
		if (choice !== undefined) return reportingAllowed(choice)
		return reportingAllowed((await readReportingConsentSnapshot(agentDir)).choice)
	} catch {
		return false
	}
}
