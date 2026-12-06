import { describe, expect, it } from "vitest"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { withExperimentalFeatures } from "../experimental.js"
import reviewCommandExtension, { isReviewCommandEnabled } from "./extension.js"

describe("review command completions before session start", () => {
	it("returns null instead of throwing before the invocation cwd is known", async () => {
		await withExperimentalFeatures(true, async () => {
			const { api, getRegisteredCommand } = createExtensionApi()
			reviewCommandExtension(api)
			const review = getRegisteredCommand("review")
			await expect(review.getArgumentCompletions?.("feature")).resolves.toBeNull()
		})
	})
})

describe("review command experimental gate", () => {
	it.each([
		{ experimental: false, review: false, print: false, enabled: false },
		{ experimental: false, review: true, print: false, enabled: false },
		{ experimental: true, review: false, print: false, enabled: true },
		{ experimental: true, review: false, print: true, enabled: true },
		{ experimental: false, review: false, print: true, enabled: false },
		{ experimental: false, review: true, print: true, enabled: true },
		{ experimental: true, review: true, print: true, enabled: true },
	])("returns $enabled for experimental=$experimental review=$review print=$print", (options) => {
		expect(isReviewCommandEnabled(options)).toBe(options.enabled)
	})
})
