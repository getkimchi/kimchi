import { describe, expect, it, vi } from "vitest"
import { FERMENT_MANAGED_EXTENSION_FACTORIES } from "./cli-ferment-extensions.js"
import fermentV2Extension from "./extensions/ferment-v2/index.js"
import fermentV3Extension from "./extensions/ferment-v3/index.js"
import { enabledExtensionFactories } from "./resources/filter.js"
import { isResourceEnabled } from "./resources/store.js"

vi.mock(import("./resources/store.js"), async (importOriginal) => ({
	...(await importOriginal()),
	isResourceEnabled: vi.fn(),
}))

describe("Ferment CLI extension factories", () => {
	it.each([
		{ resourceId: "extensions.ferment", factory: fermentV3Extension },
		{ resourceId: "extensions.ferment-v2", factory: fermentV2Extension },
	])("selects the supported factory for $resourceId", ({ resourceId, factory }) => {
		vi.mocked(isResourceEnabled).mockImplementation((id) => id === resourceId)

		expect(enabledExtensionFactories(FERMENT_MANAGED_EXTENSION_FACTORIES)).toEqual([factory])
	})
})
