import { beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { registerToolFailureOffers } from "./tool-failures.js"

const offers = vi.hoisted(() => ({ offer: vi.fn() }))
vi.mock("../../reporting/report-offers.js", () => ({ offerReport: offers.offer }))

beforeEach(() => offers.offer.mockClear())

function setup() {
	const harness = createExtensionApi()
	registerToolFailureOffers(harness.api)
	const ctx = createContext({ sessionManager: { getSessionId: () => "session-id" } })
	const result = async (
		toolName: string,
		text = "permission denied by filesystem",
		options: { isError?: boolean; parent?: string } = {},
	) => {
		await harness.emit(
			"tool_result",
			{
				type: "tool_result",
				toolCallId: Math.random().toString(36),
				toolName,
				input: {},
				content: [{ type: "text", text }],
				isError: options.isError ?? true,
				...(options.parent ? { parentToolCallId: options.parent } : {}),
			},
			ctx,
		)
	}
	return { result }
}

describe("tool failure report offers", () => {
	it("offers after three failures of the same tool in a row", async () => {
		const { result } = setup()
		for (let index = 0; index < 3; index++) await result("read")
		expect(offers.offer).toHaveBeenCalledExactlyOnceWith({
			kind: "tool_failures",
			sessionId: "session-id",
			tool: "read",
			count: 3,
		})
	})

	it("resets a streak on success of that tool", async () => {
		const { result } = setup()
		await result("read")
		await result("read")
		await result("read", "ok", { isError: false })
		for (let index = 0; index < 2; index++) await result("read")
		expect(offers.offer).not.toHaveBeenCalled()
		await result("read")
		expect(offers.offer).toHaveBeenCalledOnce()
	})

	it.each([
		["command exit", "bash", "Command exited with code 1"],
		["blocked", "write", "Blocked: write is not allowed"],
		["declined", "write", "Declined by user"],
		["aborted", "read", "Operation aborted"],
		["model mistake", "bash", "Tool missing_tool not found"],
	])("does not count or reset for %s", async (_name, tool, text) => {
		const { result } = setup()
		await result("read")
		await result("read")
		await result(tool, text)
		expect(offers.offer).not.toHaveBeenCalled()
		await result("read")
		expect(offers.offer).toHaveBeenCalledOnce()
	})

	it("ignores nested calls", async () => {
		const { result } = setup()
		for (let index = 0; index < 3; index++) await result("read", "failed", { parent: "parent-call" })
		expect(offers.offer).not.toHaveBeenCalled()
	})

	it("hides tool names outside the telemetry allowlist", async () => {
		const { result } = setup()
		for (let index = 0; index < 3; index++) await result("private_mcp_tool")
		expect(offers.offer).toHaveBeenCalledWith(expect.objectContaining({ tool: "another tool" }))
	})
})
