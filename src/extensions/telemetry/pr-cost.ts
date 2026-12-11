import { readEffectiveTelemetryConfig } from "../../telemetry-policy.js"
import type { WorkSegment } from "../work-attribution.js"
import { nowNano } from "./helpers.js"
import { _getTelemetryCtx } from "./index.js"

export type PRCostMetric =
	| { kind: "matching"; outcome: WorkSegment["attribution"] | "failed" | "limited" }
	| { kind: "delivery"; outcome: "success" | "failed" | "canceled" }
	| { kind: "workerFailure"; outcome: "crash" | "protocol" | "timeout" }
	| { kind: "workerFallback"; outcome: "spawn" | "handshake" | "crashes" }
	/** snapshotRequests and snapshotBytes describe the largest snapshot queued in a reporting pass. */
	| { kind: "unpriced" | "queueDepth" | "snapshotRequests" | "snapshotBytes"; value: number }
	| { kind: "reconciliation" }

/** Accept counts and fixed outcomes only; identifiers and error text never enter metric labels. */
export function trackPRCostMetric(metric: PRCostMetric): void {
	const ctx = _getTelemetryCtx()
	if (!ctx) return
	const consent = readEffectiveTelemetryConfig()
	if (!ctx.config.enabled || !ctx.config.metricsEndpoint || !consent.enabled) {
		ctx.cumulative.prCost = undefined
		return
	}
	if (ctx.cumulative.prCost?.consentVersion !== consent.consentVersion) ctx.cumulative.prCost = undefined
	ctx.cumulative.prCost ??= {
		matching: {},
		delivery: {},
		startTimeUnixNano: nowNano(),
		consentVersion: consent.consentVersion,
	}
	const state = ctx.cumulative.prCost
	if (
		metric.kind === "matching" ||
		metric.kind === "delivery" ||
		metric.kind === "workerFailure" ||
		metric.kind === "workerFallback"
	) {
		const counts: Partial<Record<typeof metric.outcome, number>> | undefined = state[metric.kind]
		if (counts) counts[metric.outcome] = (counts[metric.outcome] ?? 0) + 1
		else state[metric.kind] = { [metric.outcome]: 1 }
	} else if (metric.kind === "reconciliation") state.reconciliationStartedAt = Date.now()
	else if (Number.isSafeInteger(metric.value) && metric.value >= 0) state[metric.kind] = metric.value
}
