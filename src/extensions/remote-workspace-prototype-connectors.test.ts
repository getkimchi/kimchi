import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	NO_OAUTH_APPS_DESCRIPTION,
	NO_OAUTH_APPS_PROMPT,
	prototypeConnectors,
	prototypeOauthAppsForCreate,
	writePrototypeConnectors,
} from "./remote-workspace-prototype-connectors.js"
import { PROTOTYPE_OAUTH_APPS } from "./remote-workspace-prototype-connections.js"

describe("prototype connectors", () => {
	const dirs: string[] = []
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
	})

	it("defaults to configured when no file is set", () => {
		expect(prototypeConnectors(undefined)).toBe("configured")
		expect(prototypeOauthAppsForCreate()).toEqual([...PROTOTYPE_OAUTH_APPS])
	})

	it("returns no apps when connectors are none", () => {
		const dir = mkdtempSync(join(tmpdir(), "connectors-"))
		dirs.push(dir)
		const file = join(dir, "connectors.json")
		writeFileSync(file, `${JSON.stringify({ connectors: "none" })}\n`)
		expect(prototypeConnectors(file)).toBe("none")
		const prev = process.env.KIMCHI_REMOTE_PROTOTYPE_CONNECTORS
		process.env.KIMCHI_REMOTE_PROTOTYPE_CONNECTORS = file
		try {
			expect(prototypeOauthAppsForCreate()).toEqual([])
		} finally {
			if (prev === undefined) delete process.env.KIMCHI_REMOTE_PROTOTYPE_CONNECTORS
			else process.env.KIMCHI_REMOTE_PROTOTYPE_CONNECTORS = prev
		}
	})

	it("writePrototypeConnectors persists none", () => {
		const dir = mkdtempSync(join(tmpdir(), "connectors-write-"))
		dirs.push(dir)
		const file = join(dir, "connectors.json")
		writePrototypeConnectors("none", file)
		expect(prototypeConnectors(file)).toBe("none")
		expect(NO_OAUTH_APPS_PROMPT).toMatch(/OAuth apps/)
		expect(NO_OAUTH_APPS_DESCRIPTION).toMatch(/Kimchi Console \/ Connectors/)
	})
})
