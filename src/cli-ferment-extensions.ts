import { FERMENT_V2_RESOURCE_ID } from "./extensions/ferment-v2/constants.js"
import fermentV2Extension from "./extensions/ferment-v2/index.js"
import fermentV3Extension from "./extensions/ferment-v3/index.js"
import type { ManagedExtensionFactory } from "./resources/filter.js"

/** CLI resource-to-factory bindings for the supported Ferment workflows. */
export const FERMENT_V3_MANAGED_EXTENSION = {
	id: "extensions.ferment",
	factory: fermentV3Extension,
} satisfies ManagedExtensionFactory

export const FERMENT_V2_MANAGED_EXTENSION = {
	id: FERMENT_V2_RESOURCE_ID,
	factory: fermentV2Extension,
} satisfies ManagedExtensionFactory

export const FERMENT_MANAGED_EXTENSION_FACTORIES = [
	FERMENT_V3_MANAGED_EXTENSION,
	FERMENT_V2_MANAGED_EXTENSION,
] satisfies ManagedExtensionFactory[]
