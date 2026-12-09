import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent"

export const FERMENT_RUN_ENTRY = "kimchi_ferment_run"

export type FermentRunOutcome = "pr_opened" | "stopped" | "replaced" | "session_ended"

export interface FermentRun {
	id: string
	objective: string
	trigger: "command" | "plan_review" | "onboarding"
	startedAt: string
	startHead: string | null
	switchedToAuto: boolean
	pullRequestUrl?: string
	outcome?: FermentRunOutcome
}

const activeRuns = new Map<string, FermentRun>()
const outcomes = new Set<FermentRunOutcome>(["pr_opened", "stopped", "replaced", "session_ended"])

function isFermentRun(value: unknown): value is FermentRun {
	if (!value || typeof value !== "object") return false
	const run = value as Partial<FermentRun>
	return (
		typeof run.id === "string" &&
		typeof run.objective === "string" &&
		(run.trigger === "command" || run.trigger === "plan_review" || run.trigger === "onboarding") &&
		typeof run.startedAt === "string" &&
		(typeof run.startHead === "string" || run.startHead === null) &&
		typeof run.switchedToAuto === "boolean" &&
		(run.outcome === undefined || outcomes.has(run.outcome)) &&
		(run.pullRequestUrl === undefined || typeof run.pullRequestUrl === "string")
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
	if (run && !run.outcome) activeRuns.set(sessionId, run)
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

export function endFermentRun(
	pi: ExtensionAPI,
	sessionId: string,
	run: FermentRun,
	outcome: FermentRunOutcome,
): FermentRun {
	const ended = { ...run, outcome }
	appendFermentRun(pi, sessionId, ended)
	return ended
}

export function clearFermentRun(sessionId: string): void {
	activeRuns.delete(sessionId)
}
