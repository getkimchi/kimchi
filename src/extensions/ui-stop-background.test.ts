import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import type { StopBackgroundPrompt } from "./stop-background/prompt.js"
import uiExtension from "./ui.js"

const prompt: StopBackgroundPrompt = {
	onEscape: vi.fn(),
	onRunStart: vi.fn(),
	onRunSettled: vi.fn(),
	dispose: vi.fn(),
}

vi.mock("./stop-background/prompt.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./stop-background/prompt.js")>()),
	createStopBackgroundPrompt: () => prompt,
}))

describe("ui extension stop-background wiring", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	// Upstream counts the run as busy before before_agent_start handlers run,
	// and agent_start comes only after them. An Esc in between must be remembered.
	it("marks the run as started on before_agent_start", async () => {
		const harness = createExtensionApi()
		uiExtension(harness.api)
		await harness.getHandler("before_agent_start")({ type: "before_agent_start" } as never, createContext())
		expect(prompt.onRunStart).toHaveBeenCalledTimes(1)
	})

	it("still marks the run as started on agent_start", async () => {
		const harness = createExtensionApi()
		uiExtension(harness.api)
		await harness.getHandler("agent_start")({ type: "agent_start" } as never, createContext())
		expect(prompt.onRunStart).toHaveBeenCalledTimes(1)
	})

	it("asks after the run on agent_settled", async () => {
		const harness = createExtensionApi()
		uiExtension(harness.api)
		const ctx: ExtensionContext = createContext()
		await harness.getHandler("agent_settled")({ type: "agent_settled" } as never, ctx)
		expect(prompt.onRunSettled).toHaveBeenCalledWith(ctx)
	})
})
