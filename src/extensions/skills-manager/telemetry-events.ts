/**
 * Skill usage facts published on the `skills:telemetry` pi.events channel.
 * The skills manager publishes them; the telemetry extension
 * (handlers/skills.ts) turns them into OTLP records, so this extension holds
 * no telemetry code and org policy is enforced in one place.
 *
 * Privacy: the bus is in-process. `name` is the skill's name as resolved,
 * and the telemetry handler forwards it only for bundled skills on its
 * compiled allowlist. Never add paths, descriptions, skill content or prompt
 * text to these payloads.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import type { SkillIssueKind } from "./skill-issues.js"
import type { SkillSource } from "./skill-source.js"

export const SKILLS_TELEMETRY_CHANNEL = "skills:telemetry"

/** How a skill body entered the context: a model's skill_view or Claude Code
 *  Skill tool call, a prompt-trigger auto-load, or the user's `/skill:<name>` command. */
export const SKILL_LOAD_TRIGGERS = ["model", "autoload", "user"] as const
export type SkillLoadTrigger = (typeof SKILL_LOAD_TRIGGERS)[number]

/** The skills a session started with, by source, plus the size of the
 *  catalog the model sees. Published once per session start, at its first
 *  agent run. */
interface SkillsSessionStateTelemetry {
	event: "session_state"
	counts: Record<SkillSource, number>
	catalogChars: number
	/** Skill load issues pi reported, all kinds; absent when unknown. */
	issueTotal?: number
}

/** Skill load issues of one kind in a session, published with the session
 *  state, once per kind that has any. */
interface SkillIssueTelemetry {
	event: "issue"
	kind: SkillIssueKind
	count: number
}

/** One skill body entering the context (or failing to). `source` is absent
 *  on every failed load. */
interface SkillLoadedTelemetry {
	event: "loaded"
	trigger: SkillLoadTrigger
	name: string
	success: boolean
	source?: SkillSource
}

export type SkillsTelemetryEvent = SkillsSessionStateTelemetry | SkillIssueTelemetry | SkillLoadedTelemetry

/** Best-effort: a failing subscriber must never break a load. */
export function publishSkillsTelemetry(pi: ExtensionAPI, event: SkillsTelemetryEvent): void {
	try {
		pi.events.emit(SKILLS_TELEMETRY_CHANNEL, event)
	} catch {}
}
