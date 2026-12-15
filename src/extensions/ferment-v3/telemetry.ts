import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { endFermentRun, type FermentRun, type FermentRunOutcome } from "./state.js"

export const FERMENT_V3_TELEMETRY_CHANNEL = "ferment-v3:telemetry"

export type FermentRunTelemetryEvent =
	| {
			name: "ferment_v3.started"
			attributes: {
				run_id: string
				trigger: FermentRun["trigger"]
				switched_to_auto: boolean
				replaced_previous: boolean
			}
	  }
	| {
			name: "ferment_v3.pr_opened"
			// pr_url is the provider's own PR URL, sent only when the user's PR-reporting choice allows
			// it; the key is absent otherwise, leaving the event exactly what it is without consent.
			attributes: { run_id: string; provider: "github" | "gitlab"; reused_existing: boolean; pr_url?: string }
	  }
	| {
			name: "ferment_v3.pr_watch_started"
			// No failure reason: the error text can hold PR URLs, local paths and provider output. It stays local.
			attributes: { run_id: string; ok: boolean }
	  }
	| {
			name: "ferment_v3.ended"
			attributes: { run_id: string; outcome: FermentRunOutcome; duration_ms: number }
	  }

function emit(pi: ExtensionAPI, event: FermentRunTelemetryEvent): void {
	try {
		pi.events.emit(FERMENT_V3_TELEMETRY_CHANNEL, event)
	} catch {
		// Telemetry is best-effort and must not change the run lifecycle.
	}
}

export function fermentRunStarted(pi: ExtensionAPI, run: FermentRun, replacedPrevious: boolean): void {
	emit(pi, {
		name: "ferment_v3.started",
		attributes: {
			run_id: run.id,
			trigger: run.trigger,
			switched_to_auto: run.switchedToAuto,
			replaced_previous: replacedPrevious,
		},
	})
}

export function fermentRunPrOpened(
	pi: ExtensionAPI,
	run: FermentRun,
	provider: "github" | "gitlab",
	reusedExisting: boolean,
	includePrUrl: boolean,
): void {
	const prUrl = includePrUrl ? run.pullRequestUrl : undefined
	emit(pi, {
		name: "ferment_v3.pr_opened",
		attributes: {
			run_id: run.id,
			provider,
			reused_existing: reusedExisting,
			...(prUrl === undefined ? {} : { pr_url: prUrl }),
		},
	})
}

export function fermentRunPrWatchStarted(pi: ExtensionAPI, run: FermentRun, result: { ok: boolean }): void {
	emit(pi, {
		name: "ferment_v3.pr_watch_started",
		attributes: { run_id: run.id, ok: result.ok },
	})
}

function fermentRunEnded(pi: ExtensionAPI, run: FermentRun, outcome: FermentRunOutcome): void {
	emit(pi, {
		name: "ferment_v3.ended",
		attributes: {
			run_id: run.id,
			outcome,
			duration_ms: Math.max(0, Date.now() - Date.parse(run.startedAt)),
		},
	})
}

/** End a run: report it while the run is still active, so telemetry tags a ferment session, then record the end. */
export function finishFermentRun(
	pi: ExtensionAPI,
	sessionId: string,
	run: FermentRun,
	outcome: FermentRunOutcome,
): FermentRun {
	fermentRunEnded(pi, run, outcome)
	return endFermentRun(pi, sessionId, run, outcome)
}
