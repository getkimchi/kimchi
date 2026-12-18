import { afterEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import thinkingStepsExtension from "./index.js"
import * as persistence from "./persistence.js"
import { resetThinkingStepsViewState } from "./state.js"

const { retainThinkingStepsPatchMock } = vi.hoisted(() => ({ retainThinkingStepsPatchMock: vi.fn() }))

vi.mock("./internal-patch.js", () => ({ retainThinkingStepsPatch: retainThinkingStepsPatchMock }))

describe("thinking steps patch startup", () => {
	afterEach(() => {
		vi.restoreAllMocks()
		resetThinkingStepsViewState()
	})

	it("logs the patch failure and reserves degraded notices for explicit actions", async () => {
		retainThinkingStepsPatchMock.mockRejectedValueOnce(new Error("patch refused"))
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
		const harness = createExtensionApi()
		thinkingStepsExtension(harness.api)
		const ctx = createContext()

		await harness.getHandler("session_start")({ type: "session_start", reason: "startup" }, ctx)

		expect(warning).toHaveBeenCalledWith("kimchi: thinking steps patch error: patch refused")
		expect(ctx.ui.notify).not.toHaveBeenCalled()

		const toggle = vi.mocked(harness.api.registerShortcut).mock.calls[0]?.[1].handler
		if (!toggle) throw new Error("thinking toggle was not registered")
		await toggle(ctx)
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"Thinking steps is using Pi's native thinking renderer for this session; live mode switching is disabled.",
			"warning",
		)
		expect(warning).toHaveBeenCalledTimes(1)
	})

	it("logs restored preference failures without notifying", async () => {
		vi.spyOn(persistence, "readThinkingStepsModePreference").mockRejectedValue(new Error("preference unreadable"))
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
		const harness = createExtensionApi()
		thinkingStepsExtension(harness.api)
		const ctx = createContext({ ui: { setHiddenThinkingLabel: vi.fn() } })

		await harness.getHandler("session_start")({ type: "session_start", reason: "startup" }, ctx)

		expect(warning).toHaveBeenCalledWith("kimchi: thinking steps persistence error: preference unreadable")
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})
})
