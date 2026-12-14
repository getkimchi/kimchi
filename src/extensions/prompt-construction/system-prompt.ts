/**
 * Generic system prompt assembler.
 *
 * Mode-aware: drives intro selection, tool filtering, and which mode-specific
 * instruction payload to embed (subagent / single-model).
 */

import type { Skill, ToolInfo } from "@earendil-works/pi-coding-agent"
import { getVersion } from "../../utils.js"

import { escapeClosingMarker } from "../steer-marker.js"
import type { ContextFile } from "./context-files.js"
import { renderSystemPromptBlocks, type SuppressibleSection } from "./system-prompt-blocks.js"

export interface EnvironmentInfo {
	os: string
	rawPlatform: string
	cpuArchitecture: string
	shell: string
	osVersion: string
	username: string
	homeDir: string
	cwd: string
	documentsDir: string
	localDate: string
	isGitRepo: boolean
	gitBranch?: string
	gitRemote?: string
}

type PromptTool = Pick<ToolInfo, "name" | "description" | "promptGuidelines">

export type PromptMode = "subagent" | "single"

export interface SystemPromptBuildOptions {
	tools: readonly PromptTool[]
	env: EnvironmentInfo
	contextFiles?: readonly ContextFile[]
	skills?: readonly Skill[]
	/** Context window (tokens) of the effective model — scales the skills
	 *  catalog budget (~1% of the window). Omitted in tests/SDK sessions. */
	contextWindow?: number
	mode: PromptMode
	/** Session ID for the active pi-mono session. Used to scope extension prompt blocks
	 *  to this session so an in-process subagent's blocks don't leak into the parent's
	 *  prompt and vice versa. Omit only in unit tests or before any session has started. */
	sessionId?: string
	/** Whether a human is reachable in this session (interactive TUI, ACP-with-IDE).
	 *  When false (headless / print / scripted harnesses), user-presence-only sections
	 *  (Consent, Harness Notes, Documents, the orient-the-user ritual) are replaced by
	 *  a short autonomous-session note. Default: true. */
	hasUserLoop?: boolean
	/** Pinned reply language from the `language` config key (already validated
	 *  by normalizeLanguageSetting). When set, the Language section becomes a
	 *  hard rule ("always answer in X") instead of "mirror the user". Unset =
	 *  adaptive. */
	language?: string
	/** Replacement prompt from `--system-prompt` or `SYSTEM.md`. When set it
	 *  stands in for Kimchi's own identity, guideline and behaviour text; tools,
	 *  extension blocks, skills, environment and project context stay. */
	customPrompt?: string
}

export const DELEGATION_TOOL_NAMES = new Set(["Agent", "resume_subagent", "get_subagent_result", "steer_subagent"])

export function buildSystemPrompt(options: SystemPromptBuildOptions): string {
	const { tools, env, contextFiles, skills, mode, sessionId } = options

	const effectiveTools = mode === "subagent" ? tools.filter((t) => !DELEGATION_TOOL_NAMES.has(t.name)) : tools

	const environmentSection = formatEnvironmentSection(env)
	const projectContext = formatProjectContext(contextFiles)

	const hasUserLoop = options.hasUserLoop ?? true

	const blocks = sessionId ? renderSystemPromptBlocks(sessionId, { mode }) : []
	const suppressed = new Set<SuppressibleSection>()
	for (const block of blocks) {
		for (const section of block.suppress) suppressed.add(section)
	}

	return buildPrompt({
		mode,
		toolNames: new Set(effectiveTools.map((tool) => tool.name)),
		toolGuidelinesSection: formatToolGuidelinesSection(effectiveTools),
		environmentSection,
		projectContext,
		skillsSection: formatSkillsSection(skills, effectiveTools, options.contextWindow),
		systemPromptBlocks: blocks.map((block) => block.content).join("\n\n"),
		suppressed,
		hasUserLoop,
		language: options.language,
		customPrompt: options.customPrompt,
	})
}

// ---------------------------------------------------------------------------
// Unified Template Builder
// ---------------------------------------------------------------------------

interface PromptParts {
	mode: PromptMode
	toolNames: ReadonlySet<string>
	toolGuidelinesSection: string
	environmentSection: string
	projectContext: string
	skillsSection: string
	systemPromptBlocks: string
	suppressed: ReadonlySet<SuppressibleSection>
	hasUserLoop: boolean
	language?: string
	customPrompt?: string
}

const BASE_GOAL =
	"Help users with software engineering tasks using only your available tools — never guess or invent tool names."

/**
 * Product self-knowledge in the base intro. Models have no training
 * knowledge of Kimchi — the name collides with an unrelated IBM product —
 * so without this a cautious model can conclude "Kimchi Studio" is
 * user-invented and refuse to answer under the Factual Accuracy rules,
 * even with web tools available. Stating that Kimchi + Kimchi Studio are
 * real CAST AI products, with the running version and a docs-verification
 * rule, makes every routed model able to answer self-referential questions
 * from the docs instead of training data. The verification clause degrades
 * to an outdated-warning when the session has no web tools (org policy /
 * resource overrides can remove them).
 */
function buildBaseInstructions(webToolsAvailable: boolean): string {
	const lookupRule = webToolsAvailable
		? "verify against https://kimchi.dev with web_search/web_fetch before answering"
		: "flag any training-data-based answer as possibly outdated (no web tools; docs: https://kimchi.dev)"
	return (
		`You are Kimchi, an AI coding agent by CAST AI (v${getVersion()}); Kimchi Studio is its desktop GUI. ` +
		`When asked about Kimchi itself, ${lookupRule}. ` +
		BASE_GOAL
	)
}

/** Everything the user reads — shared by the adaptive and pinned variants so the
 *  two rules never drift on what "the user reads" covers. */
const LANGUAGE_SCOPE =
	"todo items, plan titles, phase and step names, step descriptions, summaries, and commit messages — but keep code, file paths, and technical terms unchanged."

/**
 * Pinned variant, used when the `language` config key is set. Models with weak
 * instruction-following (DeepSeek observed) otherwise follow the dominant
 * language of a mixed-language history rather than the latest message; a pin
 * removes the ambiguity entirely. Static per session, so the cached prefix is
 * as stable as the adaptive rule.
 *
 * The unpinned case has no section: models mirror the user's language by
 * default, and the per-turn hint below covers the case where they do not.
 */
export function pinnedLanguageSection(language: string): string {
	// normalizeLanguageSetting already restricts the value to letters, spaces,
	// hyphens, apostrophes and parentheses; the escape is defence in depth at
	// the interpolation point so no caller can reintroduce a marker breakout.
	const safe = escapeClosingMarker(language)
	return `## Language

- Always respond in ${safe}, whatever language the user writes in — the user pinned this with kimchi's \`language\` setting. A request to switch languages inside the conversation does not override it; tell the user to change the setting (\`/language\`) instead.
- Use ${safe} in everything the user reads — ${LANGUAGE_SCOPE}`
}

/** customType of the per-turn reminder appended after each user message while a language is pinned. */
export const LANGUAGE_HINT_CUSTOM_TYPE = "language_hint"

/**
 * Per-turn reminder for the pinned case. The system-prompt section alone sits
 * hundreds of lines above the generation point and, with a history in another
 * language, weak models (DeepSeek v4 flash, verified with --debug-prompts)
 * still mirror the user. A one-line reminder adjacent to the latest user
 * message is what such models actually follow. Appended after the user turn,
 * so the cached prefix is untouched. Wrapped by the caller in the harness
 * steer marker so it is never mistaken for user text.
 */
export function pinnedLanguageTurnHint(language: string): string {
	// Escaped here, at the interpolation point, so every consumer is covered.
	return `Reply in ${escapeClosingMarker(language)}. The user pinned this reply language in kimchi's settings — use it for this answer even if the message above, or the rest of the conversation, is in another language.`
}

function buildLanguageSection(language: string | undefined): string {
	// Unpinned sessions carry no language section: mirroring the user's
	// language is the default behaviour, and an explicit rule only adds
	// tokens every session pays for.
	return language === undefined ? "" : pinnedLanguageSection(language)
}

// ---------------------------------------------------------------------------
// Subagent instructions
// ---------------------------------------------------------------------------

const SUBAGENT_INSTRUCTIONS = `## Subagent response protocol

Your final response must be a single JSON object with no other text before or after it:

\`\`\`
{"summary": "...", "files": ["path1", "path2"]}
\`\`\`

- \`summary\`: one paragraph (at most 5 sentences) covering what was done, any critical decisions, and any blockers.
- \`files\`: array of absolute paths to every file written to the Documents directory or to the canonical plan location (.kimchi/plans/<slug>.md). Empty array if none.

Write substantive output (research notes, findings, verification reports) to files in the Documents directory, and final plans/specs to the canonical plan location (.kimchi/plans/<slug>.md) — never inline in the summary. Do NOT add any text before or after the JSON. Do NOT wrap it in a markdown code fence.`

// ---------------------------------------------------------------------------
// Kimchi's own prompt sections
//
// Every section below is either a runtime requirement (identity, consent,
// autonomy, language pinning, the subagent reply contract) or targets a
// failure mode measured in the benchmark analyses — see
// .kimchi/plans/minimal-system-prompt.md. Nothing else earns its place: a
// longer prompt costs rounds on the tasks that already pass, and the text
// is identical in every mode so what the benchmarks measure is what a user
// session gets.
// ---------------------------------------------------------------------------

/** How to do the work. */
export const DOING_THE_TASK_SECTION = `## Doing the task

- Before changing anything, read the relevant code and find the task's own success criteria: its tests, any evaluation script, and the exact inputs, outputs, formats and thresholds it states.
- Follow the project's conventions and prefer the libraries it already uses. Installing what you need to build or run the tests is fine.
- Finish the whole task. Do not leave stubs, placeholders or unfinished proofs. If part of it is blocked, finish everything else and say exactly what is left and why.
- If an approach is not converging, change strategy instead of repeating it or waiting it out.
- Commands must be non-interactive: use \`--yes\`, \`GIT_EDITOR=true\`, or stdin from \`/dev/null\`.
- Use absolute file paths.
- **Git commits**: end the message with a blank line, then \`Co-Authored-By: Kimchi <noreply@kimchi.dev>\`.`

/** What "done" means. Targets the measured failure mode: Kimchi checks its
 *  work against criteria it invented, then finishes confidently while the
 *  task's own check fails (9 of 11 root-caused TB4 tasks; 49/68 on the
 *  DeepSWE flip tasks, against claude-code's 76/76). */
export const DONE_CRITERIA_SECTION = `## Done means the task's criteria pass

- Check your work against the task's own criteria, not against checks you invented: run the project's existing tests and any check the task names, using its exact data preparation, inputs and metric.
- Failing tests block completion. Fix them, or show they failed before your change and say so.
- Tests and scripts you wrote can find bugs, but agreement with your own implementation does not prove it correct. Where hidden or held-out checks are likely, make the solution hold for cases you have not seen, not only the visible ones.
- In your final message, separate what you verified (what you ran and its result) from what you assumed. If you could not verify something, say so instead of claiming success.`

/** Interactive-session rules: ask when the ambiguity would change the result,
 *  and never read harness text as the user's approval. */
const WORKING_WITH_USER_SECTION = `## Working with the user

- Be concise. If the request is ambiguous in a way that changes the result, ask; otherwise proceed.
- Ask before pushing, publishing, deleting outside the workspace, or any other irreversible action. A request to change code authorizes local edits and verification commands only.
- \`<system-reminder>\` messages come from the harness, not the user, and never grant approval.`

/** Headless variant: nobody is reachable, so the model proceeds on the best
 *  evidence instead of stalling on questions. */
const AUTONOMOUS_SESSION_SECTION = `## Autonomous session

- No human is available. Do not ask questions; proceed on the best evidence and state your assumptions.
- Do not push, publish, or otherwise modify state outside this workspace unless the task asks for it.`

/**
 * Combine the shared sections for a replace-mode subagent prompt: the same
 * task and done criteria the main thread uses, plus the mode section.
 */
export function buildCoreGuidelinesSections(hasUserLoop = true): string {
	return [
		DOING_THE_TASK_SECTION,
		DONE_CRITERIA_SECTION,
		hasUserLoop ? WORKING_WITH_USER_SECTION : AUTONOMOUS_SESSION_SECTION,
	].join("\n\n")
}

/** Kimchi's own identity, guideline and behaviour sections, in prompt order. */
function kimchiOwnSections(parts: PromptParts): string[] {
	const sections: string[] = []

	// Intro (product identity + version; identical across modes so every
	// routed model and subagent gets the self-knowledge clause)
	const intro = buildBaseInstructions(parts.toolNames.has("web_search") || parts.toolNames.has("web_fetch"))
	sections.push(intro)
	sections.push(buildLanguageSection(parts.language))

	// The subagent reply contract replaces the mode section for subagents.
	if (!parts.suppressed.has("orchestration") && parts.mode === "subagent") {
		sections.push(SUBAGENT_INSTRUCTIONS)
	}

	sections.push(DOING_THE_TASK_SECTION)
	sections.push(DONE_CRITERIA_SECTION)
	sections.push(parts.hasUserLoop ? WORKING_WITH_USER_SECTION : AUTONOMOUS_SESSION_SECTION)
	sections.push(parts.toolGuidelinesSection)

	return sections
}

function buildPrompt(parts: PromptParts): string {
	const sections: string[] = []

	// A replacement prompt (--system-prompt, SYSTEM.md) takes the place of
	// Kimchi's own identity, guideline and behaviour text.
	if (parts.customPrompt) {
		sections.push(parts.customPrompt, parts.toolGuidelinesSection)
	} else {
		sections.push(...kimchiOwnSections(parts))
	}

	if (parts.systemPromptBlocks) {
		sections.push(parts.systemPromptBlocks)
	}

	if (!parts.suppressed.has("skills") && parts.skillsSection) {
		sections.push(parts.skillsSection)
	}

	sections.push(parts.environmentSection)

	if (!parts.suppressed.has("project-context") && parts.projectContext) {
		sections.push(parts.projectContext)
	}

	return sections.filter((s) => s.length > 0).join("\n\n")
}

// ---------------------------------------------------------------------------
// Section formatters
// ---------------------------------------------------------------------------

/** Pi-shipped tools whose `promptGuidelines` kimchi deliberately does not
 *  render. Each was reviewed in the 2026-11 curation pass:
 *  - read duplicates the Tool Selection rule (not cat/head/tail/sed -n);
 *  - write duplicates the build role guideline (new files / full rewrites);
 *  - edit's four bullets duplicate the edit tool's own schema description
 *    (exact match, original-file matching, no overlapping/nested edits,
 *    merge nearby, keep oldText small) nearly verbatim;
 *  - bash contradicts the implementation: kimchi's background bash never
 *    injects the PI_* session/model env vars the guideline advertises;
 *  - codemode's recommends codemode for batching independent calls, which
 *    kimchi deliberately routes to direct parallel calls (one round either
 *    way); the Tool Selection line carries kimchi's codemode rule instead;
 *  - powershell repeats bash's PI_* bullet and follows the same curation;
 *    grep/find/ls/tool_search register none today. A snapshot of the real pi
 *    definitions makes any future addition a review decision, not silent.
 *  The filter is by tool name, not by who registered the guideline: one added
 *  to a tool with any of these names (including kimchi's re-registrations of
 *  pi's builtins) is dropped too. Guidelines on every other tool — today only
 *  kimchi's own, e.g. ferment-v2's update_ferment_v2 — still render. */
const PI_GUIDELINE_TOOL_NAMES = new Set([
	"read",
	"bash",
	"powershell",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
	"codemode",
	"tool_search",
])

function formatToolGuidelinesSection(tools: readonly PromptTool[]): string {
	const guidelines = new Set<string>()
	for (const tool of tools) {
		if (PI_GUIDELINE_TOOL_NAMES.has(tool.name)) continue
		for (const guideline of tool.promptGuidelines ?? []) {
			const trimmed = guideline.trim()
			if (trimmed) guidelines.add(trimmed)
		}
	}
	if (guidelines.size === 0) return ""
	return `## Tool Guidelines\n\n${[...guidelines].map((guideline) => `- ${guideline}`).join("\n")}`
}

/** Remove userinfo from remotes; ambiguous credential-bearing values fail closed. */
export function sanitizeGitRemote(remote: string): string {
	const hierarchical = remote.replace(/^([a-z][a-z0-9+.-]*:\/\/*)[^\s/]*@/i, "$1")
	if (hierarchical !== remote) return hierarchical
	const schemeRelative = remote.replace(/^\/*[^\s/]*@/, "")
	if (schemeRelative !== remote) return schemeRelative
	const scp = remote.replace(/^[^/\s]+@/, "")
	if (scp !== remote) return scp
	return remote.includes("@") ? "(redacted)" : remote
}

export function formatEnvironmentSection(env: EnvironmentInfo): string {
	const shellFamily = inferShellFamily(env)
	const lines = [
		"## Environment",
		"",
		`- OS: ${env.os}`,
		`- OS version: ${env.osVersion}`,
		`- Platform: ${env.rawPlatform}`,
		`- CPU architecture: ${env.cpuArchitecture}`,
		`- Shell: ${env.shell}`,
		`- Shell family: ${shellFamily}`,
		`- Username: ${env.username}`,
		`- Home directory: "${env.homeDir}"`,
		`- Working directory: "${env.cwd}"`,
		`- Documents directory: "${env.documentsDir}"`,
		`- Current date (recorded at session start): ${env.localDate}`,
		`- Git repository (recorded at session start): ${env.isGitRepo ? "yes" : "no"}`,
	]
	if (env.gitBranch !== undefined) lines.push(`- Git branch (recorded at session start): ${env.gitBranch}`)
	if (env.gitRemote !== undefined) {
		lines.push(`- Git remote (recorded at session start): ${sanitizeGitRemote(env.gitRemote)}`)
	}
	return lines.join("\n")
}

export function formatEnvironmentUpdate(env: EnvironmentInfo): string {
	const lines = [
		"Environment update (session-start values are recorded in the system prompt):",
		`- Current date: ${env.localDate}`,
		`- Working directory: ${env.cwd}`,
		`- Git repository: ${env.isGitRepo ? "yes" : "no"}`,
	]
	if (env.isGitRepo) {
		lines.push(`- Git branch: ${env.gitBranch ?? "(detached HEAD)"}`)
		lines.push(`- Git remote: ${env.gitRemote === undefined ? "(not configured)" : sanitizeGitRemote(env.gitRemote)}`)
	}
	return lines.join("\n")
}

function inferShellFamily(env: EnvironmentInfo): string {
	const shell = env.shell.toLowerCase()
	const platform = env.rawPlatform.toLowerCase()
	if (shell.includes("powershell") || shell.includes("pwsh")) return "powershell"
	if (/(^|[/\\])cmd(\.exe)?$/.test(shell)) return "cmd"
	if (shell.includes("bash") || shell.includes("zsh") || shell.includes("fish") || /(^|[/\\])sh$/.test(shell)) {
		return platform === "win32" ? "posix-on-windows" : "posix"
	}
	return platform === "win32" ? "windows-unknown" : "posix-unknown"
}

function shiftHeadings(text: string): string {
	return text.replace(/^(#{1,5}) /gm, "##$1 ")
}

function formatProjectContext(contextFiles?: readonly ContextFile[]): string {
	if (!contextFiles || contextFiles.length === 0) return ""
	const combined = contextFiles.map((f) => shiftHeadings(f.content)).join("\n\n")
	return `## Project Guidelines\n\n${combined}`
}

/** Cap on a skill's rendered description — the catalog carries routing info
 *  only, so a long authored description is truncated at a word boundary. 200
 *  chars (the pre-#1288 value, in line with the ~250-char discovery-listing
 *  convention other harnesses use) keeps the model able to recognize a match
 *  without dragging the skill body into the prompt — and lets more entries
 *  fit the budget with their descriptions intact. */
const SKILL_DESCRIPTION_MAX_CHARS = 200

/** Block-level floor for the whole catalog. The live budget scales with the
 *  model's context window (~1% expressed in chars, see skillsBlockBudget) —
 *  this constant is the floor so sessions without model info keep a bounded
 *  catalog. */
const SKILLS_BLOCK_MAX_CHARS = 5_000

/** Catalog budget as ~1% of the model's context window under the repo's
 *  chars-per-token estimator (4 chars/token), floored at the historical
 *  5,000 chars. Matches the discovery-listing budget convention used by
 *  other harnesses (claude-code budgets ~1% of the window). */
function skillsBlockBudget(contextWindow?: number): number {
	if (contextWindow === undefined) return SKILLS_BLOCK_MAX_CHARS
	return Math.max(SKILLS_BLOCK_MAX_CHARS, Math.floor(contextWindow / 25))
}

/** Truncate at a word boundary so the remaining routing vocabulary stays
 *  readable; descriptions above the cap end with an ellipsis. Whitespace is
 *  collapsed first so a multi-line description stays on one bullet. */
function truncateDescription(description: string, max: number): string {
	const trimmed = description.replace(/\s+/g, " ").trim()
	if (trimmed.length <= max) return trimmed
	const slice = trimmed.slice(0, max)
	const lastSpace = slice.lastIndexOf(" ")
	const cut = lastSpace > max * 0.6 ? lastSpace : max
	return `${slice.slice(0, cut).trimEnd()}…`
}

/** Render the model-visible skill catalog. The load path depends on session
 *  wiring: the skill_view-routed catalog when the tool is registered (the
 *  cli.ts wiring point always pairs this extension with skills-manager), and
 *  a read-tool catalog otherwise — sessions built without the skills-manager
 *  extension (tests, SDK entry points) still get a usable instruction instead
 *  of a pointer to an unregistered tool. Both variants render as markdown. */
function formatSkillsSection(
	skills: readonly Skill[] | undefined,
	tools: readonly PromptTool[],
	contextWindow?: number,
): string {
	if (!skills || skills.length === 0) return ""
	return formatSkills(skills, tools.some((t) => t.name === "skill_view") ? "skill_view" : "read", contextWindow)
}

/** Render the skill catalog as markdown (no XML — same formatting language as
 *  the rest of the prompt). skill_view routing keeps the model off
 *  read-a-path affordances and out of file locations; the read-tool fallback
 *  includes the SKILL.md path because there the model must load the body
 *  itself. */
function formatSkills(
	skills: readonly Skill[] | undefined,
	loadTool: "skill_view" | "read",
	contextWindow?: number,
): string {
	if (!skills || skills.length === 0) return ""
	const visible = skills.filter((s) => !s.disableModelInvocation)
	if (visible.length === 0) return ""
	const loadInstruction =
		loadTool === "skill_view"
			? "Before acting on a task that names or clearly matches a skill, load it with the skill_view tool (name: <skill name>), then follow its instructions. If that same skill's full instructions are already in context, use them directly instead of loading the same skill again; still load any other skills it explicitly composes."
			: "When a task matches a skill's description, read its SKILL.md with the read tool and follow it. Resolve paths referenced inside a skill file against that file's directory."
	const lines = [
		"## Skills",
		"",
		`The following skills provide specialized instructions for specific tasks. ${loadInstruction}`,
		"",
	]
	let used = lines.join("\n").length
	const budget = skillsBlockBudget(contextWindow)
	// Degraded name-only bullets draw from a separate, twice-larger allowance:
	// realistic tails keep every visible skill listed, while the block stays
	// bounded against pathological inventories — anything past the allowance
	// joins omittedCount and is surfaced in the note, never dropped silently.
	const nameOnlyBudget = budget * 2
	let usedNameOnly = 0
	let nameOnlyCount = 0
	let omittedCount = 0
	for (const skill of visible) {
		const name = skill.name.replace(/\s+/g, " ").trim()
		const description = truncateDescription(skill.description, SKILL_DESCRIPTION_MAX_CHARS)
		const fullBullet =
			loadTool === "read" ? `- **${name}** — ${description} (\`${skill.filePath}\`)` : `- **${name}** — ${description}`
		if (used + 1 + fullBullet.length <= budget) {
			lines.push(fullBullet)
			used += 1 + fullBullet.length
			continue
		}
		// The read-tool fallback keeps the SKILL.md path on degraded bullets too
		// — without it the entry is advertised but unaddressable.
		const nameOnly = loadTool === "read" ? `- **${name}** (\`${skill.filePath}\`)` : `- **${name}**`
		if (usedNameOnly + 1 + nameOnly.length <= nameOnlyBudget && nameOnly.length <= budget) {
			lines.push(nameOnly)
			usedNameOnly += 1 + nameOnly.length
			nameOnlyCount++
			continue
		}
		// Past the degraded-tail allowance, or a single entry too large for the
		// whole budget: count the omission and surface it in the note.
		omittedCount++
	}
	if (nameOnlyCount > 0 || omittedCount > 0) {
		lines.push("")
		if (nameOnlyCount > 0) {
			const nameOnlyNote = [
				`${nameOnlyCount} of ${visible.length} skills are listed name-only to fit the catalog budget`,
				loadTool === "skill_view"
					? "use the skill_view tool to inspect them"
					: "read the listed SKILL.md paths to inspect them",
			].join(" — ")
			lines.push(`> ${nameOnlyNote}.`)
		}
		if (omittedCount > 0) {
			lines.push(`> ${omittedCount} further ${omittedCount === 1 ? "entry" : "entries"} omitted from the catalog.`)
		}
	}
	return lines.join("\n")
}
