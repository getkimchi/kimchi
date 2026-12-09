import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { normalizeWindowsShellPath, resolveToolPath } from "./paths.js"

describe("resolveToolPath", () => {
	let cwd: string

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "acp-resolve-tool-path-"))
	})

	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true })
	})

	it("resolves relative paths against cwd", () => {
		expect(resolveToolPath("a/b.pdf", cwd)).toBe(join(cwd, "a/b.pdf"))
	})

	it("strips the @ prefix and file:// scheme", () => {
		expect(resolveToolPath("@x.pdf", cwd)).toBe(join(cwd, "x.pdf"))
		expect(resolveToolPath(pathToFileURL(join(cwd, "y.pdf")).href, cwd)).toBe(join(cwd, "y.pdf"))
	})

	it("matches the tool library resolver", async () => {
		const spec = new URL(
			"../../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js",
			import.meta.url,
		).href
		const { resolveToCwd } = (await import(spec)) as { resolveToCwd: (path: string, cwd: string) => string }
		const absolute = join(cwd, "absolute.txt")
		const inputs = [
			"a/b.txt",
			absolute,
			"~",
			"~/a/b",
			"@a/b",
			"@~/a",
			`@${absolute}`,
			pathToFileURL(absolute).href,
			"a\u00A0b",
			"/c/Users/x",
		]

		for (const input of inputs) {
			expect(resolveToolPath(input, cwd)).toBe(resolveToCwd(input, cwd))
		}
		if (process.platform !== "win32") {
			expect(() => resolveToolPath("file://host/x", cwd)).toThrow()
			expect(() => resolveToCwd("file://host/x", cwd)).toThrow()
		}
	})

	it("matches the tool library resolver for Windows shell paths", async () => {
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true })
			const spec = new URL(
				"../../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js",
				import.meta.url,
			).href
			const { resolveToCwd } = (await import(spec)) as { resolveToCwd: (path: string, cwd: string) => string }
			for (const input of ["/c/Users/x", "/mnt/c/Users/x", "/cygdrive/c/Users/x", "@/c/Users/x"]) {
				expect(resolveToolPath(input, cwd)).toBe(resolveToCwd(input, cwd))
			}
			expect(resolveToolPath("/c/Users/x", cwd)).toContain("C:\\Users\\x")
		} finally {
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform)
		}
	})
})

describe("normalizeWindowsShellPath", () => {
	it.each([
		["/c/Users/x", "C:\\Users\\x"],
		["/mnt/d/a/b", "D:\\a\\b"],
		["/cygdrive/e", "E:\\"],
		["/usr/local", "/usr/local"],
		["//server/share", "//server/share"],
		["C:\\x", "C:\\x"],
		["relative/x", "relative/x"],
	])("normalizes %s", (input, expected) => {
		expect(normalizeWindowsShellPath(input)).toBe(expected)
	})
})
