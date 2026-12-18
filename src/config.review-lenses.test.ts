import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { loadConfig } from "./config.js"
import { resetProjectScopeTrustForTests, setProjectScopeTrusted } from "./project-scope-trust.js"

describe("review.lenses config", () => {
	let root: string
	let globalDir: string
	let projectDir: string
	let globalPath: string
	let projectPath: string

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "review-lens-config-"))
		globalDir = join(root, "global")
		projectDir = join(root, "project")
		globalPath = join(globalDir, "config.json")
		projectPath = join(projectDir, ".kimchi", "config.json")
		mkdirSync(dirname(projectPath), { recursive: true })
		resetProjectScopeTrustForTests()
	})

	afterEach(() => {
		resetProjectScopeTrustForTests()
		rmSync(root, { recursive: true, force: true })
	})

	function writeConfig(path: string, value: unknown): void {
		mkdirSync(dirname(path), { recursive: true })
		writeFileSync(path, JSON.stringify(value))
	}

	function globalLenses(lenses: unknown): void {
		writeConfig(globalPath, { review: { lenses } })
	}

	function projectLenses(lenses: unknown): void {
		writeConfig(projectPath, { review: { lenses } })
	}

	it("loads global lenses when no project config exists", () => {
		globalLenses({ "db-migrations": { name: "DB Migrations", focus: " Check rollback safety. " } })
		const config = loadConfig({ configPath: globalPath, cwd: projectDir })
		expect(config.review?.lenses["db-migrations"]).toEqual({
			ok: true,
			definition: {
				id: "db-migrations",
				name: "DB Migrations",
				focus: "Check rollback safety.",
				source: "global",
			},
		})
		expect(config.review?.errors).toEqual([])
	})

	it("loads trusted project lenses and defaults the display name to the key", () => {
		setProjectScopeTrusted(projectDir, true)
		projectLenses({ "api-compat": { focus: "Review existing callers." } })
		const config = loadConfig({ configPath: globalPath, cwd: projectDir })
		expect(config.review?.lenses["api-compat"]).toMatchObject({
			ok: true,
			definition: { id: "api-compat", name: "api-compat", source: "project" },
		})
	})

	it("does not read project lenses from an untrusted project", () => {
		setProjectScopeTrusted(projectDir, false)
		projectLenses({ "project-only": { focus: "Project focus." } })
		globalLenses({ "global-only": { focus: "Global focus." } })
		const config = loadConfig({ configPath: globalPath, cwd: projectDir })
		expect(config.review?.lenses["project-only"]).toBeUndefined()
		expect(config.review?.lenses["global-only"]).toMatchObject({ ok: true })
	})

	it("overrides the same global key with the project definition and records its tier", () => {
		setProjectScopeTrusted(projectDir, true)
		globalLenses({
			shared: { name: "Global", focus: "Global focus." },
			"global-only": { focus: "Global only." },
		})
		projectLenses({ shared: { name: "Project", focus: "Project focus." } })
		const config = loadConfig({ configPath: globalPath, cwd: projectDir })
		expect(config.review?.lenses.shared).toEqual({
			ok: true,
			definition: { id: "shared", name: "Project", focus: "Project focus.", source: "project" },
		})
		expect(config.review?.lenses["global-only"]).toMatchObject({
			definition: { source: "global" },
		})
	})

	it("retains a project validation error instead of falling back to the same global key", () => {
		setProjectScopeTrusted(projectDir, true)
		globalLenses({ shared: { focus: "Global focus." } })
		projectLenses({ shared: { focus: "" } })
		const config = loadConfig({ configPath: globalPath, cwd: projectDir })
		expect(config.review?.lenses.shared).toMatchObject({ ok: false, source: "project" })
		expect(config.review?.lenses.shared).not.toHaveProperty("definition")
	})

	it("omits even a trusted project tier when explicitly disabled for manifest mode", () => {
		setProjectScopeTrusted(projectDir, true)
		globalLenses({ "global-only": { focus: "Global focus." } })
		projectLenses({ "project-only": { focus: "Project focus." } })
		const config = loadConfig({ configPath: globalPath, cwd: projectDir, includeProject: false })
		expect(config.review?.lenses["global-only"]).toMatchObject({ ok: true })
		expect(config.review?.lenses["project-only"]).toBeUndefined()
	})

	it.each([
		["Bad", { focus: "Focus." }, "key must start"],
		["bad_key", { focus: "Focus." }, "key must start"],
		["a".repeat(33), { focus: "Focus." }, "1-32 characters"],
		["valid", { name: "", focus: "Focus." }, "name must contain 1-40"],
		["valid", { name: "x".repeat(41), focus: "Focus." }, "name must contain 1-40"],
		["valid", { focus: "" }, "focus must contain 1-1000"],
		["valid", { focus: "x".repeat(1001) }, "focus must contain 1-1000"],
		["valid", { name: "Valid", focus: "Focus.", extra: true }, "unknown field"],
		["valid", { name: 1, focus: "Focus." }, 'field "name" must be a string'],
		["valid", { name: "Valid" }, 'field "focus" must be a string'],
		["spec", { focus: "Focus." }, "reserved built-in"],
		["orchestrator", { focus: "Focus." }, "reserved internal review writer ID"],
		["final", { focus: "Focus." }, "reserved internal review writer ID"],
		["follow-up-1", { focus: "Focus." }, "reserved internal review writer ID"],
	])("retains a clear validation error for %s without rejecting unrelated config", (id, entry, message) => {
		writeConfig(globalPath, {
			apiKey: "still-loaded",
			tui: { timestamps: true },
			review: { lenses: { [id]: entry, healthy: { focus: "Healthy focus." } } },
		})
		const config = loadConfig({ configPath: globalPath, cwd: projectDir })
		expect(config.apiKey).toBe("still-loaded")
		expect(config.tui?.timestamps).toBe(true)
		expect(config.review?.lenses[id]).toMatchObject({ ok: false, error: expect.stringContaining(message) })
		expect(config.review?.lenses.healthy).toMatchObject({ ok: true })
	})
})
