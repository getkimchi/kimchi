import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type AgentSession, loadSkills, type ResourceDiagnostic } from "@earendil-works/pi-coding-agent"
import { afterEach, describe, expect, it } from "vitest"
import {
	_resetSessionSkillIssues,
	classifySkillDiagnostic,
	countSkillIssues,
	getSessionSkillIssues,
	observeSessionSkillIssues,
	recordSessionSkillIssues,
	type SkillIssueKind,
} from "./skill-issues.js"

function writeSkill(root: string, dir: string, frontmatter: string): void {
	mkdirSync(join(root, dir), { recursive: true })
	writeFileSync(join(root, dir, "SKILL.md"), `---\n${frontmatter}\n---\nbody\n`)
}

describe("classifySkillDiagnostic against pi's skill loader", () => {
	let root: string | undefined

	afterEach(() => {
		if (root) {
			chmodSync(join(root, "a", "unreadable", "SKILL.md"), 0o644)
			rmSync(root, { recursive: true, force: true })
		}
		root = undefined
	})

	// Runs pi's real loader, so a pi upgrade that changes a message fails
	// here instead of moving issues into "other" unnoticed.
	it("sorts every diagnostic pi produces for broken skills into its kind", () => {
		root = mkdtempSync(join(tmpdir(), "skill-issues-"))
		writeSkill(join(root, "a"), "ok", "name: ok\ndescription: fine")
		writeSkill(join(root, "a"), "dup", "name: dup\ndescription: first")
		writeSkill(join(root, "b"), "dup", "name: dup\ndescription: second")
		writeSkill(join(root, "a"), "Bad_Name", "description: bad name")
		writeSkill(join(root, "a"), "nodesc", "name: nodesc")
		writeSkill(join(root, "a"), "longdesc", `name: longdesc\ndescription: ${"x".repeat(1100)}`)
		writeSkill(join(root, "a"), "badyaml", "name: a\nname: b\ndescription: x")
		writeSkill(join(root, "a"), "unreadable", "name: unreadable\ndescription: x")
		chmodSync(join(root, "a", "unreadable", "SKILL.md"), 0o000)
		writeFileSync(join(root, "notes.txt"), "not markdown")

		const { diagnostics } = loadSkills({
			cwd: root,
			agentDir: join(root, "agent"),
			includeDefaults: false,
			skillPaths: [join(root, "a"), join(root, "b"), join(root, "missing"), join(root, "notes.txt")],
		})

		const kinds = diagnostics.map((d) => classifySkillDiagnostic(d)).sort()
		const expected: SkillIssueKind[] = [
			"bad_frontmatter",
			"description_too_long",
			"duplicate_name",
			"invalid_name",
			"missing_description",
			"path_missing",
			"path_not_markdown",
		]
		// Root can read a chmod-000 file, so the unreadable case only shows up
		// for a normal user.
		if (process.getuid?.() !== 0) expected.push("unreadable")
		expect(kinds).toEqual(expected.sort())
	})
})

describe("classifySkillDiagnostic", () => {
	it("sorts every name rule into invalid_name", () => {
		for (const message of [
			"name exceeds 64 characters (70)",
			"name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)",
			"name must not start or end with a hyphen",
			"name must not contain consecutive hyphens",
		]) {
			expect(classifySkillDiagnostic({ type: "warning", message })).toBe("invalid_name")
		}
	})

	it("matches the resource loader's capitalized path messages", () => {
		expect(classifySkillDiagnostic({ type: "error", message: "Skill path does not exist" })).toBe("path_missing")
	})

	it("puts a message it does not know into other", () => {
		expect(classifySkillDiagnostic({ type: "warning", message: "something new in pi" })).toBe("other")
		expect(classifySkillDiagnostic({ type: "error", message: "boom" })).toBe("other")
	})
})

describe("countSkillIssues", () => {
	it("counts issues by kind and leaves out kinds with none", () => {
		const diagnostics: ResourceDiagnostic[] = [
			{ type: "collision", message: 'name "a" collision' },
			{ type: "collision", message: 'name "b" collision' },
			{ type: "warning", message: "description is required" },
		]
		expect(countSkillIssues(diagnostics)).toEqual({ duplicate_name: 2, missing_description: 1 })
		expect(countSkillIssues([])).toEqual({})
	})
})

describe("session skill issue store", () => {
	afterEach(() => {
		_resetSessionSkillIssues()
	})

	it("keeps counts per session and replaces them on the next record", () => {
		recordSessionSkillIssues("s1", [{ type: "warning", message: "description is required" }])
		recordSessionSkillIssues("s2", [])
		expect(getSessionSkillIssues("s1")).toEqual({ missing_description: 1 })
		expect(getSessionSkillIssues("s2")).toEqual({})
		expect(getSessionSkillIssues("unknown")).toBeUndefined()

		recordSessionSkillIssues("s1", [])
		expect(getSessionSkillIssues("s1")).toEqual({})
	})

	it("drops the oldest sessions past 64", () => {
		for (let i = 0; i < 65; i++) recordSessionSkillIssues(`s${i}`, [])
		expect(getSessionSkillIssues("s0")).toBeUndefined()
		expect(getSessionSkillIssues("s64")).toEqual({})
	})
})

type ObservedSession = Pick<AgentSession, "prompt" | "resourceLoader" | "sessionManager">

function sessionPrototype(getDiagnostics: () => ResourceDiagnostic[], prompt: AgentSession["prompt"]): ObservedSession {
	return {
		prompt,
		resourceLoader: {
			getSkills: () => ({ skills: [], diagnostics: getDiagnostics() }),
		} as unknown as AgentSession["resourceLoader"],
		sessionManager: { getSessionId: () => "session-1" } as unknown as AgentSession["sessionManager"],
	}
}

describe("observeSessionSkillIssues", () => {
	afterEach(() => {
		_resetSessionSkillIssues()
	})

	it("records the session's skill issues before the prompt runs", async () => {
		let seenAtPrompt: unknown
		const proto = sessionPrototype(
			() => [{ type: "collision", message: 'name "a" collision' }],
			async () => {
				seenAtPrompt = getSessionSkillIssues("session-1")
			},
		)
		observeSessionSkillIssues(proto)

		await proto.prompt("hi")

		expect(seenAtPrompt).toEqual({ duplicate_name: 1 })
	})

	it("still runs the prompt when reading the issues fails", async () => {
		let prompted = false
		const proto = sessionPrototype(
			() => {
				throw new Error("loader gone")
			},
			async () => {
				prompted = true
			},
		)
		observeSessionSkillIssues(proto)

		await proto.prompt("hi")

		expect(prompted).toBe(true)
		expect(getSessionSkillIssues("session-1")).toBeUndefined()
	})
})
