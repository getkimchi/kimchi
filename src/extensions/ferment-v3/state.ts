import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent"
import { fermentRunEnded } from "./telemetry.js"

export const FERMENT_RUN_ENTRY = "kimchi_ferment_run"

export type FermentRunPhase = "working" | "opening_pr" | "ended"
export type FermentRunOutcome =
	| "pr_opened"
	| "no_changes"
	| "no_repository"
	| "pr_failed"
	| "replaced"
	| "session_ended"

export interface FermentRun {
	id: string
	objective: string
	trigger: "command" | "plan_review" | "onboarding"
	startedAt: string
	/**
	 * `root` is the checkout's top level; `fingerprint` hashes its uncommitted changes when the run started.
	 * Null when the checkout couldn't be read at the start (no repository, no commits, a timeout).
	 */
	baseline: { head: string; branch: string | null; root: string; fingerprint: string } | null
	phase: FermentRunPhase
	switchedToAuto: boolean
	pullRequestUrl?: string
	outcome?: FermentRunOutcome
}

const activeRuns = new Map<string, FermentRun>()

function isBaseline(value: unknown): value is FermentRun["baseline"] {
	if (value === null) return true
	if (!value || typeof value !== "object") return false
	const baseline = value as Partial<NonNullable<FermentRun["baseline"]>>
	return (
		typeof baseline.head === "string" &&
		(typeof baseline.branch === "string" || baseline.branch === null) &&
		typeof baseline.root === "string" &&
		typeof baseline.fingerprint === "string"
	)
}

function isFermentRun(value: unknown): value is FermentRun {
	if (!value || typeof value !== "object") return false
	const run = value as Partial<FermentRun>
	return (
		typeof run.id === "string" &&
		typeof run.objective === "string" &&
		(run.trigger === "command" || run.trigger === "plan_review" || run.trigger === "onboarding") &&
		typeof run.startedAt === "string" &&
		isBaseline(run.baseline) &&
		(run.phase === "working" || run.phase === "opening_pr" || run.phase === "ended") &&
		typeof run.switchedToAuto === "boolean"
	)
}

export function latestFermentRun(entries: readonly SessionEntry[]): FermentRun | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]
		if (entry.type !== "custom" || entry.customType !== FERMENT_RUN_ENTRY || !isFermentRun(entry.data)) continue
		return entry.data
	}
	return undefined
}

export function currentFermentRun(sessionId: string): FermentRun | undefined {
	return activeRuns.get(sessionId)
}

export function setCurrentFermentRun(sessionId: string, run: FermentRun | undefined): void {
	if (run && run.phase !== "ended") activeRuns.set(sessionId, run)
	else activeRuns.delete(sessionId)
}

export function restoreFermentRun(sessionId: string, entries: readonly SessionEntry[]): FermentRun | undefined {
	const run = latestFermentRun(entries)
	setCurrentFermentRun(sessionId, run)
	return run
}

export function isFermentRunActive(sessionId: string): boolean {
	return activeRuns.has(sessionId)
}

export function appendFermentRun(pi: ExtensionAPI, sessionId: string, run: FermentRun): void {
	pi.appendEntry(FERMENT_RUN_ENTRY, run)
	setCurrentFermentRun(sessionId, run)
}

function withPhase(run: FermentRun, phase: FermentRunPhase, outcome?: FermentRunOutcome): FermentRun {
	return outcome ? { ...run, phase, outcome } : { ...run, phase }
}

/** Switch the in-memory run without persisting it; the caller returns the entry (`agent_before_settle`). */
export function stageFermentRun(
	sessionId: string,
	run: FermentRun,
	phase: FermentRunPhase,
	outcome?: FermentRunOutcome,
): FermentRun {
	const next = withPhase(run, phase, outcome)
	setCurrentFermentRun(sessionId, next)
	return next
}

/** Persist the run in another non-final phase and make it the session's current run. */
export function moveFermentRun(
	pi: ExtensionAPI,
	sessionId: string,
	run: FermentRun,
	phase: Exclude<FermentRunPhase, "ended">,
): FermentRun {
	const next = withPhase(run, phase)
	appendFermentRun(pi, sessionId, next)
	return next
}

/** Persist the run as ended and emit its one `ferment.run.ended` event, even when persisting fails. */
export function endFermentRun(
	pi: ExtensionAPI,
	sessionId: string,
	run: FermentRun,
	outcome: FermentRunOutcome,
): FermentRun {
	const ended = withPhase(run, "ended", outcome)
	try {
		appendFermentRun(pi, sessionId, ended)
	} finally {
		fermentRunEnded(pi, ended, outcome)
	}
	return ended
}

export function clearFermentRun(sessionId: string): void {
	activeRuns.delete(sessionId)
}
