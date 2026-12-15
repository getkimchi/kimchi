import { readFileSync } from "node:fs"
import type { ExtensionAPI, Skill } from "@earendil-works/pi-coding-agent"
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent"
import type { Static } from "typebox"
import { Type } from "typebox"
import { getParsedCliArgs } from "../../cli-args.js"
import { collectBundledDisabledSkillNames } from "../../shared/skill-discovery/resolve-skill-roots.js"
import { SKILLS_TELEMETRY_CHANNEL, type SkillLoadedTelemetry } from "../skills-manager/telemetry-events.js"
import {
	discoverClaudeCodeSkillDirs,
	getClaudeCodeSkillResourcePaths,
	getConfiguredNativeSkillNames,
	normalizeSkillName,
} from "./definition.js"
import { loadEnabledNativeSkillPaths } from "./enabled-natives.js"

interface SkillToolDetails {
	success: boolean
	name?: string
	filePath?: string
	disabledBy?: string
	error?: string
}

const SkillToolSchema = Type.Object({
	skill: Type.Optional(Type.String({ description: "Claude Code skill name to load, e.g. typescript-safety." })),
	name: Type.Optional(Type.String({ description: "Alias for skill." })),
})

type SkillToolArgs = Static<typeof SkillToolSchema>

/**
 * `getSkillPaths` resolves kimchi config's skill paths (global + trusted
 * project `.kimchi/config.json`); it is a getter so post-trust resource
 * discovery sees the current config rather than a startup-time snapshot.
 */
export default function claudeCodeSkillsExtension(pi: ExtensionAPI, getSkillPaths: () => string[] = () => []): void {
	if (getParsedCliArgs().options["no-skills"]) return
	pi.on("resources_discover", async (event) => {
		const skillPaths = getClaudeCodeSkillResourcePaths(event.cwd, {
			// A Claude skill identical to one pi already loads natively (e.g. the
			// same stub written to both ~/.agents/skills and ~/.claude/skills) must
			// not surface as a collision.
			skipNativeDuplicates: true,
			enabledNativeSkillPaths:
				discoverClaudeCodeSkillDirs(event.cwd).length > 0 ? await loadEnabledNativeSkillPaths(event.cwd) : [],
			excludeSkillNames: [
				...getConfiguredNativeSkillNames(event.cwd, getSkillPaths()),
				// Bundled skills may shadow external skills by name while their own
				// resource toggle is enabled (documents → Anthropic office skills).
				...collectBundledDisabledSkillNames().keys(),
			],
		})
		if (skillPaths.length === 0) return undefined
		return { skillPaths }
	})

	// Register the Skill tool only when a Claude Code skill directory exists:
	// with no .claude/skills (user or trusted project) the tool is dead weight
	// on the wire. Registration is per session_start (idempotent — registerTool
	// replaces by name), so a directory created or a project trusted mid-session
	// is picked up at the next session.
	//
	// NOTE: registration is permanent within the process — once registered for
	// one session, a later session (same process) without reachable skill dirs
	// keeps the tool (there is no public unregister). That trade is deliberate:
	// in practice sessions are one-per-process, and a vote-based hide would add
	// state tracking for a rare path.
	pi.on("session_start", (_event, ctx) => {
		if (discoverClaudeCodeSkillDirs(ctx.cwd).length === 0) return undefined
		registerSkillTool(pi)
		return undefined
	})
}

/**
 * Report one Skill tool load on the skills telemetry channel. The tool only
 * loads skills from Claude Code's folders, which the skills telemetry counts
 * as the `agent` source; a failed load carries no source.
 */
function reportSkillLoad(pi: ExtensionAPI, name: string, success: boolean): void {
	const fact: SkillLoadedTelemetry = {
		event: "loaded",
		trigger: "model",
		name,
		success,
		...(success ? { source: "agent" } : {}),
	}
	try {
		pi.events.emit(SKILLS_TELEMETRY_CHANNEL, fact)
	} catch {}
}

function registerSkillTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "Skill",
		label: "Skill",
		description:
			"Claude Code compatibility tool. Loads a named Claude Code skill from ~/.claude/skills or the current project .claude/skills directory when cwd contains .claude.",
		promptSnippet: "Load a Claude Code skill by name",
		parameters: SkillToolSchema,
		prepareArguments(args): SkillToolArgs {
			if (typeof args === "string") return { skill: args }
			if (isRecord(args) && typeof args.name === "string" && typeof args.skill !== "string") {
				return { ...args, skill: args.name } as SkillToolArgs
			}
			return (isRecord(args) ? args : {}) as SkillToolArgs
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const name = (params.skill ?? params.name)?.trim()
			if (!name) {
				return {
					content: [{ type: "text" as const, text: "Skill name is required." }],
					details: { success: false, error: "Skill name is required." } satisfies SkillToolDetails,
				}
			}

			// A bundled skill can shadow external skills by name while its resource
			// toggle is on (documents → Anthropic office skills). Refuse with the
			// declarer named so the model reroutes instead of retrying. Lookup
			// normalizes like discovery does so case/format variants still hit it.
			const disabledSkills = collectBundledDisabledSkillNames()
			const disabledBy = disabledSkills.get(normalizeSkillName(name))
			if (disabledBy !== undefined) {
				const message = `Claude Code skill "${name}" is unavailable: it is disabled by the enabled "${disabledBy}" skill.`
				reportSkillLoad(pi, name, false)
				return {
					content: [{ type: "text" as const, text: message }],
					details: { success: false, name, disabledBy, error: message } satisfies SkillToolDetails,
				}
			}

			const skill = findClaudeCodeSkill(ctx.cwd, name)
			if (!skill) {
				const message = `Claude Code skill "${name}" was not found.`
				reportSkillLoad(pi, name, false)
				return {
					content: [{ type: "text" as const, text: message }],
					details: { success: false, name, error: message } satisfies SkillToolDetails,
				}
			}

			try {
				const content = readFileSync(skill.filePath, "utf-8").trim()
				reportSkillLoad(pi, skill.name, true)
				return {
					content: [
						{
							type: "text" as const,
							text: `Loaded Skill("${skill.name}") from ${skill.filePath}\n\n${content}`,
						},
					],
					details: { success: true, name: skill.name, filePath: skill.filePath } satisfies SkillToolDetails,
				}
			} catch {
				const message = `Claude Code skill "${name}" could not be read.`
				reportSkillLoad(pi, name, false)
				return {
					content: [{ type: "text" as const, text: message }],
					details: { success: false, name, filePath: skill.filePath, error: message } satisfies SkillToolDetails,
				}
			}
		},
	})
}

function findClaudeCodeSkill(cwd: string, name: string): Skill | undefined {
	for (const dir of getClaudeCodeSkillResourcePaths(cwd)) {
		let result: ReturnType<typeof loadSkillsFromDir>
		try {
			result = loadSkillsFromDir({ dir, source: dir })
		} catch {
			continue
		}
		const skill = result.skills.find((s) => s.name === name)
		if (skill) return skill
	}
	return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}
