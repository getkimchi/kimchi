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
import type { SkillRootKind } from "../../shared/skill-discovery/resolve-skill-roots.js"
import type { SkillIssueKind } from "./skill-issues.js"

export const SKILLS_TELEMETRY_CHANNEL = "skills:telemetry"

/** How a skill body entered the context: the model's skill_view call, a
 *  prompt-trigger auto-load, or the user's `/skill:<name>` command. */
export const SKILL_LOAD_TRIGGERS = ["model", "autoload", "user"] as const
export type SkillLoadTrigger = (typeof SKILL_LOAD_TRIGGERS)[number]

/** The skills a session started with, by source, plus the size of the
 *  catalog the model sees. Published once per session start, at its first
 *  agent run. */
export interface SkillsSessionStateTelemetry {
	event: "session_state"
	counts: Record<SkillRootKind, number>
	catalogChars: number
	/** Skill load issues pi reported, all kinds; absent when unknown. */
	issueTotal?: number
}

/** Skill load issues of one kind in a session, published with the session
 *  state, once per kind that has any. */
export interface SkillIssueTelemetry {
	event: "issue"
	kind: SkillIssueKind
	count: number
}

/** One skill body entering the context (or failing to). `source` is absent
 *  when the skill was not found. */
export interface SkillLoadedTelemetry {
	event: "loaded"
	trigger: SkillLoadTrigger
	name: string
	success: boolean
	source?: SkillRootKind
}

export type SkillsTelemetryEvent = SkillsSessionStateTelemetry | SkillIssueTelemetry | SkillLoadedTelemetry
