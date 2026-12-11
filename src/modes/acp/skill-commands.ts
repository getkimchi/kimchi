import { readFile } from "node:fs/promises"
import { basename, dirname } from "node:path"
import type { AvailableCommand } from "@agentclientprotocol/sdk/unstable"
import type { ResourceLoader } from "@earendil-works/pi-coding-agent"
import { stripFrontmatter } from "@earendil-works/pi-coding-agent"
import { SKILL_INVOKE_PREFIX } from "../../extensions/skills-manager/skill-triggers.js"

export interface AcpSkillInfo {
	readonly name: string
	readonly description: string
	readonly filePath: string
}

/**
 * Discover all skills that should be advertised as ACP slash commands. Reads
 * from pi's resolved resource inventory so the ACP view matches the base
 * prompt's skills section (same precedence, collision rules, trust, packages,
 * and extension contributions) instead of re-deriving skill locations here.
 */
export function discoverAcpSkillCommands(loader: ResourceLoader): AcpSkillInfo[] {
	const { skills } = loader.getSkills()
	const byName = new Map<string, AcpSkillInfo>()
	for (const skill of skills) {
		if (!byName.has(skill.name)) {
			byName.set(skill.name, {
				name: skill.name,
				description: skill.description ?? "",
				filePath: skill.filePath,
			})
		}
	}
	return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name))
}

function skillCommandName(skillName: string): string {
	return `skill:${skillName}`
}

export function buildSkillAvailableCommands(skills: readonly AcpSkillInfo[]): AvailableCommand[] {
	return skills.map((skill) => ({
		name: skillCommandName(skill.name),
		description: skill.description || `Invoke the ${skill.name} skill`,
		input: {
			hint: "Optional prompt to run with this skill loaded.",
		},
	}))
}

/**
 * Build a compact markdown block listing available skills for injection into
 * the system prompt. Returns an empty string when the loader reports no skills.
 */
export function buildSkillListBlock(loader: ResourceLoader): string {
	const skills = discoverAcpSkillCommands(loader)
	if (skills.length === 0) return ""

	const lines = skills.map((s) => `- **${s.name}**: ${s.description || `Use the ${s.name} skill.`}`)
	return `## Available Skills

Use the Skill tool to load a skill's full instructions when its description matches your task. If that same skill's full instructions are already in context, use them directly instead of calling skill_view again; still load any other skills it explicitly composes. You can also invoke a skill for the current turn by starting your message with \`/skill:<name>\`.

${lines.join("\n")}`
}

/**
 * Per-loader cache for the system-prompt skill-list block (LLM-3628).
 *
 * `appendSystemPromptOverride` in the ACP server rebuilds the system prompt
 * on every turn; the skill-list block must not trigger a rediscovery each
 * time, so it is cached per resource loader. Keyed Weakly by the loader so
 * sessions are collected with their loaders and no bookkeeping is needed on
 * disposal.
 *
 * `invalidateSkillListBlock` must be called whenever the loader's skill set
 * changes outside the normal watch/refresh paths — notably a mid-session
 * project-trust grant: the palette refresh sweep re-runs resources_discover,
 * but without invalidation the live session's system prompt would keep the
 * stale (pre-grant) block until the next session.
 */
const skillListBlockCache = new WeakMap<ResourceLoader, string | undefined>()

export function cachedSkillListBlock(loader: ResourceLoader): string | undefined {
	return skillListBlockCache.get(loader)
}

export function setCachedSkillListBlock(loader: ResourceLoader, block: string | undefined): void {
	skillListBlockCache.set(loader, block)
}

export function invalidateSkillListBlock(loader: ResourceLoader): void {
	skillListBlockCache.delete(loader)
}

export interface SkillCommandRewrite {
	readonly skillName: string
	readonly remainingText: string
	readonly skillContent: string
	readonly skillDir?: string
}

/**
 * Parse a prompt that starts with a skill command name (`/skill:<name>`).
 * Returns undefined if the text does not begin with `/skill:` or if the name
 * is not a known skill.
 */
export async function tryParseSkillCommand(
	text: string,
	skills: ReadonlyMap<string, AcpSkillInfo>,
): Promise<SkillCommandRewrite | undefined> {
	if (!text.startsWith("/skill:")) return undefined
	const withoutPrefix = text.slice("/skill:".length)
	const spaceIdx = withoutPrefix.search(/\s/)
	const name = spaceIdx === -1 ? withoutPrefix : withoutPrefix.slice(0, spaceIdx)
	const remaining = spaceIdx === -1 ? "" : withoutPrefix.slice(spaceIdx + 1).trimStart()

	if (!name) return undefined
	const skill = skills.get(name)
	if (!skill) return undefined

	let rawContent: string
	try {
		rawContent = await readFile(skill.filePath, "utf-8")
	} catch {
		return undefined
	}

	const skillContent = stripFrontmatter(rawContent).trim()
	const skillDir = basename(skill.filePath) === "SKILL.md" ? dirname(skill.filePath) : undefined
	return { skillName: skill.name, remainingText: remaining, skillContent, skillDir }
}

/**
 * Build the effective prompt text for a skill command invocation. The skill
 * content is injected as a clear prefix so the model applies it for this turn.
 */
export function buildSkillCommandPrompt(rewrite: SkillCommandRewrite): string {
	const { skillName, remainingText, skillContent, skillDir } = rewrite
	const header = `${SKILL_INVOKE_PREFIX}${skillName}`
	const lines = [header]
	if (skillDir) {
		lines.push(`Skill directory: ${skillDir}`, `References are relative to ${skillDir}.`)
	}
	lines.push("", skillContent)
	const prefix = lines.join("\n")
	return remainingText ? `${prefix}\n\n${remainingText}` : prefix
}
