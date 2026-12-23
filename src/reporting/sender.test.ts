import type { SpawnOptions } from "node:child_process"
import { afterEach, describe, expect, it, vi } from "vitest"
import { startReportSender } from "./sender.js"

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("background report sender", () => {
	it("starts and unreferences the detached compiled binary", () => {
		const on = vi.fn()
		const unref = vi.fn()
		const child = { on, unref }
		const spawn = vi.fn((_command: string, _args: readonly string[], _options: SpawnOptions) => child)

		expect(
			startReportSender({
				execPath: "/opt/kimchi/bin/kimchi",
				env: { KEEP: "yes" },
				apiKey: "key-from-startup",
				spawn,
			}),
		).toBe(true)
		expect(spawn).toHaveBeenCalledOnce()
		expect(spawn).toHaveBeenCalledWith("/opt/kimchi/bin/kimchi", ["report-sender"], {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
			env: { KEEP: "yes", KIMCHI_API_KEY: "key-from-startup" },
		})
		expect(on).toHaveBeenCalledWith("error", expect.any(Function))
		expect(unref).toHaveBeenCalledOnce()
	})

	it.each(["bun", "node", "bun.exe", "node.exe"])("does not start a development runtime: %s", (executable) => {
		const spawn = vi.fn()
		expect(startReportSender({ execPath: `/opt/runtime/${executable}`, spawn })).toBe(false)
		expect(spawn).not.toHaveBeenCalled()
	})

	it("keeps the child environment unchanged when there is no startup key", () => {
		const child = { on: vi.fn(), unref: vi.fn() }
		const spawn = vi.fn((_command: string, _args: readonly string[], _options: SpawnOptions) => child)
		expect(startReportSender({ execPath: "/opt/kimchi/bin/kimchi", env: { KEEP: "yes" }, spawn })).toBe(true)
		expect(spawn.mock.calls[0][2].env).toEqual({ KEEP: "yes" })
	})

	it("honors the test harness sender kill switch", () => {
		vi.stubEnv("KIMCHI_E2E_REPORT_SENDER", "off")
		const spawn = vi.fn()
		expect(startReportSender({ execPath: "/opt/kimchi/bin/kimchi", spawn })).toBe(false)
		expect(spawn).not.toHaveBeenCalled()
	})

	it("contains a synchronous spawn failure", () => {
		const spawn = vi.fn(() => {
			throw new Error("spawn failed")
		})
		expect(() => startReportSender({ execPath: "/opt/kimchi/bin/kimchi", spawn })).not.toThrow()
		expect(startReportSender({ execPath: "/opt/kimchi/bin/kimchi", spawn })).toBe(false)
	})
})
