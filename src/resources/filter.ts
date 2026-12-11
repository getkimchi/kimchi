import type { ExtensionFactory } from "@earendil-works/pi-coding-agent"
import type { OrgPolicy } from "../api/org-settings.js"
import { getAllowedModes } from "../extensions/permissions/policy.js"
import { getOrgPolicy, getOrgReportingRevision } from "../org-policy.js"
import { STATIC_RESOURCE_DEFINITIONS } from "./definitions.js"
import { isResourceEnabled, isResourceEnabledWithPolicy } from "./store.js"

export interface ManagedExtensionFactory {
	id: string
	factory: ExtensionFactory
}

export function enabledExtensionFactories(factories: readonly ManagedExtensionFactory[]): ExtensionFactory[] {
	return factories.filter(({ id }) => isResourceEnabled(id)).map(({ factory }) => factory)
}

/** Keep the list stable so Pi can re-evaluate policy on reload. */
export function policyManagedExtensionFactories(factories: readonly ManagedExtensionFactory[]): ExtensionFactory[] {
	return factories.map(({ id, factory }) => (pi) => {
		if (isResourceEnabled(id)) return factory(pi)
	})
}

interface PolicyBinding {
	resources: OrgPolicy["resources"]
	modes: string
	reportingRevision: number
}

const bound = new WeakMap<object, PolicyBinding>()

/** Must be one of the first factories, before a startup login can change policy. */
export const orgPolicyBindingExtension: ExtensionFactory = (pi) => {
	const captured: PolicyBinding = {
		resources: getOrgPolicy()?.resources,
		modes: [...getAllowedModes()].join(","),
		reportingRevision: getOrgReportingRevision(),
	}
	pi.on("session_start", (_event, ctx) => {
		bound.set(ctx.sessionManager, captured)
	})
}

export function needsOrgPolicyRebind(sessionManager: object, includeModeChoices = false): boolean {
	const applied = bound.get(sessionManager)
	if (!applied) return false
	if (applied.reportingRevision !== getOrgReportingRevision()) return true
	if (includeModeChoices && applied.modes !== [...getAllowedModes()].join(",")) return true
	const current = getOrgPolicy()?.resources
	if (current === applied.resources) return false
	return STATIC_RESOURCE_DEFINITIONS.some(({ id, restartRequired }) => {
		const before = applied.resources?.[id]
		const after = current?.[id]
		return (
			restartRequired &&
			before !== after &&
			isResourceEnabledWithPolicy(id, before) !== isResourceEnabledWithPolicy(id, after)
		)
	})
}
