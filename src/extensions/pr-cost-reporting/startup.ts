import { mkdir } from "node:fs/promises"
import { type ExtensionAPI, type ExtensionFactory, getAgentDir } from "@earendil-works/pi-coding-agent"
import { COST_PER_PR_RESOURCE_ID } from "@getkimchi/kimchi-bridge/reconcile"
import { prReportingConsentAgentDir } from "../../agent-dir.js"
import { readPrReportingPolicy } from "../../config.js"
import { isResourceEnabled } from "../../resources/store.js"
import { type ConsentMigrationOutcome, reconcilePrReportingConsent } from "./consent-migration.js"
import { prReportingEnforcement } from "./policy.js"

/** Where consent is reconciled: the default agent directory, whichever one the session runs in. */
export function consentAgentDir(): string {
	return prReportingConsentAgentDir(getAgentDir())
}

export async function migrateReportingConsent(): Promise<ConsentMigrationOutcome> {
	const agentDir = consentAgentDir()
	// A session given another agent directory can be the first to need the default one, and the
	// legacy state cannot be read or written in a directory that does not exist.
	if (agentDir !== getAgentDir()) await mkdir(agentDir, { recursive: true, mode: 0o700 }).catch(() => {})
	return reconcilePrReportingConsent(agentDir)
}

/** Whether a disabled Cost to PR resource still has policy enforcement state to reconcile. */
function hasPolicyWork(): boolean {
	if (isResourceEnabled(COST_PER_PR_RESOURCE_ID)) return false
	const { policy, invalid } = readPrReportingPolicy()
	return prReportingEnforcement() !== undefined || policy !== undefined || invalid
}

/**
 * Reconciles PR-reporting consent when the Cost to PR extensions are gated off, such as Force off
 * or a soft default off after an earlier Force on. The forced legacy mirror otherwise stays at its
 * last enforced value for older builds and plugins, and the restoration record never clears.
 */
export const prReportingPolicyStartupExtension: ExtensionFactory = (pi: ExtensionAPI) => {
	pi.on("session_start", async () => {
		if (!hasPolicyWork()) return
		await migrateReportingConsent()
	})
}
