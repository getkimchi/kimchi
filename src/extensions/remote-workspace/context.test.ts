import { afterEach, describe, expect, it } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import { createModel } from "../__mocks__/model-registry.js"
import { clearPermissionModeEnv, setPermissionMode } from "../permissions/mode-controller.js"
import { unregisterSessionPermissionFlagController } from "../permissions/mode-controller-registry.js"
import { buildContext } from "./context.js"

const A = "context-test-a"
const B = "context-test-b"

// Both stores are global.
afterEach(() => {
	for (const id of [A, B]) {
		unregisterSessionPermissionFlagController(id)
		clearPermissionModeEnv(id)
	}
})

function contextFor(sessionId: string) {
	return buildContext(createCommandContext({ sessionManager: { getSessionId: () => sessionId } }))
}

describe("buildContext: permission mode", () => {
	it("returns the current mode, and the new one after a change", () => {
		setPermissionMode(A, { mode: "default", source: "flag", initiatedBy: "user" })
		const ctx = contextFor(A)
		expect(ctx.getPermissionMode?.()).toBe("default")
		setPermissionMode(A, { mode: "yolo", source: "runtime", initiatedBy: "user" })
		expect(ctx.getPermissionMode?.()).toBe("yolo")
	})

	it("returns the mode in effect when a ferment set it", () => {
		setPermissionMode(A, { mode: "plan", source: "runtime", initiatedBy: "ferment" })
		expect(contextFor(A).getPermissionMode?.()).toBe("plan")
	})

	it("uses the mode of its own session", () => {
		setPermissionMode(A, { mode: "yolo", source: "runtime", initiatedBy: "user" })
		setPermissionMode(B, { mode: "plan", source: "runtime", initiatedBy: "user" })
		expect(contextFor(B).getPermissionMode?.()).toBe("plan")
	})

	it("returns undefined when the session has no mode", () => {
		expect(contextFor(A).getPermissionMode?.()).toBeUndefined()
	})
})

describe("buildContext: model", () => {
	it("returns the current model, and the new one after a change", () => {
		const command = createCommandContext({ model: createModel("kimi-k2.6") })
		const ctx = buildContext(command)
		expect(ctx.getModel?.()).toBe("kimchi-dev/kimi-k2.6")
		Object.assign(command, { model: createModel("gpt-5", "openai-codex") })
		expect(ctx.getModel?.()).toBe("openai-codex/gpt-5")
	})

	it("returns undefined when no model is selected", () => {
		expect(buildContext(createCommandContext({ model: undefined })).getModel?.()).toBeUndefined()
	})
})
