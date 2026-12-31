import { wrapTextWithAnsi } from "@earendil-works/pi-tui"
import type { readOutboxStatus } from "@getkimchi/kimchi-bridge/ledger"
import {
	inUploadWindow,
	type LimitNotices,
	type PendingRepository,
	type ReportingRepository,
	type ReportingState,
	type ServerLimit,
} from "@getkimchi/kimchi-bridge/reconcile"
import type { PrReportingConsent } from "../../config.js"
import {
	formatReconciliationDuration,
	type ReconciliationChannelFailure,
	type ReconciliationFailureChannel,
	type ReconciliationInlineReason,
	type ReconciliationStatus,
	reconciliationStaleWarning,
} from "../work-attribution/reconcile-status.js"

const name = (repository: ReportingRepository) => repository.name ?? `${repository.host} repository ${repository.id}`
const formatCount = (count: number) => count.toLocaleString("en-US")
const plural = (count: number, noun: string) => `${formatCount(count)} ${noun}${count === 1 ? "" : "s"}`

const failureChannelTexts: Record<ReconciliationFailureChannel, string> = {
	files: "files reconciliation",
	"pull-requests": "pull-request lookup",
	costs: "billing cost refresh",
	continuations: "continuation repair",
	reporting: "PR cost reporting",
}

const retryableFailureErrors = new Set([
	"the pass exceeded its deadline",
	"the pass ended without reporting the channel",
])

/** Worker/pass conditions that clear on their own; kept in worker-status.json, not shown as problems. */
function isRetryableFailure(error: string | undefined): boolean {
	return (
		error !== undefined &&
		(retryableFailureErrors.has(error) || error.startsWith("the parent lease heartbeat was last seen "))
	)
}

function failureTexts(failures: ReconciliationChannelFailure[]): string[] {
	const grouped = new Map<string, ReconciliationFailureChannel[]>()
	for (const failure of failures) {
		if (isRetryableFailure(failure.error)) continue
		const error = failure.error ?? ""
		const channels = grouped.get(error) ?? []
		if (!channels.includes(failure.channel)) channels.push(failure.channel)
		grouped.set(error, channels)
	}
	return [...grouped].map(([error, channels]) => {
		const names = channels.map((channel) => failureChannelTexts[channel]).join(", ")
		return `Reconciliation failed in ${names}${error ? `: ${error}` : ""}`
	})
}

const inlineReasonTexts: Record<ReconciliationInlineReason, string> = {
	seam: "test setting",
	"source-run": "not a packaged build",
	unpinned: "development build of the bridge library",
	"no-worker-file": "this install has no worker file",
	"build-mismatch": "the worker file belongs to another version (an update may be in progress)",
	"no-epoch": "the ledger could not grant a writer epoch",
	spawn: "the worker could not start",
	handshake: "the worker refused to start",
	crashes: "the worker crashed repeatedly",
}

function inAbout(ms: number): string {
	if (ms <= 0) return "at the next upload"
	const minutes = Math.max(1, Math.round(ms / 60_000))
	return `in about ${minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`}`
}

function reached(limit: ServerLimit): string {
	const values =
		limit.current !== undefined && limit.maximum !== undefined
			? ` ${formatCount(limit.current)} of ${formatCount(limit.maximum)}`
			: ""
	return `${limit.scope ?? "server"} limit reached${limit.limit ? ` (${limit.limit}${values})` : ""}`
}

/** A snapshot limit in a dimension trimming can shrink is retried with a smaller snapshot. */
function shrinking({ limit, learned }: PendingRepository): boolean {
	return (
		limit?.scope === "snapshot" &&
		(limit.limit === "requests" || limit.limit === "pullRequests" || limit.limit === "bytes") &&
		learned?.[limit.limit] !== undefined
	)
}

const owner = (limit: ServerLimit) =>
	limit.scope === "contributor" ? "your account in this organization" : "this organization"
const paused = (limit: ServerLimit) =>
	`PR cost reporting paused for ${owner(limit)}: limit reached. Ask an admin to free space or wait.`

/** One-time notices: an account pause, or a repository that is only partly reported. */
export function limitNoticeTexts(notices: LimitNotices): string[] {
	return [
		...new Set(notices.pauses.map(paused)),
		...notices.repositories.map(
			(repository) =>
				`PR costs for ${name(repository)} are partially reported: limit reached. See /pr-reporting status.`,
		),
	]
}

/** Lines fit a 60-column TUI, which pads notifications by one column on each side. */
const WIDTH = 58
/** "Repositories" and a three-space gutter. */
const LABEL_WIDTH = 15

/** A label and its values, each starting a line of the value column. */
const row = (label: string, ...values: string[]) =>
	values
		.flatMap((value) => wrapTextWithAnsi(value, WIDTH - LABEL_WIDTH))
		.map((line, index) => `${(index ? "" : label).padEnd(LABEL_WIDTH)}${line}`)
/** Section text wrapped two columns in; `first` starts its first line. */
const wrap = (text: string, first: string) =>
	wrapTextWithAnsi(text, WIDTH - 2).map((line, index) => `${index ? "  " : first}${line}`)

/** The config-owned consent choice, with telemetry's effective state resolved by the caller. */
export interface ReportingConsentView {
	value: PrReportingConsent
	telemetryEnabled: boolean
	/**
	 * Set while uploads wait for the saved choice to be settled: `pending` when its write to the
	 * legacy state has not landed, `mismatch` when that state was changed outside this session.
	 */
	paused?: { stored: PrReportingConsent; hold: "pending" | "mismatch" }
	/** Mandatory Cost to PR policy state, independent of the saved choice and ordinary telemetry. */
	enforcement?: "on" | "off"
	/** A recognized enforcement policy whose activation is not reflected by the upload gate. */
	enforcementError?: string
}

function consentLabel(state: ReportingState, consent: ReportingConsentView | undefined): string {
	if (consent?.enforcementError && consent.value === "off") return "Blocked (enforcement state invalid)"
	if (!consent)
		return `${state.enabled ? "Enabled" : "Disabled"} (${state.followsTelemetry ? "SaaS default" : "explicit choice"})`
	if (consent.enforcement) return `${consent.enforcement === "on" ? "Enabled" : "Disabled"} (enforced by organization)`
	if (consent.paused) {
		return consent.paused.hold === "pending"
			? `Paused (saved choice "${consent.paused.stored}" not applied yet)`
			: "Paused (choice changed outside this session)"
	}
	if (consent.value === "on") return "Enabled (from config)"
	if (consent.value === "off") return "Disabled (from config)"
	return `${consent.telemetryEnabled ? "Enabled" : "Disabled"} (from config, follows telemetry)`
}

/**
 * The `/pr-reporting status` text. `skipReason` describes this session, not the saved choice. Server limits and
 * delivery problems come first and make it a warning; skipped history alone is information, because the other
 * requests still report. `consent` is the config-owned choice once it exists — the state.json value it replaced
 * stays the display source until then.
 */
export function statusText(
	state: ReportingState,
	skipReason: string | undefined,
	now = Date.now(),
	outbox: ReturnType<typeof readOutboxStatus> = [],
	consent?: ReportingConsentView,
	reconciliation?: {
		status?: ReconciliationStatus
		stale: boolean
		staleForMs?: number
		running: boolean
	},
): { text: string; warning: boolean } {
	const events = outbox.reduce(
		(total, status) => ({
			pending: total.pending + status.pending,
			blocked: total.blocked + status.blocked,
			acknowledged: total.acknowledged + status.acknowledged,
			batches: total.batches + status.batches,
			lastAcknowledgedAt: Math.max(total.lastAcknowledgedAt, status.lastAcknowledgedAt ?? 0),
		}),
		{ pending: 0, blocked: 0, acknowledged: 0, batches: 0, lastAcknowledgedAt: 0 },
	)
	const retryAt = Math.min(
		...outbox.flatMap((status) => (status.retry && status.retry.retryAt > now ? [status.retry.retryAt] : [])),
	)
	const entries = Object.values(state.entries)
	// A body frozen into its note keeps no inline bytes: pendingId is the presence signal.
	const pending = entries.filter((entry) => entry.pending || entry.pendingId)
	const waiting = pending.filter((entry) => inUploadWindow(entry, now)).length
	const acknowledged = entries.filter((entry) => entry.lastAcknowledgedAt).length
	const reconciliationValues = () => {
		const status = reconciliation?.status
		if (!status) return ["Starting"]
		let value =
			status.mode === "worker"
				? `Background worker${status.worker ? ` (pid ${status.worker.pid})` : ""}`
				: status.mode === "deferred"
					? `Waiting for the background worker${status.deferredReason ? `: ${inlineReasonTexts[status.deferredReason]}` : ""}`
					: `In this session${status.inlineReason ? `: ${inlineReasonTexts[status.inlineReason]}` : ""}`
		if (status.pid !== process.pid) value += ` · run by another Kimchi session (pid ${status.pid})`
		return [
			value,
			...(status.lastPassAt === undefined
				? []
				: [`Last pass ${formatReconciliationDuration(now - status.lastPassAt)} ago`]),
			...(status.lastPassOutcome === "failed"
				? [
						`Last pass failed${
							status.failedChannels?.length
								? `: ${status.failedChannels.map((failure) => failureChannelTexts[failure.channel]).join(", ")}`
								: ""
						}`,
					]
				: []),
		]
	}
	const problems = [
		...(consent?.enforcementError ? [consent.enforcementError] : []),
		// The advice is long, so the retry time keeps a line of its own.
		...Object.values(state.paused ?? {}).map(
			(pause) =>
				`PR cost reporting paused for ${owner(pause.limit)}: ${reached(pause.limit)}. Ask an admin to free space or wait.\nNext try ${inAbout(pause.retryAt - now)}.`,
		),
		...entries.flatMap((entry) => {
			const lines: string[] = []
			if (entry.limit)
				lines.push(
					`${name(entry.repository)}: ${reached(entry.limit)}. ${shrinking(entry) ? "Sending a smaller snapshot" : "Not reported; next try"} ${inAbout(entry.retryAt - now)}.`,
				)
			if (entry.trimmed)
				lines.push(
					`${name(entry.repository)} is partially reported: ${plural(entry.trimmed, "request")} left out to fit the upload limits.`,
				)
			return lines
		}),
		...new Set(
			[
				state.error,
				...pending.map((entry) => entry.lastError),
				...outbox.flatMap((status) =>
					status.retry ? [status.retry.error ?? "A previous PR cost event upload failed"] : [],
				),
			].filter((value): value is string => value !== undefined),
		),
		...(events.blocked ? [`${plural(events.blocked, "event")} blocked; retained locally.`] : []),
		...(reconciliation?.status?.lastPassOutcome === "failed"
			? failureTexts(reconciliation.status.failedChannels ?? [])
			: []),
		...(reconciliation?.stale ? [reconciliationStaleWarning(reconciliation.staleForMs)] : []),
	]
	const sections = [
		...(problems.length ? [["Delivery problems", ...problems.flatMap((problem) => wrap(problem, "- "))]] : []),
		[
			...row("PR reporting", consentLabel(state, consent)),
			...(skipReason ? row("This session", "No uploads; local attribution continues", `Reason: ${skipReason}`) : []),
			...(reconciliation?.running ? row("Reconciliation", ...reconciliationValues()) : []),
			...row(
				"Repositories",
				`${formatCount(pending.length)} queued · ${formatCount(acknowledged)} acknowledged`,
				...(waiting ? [`${formatCount(waiting)} waiting for the 5-minute upload window`] : []),
			),
			...(outbox.length
				? row(
						"Events",
						`${formatCount(events.pending)} queued · ${formatCount(events.acknowledged)} acknowledged`,
						...(events.batches ? [`${plural(events.batches, "frozen batch")} awaiting acknowledgement`] : []),
					)
				: []),
			...(Number.isFinite(retryAt) ? row("Event retry", inAbout(retryAt - now)) : []),
			...(events.lastAcknowledgedAt ? row("Last event ACK", new Date(events.lastAcknowledgedAt).toISOString()) : []),
		],
		...(state.skippedRequests
			? [
					[
						"History coverage incomplete",
						...wrap(
							`${plural(state.skippedRequests, "request")} skipped without original account or repository evidence. Other requests are still reported.`,
							"  ",
						),
					],
				]
			: []),
	]
	return { text: sections.map((lines) => lines.join("\n")).join("\n\n"), warning: problems.length > 0 }
}
