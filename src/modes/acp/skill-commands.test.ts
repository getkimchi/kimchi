import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { ResourceLoader, Skill } from "@earendil-works/pi-coding-agent"
import { describe, expect, it } from "vitest"

import {
	type AcpSkillInfo,
	buildSkillAvailableCommands,
	buildSkillCommandPrompt,
	buildSkillListBlock,
	discoverAcpSkillCommands,
	tryParseSkillCommand,
} from "./skill-commands.js"

function makeSkill(dir: string, name: string, description: string, body = "Skill body."): string {
	const skillDir = join(dir, name)
	mkdirSync(skillDir, { recursive: true })
	const filePath = join(skillDir, "SKILL.md")
	writeFileSync(filePath, `---\nname: ${name}\ndescription: ${description}\n---\n${body}`, "utf-8")
	return filePath
}

function makeSkillInfo(name: string, description: string, filePath: string, baseDir = dirname(filePath)): Skill {
	return {
		name,
		description,
		filePath,
		baseDir,
		sourceInfo: { source: "test", path: filePath, scope: "user", origin: "top-level" },
	} as unknown as Skill
}

function makeLoader(skills: Skill[]): ResourceLoader {
	return {
		getSkills: () => ({ skills, diagnostics: [] }),
		getExtensions: () => ({ extensions: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
	} as unknown as ResourceLoader
}

describe("discoverAcpSkillCommands", () => {
	it("maps loader skills to AcpSkillInfo sorted by name", () => {
		const loader = makeLoader([
			makeSkillInfo("zebra", "Zebra skill", "/z/SKILL.md"),
			makeSkillInfo("alpha", "Alpha skill", "/a/SKILL.md"),
		])
		const skills = discoverAcpSkillCommands(loader)
		expect(skills.map((s) => s.name)).toEqual(["alpha", "zebra"])
		expect(skills.map((s) => s.baseDir)).toEqual(["/a", "/z"])
	})

	it("returns an empty array when the loader reports no skills", () => {
		const loader = makeLoader([])
		expect(discoverAcpSkillCommands(loader)).toEqual([])
	})
})

describe("buildSkillAvailableCommands", () => {
	it("builds ACP AvailableCommand entries with skill:<name> command names", () => {
		const skills: AcpSkillInfo[] = [
			{ name: "typescript-safety", description: "TypeScript safety patterns", filePath: "/x/SKILL.md", baseDir: "/x" },
		]
		const commands = buildSkillAvailableCommands(skills)
		expect(commands).toEqual([
			{
				name: "skill:typescript-safety",
				description: "TypeScript safety patterns",
				input: { hint: "Optional prompt to run with this skill loaded." },
			},
		])
	})

	it("falls back to a generated description when the skill has none", () => {
		const skills: AcpSkillInfo[] = [{ name: "empty-desc", description: "", filePath: "/x/SKILL.md", baseDir: "/x" }]
		const commands = buildSkillAvailableCommands(skills)
		expect(commands[0]?.description).toBe("Invoke the empty-desc skill")
		expect(commands[0]?.name).toBe("skill:empty-desc")
	})
})

describe("tryParseSkillCommand", () => {
	it("returns undefined for text without the /skill: prefix", async () => {
		const skills = new Map<string, AcpSkillInfo>([
			["typescript-safety", { name: "typescript-safety", description: "", filePath: "", baseDir: "" }],
		])
		expect(await tryParseSkillCommand("hello world", skills)).toBeUndefined()
		expect(await tryParseSkillCommand("/typescript-safety", skills)).toBeUndefined()
	})

	it("returns undefined for unknown command names", async () => {
		const skills = new Map<string, AcpSkillInfo>([
			["typescript-safety", { name: "typescript-safety", description: "", filePath: "", baseDir: "" }],
		])
		expect(await tryParseSkillCommand("/skill:unknown", skills)).toBeUndefined()
	})

	it("returns undefined when the skill file cannot be read", async () => {
		const skills = new Map<string, AcpSkillInfo>([
			["missing", { name: "missing", description: "", filePath: "/no/such/SKILL.md", baseDir: "/no/such" }],
		])
		expect(await tryParseSkillCommand("/skill:missing", skills)).toBeUndefined()
	})

	it("strips YAML frontmatter from the injected skill content", async () => {
		const dir = mkdtempSync(join(tmpdir(), "acp-skill-frontmatter-"))
		const filePath = makeSkill(dir, "frontmatter-skill", "Frontmatter test", "Use strict types.")
		const skills = new Map<string, AcpSkillInfo>([
			["frontmatter-skill", { name: "frontmatter-skill", description: "", filePath, baseDir: dirname(filePath) }],
		])
		const result = await tryParseSkillCommand("/skill:frontmatter-skill review this", skills)
		expect(result).toBeDefined()
		expect(result?.skillContent).toBe("Use strict types.")
		expect(result?.skillContent).not.toContain("---")
		expect(result?.skillContent).not.toContain("name: frontmatter-skill")
		expect(result?.skillContent).not.toContain("description: Frontmatter test")
	})
})

describe("buildSkillListBlock", () => {
	it("returns an empty string when the loader reports no skills", () => {
		const block = buildSkillListBlock(makeLoader([]))
		expect(block).toBe("")
	})

	it("lists loader skills with descriptions", () => {
		const block = buildSkillListBlock(
			makeLoader([
				makeSkillInfo("pi-skill", "Pi skill description", "/pi/SKILL.md"),
				makeSkillInfo("claude-skill", "Claude skill description", "/claude/SKILL.md"),
			]),
		)
		expect(block).toContain("## Available Skills")
		expect(block).toContain("Use the Skill tool")
		expect(block).toContain(
			"If that same skill's full instructions are already in context, use them directly instead of loading the same skill again; still load any other skills it explicitly composes.",
		)
		expect(block).not.toContain("calling skill_view again")
		expect(block).toContain("/skill:<name>")
		expect(block).toContain("- **claude-skill**: Claude skill description")
		expect(block).toContain("- **pi-skill**: Pi skill description")
	})
})

describe("buildSkillCommandPrompt", () => {
	it("prepends skill content and keeps remaining user text", () => {
		const rewrite = {
			skillName: "typescript-safety",
			remainingText: "review this file",
			skillContent: "Use strict types.",
			skillDir: "/skills/typescript-safety",
		}
		const prompt = buildSkillCommandPrompt(rewrite)
		expect(prompt).toBe(
			"Invoking skill: typescript-safety\nSkill directory: /skills/typescript-safety\nReferences are relative to /skills/typescript-safety.\n\nUse strict types.\n\nreview this file",
		)
	})

	it("returns only the skill content when no remaining text is provided", () => {
		const rewrite = {
			skillName: "typescript-safety",
			remainingText: "",
			skillContent: "Use strict types.",
			skillDir: "/skills/typescript-safety",
		}
		const prompt = buildSkillCommandPrompt(rewrite)
		expect(prompt).toBe(
			"Invoking skill: typescript-safety\nSkill directory: /skills/typescript-safety\nReferences are relative to /skills/typescript-safety.\n\nUse strict types.",
		)
	})

	it("includes skill-directory metadata for document-script fallbacks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "acp-skill-metadata-"))
		const filePath = makeSkill(dir, "pdf", "PDF tools", "Run node <skill-dir>/scripts/pdf.mjs.")
		const skills = new Map<string, AcpSkillInfo>([
			["pdf", { name: "pdf", description: "PDF tools", filePath, baseDir: "/canonical-pdf-root" }],
		])
		const rewrite = await tryParseSkillCommand("/skill:pdf extract report", skills)
		if (!rewrite) throw new Error("expected the pdf skill command to parse")
		const prompt = buildSkillCommandPrompt(rewrite)
		const skillDir = "/canonical-pdf-root"
		expect(prompt).toContain(`Skill directory: ${skillDir}`)
		expect(prompt).toContain(`References are relative to ${skillDir}.`)
		expect(prompt).toContain("Run node <skill-dir>/scripts/pdf.mjs.")
	})

	it("preserves directory metadata for loose single-file skills", async () => {
		const dir = mkdtempSync(join(tmpdir(), "acp-skill-loose-"))
		const filePath = join(dir, "standalone.md")
		writeFileSync(filePath, "---\ndescription: Standalone\n---\nRead ./notes.md next to this file.")
		const skills = new Map<string, AcpSkillInfo>([
			["standalone", { name: "standalone", description: "Standalone", filePath, baseDir: dir }],
		])
		const rewrite = await tryParseSkillCommand("/skill:standalone", skills)
		if (!rewrite) throw new Error("expected the loose skill command to parse")
		expect(buildSkillCommandPrompt(rewrite)).toBe(
			`Invoking skill: standalone\nSkill directory: ${dir}\nReferences are relative to ${dir}.\n\nRead ./notes.md next to this file.`,
		)
	})
})
