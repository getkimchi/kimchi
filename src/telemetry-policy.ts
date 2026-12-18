import type { OrgPolicy } from "./api/org-settings.js"
import { readTelemetryConfig, type TelemetryConfig } from "./config.js"
import { getOrgPolicy, getOrgReportingRevision } from "./org-policy.js"

/** Usage reporting follows the active org policy without rewriting user consent. */
export type UsageReportingPolicy = NonNullable<OrgPolicy["usageReporting"]>

export const ERROR_REPORTING_ENV = "KIMCHI_ERROR_REPORTING"

/** The user's error-reporting switch and telemetry setting, before org enforcement. */
export function userAllowsErrorReporting(env: NodeJS.ProcessEnv = process.env): boolean {
	const environment = env[ERROR_REPORTING_ENV]?.trim().toLowerCase()
	const switchEnabled = !(
		environment === "0" ||
		environment === "false" ||
		environment === "off" ||
		environment === "no"
	)
	return switchEnabled && readTelemetryConfig().enabled
}

/** The org's usage-reporting directive for this session, if any. */
export function usageReportingPolicy(): UsageReportingPolicy | undefined {
	return getOrgPolicy()?.usageReporting
}

/** True when the org forces telemetry on or off this session (USER_CHOICE is not enforcement). */
export function isTelemetryPolicyEnforced(): boolean {
	const policy = usageReportingPolicy()
	return policy === "FORCE_ON" || policy === "FORCE_OFF"
}

/** Apply the org directive to a user-level enabled flag; pass-through unless enforced. */
export function enforceTelemetryEnabled(userEnabled: boolean): boolean {
	const policy = usageReportingPolicy()
	if (policy === "FORCE_ON") return true
	if (policy === "FORCE_OFF") return false
	return userEnabled
}

/**
 * Return `config` with `enabled` clamped by the org policy. Identity when
 * unenforced; otherwise a shallow copy — endpoints, headers, and apiKey must
 * survive a FORCE_ON flip so reporting actually reaches the backend.
 */
export function applyTelemetryPolicy(config: TelemetryConfig): TelemetryConfig {
	const enabled = enforceTelemetryEnabled(config.enabled)
	if (enabled === config.enabled) return config
	return { ...config, enabled }
}

/** Capture reporting eligibility for a specific collecting runtime or send. */
export function captureTelemetryPolicyGate(): () => boolean {
	const revision = getOrgReportingRevision()
	return () => revision === getOrgReportingRevision() && usageReportingPolicy() !== "FORCE_OFF"
}

/** Effective telemetry gate: the user's setting with the org directive applied. */
export function isTelemetryEnabled(): boolean {
	return enforceTelemetryEnabled(readTelemetryConfig().enabled)
}

/**
 * Freshly read telemetry config with `enabled` clamped by the org policy.
 * Identity when unenforced; endpoints, headers, and apiKey survive a FORCE_ON
 * flip so reporting actually reaches the backend.
 */
export function readEffectiveTelemetryConfig(): TelemetryConfig {
	return applyTelemetryPolicy(readTelemetryConfig())
}
