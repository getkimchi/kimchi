import type { PendingRepository, ReportingState } from "@getkimchi/kimchi-bridge/reconcile"
import { describe, expect, it } from "vitest"
import type { ReconciliationStatus } from "../work-attribution/reconcile-status.js"
import { limitNoticeTexts, statusText } from "./status.js"

const now = Date.UTC(2026, 9, 8, 12)
const account = {
	apiUrl: "https://api.example",
	organizationId: "11111111-1111-4111-8111-111111111111",
	userId: "22222222-2222-4222-8222-222222222222",
}
/**
 * The queue state's composite entry keys, as the bridge's snapshot module derives them:
 * JSON of [apiUrl, organizationId, userId] joined to JSON of [provider, host, id]. Spelled
 * out here because the barrel does not export the key helpers; the literals pin the format.
 */
const accountKeyValue = JSON.stringify([account.apiUrl, account.organizationId, account.userId])
function entry(id: string, fields: Partial<PendingRepository> = {}): [string, PendingRepository] {
	const repository = { provider: "github" as const, host: "github.com", id, name: `example/${id}` }
	return [
		`${accountKeyValue}:${JSON.stringify([repository.provider, repository.host, repository.id])}`,
		{ account, repository, revision: "1", requestHashes: [], attempts: 0, retryAt: 0, ...fields },
	]
}
const pending = {
	schemaVersion: 1 as const,
	producerId: "33333333-3333-4333-8333-333333333333",
	revision: "2",
	generatedAt: new Date(now).toISOString(),
	repository: { provider: "github" as const, host: "github.com", id: "1" },
	pullRequests: [],
	requests: [],
	coverage: { observedRequests: 0, unpricedRequests: 0, historyComplete: true },
}
const state = (entries: [string, PendingRepository][], fields: Partial<ReportingState> = {}): ReportingState => ({
	version: 1,
	enabled: true,
	followsTelemetry: true,
	producerId: "44444444-4444-4444-8444-444444444444",
	entries: Object.fromEntries(entries),
	...fields,
})

const reconciliationStatus = (fields: Partial<ReconciliationStatus> = {}): ReconciliationStatus => ({
	version: 1,
	pid: process.pid,
	mode: "worker",
	lastPassOutcome: "completed",
	recentCrashes: 0,
	updatedAt: now,
	...fields,
})

describe("/pr-reporting status", () => {
	it("shows a live background worker and its last completed pass", () => {
		const status = statusText(state([]), undefined, now, [], undefined, {
			running: true,
			stale: false,
			status: reconciliationStatus({ worker: { pid: 4242, build: "a".repeat(40) }, lastPassAt: now - 30_000 }),
		})
		expect(status.text).toContain("Reconciliation Background worker (pid 4242)")
		expect(status.text).toContain("               Last pass 30 seconds ago")
	})

	it("shows worker mode without a live worker pid", () => {
		const status = statusText(state([]), undefined, now, [], undefined, {
			running: true,
			stale: false,
			status: reconciliationStatus(),
		})
		expect(status.text).toContain("Reconciliation Background worker\n")
	})

	it("explains inline reconciliation", () => {
		const status = statusText(state([]), undefined, now, [], undefined, {
			running: true,
			stale: false,
			status: reconciliationStatus({ mode: "inline", inlineReason: "build-mismatch" }),
		})
		expect(status.text.replace(/\n\s+/g, " ")).toContain(
			"In this session: the worker file belongs to another version (an update may be in progress)",
		)
	})

	it("explains a deferred pass", () => {
		const status = statusText(state([]), undefined, now, [], undefined, {
			running: true,
			stale: false,
			status: reconciliationStatus({ mode: "deferred", deferredReason: "crashes", worker: undefined }),
		})
		expect(status.text.replace(/\n\s+/g, " ")).toContain(
			"Waiting for the background worker: the worker crashed repeatedly",
		)
	})

	it("identifies a status file written by another session", () => {
		const status = statusText(state([]), undefined, now, [], undefined, {
			running: true,
			stale: false,
			status: reconciliationStatus({ pid: process.pid + 1 }),
		})
		expect(status.text.replace(/\n\s+/g, " ")).toContain(`run by another Kimchi session (pid ${process.pid + 1})`)
	})

	it("shows Starting before the first status write", () => {
		const status = statusText(state([]), undefined, now, [], undefined, {
			running: true,
			stale: false,
		})
		expect(status.text).toContain("Reconciliation Starting")
	})

	it("omits the row when reconciliation is not running", () => {
		const status = statusText(state([]), undefined, now, [], undefined, {
			running: false,
			stale: false,
			status: reconciliationStatus(),
		})
		expect(status.text).not.toContain("Reconciliation")
	})

	it("warns when no reconciliation pass has completed successfully", () => {
		const status = statusText(state([]), undefined, now, [], undefined, {
			running: true,
			stale: true,
			staleForMs: 181_000,
		})
		expect(status.warning).toBe(true)
		expect(status.text.replace(/\n\s+/g, " ")).toContain(
			"Work and PR data may be out of date: no reconciliation pass has completed successfully for 3 minutes.",
		)
	})

	it("names the failed reconciliation channel and its error", () => {
		const status = statusText(state([]), undefined, now, [], undefined, {
			running: true,
			stale: false,
			status: reconciliationStatus({
				lastPassOutcome: "failed",
				failedChannels: [{ channel: "files", error: "Work attribution reconciliation time limit exceeded" }],
			}),
		})
		expect(status.warning).toBe(true)
		const text = status.text.replace(/\n\s+/g, " ")
		expect(text).toContain(
			"Reconciliation failed in files reconciliation: Work attribution reconciliation time limit exceeded",
		)
		expect(text).toContain("Last pass failed: files reconciliation")
	})

	it.each([
		"the pass exceeded its deadline",
		"the pass ended without reporting the channel",
		"the parent lease heartbeat was last seen 2001 ms ago; refusing ledger writes",
	])("does not warn about the retryable pass failure %s", (error) => {
		const status = statusText(state([]), undefined, now, [], undefined, {
			running: true,
			stale: false,
			status: reconciliationStatus({
				lastPassOutcome: "failed",
				failedChannels: [
					{ channel: "files", error },
					{ channel: "pull-requests", error },
					{ channel: "reporting", error },
				],
			}),
		})
		expect(status.warning).toBe(false)
		const text = status.text.replace(/\n\s+/g, " ")
		expect(text).not.toContain("Delivery problems")
		expect(text).not.toContain("Reconciliation failed in")
		expect(text).toContain("Last pass failed: files reconciliation, pull-request lookup, PR cost reporting")
	})

	it("groups channels that share one actionable error into one problem line", () => {
		const status = statusText(state([]), undefined, now, [], undefined, {
			running: true,
			stale: false,
			status: reconciliationStatus({
				lastPassOutcome: "failed",
				failedChannels: [
					{ channel: "pull-requests", error: "fetch failed" },
					{ channel: "reporting", error: "fetch failed" },
				],
			}),
		})
		expect(status.warning).toBe(true)
		const text = status.text.replace(/\n\s+/g, " ")
		expect(text).toContain("Reconciliation failed in pull-request lookup, PR cost reporting: fetch failed")
		expect(text.split("fetch failed").length - 1).toBe(1)
	})

	it("keeps event delivery, retry failures and legacy repository counts separate", () => {
		const status = statusText(state([], { enabled: false, error: undefined }), undefined, now, [
			{
				accountKey: "original-account",
				pending: 3,
				sendable: 2,
				blocked: 1,
				acknowledged: 7,
				lastAcknowledgedAt: now - 1000,
				batches: 1,
				firstBatchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				retry: {
					batchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
					attempts: 1,
					retryAt: now + 60_000,
					error: "PR cost event upload returned HTTP 503",
				},
			},
		])
		expect(status.warning).toBe(true)
		const text = status.text.replace(/\n\s+/g, " ")
		expect(text).toContain("PR cost event upload returned HTTP 503")
		expect(text).toContain("1 event blocked; retained locally.")
		expect(text).toContain("Repositories   0 queued · 0 acknowledged")
		expect(text).toContain("Events         3 queued · 7 acknowledged")
		expect(text).toContain("1 frozen batch awaiting acknowledgement")
		expect(text).toContain("Event retry    in about 1 min")
		expect(text).toContain("Last event ACK 2026-10-08T11:59:59.000Z")
	})
	it("counts bodies frozen into notes (pendingId) as queued", () => {
		// After the by-reference migration the body lives in its note: an inline-only count would
		// report an empty queue while bodies are pending (or failing) delivery.
		const inline = entry("1", { pending })
		const frozen = entry("2", { pendingId: "ab".repeat(32), pendingMarkers: [] })
		const status = statusText(state([inline, frozen]), undefined, now)
		expect(status.text).toContain("Repositories   2 queued · 0 acknowledged")
	})
	it("shows a persisted batch even when no pending event rows remain", () => {
		const status = statusText(state([]), undefined, now, [
			{
				accountKey: "original-account",
				pending: 0,
				sendable: 0,
				blocked: 0,
				acknowledged: 0,
				lastAcknowledgedAt: null,
				batches: 1,
				firstBatchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				retry: undefined,
			},
		])
		expect(status.text).toContain("1 frozen batch awaiting acknowledgement")
		expect(status.warning).toBe(false)
	})
	it("states the setting plainly and counts repositories on one line", () => {
		expect(statusText(state([]), undefined, now)).toEqual({
			text: ["PR reporting   Enabled (SaaS default)", "Repositories   0 queued · 0 acknowledged"].join("\n"),
			warning: false,
		})
	})
	it("states an explicit opt-out with the repositories acknowledged before it", () => {
		const acknowledged = { lastAcknowledgedAt: new Date(now).toISOString() }
		expect(
			statusText(
				state([entry("1", acknowledged), entry("2", acknowledged)], { enabled: false, followsTelemetry: undefined }),
				undefined,
				now,
			),
		).toEqual({
			text: ["PR reporting   Disabled (explicit choice)", "Repositories   0 queued · 2 acknowledged"].join("\n"),
			warning: false,
		})
	})
	it("reports incomplete history as information, because the other requests are still reported", () => {
		expect(
			statusText(
				state([entry("1", { pending })], { followsTelemetry: undefined, skippedRequests: 3693 }),
				undefined,
				now,
			),
		).toEqual({
			text: [
				"PR reporting   Enabled (explicit choice)",
				"Repositories   1 queued · 0 acknowledged",
				"",
				"History coverage incomplete",
				"  3,693 requests skipped without original account or",
				"  repository evidence. Other requests are still reported.",
			].join("\n"),
			warning: false,
		})
	})
	it("leads with delivery problems, each shown once, and warns", () => {
		expect(
			statusText(
				state(
					[
						entry("1", { pending, lastError: "PR reporting returned HTTP 503" }),
						entry("2", { pending, lastError: "PR reporting returned HTTP 503" }),
					],
					{ error: "PR reporting held 1 repository snapshot(s) because earlier evidence is missing" },
				),
				undefined,
				now,
			),
		).toEqual({
			text: [
				"Delivery problems",
				"- PR reporting held 1 repository snapshot(s) because",
				"  earlier evidence is missing",
				"- PR reporting returned HTTP 503",
				"",
				"PR reporting   Enabled (SaaS default)",
				"Repositories   2 queued · 0 acknowledged",
			].join("\n"),
			warning: true,
		})
	})
	it("explains a session that does not upload and repositories waiting for their upload window", () => {
		const status = statusText(
			state([
				entry("1", { pending, uploadedAt: now - 60_000, lastAcknowledgedAt: new Date(now).toISOString() }),
				entry("2", { pending, uploadedAt: now - 60_000, urgent: true }),
			]),
			"CI environment (GITHUB_ACTIONS)",
			now,
		)
		expect(status).toEqual({
			text: [
				"PR reporting   Enabled (SaaS default)",
				"This session   No uploads; local attribution continues",
				"               Reason: CI environment (GITHUB_ACTIONS)",
				"Repositories   2 queued · 1 acknowledged",
				"               1 waiting for the 5-minute upload window",
			].join("\n"),
			warning: false,
		})
	})
	it("shows account pauses, repository limits and trimmed repositories with their next attempt", () => {
		const limit = {
			scope: "organization" as const,
			limit: "requests" as const,
			current: 50000,
			maximum: 50000,
			at: now,
		}
		const text = statusText(
			state(
				[
					entry("1", {
						pending,
						retryAt: now + 6 * 3_600_000,
						limit: { scope: "producer", limit: "repositories", current: 101, maximum: 100, at: now },
					}),
					entry("2", {
						pending,
						retryAt: now + 5 * 3_600_000,
						limit: { scope: "snapshot", limit: "requests", current: 12, maximum: 10, at: now },
						learned: { requests: 9, until: now + 1 },
					}),
					entry("3", { trimmed: 1200 }),
				],
				{ paused: { [accountKeyValue]: { limit, retryAt: now + 30 * 60_000 } } },
			),
			undefined,
			now,
		)
		expect(text).toEqual({
			text: [
				"Delivery problems",
				"- PR cost reporting paused for this organization:",
				"  organization limit reached (requests 50,000 of 50,000).",
				"  Ask an admin to free space or wait.",
				"  Next try in about 30 min.",
				"- example/1: producer limit reached (repositories 101 of",
				"  100). Not reported; next try in about 6 h.",
				"- example/2: snapshot limit reached (requests 12 of 10).",
				"  Sending a smaller snapshot in about 5 h.",
				"- example/3 is partially reported: 1,200 requests left out",
				"  to fit the upload limits.",
				"",
				"PR reporting   Enabled (SaaS default)",
				"Repositories   2 queued · 0 acknowledged",
			].join("\n"),
			warning: true,
		})
	})
	it("fits a 60-column terminal with every section shown", () => {
		const { text } = statusText(
			state(
				[
					entry("1", {
						pending,
						retryAt: now + 3_600_000,
						uploadedAt: now - 60_000,
						limit: { scope: "contributor", limit: "windowedPullRequests", current: 1000, maximum: 1000, at: now },
					}),
					entry("2", { trimmed: 31_999, lastAcknowledgedAt: new Date(now).toISOString() }),
				],
				{
					paused: { [accountKeyValue]: { limit: { scope: "contributor", at: now }, retryAt: now } },
					error:
						"PR reporting held 2 snapshot(s) until queued reports leave room in the local queue. Some queued reports are waiting for their original account endpoint and credentials",
					skippedRequests: 123_456,
				},
			),
			"benchmark run (KIMCHI_INFRA_BREAKER_THRESHOLD)",
			now,
		)
		// The TUI pads notifications by one column on each side.
		expect(text.split("\n").filter((line) => line.length > 58)).toEqual([])
		expect(text).toContain(
			[
				"This session   No uploads; local attribution continues",
				"               Reason: benchmark run",
				"               (KIMCHI_INFRA_BREAKER_THRESHOLD)",
			].join("\n"),
		)
	})
})

describe("one-time limit notices", () => {
	it("names the repository, or its provider identity, and tells account pauses apart", () => {
		expect(
			limitNoticeTexts({
				repositories: [
					{ provider: "github", host: "github.com", id: "1", name: "owner/repo" },
					{ provider: "gitlab", host: "gitlab.example", id: "7" },
				],
				pauses: [
					{ scope: "organization", limit: "requests", at: now },
					{ scope: "organization", limit: "bytes", at: now },
					{ scope: "contributor", at: now },
				],
			}),
		).toEqual([
			"PR cost reporting paused for this organization: limit reached. Ask an admin to free space or wait.",
			"PR cost reporting paused for your account in this organization: limit reached. Ask an admin to free space or wait.",
			"PR costs for owner/repo are partially reported: limit reached. See /pr-reporting status.",
			"PR costs for gitlab.example repository 7 are partially reported: limit reached. See /pr-reporting status.",
		])
	})
})

describe("PR reporting consent row", () => {
	it("keeps the legacy state as the source while the config key is absent", () => {
		const legacy = statusText(state([], { enabled: true, followsTelemetry: true }), undefined, now)
		expect(legacy.text).toContain("PR reporting   Enabled (SaaS default)")
		const explicit = statusText(state([], { enabled: false, followsTelemetry: undefined }), undefined, now)
		expect(explicit.text).toContain("PR reporting   Disabled (explicit choice)")
	})

	it("shows the config-owned choice with its source once the key exists", () => {
		expect(
			statusText(state([], { enabled: true }), undefined, now, [], { value: "on", telemetryEnabled: false }).text,
		).toContain("PR reporting   Enabled (from config)")
		expect(
			statusText(state([], { enabled: true }), undefined, now, [], { value: "off", telemetryEnabled: true }).text,
		).toContain("PR reporting   Disabled (from config)")
	})

	it("shows a saved choice that is not settled yet as paused", () => {
		const paused = (hold: "pending" | "mismatch") =>
			statusText(state([], { enabled: false }), undefined, now, [], {
				value: "off",
				telemetryEnabled: true,
				paused: { stored: "on", hold },
			}).text
		expect(paused("pending")).toContain('PR reporting   Paused (saved choice "on" not applied yet)')
		expect(paused("mismatch")).toContain("PR reporting   Paused (choice changed outside this")
		for (const hold of ["pending", "mismatch"] as const) expect(paused(hold)).not.toContain("from config")
	})

	it("resolves a follow-telemetry choice to the effective telemetry state", () => {
		expect(
			statusText(state([]), undefined, now, [], { value: "follow-telemetry", telemetryEnabled: true }).text,
		).toContain("PR reporting   Enabled (from config, follows telemetry)")
		expect(
			statusText(state([]), undefined, now, [], { value: "follow-telemetry", telemetryEnabled: false }).text,
		).toContain("PR reporting   Disabled (from config, follows telemetry)")
	})
})
