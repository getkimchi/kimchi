import { beforeEach, describe, expect, it, vi } from "vitest"
import { FERMENT_MANAGED_EXTENSION_FACTORIES } from "./cli-ferment-extensions.js"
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

		// The wrapper list stays stable so policy can bind again on reload.
		const policyFactories = policyManagedExtensionFactories(FERMENT_MANAGED_EXTENSION_FACTORIES)
		expect(policyFactories).toHaveLength(FERMENT_MANAGED_EXTENSION_FACTORIES.length)
		for (const policyFactory of policyFactories) policyFactory(api)

		const otherFactory = factory === fermentV3Extension ? fermentV2Extension : fermentV3Extension
		expect(factory).toHaveBeenCalledTimes(1)
		expect(factory).toHaveBeenCalledWith(api)
		expect(otherFactory).not.toHaveBeenCalled()
	})
})
