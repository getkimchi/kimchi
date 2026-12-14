import { describe, expect, it } from "vitest"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { safeSendMessage } from "./safe-send.js"

const message = { customType: "test", content: "hello", display: false }

describe("safeSendMessage", () => {
	it("sends the message on a live runtime", () => {
		const { api, sendMessage } = createExtensionApi()

		safeSendMessage(api, message, { deliverAs: "steer" })

		expect(sendMessage).toHaveBeenCalledWith(message, { deliverAs: "steer" })
	})

	it("swallows the stale-ctx error after a session replacement", () => {
		const { api, invalidate, sendMessage } = createExtensionApi()
		invalidate()

		expect(() => safeSendMessage(api, message)).not.toThrow()
		expect(sendMessage).toHaveBeenCalledTimes(1)
	})
})

describe("safeSendMessage errors", () => {
	it("rethrows errors that are not stale-ctx errors", () => {
		const { api, sendMessage } = createExtensionApi()
		sendMessage.mockImplementation(() => {
			throw new Error("boom")
		})

		expect(() => safeSendMessage(api, message)).toThrow("boom")
	})
})
