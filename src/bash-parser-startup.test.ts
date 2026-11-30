import { readFileSync } from "node:fs"
import { resolve } from "node:path"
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

	it("start then await resolves once init resolves", async () => {
		mocks.initBashParser.mockResolvedValue(undefined)
		const { awaitBashParserInit, startBashParserInit } = await loadCoordinator()

		startBashParserInit()
		await expect(awaitBashParserInit()).resolves.toBeUndefined()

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

	it("await after rejection prints the message and exits 1", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
		const processExit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never)
		const { awaitBashParserInit, BashParserInitError, startBashParserInit } = await loadCoordinator()
		const error = new BashParserInitError("tree-sitter-bash.wasm", "file not found")
		mocks.initBashParser.mockRejectedValue(error)

		startBashParserInit()
		await Promise.resolve()
		await awaitBashParserInit()

		expect(consoleError).toHaveBeenCalledWith(error.message)
		expect(processExit).toHaveBeenCalledWith(1)
	})

	it("await without start starts init", async () => {
		mocks.initBashParser.mockResolvedValue(undefined)
		const { awaitBashParserInit } = await loadCoordinator()

		await expect(awaitBashParserInit()).resolves.toBeUndefined()

		expect(mocks.initBashParser).toHaveBeenCalledTimes(1)
	})

	it("cli.ts starts init after subcommand dispatch and awaits before main and runAcpMode", () => {
		const source = readFileSync(resolve(__dirname, "cli.ts"), "utf-8")
		const dispatchIndex = source.indexOf("dispatchSubcommand(originalArgs)")
		const startIndex = source.indexOf("startBashParserInit()")
		const awaitIndex = source.indexOf("awaitBashParserInit()")
		const acpIndex = source.indexOf("await runAcpMode(")
		// The session main call is the last one. The first one serves --help and --version.
		const mainIndex = source.lastIndexOf("await main(")

		expect(startIndex).toBeGreaterThan(dispatchIndex)
		expect(awaitIndex).toBeGreaterThanOrEqual(0)
		expect(awaitIndex).toBeLessThan(acpIndex)
		expect(mainIndex).toBeGreaterThan(startIndex)
		expect(awaitIndex).toBeLessThan(mainIndex)
	})
})
