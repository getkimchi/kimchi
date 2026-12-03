import { CLAUDE_CODE_SKILLS_RESOURCE_ID } from "../extensions/claude-code-skills/definition.js"
import { FERMENT_LEGACY_RESOURCE_ID } from "../extensions/ferment/resource-id.js"
import { FERMENT_V2_RESOURCE_ID } from "../extensions/ferment-v2/constants.js"
import { KIMCHI_MCP_GATEWAY_RESOURCE_ID } from "../extensions/mcp/gateway.js"
import { MEMORY_RESOURCE_ID } from "../extensions/memory/config.js"
import { PI_PACKAGE_LOOKUP_RESOURCE_ID } from "../extensions/pi-package-lookup/index.js"
import { PII_REDACTION_RESOURCE_ID } from "../extensions/pii-redaction/resource.js"
import { CLAUDE_CODE_INSTRUCTIONS_RESOURCE_ID } from "../extensions/prompt-construction/claude-code-instructions-resource.js"
import { SIDE_CHAT_PILL_RESOURCE_ID } from "../extensions/side-chat/resource.js"
import { COST_PER_PR_RESOURCE_ID } from "../extensions/work-attribution/resource.js"
import { discoverBashHookResources } from "./bash-hook-discovery.js"
import { discoverClaudeCodeHookResourceDefinitions } from "./claude-code-hook-resources.js"
import { discoverKimchiHookResourceDefinitions } from "./kimchi-hook-resources.js"
import { discoverPackageResources } from "./package-resources.js"
import { RETIRED_FERMENT_V2_RESOURCE_ID } from "./retired.js"
import type { ResourceDefinition, ResourceId, ResourceKind } from "./types.js"

export const PPTX_SKILL_RESOURCE_ID: ResourceId = "skills.pptx"
export const PDF_SKILL_RESOURCE_ID: ResourceId = "skills.pdf"
export const DOCX_SKILL_RESOURCE_ID: ResourceId = "skills.docx"
export const XLSX_SKILL_RESOURCE_ID: ResourceId = "skills.xlsx"

export const STATIC_RESOURCE_DEFINITIONS: readonly ResourceDefinition[] = [
	{
		id: PPTX_SKILL_RESOURCE_ID,
		kind: "skills",
		label: "PPTX skill",
		description:
			"Ship the bundled PowerPoint skill for reading, creating, and editing decks. While on, it takes precedence over a user-installed pptx skill.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: PDF_SKILL_RESOURCE_ID,
		kind: "skills",
		label: "PDF skill",
		description:
			"Ship the bundled PDF skill for reading, creating, and transforming PDFs (merge, split, rotate, reorder, form filling). While on, it takes precedence over a user-installed pdf skill.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: DOCX_SKILL_RESOURCE_ID,
		kind: "skills",
		label: "DOCX skill",
		description:
			"Ship the bundled Word skill for reading, creating, and editing .docx files. While on, it takes precedence over a user-installed docx skill.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: XLSX_SKILL_RESOURCE_ID,
		kind: "skills",
		label: "XLSX skill",
		description:
			"Ship the bundled Excel skill for reading, creating, and editing .xlsx/.xlsm/.csv files. While on, it takes precedence over a user-installed xlsx skill.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "hooks.bash",
		kind: "hooks",
		label: "Bash hooks",
		description: "Enable Bash hook scripts discovered from hooks/bash directories.",
		defaultEnabled: true,
	},
	{
		id: "tools.web_search",
		kind: "tools",
		label: "Web search",
		description: "Allow the web_search tool.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "tools.web_fetch",
		kind: "tools",
		label: "Web fetch",
		description: "Allow the web_fetch tool.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.agents",
		kind: "extensions",
		label: "Agents",
		description: "Enable subagent delegation tools.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.agents-rules",
		kind: "extensions",
		label: "Agent rules",
		description: "Load project rules from .agents/rules (.mdc files with globs and alwaysApply).",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.todos",
		kind: "extensions",
		label: "Todos",
		description: "Enable tactical todo tracking with a live overlay.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.lsp",
		kind: "extensions",
		label: "Language server tools",
		description:
			"Enable LSP tools for type-aware code intelligence (diagnostics, hover, definition, references, rename).",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.dap",
		kind: "extensions",
		label: "Debug adapter tools",
		description: "Enable DAP tools for runtime debugging (debug_launch, debug_state_at, breakpoints).",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.bash-tool-guard",
		kind: "extensions",
		label: "Bash-tool guard",
		description:
			"Steer the LLM away from backgrounding processes with `&`/`nohup`/`disown` — they orphan outside the bash tool's lifecycle. Disabling stops runtime guard messages; the core prompt continues to prefer dedicated read/edit/write tools.",
		defaultEnabled: true,
	},
	{
		id: "extensions.claude-code-hook-adapter",
		kind: "extensions",
		label: "Claude Code hook adapter",
		description: "Run Claude Code command hooks from .claude settings files.",
		defaultEnabled: false,
		restartRequired: true,
	},
	{
		id: CLAUDE_CODE_SKILLS_RESOURCE_ID,
		kind: "extensions",
		label: "Claude Code skills",
		description: "Load Claude Code skills from .claude/skills into Kimchi's native skill prompt.",
		defaultEnabled: false,
		restartRequired: true,
	},
	{
		id: CLAUDE_CODE_INSTRUCTIONS_RESOURCE_ID,
		kind: "extensions",
		label: "Claude Code global instructions",
		description:
			"Load your Claude Code global instructions (~/.claude/CLAUDE.md, or $CLAUDE_CONFIG_DIR/CLAUDE.md) into every session's context, before Kimchi's global AGENTS.md.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.workflows",
		kind: "extensions",
		label: "Kimchi Workflows",
		description: "Enable the /workflow command for authoring and running TypeScript workflows.",
		defaultEnabled: false,
		restartRequired: true,
	},
	{
		id: "extensions.codemode",
		kind: "extensions",
		label: "Code mode",
		description: "Allow the codemode tool, which runs short scripts that chain and filter tool calls.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.skills-manager",
		kind: "extensions",
		label: "Skill viewer",
		description: "Allow the skill_view tool and load skills whose triggers match a prompt.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.behaviours",
		kind: "extensions",
		label: "Behaviours",
		description: "Add Kimchi's baseline rules to the system prompt and load triggered behaviours.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.loop-guard",
		kind: "extensions",
		label: "Loop guard",
		description: "Steer the agent out of repeated tool calls.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.exploration-guard",
		kind: "extensions",
		label: "Exploration guard",
		description: "Steer the agent to act after several read-only or tool-free turns.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.bash-timeout-guidance",
		kind: "extensions",
		label: "Bash timeout guidance",
		description: "Explain in the tool result what to do when the bash safety limit stops a command.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.questionnaire",
		kind: "extensions",
		label: "Questionnaire",
		description: "Allow the questionnaire tool for asking the user structured questions.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.ide-adapter",
		kind: "extensions",
		label: "IDE tools",
		description: "Connect to a running IDE and offer its tools.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.remote-run",
		kind: "extensions",
		label: "Remote run",
		description: "Allow the dispatch_to_cloud_agent tool for running work in a cloud sandbox.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.pr-watch",
		kind: "extensions",
		label: "PR watch",
		description: "Watch this session's pull request and allow the pr_watch tool.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: "extensions.daemon",
		kind: "extensions",
		label: "Daemons",
		description: "Allow the daemon tools for services that outlive the session (with --enable-experimental-features).",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: COST_PER_PR_RESOURCE_ID,
		kind: "extensions",
		label: "Cost per PR",
		description:
			"Link model requests to their work and pull requests, show /work and the PR/MR status, and report PR costs.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: PI_PACKAGE_LOOKUP_RESOURCE_ID,
		kind: "extensions",
		label: "Pi package lookup",
		description: "Load packages installed by the original pi CLI.",
		defaultEnabled: false,
		restartRequired: true,
	},
	{
		id: "plugins.mcp-apps",
		kind: "plugins",
		label: "MCP apps",
		description: "Enable MCP/app connector tools.",
		defaultEnabled: true,
		restartRequired: true,
	},
	{
		id: KIMCHI_MCP_GATEWAY_RESOURCE_ID,
		kind: "plugins",
		label: "Kimchi MCP gateway",
		description:
			"Connect the built-in Cast AI MCP gateway (Jira, Confluence, and more) using the same API key as model access. " +
			"Once enabled it is available in every project, including untrusted ones, like any user-level MCP server.",
		defaultEnabled: false,
		restartRequired: true,
	},
	{
		id: FERMENT_V2_RESOURCE_ID,
		kind: "extensions",
		label: "Ferment",
		description: "Persistent objectives with guarded automatic continuation.",
		defaultEnabled: true,
		restartRequired: true,
		// An org that locked extensions.ferment-v2 off meant to block autonomous Ferment,
		// so a FORCE_OFF on the old id still locks this resource off.
		inheritsOrgForceOffFrom: RETIRED_FERMENT_V2_RESOURCE_ID,
		// A soft ON/OFF on extensions.ferment written before the rename was about
		// V1, so only a FORCE_* entry on the new id overrides the old lock.
		inheritedForceOffYieldsOnlyToForce: true,
	},
	// Old local extensions.ferment-v2 overrides stay inert on purpose, but an org
	// FORCE_OFF on it still locks Ferment off (see inheritsOrgForceOffFrom above).
	{
		id: FERMENT_LEGACY_RESOURCE_ID,
		kind: "extensions",
		experimental: true,
		label: "Ferment (legacy)",
		description: "Legacy Ferment (V1) with phases and workers. Will be removed.",
		defaultEnabled: false,
		restartRequired: true,
		// V1 used extensions.ferment before V2 took the id. An org that blocked
		// it there meant to block autonomous Ferment, so the block still holds.
		inheritsOrgForceOffFrom: FERMENT_V2_RESOURCE_ID,
	},
	{
		id: MEMORY_RESOURCE_ID,
		kind: "extensions",
		experimental: true,
		label: "Memory",
		description: "Enable persistent personal memory (capture + recall across sessions; facts stored locally).",
		defaultEnabled: false,
		restartRequired: true,
	},
	{
		id: SIDE_CHAT_PILL_RESOURCE_ID,
		kind: "extensions",
		label: 'Side chat "Add to side chat" button',
		description:
			'Show a floating "Add to side chat" button under transcript selections: clicking it quotes the selection into the side chat. The side chat itself (/btw) is always available; this only gates the button. Fullscreen TUI only.',
		defaultEnabled: false,
		restartRequired: true,
	},
	{
		id: PII_REDACTION_RESOURCE_ID,
		kind: "extensions",
		label: "PII redaction",
		description:
			"Redact PII and secrets from prompts, tool results, and stored sessions. Tier policy: checksum-validated and prefixed detectors on; bare-shape detectors (dates, national IDs, unsigned secrets) off unless context-anchored. Tune via settings.json redaction.categories / redaction.entities (docs/pii-redaction-policy.md).",
		defaultEnabled: false,
		restartRequired: true,
	},
]

export const TOOL_RESOURCE_IDS: Readonly<Record<string, string>> = {
	web_search: "tools.web_search",
	web_fetch: "tools.web_fetch",
}

const staticDefinitionsById = new Map(STATIC_RESOURCE_DEFINITIONS.map((definition) => [definition.id, definition]))

let dynamicResourceDefinitionsCache: ResourceDefinition[] | undefined

function getDynamicResourceDefinitions(): ResourceDefinition[] {
	if (dynamicResourceDefinitionsCache === undefined) {
		dynamicResourceDefinitionsCache = [
			...discoverBashHookResources(),
			...discoverClaudeCodeHookResourceDefinitions(),
			...discoverKimchiHookResourceDefinitions(),
			...discoverPackageResources(),
		]
	}
	return dynamicResourceDefinitionsCache
}

export function invalidateResourceDefinitionsCache(): void {
	dynamicResourceDefinitionsCache = undefined
}

export function getResourceDefinitions(): ResourceDefinition[] {
	return [...STATIC_RESOURCE_DEFINITIONS, ...getDynamicResourceDefinitions()]
}

export function getResourceDefinition(id: string): ResourceDefinition | undefined {
	return staticDefinitionsById.get(id) ?? getDynamicResourceDefinitions().find((d) => d.id === id)
}

export function getResourcesByKind(kind: ResourceKind): ResourceDefinition[] {
	return getResourceDefinitions().filter((definition) => definition.kind === kind)
}
