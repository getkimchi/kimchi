import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DefaultPackageManager, getAgentDir, ProjectTrustStore, SettingsManager } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetProjectScopeTrustForTests, setProjectScopeTrusted } from "../../project-scope-trust.js"
import { canonicalSkillPath, loadEnabledNativeSkillPaths } from "./enabled-natives.js"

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
	vi.unstubAllEnvs()
	if (oldHome === undefined) delete process.env.HOME
	else process.env.HOME = oldHome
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
})
