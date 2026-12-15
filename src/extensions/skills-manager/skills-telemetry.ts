import type { ExtensionAPI, Skill } from "@earendil-works/pi-coding-agent"
import { getSessionSystemPrompt } from "../../utils/session-system-prompt-store.js"
import { measureSkillsCatalog } from "../prompt-construction/system-prompt.js"
import { clearSessionSkillIssues, getSessionSkillIssues, SKILL_ISSUE_KINDS } from "./skill-issues.js"
import { classifySkillPath, type SkillSource } from "./skill-source.js"
import { parseSkillCommand } from "./skill-triggers.js"
import { SKILLS_TELEMETRY_CHANNEL, type SkillLoadTrigger, type SkillsTelemetryEvent } from "./telemetry-events.js"

/** One load attempt, as a load path sees it. `entryPath` is the skill file
 *  that was read; absent when the skill was not found. */
export interface SkillLoadFact {
	trigger: SkillLoadTrigger
	name: string
	success: boolean
	entryPath?: string
}

/** Publishes one load fact. */
export type SkillLoadReporter = (fact: SkillLoadFact) => void

export interface SkillsTelemetryOptions {
	bundledDir: string | null
	harnessDir: string
	/** The skills pi resolved for the current run (before_agent_start). */
	listSessionSkills: () => readonly Skill[]
}

/**
 * Publish skill usage facts on the `skills:telemetry` channel (see
 * telemetry-events.ts): the session's skill counts once per session start,
 * user `/skill:<name>` loads, and a reporter the skill_view tool and the
 * auto-loader call for their loads. Each path reports only its own loads,
 * so one delivery is counted once.
 */
export function registerSkillsTelemetry(pi: ExtensionAPI, options: SkillsTelemetryOptions): SkillLoadReporter {
	const sourceOf = (entryPath: string): SkillSource =>
		classifySkillPath(entryPath, {
			bundledDir: options.bundledDir,
			harnessDir: options.harnessDir,
		})

	// Telemetry is best-effort: a failing subscriber must never break a load.
	const publish = (event: SkillsTelemetryEvent): void => {
		try {
			pi.events.emit(SKILLS_TELEMETRY_CHANNEL, event)
		} catch {}
	}

	const reportLoad: SkillLoadReporter = (fact) => {
		publish({
			event: "loaded",
			trigger: fact.trigger,
			name: fact.name,
			success: fact.success,
			// Every failed load has no source, even when a skill file was found.
			...(fact.success && fact.entryPath ? { source: sourceOf(fact.entryPath) } : {}),
		})
	}

	// Once per session start, at the first turn: by then pi has resolved the
	// session's skills, prompt-construction has captured the final system
	// prompt at agent_start, and the prompt wrapper has recorded the skill
	// load issues. Read that capture: ctx.getSystemPrompt() rebuilds
	// the whole prompt on every call, which costs real time with many skills.
	let sessionStateSent = false
	pi.on("session_start", (_event, ctx) => {
		sessionStateSent = false
		// pi loads (or reloads) the skills before session_start, so issue
		// counts from an earlier prompt no longer describe them: the next
		// prompt records fresh ones, and a run that starts without a prompt
		// leaves them out.
		clearSessionSkillIssues(ctx.sessionManager.getSessionId())
	})
	pi.on("turn_start", (_event, ctx) => {
		if (sessionStateSent) return
		sessionStateSent = true
		const counts: Record<SkillSource, number> = { bundled: 0, harness: 0, external: 0 }
		for (const skill of options.listSessionSkills()) counts[sourceOf(skill.filePath)] += 1
		const sessionId = ctx.sessionManager.getSessionId()
		const systemPrompt = getSessionSystemPrompt(sessionId) ?? ""
		// Recorded when the session was prompted (skill-issues.ts); absent if
		// this run did not start from a prompt, and then left out, not 0.
		const issues = getSessionSkillIssues(sessionId)
		const issueTotal = issues ? SKILL_ISSUE_KINDS.reduce((sum, kind) => sum + (issues[kind] ?? 0), 0) : undefined
		publish({
			event: "session_state",
			counts,
			catalogChars: measureSkillsCatalog(systemPrompt),
			...(issueTotal !== undefined ? { issueTotal } : {}),
		})
		for (const kind of SKILL_ISSUE_KINDS) {
			const count = issues?.[kind]
			if (count) publish({ event: "issue", kind, count })
		}
	})

	// `/skill:<name>` (pi expands it after input handlers) and the ACP
	// server's "Invoking skill: <name>" rewrite. pi expands only names it
	// has a skill command for, so a missing command is a failed load.
	pi.on("input", (event) => {
		if (event.source === "extension" || typeof event.text !== "string") return
		const invoked = parseSkillCommand(event.text)
		if (!invoked) return
		const lookupName = piSkillLookupName(event.text, invoked.name)
		const command = pi.getCommands().find((c) => c.source === "skill" && c.name === `skill:${lookupName}`)
		reportLoad({
			trigger: "user",
			name: invoked.name,
			success: command !== undefined,
			...(command?.sourceInfo.path ? { entryPath: command.sourceInfo.path } : {}),
		})
	})

	return reportLoad
}

/** Match pi's `_expandSkillCommand` lookup for the raw form: its name ends at
 *  the first literal SPACE, not at a newline. Only lookup success and path use
 *  this name; the published name comes from the shared parser, so arguments
 *  after a newline never become prompt text in the telemetry payload. */
function piSkillLookupName(text: string, parsedName: string): string {
	if (!text.startsWith("/skill:")) return parsedName
	const spaceIndex = text.indexOf(" ")
	return spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex)
}
