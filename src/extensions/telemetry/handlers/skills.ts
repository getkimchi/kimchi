/**
 * Translate skill usage facts (skills-manager, `skills:telemetry` channel)
 * into OTLP records. Every field is validated and copied explicitly, so
 * extra payload properties never reach the wire.
 *
 * PostHog-only usage analytics: how many skills sessions have and from
 * where, which kinds of load issues they hit, and how skills get loaded.
 * No ClickHouse sink.
 */
import type { SkillRootKind } from "../../../shared/skill-discovery/resolve-skill-roots.js"
import { SKILL_ISSUE_KINDS } from "../../skills-manager/skill-issues.js"
import type { SkillLoadTrigger } from "../../skills-manager/telemetry-events.js"
import type { TelemetryContext } from "../session-context.js"

export const SKILLS_TELEMETRY_RECORDS = {
	SESSION_STATE: "skills.session_state",
	ISSUE: "skill.issue",
	LOADED: "skill.loaded",
} as const

/**
 * The skills shipped in `resources/skills/`: the only names ever exported.
 * Other skill names are written by users and can name companies, customers
 * or internal systems, so a skill's name is sent only when it is one of
 * these AND the skill was loaded from the bundled source (a user skill can
 * reuse a bundled name). A test keeps this list equal to the folder.
 */
export const BUNDLED_SKILL_NAMES: ReadonlySet<string> = new Set([
	"create-skill",
	"dap-debugging",
	"docx",
	"improve",
	"kimchi-tmux",
	"open-pr",
	"pdf",
	"pptx",
	"xlsx",
])

const SOURCES: readonly SkillRootKind[] = ["bundled", "harness", "agent", "config", "project"]
const TRIGGERS: readonly SkillLoadTrigger[] = ["model", "autoload", "user"]

function asRecord(raw: unknown): Record<string, unknown> | undefined {
	return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isOneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
	return typeof value === "string" && (values as readonly string[]).includes(value)
}

export function handleSkillsTelemetry(tm: TelemetryContext, raw: unknown): void {
	const payload = asRecord(raw)
	if (payload?.event === "session_state") handleSessionState(tm, payload)
	else if (payload?.event === "issue") handleIssue(tm, payload)
	else if (payload?.event === "loaded") handleLoaded(tm, payload)
}

function handleSessionState(tm: TelemetryContext, payload: Record<string, unknown>): void {
	const counts = asRecord(payload.counts)
	if (!counts || !isCount(payload.catalogChars)) return
	if (!SOURCES.every((source) => isCount(counts[source]))) return
	if (payload.issueCount !== undefined && !isCount(payload.issueCount)) return
	const count = (source: SkillRootKind) => counts[source] as number
	tm.emit(SKILLS_TELEMETRY_RECORDS.SESSION_STATE, {
		"skills.discovered_count": SOURCES.reduce((sum, source) => sum + count(source), 0),
		"skills.count_bundled": count("bundled"),
		"skills.count_harness": count("harness"),
		"skills.count_agent": count("agent"),
		"skills.count_config": count("config"),
		"skills.count_project": count("project"),
		"skills.catalog_chars": payload.catalogChars,
		...(payload.issueCount !== undefined ? { "skills.issue_count": payload.issueCount } : {}),
		turn_index: tm.turnIndex,
	})
}

/** One record per issue kind a session has: the kind is a value, not part
 *  of a property name, so PostHog can break down by it. */
function handleIssue(tm: TelemetryContext, payload: Record<string, unknown>): void {
	if (!isOneOf(payload.kind, SKILL_ISSUE_KINDS) || !isCount(payload.count) || payload.count === 0) return
	tm.emit(SKILLS_TELEMETRY_RECORDS.ISSUE, {
		"skill.issue_kind": payload.kind,
		"skill.issue_count": payload.count,
		turn_index: tm.turnIndex,
	})
}

function handleLoaded(tm: TelemetryContext, payload: Record<string, unknown>): void {
	if (!isOneOf(payload.trigger, TRIGGERS) || typeof payload.success !== "boolean") return
	if (payload.source !== undefined && !isOneOf(payload.source, SOURCES)) return
	const source = payload.source
	const name =
		source === "bundled" && typeof payload.name === "string" && BUNDLED_SKILL_NAMES.has(payload.name)
			? payload.name
			: undefined
	tm.emit(SKILLS_TELEMETRY_RECORDS.LOADED, {
		"skill.trigger": payload.trigger,
		...(source ? { "skill.source": source } : {}),
		...(name ? { "skill.name": name } : {}),
		"skill.success": payload.success,
		turn_index: tm.turnIndex,
	})
}
