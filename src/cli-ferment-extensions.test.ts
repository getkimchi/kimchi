import { beforeEach, describe, expect, it, vi } from "vitest"
import { FERMENT_V2_MANAGED_EXTENSION, FERMENT_V3_MANAGED_EXTENSION } from "./cli-ferment-extensions.js"
import { createExtensionApi } from "./extensions/__mocks__/extension-api.js"
import fermentV2Extension from "./extensions/ferment-v2/index.js"
import fermentV3Extension from "./extensions/ferment-v3/index.js"
import { policyManagedExtensionFactories } from "./resources/filter.js"
import { isResourceEnabled } from "./resources/store.js"

vi.mock(import("./resources/store.js"), async (importOriginal) => ({
	...(await importOriginal()),
	isResourceEnabled: vi.fn(),
}))
vi.mock("./extensions/ferment-v2/index.js", () => ({ default: vi.fn() }))
vi.mock("./extensions/ferment-v3/index.js", () => ({ default: vi.fn() }))

describe("Ferment CLI extension factories", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it.each([
		{ resourceId: "extensions.ferment", factory: fermentV3Extension },
		{ resourceId: "extensions.ferment-v2", factory: fermentV2Extension },
	])("loads the supported factory for $resourceId", ({ resourceId, factory }) => {
		vi.mocked(isResourceEnabled).mockImplementation((id) => id === resourceId)
		const { api } = createExtensionApi()

		// cli.ts wires each binding through its own policy wrapper.
		for (const binding of [FERMENT_V3_MANAGED_EXTENSION, FERMENT_V2_MANAGED_EXTENSION]) {
			for (const policyFactory of policyManagedExtensionFactories([binding])) policyFactory(api)
		}

		const otherFactory = factory === fermentV3Extension ? fermentV2Extension : fermentV3Extension
		expect(factory).toHaveBeenCalledTimes(1)
		expect(factory).toHaveBeenCalledWith(api)
		expect(otherFactory).not.toHaveBeenCalled()
	})
})
