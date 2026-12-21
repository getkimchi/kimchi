/**
 * Bundled behaviour registry.
 *
 * Each entry pairs a markdown body (imported as text by Bun's bundler) with
 * its kind — `baseline` bodies merge into the system prompt unconditionally,
 * `triggered` bodies stay dormant until their triggers fire.
 *
 * `buildBehaviours` validates the registry at module load: every body parses,
 * every name is unique, every triggered source has at least one trigger.
 * Adding a new behaviour requires only appending another `BehaviourSource`
 * entry below.
 *
 * The registry holds no baseline bodies and no session-triggered bodies:
 * those used to put ~8k chars of CLI and git guidance into every session's
 * system prompt. The bodies now load on the first matching tool call, which
 * is where the guidance applies.
 */

import ghCliBody from "./bodies/gh-cli.md" with { type: "text" }
import glabCliBody from "./bodies/glab-cli.md" with { type: "text" }
import pythonEditBody from "./bodies/python-edit.md" with { type: "text" }
import { type BehaviourSource, buildBehaviours } from "./build.js"
import { bashInvokes, fetchesHost, powershellInvokes } from "./matchers.js"
import { any, lspServes, not, tool } from "./triggers.js"
import type { Behaviour } from "./types.js"

const ghInvocation = any(bashInvokes("gh"), powershellInvokes("gh"))
const githubFromOtherTool = fetchesHost(/(api\.)?github\.com/)
const glabInvocation = any(bashInvokes("glab"), powershellInvokes("glab"))
const gitlabFromOtherTool = fetchesHost(/(.+\.)?gitlab\.com/)
const pythonFileEdit = any(
	tool("edit", (i) => i.path.endsWith(".py")),
	tool("write", (i) => i.path.endsWith(".py")),
)

const sources: BehaviourSource[] = [
	{
		raw: pythonEditBody,
		kind: "triggered",
		triggers: {
			tool: pythonFileEdit,
			// When the session-start LSP winner serves Python, the lsp_* tool
			// descriptions already cover validation guidance ("prefer them over
			// text-based alternatives") — suppress the AST nudge entirely so no
			// contradictory body is ever steered. Go/TS winners don't serve `py`,
			// so the nudge survives there; lazy mid-session activation (branch B) is
			// handled by the one-time activation steer in the LSP extension.
			gate: not(lspServes("py")),
		},
	},
	{
		raw: ghCliBody,
		kind: "triggered",
		triggers: { tool: ghInvocation },
		evals: {
			observed: ghInvocation,
			violated: githubFromOtherTool,
		},
	},
	{
		raw: glabCliBody,
		kind: "triggered",
		triggers: { tool: glabInvocation },
		evals: {
			observed: glabInvocation,
			violated: gitlabFromOtherTool,
		},
	},
]

export const behaviours: readonly Behaviour[] = buildBehaviours(sources)
