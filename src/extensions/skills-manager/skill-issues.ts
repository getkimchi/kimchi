/**
 * Skill load issues for telemetry: what pi's skill loader reported for a
 * session (the list behind the "[N skill issues]" notice), sorted into a
 * fixed set of kinds.
 *
 * pi keeps the list on the session's resource loader, which extensions
 * cannot reach. A wrapper on AgentSession.prototype.prompt (installed by
 * cli.ts, so it covers TUI, print and ACP sessions) reads it on each prompt
 * and stores the counts under the session id; the skills telemetry reads
 * them at the session's first turn. Reading costs no file access: the
 * loader built the list when it loaded the skills.
 *
 * Privacy: pi's messages hold full paths and, for YAML errors, lines of the
 * skill file. Only the kind leaves this module, never a message or a path.
 */
import type { AgentSession, ResourceDiagnostic } from "@earendil-works/pi-coding-agent"

export const SKILL_ISSUE_KINDS = [
	"duplicate_name",
	"invalid_name",
	"description_too_long",
	"missing_description",
	"unreadable",
	"bad_frontmatter",
	"path_missing",
	"path_not_markdown",
	"other",
] as const

export type SkillIssueKind = (typeof SKILL_ISSUE_KINDS)[number]

/** Issue counts by kind; kinds with no issues are absent. */
export type SkillIssueCounts = Partial<Record<SkillIssueKind, number>>

/**
 * Sort one pi skill diagnostic into a kind. The kinds and messages follow
 * pi's skill loader (core/skills.js); skill-issues.test.ts runs that loader
 * on broken skills, so a pi upgrade that changes a message fails the test
 * instead of moving issues into `other` unnoticed.
 */
export function classifySkillDiagnostic(diagnostic: Pick<ResourceDiagnostic, "type" | "message">): SkillIssueKind {
	if (diagnostic.type === "collision") return "duplicate_name"
	const message = diagnostic.message
	if (message.startsWith("name ")) return "invalid_name"
	if (message.startsWith("description exceeds ")) return "description_too_long"
	if (message === "description is required") return "missing_description"
	// skills.js writes "skill path …"; the resource loader writes "Skill path …".
	const lower = message.toLowerCase()
	if (lower === "skill path does not exist") return "path_missing"
	if (lower === "skill path is not a markdown file") return "path_not_markdown"
	// Node file errors: "EACCES: permission denied, open '…'".
	if (/^E[A-Z]+: /.test(message)) return "unreadable"
	// YAML parser errors: "Map keys must be unique at line 2, column 1: …".
	if (/ at line \d+, column \d+/.test(message)) return "bad_frontmatter"
	return "other"
}

export function countSkillIssues(
	diagnostics: readonly Pick<ResourceDiagnostic, "type" | "message">[],
): SkillIssueCounts {
	const counts: SkillIssueCounts = {}
	for (const diagnostic of diagnostics) {
		const kind = classifySkillDiagnostic(diagnostic)
		counts[kind] = (counts[kind] ?? 0) + 1
	}
	return counts
}

// ---------------------------------------------------------------------------
// Per-session store. The ACP server hosts many sessions in one process, so
// the counts are keyed by session id. Bounded: the reader runs at the
// session's first turn, right after the prompt that recorded them, so the
// oldest entries are safe to drop.
// ---------------------------------------------------------------------------

const MAX_RETAINED_SESSIONS = 64

let issuesBySession = new Map<string, SkillIssueCounts>()

export function recordSessionSkillIssues(
	sessionId: string,
	diagnostics: readonly Pick<ResourceDiagnostic, "type" | "message">[],
): void {
	issuesBySession.delete(sessionId)
	issuesBySession.set(sessionId, countSkillIssues(diagnostics))
	while (issuesBySession.size > MAX_RETAINED_SESSIONS) {
		const oldest = issuesBySession.keys().next().value
		if (oldest === undefined) break
		issuesBySession.delete(oldest)
	}
}

/** The session's issue counts, or `undefined` when none were recorded. */
export function getSessionSkillIssues(sessionId: string): SkillIssueCounts | undefined {
	return issuesBySession.get(sessionId)
}

/** Forget a session's counts: its skills were reloaded (session_start), so
 *  the counts from its last prompt no longer describe them. */
export function clearSessionSkillIssues(sessionId: string): void {
	issuesBySession.delete(sessionId)
}

/** @internal Test helper. */
export function _resetSessionSkillIssues(): void {
	issuesBySession = new Map()
}

type ObservedSession = Pick<AgentSession, "prompt" | "resourceLoader" | "sessionManager">

/**
 * Record each session's skill issues when it is prompted. Never throws into
 * the prompt: telemetry must not break a turn.
 */
export function observeSessionSkillIssues(proto: Pick<AgentSession, "prompt">): void {
	const original = proto.prompt
	const wrapped: AgentSession["prompt"] = function (this: ObservedSession, text, options) {
		try {
			recordSessionSkillIssues(this.sessionManager.getSessionId(), this.resourceLoader.getSkills().diagnostics)
		} catch {}
		return original.call(this, text, options)
	}
	proto.prompt = wrapped
}
