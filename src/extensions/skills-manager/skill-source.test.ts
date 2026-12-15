import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { classifySkillPath, type SkillSourceRoots } from "./skill-source.js"

const home = "/home/dev"
const roots: SkillSourceRoots = {
	bundledDir: "/opt/kimchi/share/skills",
	harnessDir: join(home, ".config", "kimchi", "harness", "skills"),
	cwd: "/work/app",
	homeDir: home,
}

describe("classifySkillPath", () => {
	it.each([
		["a skill shipped with kimchi", "/opt/kimchi/share/skills/pdf/SKILL.md", "bundled"],
		["a skill installed through kimchi", `${roots.harnessDir}/ops/deploy/SKILL.md`, "harness"],
		["a skill in ~/.agents/skills", `${home}/.agents/skills/review/SKILL.md`, "agent"],
		["a skill in ~/.claude/skills", `${home}/.claude/skills/review/SKILL.md`, "agent"],
		["a skill in ~/.pi/agent/skills", `${home}/.pi/agent/skills/review/SKILL.md`, "agent"],
		[
			"kimchi's copy of a Claude Code skill",
			"/var/folders/xy/T/kimchi-claude-code-skills-a1B2c3/0f3a/review/SKILL.md",
			"agent",
		],
		["a skill in the project's .kimchi/skills", "/work/app/.kimchi/skills/lint/SKILL.md", "project"],
		["a loose skill file in the project", "/work/app/.agents/skills/lint.md", "project"],
		["a skill from a configured skillPaths entry", "/srv/shared-skills/lint/SKILL.md", "config"],
	])("labels %s", (_label, filePath, expected) => {
		expect(classifySkillPath(filePath, roots)).toBe(expected)
	})

	it("labels another agent's folder as agent when the project is the home directory", () => {
		expect(classifySkillPath(`${home}/.claude/skills/review/SKILL.md`, { ...roots, cwd: home })).toBe("agent")
	})

	it("labels bundled skills inside the project as bundled (running from the kimchi source tree)", () => {
		const sourceTree = { ...roots, cwd: "/src/kimchi", bundledDir: "/src/kimchi/resources/skills" }
		expect(classifySkillPath("/src/kimchi/resources/skills/xlsx/SKILL.md", sourceTree)).toBe("bundled")
	})

	it("does not take a sibling folder that shares a prefix for the root", () => {
		expect(classifySkillPath("/opt/kimchi/share/skills-extra/pdf/SKILL.md", roots)).toBe("config")
	})

	it("labels nothing bundled when the build ships no bundled skills", () => {
		expect(classifySkillPath("/opt/kimchi/share/skills/pdf/SKILL.md", { ...roots, bundledDir: null })).toBe("config")
	})
})
