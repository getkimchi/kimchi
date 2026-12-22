import type { ExtensionFactory } from "@earendil-works/pi-coding-agent"
import type { OrgPolicy } from "../api/org-settings.js"
import { getAllowedModes } from "../extensions/permissions/policy.js"
import { getOrgPolicy, getOrgReportingRevision } from "../org-policy.js"
import { STATIC_RESOURCE_DEFINITIONS } from "./definitions.js"
import { discoverPackageResources } from "./package-resources.js"
import { isResourceEnabled, isResourceEnabledWithPolicy } from "./store.js"
import type { ResourceDefinition } from "./types.js"

export interface ManagedExtensionFactory {
	id: string
	name?: string
	factory: ExtensionFactory
}

export function enabledExtensionFactories(factories: readonly ManagedExtensionFactory[]): ExtensionFactory[] {
	return factories.filter(({ id }) => isResourceEnabled(id)).map(({ factory }) => factory)
}

/** Keep the list stable so Pi can re-evaluate policy on reload. */
export function policyManagedExtensionFactories(
	factories: readonly ManagedExtensionFactory[],
): Array<{ name: string; factory: ExtensionFactory }> {
	return factories.map(({ id, name, factory }) => ({
		name: name ?? id.replace(/^extensions\./, ""),
		factory: (pi) => {
			if (isResourceEnabled(id)) return factory(pi)
		},
	}))
}

interface PolicyBinding {
	resources: OrgPolicy["resources"]
	modes: string
	reportingRevision: number
}

const bound = new WeakMap<object, PolicyBinding & { packageResources: ResourceDefinition[] }>()

/** Must be one of the first factories, before a startup login can change policy. */
export const orgPolicyBindingExtension: ExtensionFactory = (pi) => {
	const captured: PolicyBinding = {
		resources: getOrgPolicy()?.resources,
		modes: [...getAllowedModes()].join(","),
		reportingRevision: getOrgReportingRevision(),
	}
	pi.on("session_start", (_event, ctx) => {
		bound.set(ctx.sessionManager, { ...captured, packageResources: discoverPackageResources(ctx.cwd) })
	})
}

export function needsOrgPolicyRebind(sessionManager: object, includeModeChoices = false): boolean {
	const applied = bound.get(sessionManager)
	if (!applied) return false
	if (applied.reportingRevision !== getOrgReportingRevision()) return true
	if (includeModeChoices && applied.modes !== [...getAllowedModes()].join(",")) return true
	const current = getOrgPolicy()?.resources
	if (current === applied.resources) return false
	return [...STATIC_RESOURCE_DEFINITIONS, ...applied.packageResources].some(
		({ id, restartRequired, defaultEnabled }) => {
			const before = applied.resources?.[id]
			const after = current?.[id]
			return (
				restartRequired &&
				before !== after &&
				isResourceEnabledWithPolicy(id, before, undefined, defaultEnabled) !==
					isResourceEnabledWithPolicy(id, after, undefined, defaultEnabled)
			)
		},
	)
}
