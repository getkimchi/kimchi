import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { rememberConsoleLineForTests, startConsoleLineCapture } from "./console-lines.js"
import type { GateState, ReportingGate } from "./gate.js"
import { setLogTextsForTests } from "./log-texts.js"
import { appendPending, takePending } from "./pending.js"
import type { ProblemRecord, ProcessFacts } from "./record.js"
import {
	disableReporting,
	droppedReportCounts,
	endReportingSession,
	flushReporting,
	getLastTraceId,
	getSessionReports,
	initReporting,
	markRunCrashed,
	markSessionRun,
	onFirstIssue,
	type ReportDestination,
	recordRunAtExitForTests,
	reportingEpoch,
	reportProblem,
	resetReportingForTests,
	sendUserReport,
	sendWaitingReports,
	userReportGateState,
} from "./report.js"
import { noteRunEnded, type RunBucket } from "./run-counts.js"
import { createSentryDestination } from "./sentry.js"
import {
	endSessionTrail,
	recordStep,
	resetSessionTrailForTests,
	sessionSnapshot,
	updateSessionFacts,
} from "./session-trail.js"
import { buildUserReport, type UserReport } from "./user-report.js"

const NOW = Date.parse("2026-01-08T00:00:00.000Z")
const NOW_ISO = new Date(NOW).toISOString()
const directories: string[] = []

function session(id: number): string {
	return `00000000-0000-4000-8000-${id.toString().padStart(12, "0")}`
}

function facts(version = "1.2.3"): ProcessFacts {
	return { version, channel: "release", os: "darwin", arch: "arm64", runMode: "tui" }
}

function problemRecord(overrides: Partial<ProblemRecord> = {}): ProblemRecord {
	return {
		v: 1,
		at: NOW_ISO,
		site: "model_request",
		reason: "bad_request",
		class: "issue",
		values: { httpStatusCode: 400 },
		...overrides,
	}
}

function fakeGate(initial: GateState = "allowed", initialAccount = "AccountA") {
	let state = initial
	let userState = initial
	let revision = 1
	let account = initialAccount
	let known = initial !== "unknown"
	const listeners = new Set<() => void>()
	const gate: ReportingGate = {
		state: () => state,
		userReportState: () => userState,
		revision: () => revision,
		account: () => account,
		policyKnown: () => known,
		onChange(listener) {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
		dispose: vi.fn(() => {
			listeners.clear()
		}),
	}
	return {
		gate,
		setState(next: GateState) {
			state = next
			for (const listener of [...listeners]) listener()
		},
		setUserState(next: GateState) {
			userState = next
		},
		setRevision(next: number) {
			revision = next
		},
		setAccount(next: string) {
			account = next
		},
		setPolicyKnown(next: boolean) {
			known = next
		},
	}
}

function destinationFixture() {
	const sent: ProblemRecord[] = []
	const feedback: UserReport[] = []
	let feedbackResult: "sent" | "sent_conversation_unsure" | "failed" = "sent"
	const sendOptions: Array<{ withoutOrganization?: boolean } | undefined> = []
	const sentCounts: RunBucket[][] = []
	const sendRunCounts = vi.fn((buckets: readonly RunBucket[]) => {
		sentCounts.push([...buckets])
		return Promise.resolve(true)
	})
	const flush = vi.fn(async (): Promise<boolean> => true)
	const sendFeedback = vi.fn(async (report: UserReport): Promise<"sent" | "sent_conversation_unsure" | "failed"> => {
		feedback.push(report)
		return feedbackResult
	})
	const destination: ReportDestination = {
		send(record, options) {
			sent.push(record)
			sendOptions.push(options)
		},
		sendFeedback,
		sendRunCounts,
		flush,
	}
	return {
		destination,
		sent,
		sendOptions,
		feedback,
		sentCounts,
		sendRunCounts,
		sendFeedback,
		flush,
		setFeedbackResult(result: "sent" | "sent_conversation_unsure" | "failed") {
			feedbackResult = result
		},
	}
}

function deferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((done) => {
		resolve = done
	})
	return { promise, resolve }
}

function temporaryDirectory(prefix: string): string {
	const directory = mkdtempSync(join(tmpdir(), prefix))
	directories.push(directory)
	return directory
}

function fixture(
	initial: GateState = "allowed",
	existingPendingDir?: string,
	initialAccount = "AccountA",
	startSender?: () => void,
) {
	const directory = temporaryDirectory("reporting-report-")
	const pendingDir = existingPendingDir ?? join(directory, "pending-reports")
	const runCountsDir = join(directory, "report-runs")
	const gate = fakeGate(initial, initialAccount)
	const destination = destinationFixture()
	let now = NOW
	const loadDestination = vi.fn(async (): Promise<ReportDestination> => destination.destination)
	initReporting({
		gate: gate.gate,
		facts: () => facts(),
		pendingDir,
		runCountsDir,
		release: "1.2.3",
		channel: "release",
		loadDestination,
		now: () => now,
		...(startSender !== undefined ? { startSender } : {}),
	})
	return {
		...gate,
		...destination,
		pendingDir,
		runCountsDir,
		loadDestination,
		advance(milliseconds: number) {
			now += milliseconds
		},
	}
}

afterEach(() => {
	setLogTextsForTests(undefined)
	resetReportingForTests()
	resetSessionTrailForTests()
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("issue console lines", () => {
	it("attaches rendered issue lines and their other-line count, but none to handled reports", async () => {
		setLogTextsForTests([["item ", " finished"]])
		startConsoleLineCapture()
		rememberConsoleLineForTests("warn", ["item", "private-console-value", "finished"], NOW)
		rememberConsoleLineForTests("error", ["private unmatched console value"], NOW + 1)
		const subject = fixture()
		reportProblem({ site: "model_request", reason: "bad_request", class: "issue" })
		reportProblem({ sessionId: session(1), site: "model_request", reason: "provider_5xx", class: "handled" })
		await flushReporting()

		expect(subject.sent[0]).toMatchObject({
			logLines: [{ at: NOW_ISO, level: "warn", text: "item <…> finished" }],
			unmatchedLogLines: 1,
		})
		expect(JSON.stringify(subject.sent[0])).not.toContain("private-console-value")
		expect(subject.sent[1]).not.toHaveProperty("logLines")
		expect(subject.sent[1]).not.toHaveProperty("unmatchedLogLines")
	})
})

describe("report routing", () => {
	it("loads a destination lazily and sends a typed record with process facts", async () => {
		const subject = fixture()
		expect(subject.loadDestination).not.toHaveBeenCalled()
		const values = { attempts: 1, model: "kimi-k3.1-pro", undeclared: "discard" }
		reportProblem({
			sessionId: session(1),
			site: "model_request",
			reason: "bad_request",
			class: "issue",
			traceId: "4BF92F3577B34DA6A3CE929D0E0E4736",
			values,
		})
		await flushReporting()
		expect(subject.sent).toHaveLength(1)
		expect(subject.sent[0]).toMatchObject({
			v: 1,
			at: NOW_ISO,
			site: "model_request",
			reason: "bad_request",
			class: "issue",
			sessionId: session(1),
			traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			values: { attempts: 1, model: "kimi-k3.1-pro" },
			facts: facts(),
		})
		expect(droppedReportCounts().undeclaredValues).toBe(1)
		expect(subject.loadDestination).toHaveBeenCalledTimes(1)
	})

	it("holds records while unknown, then dispatches once when allowed", async () => {
		const subject = fixture("unknown")
		reportProblem({ site: "model_request", reason: "bad_request", class: "issue" })
		await flushReporting(10)
		expect(subject.loadDestination).not.toHaveBeenCalled()

		// The first flush persisted the held record, so use a fresh fixture for the in-memory transition.
		resetReportingForTests()
		const held = fixture("unknown")
		reportProblem({ site: "model_request", reason: "bad_request", class: "issue" })
		held.setState("allowed")
		held.setState("allowed")
		await flushReporting()
		expect(held.sent).toHaveLength(1)
	})

	it("drops a held report under another account and sends a held report under its own account", async () => {
		const other = fixture("unknown")
		reportProblem({ site: "model_request", reason: "bad_request", class: "issue" })
		other.setAccount("AccountB")
		other.setRevision(2)
		other.setState("allowed")
		await flushReporting()
		expect(other.sent).toEqual([])

		resetReportingForTests()
		const own = fixture("unknown")
		reportProblem({ site: "model_request", reason: "bad_request", class: "issue" })
		own.setState("allowed")
		await flushReporting()
		expect(own.sent).toHaveLength(1)
	})

	it("preserves another account's pending report and sends its own only after the explicit waiting-send call", async () => {
		const pendingDir = join(temporaryDirectory("reporting-account-pending-"), "pending-reports")
		appendPending(pendingDir, [{ account: "AccountA", record: problemRecord() }], NOW)
		const other = fixture("allowed", pendingDir, "AccountB")
		await flushReporting()
		expect(other.sent).toEqual([])

		await sendWaitingReports()
		expect(other.sent).toEqual([])
		expect(readdirSync(pendingDir)).toHaveLength(1)

		resetReportingForTests()
		const own = fixture("allowed", pendingDir, "AccountA")
		await flushReporting()
		expect(own.sent).toEqual([])
		expect(own.loadDestination).not.toHaveBeenCalled()
		await sendWaitingReports()
		expect(own.sent).toHaveLength(1)
		expect(readdirSync(pendingDir)).toEqual([])
	})

	it("sends pre-initialization reports under the first account", async () => {
		reportProblem({ site: "model_request", reason: "bad_request", class: "issue" })
		const subject = fixture("allowed", undefined, "FirstAccount")
		await flushReporting()
		expect(subject.sent).toHaveLength(1)
	})

	it.each(["allowed", "unknown"] as const)("persists synchronously under the %s gate", (state) => {
		setLogTextsForTests([["item ", " finished"]])
		startConsoleLineCapture()
		rememberConsoleLineForTests("warn", ["item", "private-console-value", "finished"], NOW)
		const subject = fixture(state)
		reportProblem(
			{
				site: "crash",
				reason: "uncaught_exception",
				class: "issue",
				errorText: { stack: "Error: timer failed: privateSeed" },
			},
			{ persist: true },
		)

		expect(readdirSync(subject.pendingDir)).toHaveLength(1)
		expect(subject.sent).toEqual([])
		expect(subject.loadDestination).not.toHaveBeenCalled()
		const pending = takePending(subject.pendingDir, "AccountA", NOW)
		expect(pending.entries).toEqual([
			{
				account: "AccountA",
				record: {
					v: 1,
					at: NOW_ISO,
					site: "crash",
					reason: "uncaught_exception",
					class: "issue",
					values: {},
					error: { type: "Error" },
					facts: facts(),
					logLines: [{ at: NOW_ISO, level: "warn", text: "item <…> finished" }],
					unmatchedLogLines: 0,
				},
			},
		])
		pending.done(true)
	})

	it.each(["allowed", "unknown"] as const)("starts at most one sender under the %s gate", (state) => {
		const startSender = vi.fn()
		fixture(state, undefined, "AccountA", startSender)

		reportProblem({ site: "crash", reason: "uncaught_exception", class: "issue" }, { persist: true })
		reportProblem({ site: "crash", reason: "unhandled_rejection", class: "issue" }, { persist: true })

		expect(startSender).toHaveBeenCalledOnce()
	})

	it("does not start a sender for denied, disabled, or non-persisted reports", async () => {
		const deniedStart = vi.fn()
		fixture("denied", undefined, "AccountA", deniedStart)
		reportProblem({ site: "crash", reason: "uncaught_exception", class: "issue" }, { persist: true })
		expect(deniedStart).not.toHaveBeenCalled()

		resetReportingForTests()
		const disabledStart = vi.fn()
		fixture("allowed", undefined, "AccountA", disabledStart)
		disableReporting()
		reportProblem({ site: "crash", reason: "uncaught_exception", class: "issue" }, { persist: true })
		expect(disabledStart).not.toHaveBeenCalled()

		resetReportingForTests()
		const ordinaryStart = vi.fn()
		fixture("allowed", undefined, "AccountA", ordinaryStart)
		reportProblem({ site: "model_request", reason: "bad_request", class: "issue" })
		await flushReporting()
		expect(ordinaryStart).not.toHaveBeenCalled()
	})

	it("contains a sender failure after writing the record", () => {
		const startSender = vi.fn(() => {
			throw new Error("sender failed")
		})
		const subject = fixture("allowed", undefined, "AccountA", startSender)

		expect(() =>
			reportProblem({ site: "crash", reason: "uncaught_exception", class: "issue" }, { persist: true }),
		).not.toThrow()
		expect(startSender).toHaveBeenCalledOnce()
		expect(readdirSync(subject.pendingDir)).toHaveLength(1)
	})

	it("persists two different crashes instead of counting the second as a repeat", () => {
		const subject = fixture()
		const first = new TypeError("first")
		first.stack = "TypeError: first\n    at first (/$bunfs/root/first.js:1:2)"
		const second = new RangeError("second")
		second.stack = "RangeError: second\n    at second (/$bunfs/root/second.js:3:4)"

		reportProblem({ site: "crash", reason: "uncaught_exception", class: "issue", error: first }, { persist: true })
		reportProblem({ site: "crash", reason: "uncaught_exception", class: "issue", error: second }, { persist: true })

		const pending = takePending(subject.pendingDir, "AccountA", NOW)
		expect(pending.entries).toHaveLength(2)
		expect(pending.entries.map((entry) => entry.record.error?.frames?.[0]?.filename).sort()).toEqual([
			"first.js",
			"second.js",
		])
		pending.done(true)
	})

	it("persists for the next allowed process instead of sending in the crashing process", async () => {
		const first = fixture()
		reportProblem({ site: "startup", reason: "failed", class: "issue" }, { persist: true })
		expect(readdirSync(first.pendingDir)).toHaveLength(1)
		expect(first.loadDestination).not.toHaveBeenCalled()

		resetReportingForTests()
		const second = fixture("allowed", first.pendingDir)
		await sendWaitingReports()
		expect(second.sent).toHaveLength(1)
		expect(second.sent[0]).toMatchObject({ site: "startup", reason: "failed" })
		expect(readdirSync(first.pendingDir)).toEqual([])
	})

	it("does not persist while denied or disabled", () => {
		const denied = fixture("denied")
		reportProblem({ site: "startup", reason: "failed", class: "issue" }, { persist: true })
		expect(existsSync(denied.pendingDir)).toBe(false)

		resetReportingForTests()
		const disabled = fixture()
		disableReporting()
		reportProblem({ site: "startup", reason: "failed", class: "issue" }, { persist: true })
		expect(existsSync(disabled.pendingDir)).toBe(false)
	})

	it("holds persistent reports made before initialization like other reports", async () => {
		reportProblem({ site: "startup", reason: "failed", class: "issue" }, { persist: true })
		const subject = fixture()
		await flushReporting()
		expect(subject.sent).toHaveLength(1)
		expect(existsSync(subject.pendingDir)).toBe(false)
	})

	it("clears only the current account's records when denial is backed by known policy", async () => {
		const directory = temporaryDirectory("reporting-denied-")
		const pendingDir = join(directory, "pending-reports")
		appendPending(
			pendingDir,
			[
				{ account: "AccountA", record: problemRecord() },
				{ account: "AccountB", record: problemRecord() },
			],
			NOW,
		)
		const subject = fixture("unknown", pendingDir)
		reportProblem({ site: "model_request", reason: "bad_request", class: "issue" })
		subject.setPolicyKnown(true)
		subject.setState("denied")
		await flushReporting()
		expect(subject.sent).toEqual([])
		expect(readdirSync(pendingDir)).toHaveLength(1)
	})

	it("deletes nothing for a user denial while organization policy is unknown", async () => {
		const directory = temporaryDirectory("reporting-unknown-denied-")
		const pendingDir = join(directory, "pending-reports")
		appendPending(pendingDir, [{ account: "AccountA", record: problemRecord() }], NOW)
		const subject = fixture("unknown", pendingDir)
		reportProblem({ sessionId: session(1), site: "model_request", reason: "bad_request", class: "issue" })
		subject.setState("denied")
		await flushReporting()
		expect(readdirSync(pendingDir)).toHaveLength(1)

		subject.setPolicyKnown(true)
		subject.setState("allowed")
		await sendWaitingReports()
		expect(subject.sent).toHaveLength(2)
	})

	it("writes unknown reports to pending at flush", async () => {
		const subject = fixture("unknown")
		reportProblem({ site: "model_request", reason: "bad_request", class: "issue" })
		await flushReporting()
		expect(existsSync(subject.pendingDir)).toBe(true)
		expect(subject.sent).toEqual([])
	})

	it("sends a pending report only after the next session explicitly starts waiting delivery", async () => {
		const first = fixture("unknown")
		reportProblem({ site: "model_request", reason: "bad_request", class: "issue" })
		await flushReporting()
		resetReportingForTests()
		const second = fixture("unknown", first.pendingDir)
		second.setPolicyKnown(true)
		second.setState("allowed")
		await flushReporting()
		expect(second.sent).toEqual([])
		expect(readdirSync(first.pendingDir)).toHaveLength(1)
		await sendWaitingReports()
		expect(second.sent).toHaveLength(1)
		expect(readdirSync(first.pendingDir)).toEqual([])
	})

	it("sends signed-out waiting reports without an organization under any allowed account", async () => {
		const directory = temporaryDirectory("reporting-anonymous-pending-")
		const pendingDir = join(directory, "pending-reports")
		appendPending(
			pendingDir,
			[
				{ account: "", record: problemRecord({ site: "crash", reason: "uncaught_exception" }) },
				{ account: "AccountA", record: problemRecord() },
			],
			NOW,
		)
		const subject = fixture("allowed", pendingDir, "AccountA")

		await sendWaitingReports()

		expect(subject.sent).toHaveLength(2)
		expect(subject.sendOptions).toEqual([{ withoutOrganization: true }, undefined])
		expect(readdirSync(pendingDir)).toEqual([])
	})

	it("does not delete signed-out reports when policy denies the current account", () => {
		const directory = temporaryDirectory("reporting-anonymous-denied-")
		const pendingDir = join(directory, "pending-reports")
		appendPending(pendingDir, [{ account: "", record: problemRecord() }], NOW)
		const subject = fixture("unknown", pendingDir, "AccountA")
		subject.setPolicyKnown(true)
		subject.setState("denied")

		const pending = takePending(pendingDir, "", NOW)
		expect(pending.entries).toEqual([{ account: "", record: problemRecord() }])
		pending.done(true)
	})

	it("restores pending records when delivery is not confirmed", async () => {
		const directory = temporaryDirectory("reporting-restore-delivery-")
		const pendingDir = join(directory, "pending-reports")
		appendPending(pendingDir, [{ account: "AccountA", record: problemRecord() }], NOW)
		const subject = fixture("allowed", pendingDir)
		subject.flush.mockResolvedValueOnce(false)
		await sendWaitingReports()
		expect(subject.sent).toHaveLength(1)
		expect(readdirSync(pendingDir)).toHaveLength(1)
		expect(readdirSync(pendingDir)[0]).toMatch(/\.json$/)

		await sendWaitingReports()
		expect(subject.sent).toHaveLength(2)
		expect(readdirSync(pendingDir)).toEqual([])
	})

	it("keeps a waiting report after a 429 and a policy refresh", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("{}", { status: 429 })),
		)
		try {
			const pendingDir = join(temporaryDirectory("reporting-429-"), "pending-reports")
			appendPending(pendingDir, [{ account: "AccountA", record: problemRecord() }], NOW)
			const subject = fixture("allowed", pendingDir)
			subject.loadDestination.mockResolvedValue(
				createSentryDestination({
					dsn: "http://public@localhost/1",
					release: "1.2.3",
					environment: "release",
					canSend: () => true,
				}),
			)
			await sendWaitingReports()
			expect(readdirSync(pendingDir)).toHaveLength(1)
			subject.setState("allowed")
			await sendWaitingReports()
			expect(readdirSync(pendingDir)).toHaveLength(1)
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it("continues before stalled waiting delivery finishes without shortening the destination flush", async () => {
		const directory = temporaryDirectory("reporting-background-delivery-")
		const pendingDir = join(directory, "pending-reports")
		appendPending(pendingDir, [{ account: "AccountA", record: problemRecord() }], NOW)
		const subject = fixture("allowed", pendingDir)
		subject.flush.mockImplementation(() => new Promise<boolean>(() => {}))

		const delivery = sendWaitingReports(25)
		let deliveryFinished = false
		void delivery.then(() => {
			deliveryFinished = true
		})
		const nextLine = vi.fn(() => expect(deliveryFinished).toBe(false))
		nextLine()
		reportProblem({ sessionId: session(1), site: "model_request", reason: "provider_5xx", class: "handled" })

		await expect(delivery).resolves.toBeUndefined()
		expect(nextLine).toHaveBeenCalledOnce()
		expect(subject.flush).toHaveBeenCalledWith(30_000)
		expect(readdirSync(pendingDir)).toHaveLength(1)
		expect(readdirSync(pendingDir)[0]).toMatch(/\.json$/)
	})

	it("deletes every waiting report of a denied account", () => {
		const pendingDir = join(temporaryDirectory("reporting-denied-all-"), "pending-reports")
		const entry = { account: "AccountA", record: problemRecord() }
		appendPending(pendingDir, Array(20).fill(entry), NOW)
		appendPending(pendingDir, Array(5).fill(entry), NOW)
		appendPending(pendingDir, [{ account: "AccountB", record: problemRecord() }], NOW)
		fixture("denied", pendingDir)

		const deniedReports = takePending(pendingDir, "AccountA", NOW)
		expect(deniedReports.entries).toHaveLength(0)
		deniedReports.done(true)
		const remainingReports = takePending(pendingDir, "AccountB", NOW)
		expect(remainingReports.entries).toHaveLength(1)
		remainingReports.done(true)
	})

	it("drops pending reports under a denied gate", async () => {
		const directory = temporaryDirectory("reporting-pending-denied-")
		const pendingDir = join(directory, "pending-reports")
		appendPending(pendingDir, [{ account: "AccountA", record: problemRecord({ facts: facts("old-process") }) }], NOW)
		const subject = fixture("denied", pendingDir)
		await flushReporting()
		expect(subject.sent).toEqual([])
		expect(subject.loadDestination).not.toHaveBeenCalled()
		expect(existsSync(pendingDir) ? readdirSync(pendingDir) : []).toEqual([])
	})

	it("preserves the facts of the process that wrote the pending report", async () => {
		const directory = temporaryDirectory("reporting-pending-facts-")
		const pendingDir = join(directory, "pending-reports")
		appendPending(pendingDir, [{ account: "AccountA", record: problemRecord({ facts: facts("old-process") }) }], NOW)
		const subject = fixture("allowed", pendingDir)
		await sendWaitingReports()
		expect(subject.sent[0]?.facts?.version).toBe("old-process")
	})

	it("drops a queued record if the account revision changes before sending", async () => {
		const gate = fakeGate("allowed")
		const destination = destinationFixture()
		let resolveDestination!: (value: ReportDestination) => void
		const loading = new Promise<ReportDestination>((resolve) => {
			resolveDestination = resolve
		})
		const loadDestination = vi.fn(() => loading)
		initReporting({
			gate: gate.gate,
			facts: () => facts(),
			pendingDir: join(temporaryDirectory("reporting-revision-"), "pending-reports"),
			runCountsDir: join(temporaryDirectory("reporting-revision-runs-"), "report-runs"),
			release: "1.2.3",
			channel: "release",
			loadDestination,
		})
		reportProblem({ site: "model_request", reason: "bad_request", class: "issue" })
		await vi.waitFor(() => expect(loadDestination).toHaveBeenCalled())
		gate.setRevision(2)
		resolveDestination(destination.destination)
		await flushReporting()
		expect(destination.sent).toEqual([])
	})

	it("recovers the dispatch chain after a failed load", async () => {
		const gate = fakeGate()
		const destination = destinationFixture()
		const loadDestination = vi
			.fn()
			.mockRejectedValueOnce(new Error("load failed"))
			.mockResolvedValue(destination.destination)
		initReporting({
			gate: gate.gate,
			facts: () => facts(),
			pendingDir: join(temporaryDirectory("reporting-load-"), "pending-reports"),
			runCountsDir: join(temporaryDirectory("reporting-load-runs-"), "report-runs"),
			release: "1.2.3",
			channel: "release",
			loadDestination,
		})
		reportProblem({ sessionId: session(1), site: "model_request", reason: "bad_request", class: "issue" })
		reportProblem({ sessionId: session(2), site: "model_request", reason: "bad_request", class: "issue" })
		await flushReporting()
		expect(destination.sent).toHaveLength(1)
		expect(loadDestination).toHaveBeenCalledTimes(2)
	})

	it("records no pair, repeat count, or trace id while denied", async () => {
		const subject = fixture("denied")
		for (let index = 0; index < 2; index++) {
			reportProblem({
				sessionId: session(1),
				site: "model_request",
				reason: "bad_request",
				class: "issue",
				traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			})
		}
		subject.setState("allowed")
		reportProblem({ sessionId: session(1), site: "model_request", reason: "bad_request", class: "issue" })
		endReportingSession(session(1))
		await flushReporting()
		expect(subject.sent).toHaveLength(1)
		expect(subject.sent[0].traceId).toBeUndefined()
		expect(subject.sent[0].repeatCount).toBeUndefined()
	})

	it("drops problems captured under an old reporting epoch", async () => {
		disableReporting()
		expect(reportingEpoch()).toBe(-1)
		const subject = fixture()
		expect(reportingEpoch()).toBe(1)
		reportProblem({ sessionId: session(1), site: "model_request", reason: "bad_request", class: "issue", epoch: 0 })
		reportProblem({ sessionId: session(1), site: "model_request", reason: "bad_request", class: "issue", epoch: 1 })
		await flushReporting()
		expect(subject.sent).toHaveLength(1)
		subject.setRevision(3)
		expect(reportingEpoch()).toBe(3)
	})

	it("drops a repeat summary when the pair's gate revision changed", async () => {
		const subject = fixture()
		for (let index = 0; index < 3; index++) {
			reportProblem({ sessionId: session(1), site: "model_request", reason: "bad_request", class: "issue" })
		}
		await flushReporting()
		expect(subject.sent).toHaveLength(1)
		subject.setRevision(2)
		endReportingSession(session(1))
		await flushReporting()
		expect(subject.sent).toHaveLength(1)
	})

	it("disables all later work and clears dark-build records", async () => {
		reportProblem({ site: "model_request", reason: "bad_request", class: "issue" })
		disableReporting()
		const subject = fixture("allowed")
		reportProblem({ sessionId: session(1), site: "model_request", reason: "bad_request", class: "issue" })
		disableReporting()
		reportProblem({ sessionId: session(2), site: "model_request", reason: "rate_limit", class: "handled" })
		await flushReporting()
		expect(subject.sent).toEqual([])
	})
})

describe("run counting", () => {
	const hourMs = 60 * 60 * 1000

	it.each([
		["no report", "exited", undefined, false],
		["an issue report", "errored", "issue", false],
		["a crash marker", "crashed", undefined, true],
		["only a handled report", "exited", "handled", false],
	] as const)("records %s as %s", async (_name, outcome, reportClass, crashed) => {
		const subject = fixture()
		markSessionRun()
		if (reportClass !== undefined) {
			reportProblem({ site: "model_request", reason: "bad_request", class: reportClass })
			await flushReporting()
		}
		if (crashed) markRunCrashed()
		recordRunAtExitForTests()

		const files = readdirSync(subject.runCountsDir)
		expect(files).toHaveLength(1)
		expect(JSON.parse(readFileSync(join(subject.runCountsDir, files[0]), "utf8"))).toEqual({
			v: 1,
			account: "AccountA",
			hour: NOW_ISO,
			release: "1.2.3",
			channel: "release",
			outcome,
		})
	})

	it.each(["denied", "unknown"] as const)("records nothing at exit with a %s gate", (state) => {
		const subject = fixture(state)
		recordRunAtExitForTests()
		expect(existsSync(subject.runCountsDir)).toBe(false)
	})

	it("records nothing at exit after reporting is disabled", () => {
		const subject = fixture()
		disableReporting()
		recordRunAtExitForTests()
		expect(existsSync(subject.runCountsDir)).toBe(false)
	})

	it("registers only one exit listener across reinitialization", () => {
		fixture()
		const listeners = process.listenerCount("exit")
		fixture()
		expect(process.listenerCount("exit")).toBe(listeners)
	})

	it("does not record an exit without the session-run mark", () => {
		const subject = fixture()
		recordRunAtExitForTests()
		expect(existsSync(subject.runCountsDir)).toBe(false)
	})

	it("settles a count claim when its request succeeds after the delivery timeout", async () => {
		const subject = fixture()
		noteRunEnded(
			subject.runCountsDir,
			"AccountA",
			{ release: "1.2.3", channel: "release", outcome: "exited" },
			NOW - 25 * hourMs,
		)
		const outcome = deferred<boolean>()
		subject.sendRunCounts.mockReturnValue(outcome.promise)

		await sendWaitingReports(0)
		outcome.resolve(true)
		await vi.waitFor(() =>
			expect(readdirSync(subject.runCountsDir).some((name) => name.endsWith(".claim"))).toBe(false),
		)
		await sendWaitingReports()
		expect(subject.sendRunCounts).toHaveBeenCalledTimes(1)
	})

	it("settles counts taken after the delivery timeout when their outcome arrives", async () => {
		const subject = fixture()
		noteRunEnded(
			subject.runCountsDir,
			"AccountA",
			{ release: "1.2.3", channel: "release", outcome: "exited" },
			NOW - 25 * hourMs,
		)
		const loaded = deferred<ReportDestination>()
		const outcome = deferred<boolean>()
		subject.loadDestination.mockReturnValue(loaded.promise)
		subject.sendRunCounts.mockReturnValue(outcome.promise)

		await sendWaitingReports(0)
		loaded.resolve(subject.destination)
		await vi.waitFor(() => expect(subject.sendRunCounts).toHaveBeenCalledOnce())
		outcome.resolve(true)
		await vi.waitFor(() =>
			expect(readdirSync(subject.runCountsDir).some((name) => name.endsWith(".claim"))).toBe(false),
		)
	})

	it("does not restore successful counts when a report on the destination fails", async () => {
		const directory = temporaryDirectory("reporting-independent-count-outcome-")
		const pendingDir = join(directory, "pending-reports")
		appendPending(pendingDir, [{ account: "AccountA", record: problemRecord() }], NOW)
		const subject = fixture("allowed", pendingDir)
		noteRunEnded(
			subject.runCountsDir,
			"AccountA",
			{ release: "1.2.3", channel: "release", outcome: "exited" },
			NOW - hourMs,
		)
		subject.flush.mockResolvedValue(false)

		await sendWaitingReports()
		expect(readdirSync(subject.runCountsDir).filter((name) => name.endsWith(".json"))).toEqual([])
	})

	it("restores counts when their own request fails and retries at the next allowed delivery", async () => {
		const subject = fixture()
		noteRunEnded(
			subject.runCountsDir,
			"AccountA",
			{ release: "1.2.3", channel: "release", outcome: "errored" },
			NOW - 25 * hourMs,
		)
		subject.sendRunCounts.mockResolvedValueOnce(false)

		await sendWaitingReports()
		expect(readdirSync(subject.runCountsDir).some((name) => name.endsWith(".json"))).toBe(true)
		subject.advance(24 * hourMs + 60_000)
		await sendWaitingReports()
		expect(subject.sendRunCounts).toHaveBeenCalledTimes(2)
		expect(readdirSync(subject.runCountsDir).some((name) => name.endsWith(".json"))).toBe(false)
	})

	it("attempts a failing counts-only delivery at most once a day", async () => {
		const subject = fixture()
		noteRunEnded(
			subject.runCountsDir,
			"AccountA",
			{ release: "1.2.3", channel: "release", outcome: "exited" },
			NOW - 25 * hourMs,
		)
		subject.sendRunCounts.mockResolvedValue(false)

		await sendWaitingReports()
		await sendWaitingReports()
		await sendWaitingReports()
		expect(subject.sendRunCounts).toHaveBeenCalledTimes(1)
		subject.advance(24 * hourMs + 60_000)
		await sendWaitingReports()
		expect(subject.sendRunCounts).toHaveBeenCalledTimes(2)
	})

	it("does not flush at exit for counts alone but still flushes reports", async () => {
		const countsOnly = fixture()
		noteRunEnded(
			countsOnly.runCountsDir,
			"AccountA",
			{ release: "1.2.3", channel: "release", outcome: "exited" },
			NOW - 25 * hourMs,
		)
		const firstOutcome = deferred<boolean>()
		countsOnly.sendRunCounts.mockReturnValue(firstOutcome.promise)
		void sendWaitingReports()
		await vi.waitFor(() => expect(countsOnly.sendRunCounts).toHaveBeenCalledOnce())

		await expect(flushReporting()).resolves.toBe(true)
		expect(countsOnly.flush).not.toHaveBeenCalled()
		firstOutcome.resolve(true)

		resetReportingForTests()
		const withReport = fixture()
		noteRunEnded(
			withReport.runCountsDir,
			"AccountA",
			{ release: "1.2.3", channel: "release", outcome: "exited" },
			NOW - 25 * hourMs,
		)
		const secondOutcome = deferred<boolean>()
		withReport.sendRunCounts.mockReturnValue(secondOutcome.promise)
		void sendWaitingReports()
		reportProblem({ site: "model_request", reason: "bad_request", class: "issue" })
		await expect(flushReporting()).resolves.toBe(true)
		expect(withReport.flush).toHaveBeenCalled()
		secondOutcome.resolve(true)
	})

	it("sends reports without touching run counts when the sender disables them", async () => {
		const directory = temporaryDirectory("reporting-sender-counts-")
		const pendingDir = join(directory, "pending-reports")
		appendPending(pendingDir, [{ account: "AccountA", record: problemRecord() }], NOW)
		const subject = fixture("allowed", pendingDir)
		noteRunEnded(
			subject.runCountsDir,
			"AccountA",
			{ release: "1.2.3", channel: "release", outcome: "crashed" },
			NOW - 25 * hourMs,
		)
		const before = readdirSync(subject.runCountsDir).map((name) => [
			name,
			readFileSync(join(subject.runCountsDir, name), "utf8"),
		])

		await sendWaitingReports(2000, { runCounts: false })
		await sendWaitingReports(2000, { runCounts: false })

		expect(subject.sent).toHaveLength(1)
		expect(subject.sendRunCounts).not.toHaveBeenCalled()
		expect(subject.flush).toHaveBeenCalledOnce()
		expect(
			readdirSync(subject.runCountsDir).map((name) => [name, readFileSync(join(subject.runCountsDir, name), "utf8")]),
		).toEqual(before)
	})

	it("deletes only the denied account's run-count files", () => {
		const subject = fixture("unknown")
		for (const account of ["AccountA", "AccountB"]) {
			noteRunEnded(subject.runCountsDir, account, { release: "1.2.3", channel: "release", outcome: "exited" }, NOW)
		}
		subject.setPolicyKnown(true)
		subject.setState("denied")

		const files = readdirSync(subject.runCountsDir)
		expect(files).toHaveLength(1)
		expect(JSON.parse(readFileSync(join(subject.runCountsDir, files[0]), "utf8"))).toMatchObject({
			account: "AccountB",
		})
	})

	it("sends a complete bucket with a waiting report and deletes it after a successful flush", async () => {
		const directory = temporaryDirectory("reporting-run-counts-with-report-")
		const pendingDir = join(directory, "pending-reports")
		appendPending(pendingDir, [{ account: "AccountA", record: problemRecord() }], NOW)
		const subject = fixture("allowed", pendingDir)
		noteRunEnded(
			subject.runCountsDir,
			"AccountA",
			{ release: "1.2.3", channel: "release", outcome: "crashed" },
			NOW - hourMs,
		)

		await sendWaitingReports()
		expect(subject.sent).toHaveLength(1)
		expect(subject.sentCounts).toEqual([
			[
				{
					hour: "2026-01-07T23:00:00.000Z",
					release: "1.2.3",
					channel: "release",
					exited: 0,
					errored: 0,
					crashed: 1,
				},
			],
		])
		expect(readdirSync(subject.runCountsDir)).toEqual([])
	})

	it("loads and sends nothing for a fresh complete bucket without waiting reports", async () => {
		const subject = fixture()
		noteRunEnded(
			subject.runCountsDir,
			"AccountA",
			{ release: "1.2.3", channel: "release", outcome: "exited" },
			NOW - hourMs,
		)

		await sendWaitingReports()
		expect(subject.loadDestination).not.toHaveBeenCalled()
		expect(subject.sentCounts).toEqual([])
		expect(readdirSync(subject.runCountsDir)).toHaveLength(1)
	})

	it("sends a complete bucket older than a day without waiting reports", async () => {
		const subject = fixture()
		noteRunEnded(
			subject.runCountsDir,
			"AccountA",
			{ release: "1.2.3", channel: "release", outcome: "exited" },
			NOW - 25 * hourMs,
		)

		await sendWaitingReports()
		expect(subject.loadDestination).toHaveBeenCalledTimes(1)
		expect(subject.sentCounts).toEqual([
			[
				{
					hour: "2026-01-06T23:00:00.000Z",
					release: "1.2.3",
					channel: "release",
					exited: 1,
					errored: 0,
					crashed: 0,
				},
			],
		])
		expect(readdirSync(subject.runCountsDir)).toEqual(["AccountA.counts-attempt"])
	})
})

describe("session facts and trails", () => {
	it("attaches facts and issue trails, records earlier reports, skips repeats, and clears on shutdown", async () => {
		const subject = fixture()
		updateSessionFacts(session(1), { model: "kimi-k3.1-pro", turnCount: 1 })
		recordStep(session(1), "turn_started", {}, NOW)

		reportProblem({ sessionId: session(1), site: "model_request", reason: "bad_request", class: "issue" })
		await flushReporting()
		expect(subject.sent).toHaveLength(1)
		expect(subject.sent[0]).toMatchObject({
			session: { model: "kimi-k3.1-pro", turnCount: 1 },
			trail: [{ kind: "turn_started", values: {} }],
		})

		reportProblem({ sessionId: session(1), site: "model_request", reason: "provider_5xx", class: "handled" })
		await flushReporting()
		expect(subject.sent).toHaveLength(2)
		expect(subject.sent[1]).toMatchObject({ session: { model: "kimi-k3.1-pro", turnCount: 1 } })
		expect(subject.sent[1].trail).toBeUndefined()

		reportProblem({
			sessionId: session(1),
			site: "model_request",
			reason: "invalid_request_payload",
			class: "issue",
		})
		await flushReporting()
		expect(subject.sent).toHaveLength(3)
		expect(subject.sent[2].trail).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "report", values: { scope: "model_request", errorCode: "bad_request" } }),
			]),
		)
		expect(subject.sent[2].trail?.some((step) => step.values.errorCode === "invalid_request_payload")).toBe(false)

		const beforeRepeat = sessionSnapshot(session(1))
		reportProblem({
			sessionId: session(1),
			site: "model_request",
			reason: "invalid_request_payload",
			class: "issue",
		})
		await flushReporting()
		expect(subject.sent).toHaveLength(3)
		expect(sessionSnapshot(session(1))).toEqual(beforeRepeat)

		endReportingSession(session(1))
		expect(sessionSnapshot(session(1))).toEqual({})
	})
})

describe("session deduplication and rate limits", () => {
	it("sends the latest repeat values and session facts in the shutdown summary", async () => {
		const subject = fixture()
		for (const [attempts, model, thinkingLevel, turnCount] of [
			[1, "kimi-k3.1-pro", "low", 4],
			[2, "kimi-k3.1-pro", "medium", 5],
			[3, "kimi-k3.1-mini", "high", 6],
		] as const) {
			updateSessionFacts(session(1), { model: "kimi-k3.1-pro", thinkingLevel, turnCount })
			reportProblem({
				sessionId: session(1),
				site: "model_request",
				reason: "bad_request",
				class: "issue",
				traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
				values: {
					attempts,
					retryable: false,
					subagent: false,
					thirdPartyProvider: false,
					provider: "kimchi-dev",
					model,
				},
			})
		}
		await flushReporting()
		expect(subject.sent).toHaveLength(1)
		endReportingSession(session(1))
		await flushReporting()

		expect(subject.sent).toHaveLength(2)
		expect(subject.sent[1]).toMatchObject({
			site: "model_request",
			reason: "bad_request",
			class: "handled",
			sessionId: session(1),
			traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			values: {
				attempts: 3,
				retryable: false,
				subagent: false,
				thirdPartyProvider: false,
				provider: "kimchi-dev",
				model: "kimi-k3.1-mini",
			},
			session: { model: "kimi-k3.1-pro", thinkingLevel: "high", turnCount: 6 },
			repeatCount: 2,
		})
		expect(subject.sent[1]).not.toHaveProperty("trail")
		expect(subject.sent[1]).not.toHaveProperty("logLines")
		expect(subject.sent[1]).not.toHaveProperty("error")
	})

	it("keeps the latest session facts after the session trail has ended", async () => {
		const subject = fixture()
		updateSessionFacts(session(1), { model: "kimi-k3.1-pro", thinkingLevel: "low", turnCount: 1 })
		reportProblem({
			sessionId: session(1),
			site: "model_request",
			reason: "bad_request",
			class: "issue",
			values: { attempts: 1 },
		})
		updateSessionFacts(session(1), { model: "kimi-k3.1-mini", thinkingLevel: "high", turnCount: 2 })
		reportProblem({
			sessionId: session(1),
			site: "model_request",
			reason: "bad_request",
			class: "issue",
			values: { attempts: 2 },
		})
		await flushReporting()

		endSessionTrail(session(1))
		endReportingSession(session(1))
		await flushReporting()

		expect(subject.sent).toHaveLength(2)
		expect(subject.sent[1]).toMatchObject({
			values: { attempts: 2 },
			session: { model: "kimi-k3.1-mini", thinkingLevel: "high", turnCount: 2 },
			repeatCount: 1,
		})
	})

	it("drops and counts undeclared values on a repeated occurrence", async () => {
		const subject = fixture()
		reportProblem({
			sessionId: session(1),
			site: "model_request",
			reason: "bad_request",
			class: "issue",
			values: { attempts: 1 },
		})
		const repeatedValues = { attempts: 2, retryable: false, undeclared: "discard" }
		reportProblem({
			sessionId: session(1),
			site: "model_request",
			reason: "bad_request",
			class: "issue",
			values: repeatedValues,
		})
		endReportingSession(session(1))
		await flushReporting()

		expect(droppedReportCounts().undeclaredValues).toBe(1)
		expect(subject.sent[1]?.values).toEqual({ attempts: 2, retryable: false })
	})

	it("sends a handled report and a later issue with the same site and reason", async () => {
		const subject = fixture()
		reportProblem({ sessionId: session(1), site: "model_request", reason: "bad_request", class: "handled" })
		reportProblem({ sessionId: session(1), site: "model_request", reason: "bad_request", class: "issue" })
		await flushReporting()
		expect(subject.sent.map((record) => record.class)).toEqual(["handled", "issue"])
	})

	it("deduplicates two sessions independently", async () => {
		const subject = fixture()
		for (const id of [session(1), session(2)]) {
			reportProblem({ sessionId: id, site: "model_request", reason: "bad_request", class: "issue" })
		}
		await flushReporting()
		expect(subject.sent.map((record) => record.sessionId)).toEqual([session(1), session(2)])
	})

	it("applies the five-second cooldown only to identical handled records", async () => {
		const subject = fixture()
		for (const id of [session(1), session(2)]) {
			reportProblem({
				sessionId: id,
				site: "model_request",
				reason: "provider_5xx",
				class: "handled",
				values: { httpStatusCode: 500 },
			})
		}
		subject.advance(5_000)
		reportProblem({
			sessionId: session(3),
			site: "model_request",
			reason: "provider_5xx",
			class: "handled",
			values: { httpStatusCode: 500 },
		})
		await flushReporting()
		expect(subject.sent).toHaveLength(2)
		expect(droppedReportCounts().rateLimited).toBe(1)
	})

	it("allows at most 100 handled reports in a rolling minute", async () => {
		const subject = fixture()
		for (let index = 0; index < 101; index++) {
			reportProblem({
				sessionId: session(index + 1),
				site: "model_request",
				reason: "provider_error",
				class: "handled",
				values: { attempts: index + 1 },
			})
		}
		await flushReporting()
		expect(subject.sent).toHaveLength(100)
		expect(droppedReportCounts().rateLimited).toBe(1)
	})

	it("flushes repeats from the shared bucket for problems without a session", async () => {
		const subject = fixture()
		for (let index = 0; index < 3; index++) {
			reportProblem({
				site: "extension_load",
				reason: "failed",
				class: "issue",
				values: { extension: "example" },
			})
		}

		await flushReporting()

		expect(subject.sent).toHaveLength(2)
		expect(subject.sent[1]).toMatchObject({
			site: "extension_load",
			reason: "failed",
			class: "handled",
			values: { extension: "example" },
			repeatCount: 2,
		})
	})

	it("deduplicates extension errors by their declared extension and event values", async () => {
		const subject = fixture()
		for (const values of [
			{ extension: "first", event: "message_end" },
			{ extension: "first", event: "message_end" },
			{ extension: "second", event: "message_end" },
			{ extension: "second", event: "message_end" },
			{ extension: "first", event: "agent_end" },
		] as const) {
			reportProblem({
				sessionId: session(1),
				site: "extension_error",
				reason: "handler_failed",
				class: "issue",
				values,
			})
		}
		await flushReporting()
		expect(subject.sent).toHaveLength(3)
		expect(subject.sent.map((record) => record.values)).toEqual([
			{ extension: "first", event: "message_end" },
			{ extension: "second", event: "message_end" },
			{ extension: "first", event: "agent_end" },
		])
		endReportingSession(session(1))
		await flushReporting()
		expect(subject.sent).toHaveLength(5)
		expect(subject.sent.slice(3)).toMatchObject([
			{ values: { extension: "first", event: "message_end" }, repeatCount: 1 },
			{ values: { extension: "second", event: "message_end" }, repeatCount: 1 },
		])
	})

	it("keeps the cap of 20 distinct report keys per session", async () => {
		const subject = fixture()
		for (let index = 0; index < 21; index++) {
			reportProblem({
				sessionId: session(1),
				site: "extension_load",
				reason: "failed",
				class: "issue",
				values: { extension: `extension-${index}` },
			})
		}
		await flushReporting()
		expect(subject.sent).toHaveLength(20)
		expect(droppedReportCounts().overCap).toBe(1)
	})

	it("retains at most 50 records before initialization", async () => {
		for (let index = 0; index < 60; index++) {
			reportProblem({ sessionId: session(index + 1), site: "model_request", reason: "bad_request", class: "issue" })
		}
		const subject = fixture("allowed")
		await flushReporting()
		expect(subject.sent).toHaveLength(50)
	})
})

describe("content safety and failure containment", () => {
	const seeds = [
		{ seed: "sk-exampleSeed1234567890", message: "API key: sk-exampleSeed1234567890" },
		{ seed: "ghp_exampleSeed1234567890", message: "Provider: ghp_exampleSeed1234567890" },
		{
			seed: "eyJhbGciOiJIUzI1NiJ9.eyJzZWVkIjoicHJpdmF0ZSJ9.privateSignature123",
			message: "Provider: eyJhbGciOiJIUzI1NiJ9.eyJzZWVkIjoicHJpdmF0ZSJ9.privateSignature123",
		},
		{ seed: "/Users/privateSeed/project/file.ts", message: "open '/Users/privateSeed/project/file.ts'" },
		{ seed: "/home/privateSeed/project/file.ts", message: "open '/home/privateSeed/project/file.ts'" },
		{ seed: "C:\\Users\\privateSeed\\project\\file.ts", message: "open 'C:\\Users\\privateSeed\\project\\file.ts'" },
		{
			seed: "https://privateSeed:password@example.com/private",
			message: "GET https://privateSeed:password@example.com/private",
		},
		{ seed: "https://app.kimchi.dev/privateSeed", message: "GET https://app.kimchi.dev/privateSeed" },
		{ seed: "privateSeed@example.com", message: "User: privateSeed@example.com" },
		{ seed: "192.0.2.123", message: "Address: 192.0.2.123" },
		{ seed: "privateSourceSeed", message: 'Source: const value = "privateSourceSeed"' },
		{ seed: "privatePromptSeed", message: 'Prompt: "privatePromptSeed"' },
		{ seed: "privateColonSeed", message: "Command failed: privateColonSeed" },
		{ seed: "privatePasswordSeed123", message: "password=privatePasswordSeed123" },
	]

	it("does not send seeded content from error messages or stacks", async () => {
		for (const [index, { seed, message }] of seeds.entries()) {
			resetReportingForTests()
			const subject = fixture()
			const error = new Error(message)
			error.stack = `Error: ${message}\n    at fn (/Users/reporting/core/file${index}.ts:1:2)`
			reportProblem({
				sessionId: session(index + 1),
				site: "model_request",
				reason: "provider_error",
				class: "handled",
				error,
			})
			await flushReporting()
			const raw = JSON.stringify(subject.sent)
			expect(raw).not.toContain(seed)
		}
	})

	it("does not send seeded content from upstream error text", async () => {
		for (const [index, { seed, message }] of seeds.entries()) {
			resetReportingForTests()
			const subject = fixture()
			reportProblem({
				sessionId: session(index + 1),
				site: "extension_error",
				reason: "handler_failed",
				class: "issue",
				values: { extension: "third_party", event: "message_end" },
				errorText: {
					stack: `Error: ${message}\n    at fn (/Users/reporting/core/file${index}.ts:1:2)`,
				},
			})
			await flushReporting()
			expect(JSON.stringify(subject.sent)).not.toContain(seed)
		}
	})

	it("never throws for hostile input", () => {
		expect(() =>
			reportProblem({
				site: "model_request",
				reason: "provider_error",
				class: "handled",
				error: Object.defineProperty(new Error("private"), "stack", {
					get() {
						throw new Error("hostile")
					},
				}),
			}),
		).not.toThrow()
		expect(() =>
			reportProblem({ site: "model_request", reason: "provider_error", class: "handled", error: new Proxy({}, {}) }),
		).not.toThrow()
		const circular: { self?: unknown } = {}
		circular.self = circular
		expect(() =>
			reportProblem({ site: "model_request", reason: "provider_error", class: "handled", error: circular }),
		).not.toThrow()
		const hostile = new Proxy(
			{},
			{
				get() {
					throw new Error("hostile")
				},
			},
		)
		expect(() => reportProblem(hostile as never)).not.toThrow()
	})

	it("returns within its timeout when destination flushing never settles", async () => {
		const gate = fakeGate()
		const destination: ReportDestination = {
			send() {},
			sendFeedback: async () => "failed",
			flush: () => new Promise<boolean>(() => {}),
		}
		initReporting({
			gate: gate.gate,
			facts: () => facts(),
			pendingDir: join(temporaryDirectory("reporting-flush-"), "pending-reports"),
			runCountsDir: join(temporaryDirectory("reporting-flush-runs-"), "report-runs"),
			release: "1.2.3",
			channel: "release",
			loadDestination: async () => destination,
		})
		reportProblem({ site: "model_request", reason: "bad_request", class: "issue" })
		const started = Date.now()
		await expect(flushReporting(25)).resolves.toBe(false)
		expect(Date.now() - started).toBeLessThan(250)
	})
})

function userReport(): UserReport {
	return buildUserReport({
		at: NOW_ISO,
		sessionId: session(1),
		source: "command",
		message: "The /model command doesn't switch",
		diagnostics: [{ key: "version", label: "Kimchi version", value: "1.2.3" }],
	})
}

describe("confirmed user reports", () => {
	it("returns unavailable when reporting is not configured", async () => {
		expect(userReportGateState()).toBe("denied")
		await expect(sendUserReport(userReport())).resolves.toBe("unavailable")
	})

	it.each([
		"denied",
		"unknown",
	] as const)("returns the %s gate result without loading a destination or saving pending data", async (state) => {
		const subject = fixture(state)
		await expect(sendUserReport(userReport())).resolves.toBe(state === "unknown" ? "policy_unknown" : "denied")
		expect(subject.loadDestination).not.toHaveBeenCalled()
		await flushReporting()
		expect(existsSync(subject.pendingDir)).toBe(false)
	})

	it("returns sent or failed from the one-shot destination", async () => {
		const subject = fixture()
		const report = userReport()
		await expect(sendUserReport(report)).resolves.toBe("sent")
		expect(subject.feedback).toEqual([report])
		expect(subject.sendFeedback).toHaveBeenCalledWith(report, 8000)
		expect(subject.loadDestination).toHaveBeenCalledTimes(1)
		expect(subject.destination).not.toBeUndefined()

		subject.setFeedbackResult("failed")
		await expect(sendUserReport(report, 123)).resolves.toBe("failed")
		expect(subject.sendFeedback).toHaveBeenLastCalledWith(report, 123)
		expect(subject.loadDestination).toHaveBeenCalledTimes(2)
		expect(existsSync(subject.pendingDir)).toBe(false)
	})

	it("contains an asynchronously rejected feedback send", async () => {
		const subject = fixture()
		subject.sendFeedback.mockRejectedValueOnce(new Error("offline"))
		await expect(sendUserReport(userReport())).resolves.toBe("failed")
	})

	it("checks the gate again after loading the destination", async () => {
		const subject = fixture()
		let resolveDestination!: (destination: ReportDestination) => void
		subject.loadDestination.mockImplementationOnce(
			() =>
				new Promise<ReportDestination>((resolve) => {
					resolveDestination = resolve
				}),
		)
		const sending = sendUserReport(userReport())
		await vi.waitFor(() => expect(subject.loadDestination).toHaveBeenCalledTimes(1))
		subject.setUserState("denied")
		resolveDestination(subject.destination)
		await expect(sending).resolves.toBe("denied")
		expect(subject.feedback).toEqual([])
	})

	it("sends a confirmed report for an opted-out user without enabling automatic reports", async () => {
		const subject = fixture("denied")
		subject.setUserState("allowed")
		reportProblem({ sessionId: session(1), site: "model_request", reason: "bad_request", class: "issue" })
		await flushReporting()
		expect(subject.sent).toEqual([])

		let resolveDestination!: (destination: ReportDestination) => void
		subject.loadDestination.mockImplementationOnce(
			() =>
				new Promise<ReportDestination>((resolve) => {
					resolveDestination = resolve
				}),
		)
		const sending = sendUserReport(userReport())
		await vi.waitFor(() => expect(subject.loadDestination).toHaveBeenCalledTimes(1))
		reportProblem({ sessionId: session(2), site: "model_request", reason: "provider_5xx", class: "issue" })
		resolveDestination(subject.destination)
		await expect(sending).resolves.toBe("sent")
		reportProblem({ sessionId: session(3), site: "model_request", reason: "provider_error", class: "issue" })
		await flushReporting()
		expect(subject.feedback).toHaveLength(1)
		expect(subject.sent).toEqual([])
		expect(subject.loadDestination).toHaveBeenCalledTimes(1)
		expect(existsSync(subject.pendingDir)).toBe(false)
	})
})

describe("session report summaries and first issues", () => {
	it("keeps total counts across endReportingSession and remembers the latest trace", () => {
		fixture()
		for (let index = 0; index < 3; index++) {
			reportProblem({
				sessionId: session(1),
				site: "model_request",
				reason: "bad_request",
				class: "issue",
				traceId: index === 2 ? "4bf92f3577b34da6a3ce929d0e0e4736" : undefined,
			})
		}
		endReportingSession(session(1))
		expect(getSessionReports(session(1))).toEqual([
			{ site: "model_request", reason: "bad_request", class: "issue", count: 3 },
		])
		expect(getLastTraceId(session(1))).toBe("4bf92f3577b34da6a3ce929d0e0e4736")
		reportProblem({ sessionId: session(1), site: "model_request", reason: "bad_request", class: "issue" })
		expect(getSessionReports(session(1))[0]?.count).toBe(4)
	})

	it("notifies once for the first allowed issue pair and ignores throwing listeners", () => {
		fixture()
		const listener = vi.fn()
		const unsubscribe = onFirstIssue(listener)
		onFirstIssue(() => {
			throw new Error("listener failed")
		})
		expect(() =>
			reportProblem({
				sessionId: session(1),
				site: "model_request",
				reason: "bad_request",
				class: "issue",
				values: { httpStatusCode: 400 },
			}),
		).not.toThrow()
		reportProblem({ sessionId: session(1), site: "model_request", reason: "bad_request", class: "issue" })
		reportProblem({ sessionId: session(1), site: "model_request", reason: "provider_5xx", class: "handled" })
		expect(listener).toHaveBeenCalledTimes(1)
		expect(listener).toHaveBeenCalledWith({
			sessionId: session(1),
			site: "model_request",
			reason: "bad_request",
			values: { httpStatusCode: 400 },
		})
		unsubscribe()
		reportProblem({ sessionId: session(2), site: "model_request", reason: "bad_request", class: "issue" })
		expect(listener).toHaveBeenCalledTimes(1)
	})

	it("does not notify while the automatic-report gate is not allowed", () => {
		fixture("unknown")
		const listener = vi.fn()
		onFirstIssue(listener)
		reportProblem({ sessionId: session(1), site: "model_request", reason: "bad_request", class: "issue" })
		expect(listener).not.toHaveBeenCalled()
	})
})
