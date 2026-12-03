import type { BeforeAgentStartEvent, UserBashEvent, UserBashEventResult } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { bashParserGateExtension } from "./bash-parser-gate.js"
import { BashParserInitError } from "./permissions/bash-parser.js"

const mocks = vi.hoisted(() => ({
	waitForBashParser: vi.fn<() => Promise<void>>(),
}))

vi.mock("../bash-parser-startup.js", () => ({ waitForBashParser: mocks.waitForBashParser }))

const agentStartEvent = {
	type: "before_agent_start",
	messageType: "user",
	prompt: "hi",
	systemPrompt: "",
} as BeforeAgentStartEvent
const userBashEvent: UserBashEvent = { type: "user_bash", command: "ls", excludeFromContext: false, cwd: "/tmp" }

function setup() {
	const harness = createExtensionApi()
	bashParserGateExtension(harness.api)
	return {
		beforeAgentStart: harness.getHandler<BeforeAgentStartEvent, unknown>("before_agent_start"),
		userBash: harness.getHandler<UserBashEvent, UserBashEventResult | undefined>("user_bash"),
	}
}

function deferred() {
	let resolve!: () => void
	const promise = new Promise<void>((done) => {
		resolve = done
	})
	return { promise, resolve }
}

describe("bash parser gate", () => {
	const initError = new BashParserInitError("tree-sitter-bash.wasm", "file not found")

	beforeEach(() => {
		mocks.waitForBashParser.mockReset()
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("before_agent_start waits until the parser is ready", async () => {
		const init = deferred()
		mocks.waitForBashParser.mockReturnValue(init.promise)
		const { beforeAgentStart } = setup()
		let settled = false

		const run = Promise.resolve(beforeAgentStart(agentStartEvent, createContext({ abort: vi.fn() }))).then(() => {
			settled = true
		})
		await new Promise<void>((flush) => setImmediate(flush))
		expect(settled).toBe(false)

		init.resolve()
		await run
		expect(settled).toBe(true)
	})

	it("before_agent_start does not notify or abort when the parser loads", async () => {
		mocks.waitForBashParser.mockResolvedValue(undefined)
		const { beforeAgentStart } = setup()
		const ctx = createContext({ abort: vi.fn() })

		await beforeAgentStart(agentStartEvent, ctx)

		expect(ctx.abort).not.toHaveBeenCalled()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("before_agent_start shows the error and aborts the run when loading fails", async () => {
		mocks.waitForBashParser.mockRejectedValue(initError)
		const { beforeAgentStart } = setup()
		const ctx = createContext({ abort: vi.fn() })

		await beforeAgentStart(agentStartEvent, ctx)

		expect(ctx.ui.notify).toHaveBeenCalledWith(initError.message, "error")
		expect(ctx.abort).toHaveBeenCalledTimes(1)
	})

	it("aborts every later run after a load failure", async () => {
		mocks.waitForBashParser.mockRejectedValue(initError)
		const { beforeAgentStart } = setup()
		const first = createContext({ abort: vi.fn() })
		const second = createContext({ abort: vi.fn() })

		await beforeAgentStart(agentStartEvent, first)
		await beforeAgentStart(agentStartEvent, second)

		expect(first.abort).toHaveBeenCalledTimes(1)
		expect(second.abort).toHaveBeenCalledTimes(1)
		expect(second.ui.notify).toHaveBeenCalledWith(initError.message, "error")
	})

	it("before_agent_start rethrows errors that are not parser load failures", async () => {
		const unexpected = new Error("unexpected")
		mocks.waitForBashParser.mockRejectedValue(unexpected)
		const { beforeAgentStart } = setup()
		const ctx = createContext({ abort: vi.fn() })

		await expect(beforeAgentStart(agentStartEvent, ctx)).rejects.toBe(unexpected)
		expect(ctx.abort).not.toHaveBeenCalled()
	})

	it("before_agent_start prints the error to stderr without a UI", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
		mocks.waitForBashParser.mockRejectedValue(initError)
		const { beforeAgentStart } = setup()
		const ctx = createContext({ hasUI: false, abort: vi.fn() })

		await beforeAgentStart(agentStartEvent, ctx)

		expect(consoleError).toHaveBeenCalledWith(initError.message)
		expect(ctx.abort).toHaveBeenCalledTimes(1)
	})

	it("user_bash returns the error as a failed result when loading fails", async () => {
		mocks.waitForBashParser.mockRejectedValue(initError)
		const { userBash } = setup()

		await expect(userBash(userBashEvent, createContext())).resolves.toEqual({
			result: { output: initError.message, exitCode: 1, cancelled: false, truncated: false },
		})
	})

	it("user_bash lets the command run when the parser loads", async () => {
		mocks.waitForBashParser.mockResolvedValue(undefined)
		const { userBash } = setup()

		await expect(userBash(userBashEvent, createContext())).resolves.toBeUndefined()
	})

	it("user_bash rethrows errors that are not parser load failures", async () => {
		const unexpected = new Error("unexpected")
		mocks.waitForBashParser.mockRejectedValue(unexpected)
		const { userBash } = setup()

		await expect(userBash(userBashEvent, createContext())).rejects.toBe(unexpected)
	})
})
