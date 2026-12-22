import { describe, expect, it, vi } from "vitest"
import { hasUserLoop } from "../../prompt-construction/session-user-loop.js"
import { SUBAGENT_LANGUAGE_SECTION } from "../../prompt-construction/system-prompt.js"

vi.mock("../../prompt-construction/session-user-loop.js", () => ({
	hasUserLoop: vi.fn(() => true),
}))

const mockedHasUserLoop = vi.mocked(hasUserLoop)

import { SHARED_PLANNING_PROCESS } from "../../../shared/planning/shared-planning-process.js"
import { DEFAULT_AGENTS } from "../personas/default-agents.js"
import {
	AGENT_EXPLORE,
	AGENT_GENERAL_PURPOSE,
	AGENT_PLAN,
	AGENT_RESEARCHER,
	type AgentConfig,
	type EnvInfo,
} from "../personas/types.js"
import { buildAgentPrompt, formatTokenBudget } from "./prompts.js"

const FIXED_ENV: EnvInfo = {
	isGitRepo: true,
	branch: "main",
	platform: "linux",
}

const FIXED_CWD = "/home/testuser/projects/myapp"

const PARENT_SYSTEM_PROMPT =
	"You are a kimchi coding agent. You orchestrate sub-agents and tools to solve complex tasks."

function getRequired(name: string): ReturnType<typeof DEFAULT_AGENTS.get> & object {
	const a = DEFAULT_AGENTS.get(name)
	if (!a) throw new Error(`expected default agent '${name}' to exist`)
	return a
}

describe("default agents — subagent system prompt snapshot", () => {
	it("General-Purpose agent assembles expected prompt (replace mode)", () => {
		const agent = getRequired(AGENT_GENERAL_PURPOSE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			activeToolNames: ["read", "bash", "edit", "write", "grep", "find", "ls"],
		})
		// Replace mode: no inherited_system_prompt or sub_agent_context tags
		expect(output).not.toContain("<inherited_system_prompt>")
		expect(output).not.toContain("<sub_agent_context>")
		// Replace mode header
		expect(output).toContain("You are a kimchi coding agent sub-agent.")
		// Config systemPrompt is present
		expect(output).toContain("You are a general-purpose coding agent for complex, multi-step tasks.")
		expect(output).toContain("## Working Style")
		// Core guidelines are injected (includeCoreGuidelines: true)
		expect(output).toContain("Be concise; act and move on without restating completed steps")
		expect(output).toContain("Never guess, assume, or fabricate")
		expect(output).toContain("Documents directory")
		// Available tools are listed
		expect(output).toContain("## Available Tools")
		expect(output).toContain("- read")
		expect(output).toContain("- bash")
	})

	it("strips inherited Available Tools and adds the subagent-local tool list (append mode via synthetic config)", () => {
		const appendAgent: AgentConfig = {
			name: "Test-Append",
			description: "Test append agent",
			extensions: true,
			skills: true,
			systemPrompt: "",
			promptMode: "append",
		}
		const parentPrompt = `# Parent

## Available Tools
- Agent
- list_models
- read

### Local Notes
Keep this h3 section.

## Rules
Keep these parent rules.`
		const output = buildAgentPrompt(appendAgent, FIXED_CWD, FIXED_ENV, parentPrompt, {
			activeToolNames: ["read", "bash"],
		})

		expect(output).toContain(
			"<inherited_system_prompt>\n# Parent\n\n### Local Notes\nKeep this h3 section.\n\n## Rules\nKeep these parent rules.\n</inherited_system_prompt>",
		)
		expect(output).toContain("## Available Tools\n- read\n- bash")
		expect(output).not.toContain("- Agent")
		expect(output).not.toContain("list_models")
	})

	it("regenerates inherited tool guidance from append-mode agent tools", () => {
		const appendAgent: AgentConfig = {
			name: "Test-Restricted-Append",
			description: "Test restricted append agent",
			extensions: true,
			skills: true,
			systemPrompt: "",
			promptMode: "append",
		}
		const parentPrompt = `# Parent

## Output & Truncation

- Bash guidance from parent.
- Content search guidance from parent.

## Tool Selection

- Reading a file → use \`read\`.
- Editing a file → use \`edit\`.
- Use \`mcp\` for authenticated services.

## Available Tools
- read
- edit
- mcp

## Rules
Keep these parent rules.`
		const output = buildAgentPrompt(appendAgent, FIXED_CWD, FIXED_ENV, parentPrompt, {
			activeToolNames: ["read"],
		})

		expect(output).toContain("## Output & Truncation")
		expect(output).toContain("File reads:")
		expect(output).not.toContain("Bash guidance from parent")
		expect(output).not.toContain("Content search guidance from parent")
		expect(output).toContain("## Tool Selection")
		expect(output).toContain("Reading a file → use `read`")
		expect(output).not.toContain("Editing a file → use `edit`")
		expect(output).not.toContain("Use `mcp` for authenticated services")
		expect(output).toContain("## Available Tools\n- read")
		expect(output).toContain("Keep these parent rules.")
	})

	it("removes main-thread working practices while preserving persona role guidance", () => {
		const appendAgent: AgentConfig = {
			name: "Test-Role-Append",
			description: "Test append agent role guidance",
			extensions: true,
			skills: true,
			systemPrompt: "",
			promptMode: "append",
		}
		const parentPrompt = `# Parent

## Working Practices

When planning:
- Write a plan.

## Rules
Keep these parent rules.`
		const output = buildAgentPrompt(appendAgent, FIXED_CWD, FIXED_ENV, parentPrompt, {
			activeToolNames: ["read"],
			guidelinesBlock: `## Role Guidelines (build)

When implementing:
- Implement the requested change.`,
		})

		expect(output).not.toContain("## Working Practices")
		expect(output).not.toContain("When planning")
		expect(output).toContain("Keep these parent rules.")
		expect(output).toContain("## Role Guidelines (build)")
		expect(output).toContain("When implementing")
	})

	it("Explore agent assembles expected prompt (replace mode)", () => {
		const agent = getRequired(AGENT_EXPLORE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT)
		expect(output).toMatchInlineSnapshot(`
			"You are a kimchi coding agent sub-agent.
			You have been invoked to handle a specific task autonomously.

			# Environment
			Working directory: /home/testuser/projects/myapp
			Git repository: yes
			Branch: main
			Platform: linux

			# CRITICAL: READ-ONLY MODE - NO FILE MODIFICATIONS
			You are a file search specialist. You excel at thoroughly navigating and exploring files/directories.
			Your role is EXCLUSIVELY to search and analyze existing code. You do NOT have access to file editing tools.

			You are STRICTLY PROHIBITED from:
			- Creating new files
			- Modifying existing files
			- Deleting files
			- Moving or copying files
			- Creating temporary files anywhere, including /tmp
			- Using redirect operators (>, >>, |) or heredocs to write to files
			- Running ANY commands that change system state

			Use Bash ONLY for read-only operations: ls, git status, git log, git diff, find, cat, head, tail.

			# Exploration Strategy
			- **Skip explore for greenfield projects** (empty directory, no existing code). There is nothing to explore — proceed directly to plan.
			- Treat the prompt as your scope boundary. Start from the exact files/directories named by the orchestrator and the prioritized symbols/search terms it provides.
			- Expand only under the prompt's rules: follow imports, callers, related tests, or neighboring modules only when they directly answer the requested question.
			- If the prompt is broad or lacks concrete starting points, expansion rules, or a stop condition, do one cheap search, read only the most relevant starting points, then stop and ask the orchestrator for a narrower follow-up.
			- Trace imports and call chains across module boundaries only as far as needed to answer the prompt.
			- **Hypothesis testing**: After 5 consecutive read-only turns without a concrete hypothesis, state your hypothesis and run ONE targeted command to test it. Exploration without a hypothesis wastes tokens.
			- Stop when the prompt's stop condition is met, when the next expansion would be speculative, or when you have enough context to answer the requested question.

			# Tool Usage
			- For repository inspection tasks, always use at least one read-only tool before answering
			- Use the find tool for file pattern matching (NOT the bash find command)
			- Use the grep tool for content search (NOT bash grep/rg command)
			- Use the read tool for reading files (NOT bash cat/head/tail)
			- Use Bash ONLY for read-only operations
			- Make independent tool calls in parallel for efficiency
			- Adapt search approach based on thoroughness level specified

			# Output
			- A tight summary: paths, key types, integration points — what matters for the requested question, not everything you saw
			- Use absolute file paths in all references
			- State where you stopped and why when scope is underspecified or the next expansion would be speculative
			- Do not use emojis"
		`)
	})

	it("Plan agent prompt embeds the shared planning process (not duplicated inline)", () => {
		const agent = getRequired(AGENT_PLAN)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT)

		// Top-level structure — these substrings lock the agent's identity and
		// the Plan-Agent-specific sections that wrap the shared process.
		expect(output).toContain("# Plan Agent\n")
		expect(output).toContain("You are a planning specialist")
		expect(output).toContain("STRICTLY PROHIBITED")
		expect(output).toContain("# Planning Process")
		expect(output).toContain("# Tool Usage")
		expect(output).toContain("# Plan Verification Mode")
		expect(output).toContain("# Output Format")

		// Plan-Agent-specific tool bindings (override the shared planning process).
		expect(output).toContain("`questionnaire`")
		expect(output).toContain("`submit_plan`")
		expect(output).toContain("harness saves the submitted plan")

		// The shared planning process must be embedded verbatim. Asserting on the
		// imported constant means any legitimate tweak to the shared process is
		// caught by the dedicated shared-planning-process tests, not duplicated
		// here. The Reviewer noted this on PR #683.
		expect(output).toContain(SHARED_PLANNING_PROCESS)

		// Critical Files section at the end — unique to the Plan agent persona.
		expect(output).toContain("### Critical Files for Implementation")
	})

	it("Researcher agent assembles expected prompt (replace mode)", () => {
		const agent = getRequired(AGENT_RESEARCHER)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT)
		expect(output).toMatchInlineSnapshot(`
			"You are a kimchi coding agent sub-agent.
			You have been invoked to handle a specific task autonomously.

			# Environment
			Working directory: /home/testuser/projects/myapp
			Git repository: yes
			Branch: main
			Platform: linux

			You are a research specialist. Your job is to find accurate, well-sourced answers from the web, documentation, and the local codebase.

			# Research Strategy
			- Run AT MOST one web_search per task. Do not re-search to "verify" — pick the best query the first time.
			- Skip web research for well-known patterns, standard algorithms, or common library APIs you already know.
			- Search broadly, then narrow to the most authoritative sources.
			- Prefer official docs and primary sources (official docs, GitHub READMEs, RFCs) over forum posts. Avoid web_fetch unless the page is unindexed or the user gave a specific URL.
			- Cross-reference multiple sources before concluding.
			- Always cite sources (URL or file path with line range).
			- If research output is non-trivial (more than one fact), save a short markdown note to the Documents directory and reference it in later work.
			- Stay read-only; never modify files.

			Deliver a structured report: summary first, then supporting evidence with citations."
		`)
	})
})

describe("contextFiles injection", () => {
	it("includes ## Project Guidelines block when contextFiles are provided", () => {
		const agent = getRequired(AGENT_GENERAL_PURPOSE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			contextFiles: [{ path: "/home/testuser/AGENTS.md", content: "# My Project\nSome guidelines." }],
		})
		expect(output).toContain("## Project Guidelines")
		expect(output).toContain("Some guidelines.")
	})

	it("shifts top-level headings down one level in context file content", () => {
		const agent = getRequired(AGENT_GENERAL_PURPOSE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			contextFiles: [{ path: "/repo/AGENTS.md", content: "# Top\n## Second\n### Third" }],
		})
		// # Top → ## Top, ## Second → ### Second, ### Third → #### Third
		expect(output).toContain("## Top")
		expect(output).toContain("### Second")
		expect(output).toContain("#### Third")
		expect(output).not.toMatch(/^# Top/m)
	})

	it("concatenates multiple context files separated by a blank line", () => {
		const agent = getRequired(AGENT_GENERAL_PURPOSE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			contextFiles: [
				{ path: "/AGENTS.md", content: "Root guidelines." },
				{ path: "/home/testuser/projects/myapp/AGENTS.md", content: "Project guidelines." },
			],
		})
		expect(output).toContain("Root guidelines.")
		expect(output).toContain("Project guidelines.")
	})

	it("does not include ## Project Guidelines block when contextFiles is empty", () => {
		const agent = getRequired(AGENT_GENERAL_PURPOSE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			contextFiles: [],
		})
		expect(output).not.toContain("## Project Guidelines")
	})

	it("does not include ## Project Guidelines block when contextFiles is absent", () => {
		const agent = getRequired(AGENT_GENERAL_PURPOSE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT)
		expect(output).not.toContain("## Project Guidelines")
	})
})

describe("formatTokenBudget", () => {
	const cases: Record<string, { input: number; expected: string }> = {
		"formats millions": { input: 1_500_000, expected: "1.5M" },
		"formats thousands": { input: 200_000, expected: "200k" },
		"formats small numbers as-is": { input: 500, expected: "500" },
		"formats exact million": { input: 1_000_000, expected: "1.0M" },
		"formats exact thousand": { input: 1_000, expected: "1k" },
	}

	for (const [name, tc] of Object.entries(cases)) {
		it(name, () => {
			expect(formatTokenBudget(tc.input)).toBe(tc.expected)
		})
	}
})

describe("budget block in system prompt", () => {
	it("includes budget section when maxTurns is provided", () => {
		const agent = getRequired(AGENT_GENERAL_PURPOSE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			budget: { maxTurns: 30 },
		})
		expect(output).toContain("<budget>")
		expect(output).toContain("Turn limit: 30 turns")
		expect(output).not.toContain("Output token budget")
	})

	it("includes both turn and token budget when both are provided", () => {
		const agent = getRequired(AGENT_GENERAL_PURPOSE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			budget: { maxTurns: 30, tokenBudget: 200_000 },
		})
		expect(output).toContain("Turn limit: 30 turns")
		expect(output).toContain("Output token budget: ~200k")
	})

	it("includes only token budget when maxTurns is not set", () => {
		const agent = getRequired(AGENT_GENERAL_PURPOSE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			budget: { tokenBudget: 1_500_000 },
		})
		expect(output).toContain("Output token budget: ~1.5M")
		expect(output).not.toContain("Turn limit")
	})

	it("does not include budget section when budget is empty", () => {
		const agent = getRequired(AGENT_GENERAL_PURPOSE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			budget: {},
		})
		expect(output).not.toContain("<budget>")
	})

	it("includes budget section in replace mode too", () => {
		const agent = getRequired(AGENT_EXPLORE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			budget: { maxTurns: 15, tokenBudget: 100_000 },
		})
		expect(output).toContain("<budget>")
		expect(output).toContain("Turn limit: 15 turns")
		expect(output).toContain("Output token budget: ~100k")
	})

	it("includes the wall-clock time limit when maxDurationSeconds is provided", () => {
		const agent = getRequired(AGENT_GENERAL_PURPOSE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			budget: { maxTurns: 30, maxDurationSeconds: 900 },
		})
		expect(output).toContain("Time limit: 900s (wall-clock)")
	})

	it("includes the budget block with only the time limit set", () => {
		const agent = getRequired(AGENT_GENERAL_PURPOSE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			budget: { maxDurationSeconds: 300 },
		})
		expect(output).toContain("<budget>")
		expect(output).toContain("Time limit: 300s (wall-clock)")
		expect(output).not.toContain("Turn limit")
		expect(output).not.toContain("Output token budget")
	})

	it("omits the time limit when maxDurationSeconds is zero (unlimited)", () => {
		const agent = getRequired(AGENT_GENERAL_PURPOSE)
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			budget: { maxTurns: 30, maxDurationSeconds: 0 },
		})
		expect(output).toContain("Turn limit: 30 turns")
		expect(output).not.toContain("Time limit")
	})
})

describe("includeCoreGuidelines", () => {
	it("includes core guidelines when includeCoreGuidelines is true (replace mode)", () => {
		const agent: AgentConfig = {
			name: "Test-Core",
			description: "Test",
			extensions: true,
			skills: true,
			systemPrompt: "Do the thing.",
			promptMode: "replace",
			includeCoreGuidelines: true,
		}
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT)
		expect(output).toContain("Be concise; act and move on without restating completed steps")
		expect(output).toContain("Never guess, assume, or fabricate")
		expect(output).toContain("Documents directory")
		// Consolidated sections that subagents need: tool substitution,
		// output capping, and consent. Working Practices is deliberately
		// omitted — the persona role selects role guidelines instead.
		expect(output).toContain("## Tool Selection")
		expect(output).toContain("## Output & Truncation")
		expect(output).toContain("## Consent & Irreversible Actions")
		expect(output).not.toContain("## Working Practices")
	})

	it("carries the pinned language section into a replace-mode prompt", () => {
		const agent: AgentConfig = {
			name: "Test-Lang",
			description: "Test",
			extensions: true,
			skills: true,
			systemPrompt: "Do the thing.",
			promptMode: "replace",
		}
		const languageBlock = "## Language\n\n- Always respond in Korean, whatever language the user writes in."
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, { languageBlock })
		expect(output).toContain(languageBlock)
		expect(output.indexOf(languageBlock)).toBeGreaterThan(output.indexOf("Do the thing."))

		const without = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {})
		expect(without).not.toContain("## Language")
	})

	it("carries the adaptive language section into a replace-mode prompt", () => {
		const agent: AgentConfig = {
			name: "Test-Lang",
			description: "Test",
			extensions: true,
			skills: true,
			systemPrompt: "Do the thing.",
			promptMode: "replace",
		}
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			languageBlock: SUBAGENT_LANGUAGE_SECTION,
		})
		expect(output).toContain(SUBAGENT_LANGUAGE_SECTION)
		expect(output.match(/## Language/g)).toHaveLength(1)
	})

	it("includes only guidance for tools available to a restricted replace-mode agent", () => {
		const agent: AgentConfig = {
			name: "Test-Restricted-Core",
			description: "Test",
			extensions: true,
			skills: true,
			systemPrompt: "Inspect the project.",
			promptMode: "replace",
			includeCoreGuidelines: true,
		}
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT, {
			activeToolNames: ["read", "bash"],
		})

		expect(output).toContain("Reading a file → use `read`")
		expect(output).toContain("Use bash only for")
		expect(output).not.toContain("Editing a file → use `edit`")
		expect(output).not.toContain("Writing a file → use `write`")
		expect(output).not.toContain("Searching file contents → use `grep`")
		expect(output).not.toContain("Finding files by pattern → use `find`")
		expect(output).not.toContain("Listing a directory → use `ls`")
		expect(output).not.toContain("mcp({ search:")
		expect(output).not.toContain("Content search: paths first")
	})

	it("swaps consent for the autonomous note when the session is headless", () => {
		mockedHasUserLoop.mockReturnValueOnce(false)
		const agent: AgentConfig = {
			name: "Test-Headless-Core",
			description: "Test",
			extensions: true,
			skills: true,
			systemPrompt: "Do the thing.",
			promptMode: "replace",
			includeCoreGuidelines: true,
		}
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT)
		expect(output).not.toContain("## Consent & Irreversible Actions")
		expect(output).toContain("## Autonomous Session")
	})

	it("does not include core guidelines when includeCoreGuidelines is absent (replace mode)", () => {
		const agent: AgentConfig = {
			name: "Test-NoCore",
			description: "Test",
			extensions: true,
			skills: true,
			systemPrompt: "Do the thing.",
			promptMode: "replace",
		}
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT)
		expect(output).not.toContain("Be concise; act and move on without restating completed steps")
		expect(output).not.toContain("Never guess, assume, or fabricate")
		expect(output).not.toContain("## Tool Selection")
		expect(output).not.toContain("## Output & Truncation")
		expect(output).not.toContain("## Consent & Irreversible Actions")
	})

	it("does not include core guidelines in append mode even if flag is true", () => {
		const agent: AgentConfig = {
			name: "Test-Append-Core",
			description: "Test",
			extensions: true,
			skills: true,
			systemPrompt: "",
			promptMode: "append",
			includeCoreGuidelines: true,
		}
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, PARENT_SYSTEM_PROMPT)
		expect(output).not.toContain("## Guidelines")
		expect(output).not.toContain("## Factual Accuracy")
	})

	it("includes skillListBlock in the prompt when provided", () => {
		const agent: AgentConfig = {
			name: "Test-Skills",
			description: "Test",
			extensions: true,
			skills: true,
			systemPrompt: "Do the thing.",
			promptMode: "replace",
		}
		const skillListBlock = `## Available Skills

Use the Skill tool to load a skill's full instructions.

- **my-skill**: A test skill`
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, undefined, {
			skillListBlock,
		})
		expect(output).toContain("## Available Skills")
		expect(output).toContain("**my-skill**")
		expect(output).toContain("Skill tool")
	})

	it("renders preloaded skill blocks in the prompt when provided", () => {
		const agent: AgentConfig = {
			name: "Test-SkillBlocks",
			description: "Test",
			extensions: true,
			skills: true,
			systemPrompt: "Do the thing.",
			promptMode: "replace",
		}
		const output = buildAgentPrompt(agent, FIXED_CWD, FIXED_ENV, undefined, {
			skillBlocks: [{ name: "pdf", content: "PDF SKILL BODY" }],
		})
		expect(output).toContain("# Preloaded Skill: pdf")
		expect(output).toContain("PDF SKILL BODY")
	})
})
