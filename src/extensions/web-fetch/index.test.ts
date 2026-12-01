import { describe, expect, it } from "vitest"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import webFetchExtension from "./index.js"

describe("webFetchExtension", () => {
	it("the web_fetch description says only public internet addresses can be fetched", () => {
		const mock = createExtensionApi()
		webFetchExtension(mock.api)

		expect(mock.getRegisteredTool("web_fetch").description).toMatch(/ Only public internet addresses can be fetched\.$/)
	})
})
