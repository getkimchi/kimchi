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

	it("cli.ts starts init after subcommand dispatch and does not wait for it before main or runAcpMode", () => {
		const source = readFileSync(resolve(__dirname, "cli.ts"), "utf-8")
		const dispatchIndex = source.indexOf("dispatchSubcommand(originalArgs)")
		const startIndex = source.indexOf("startBashParserInit()")
		const acpIndex = source.indexOf("await runAcpMode(")
		// The session main call is the last one. The first one serves --help and --version.
		const mainIndex = source.lastIndexOf("await main(")

		expect(startIndex).toBeGreaterThan(dispatchIndex)
		expect(source).not.toContain("awaitBashParserInit")
		expect(source).not.toContain("await waitForBashParser(")
		expect(acpIndex).toBeGreaterThan(startIndex)
		expect(mainIndex).toBeGreaterThan(startIndex)
	})

	it("cli.ts puts the bash parser gate first in extensionFactories", () => {
		const source = readFileSync(resolve(__dirname, "cli.ts"), "utf-8")
		const listStart = source.indexOf("const extensionFactories = [")
		const firstEntry = source
			.slice(listStart + "const extensionFactories = [".length)
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line && !line.startsWith("//"))

		expect(listStart).toBeGreaterThanOrEqual(0)
		expect(firstEntry).toBe("bashParserGateExtension,")
	})
})
