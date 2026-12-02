import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
	initBashParser: vi.fn<() => Promise<void>>(),
}))

vi.mock("./extensions/permissions/bash-parser.js", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>()
	return { ...actual, initBashParser: mocks.initBashParser }
})

let coordinatorInstance = 0

async function loadCoordinator() {
	// A fresh instance isolates the module-level startup promise between tests.
	coordinatorInstance += 1
	const [coordinator, parser] = await Promise.all([
		import(/* @vite-ignore */ `./bash-parser-startup.js?test=${coordinatorInstance}`),
		import("./extensions/permissions/bash-parser.js"),
	])
	return { ...coordinator, BashParserInitError: parser.BashParserInitError }
}

describe("bash parser startup", () => {
	beforeEach(() => {
		mocks.initBashParser.mockReset()
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("start then wait resolves once init resolves", async () => {
		mocks.initBashParser.mockResolvedValue(undefined)
		const { waitForBashParser, startBashParserInit } = await loadCoordinator()

		startBashParserInit()
		await expect(waitForBashParser()).resolves.toBeUndefined()

		expect(mocks.initBashParser).toHaveBeenCalledTimes(1)
	})

	it("early rejection is not unhandled", async () => {
		mocks.initBashParser.mockRejectedValue(new Error("parser failed"))
		const onUnhandledRejection = vi.fn()
		process.on("unhandledRejection", onUnhandledRejection)
		try {
			const { startBashParserInit } = await loadCoordinator()

			startBashParserInit()
			await new Promise<void>((resolveFlush) => setImmediate(resolveFlush))

			expect(onUnhandledRejection).not.toHaveBeenCalled()
		} finally {
			process.off("unhandledRejection", onUnhandledRejection)
		}
	})

	it("wait after rejection rejects with the init error without printing or exiting", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
		const processExit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never)
		const { waitForBashParser, BashParserInitError, startBashParserInit } = await loadCoordinator()
		const error = new BashParserInitError("tree-sitter-bash.wasm", "file not found")
		mocks.initBashParser.mockRejectedValue(error)

		startBashParserInit()
		await Promise.resolve()
		await expect(waitForBashParser()).rejects.toBe(error)
		// Every later run must see the same failure.
		await expect(waitForBashParser()).rejects.toBe(error)

		expect(consoleError).not.toHaveBeenCalled()
		expect(processExit).not.toHaveBeenCalled()
	})

	it("wait without start starts init", async () => {
		mocks.initBashParser.mockResolvedValue(undefined)
		const { waitForBashParser } = await loadCoordinator()

		await expect(waitForBashParser()).resolves.toBeUndefined()

		expect(mocks.initBashParser).toHaveBeenCalledTimes(1)
	})
})
