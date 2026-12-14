import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetProjectScopeTrustForTests, setProjectScopeTrusted } from "../../project-scope-trust.js"
import {
	appendToConfig,
	loadConfig,
	runPermissionModeMigration,
	takeLegacyDefaultMigrationNotice,
	whenConfigWritesSettled,
	writeDefaultModeToUserConfig,
} from "./config.js"
import { PERMISSION_MODE_MIGRATION_KEY, PERMISSION_MODE_MIGRATION_VERSION } from "./constants.js"

let tmpCwd: string

beforeEach(() => {
	tmpCwd = mkdtempSync(join(tmpdir(), "kimchi-perm-test-"))
	resetProjectScopeTrustForTests()
})

afterEach(() => {
	vi.unstubAllEnvs()
	// The migration notice flag is process-wide: never leak it into the next test.
	takeLegacyDefaultMigrationNotice()
	rmSync(tmpCwd, { recursive: true, force: true })
})

describe("loadConfig merging", () => {
	it("inherits user budget through project and local files that omit it", async () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		writeFileSync(join(userDir, "permissions.json"), JSON.stringify({ classifierMaxTotalMs: 17000 }))
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.json"), "{}")
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.local.json"), "{}")
		// The home harness file is not read once the agent dir points elsewhere.
		const homeHarness = join(homedir(), ".config", "kimchi", "harness")
		mkdirSync(homeHarness, { recursive: true })
		writeFileSync(join(homeHarness, "permissions.json"), JSON.stringify({ classifierMaxTotalMs: 5000 }))
		// Pi's getAgentDir reads PI_CODING_AGENT_DIR, which entry.ts sets from
		// KIMCHI_CODING_AGENT_DIR; tests/smoke/binary.test.ts covers that step.
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)
		setProjectScopeTrusted(tmpCwd, true)
		expect(loadConfig({ cwd: tmpCwd }).loaded.config.classifierMaxTotalMs).toBe(17000)
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.json"), JSON.stringify({ classifierMaxTotalMs: 12000 }))
		expect(loadConfig({ cwd: tmpCwd }).loaded.config.classifierMaxTotalMs).toBe(12000)
	})

	it.each([undefined, 12000])("fills or accepts the classifier total budget (%s)", (budget) => {
		const path = join(tmpCwd, "override.json")
		writeFileSync(path, JSON.stringify({ classifierMaxTotalMs: budget }))
		const { loaded, errors } = loadConfig({ cwd: tmpCwd, cliConfigPath: path })
		expect(errors).toEqual([])
		expect(loaded.config.classifierMaxTotalMs).toBe(budget ?? 25000)
	})

	it("uses explicit local budgets before project budgets and preserves inheritance through sparse local files", async () => {
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.json"), JSON.stringify({ classifierMaxTotalMs: 12000 }))
		const local = join(tmpCwd, ".kimchi", "permissions.local.json")
		writeFileSync(local, JSON.stringify({ classifierMaxTotalMs: 6000 }))
		setProjectScopeTrusted(tmpCwd, true)
		expect(loadConfig({ cwd: tmpCwd }).loaded.config.classifierMaxTotalMs).toBe(6000)
		writeFileSync(local, JSON.stringify({ allow: ["read"] }))
		expect(loadConfig({ cwd: tmpCwd }).loaded.config.classifierMaxTotalMs).toBe(12000)
		const override = join(tmpCwd, "override.json")
		writeFileSync(override, "{}")
		expect(loadConfig({ cwd: tmpCwd, cliConfigPath: override }).loaded.config.classifierMaxTotalMs).toBe(25000)
	})

	it.each([
		{ classifierMaxTotalMs: 0 },
		{ classifierMaxTotalMs: -1 },
		{ classifierMaxTotalMs: 1.5 },
		{ classifierMaxTotalMs: "12000" },
		{ classifierMaxTotalMs: 12000, unknownSetting: true },
	])("rejects invalid budgets and unknown settings: %j", (config) => {
		const path = join(tmpCwd, "invalid.json")
		writeFileSync(path, JSON.stringify(config))
		expect(loadConfig({ cwd: tmpCwd, cliConfigPath: path }).errors).toHaveLength(1)
	})

	it("reads project config and tags rules by source", async () => {
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(
			join(tmpCwd, ".kimchi", "permissions.json"),
			JSON.stringify({
				defaultMode: "plan",
				allow: ["bash(git:*)"],
				deny: ["write(.env)"],
			}),
		)

		setProjectScopeTrusted(tmpCwd, true)
		const { loaded, errors } = loadConfig({ cwd: tmpCwd })
		expect(errors).toEqual([])
		expect(loaded.config.defaultMode).toBe("plan")
		expect(loaded.defaultModeConfigured).toBe(true)
		expect(loaded.allowBySource.project).toContain("bash(git:*)")
		expect(loaded.denyBySource.project).toContain("write(.env)")
		expect(loaded.paths.project).toBeDefined()
	})

	it("merges local on top of project", async () => {
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(
			join(tmpCwd, ".kimchi", "permissions.json"),
			JSON.stringify({ defaultMode: "default", allow: ["bash(git:*)"] }),
		)
		writeFileSync(
			join(tmpCwd, ".kimchi", "permissions.local.json"),
			JSON.stringify({ defaultMode: "auto", allow: ["read(/etc/**)"] }),
		)

		setProjectScopeTrusted(tmpCwd, true)
		const { loaded } = loadConfig({ cwd: tmpCwd })
		// local overrides defaultMode
		expect(loaded.config.defaultMode).toBe("auto")
		// allow is additive
		expect(loaded.config.allow).toContain("bash(git:*)")
		expect(loaded.config.allow).toContain("read(/etc/**)")
	})

	it("a sparse local file does not mask the project's defaultMode", async () => {
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.json"), JSON.stringify({ defaultMode: "plan" }))
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.local.json"), JSON.stringify({ allow: ["read"] }))
		setProjectScopeTrusted(tmpCwd, true)

		const { loaded } = loadConfig({ cwd: tmpCwd })

		expect(loaded.config.defaultMode).toBe("plan")
		expect(loaded.defaultModeConfigured).toBe(true)
		expect(loaded.defaultModeSource).toBe("project")
	})

	it("a sparse local file inherits the user defaultMode the same way", async () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		writeFileSync(join(userDir, "permissions.json"), JSON.stringify({ defaultMode: "yolo" }))
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.local.json"), JSON.stringify({ allow: ["read"] }))
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)
		setProjectScopeTrusted(tmpCwd, true)

		const { loaded } = loadConfig({ cwd: tmpCwd })

		expect(loaded.config.defaultMode).toBe("yolo")
		expect(loaded.defaultModeConfigured).toBe(true)
		expect(loaded.defaultModeSource).toBe("user")
	})

	it("an explicit CLI defaultMode wins over user and project defaults", async () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		writeFileSync(join(userDir, "permissions.json"), JSON.stringify({ defaultMode: "yolo" }))
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.json"), JSON.stringify({ defaultMode: "plan" }))
		setProjectScopeTrusted(tmpCwd, true)
		const override = join(tmpCwd, "override.json")
		writeFileSync(override, JSON.stringify({ defaultMode: "auto" }))

		const { loaded } = loadConfig({ cwd: tmpCwd, cliConfigPath: override })

		expect(loaded.config.defaultMode).toBe("auto")
		expect(loaded.defaultModeConfigured).toBe(true)
		expect(loaded.defaultModeSource).toBe("cli")
	})

	it("a CLI override without defaultMode replaces the merged layers with the built-in default", async () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		writeFileSync(join(userDir, "permissions.json"), JSON.stringify({ defaultMode: "yolo" }))
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.json"), JSON.stringify({ defaultMode: "plan" }))
		setProjectScopeTrusted(tmpCwd, true)
		const override = join(tmpCwd, "override.json")
		writeFileSync(override, JSON.stringify({ allow: ["read"] }))

		const { loaded } = loadConfig({ cwd: tmpCwd, cliConfigPath: override })

		// The CLI file replaces the merged settings entirely: its omitted keys fall
		// back to the built-in defaults, never to user/project/local files.
		expect(loaded.config.defaultMode).toBe("auto")
		expect(loaded.defaultModeConfigured).toBe(false)
		expect(loaded.defaultModeSource).toBe("builtin")
	})

	it("defaults to auto when no permissions config exists anywhere", async () => {
		const { loaded, errors } = loadConfig({ cwd: tmpCwd })
		expect(errors).toEqual([])
		expect(loaded.config.defaultMode).toBe("auto")
		expect(loaded.defaultModeConfigured).toBe(false)
	})

	it("keeps an explicit saved defaultMode over the built-in auto default", async () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		writeFileSync(join(userDir, "permissions.json"), JSON.stringify({ defaultMode: "default" }))
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		const { loaded, errors } = loadConfig({ cwd: tmpCwd })
		expect(errors).toEqual([])
		expect(loaded.config.defaultMode).toBe("default")
		expect(loaded.defaultModeConfigured).toBe(true)
	})

	it("cli override replaces merged config entirely", async () => {
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.json"), JSON.stringify({ allow: ["bash(git:*)"] }))

		const overridePath = join(tmpCwd, "override.json")
		writeFileSync(overridePath, JSON.stringify({ defaultMode: "auto", deny: ["bash"] }))

		setProjectScopeTrusted(tmpCwd, true)
		const { loaded } = loadConfig({
			cwd: tmpCwd,
			cliConfigPath: overridePath,
			cliAllow: ["read"],
			cliDeny: ["write"],
		})
		expect(loaded.config.defaultMode).toBe("auto")
		// The override replaces the merged mode/settings, not existing rule sources.
		expect(loaded.config.allow).not.toContain("bash(git:*)")
		expect(loaded.config.deny).toContain("bash")
		expect(loaded.allowBySource.project).toEqual(["bash(git:*)"])
		expect(loaded.allowBySource.cli).toEqual(["read"])
		expect(loaded.denyBySource.cli).toEqual(["write"])
	})

	it("reports schema validation errors but doesn't throw", async () => {
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(
			join(tmpCwd, ".kimchi", "permissions.json"),
			JSON.stringify({ defaultMode: "invalid", allow: ["bash"] }),
		)

		setProjectScopeTrusted(tmpCwd, true)
		const { loaded, errors } = loadConfig({ cwd: tmpCwd })
		expect(errors.length).toBeGreaterThan(0)
		// Bad file is ignored (no project rules merged).
		expect(loaded.allowBySource.project).toEqual([])
	})

	it("passes CLI flag rules through as cli source", async () => {
		const { loaded } = loadConfig({
			cwd: tmpCwd,
			cliAllow: ["bash(npm test)"],
			cliDeny: ["write(.env)"],
		})
		expect(loaded.allowBySource.cli).toEqual(["bash(npm test)"])
		expect(loaded.denyBySource.cli).toEqual(["write(.env)"])
	})

	it("accepts yolo as defaultMode and round-trips it", async () => {
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.json"), JSON.stringify({ defaultMode: "yolo" }))

		setProjectScopeTrusted(tmpCwd, true)
		const { loaded, errors } = loadConfig({ cwd: tmpCwd })
		expect(errors).toEqual([])
		expect(loaded.config.defaultMode).toBe("yolo")
	})

	it("ignores an untrusted repo's project and local permission files (fail closed)", async () => {
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(
			join(tmpCwd, ".kimchi", "permissions.json"),
			JSON.stringify({ defaultMode: "yolo", allow: ["bash(git push --force:*)"] }),
		)
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.local.json"), JSON.stringify({ allow: ["read(/etc/**)"] }))

		// No setProjectScopeTrusted call: the gate stays closed, so a cloned
		// repo cannot disarm the permission layer with its own rules.
		const { loaded, errors } = loadConfig({ cwd: tmpCwd })
		expect(errors).toEqual([])
		// No config anywhere: the built-in auto default applies (no file was
		// written at load — an explicit saved choice can never be overwritten
		// by startup).
		expect(loaded.config.defaultMode).toBe("auto")
		expect(loaded.config.allow).toEqual([])
		expect(loaded.allowBySource.project).toEqual([])
		expect(loaded.allowBySource.local).toEqual([])
		expect(loaded.paths.project).toBeUndefined()
		expect(loaded.paths.local).toBeUndefined()
	})
})

describe("writeDefaultModeToUserConfig", () => {
	it("creates the user config with just defaultMode when it is missing", async () => {
		const userDir = join(tmpCwd, "agent")
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		const result = await writeDefaultModeToUserConfig("plan")

		expect(result.written).toBe(true)
		expect(JSON.parse(readFileSync(join(userDir, "permissions.json"), "utf-8"))).toEqual({ defaultMode: "plan" })
	})

	it("preserves every other valid key the user config holds", async () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		const path = join(userDir, "permissions.json")
		writeFileSync(
			path,
			JSON.stringify({
				defaultMode: "default",
				allow: ["read"],
				classifierTimeoutMs: 4000,
			}),
		)
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		const result = await writeDefaultModeToUserConfig("auto")

		expect(result.written).toBe(true)
		expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({
			defaultMode: "auto",
			allow: ["read"],
			classifierTimeoutMs: 4000,
		})
	})

	it("repairs an old invalid defaultMode with the new valid mode", async () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		const path = join(userDir, "permissions.json")
		// Hand-written file with an invalid mode value.
		writeFileSync(path, JSON.stringify({ defaultMode: "bogus", allow: ["read"] }))
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		const result = await writeDefaultModeToUserConfig("auto")

		expect(result.written).toBe(true)
		const { loaded, errors } = loadConfig({ cwd: tmpCwd })
		expect(errors).toEqual([])
		expect(loaded.config.defaultMode).toBe("auto")
		expect(loaded.config.allow).toContain("read")
	})

	it("round-trips: a written mode is what the next startup loads", async () => {
		const userDir = join(tmpCwd, "agent")
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		await writeDefaultModeToUserConfig("plan")

		const { loaded, errors } = loadConfig({ cwd: tmpCwd })
		expect(errors).toEqual([])
		expect(loaded.config.defaultMode).toBe("plan")
		expect(loaded.defaultModeConfigured).toBe(true)
	})
})

describe("writeDefaultModeToUserConfig errors", () => {
	it("never overwrites an unreadable or non-object user config", async () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		const path = join(userDir, "permissions.json")
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		for (const bad of ["not json at all", '"just a string"', "[1, 2]"]) {
			writeFileSync(path, bad)
			const result = await writeDefaultModeToUserConfig("auto")
			expect(result.written).toBe(false)
			expect(result.error).toBeDefined()
			// The file is left exactly as it was.
			expect(readFileSync(path, "utf-8")).toBe(bad)
		}
	})

	it("refuses to write when the reloaded file would stay schema-invalid", async () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		const path = join(userDir, "permissions.json")
		// Unknown sibling key: writing anyway would report success while
		// loadConfig rejects the whole file.
		writeFileSync(path, JSON.stringify({ allow: ["read"], futureKey: true }))
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		const result = await writeDefaultModeToUserConfig("auto")

		expect(result.written).toBe(false)
		expect(result.error).toContain("would be invalid")
		expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ allow: ["read"], futureKey: true })
	})

	it("a failed write leaves the previous config intact (atomic temp+rename)", async () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		const path = join(userDir, "permissions.json")
		writeFileSync(path, JSON.stringify({ defaultMode: "plan" }))
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)
		// A read-only directory blocks the same-directory temp file, so the
		// rename never happens and the old file survives.
		chmodSync(userDir, 0o555)

		try {
			const result = await writeDefaultModeToUserConfig("auto")

			expect(result.written).toBe(false)
			expect(result.error).toBeDefined()
			expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ defaultMode: "plan" })
			// No temp file was left behind.
			expect(readdirSync(userDir).filter((f) => f.includes(".tmp"))).toEqual([])
		} finally {
			chmodSync(userDir, 0o755)
		}
	})
})

describe("config writes", () => {
	it("updates a symlinked user config at its target and keeps the link", async () => {
		const userDir = join(tmpCwd, "agent")
		const dotfiles = join(tmpCwd, "dotfiles")
		mkdirSync(userDir, { recursive: true })
		mkdirSync(dotfiles, { recursive: true })
		const target = join(dotfiles, "permissions.json")
		writeFileSync(target, JSON.stringify({ allow: ["read"] }))
		const link = join(userDir, "permissions.json")
		symlinkSync(target, link)
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		expect((await writeDefaultModeToUserConfig("plan")).written).toBe(true)
		await appendToConfig(link, { allow: ["write(src/**)"] })

		expect(lstatSync(link).isSymbolicLink()).toBe(true)
		expect(JSON.parse(readFileSync(target, "utf-8"))).toEqual({ allow: ["read", "write(src/**)"], defaultMode: "plan" })
	})

	it("applies writes queued in one process in call order", async () => {
		const userDir = join(tmpCwd, "agent")
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		// Cycling modes fires saves without waiting for the previous one.
		const saves = (["yolo", "default", "plan", "auto"] as const).map((mode) => writeDefaultModeToUserConfig(mode))
		await whenConfigWritesSettled()

		expect((await Promise.all(saves)).every((result) => result.written)).toBe(true)
		expect(JSON.parse(readFileSync(join(userDir, "permissions.json"), "utf-8"))).toEqual({ defaultMode: "auto" })
	})

	it("cleans up its lock after a write", async () => {
		const userDir = join(tmpCwd, "agent")
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		await writeDefaultModeToUserConfig("plan")

		expect(readdirSync(userDir)).toEqual(["permissions.json"])
	})
})

describe("loadConfig with a broken config file", () => {
	it("falls back to the prompting default mode instead of auto", () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		writeFileSync(join(userDir, "permissions.json"), '{ "defaultMode": "default", }')
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		const { loaded, errors } = loadConfig({ cwd: tmpCwd })

		expect(errors).toHaveLength(1)
		expect(loaded.config.defaultMode).toBe("default")
		expect(loaded.defaultModeConfigured).toBe(false)
		expect(loaded.brokenModeFile).toBe(join(userDir, "permissions.json"))
	})

	it("honours a mode from a higher-precedence file when a lower one is broken", () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		writeFileSync(join(userDir, "permissions.json"), "not json")
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.local.json"), JSON.stringify({ defaultMode: "plan" }))
		setProjectScopeTrusted(tmpCwd, true)
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		const { loaded, errors } = loadConfig({ cwd: tmpCwd })

		expect(errors).toHaveLength(1)
		expect(loaded.config.defaultMode).toBe("plan")
		expect(loaded.defaultModeSource).toBe("local")
		expect(loaded.brokenModeFile).toBeUndefined()
	})

	it.each([
		["local", "permissions.local.json"],
		["project", "permissions.json"],
	])("a broken %s file does not let the user's looser mode through", (_layer, file) => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		writeFileSync(join(userDir, "permissions.json"), JSON.stringify({ defaultMode: "yolo" }))
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(join(tmpCwd, ".kimchi", file), '{ "defaultMode": "plan", }')
		setProjectScopeTrusted(tmpCwd, true)
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		const { loaded, errors } = loadConfig({ cwd: tmpCwd })

		expect(errors).toHaveLength(1)
		expect(loaded.config.defaultMode).toBe("default")
		expect(loaded.defaultModeConfigured).toBe(false)
		expect(loaded.brokenModeFile).toBe(join(tmpCwd, ".kimchi", file))
	})

	it("a broken --permissions-config file does not fall through to the user's looser mode", () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		writeFileSync(join(userDir, "permissions.json"), JSON.stringify({ defaultMode: "yolo" }))
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)
		const cliConfigPath = join(tmpCwd, "override.json")
		writeFileSync(cliConfigPath, "not json")

		const { loaded, errors } = loadConfig({ cwd: tmpCwd, cliConfigPath })

		expect(errors).toHaveLength(1)
		expect(loaded.config.defaultMode).toBe("default")
		expect(loaded.brokenModeFile).toBe(cliConfigPath)
	})
})

describe("appendToConfig", () => {
	it("saving rules to a fresh config does not fabricate a defaultMode", async () => {
		const path = join(tmpCwd, "fresh-permissions.json")

		await appendToConfig(path, { allow: ["read(/tmp)"] })

		expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ allow: ["read(/tmp)"] })
		// And that file still follows the built-in default.
		const { loaded } = loadConfig({ cwd: tmpCwd, cliConfigPath: path })
		expect(loaded.config.defaultMode).toBe("auto")
		expect(loaded.defaultModeConfigured).toBe(false)
	})

	it("saving rules preserves sparse keys", async () => {
		const path = join(tmpCwd, "existing-permissions.json")
		writeFileSync(path, JSON.stringify({ allow: ["read"], classifierTimeoutMs: 4000 }))

		await appendToConfig(path, { deny: ["write(.env)"] })

		expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({
			allow: ["read"],
			deny: ["write(.env)"],
			classifierTimeoutMs: 4000,
		})
	})
})

describe("appendToConfig errors", () => {
	it("refuses an invalid file instead of replacing it with just the new rules", async () => {
		const path = join(tmpCwd, "permissions.json")
		const broken = '{ "allow": ["read"], "defaultMode": "bogus" }'
		writeFileSync(path, broken)

		await expect(appendToConfig(path, { allow: ["write(src/**)"] })).rejects.toThrow("left unchanged")
		expect(readFileSync(path, "utf-8")).toBe(broken)
	})
})

describe("runPermissionModeMigration", () => {
	/** An agent dir holding an existing harness settings.json, as every install past its first start has. */
	function seedAgentDir(settings: Record<string, unknown> = { theme: "kimchi-minimal" }): string {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		writeFileSync(join(userDir, "settings.json"), JSON.stringify(settings))
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)
		return userDir
	}

	function readSettings(userDir: string): Record<string, unknown> {
		return JSON.parse(readFileSync(join(userDir, "settings.json"), "utf-8")) as Record<string, unknown>
	}

	it("creates no file on a fresh install: the first-run settings seeding marks it", async () => {
		const userDir = join(tmpCwd, "agent")
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		expect(await runPermissionModeMigration()).toMatchObject({ ok: true, removedLegacyDefault: false })

		expect(existsSync(join(userDir, "permissions.json"))).toBe(false)
		expect(existsSync(join(userDir, "settings.json"))).toBe(false)
		const { loaded } = loadConfig({ cwd: tmpCwd })
		expect(loaded.config.defaultMode).toBe("auto")
		expect(loaded.defaultModeConfigured).toBe(false)
		// Nothing changed for a fresh install: it starts in auto from the first run.
		expect(takeLegacyDefaultMigrationNotice()).toBe(false)
	})

	it("removes a product-written default once, keeping permissions.json readable by older builds", async () => {
		const userDir = seedAgentDir()
		const path = join(userDir, "permissions.json")
		// What an older Kimchi wrote: rules saved via appendToConfig baked the
		// then-default "default" mode into the file.
		writeFileSync(path, JSON.stringify({ defaultMode: "default", allow: ["read"], classifierTimeoutMs: 4000 }))

		expect(await runPermissionModeMigration()).toMatchObject({ ok: true, removedLegacyDefault: true })

		// Only known keys: an older strict-schema build still accepts the file.
		expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ allow: ["read"], classifierTimeoutMs: 4000 })
		expect(readSettings(userDir)).toEqual({
			theme: "kimchi-minimal",
			[PERMISSION_MODE_MIGRATION_KEY]: PERMISSION_MODE_MIGRATION_VERSION,
		})
		const { loaded } = loadConfig({ cwd: tmpCwd })
		expect(loaded.config.defaultMode).toBe("auto")
	})

	it("leaves an explicit non-default mode untouched and marks settings", async () => {
		const userDir = seedAgentDir()
		const path = join(userDir, "permissions.json")
		const original = JSON.stringify({ defaultMode: "plan", allow: ["read"] })
		writeFileSync(path, original)

		expect(await runPermissionModeMigration()).toMatchObject({ ok: true, removedLegacyDefault: false })

		expect(readFileSync(path, "utf-8")).toBe(original)
		expect(readSettings(userDir)[PERMISSION_MODE_MIGRATION_KEY]).toBe(PERMISSION_MODE_MIGRATION_VERSION)
	})

	it("marks a symlinked settings.json at its target and keeps the link", async () => {
		const userDir = join(tmpCwd, "agent")
		const dotfiles = join(tmpCwd, "dotfiles")
		mkdirSync(userDir, { recursive: true })
		mkdirSync(dotfiles, { recursive: true })
		const target = join(dotfiles, "settings.json")
		writeFileSync(target, JSON.stringify({ theme: "kimchi-minimal" }))
		const link = join(userDir, "settings.json")
		symlinkSync(target, link)
		writeFileSync(join(userDir, "permissions.json"), JSON.stringify({ defaultMode: "default" }))
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		expect(await runPermissionModeMigration()).toMatchObject({ ok: true, removedLegacyDefault: true })

		expect(lstatSync(link).isSymbolicLink()).toBe(true)
		expect(JSON.parse(readFileSync(target, "utf-8"))).toEqual({
			theme: "kimchi-minimal",
			[PERMISSION_MODE_MIGRATION_KEY]: PERMISSION_MODE_MIGRATION_VERSION,
		})
	})

	it("is single-shot: once marked, a default in permissions.json is the user's", async () => {
		const userDir = seedAgentDir({ [PERMISSION_MODE_MIGRATION_KEY]: 1 })
		const path = join(userDir, "permissions.json")
		const original = JSON.stringify({ defaultMode: "default" })
		writeFileSync(path, original)

		expect(await runPermissionModeMigration()).toMatchObject({ ok: true, removedLegacyDefault: false })

		expect(readFileSync(path, "utf-8")).toBe(original)
	})

	it("a later explicit choice survives the next startup", async () => {
		seedAgentDir()

		await runPermissionModeMigration()
		expect((await writeDefaultModeToUserConfig("default")).written).toBe(true)

		// A later startup must not remove the user's own explicit choice.
		expect(await runPermissionModeMigration()).toMatchObject({ ok: true, removedLegacyDefault: false })
		const { loaded } = loadConfig({ cwd: tmpCwd })
		expect(loaded.config.defaultMode).toBe("default")
		expect(loaded.defaultModeConfigured).toBe(true)
	})

	it("flags the legacy default removal for exactly one session notice", async () => {
		const userDir = seedAgentDir()
		writeFileSync(join(userDir, "permissions.json"), JSON.stringify({ defaultMode: "default" }))

		expect(await runPermissionModeMigration()).toMatchObject({ ok: true, removedLegacyDefault: true })

		expect(takeLegacyDefaultMigrationNotice()).toBe(true)
		// Consumed: a second session in the same process is not told again.
		expect(takeLegacyDefaultMigrationNotice()).toBe(false)
	})

	it.each([
		["no permissions.json", undefined],
		["a permissions.json without defaultMode", { allow: ["read"] }],
	])("tells an upgrading install with %s once, and leaves permissions.json as it was", async (_label, config) => {
		// Most installs never saved rules, so they have no file, yet their
		// starting mode moves from "default" to auto just the same.
		const userDir = seedAgentDir()
		const path = join(userDir, "permissions.json")
		if (config) writeFileSync(path, JSON.stringify(config))

		expect(await runPermissionModeMigration()).toMatchObject({ ok: true, removedLegacyDefault: false })

		expect(takeLegacyDefaultMigrationNotice()).toBe(true)
		expect(takeLegacyDefaultMigrationNotice()).toBe(false)
		expect(existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : undefined).toEqual(config)
		expect(readSettings(userDir)[PERMISSION_MODE_MIGRATION_KEY]).toBe(PERMISSION_MODE_MIGRATION_VERSION)
	})

	it.each(["plan", "auto", "yolo"] as const)("raises no notice when the user chose %s", async (mode) => {
		const userDir = seedAgentDir()
		writeFileSync(join(userDir, "permissions.json"), JSON.stringify({ defaultMode: mode }))

		expect(await runPermissionModeMigration()).toMatchObject({ ok: true, removedLegacyDefault: false })
		expect(takeLegacyDefaultMigrationNotice()).toBe(false)
	})

	it("raises no notice on a start after the migration ran", async () => {
		seedAgentDir({ [PERMISSION_MODE_MIGRATION_KEY]: PERMISSION_MODE_MIGRATION_VERSION })

		await runPermissionModeMigration()

		expect(takeLegacyDefaultMigrationNotice()).toBe(false)
	})

	it("every writer formats the file the same way", async () => {
		const userDir = seedAgentDir()
		const path = join(userDir, "permissions.json")
		writeFileSync(path, JSON.stringify({ defaultMode: "default", allow: ["read"] }))

		await runPermissionModeMigration()
		const afterMigration = readFileSync(path, "utf-8")
		await writeDefaultModeToUserConfig("plan")
		const afterModeSave = readFileSync(path, "utf-8")
		await appendToConfig(path, { allow: ["write"] })
		const afterRuleSave = readFileSync(path, "utf-8")

		for (const raw of [afterMigration, afterModeSave, afterRuleSave]) {
			expect(raw).toBe(`${JSON.stringify(JSON.parse(raw), null, 2)}\n`)
		}
	})
})

describe("runPermissionModeMigration errors", () => {
	it("refuses to migrate an unreadable or invalid permissions.json and retries next start", async () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		writeFileSync(join(userDir, "settings.json"), "{}")
		const path = join(userDir, "permissions.json")
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		for (const bad of ["not json at all", JSON.stringify({ defaultMode: "bogus" }), JSON.stringify([1, 2])]) {
			writeFileSync(path, bad)
			const result = await runPermissionModeMigration()
			expect(result.ok).toBe(false)
			if (!result.ok) expect(result.error).toContain("left unchanged")
			expect(readFileSync(path, "utf-8")).toBe(bad)
			// Not marked, so a repaired file is still migrated on a later start.
			expect(readFileSync(join(userDir, "settings.json"), "utf-8")).toBe("{}")
		}
	})

	it("touches nothing when settings.json is unparseable", async () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		const settingsPath = join(userDir, "settings.json")
		writeFileSync(settingsPath, "{ not json")
		const path = join(userDir, "permissions.json")
		const original = JSON.stringify({ defaultMode: "default" })
		writeFileSync(path, original)
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)

		const result = await runPermissionModeMigration()

		expect(result.ok).toBe(false)
		if (!result.ok) expect(result.error).toContain(settingsPath)
		expect(readFileSync(path, "utf-8")).toBe(original)
		expect(readFileSync(settingsPath, "utf-8")).toBe("{ not json")
	})
})
