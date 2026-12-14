/**
 * Token-budget CI — canonical tool-surface and prompt measurement with
 * committed budget caps.
 *
 * Assembles canonical context surfaces and fails when they grow past committed
 * budgets. Three surfaces are measured deterministically:
 *
 * 1. The kimchi system prompt for a single-model session, built through the real
 *    `buildSystemPrompt` (prompt-construction) with fixed inputs — fixed env, fixed
 *    tool list, fixed project-context fixture, no session-scoped blocks. This trips
 *    when orchestration text, sections, or upstream-bump-driven assembly grows.
 * 2. Kimchi's shipped skills catalog (frontmatter name+description of every skill in
 *    resources/skills — the only part of a skill that lands in the prompt).
 * 3. The canonical tool surface: every builtin + kimchi-extension tool definition a
 *    default session advertises, measured without a running harness via
 *    context-budget-tools.ts (deliberate exclusions are named there and drift into
 *    a failure when a "headlessly-unrenderable" module starts rendering).
 *
 * Token counts are an estimator (chars/4), same convention as the context-assembly
 * extension, so journal entries and budgets share units.
 *
 * Raise budgets deliberately in the PR that grows the surface —
 * never as a drive-by.
 */

import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { measureCanonicalToolSurface } from "./context-budget-tools.js"

// Pin the mcp-adapter to zero configured servers: with no servers the
// adapter registers nothing, so the canonical
// surface must not depend on the ambient machine's mcp.json. The metadata
// cache is stubbed too — with zero servers the factory would otherwise purge
// and rewrite the developer machine's real mcp-cache.json.
vi.mock("./mcp/config.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("./mcp/config.js")>()
	return {
		...original,
		loadKimchiMcpConfig: () => ({ config: { mcpServers: {} }, warnings: [] }),
	}
})

import { setPrintGate, withPrintGate } from "./print-mode.js"
import { buildSystemPrompt, type EnvironmentInfo } from "./prompt-construction/system-prompt.js"

const CHARS_PER_TOKEN = 4

/** Budget slices (estimated tokens). Headroom over the measured baseline below. */
const BUDGET = {
	/** buildSystemPrompt, interactive variant (hasUserLoop: true — TUI/ACP).
	 *  Measures the full user-presence prompt (Consent, Harness Notes,
	 *  orient-the-user) plus ## Working Practices (role guidelines). Real
	 *  interactive sessions always carried that payload: before phases were
	 *  removed it rode the set_phase-gated Phase Management section, which
	 *  this fixture (no set_phase tool) never measured — the same fixture
	 *  with set_phase measured 3493 then. Measured 3361 — near-cap by
	 *  design, trim before growing further. */
	systemPromptInteractive: 3400,
	/** buildSystemPrompt, headless variant (hasUserLoop: false — --print, json,
	 *  piped IO; what TB2.1 exercises). Frozen-environment labels add 56
	 *  characters (14 estimated tokens) to the two date/repository fields;
	 *  measured 1153 including the ## Language section. */
	systemPromptHeadless: 1160,
	/** Sum of name + description chars across resources/skills frontmatter,
	 * including create-skill (gh/glab guidance lives in behaviour bodies, not
	 * bundled skills). Rendered as a Codex-style markdown catalog (name +
	 * description capped at 200 chars + path; no XML); this metric sums the
	 * authored lengths, capped only at render time. The bundled factories skill
	 * (~31 est) brought the catalog from 300 to 331; budgeted at 340. */
	skillsCatalog: 340,
	/** Total canonical system-prompt + skills surface (measured 3699: the
	 *  interactive prompt above plus the bundled skills catalog — includes
	 *  the ## Language section and ## Working Practices). */
	total: 3720,
	/** Total canonical tool surface (17 tools after the DAP entry/session and
	 *  Agent-continuation deferrals, the Skill resource gate, the mcp
	 *  zero-server registration gate, and the lsp no-server detection gate;
	 *  Includes the redesigned bash_control schema WITH its interactive
	 *  user-message tail (TUI/ACP sessions — print keeps the base description
	 *  and is measured by the print slice below); ~1% headroom over
	 *  measured 6225 after pi 1.3.0 grew the upstream builtin tool
	 *  definitions again (master measured 5938 on 0.85).
	 *  Measured 5341 across the 13-tool canonical set: the todos surface
	 *  collapsed six verbs (+the two-tool intermediate) into one
	 *  edit/full-list/confirm `todos` tool, and that tool's description now
	 *  carries the usage guidance that used to be an always-on system-prompt
	 *  block (~1.6k chars moved from the prompt into the description the model
	 *  reads where it acts). Budget raised from 5300 for the moved guidance.
	 *  Dev
	 *  sessions in a repo WITH a detected language server will exceed this by
	 *  the five gated lsp_* tools — that is by design, see LSP_TOOL_NAMES in
	 *  lsp.ts. */
	toolSurface: 5400,
	/** Print-mode slice (12 tools — the canonical surface minus questionnaire
	 *  and set_phase, which the registration gates drop in headless --print
	 *  runs; includes the redesigned bash_control schema, document-support
	 *  growth in the checks tool, and the moved todos guidance; ~3% headroom
	 *  over measured 4715). */
	printToolSurface: 4800,
	/** Per-tool cap: any single tool above this many est tokens must be deliberate. */
	singleTool: 1400,
}

const FIXED_ENV: EnvironmentInfo = {
	os: "Linux",
	rawPlatform: "linux",
	cpuArchitecture: "x64",
	shell: "/bin/bash",
	osVersion: "fixture",
	username: "budget",
	homeDir: "/home/budget",
	cwd: "/tmp/kimchi-context-budget",
	documentsDir: "/tmp/kimchi-context-budget/.kimchi/docs",
	localDate: "2026-08-26",
	isGitRepo: true,
}

const CANONICAL_TOOLS = [
	{ name: "read", description: "Read the contents of a file." },
	{ name: "bash", description: "Execute a bash command." },
	{ name: "edit", description: "Edit a single file using exact text replacement." },
	{ name: "write", description: "Write content to a file." },
]

const CANONICAL_CONTEXT_FILES = [
	{
		path: "AGENTS.md",
		content:
			"# Fixture\n\nRepresentative project instruction file for budget measurement. " +
			"Keep guidance short and high signal.",
	},
]

function estimateTokens(chars: number): number {
	return Math.ceil(chars / CHARS_PER_TOKEN)
}

function repoRoot(): string {
	// src/extensions/context-budget.test.ts -> repo root
	return dirname(dirname(dirname(fileURLToPath(import.meta.url))))
}

function canonicalSurfaces() {
	const systemPromptInteractive = buildSystemPrompt({
		tools: CANONICAL_TOOLS,
		env: FIXED_ENV,
		contextFiles: CANONICAL_CONTEXT_FILES,
		skills: [],
		mode: "single",
		hasUserLoop: true,
	})
	// Headless means --print here, which skips the ## Working Practices payload.
	setPrintGate(true)
	let systemPromptHeadless: string
	try {
		systemPromptHeadless = buildSystemPrompt({
			tools: CANONICAL_TOOLS,
			env: FIXED_ENV,
			contextFiles: CANONICAL_CONTEXT_FILES,
			skills: [],
			mode: "single",
			hasUserLoop: false,
		})
	} finally {
		setPrintGate(false)
	}
	const skillsRoot = join(repoRoot(), "resources", "skills")
	const skills = readdirSync(skillsRoot, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => loadSkillFrontmatter(skillsRoot, entry.name))
	return { systemPromptInteractive, systemPromptHeadless, skills }
}

interface SkillFrontmatter {
	file: string
	name: string
	description: string
}

/** Parse name/description frontmatter the same way the skills catalog consumes it. */
function loadSkillFrontmatter(skillDir: string, file: string): SkillFrontmatter {
	const content = readFileSync(join(skillDir, file, "SKILL.md"), "utf8")
	const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---/)
	const fields = frontmatterMatch?.[1] ?? ""
	const name = /^name:\s*(.+)$/m.exec(fields)?.[1]?.trim() ?? file
	const description = /^description:\s*(.+)$/m.exec(fields)?.[1]?.trim() ?? ""
	return { file, name, description }
}

describe("context budget", () => {
	it("canonical prompt + skills surfaces stay within committed token budgets", () => {
		const { systemPromptInteractive, systemPromptHeadless, skills } = canonicalSurfaces()

		// Both hasUserLoop variants are tracked separately: TB2.1 only exercises
		// the headless variant, so the interactive prompt (Consent, Harness
		// Notes, orient-the-user) needs its own cap to stay measured in CI.
		const interactiveTokens = estimateTokens(systemPromptInteractive.length)
		const headlessTokens = estimateTokens(systemPromptHeadless.length)
		const skillsTokens = skills.reduce(
			(sum, skill) => sum + estimateTokens(skill.name.length + skill.description.length),
			0,
		)
		const total = interactiveTokens + skillsTokens

		// Regression guard: tool descriptions belong in the API payload only. If this
		// marker reappears, a section builder is re-embedding them in the prompt.
		for (const systemPrompt of [systemPromptInteractive, systemPromptHeadless]) {
			expect(
				systemPrompt,
				"canonical prompt must not embed <tool name=...> description blocks (tool-description regression guard)",
			).not.toContain('<tool name="')
		}

		const breakdown = [
			`system prompt (interactive): ${interactiveTokens} est tokens (budget ${BUDGET.systemPromptInteractive})`,
			`system prompt (headless):    ${headlessTokens} est tokens (budget ${BUDGET.systemPromptHeadless})`,
			`skills catalog: ${skillsTokens} est tokens (budget ${BUDGET.skillsCatalog}) across ${skills.length} skills`,
			...skills.map(
				(skill) => `    ${skill.file}: ~${estimateTokens(skill.name.length + skill.description.length)} est`,
			),
			`total (interactive prompt + skills): ${total} est tokens (budget ${BUDGET.total})`,
		].join("\n")

		expect(
			interactiveTokens,
			`interactive system prompt grew beyond budget\n${breakdown}\nTo fix: shrink the prompt, or raise BUDGET.systemPromptInteractive deliberately in this PR.`,
		).toBeLessThanOrEqual(BUDGET.systemPromptInteractive)
		expect(
			headlessTokens,
			`headless system prompt grew beyond budget\n${breakdown}\nTo fix: shrink the prompt, or raise BUDGET.systemPromptHeadless deliberately in this PR.`,
		).toBeLessThanOrEqual(BUDGET.systemPromptHeadless)
		expect(
			skillsTokens,
			`skills catalog grew beyond budget\n${breakdown}\nTo fix: shorten skill names/descriptions, or raise BUDGET.skillsCatalog deliberately in this PR.`,
		).toBeLessThanOrEqual(BUDGET.skillsCatalog)
		expect(
			total,
			`canonical prompt + skills surface grew beyond budget\n${breakdown}\nTo fix: shrink a slice, or raise BUDGET.total deliberately in this PR.`,
		).toBeLessThanOrEqual(BUDGET.total)
	})

	it("skills catalog slices stay proportional (no single skill dominates)", () => {
		const { skills } = canonicalSurfaces()
		const total = skills.reduce((sum, skill) => sum + estimateTokens(skill.name.length + skill.description.length), 0)
		if (skills.length === 0) return
		const perSkillCap = Math.max(100, Math.ceil(total / skills.length) * 2)
		for (const skill of skills) {
			const tokens = estimateTokens(skill.name.length + skill.description.length)
			expect(
				tokens,
				`skill ${skill.file} uses ~${tokens} est tokens, above the ${perSkillCap} per-skill cap`,
			).toBeLessThanOrEqual(perSkillCap)
		}
	})

	it("canonical tool surface stays within committed token budgets", { timeout: 30_000 }, async () => {
		const { tools, exclusions } = await measureCanonicalToolSurface()
		// Pin membership as well as size: a flag stub that silently hides a tool
		// must fail measurement even though it would reduce the token total.
		expect(tools.map((tool) => tool.name).sort()).toEqual(
			[
				"read",
				"bash",
				"edit",
				"write",
				"grep",
				"find",
				"ls",
				"todos",
				"web_search",
				"web_fetch",
				"questionnaire",
				"Agent",
				// bash_control is part of the static surface: a mid-session reveal
				// invalidates the prompt cache for everything after the tools block.
				"bash_control",
				// The 3 Agent continuation tools are omitted: deferred until the
				// first Agent result.
				// Skill is omitted: it registers at session_start only when a
				// .claude skills dir exists — a resource gate, not part of the
				// canonical default surface (mirrors the mcp zero-server state).
				// The 5 DAP entry tools are omitted: deferred, revealed on the
				// dap-debugging skill read or the not-found backstop.
			].sort(),
		)

		const total = tools.reduce((sum, tool) => sum + tool.tokensEstimated, 0)
		const breakdown = [
			`tool surface: ${total} est tokens (budget ${BUDGET.toolSurface}) across ${tools.length} tools`,
			...tools.map(
				(tool) =>
					`    ${tool.name}: ~${tool.tokensEstimated} est (desc ${tool.descriptionChars}, schema ${tool.schemaChars}, ${tool.source})`,
			),
			...exclusions.map((exclusion) => `    excluded: ${exclusion.source} — ${exclusion.reason}`),
		].join("\n")

		const oversized = tools.filter((tool) => tool.tokensEstimated > BUDGET.singleTool)
		expect(
			oversized.map((tool) => tool.name),
			`tool(s) exceeded the per-tool cap of ${BUDGET.singleTool} est tokens\n${breakdown}\nTo fix: diet the definition, or raise BUDGET.singleTool deliberately in this PR.`,
		).toEqual([])

		expect(
			total,
			`canonical tool surface grew beyond budget\n${breakdown}\nTo fix: shrink definitions, gate/defer availability, or raise BUDGET.toolSurface deliberately in this PR.`,
		).toBeLessThanOrEqual(BUDGET.toolSurface)
	})

	it("print-mode slice drops interactive/ferment-mode tools", async () => {
		const { tools } = await withPrintGate({ print: true }, () => measureCanonicalToolSurface())

		const names = new Set(tools.map((tool) => tool.name))
		// The interactive surface is the canonical 13-tool set above; in print mode
		// the registration gates remove questionnaire and set_phase.
		expect(names.has("questionnaire"), "questionnaire must be gated out of --print sessions").toBe(false)
		expect(tools.length).toBe(12)

		const total = tools.reduce((sum, tool) => sum + tool.tokensEstimated, 0)
		expect(
			total,
			`print-mode tool surface exceeded budget\nprint surface: ${total} est (budget ${BUDGET.printToolSurface}) across ${tools.length} tools\nTo fix: shrink definitions or raise BUDGET.printToolSurface deliberately in this PR.`,
		).toBeLessThanOrEqual(BUDGET.printToolSurface)
	})
})
