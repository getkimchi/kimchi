export const RESOURCE_KINDS = ["hooks", "extensions", "tools", "plugins", "skills"] as const

export type ResourceKind = (typeof RESOURCE_KINDS)[number]
export type ResourceId = `${ResourceKind}.${string}`

export interface ResourceDefinition {
	id: string
	kind: ResourceKind
	experimental?: boolean
	label: string
	description: string
	defaultEnabled: boolean
	restartRequired?: boolean
	/**
	 * An org FORCE_OFF on this resource also locks this one off, as long as
	 * this one has no org policy of its own. A feature that moved to a new id
	 * needs this: existing org policies only name the old id.
	 */
	inheritsOrgForceOffFrom?: ResourceId
	/**
	 * With `inheritsOrgForceOffFrom`: a soft ON/OFF entry of this resource's
	 * own does not cancel the inherited lock; only its own FORCE_ON/FORCE_OFF
	 * does. Use it when this id's existing org entries were written for a
	 * different feature, so a soft entry there is no decision about this one.
	 */
	inheritedForceOffYieldsOnlyToForce?: true
}

export interface ResourceSettings {
	resources: Partial<Record<ResourceId, boolean>>
	/** `false` turns off every resource not set to `true` in `resources`. */
	resourcesDefault?: false
}

export interface ListedResourceSetting {
	id: ResourceId
	enabled: boolean
	overridden: true
}
