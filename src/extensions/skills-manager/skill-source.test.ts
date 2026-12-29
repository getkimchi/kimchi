import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { classifySkillPath, type SkillSourceRoots } from "./skill-source.js"

const home = "/home/dev"
const roots: SkillSourceRoots = {
	bundledDir: "/opt/kimchi/share/skills",
	harnessDir: join(home, ".config", "kimchi", "harness", "skills"),
}

describe("classifySkillPath", () => {
	it.each([
		["bundled", "/opt/kimchi/share/skills/pdf/SKILL.md", "bundled", roots],
		["harness", `${roots.harnessDir}/ops/deploy/SKILL.md`, "harness", roots],
		["external", `${home}/.agents/skills/review/SKILL.md`, "external", roots],
		["a sibling folder sharing the bundled prefix", "/opt/kimchi/share/skills-extra/pdf/SKILL.md", "external", roots],
		[
			"a bundled path with no bundled root",
			"/opt/kimchi/share/skills/pdf/SKILL.md",
			"external",
			{ ...roots, bundledDir: null },
		],
	])("labels %s", (_label, filePath, expected, sourceRoots) => {
		expect(classifySkillPath(filePath, sourceRoots)).toBe(expected)
	})
})
