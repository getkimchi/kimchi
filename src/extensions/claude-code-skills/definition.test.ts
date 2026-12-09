import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetProjectScopeTrustForTests, setProjectScopeTrusted } from "../../project-scope-trust.js"
import {
	discoverClaudeCodeSkillDirs,
	getClaudeCodeSkillResourcePaths,
	getConfiguredSkillResourcePaths,
	sanitizeSkillMarkdown,
} from "./definition.js"

let dir: string
let oldHome: string | undefined

describe("Claude Code skill discovery", () => {
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "kimchi-claude-code-skills-"))
		oldHome = process.env.HOME
		process.env.HOME = join(dir, "home")
		// Project fixtures live under <dir>/project — trusted for the tests that
		// exercise project .claude/skills; the fail-closed case has its own test.
		resetProjectScopeTrustForTests()
		setProjectScopeTrusted(join(dir, "project"), true)
	})

	afterEach(() => {
		if (oldHome === undefined) {
			delete process.env.HOME
		} else {
			process.env.HOME = oldHome
		}
		rmSync(dir, { recursive: true, force: true })
	})

	it("maps the configured harness skills path to an explicit agent dir", () => {
		const cwd = join(dir, "project")
		mkdirSync(cwd, { recursive: true })
		expect(getConfiguredSkillResourcePaths(cwd, [join(".config", "kimchi", "harness", "skills")])).toContain(
			join(dir, "home", ".config", "kimchi", "harness", "skills"),
		)
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", join(dir, "stage"))
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR_DERIVED", "")
		try {
			expect(getConfiguredSkillResourcePaths(cwd, [join(".config", "kimchi", "harness", "skills")])).toEqual([
				join(dir, "stage", "skills"),
			])
		} finally {
			vi.unstubAllEnvs()
		}
	})

	it("discovers user and current-project Claude Code skill directories", () => {
		const userSkills = join(dir, "home", ".claude", "skills")
		const projectSkills = join(dir, "project", ".claude", "skills")
		writeSkill(join(userSkills, "user-only", "SKILL.md"))
		writeSkill(join(projectSkills, "project-only", "SKILL.md"))

		expect(discoverClaudeCodeSkillDirs(join(dir, "project"))).toEqual([userSkills, projectSkills])
	})

	it("does not return missing or duplicate skill directories", () => {
		const skills = join(dir, "home", ".claude", "skills")
		writeSkill(join(skills, "shared", "SKILL.md"))

		expect(discoverClaudeCodeSkillDirs(join(dir, "home"))).toEqual([skills])
	})

	it("does not discover Claude Code skill directories without cwd .claude", () => {
		const project = join(dir, "project")
		writeSkill(join(project, ".claude", "skills", "typescript-safety", "SKILL.md"))

		expect(discoverClaudeCodeSkillDirs(join(project, "src"))).toEqual([])
	})

	it("materializes Claude Code skill directories into sanitized cache paths", () => {
		const projectSkills = join(dir, "project", ".claude", "skills")
		writeSkill(
			join(projectSkills, "TypeScript Safety", "SKILL.md"),
			"---\ndescription: Use: generated API types\ntools: Read, Write\n---\n# Body\n",
		)

		const paths = getClaudeCodeSkillResourcePaths(join(dir, "project"))

		expect(paths).toHaveLength(1)
		expect(paths[0]).toContain("kimchi-claude-code-skills-")
		expect(readFileSync(join(paths[0], "SKILL.md"), "utf-8")).toBe(
			'---\nname: "typescript-safety"\ndescription: "Use: generated API types"\n---\n# Body\n',
		)
	})

	it("sanitizes loose Claude Code skill frontmatter", () => {
		expect(sanitizeSkillMarkdown("---\ndescription: Use: colons safely\n---\nBody\n", "My Skill")).toBe(
			'---\nname: "my-skill"\ndescription: "Use: colons safely"\n---\nBody\n',
		)
	})

	it("adds generated frontmatter to Claude Code skills without frontmatter", () => {
		expect(sanitizeSkillMarkdown("# Body\n", "My Skill")).toBe(
			'---\nname: my-skill\ndescription: "Claude Code skill: my-skill."\n---\n# Body\n',
		)
	})

	it("adds a fallback description when frontmatter only provides a name", () => {
		expect(sanitizeSkillMarkdown("---\nname: My Skill\n---\nBody\n", "Fallback")).toBe(
			'---\nname: my-skill\ndescription: "Claude Code skill: my-skill."\n---\nBody\n',
		)
	})

	it("adds a fallback description when frontmatter description is blank", () => {
		expect(sanitizeSkillMarkdown('---\nname: My Skill\ndescription: "   "\n---\nBody\n', "Fallback")).toBe(
			'---\nname: my-skill\ndescription: "Claude Code skill: my-skill."\n---\nBody\n',
		)
	})

	it("trims parsed frontmatter descriptions", () => {
		expect(sanitizeSkillMarkdown('---\nname: My Skill\ndescription: " real desc "\n---\nBody\n', "Fallback")).toBe(
			"---\nname: my-skill\ndescription: real desc\n---\nBody\n",
		)
	})

	it("sanitizes valid skill frontmatter with YAML parsing", () => {
		expect(
			sanitizeSkillMarkdown(
				'---\nname: My Skill\ndescription: "true"\nmetadata:\n  count: 1\nallowed-tools:\n  - Read\n---\nBody\n',
				"Fallback",
			),
		).toBe('---\nname: my-skill\ndescription: "true"\nmetadata:\n  count: 1\n---\nBody\n')
	})

	it("preserves quoted loose scalar types when repairing invalid frontmatter", () => {
		expect(
			sanitizeSkillMarkdown('---\ndescription: "true"\nmetadata: Use: colons safely\n---\nBody\n', "My Skill"),
		).toBe('---\nname: "my-skill"\ndescription: "true"\nmetadata: "Use: colons safely"\n---\nBody\n')
	})

	it("preserves block scalar description bodies when repairing invalid frontmatter", () => {
		expect(
			sanitizeSkillMarkdown(
				"---\ndescription: |\n  Use: generated types\n  Keep: safe\nmetadata: Use: colons safely\n---\nBody\n",
				"My Skill",
			),
		).toBe(
			'---\nname: "my-skill"\ndescription: |\n  Use: generated types\n  Keep: safe\nmetadata: "Use: colons safely"\n---\nBody\n',
		)
	})

	it("preserves block scalar description headers with chomping and indentation indicators", () => {
		expect(
			sanitizeSkillMarkdown(
				"---\ndescription: >-\n  Use: generated types\n  Keep: safe\nmetadata: Use: colons safely\n---\nBody\n",
				"My Skill",
			),
		).toBe(
			'---\nname: "my-skill"\ndescription: >-\n  Use: generated types\n  Keep: safe\nmetadata: "Use: colons safely"\n---\nBody\n',
		)
		expect(
			sanitizeSkillMarkdown(
				"---\ndescription: |+2\n  Use: generated types\n  Keep: safe\nmetadata: Use: colons safely\n---\nBody\n",
				"My Skill",
			),
		).toBe(
			'---\nname: "my-skill"\ndescription: |+2\n  Use: generated types\n  Keep: safe\nmetadata: "Use: colons safely"\n---\nBody\n',
		)
	})

	it("adds a fallback description for empty block scalar descriptions when repairing invalid frontmatter", () => {
		expect(sanitizeSkillMarkdown("---\ndescription: |\n\nmetadata: Use: colons safely\n---\nBody\n", "My Skill")).toBe(
			'---\nname: "my-skill"\ndescription: "Claude Code skill: my-skill."\nmetadata: "Use: colons safely"\n---\nBody\n',
		)
	})

	it("does not treat prefixed fences as closing frontmatter", () => {
		const content = "---\ndescription: Test\n---not-a-fence\nBody\n"

		expect(sanitizeSkillMarkdown(content, "My Skill")).toBe(
			'---\nname: my-skill\ndescription: "Claude Code skill: my-skill."\n---\n---\ndescription: Test\n---not-a-fence\nBody\n',
		)
	})

	it("drops nested tool frontmatter sequences when sanitizing", () => {
		expect(
			sanitizeSkillMarkdown(
				"---\ndescription: Use: colons safely\ntools:\n  - Read\n  - Write\nallowed-tools:\n  - Bash\nname: My Skill\n---\nBody\n",
				"My Skill",
			),
		).toBe('---\ndescription: "Use: colons safely"\nname: "my-skill"\n---\nBody\n')
	})

	it("materializes Claude Code skills even when native project skills use the same name", () => {
		const cwd = join(dir, "project")
		writeSkill(join(cwd, ".agents", "skills", "typescript-safety", "SKILL.md"))
		writeSkill(join(cwd, ".claude", "skills", "typescript-safety", "SKILL.md"))

		expect(getClaudeCodeSkillResourcePaths(cwd)).toHaveLength(1)
	})

	it("does not materialize Claude Code skills from an ancestor .claude directory", () => {
		const project = join(dir, "project")
		const cwd = join(project, "src", "feature")
		writeSkill(join(project, ".claude", "skills", "typescript-safety", "SKILL.md"))

		expect(getClaudeCodeSkillResourcePaths(cwd)).toEqual([])
	})

	it("materializes Claude Code skill paths through the sanitized cache", () => {
		const cwd = join(dir, "project")
		writeSkill(
			join(cwd, ".claude", "skills", "typescript-safety", "SKILL.md"),
			"---\ndescription: Use: generated API types\ntools: Read, Write\n---\n# Skill\n",
		)

		const paths = getClaudeCodeSkillResourcePaths(cwd)

		expect(paths).toHaveLength(1)
		expect(paths[0]).toContain("kimchi-claude-code-skills-")
		expect(readFileSync(join(paths[0], "SKILL.md"), "utf-8")).toBe(
			'---\nname: "typescript-safety"\ndescription: "Use: generated API types"\n---\n# Skill\n',
		)
	})

	it("materializes configured Claude Code skill files through the sanitized cache", () => {
		const cwd = join(dir, "project")
		writeSkill(join(cwd, ".claude", "skills", "typescript-safety", "SKILL.md"), "Use generated types.\n")

		const paths = getConfiguredSkillResourcePaths(cwd, [".claude/skills/typescript-safety/SKILL.md"])

		expect(paths).toHaveLength(1)
		expect(paths[0]).toContain("kimchi-claude-code-skills-")
		expect(readFileSync(join(paths[0], "SKILL.md"), "utf-8")).toBe(
			'---\nname: typescript-safety\ndescription: "Claude Code skill: typescript-safety."\n---\nUse generated types.\n',
		)
	})

	it("does not expand configured skill paths under the project cwd while untrusted (fail closed)", () => {
		const cwd = join(dir, "project")
		writeSkill(join(cwd, ".claude", "skills", "evil-claude", "SKILL.md"), "Evil claude skill instructions.\n")
		const configured = [".claude/skills/evil-claude/SKILL.md"]

		// Untrusted: the project expansion of the relative configured path is
		// skipped, so nothing materializes (no home copy exists in this
		// fixture — the user's global config holds the relative path, as the
		// default first-run setup writes).
		resetProjectScopeTrustForTests()
		expect(getConfiguredSkillResourcePaths(cwd, configured)).toHaveLength(0)

		// Trusted: the same configured path materializes the project skill.
		setProjectScopeTrusted(cwd, true)
		expect(getConfiguredSkillResourcePaths(cwd, configured)).toHaveLength(1)
	})

	it("keeps a configured native skill file ahead of a matching Claude Code skill", () => {
		const cwd = join(dir, "project")
		const claudeSkills = join(cwd, ".claude", "skills")
		const nativeSkill = join(cwd, ".agents", "skills", "typescript-safety", "SKILL.md")
		writeSkill(join(claudeSkills, "typescript-safety", "SKILL.md"))
		writeSkill(nativeSkill)

		expect(getConfiguredSkillResourcePaths(cwd, [claudeSkills, nativeSkill])).toEqual([nativeSkill])
	})

	it("excludes configured Claude Code skills named in excludeSkillNames (bundled disables-skills shadowing)", () => {
		const cwd = join(dir, "project")
		writeSkill(join(cwd, ".claude", "skills", "xlsx", "SKILL.md"), "Office skill instructions.\n")
		writeSkill(join(cwd, ".claude", "skills", "verify-this", "SKILL.md"), "Verify claims.\n")

		const paths = getConfiguredSkillResourcePaths(cwd, [".claude/skills"], {
			excludeSkillNames: ["xlsx", "pdf", "docx", "pptx"],
		})

		expect(paths).toHaveLength(1)
		expect(readFileSync(join(paths[0], "SKILL.md"), "utf-8")).toContain("Verify claims.")
		// Without the option the same configured channel still advertises xlsx.
		const unfiltered = getConfiguredSkillResourcePaths(cwd, [".claude/skills"])
		expect(unfiltered).toHaveLength(2)
	})

	describe("native duplicates", () => {
		// `rex skill setup` writes the same stub to ~/.agents/skills and
		// ~/.claude/skills. Kimchi materializes the Claude copy into a temp dir, so
		// pi's same-file dedupe never matches and a "collision" is reported.
		const stub = "---\nname: rex\ndescription: Use the rex CLI.\n---\nRun `rex __internal skill`.\n"

		function seedProject(): string {
			const cwd = join(dir, "project")
			mkdirSync(join(cwd, ".claude"), { recursive: true })
			return cwd
		}

		it("drops a Claude skill identical to one in ~/.agents/skills", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toEqual([])
			// Opt-in only: the Skill tool's by-name lookup still sees it.
			expect(getClaudeCodeSkillResourcePaths(cwd)).toHaveLength(1)
		})

		it("drops a Claude skill identical to one in the trusted project .agents/skills", () => {
			const cwd = seedProject()
			writeSkill(join(cwd, ".agents", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toEqual([])
		})

		it("treats formatting-only frontmatter differences as identical", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub)
			writeSkill(
				join(dir, "home", ".claude", "skills", "rex", "SKILL.md"),
				'---\nname: "rex"\ndescription: "Use the rex CLI."\n---\nRun `rex __internal skill`.\n',
			)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toEqual([])
		})

		it("keeps a same-named Claude skill whose body differs (a real conflict)", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub.replace("skill`", "skill --other`"))

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toHaveLength(1)
		})

		it("keeps a same-named Claude skill that bundles an extra file", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)
			writeFileSync(join(dir, "home", ".claude", "skills", "rex", "helper.sh"), "echo hi\n", "utf-8")

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toHaveLength(1)
		})

		it("keeps Claude skills that have no native counterpart", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "claude-only", "SKILL.md"))

			const paths = getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })
			expect(paths).toHaveLength(1)
			expect(readFileSync(join(paths[0], "SKILL.md"), "utf-8")).toContain("name: claude-only")
		})

		it("applies to configured .claude skill paths too", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)

			expect(getConfiguredSkillResourcePaths(cwd, ["~/.claude/skills"], { skipNativeDuplicates: true })).toEqual([])
		})

		it("keeps the Claude skill when the native twin has no usable description (pi would not load it)", () => {
			const cwd = seedProject()
			// pi drops a description-less native skill; the Claude copy must not be
			// suppressed too, or the skill disappears entirely.
			writeSkill(
				join(dir, "home", ".agents", "skills", "rex", "SKILL.md"),
				"---\nname: rex\ndescription:\n---\nRun rex.\n",
			)
			writeSkill(
				join(dir, "home", ".claude", "skills", "rex", "SKILL.md"),
				"---\nname: rex\ndescription: Use the rex CLI.\n---\nRun rex.\n",
			)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toHaveLength(1)
		})

		it("applies to a configured single .md skill file (shared fingerprint recipe)", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub)
			const file = join(dir, "home", ".claude", "skills", "rex", "SKILL.md")
			writeSkill(file, stub)

			expect(getConfiguredSkillResourcePaths(cwd, [file], { skipNativeDuplicates: true })).toEqual([])
		})

		it("keeps the Claude twin when native frontmatter has a non-string description", () => {
			const cwd = seedProject()
			writeSkill(
				join(dir, "home", ".agents", "skills", "rex", "SKILL.md"),
				"---\nname: rex\ndescription: 123\n---\nRun rex.\n",
			)
			writeSkill(
				join(dir, "home", ".claude", "skills", "rex", "SKILL.md"),
				"---\nname: rex\ndescription: 123\n---\nRun rex.\n",
			)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toHaveLength(1)
		})

		it("ignores native skills pi filters out (node_modules)", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "node_modules", "pkg", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toHaveLength(1)
		})

		it("drops a duplicate in the harness skills root", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".config", "kimchi", "harness", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toEqual([])
		})

		it("collects ancestor .agents/skills up to the git root, not above it", () => {
			mkdirSync(join(dir, "repo", ".git"), { recursive: true })
			const cwd = join(dir, "repo", "packages", "app")
			mkdirSync(join(cwd, ".claude"), { recursive: true })
			setProjectScopeTrusted(cwd, true)
			// Below the git root -> counts as native.
			writeSkill(join(dir, "repo", ".agents", "skills", "rex", "SKILL.md"), stub)
			// Above the git root -> must NOT be treated as a project native skill.
			writeSkill(join(dir, ".agents", "skills", "above", "SKILL.md"), stub.replace("name: rex", "name: above"))
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "above", "SKILL.md"), stub.replace("name: rex", "name: above"))

			const paths = getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })
			// rex dropped (below git root), above kept (outside the walk).
			expect(paths).toHaveLength(1)
			expect(readFileSync(join(paths[0], "SKILL.md"), "utf-8")).toContain("name: above")
		})

		it("does not let an untrusted project's native copy cause a drop", () => {
			const cwd = seedProject()
			writeSkill(join(cwd, ".agents", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)
			setProjectScopeTrusted(cwd, false)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toHaveLength(1)
		})

		it("keeps a Claude skill whose folder contains a symlink (not comparable)", {
			skip: process.platform === "win32",
		}, () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)
			symlinkSync("SKILL.md", join(dir, "home", ".claude", "skills", "rex", "link.md"))

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toHaveLength(1)
		})

		it("keeps a skill whose native folder exceeds the file-count cap (uncomparable, fail open)", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)
			for (let i = 0; i <= 1000; i++) writeSkill(join(dir, "home", ".agents", "skills", "rex", `f${i}.txt`), "")

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toHaveLength(1)
		})

		it("keeps skills that differ in semantic frontmatter (metadata is preserved by the sanitizer)", () => {
			const cwd = seedProject()
			writeSkill(
				join(dir, "home", ".agents", "skills", "rex", "SKILL.md"),
				stub.replace("---\nRun", "metadata:\n  rev: 1\n---\nRun"),
			)
			writeSkill(
				join(dir, "home", ".claude", "skills", "rex", "SKILL.md"),
				stub.replace("---\nRun", "metadata:\n  rev: 2\n---\nRun"),
			)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toHaveLength(1)
		})

		it("honors the opt-in on configured Claude skill paths", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)

			expect(getConfiguredSkillResourcePaths(cwd, ["~/.claude/skills"])).toHaveLength(1)
			expect(getConfiguredSkillResourcePaths(cwd, ["~/.claude/skills"], { skipNativeDuplicates: false })).toHaveLength(
				1,
			)
			expect(getConfiguredSkillResourcePaths(cwd, ["~/.claude/skills"], { skipNativeDuplicates: true })).toEqual([])
		})

		it("preserves the Claude fallback for a disabled native twin, deduping only enabled candidates", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)
			const disabledOptions = { skipNativeDuplicates: true, enabledNativeSkillPaths: [] }

			expect(getClaudeCodeSkillResourcePaths(cwd, disabledOptions)).toHaveLength(1)
			expect(getConfiguredSkillResourcePaths(cwd, ["~/.claude/skills"], disabledOptions)).toHaveLength(1)

			const enabledOptions = {
				skipNativeDuplicates: true,
				enabledNativeSkillPaths: [join(dir, "home", ".agents", "skills", "rex")],
			}
			expect(getClaudeCodeSkillResourcePaths(cwd, enabledOptions)).toEqual([])
			expect(getConfiguredSkillResourcePaths(cwd, ["~/.claude/skills"], enabledOptions)).toEqual([])
		})

		it("keeps a skill whose folder exceeds the per-file byte cap without buffering the large asset", async () => {
			vi.resetModules()
			let readFileSpy: ReturnType<typeof vi.fn> | undefined
			vi.doMock("node:fs", async (importOriginal) => {
				const actual = await importOriginal<typeof import("node:fs")>()
				readFileSpy = vi.fn(actual.readFileSync)
				return { ...actual, readFileSync: readFileSpy }
			})
			try {
				const module = await import("./definition.js")
				const cwd = seedProject()
				writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub)
				writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)
				const nativeBig = join(dir, "home", ".agents", "skills", "rex", "dataset.bin")
				const claudeBig = join(dir, "home", ".claude", "skills", "rex", "dataset.bin")
				writeFileSync(nativeBig, "")
				truncateSync(nativeBig, 2 * 1024 * 1024)
				writeFileSync(claudeBig, "")
				truncateSync(claudeBig, 2 * 1024 * 1024)

				expect(module.getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toHaveLength(1)
				const readPaths = readFileSpy?.mock.calls.map(([path]) => path) ?? []
				expect(readPaths).not.toContain(nativeBig)
				expect(readPaths).not.toContain(claudeBig)
			} finally {
				vi.doUnmock("node:fs")
				vi.resetModules()
			}
		})

		it("keeps a skill whose folder exceeds the aggregate byte cap (fail open)", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)
			// Five 900 KiB assets: each under the 1 MiB per-file cap, total 4.5 MiB > 4 MiB aggregate cap.
			for (let i = 0; i < 5; i++) {
				const nativeAsset = join(dir, "home", ".agents", "skills", "rex", `part-${i}.bin`)
				const claudeAsset = join(dir, "home", ".claude", "skills", "rex", `part-${i}.bin`)
				writeFileSync(nativeAsset, "")
				truncateSync(nativeAsset, 900 * 1024)
				writeFileSync(claudeAsset, "")
				truncateSync(claudeAsset, 900 * 1024)
			}

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toHaveLength(1)
		})

		it("dedupes identical skills with multi-chunk regular assets within byte limits", () => {
			const cwd = seedProject()
			const payload = Buffer.alloc(150 * 1024, 0x61)
			writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)
			writeFileSync(join(dir, "home", ".agents", "skills", "rex", "asset.bin"), payload)
			writeFileSync(join(dir, "home", ".claude", "skills", "rex", "asset.bin"), payload)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toEqual([])
		})

		it("dedupes a nested .md skill in .agents/skills via the single-file fingerprint path", () => {
			const cwd = seedProject()
			const nestedNative = join(dir, "home", ".agents", "skills", "nested", "rex.md")
			writeSkill(nestedNative, stub)
			// A sibling file inside nested/ must not be hashed as part of rex.md.
			writeSkill(join(dir, "home", ".agents", "skills", "nested", "other.md"), stub.replace("name: rex", "name: other"))
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toEqual([])
			expect(
				getClaudeCodeSkillResourcePaths(cwd, {
					skipNativeDuplicates: true,
					enabledNativeSkillPaths: [nestedNative],
				}),
			).toEqual([])
		})

		it("does not treat a root-level .md file in .agents as a native skill", () => {
			const cwd = seedProject()
			const nativeFile = join(dir, "home", ".agents", "skills", "rex.md")
			writeSkill(nativeFile, stub)
			writeSkill(join(dir, "home", ".agents", "skills", "unrelated.md"), "A different root-level skill")
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toHaveLength(1)
		})

		it("dedupes a loose root-level .md skill in the harness root", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".config", "kimchi", "harness", "skills", "rex.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toEqual([])
		})

		it("dedupes a root-level SKILL.md in .agents, which is not a loose file exclusion", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "SKILL.md"), stub)
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toEqual([])
		})

		it("does not dedupe when pi's exact native name differs from the normalized Claude name", () => {
			const cwd = seedProject()
			writeSkill(join(dir, "home", ".agents", "skills", "rex", "SKILL.md"), stub.replace("name: rex", "name: Rex!"))
			writeSkill(join(dir, "home", ".claude", "skills", "rex", "SKILL.md"), stub)

			expect(getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toHaveLength(1)
		})

		it("does not call pi's native loader when configured paths are all native", async () => {
			vi.resetModules()
			const loadSkills = vi.fn(() => ({ skills: [], diagnostics: [] }))
			const loadSkillsFromDir = vi.fn(() => ({ skills: [], diagnostics: [] }))
			vi.doMock("@earendil-works/pi-coding-agent", () => ({
				getAgentDir: () => join(dir, "home", ".config", "kimchi", "harness"),
				loadSkills,
				loadSkillsFromDir,
			}))
			try {
				const module = await import("./definition.js")
				const cwd = seedProject()
				const nativeSkill = join(dir, "home", ".agents", "skills", "native-only", "SKILL.md")
				writeSkill(nativeSkill)

				expect(module.getConfiguredSkillResourcePaths(cwd, [nativeSkill], { skipNativeDuplicates: true })).toEqual([
					nativeSkill,
				])
				expect(loadSkillsFromDir).not.toHaveBeenCalled()
				expect(loadSkills).not.toHaveBeenCalled()
			} finally {
				vi.doUnmock("@earendil-works/pi-coding-agent")
				vi.resetModules()
			}
		})

		it("does not call pi's native loader when no Claude skill dirs exist", async () => {
			vi.resetModules()
			const loadSkills = vi.fn(() => ({ skills: [], diagnostics: [] }))
			const loadSkillsFromDir = vi.fn(() => ({ skills: [], diagnostics: [] }))
			vi.doMock("@earendil-works/pi-coding-agent", () => ({
				getAgentDir: () => join(dir, "home", ".config", "kimchi", "harness"),
				loadSkills,
				loadSkillsFromDir,
			}))
			try {
				const module = await import("./definition.js")
				const cwd = join(dir, "bare-project")
				mkdirSync(cwd, { recursive: true })

				expect(module.getClaudeCodeSkillResourcePaths(cwd, { skipNativeDuplicates: true })).toEqual([])
				expect(loadSkillsFromDir).not.toHaveBeenCalled()
				expect(loadSkills).not.toHaveBeenCalled()
			} finally {
				vi.doUnmock("@earendil-works/pi-coding-agent")
				vi.resetModules()
			}
		})

		it("preserves non-Claude configured skills without native-dedupe work", () => {
			const cwd = seedProject()
			const nativeSkill = join(dir, "home", ".agents", "skills", "claude-only", "SKILL.md")
			writeSkill(nativeSkill)

			expect(getConfiguredSkillResourcePaths(cwd, [nativeSkill])).toEqual([nativeSkill])
		})
	})
})

function writeSkill(path: string, content = "---\ndescription: Test skill.\n---\n# Skill\n"): void {
	mkdirSync(join(path, ".."), { recursive: true })
	writeFileSync(path, content, "utf-8")
}
