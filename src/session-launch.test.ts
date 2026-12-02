import type { InlineExtension } from "@earendil-works/pi-coding-agent"
import { afterEach, describe, expect, it, vi } from "vitest"
import { bashParserGateExtension } from "./extensions/bash-parser-gate.js"
import { startSessionLaunch } from "./session-launch.js"

const first: InlineExtension = () => {}
const second: InlineExtension = () => {}

describe("startSessionLaunch", () => {
	afterEach(() => {
		vi.doUnmock("./extensions/permissions/bash-parser.js")
		vi.resetModules()
	})

	it("starts the parser load once, before it returns", () => {
		const startBashParserInit = vi.fn()

		const launch = startSessionLaunch(startBashParserInit)
		expect(startBashParserInit).toHaveBeenCalledTimes(1)

		launch.withBashParserGate([first])
		launch.withBashParserGate([second])
		expect(startBashParserInit).toHaveBeenCalledTimes(1)
	})

	it("does not wait for the parser load", async () => {
		// The real coordinator, with a load that never finishes.
		vi.resetModules()
		vi.doMock("./extensions/permissions/bash-parser.js", async (importOriginal) => ({
			...(await importOriginal<Record<string, unknown>>()),
			initBashParser: () => new Promise<void>(() => {}),
		}))
		const { startBashParserInit } = await import("./bash-parser-startup.js")
		const { startSessionLaunch: start } = await import("./session-launch.js")

		const launch = start(startBashParserInit)

		expect(launch.withBashParserGate([first])).toHaveLength(2)
	})

	it("puts the bash parser gate before every Kimchi extension, in order", () => {
		const launch = startSessionLaunch(() => {})

		expect(launch.withBashParserGate([first, second])).toEqual([bashParserGateExtension, first, second])
	})

	it("gives the gate alone for an empty list", () => {
		expect(startSessionLaunch(() => {}).withBashParserGate([])).toEqual([bashParserGateExtension])
	})

	it("does not change the list it is given", () => {
		const factories = [first, second]

		startSessionLaunch(() => {}).withBashParserGate(factories)

		expect(factories).toEqual([first, second])
	})
})
