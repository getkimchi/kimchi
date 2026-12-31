import { readFileSync } from "node:fs"
import { join } from "node:path"
import { debugWorkAttribution } from "@getkimchi/kimchi-bridge/reconcile"
import { writeFileAtomic } from "../../config/json.js"
import type { WorkerUnavailableReason } from "./reconcile-worker-launch.js"

export type ReconciliationInlineReason = WorkerUnavailableReason | "no-epoch" | "spawn" | "handshake" | "crashes"
/** Why a packaged build is waiting for its background worker instead of reconciling in the session. */
export type ReconciliationDeferredReason = Exclude<ReconciliationInlineReason, "seam" | "source-run" | "no-epoch">

/** The pass channels reported by the inline pass and the worker wire protocol. */
export type ReconciliationFailureChannel = "files" | "pull-requests" | "costs" | "continuations" | "reporting"

/** One channel that ended its last pass as failed, with the error it carried. */
export interface ReconciliationChannelFailure {
	channel: ReconciliationFailureChannel
	error?: string
}

const failureChannels = new Set<ReconciliationFailureChannel>([
	"files",
	"pull-requests",
	"costs",
	"continuations",
	"reporting",
])

export function isReconciliationFailureChannel(value: unknown): value is ReconciliationFailureChannel {
	return typeof value === "string" && (failureChannels as ReadonlySet<string>).has(value)
}

export interface ReconciliationStatus {
	version: 1
	/** The Kimchi process that holds the reconciliation lease and wrote this file. */
	pid: number
	mode: "worker" | "inline" | "deferred"
	/** Present only when mode is "inline". */
	inlineReason?: ReconciliationInlineReason
	/** Present only when mode is "deferred": the pass did not run and will be retried. */
	deferredReason?: ReconciliationDeferredReason
	/** Present only when mode is "worker" and the child was alive when the file was written. */
	worker?: { pid: number; build: string }
	/** Epoch milliseconds: when the last pass that completed without a failed channel finished. Absent until one has. */
	lastPassAt?: number
	/** How the most recent pass ended. */
	lastPassOutcome: "completed" | "canceled" | "failed"
	/** Channels that failed in the most recent pass, with their errors. */
	failedChannels?: ReconciliationChannelFailure[]
	/** Worker crashes inside the current crash window. */
	recentCrashes: number
	/** Epoch milliseconds of this write. */
	updatedAt: number
}

export const RECONCILIATION_STALE_MS = 3 * 60_000

const deferredReasons = new Set<ReconciliationDeferredReason>([
	"unpinned",
	"no-worker-file",
	"build-mismatch",
	"spawn",
	"handshake",
	"crashes",
])

const inlineReasons = new Set<ReconciliationInlineReason>([
	"seam",
	"source-run",
	"unpinned",
	"no-worker-file",
	"build-mismatch",
	"no-epoch",
	"spawn",
	"handshake",
	"crashes",
])

export function reconciliationStatusPath(agentDir: string): string {
	return join(agentDir, "work-attribution", "worker-status.json")
}

export function writeReconciliationStatus(agentDir: string, status: ReconciliationStatus): void {
	try {
		writeFileAtomic(reconciliationStatusPath(agentDir), `${JSON.stringify(status, null, 2)}\n`)
	} catch (error) {
		debugWorkAttribution("Could not write reconciliation status: %o", error)
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value)
}

function isPid(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0
}

function isInlineReason(value: unknown): value is ReconciliationInlineReason {
	return typeof value === "string" && (inlineReasons as ReadonlySet<string>).has(value)
}

function isDeferredReason(value: unknown): value is ReconciliationDeferredReason {
	return typeof value === "string" && (deferredReasons as ReadonlySet<string>).has(value)
}

function processRunning(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return isObject(error) && error.code === "EPERM"
	}
}

function parseStatus(value: unknown): ReconciliationStatus | undefined {
	if (!isObject(value) || value.version !== 1 || !isPid(value.pid)) return undefined
	if (value.mode !== "worker" && value.mode !== "inline" && value.mode !== "deferred") return undefined
	if (
		value.lastPassOutcome !== "completed" &&
		value.lastPassOutcome !== "canceled" &&
		value.lastPassOutcome !== "failed"
	)
		return undefined
	if (
		typeof value.recentCrashes !== "number" ||
		!Number.isInteger(value.recentCrashes) ||
		value.recentCrashes < 0 ||
		!isTimestamp(value.updatedAt)
	)
		return undefined
	if (value.lastPassAt !== undefined && !isTimestamp(value.lastPassAt)) return undefined
	if (value.failedChannels !== undefined) {
		if (!Array.isArray(value.failedChannels)) return undefined
		for (const failure of value.failedChannels) {
			if (!isObject(failure) || !isReconciliationFailureChannel(failure.channel)) return undefined
			if (failure.error !== undefined && typeof failure.error !== "string") return undefined
		}
	}
	if (value.inlineReason !== undefined && (!isInlineReason(value.inlineReason) || value.mode !== "inline"))
		return undefined
	if (value.deferredReason !== undefined && (!isDeferredReason(value.deferredReason) || value.mode !== "deferred"))
		return undefined
	const worker = value.worker
	if (worker !== undefined) {
		if (value.mode !== "worker" || !isObject(worker) || !isPid(worker.pid)) return undefined
		if (typeof worker.build !== "string") return undefined
	}
	const failedChannels = value.failedChannels?.map((failure) => ({
		channel: (failure as ReconciliationChannelFailure).channel,
		...(failure.error === undefined ? {} : { error: failure.error as string }),
	}))
	const status: ReconciliationStatus = {
		version: 1,
		pid: value.pid,
		mode: value.mode,
		...(value.inlineReason === undefined ? {} : { inlineReason: value.inlineReason }),
		...(value.deferredReason === undefined ? {} : { deferredReason: value.deferredReason }),
		...(worker === undefined ? {} : { worker: { pid: worker.pid as number, build: worker.build as string } }),
		...(value.lastPassAt === undefined ? {} : { lastPassAt: value.lastPassAt }),
		lastPassOutcome: value.lastPassOutcome,
		...(failedChannels?.length ? { failedChannels } : {}),
		recentCrashes: value.recentCrashes,
		updatedAt: value.updatedAt,
	}
	return status
}

export function readReconciliationStatus(agentDir: string): ReconciliationStatus | undefined {
	try {
		const status = parseStatus(JSON.parse(readFileSync(reconciliationStatusPath(agentDir), "utf8")))
		if (!status || !processRunning(status.pid)) return undefined
		if (status.worker && !processRunning(status.worker.pid)) {
			const { worker: _worker, ...withoutWorker } = status
			return withoutWorker
		}
		return status
	} catch {
		return undefined
	}
}

export function reconciliationHealth(
	status: ReconciliationStatus | undefined,
	supervisorStartedAt: number | undefined,
	now: number,
): { stale: boolean; staleForMs?: number } {
	if (supervisorStartedAt === undefined) return { stale: false }
	const reference = Math.max(status?.lastPassAt ?? 0, supervisorStartedAt)
	const staleForMs = now - reference
	return staleForMs > RECONCILIATION_STALE_MS ? { stale: true, staleForMs } : { stale: false }
}

export function formatReconciliationDuration(ms: number): string {
	if (ms < 60_000) {
		const seconds = Math.max(0, Math.floor(ms / 1000))
		return `${seconds} ${seconds === 1 ? "second" : "seconds"}`
	}
	const minutes = Math.floor(ms / 60_000)
	return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`
}

export function reconciliationStaleWarning(staleForMs = 0): string {
	return `Work and PR data may be out of date: no reconciliation pass has completed successfully for ${formatReconciliationDuration(staleForMs)}.`
}
