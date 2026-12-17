import { FERMENT_V2_RESOURCE_ID } from "./extensions/ferment-v2/constants.js"
import fermentV2Extension from "./extensions/ferment-v2/index.js"
import fermentV3Extension from "./extensions/ferment-v3/index.js"
import { policyManagedExtensionFactories } from "./resources/filter.js"

/** `extensions.ferment` → Ferment V3, loaded only while org policy enables it. cli.ts spreads this list. */
export const FERMENT_V3_EXTENSION_FACTORIES = policyManagedExtensionFactories([
	{ id: "extensions.ferment", factory: fermentV3Extension },
])

/** `extensions.ferment-v2` → Ferment V2, loaded only while org policy enables it. cli.ts spreads this list. */
export const FERMENT_V2_EXTENSION_FACTORIES = policyManagedExtensionFactories([
	{ id: FERMENT_V2_RESOURCE_ID, factory: fermentV2Extension },
])
