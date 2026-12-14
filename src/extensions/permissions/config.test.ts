import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetProjectScopeTrustForTests, setProjectScopeTrusted } from "../../project-scope-trust.js"
import { loadConfig, saveDefaultMode } from "./config.js"

let tmpCwd: string

beforeEach(() => {
	tmpCwd = mkdtempSync(join(tmpdir(), "kimchi-perm-test-"))
	resetProjectScopeTrustForTests()
})

afterEach(() => {
	vi.unstubAllEnvs()
	rmSync(tmpCwd, { recursive: true, force: true })
})

describe("loadConfig merging", () => {
	it("inherits user budget through project and local files that omit it", () => {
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

	it("uses explicit local budgets before project budgets and preserves inheritance through sparse local files", () => {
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

	it("reads project config and tags rules by source", () => {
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

	it("merges local on top of project", () => {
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

	it("keeps defaultMode precedence and configuredness aligned through a sparse local file", () => {
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.json"), JSON.stringify({ defaultMode: "plan" }))
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.local.json"), JSON.stringify({ allow: ["read"] }))
		setProjectScopeTrusted(tmpCwd, true)

		const { loaded } = loadConfig({ cwd: tmpCwd })

		expect(loaded.config.defaultMode).toBe("plan")
		expect(loaded.defaultModeConfigured).toBe(true)
	})

	it("preserves an explicit user mode through rule-only project and local files", () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		writeFileSync(join(userDir, "permissions.json"), JSON.stringify({ defaultMode: "default" }))
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.json"), JSON.stringify({ allow: ["read"] }))
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.local.json"), JSON.stringify({ deny: ["write(.env)"] }))
		setProjectScopeTrusted(tmpCwd, true)

		const { loaded } = loadConfig({ cwd: tmpCwd })

		expect(loaded.config.defaultMode).toBe("default")
		expect(loaded.defaultModeConfigured).toBe(true)
		expect(loaded.config.allow).toEqual(["read"])
		expect(loaded.config.deny).toEqual(["write(.env)"])
	})

	it("cli override replaces merged config entirely", () => {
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

	it("reports schema validation errors but doesn't throw", () => {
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

	it("fails closed to the prompting default when a config layer is malformed and no mode is explicit", () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		writeFileSync(join(userDir, "permissions.json"), "{ not json")
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)
		setProjectScopeTrusted(tmpCwd, true)

		const { loaded, errors } = loadConfig({ cwd: tmpCwd })

		expect(errors.length).toBeGreaterThan(0)
		// Auto would silently relax a config the user meant to be restrictive.
		expect(loaded.config.defaultMode).toBe("default")
		expect(loaded.defaultModeConfigured).toBe(false)
	})

	it("keeps an explicit valid mode when a different config layer fails to load", () => {
		const userDir = join(tmpCwd, "agent")
		mkdirSync(userDir, { recursive: true })
		writeFileSync(join(userDir, "permissions.json"), JSON.stringify({ defaultMode: "plan" }))
		vi.stubEnv("PI_CODING_AGENT_DIR", userDir)
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.json"), '{"defaultMode": "auto",')
		setProjectScopeTrusted(tmpCwd, true)

		const { loaded, errors } = loadConfig({ cwd: tmpCwd })

		expect(errors.length).toBeGreaterThan(0)
		expect(loaded.config.defaultMode).toBe("plan")
		expect(loaded.defaultModeConfigured).toBe(true)
	})

	it("fails closed when the cli override file is malformed and no mode is explicit", () => {
		vi.stubEnv("PI_CODING_AGENT_DIR", join(tmpCwd, "agent"))
		const overridePath = join(tmpCwd, "override.json")
		writeFileSync(overridePath, "{oops")

		const { loaded, errors } = loadConfig({ cwd: tmpCwd, cliConfigPath: overridePath })

		expect(errors.length).toBeGreaterThan(0)
		expect(loaded.config.defaultMode).toBe("default")
	})

	it("passes CLI flag rules through as cli source", () => {
		const { loaded } = loadConfig({
			cwd: tmpCwd,
			cliAllow: ["bash(npm test)"],
			cliDeny: ["write(.env)"],
		})
		expect(loaded.allowBySource.cli).toEqual(["bash(npm test)"])
		expect(loaded.denyBySource.cli).toEqual(["write(.env)"])
	})

	it("accepts yolo as defaultMode and round-trips it", () => {
		mkdirSync(join(tmpCwd, ".kimchi"), { recursive: true })
		writeFileSync(join(tmpCwd, ".kimchi", "permissions.json"), JSON.stringify({ defaultMode: "yolo" }))

		setProjectScopeTrusted(tmpCwd, true)
		const { loaded, errors } = loadConfig({ cwd: tmpCwd })
		expect(errors).toEqual([])
		expect(loaded.config.defaultMode).toBe("yolo")
	})

	it("uses auto as the built-in default when no mode is configured", () => {
		vi.stubEnv("PI_CODING_AGENT_DIR", join(tmpCwd, "agent"))

		const { loaded, errors } = loadConfig({ cwd: tmpCwd })

		expect(errors).toEqual([])
		expect(loaded.config.defaultMode).toBe("auto")
		expect(loaded.defaultModeConfigured).toBe(false)
	})

	it("saves a default mode without dropping existing config", () => {
		const path = join(tmpCwd, "agent", "permissions.json")
		mkdirSync(dirname(path), { recursive: true })
		writeFileSync(
			path,
			JSON.stringify({
				defaultMode: "default",
				allow: ["bash(git:*)"],
				deny: ["write(.env)"],
				classifierTimeoutMs: 4000,
				classifierMaxTotalMs: 17000,
			}),
		)

		saveDefaultMode(path, "yolo")

		expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({
			defaultMode: "yolo",
			allow: ["bash(git:*)"],
			deny: ["write(.env)"],
			classifierTimeoutMs: 4000,
			classifierMaxTotalMs: 17000,
		})
	})

	it("creates a sparse user config when saving a default mode for the first time", () => {
		const path = join(tmpCwd, "new-agent", "permissions.json")

		saveDefaultMode(path, "plan")

		expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ defaultMode: "plan" })
	})

	it("preserves omitted settings when saving a default mode", () => {
		const path = join(tmpCwd, "agent", "permissions.json")
		mkdirSync(dirname(path), { recursive: true })
		writeFileSync(path, JSON.stringify({ allow: ["read"], deny: ["write(.env)"] }))

		saveDefaultMode(path, "auto")

		expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({
			allow: ["read"],
			deny: ["write(.env)"],
			defaultMode: "auto",
		})
	})

	it("leaves an invalid existing config untouched", () => {
		const path = join(tmpCwd, "agent", "permissions.json")
		mkdirSync(dirname(path), { recursive: true })
		const original = '{"deny":["write(.env)"],"futureSetting":true}\n'
		writeFileSync(path, original)

		expect(() => saveDefaultMode(path, "auto")).toThrow(/Cannot update/)
		expect(readFileSync(path, "utf-8")).toBe(original)
	})

	it("updates a symlinked config's target instead of replacing the link", () => {
		const targetPath = join(tmpCwd, "managed", "permissions.json")
		mkdirSync(dirname(targetPath), { recursive: true })
		writeFileSync(targetPath, JSON.stringify({ defaultMode: "default", allow: ["bash(git:*)"] }))
		const linkPath = join(tmpCwd, "dotfiles", "permissions.json")
		mkdirSync(dirname(linkPath), { recursive: true })
		symlinkSync(targetPath, linkPath)

		saveDefaultMode(linkPath, "plan")

		// The link survives and the managed target carries the update.
		expect(lstatSync(linkPath).isSymbolicLink()).toBe(true)
		expect(JSON.parse(readFileSync(targetPath, "utf-8"))).toEqual({
			defaultMode: "plan",
			allow: ["bash(git:*)"],
		})
	})

	it("sleeps between config lock retries instead of busy-spinning", () => {
		const path = join(tmpCwd, "contended.json")
		writeFileSync(path, "{}")
		// Simulate another process holding the lock past the acquire deadline.
		// The retry loop blocks the main thread synchronously, so the lock must
		// be released by the deadline expiring (the loop throws ELOCKED), not by
		// a timer. The real release-under-contention path is covered by the
		// multiprocess concurrency test.
		mkdirSync(`${path}.lock`)
		// Skip the real 10ms sleep so the 2s deadline loop finishes promptly;
		// the retry cadence is pinned by the assertion below.
		const waitSpy = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out")
		try {
			expect(() => saveDefaultMode(path, "plan")).toThrow(/already being held|ELOCKED/)
			// Regression: the wait must pass the expected value (0) and the
			// timeout (10ms). The old 3-arg call compared against 10 and returned
			// immediately, so the retry loop busy-spun. Assert before mockRestore,
			// which resets the recorded calls.
			expect(waitSpy).toHaveBeenCalledWith(expect.anything(), 0, 0, 10)
			expect(waitSpy.mock.calls.length).toBeGreaterThan(1)
		} finally {
			waitSpy.mockRestore()
		}
	})

	it("ignores an untrusted repo's project and local permission files (fail closed)", () => {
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
		expect(loaded.config.defaultMode).toBe("auto")
		expect(loaded.config.allow).toEqual([])
		expect(loaded.allowBySource.project).toEqual([])
		expect(loaded.allowBySource.local).toEqual([])
		expect(loaded.paths.project).toBeUndefined()
		expect(loaded.paths.local).toBeUndefined()
	})
})
