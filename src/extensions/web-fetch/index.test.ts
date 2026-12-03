import { describe, expect, it } from "vitest"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import webFetchExtension from "./index.js"

describe("webFetchExtension", () => {
	it("the web_fetch description names the public-only default and tells the model to ask the user", () => {
		const mock = createExtensionApi()
		webFetchExtension(mock.api)

		expect(mock.getRegisteredTool("web_fetch").description).toMatch(
			/ By default only public internet addresses can be fetched\. If a private address is needed, ask the user\. Do not change webFetch\.allowPrivateNetworks yourself\.$/,
		)
	})
})
