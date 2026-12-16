import { beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { withPromptChromeHidden } from "./prompt-ui.js"

const tips = vi.hoisted(() => {
	const restore = vi.fn()
	return { restore, set: vi.fn(() => restore) }
})

vi.mock("../tips/index.js", () => ({ setTipWidgetLocation: tips.set }))

function createCtx() {
	const ctx = createContext()
	return { ctx, setWorkingVisible: vi.mocked(ctx.ui.setWorkingVisible) }
}

describe("withPromptChromeHidden", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("hides tips and the working indicator while the prompt is open", async () => {
		const { ctx, setWorkingVisible } = createCtx()

		const result = await withPromptChromeHidden(ctx, async () => {
			expect(tips.set).toHaveBeenCalledWith("hidden")
			expect(tips.restore).not.toHaveBeenCalled()
			expect(setWorkingVisible).toHaveBeenLastCalledWith(false)
			return "picked"
		})

		expect(result).toBe("picked")
		expect(tips.restore).toHaveBeenCalledTimes(1)
		expect(setWorkingVisible).toHaveBeenLastCalledWith(true)
	})
})

describe("withPromptChromeHidden errors", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("restores tips and the working indicator when the prompt throws", async () => {
		const { ctx, setWorkingVisible } = createCtx()

		await expect(
			withPromptChromeHidden(ctx, async () => {
				throw new Error("dialog failed")
			}),
		).rejects.toThrow("dialog failed")

		expect(tips.restore).toHaveBeenCalledTimes(1)
		expect(setWorkingVisible).toHaveBeenLastCalledWith(true)
	})
})
