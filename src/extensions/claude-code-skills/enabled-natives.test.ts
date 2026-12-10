import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DefaultPackageManager, getAgentDir, ProjectTrustStore, SettingsManager } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetProjectScopeTrustForTests, setProjectScopeTrusted } from "../../project-scope-trust.js"
import { discoverClaudeCodeSkillDirs, getClaudeCodeSkillResourcePaths } from "./definition.js"
import { canonicalSkillPath, isProjectSkillScopeTrusted, loadEnabledNativeSkillPaths } from "./enabled-natives.js"

let dir: string
let oldHome: string | undefined

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "kimchi-enabled-natives-"))
	oldHome = process.env.HOME
	vi.stubEnv("HOME", join(dir, "home"))
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", join(dir, "home", ".config", "kimchi", "harness"))
	// Pi's SettingsManager also reads the legacy environment override from
	// tests/setup/isolated-home.ts; keep it on this fixture's directory too.
	vi.stubEnv("PI_CODING_AGENT_DIR", join(dir, "home", ".config", "kimchi", "harness"))
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR_DERIVED", "")
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
	resetProjectScopeTrustForTests()
	if (oldHome === undefined) delete process.env.HOME
	else process.env.HOME = oldHome
	rmSync(dir, { recursive: true, force: true })
})

function seedSkill(skillDir: string): void {
	mkdirSync(skillDir, { recursive: true })
	writeFileSync(join(skillDir, "SKILL.md"), "---\nname: rex\ndescription: Use rex.\n---\nRun rex.\n")
}

describe("enabled native skill inventories", () => {
	it("excludes a globally disabled home skill and returns its canonical path when enabled", async () => {
		const agentDir = join(dir, "home", ".config", "kimchi", "harness")
		mkdirSync(agentDir, { recursive: true })
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ skills: ["-skills/rex"] }))
		const skill = join(dir, "home", ".agents", "skills", "rex", "SKILL.md")
		seedSkill(dirname(skill))
		const cwd = join(dir, "repo")
		mkdirSync(cwd, { recursive: true })
		setProjectScopeTrusted(cwd, true)

		const enabled = await loadEnabledNativeSkillPaths(cwd)
		expect(enabled).not.toContain(skill)
		expect(enabled).not.toContain(dirname(skill))

		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({}))
		expect(await loadEnabledNativeSkillPaths(cwd)).toEqual([canonicalSkillPath(skill)])
	})

	it("uses pi's persisted trust when startup discovery precedes the Kimchi trust mirror", async () => {
		resetProjectScopeTrustForTests()
		const cwd = join(dir, "repo")
		mkdirSync(cwd, { recursive: true })
		new ProjectTrustStore(getAgentDir()).set(cwd, true)
		const createSettings = vi.spyOn(SettingsManager, "create")

		await loadEnabledNativeSkillPaths(cwd)
		expect(createSettings).toHaveBeenCalledWith(cwd, getAgentDir(), { projectTrusted: true })
	})

	it("keeps the Claude fallback when the native inventory cannot be resolved", async () => {
		vi.spyOn(DefaultPackageManager.prototype, "resolve").mockRejectedValueOnce(new Error("inventory unavailable"))
		const cwd = join(dir, "repo")
		mkdirSync(cwd, { recursive: true })
		expect(await loadEnabledNativeSkillPaths(cwd)).toEqual([])
	})

	it("lets an explicit in-memory denial (--no-approve) override persisted trust", async () => {
		const cwd = join(dir, "repo")
		mkdirSync(cwd, { recursive: true })
		new ProjectTrustStore(getAgentDir()).set(cwd, true)
		// Mirror cli.ts --no-approve recording an explicit false in-memory decision.
		setProjectScopeTrusted(cwd, false)

		const userClaudeSkills = join(dir, "home", ".claude", "skills")
		const projectClaudeSkills = join(cwd, ".claude", "skills")
		seedSkill(join(userClaudeSkills, "user-skill"))
		seedSkill(join(projectClaudeSkills, "project-skill"))
		seedSkill(join(cwd, ".agents", "skills", "rex"))

		expect(isProjectSkillScopeTrusted(cwd)).toBe(false)
		expect(discoverClaudeCodeSkillDirs(cwd)).toEqual([userClaudeSkills])

		const createSettings = vi.spyOn(SettingsManager, "create")
		const enabled = await loadEnabledNativeSkillPaths(cwd)
		expect(createSettings).toHaveBeenCalledWith(cwd, getAgentDir(), { projectTrusted: false })
		expect(enabled).not.toContain(canonicalSkillPath(join(cwd, ".agents", "skills", "rex", "SKILL.md")))
	})

	it("fails closed without throwing when trust.json is malformed", () => {
		resetProjectScopeTrustForTests()
		const cwd = join(dir, "repo")
		mkdirSync(cwd, { recursive: true })
		mkdirSync(getAgentDir(), { recursive: true })
		writeFileSync(join(getAgentDir(), "trust.json"), "{ malformed json", "utf-8")

		const userClaudeSkills = join(dir, "home", ".claude", "skills")
		const projectClaudeSkills = join(cwd, ".claude", "skills")
		seedSkill(join(userClaudeSkills, "user-skill"))
		seedSkill(join(projectClaudeSkills, "project-skill"))

		expect(isProjectSkillScopeTrusted(cwd)).toBe(false)
		// User-level Claude skills still load; only project-scoped skills are withheld.
		expect(discoverClaudeCodeSkillDirs(cwd)).toEqual([userClaudeSkills])
	})

	it("fails closed on ProjectTrustStore lock/read errors while still honoring in-memory decisions", () => {
		resetProjectScopeTrustForTests()
		const cwd = join(dir, "repo")
		mkdirSync(cwd, { recursive: true })
		const getSpy = vi.spyOn(ProjectTrustStore.prototype, "get").mockImplementation(() => {
			throw new Error("ELOCKED: trust store lock failed")
		})

		expect(isProjectSkillScopeTrusted(cwd)).toBe(false)
		expect(getSpy).toHaveBeenCalledTimes(1)

		// An explicit in-memory decision is used directly without hitting the store.
		setProjectScopeTrusted(cwd, true)
		expect(isProjectSkillScopeTrusted(cwd)).toBe(true)
		expect(getSpy).toHaveBeenCalledTimes(1)
	})

	it("dedupes a nested native .md skill reported by pi's enabled inventory", async () => {
		const cwd = join(dir, "repo")
		mkdirSync(join(cwd, ".claude"), { recursive: true })
		setProjectScopeTrusted(cwd, true)
		const stub = "---\nname: rex\ndescription: Use rex.\n---\nRun rex.\n"
		const nestedNative = join(dir, "home", ".agents", "skills", "nested", "rex.md")
		mkdirSync(dirname(nestedNative), { recursive: true })
		writeFileSync(nestedNative, stub, "utf-8")
		const claudeCopy = join(dir, "home", ".claude", "skills", "rex", "SKILL.md")
		mkdirSync(dirname(claudeCopy), { recursive: true })
		writeFileSync(claudeCopy, stub, "utf-8")

		const enabledNativeSkillPaths = await loadEnabledNativeSkillPaths(cwd)
		expect(enabledNativeSkillPaths).toContain(canonicalSkillPath(nestedNative))
		expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true, enabledNativeSkillPaths })).toEqual([])
	})
})
