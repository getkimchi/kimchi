import { COST_PER_PR_RESOURCE_ID } from "@getkimchi/kimchi-bridge/reconcile"
import {
	inspectPrReportingConsent,
	type PrReportingConsent,
	readPrReportingConsent,
	readPrReportingPolicy,
} from "../../config.js"
import { getResourcePolicy } from "../../resources/store.js"

export type PrReportingEnforcement = "on" | "off" | undefined

/** The Cost to PR resource's mandatory PR-reporting state, independent of ordinary telemetry. */
export function prReportingEnforcement(): PrReportingEnforcement {
	const policy = getResourcePolicy(COST_PER_PR_RESOURCE_ID)
	if (policy === "FORCE_ON") return "on"
	if (policy === "FORCE_OFF") return "off"
	return undefined
}

/** True while a reporting pass must not run because activation metadata is missing or raw consent holds. */
export function prReportingConsentHeld(configPath?: string, agentDir?: string): boolean {
	if (prReportingEnforcement()) return readPrReportingPolicy(configPath).policy === undefined
	return inspectPrReportingConsent(configPath, agentDir).hold !== undefined
}

/** The effective live consent used by the bridge; ordinary telemetry still supplies the default. */
export function effectivePrReportingConsent(configPath?: string, agentDir?: string): PrReportingConsent | undefined {
	const enforcement = prReportingEnforcement()
	if (!enforcement) return readPrReportingConsent(configPath, agentDir)
	const current = readPrReportingPolicy(configPath)
	if (current.invalid || !current.policy) return "off"
	return enforcement
}
