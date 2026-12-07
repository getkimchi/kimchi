import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest"
import type * as BashParser from "../extensions/permissions/bash-parser.js"
import { BashParserInitError } from "../extensions/permissions/bash-parser.js"
import { runVersion, SELF_CHECK_FLAG } from "./version.js"

const mocks = vi.hoisted(() => ({
	initBashParser: vi.fn<() => Promise<void>>(),
	parseBash: vi.fn<(command: string) => unknown>(),
}))

vi.mock("../extensions/permissions/bash-parser.js", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	initBashParser: mocks.initBashParser,
	parseBash: mocks.parseBash,
}))

describe("runVersion", () => {
	let log: MockInstance<typeof console.log>
	let error: MockInstance<typeof console.error>

	beforeEach(() => {
		mocks.initBashParser.mockReset().mockResolvedValue(undefined)
		mocks.parseBash.mockReset().mockReturnValue({ statements: [{}], assignments: [] })
		log = vi.spyOn(console, "log").mockImplementation(() => {})
		error = vi.spyOn(console, "error").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	const printed = (spy: MockInstance<typeof console.log>): string =>
		spy.mock.calls.map((call) => call.join(" ")).join("\n")

	it("prints the version without loading the bash parser", async () => {
		await expect(runVersion([])).resolves.toBe(0)

		expect(printed(log)).toMatch(/^kimchi \S+/)
		expect(printed(log)).not.toContain("self-check")
		expect(mocks.initBashParser).not.toHaveBeenCalled()
	})

	it("ignores unknown arguments, like older releases do", async () => {
		await expect(runVersion(["--unknown"])).resolves.toBe(0)
		expect(mocks.initBashParser).not.toHaveBeenCalled()
	})

	it("loads the parser and parses a command for the self-check", async () => {
		await expect(runVersion([SELF_CHECK_FLAG])).resolves.toBe(0)

		expect(mocks.initBashParser).toHaveBeenCalledTimes(1)
		expect(mocks.parseBash).toHaveBeenCalledTimes(1)
		expect(printed(log)).toContain("self-check: ok")
		expect(error).not.toHaveBeenCalled()
	})

	it("fails with the load error when the parser files cannot load", async () => {
		mocks.initBashParser.mockRejectedValue(new BashParserInitError("tree-sitter-bash.wasm", "file not found"))

		await expect(runVersion([SELF_CHECK_FLAG])).resolves.toBe(1)

		expect(printed(error)).toContain("self-check failed: Kimchi could not load the bash parser (tree-sitter-bash.wasm)")
		expect(printed(log)).not.toContain("self-check: ok")
	})

	it("fails when the loaded parser cannot parse a simple command", async () => {
		mocks.parseBash.mockReturnValue(null)

		await expect(runVersion([SELF_CHECK_FLAG])).resolves.toBe(1)

		expect(printed(error)).toContain("could not parse a simple command")
	})
})

describe("runVersion self-check with the real parser", () => {
	beforeEach(async () => {
		const actual = await vi.importActual<typeof BashParser>("../extensions/permissions/bash-parser.js")
		mocks.initBashParser.mockReset().mockImplementation(actual.initBashParser)
		mocks.parseBash.mockReset().mockImplementation(actual.parseBash)
		vi.spyOn(console, "log").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("passes in a working install", async () => {
		await expect(runVersion([SELF_CHECK_FLAG])).resolves.toBe(0)
	})
})
