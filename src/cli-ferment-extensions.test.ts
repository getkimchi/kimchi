import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { FERMENT_V2_EXTENSION_FACTORIES, FERMENT_V3_EXTENSION_FACTORIES } from "./cli-ferment-extensions.js"
import { createExtensionApi } from "./extensions/__mocks__/extension-api.js"
import fermentV2Extension from "./extensions/ferment-v2/index.js"
import fermentV3Extension from "./extensions/ferment-v3/index.js"
import { isResourceEnabled } from "./resources/store.js"

vi.mock(import("./resources/store.js"), async (importOriginal) => ({
	...(await importOriginal()),
	isResourceEnabled: vi.fn(),
}))
vi.mock("./extensions/ferment-v2/index.js", () => ({ default: vi.fn() }))
vi.mock("./extensions/ferment-v3/index.js", () => ({ default: vi.fn() }))

/** Run the same lists cli.ts spreads into the session's extension factories. */
function loadFermentFactories(api: ExtensionAPI): void {
	for (const policyFactory of [...FERMENT_V3_EXTENSION_FACTORIES, ...FERMENT_V2_EXTENSION_FACTORIES]) {
		void policyFactory.factory(api)
	}
}

describe("Ferment CLI extension factories", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it.each([
		{ resourceId: "extensions.ferment", factory: fermentV3Extension, other: fermentV2Extension },
		{ resourceId: "extensions.ferment-v2", factory: fermentV2Extension, other: fermentV3Extension },
	])("loads only the $resourceId factory when policy enables it", ({ resourceId, factory, other }) => {
		vi.mocked(isResourceEnabled).mockImplementation((id) => id === resourceId)
		const { api } = createExtensionApi()

		loadFermentFactories(api)

		expect(factory).toHaveBeenCalledTimes(1)
		expect(factory).toHaveBeenCalledWith(api)
		expect(other).not.toHaveBeenCalled()
	})

	it("loads neither factory when policy disables both resources", () => {
		vi.mocked(isResourceEnabled).mockReturnValue(false)
		const { api } = createExtensionApi()

		loadFermentFactories(api)

		expect(fermentV3Extension).not.toHaveBeenCalled()
		expect(fermentV2Extension).not.toHaveBeenCalled()
	})
})
