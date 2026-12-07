/**
 * `requires-resource:` frontmatter gating for bundled skills: a skill that
 * declares one is advertised only while that resource toggle is enabled.
 * `skills.pptx` is enabled by default, so gating off needs an explicit
 * settings override — which is also how a user turns the skill off.
 */

import { lstatSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { resolveSkillPathsForDiscovery, resolveSkillRoots } from "./resolve-skill-roots.js"

let agentDir: string
let oldAgentDir: string | undefined

beforeEach(() => {
	// Pin the resource-settings path to an empty dir so the gating-under-test
	// sees toggle defaults rather than the developer's live settings.json.
	agentDir = mkdtempSync(join(tmpdir(), "kimchi-requires-resource-agent-"))
	oldAgentDir = process.env.KIMCHI_CODING_AGENT_DIR
	process.env.KIMCHI_CODING_AGENT_DIR = agentDir
})

afterEach(() => {
	if (oldAgentDir === undefined) delete process.env.KIMCHI_CODING_AGENT_DIR
	else process.env.KIMCHI_CODING_AGENT_DIR = oldAgentDir
})

function makeBundledDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "kimchi-bundled-skills-test-"))
	mkdirSync(join(dir, "ungated"))
	writeFileSync(join(dir, "ungated", "SKILL.md"), "---\nname: ungated\ndescription: always on\n---\n# U\n")
	mkdirSync(join(dir, "gated"))
	writeFileSync(
		join(dir, "gated", "SKILL.md"),
		"---\nname: gated\ndescription: behind skills.pptx\nrequires-resource: skills.pptx\n---\n# G\n",
	)
	return dir
}

describe("requires-resource bundled skill gating", () => {
	it("includes a requires-resource skill while its toggle is on (skills.pptx defaults on)", () => {
		const roots = resolveSkillRoots({ cwd: "/nonexistent-cwd", bundledDir: makeBundledDir() })
		const bundled = roots.find((root) => root.kind === "bundled")
		expect(bundled?.dir).toBeDefined()
		expect(readdirSync(bundled?.dir ?? "").sort()).toEqual(["gated", "ungated"])
	})

	it("excludes a requires-resource skill when its toggle is disabled in settings", () => {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ resources: { "skills.pptx": false } }))
		const roots = resolveSkillRoots({ cwd: "/nonexistent-cwd", bundledDir: makeBundledDir() })
		const bundled = roots.find((root) => root.kind === "bundled")
		expect(bundled?.dir).toBeDefined()
		expect(readdirSync(bundled?.dir ?? "").sort()).toEqual(["ungated"])
	})

	it("discovers resource-enabled survivors from their original directories", () => {
		const bundledDir = makeBundledDir()
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ resources: { "skills.pptx": false } }))
		const options = { homeDir: agentDir, bundledDir, configPaths: [] }

		const first = resolveSkillPathsForDiscovery("/nonexistent-cwd", options)
		const second = resolveSkillPathsForDiscovery("/nonexistent-cwd", options)

		expect(first).toEqual([join(bundledDir, "ungated")])
		expect(second).toEqual([join(bundledDir, "ungated")])
	})

	it("toggle flips reuse the cached visible dir instead of making new temp copies", () => {
		const bundledDir = makeBundledDir()
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ resources: { "skills.pptx": false } }))
		const first = resolveSkillRoots({ cwd: "/nonexistent-cwd", bundledDir }).find((r) => r.kind === "bundled")
		expect(readdirSync(first?.dir ?? "").sort()).toEqual(["ungated"])

		// Same visibility set again: the cached temp dir is reused (no second copy).
		const again = resolveSkillRoots({ cwd: "/nonexistent-cwd", bundledDir }).find((r) => r.kind === "bundled")
		expect(again?.dir).toBe(first?.dir)

		// Back to fully visible: the bundled dir itself is used again (no temp).
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({}))
		const on = resolveSkillRoots({ cwd: "/nonexistent-cwd", bundledDir }).find((r) => r.kind === "bundled")
		expect(on?.dir).toBe(bundledDir)
	})

	it("links filtered bundled skills without copying skill contents to tmpdir", () => {
		const bundledDir = makeBundledDir()
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ resources: { "skills.pptx": false } }))
		const filtered = resolveSkillRoots({ cwd: "/nonexistent-cwd", bundledDir }).find((r) => r.kind === "bundled")
		expect(filtered?.dir).toBeDefined()
		const dir = filtered?.dir ?? ""
		expect(dir).not.toBe(bundledDir)
		expect(lstatSync(join(dir, "ungated")).isSymbolicLink()).toBe(true)
		const { skills } = loadSkillsFromDir({ dir, source: dir })
		expect(skills.map((s) => s.name)).toEqual(["ungated"])
	})
})
