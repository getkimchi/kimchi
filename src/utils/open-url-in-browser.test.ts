import childProcess from "node:child_process"
import { EventEmitter } from "node:events"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { openUrlInBrowser } from "./open-url-in-browser.js"

const URL = "https://login.example.com/authorize?x=1"

/**
 * Stand-in for the launcher process the real `open` package starts. The `open`
 * package calls `childProcess.spawn` on the same default export, so the spy
 * replaces the launcher without starting a real browser.
 */
function fakeLauncher(outcome: "starts" | "fails") {
	const launcher = Object.assign(new EventEmitter(), { unref: () => {} })
	const spawn = vi.spyOn(childProcess, "spawn").mockImplementation((() => {
		setImmediate(() => {
			if (outcome === "fails") {
				launcher.emit("error", new Error("spawn xdg-open ENOENT"))
				return
			}
			launcher.emit("spawn")
			launcher.emit("close", 0)
		})
		return launcher
	}) as unknown as typeof childProcess.spawn)
	return { launcher, spawn }
}

afterEach(() => {
	vi.restoreAllMocks()
})

describe("openUrlInBrowser", () => {
	it("rejects instead of crashing when the launcher cannot be started (no xdg-open)", async () => {
		const { spawn } = fakeLauncher("fails")
		await expect(openUrlInBrowser(URL)).rejects.toThrow("spawn xdg-open ENOENT")
		expect(spawn).toHaveBeenCalledTimes(1)
	})

	it("resolves once the launcher has started", async () => {
		const { spawn } = fakeLauncher("starts")
		await expect(openUrlInBrowser(URL)).resolves.toBeUndefined()
		expect(spawn).toHaveBeenCalledTimes(1)
	})

	it("swallows an error the launcher emits after it has started", async () => {
		const { launcher } = fakeLauncher("starts")
		await openUrlInBrowser(URL)
		expect(() => launcher.emit("error", new Error("late failure"))).not.toThrow()
	})

	it("passes only the URL to an injected launcher and accepts one that returns nothing", async () => {
		const launch = vi.fn(async () => undefined)
		await expect(openUrlInBrowser(URL, { launch })).resolves.toBeUndefined()
		expect(launch).toHaveBeenCalledTimes(1)
		expect(launch).toHaveBeenCalledWith(URL)
	})

	it("rejects when an injected launcher throws synchronously", async () => {
		const launch = vi.fn(() => {
			throw new Error("no display")
		})
		await expect(openUrlInBrowser(URL, { launch })).rejects.toThrow("no display")
	})

	it("rejects when an injected launcher rejects", async () => {
		const launch = vi.fn(async () => {
			throw new Error("xdg-open missing")
		})
		await expect(openUrlInBrowser(URL, { launch })).rejects.toThrow("xdg-open missing")
	})

	it("carries on after the wait when the launcher neither starts nor fails", async () => {
		const launch = vi.fn(() => new Promise<never>(() => {}))
		await expect(openUrlInBrowser(URL, { launch, waitMs: 10 })).resolves.toBeUndefined()
		expect(launch).toHaveBeenCalledWith(URL)
	})

	it("leaves no unhandled rejection when the launcher fails after the wait ran out", async () => {
		let failLauncher: (error: Error) => void = () => {}
		const launch = vi.fn(
			() =>
				new Promise<never>((_resolve, reject) => {
					failLauncher = reject
				}),
		)
		const unhandled = vi.fn()
		process.on("unhandledRejection", unhandled)
		try {
			await openUrlInBrowser(URL, { launch, waitMs: 10 })
			failLauncher(new Error("spawn xdg-open ENOENT"))
			await new Promise((resolve) => setTimeout(resolve, 20))
		} finally {
			process.off("unhandledRejection", unhandled)
		}
		expect(unhandled).not.toHaveBeenCalled()
	})

	it("keeps an error listener on a launcher that starts after the wait ran out", async () => {
		const launcher = new EventEmitter()
		let finishStart: (value: EventEmitter) => void = () => {}
		const launch = vi.fn(
			() =>
				new Promise<EventEmitter>((resolve) => {
					finishStart = resolve
				}),
		)
		await openUrlInBrowser(URL, { launch, waitMs: 10 })
		finishStart(launcher)
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(() => launcher.emit("error", new Error("late failure"))).not.toThrow()
	})

	it("is the only file in src/ that uses the open package", () => {
		const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..")
		// Tolerates line breaks and covers static imports, dynamic imports and require.
		const usesOpenPackage = /(?:from|import|require)\s*\(?\s*["']open["']/
		const offenders: string[] = []
		for (const file of readdirSync(srcDir, { recursive: true, encoding: "utf8" })) {
			if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file.endsWith(".d.ts")) continue
			if (usesOpenPackage.test(readFileSync(join(srcDir, file), "utf8"))) offenders.push(file.split(sep).join("/"))
		}
		expect(offenders).toEqual(["utils/open-url-in-browser.ts"])
	})
})
