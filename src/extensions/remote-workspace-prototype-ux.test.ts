import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	isPrototypeUxV2,
	readPrototypeUxVersion,
	writePrototypeUxVersion,
} from "./remote-workspace-prototype-ux.js"

describe("remote-workspace-prototype-ux", () => {
	const dirs: string[] = []

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
		vi.unstubAllEnvs()
	})

	it("defaults to v1 when unset or missing", () => {
		expect(readPrototypeUxVersion(undefined)).toBe("v1")
		expect(readPrototypeUxVersion("/tmp/does-not-exist-kimchi-ux.json")).toBe("v1")
		expect(isPrototypeUxV2()).toBe(false)
	})

	it("reads and writes v2 through the env-backed file", () => {
		const dir = mkdtempSync(join(tmpdir(), "kimchi-ux-"))
		dirs.push(dir)
		const path = join(dir, "ux.json")
		vi.stubEnv("KIMCHI_REMOTE_PROTOTYPE_UX", path)
		expect(writePrototypeUxVersion("v2")).toBe("v2")
		expect(readPrototypeUxVersion()).toBe("v2")
		expect(isPrototypeUxV2()).toBe(true)
		expect(writePrototypeUxVersion("v1")).toBe("v1")
		expect(isPrototypeUxV2()).toBe(false)
	})
})
