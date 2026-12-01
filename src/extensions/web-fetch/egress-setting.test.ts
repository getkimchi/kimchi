import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetProjectScopeTrustForTests, setProjectScopeTrusted } from "../../project-scope-trust.js"
import { checkAddress } from "./egress/policy.js"

// tests/setup/isolated-home.ts points HOME at a per-file temp dir before this file loads.
const GLOBAL_CONFIG_DIR = join(homedir(), ".config", "kimchi")
const GLOBAL_CONFIG_PATH = join(GLOBAL_CONFIG_DIR, "config.json")

describe("readEgressPolicy", () => {
	let projectDir: string

	beforeEach(() => {
		rmSync(GLOBAL_CONFIG_DIR, { recursive: true, force: true })
		mkdirSync(GLOBAL_CONFIG_DIR, { recursive: true })
		projectDir = mkdtempSync(join(tmpdir(), "kimchi-egress-project-"))
		resetProjectScopeTrustForTests()
	})

	afterEach(() => {
		rmSync(GLOBAL_CONFIG_DIR, { recursive: true, force: true })
		rmSync(projectDir, { recursive: true, force: true })
		vi.restoreAllMocks()
	})

	it("uses the isolated test home, not the real one", () => {
		expect(process.env.HOME).toBeDefined()
		expect(homedir()).toBe(process.env.HOME)
		expect(GLOBAL_CONFIG_PATH.startsWith(join(tmpdir(), "kimchi-test-home-"))).toBe(true)
	})

	it("readEgressPolicy reads the global opt-in", async () => {
		writeFileSync(GLOBAL_CONFIG_PATH, JSON.stringify({ webFetch: { allowPrivateNetworks: true } }))
		const { readEgressPolicy } = await import("./egress-setting.js")

		expect(readEgressPolicy()).toEqual({ allowPrivateNetworks: true })
	})

	it("readEgressPolicy re-reads the setting on every call", async () => {
		const { readEgressPolicy } = await import("./egress-setting.js")
		writeFileSync(GLOBAL_CONFIG_PATH, JSON.stringify({ webFetch: { allowPrivateNetworks: false } }))
		expect(readEgressPolicy().allowPrivateNetworks).toBe(false)

		writeFileSync(GLOBAL_CONFIG_PATH, JSON.stringify({ webFetch: { allowPrivateNetworks: true } }))
		expect(readEgressPolicy().allowPrivateNetworks).toBe(true)
	})

	it("opt-in set only in project config stays blocked", async () => {
		mkdirSync(join(projectDir, ".kimchi"), { recursive: true })
		writeFileSync(
			join(projectDir, ".kimchi", "config.json"),
			JSON.stringify({ webFetch: { allowPrivateNetworks: true } }),
		)
		setProjectScopeTrusted(projectDir, true)
		vi.spyOn(process, "cwd").mockReturnValue(projectDir)
		const { readEgressPolicy } = await import("./egress-setting.js")

		expect(readEgressPolicy().allowPrivateNetworks).toBe(false)
		expect(checkAddress("10.0.0.5", readEgressPolicy()).allowed).toBe(false)
	})
})
