import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { setFixedErrorMessagesForTests } from "./fixed-messages.js"
import type { ProblemRecord, ProcessFacts } from "./record.js"
import { flushReporting, initReporting, reportProblem, resetReportingForTests } from "./report.js"
import { createSentryDestination, scrubEvent, scrubFeedback, scrubLog, toEvent, toFeedback, toLog } from "./sentry.js"
import { resetSessionTrailForTests } from "./session-trail.js"
import { setSourceFilesForTests } from "./source-files.js"
import { buildUserReport, formatUserReport, prepareNote, type UserReport } from "./user-report.js"

const NOW = "2026-01-08T00:00:00.000Z"
const SESSION_ID = "00000000-0000-4000-8000-000000000001"
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
const directories: string[] = []
const SENTRY_SDK = { name: "kimchi.harness", version: "11.27.0", settings: { infer_ip: "never" } }

function facts(): ProcessFacts {
	return {
		version: "1.2.3",
		channel: "release",
		os: "darwin",
		arch: "arm64",
		runMode: "acp",
		clientName: "test-client",
		system: {
			osRelease: "25.6.0",
			cpuCount: 8,
			memoryGb: 16,
			runtime: "node",
			runtimeVersion: "22.14.0",
			uptimeSeconds: 3600,
			rssMb: 512,
			heapUsedMb: 128,
			terminalColumns: 120,
			terminalRows: 40,
		},
	}
}

function expectedContexts() {
	return {
		os: { name: "macOS", kernel_version: "25.6.0" },
		device: { arch: "arm64", processor_count: 8, memory_size: 16 * 2 ** 30 },
		runtime: { name: "node", version: "22.14.0" },
		app: {
			app_version: "1.2.3",
			app_memory: 512 * 2 ** 20,
			app_start_time: new Date(Date.parse(NOW) - 3600 * 1000).toISOString(),
		},
		harness: {
			channel: "release",
			run_mode: "acp",
			client_name: "test-client",
			uptime_seconds: 3600,
			heap_used_mb: 128,
			terminal_columns: 120,
			terminal_rows: 40,
		},
	}
}

function record(overrides: Partial<ProblemRecord> = {}): ProblemRecord {
	return {
		v: 1,
		at: NOW,
		site: "model_request",
		reason: "bad_request",
		class: "issue",
		sessionId: SESSION_ID,
		traceId: TRACE_ID,
		values: { httpStatusCode: 400, attempts: 1, retryable: false, provider: "kimchi", model: "kimi-k3.1-pro" },
		facts: facts(),
		...overrides,
	}
}

function userReport(
	message = "The /model command doesn't switch",
	conversationText?: string,
	logText?: string,
): UserReport {
	return buildUserReport({
		at: NOW,
		sessionId: SESSION_ID,
		previousSessionId: "00000000-0000-4000-8000-000000000002",
		source: "command",
		trigger: "model_failure",
		message,
		...(conversationText !== undefined
			? {
					conversation: {
						text: conversationText,
						bytes: Buffer.byteLength(conversationText),
						entries: 1,
						leftOut: 0,
						tooOld: 0,
						redactions: 1,
						hasSystemPrompt: false,
						subagentTranscripts: 0,
					},
				}
			: {}),
		...(logText !== undefined
			? {
					log: {
						text: logText,
						bytes: Buffer.byteLength(logText),
						lines: logText.split("\n").length - 1,
						leftOut: 0,
						redactions: 0,
					},
				}
			: {}),
		diagnostics: [
			{ key: "version", label: "Kimchi version", value: "1.2.3" },
			{ key: "os", label: "System", value: "darwin" },
			{ key: "arch", label: "Architecture", value: "arm64" },
			{ key: "contextPercent", label: "Context used", value: 42 },
			{ key: "extendedKeyboard", label: "Extended keyboard", value: false },
		],
	})
}

function fullUserReport(): UserReport {
	return buildUserReport({
		...userReport(),
		organizationId: "org_123",
		system: facts().system,
		session: sessionFacts(),
		trail: trail(),
	})
}

function sessionFacts(): NonNullable<ProblemRecord["session"]> {
	return {
		model: "kimi-k3.1-pro",
		thirdPartyProvider: false,
		thinkingLevel: "high",
		subagent: false,
		turnCount: 3,
		toolCount: 4,
		toolFailures: 1,
		compactions: 1,
		contextPercent: 42,
	}
}

function trail(): NonNullable<ProblemRecord["trail"]> {
	return [
		{ at: NOW, kind: "turn_started", values: {} },
		{ at: new Date(Date.parse(NOW) + 1000).toISOString(), kind: "model_response", values: { status: 400 } },
		{
			at: new Date(Date.parse(NOW) + 2000).toISOString(),
			kind: "tool",
			values: { name: "bash", ok: false, durationMs: 12 },
		},
	]
}

function expectedSessionContext() {
	return {
		model: "kimi-k3.1-pro",
		third_party_provider: false,
		thinking_level: "high",
		subagent: false,
		turn_count: 3,
		tool_count: 4,
		tool_failures: 1,
		compactions: 1,
		context_percent: 42,
	}
}

function expectedSessionAttributes() {
	return {
		sessionModel: "kimi-k3.1-pro",
		sessionThirdPartyProvider: false,
		sessionThinkingLevel: "high",
		sessionSubagent: false,
		sessionTurnCount: 3,
		sessionToolCount: 4,
		sessionToolFailures: 1,
		sessionCompactions: 1,
		sessionContextPercent: 42,
	}
}

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "reporting-sentry-"))
	directories.push(directory)
	return directory
}

function fixture(
	canSend: () => boolean = () => true,
	withSink = true,
	organizationId: () => string | undefined = () => undefined,
) {
	const sinkPath = withSink ? join(temporaryDirectory(), "reports.ndjson") : undefined
	const destination = createSentryDestination({
		dsn: "http://public@localhost/1",
		release: "1.2.3",
		environment: "test",
		canSend,
		organizationId,
		...(sinkPath !== undefined ? { sinkPath } : {}),
	})
	return { destination, sinkPath }
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sinkEnvelopes(path: string): Record<string, unknown>[][] {
	if (!existsSync(path)) return []
	return readFileSync(path, "utf-8")
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => {
			const wrapper = JSON.parse(line) as { body: string }
			return wrapper.body
				.split("\n")
				.filter((part) => part.length > 0)
				.map((part) => JSON.parse(part) as Record<string, unknown>)
		})
}

function sinkLines(path: string): Record<string, unknown>[] {
	return sinkEnvelopes(path).flat()
}

function itemPayloads(path: string, type: string): Record<string, unknown>[] {
	const payloads: Record<string, unknown>[] = []
	for (const envelope of sinkEnvelopes(path)) {
		for (let index = 1; index < envelope.length - 1; index += 2) {
			if (envelope[index].type === type) payloads.push(envelope[index + 1])
		}
	}
	return payloads
}

function logItems(path: string): Record<string, unknown>[] {
	return itemPayloads(path, "log").flatMap((payload) =>
		Array.isArray(payload.items) ? payload.items.filter(isObject) : [],
	)
}

function attribute(log: Record<string, unknown>, name: string): unknown {
	if (!isObject(log.attributes)) return undefined
	const value = log.attributes[name]
	return isObject(value) && "value" in value ? value.value : value
}

afterEach(() => {
	setFixedErrorMessagesForTests(undefined)
	setSourceFilesForTests(undefined)
	resetReportingForTests()
	resetSessionTrailForTests()
	vi.useRealTimers()
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("Sentry destination", () => {
	it("writes an issue as one event item", async () => {
		const subject = fixture()
		subject.destination.send(record())
		await subject.destination.flush(1000)
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		const events = itemPayloads(subject.sinkPath, "event")
		expect(events).toHaveLength(1)
		for (const event of events) {
			expect(event).toMatchObject({ platform: "node", sdk: SENTRY_SDK })
		}
		expect(events[0]).toMatchObject({
			level: "error",
			contexts: { trace: { trace_id: expect.stringMatching(/^[0-9a-f]{32}$/) } },
			message: "model_request: bad_request",
			release: "1.2.3",
			tags: {
				scope: "model_request",
				errorCode: "bad_request",
				httpStatusCode: "400",
				attempts: "1",
				sessionId: SESSION_ID,
				traceId: TRACE_ID,
				acpClient: "test-client",
			},
		})
	})

	it("writes a handled record as one log item", async () => {
		const subject = fixture()
		subject.destination.send(record({ class: "handled", reason: "provider_5xx", values: { httpStatusCode: 503 } }))
		await subject.destination.flush(1000)
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		const logs = logItems(subject.sinkPath)
		expect(logs).toHaveLength(1)
		expect(sinkLines(subject.sinkPath)[0]).toMatchObject({
			sdk: { name: "kimchi.harness", version: SENTRY_SDK.version },
		})
		expect(logs[0]).toMatchObject({ body: "model_request: provider_5xx", level: "error" })
		expect(attribute(logs[0], "harnessVersion")).toBe("1.2.3")
		expect(attribute(logs[0], "occurredAt")).toBe(NOW)
	})

	it("writes subcommand facts to issue events and handled logs", async () => {
		const subject = fixture()
		const commandFacts: ProcessFacts = { ...facts(), runMode: "command", command: "login" }
		subject.destination.send(record({ facts: commandFacts }))
		subject.destination.send(record({ class: "handled", facts: commandFacts }))
		await subject.destination.flush(1000)
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		const events = itemPayloads(subject.sinkPath, "event")
		const logs = logItems(subject.sinkPath)
		expect(events).toHaveLength(1)
		expect(events[0]).toMatchObject({
			tags: { command: "login", runMode: "command" },
			contexts: { harness: { command: "login", run_mode: "command" } },
		})
		expect(logs).toHaveLength(1)
		expect(attribute(logs[0], "command")).toBe("login")
	})

	it("omits absent subcommand facts from issue events and handled logs", async () => {
		const subject = fixture()
		subject.destination.send(record())
		subject.destination.send(record({ class: "handled" }))
		await subject.destination.flush(1000)
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		const events = itemPayloads(subject.sinkPath, "event")
		const logs = logItems(subject.sinkPath)
		expect(events).toHaveLength(1)
		expect(events[0]).not.toHaveProperty("tags.command")
		expect(events[0]).not.toHaveProperty("contexts.harness.command")
		expect(logs).toHaveLength(1)
		expect(attribute(logs[0], "command")).toBeUndefined()
	})

	it("drops invalid subcommand tags and log attributes", () => {
		expect(scrubEvent({ tags: { command: "Login" } })).toEqual({ sdk: SENTRY_SDK, tags: {} })
		expect(
			scrubLog({ level: "warn", message: "model_request: bad_request", attributes: { command: "Login" } }),
		).toEqual({
			level: "warn",
			message: "model_request: bad_request",
			attributes: {},
		})
	})

	it("renders repeat summaries with all handled attributes and repeat markers", async () => {
		const first = toLog(record({ class: "handled", session: sessionFacts() }))
		const repeated = record({ class: "handled", repeatCount: 2, session: sessionFacts() })
		expect(toLog(repeated)).toEqual({
			...first,
			attributes: { ...first.attributes, eventType: "repeat", repeatCount: 2 },
		})

		const subject = fixture()
		subject.destination.send(repeated)
		await subject.destination.flush(1000)
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		const logs = logItems(subject.sinkPath)
		expect(attribute(logs[0], "eventType")).toBe("repeat")
		expect(attribute(logs[0], "repeatCount")).toBe(2)
	})

	it("writes an exception with frames outermost first", async () => {
		const subject = fixture()
		subject.destination.send(
			record({
				error: {
					type: "Error",
					code: "ENOENT",
					frames: [
						{ function: "inner", filename: "inner.ts", lineno: 1, colno: 2 },
						{ function: "outer", filename: "outer.ts", lineno: 3, colno: 4 },
					],
				},
			}),
		)
		await subject.destination.flush(1000)
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		expect(itemPayloads(subject.sinkPath, "event")[0]).toMatchObject({
			exception: {
				values: [
					{
						type: "model_request: bad_request",
						value: "Error ENOENT",
						stacktrace: {
							frames: [
								{ function: "outer", filename: "outer.ts", lineno: 3, colno: 4 },
								{ function: "inner", filename: "inner.ts", lineno: 1, colno: 2 },
							],
						},
					},
				],
			},
			tags: { errorType: "Error", nodeErrorCode: "ENOENT" },
		})
	})

	it("titles an exception with its site and reason", () => {
		expect(toEvent(record({ error: { type: "TypeError", code: "ENOENT" } }))).toMatchObject({
			exception: {
				values: [{ type: "model_request: bad_request", value: "TypeError ENOENT" }],
			},
		})
		expect(toEvent(record({ error: { type: "TypeError" } }))).toMatchObject({
			exception: {
				values: [{ type: "model_request: bad_request", value: "TypeError" }],
			},
		})
		expect(toEvent(record({ error: { type: "NonError" } }))).toMatchObject({
			exception: {
				values: [{ type: "model_request: bad_request", value: "NonError" }],
			},
		})
	})

	it("marks crash exceptions as unhandled and fatal, and other exceptions as handled", () => {
		expect(
			toEvent(record({ site: "crash", reason: "uncaught_exception", values: {}, error: { type: "Error" } })),
		).toMatchObject({
			level: "fatal",
			exception: { values: [{ mechanism: { type: "generic", handled: false } }] },
		})
		expect(toEvent(record({ error: { type: "Error" } }))).toMatchObject({
			level: "error",
			exception: { values: [{ mechanism: { type: "generic", handled: true } }] },
		})
	})

	it("writes nothing while canSend is false", async () => {
		const subject = fixture(() => false)
		subject.destination.send(record())
		subject.destination.send(record({ class: "handled" }))
		await expect(subject.destination.flush(1000)).resolves.toBe(false)
		expect(subject.sinkPath && existsSync(subject.sinkPath)).toBe(false)
	})

	it("checks canSend again when buffered logs flush", async () => {
		let allowed = true
		const subject = fixture(() => allowed)
		subject.destination.send(record({ class: "handled" }))
		allowed = false
		await subject.destination.flush(1000)
		expect(subject.sinkPath && existsSync(subject.sinkPath)).toBe(false)
	})

	it("binds buffered logs and later sends to their destination revision", async () => {
		const sinkPath = join(temporaryDirectory(), "revision.ndjson")
		const accountHash = "privateReportingIdentityHash123"
		let revision = 1
		let dispatched = 0
		initReporting({
			gate: {
				state: () => "allowed",
				userReportState: () => "allowed",
				revision: () => revision,
				account: () => accountHash,
				policyKnown: () => true,
				onChange: () => () => {},
				dispose: () => {},
			},
			facts,
			pendingDir: join(temporaryDirectory(), "pending-reports"),
			runCountsDir: join(temporaryDirectory(), "report-runs"),
			release: "1.2.3",
			channel: "release",
			loadDestination: async (canSend) => {
				const destination = createSentryDestination({
					dsn: "http://public@localhost/1",
					release: "1.2.3",
					environment: "test",
					canSend,
					sinkPath,
				})
				return {
					send(record) {
						dispatched++
						destination.send(record)
					},
					sendFeedback: (report, timeoutMs) => destination.sendFeedback(report, timeoutMs),
					flush: (timeoutMs) => destination.flush(timeoutMs),
				}
			},
		})
		reportProblem({ sessionId: SESSION_ID, site: "model_request", reason: "bad_request", class: "handled" })
		await vi.waitFor(() => expect(dispatched).toBe(1))

		revision = 2
		await flushReporting()
		expect(existsSync(sinkPath)).toBe(false)

		reportProblem({ sessionId: SESSION_ID, site: "model_request", reason: "provider_5xx", class: "handled" })
		await flushReporting()
		expect(dispatched).toBe(2)
		expect(logItems(sinkPath)).toHaveLength(1)
		expect(logItems(sinkPath)[0]).toMatchObject({ body: "model_request: provider_5xx" })
		expect(readFileSync(sinkPath, "utf8")).not.toContain(accountHash)
	})

	it("adds no process listeners", async () => {
		const listenerCounts = () =>
			Object.fromEntries(
				process
					.eventNames()
					.map((name) => [String(name), process.listenerCount(name)] as const)
					.sort(([left], [right]) => left.localeCompare(right)),
			)
		const before = listenerCounts()
		const subject = fixture()
		subject.destination.send(record())
		subject.destination.send(record({ class: "handled" }))
		await subject.destination.flush(1000)
		expect(listenerCounts()).toEqual(before)
	})

	it("uses global fetch and contains transport failures", async () => {
		const fetchMock = vi.fn(async () => {
			throw new Error("offline")
		})
		vi.stubGlobal("fetch", fetchMock)
		const subject = fixture(() => true, false)
		subject.destination.send(record())
		await expect(subject.destination.flush(1000)).resolves.toBe(false)
		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringContaining("localhost"),
			expect.objectContaining({ method: "POST" }),
		)
	})

	it("confirms delivery only for 2xx responses and resets outcomes after each flush", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response(null, { status: 500 }))
			.mockResolvedValueOnce(new Response(null, { status: 204 }))
		vi.stubGlobal("fetch", fetchMock)
		const subject = fixture(() => true, false)
		subject.destination.send(record())
		await expect(subject.destination.flush(1000)).resolves.toBe(false)
		subject.destination.send(record())
		await expect(subject.destination.flush(1000)).resolves.toBe(true)
	})

	it("fails reports and run counts dropped after a rate-limit response", async () => {
		const fetchMock = vi.fn(async () => new Response(null, { status: 429 }))
		vi.stubGlobal("fetch", fetchMock)
		const subject = fixture(() => true, false)
		subject.destination.send(record())
		await expect(subject.destination.flush(1000)).resolves.toBe(false)
		subject.destination.send(record())
		await expect(subject.destination.flush(1000)).resolves.toBe(false)

		const sendRunCounts = subject.destination.sendRunCounts
		if (!sendRunCounts) throw new Error("missing run-count destination")
		const bucket = {
			hour: "2026-01-07T23:00:00.000Z",
			release: "1.2.3",
			channel: "release" as const,
			exited: 1,
			errored: 0,
			crashed: 0,
		}
		await expect(sendRunCounts([bucket])).resolves.toBe(false)
		await expect(sendRunCounts([bucket])).resolves.toBe(false)
		expect(fetchMock).toHaveBeenCalledTimes(2)
	})

	it("resolves flush for settled reports while a run-count request remains unanswered", async () => {
		const responses: Array<(response: Response) => void> = []
		const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
			return new Promise<Response>((resolve, reject) => {
				responses.push(resolve)
				init?.signal?.addEventListener("abort", () => reject(new Error("request aborted")), { once: true })
			})
		})
		vi.stubGlobal("fetch", fetchMock)
		const subject = fixture(() => true, false)
		subject.destination.send(record())
		await vi.waitFor(() => expect(responses).toHaveLength(1))
		responses[0](new Response(null, { status: 200 }))
		await vi.waitFor(() => expect(subject.destination.inFlightRequests()).toBe(0))

		const sendRunCounts = subject.destination.sendRunCounts
		if (!sendRunCounts) throw new Error("missing run-count destination")
		let runCountsSettled = false
		const runCounts = sendRunCounts([
			{
				hour: "2026-01-07T23:00:00.000Z",
				release: "1.2.3",
				channel: "release",
				exited: 1,
				errored: 0,
				crashed: 0,
			},
		]).finally(() => {
			runCountsSettled = true
		})
		await vi.waitFor(() => expect(responses).toHaveLength(2))
		try {
			await expect(subject.destination.flush(2000)).resolves.toBe(true)
			expect(runCountsSettled).toBe(false)
		} finally {
			responses[1](new Response(null, { status: 200 }))
			await runCounts
		}
	})

	it("waits for an unanswered report request until its response arrives", async () => {
		let answerReport!: (response: Response) => void
		const fetchMock = vi.fn(() => {
			return new Promise<Response>((resolve) => {
				answerReport = resolve
			})
		})
		vi.stubGlobal("fetch", fetchMock)
		const subject = fixture(() => true, false)
		subject.destination.send(record())
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())

		let flushSettled = false
		const flushing = subject.destination.flush(2000).finally(() => {
			flushSettled = true
		})
		await Promise.resolve()
		await Promise.resolve()
		expect(flushSettled).toBe(false)
		answerReport(new Response(null, { status: 200 }))
		await expect(flushing).resolves.toBe(true)
	})

	it("waits for a report request that starts after flush is called", async () => {
		let answerReport!: (response: Response) => void
		const fetchMock = vi.fn(() => {
			return new Promise<Response>((resolve) => {
				answerReport = resolve
			})
		})
		vi.stubGlobal("fetch", fetchMock)
		const subject = fixture(() => true, false)
		subject.destination.send(record())

		let flushSettled = false
		const flushing = subject.destination.flush(2000).finally(() => {
			flushSettled = true
		})
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
		expect(flushSettled).toBe(false)
		answerReport(new Response(null, { status: 200 }))
		await expect(flushing).resolves.toBe(true)
	})

	it("treats a sessions-shaped attachment line as report content at the flush deadline", async () => {
		vi.useFakeTimers()
		const { ServerRuntimeClient } = await import(["@", "sentry/core/server"].join(""))
		type TestClient = InstanceType<typeof ServerRuntimeClient>
		type TestEnvelope = [unknown, Array<[{ type: "attachment"; length: number }, string]>]
		const clientPrototype = ServerRuntimeClient.prototype
		const originalSendEnvelope = clientPrototype.sendEnvelope
		onTestFinished(() => {
			clientPrototype.sendEnvelope = originalSendEnvelope
		})
		let attachmentAdded = false
		clientPrototype.sendEnvelope = function (this: TestClient, envelope: TestEnvelope) {
			if (!attachmentAdded) {
				attachmentAdded = true
				envelope[1].push([{ type: "attachment", length: 19 }, '{"type":"sessions"}'])
			}
			return originalSendEnvelope.call(this, envelope)
		}
		let requestSignal: AbortSignal | null | undefined
		let requestBody = ""
		const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
			requestSignal = init?.signal
			requestBody = String(init?.body)
			return new Promise<Response>((_resolve, reject) => {
				requestSignal?.addEventListener("abort", () => reject(new Error("request aborted")), { once: true })
			})
		})
		vi.stubGlobal("fetch", fetchMock)
		const subject = fixture(() => true, false)
		subject.destination.send(record())
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
		expect(requestBody.split("\n")).toContain('{"type":"sessions"}')

		const flushing = subject.destination.flush(25)
		await vi.advanceTimersByTimeAsync(24)
		expect(requestSignal?.aborted).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		await expect(flushing).resolves.toBe(false)
		expect(requestSignal?.aborted).toBe(true)
	})

	it("aborts a request after 30 seconds without a flush", async () => {
		vi.useFakeTimers()
		let requestSignal: AbortSignal | undefined
		let requestStartedAt = 0
		const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
			requestStartedAt = Date.now()
			requestSignal = init?.signal ?? undefined
			return new Promise<Response>((_resolve, reject) => {
				requestSignal?.addEventListener("abort", () => reject(new Error("request aborted")), { once: true })
			})
		})
		vi.stubGlobal("fetch", fetchMock)
		const subject = fixture(() => true, false)
		subject.destination.send(record())
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
		expect(subject.destination.inFlightRequests()).toBe(1)

		await vi.advanceTimersByTimeAsync(Math.max(0, requestStartedAt + 29_999 - Date.now()))
		expect(requestSignal?.aborted).toBe(false)
		expect(subject.destination.inFlightRequests()).toBe(1)
		await vi.advanceTimersByTimeAsync(1)
		expect(requestSignal?.aborted).toBe(true)
		expect(subject.destination.inFlightRequests()).toBe(0)
	})

	it("aborts every in-flight request when the flush budget expires", async () => {
		const server = createServer((_request, _response) => {
			// Deliberately never answer; the destination must abort this request.
		})
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject)
				server.listen(0, "127.0.0.1", () => resolve())
			})
			const address = server.address()
			if (address === null || typeof address === "string") throw new Error("missing test server address")
			const destination = createSentryDestination({
				dsn: `http://public@127.0.0.1:${address.port}/1`,
				release: "1.2.3",
				environment: "test",
				canSend: () => true,
			})
			destination.send(record())
			await expect(destination.flush(25)).resolves.toBe(false)
			expect(destination.inFlightRequests()).toBe(0)
		} finally {
			server.closeAllConnections()
			await new Promise<void>((resolve) => server.close(() => resolve()))
		}
	})

	it("does not serialize user or network identity data", async () => {
		const subject = fixture()
		subject.destination.send(record())
		await subject.destination.flush(1000)
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		const raw = readFileSync(subject.sinkPath, "utf-8")
		expect(raw).not.toMatch(/"infer_ip"\s*:\s*"(?!never")[^"]*"/)
		expect(raw).not.toContain("ip_address")
		expect(raw).not.toContain("server_name")
		expect(raw).not.toContain("server.address")
	})
})

describe("confirmed user feedback", () => {
	it("maps the full reviewed report to exactly the declared feedback fields", () => {
		const subject = fullUserReport()
		const event = toFeedback(subject)
		expect(event.user).toEqual({ id: "org_123" })
		expect(event.tags).toMatchObject({ organizationId: "org_123" })
		expect(event.breadcrumbs).toEqual(toEvent(record({ trail: trail() })).breadcrumbs)
		expect(event.contexts).toEqual({
			feedback: { message: subject.message, source: "kimchi-report" },
			os: { name: "macOS", kernel_version: "25.6.0" },
			device: { processor_count: 8, memory_size: 16 * 2 ** 30 },
			runtime: { name: "node", version: "22.14.0" },
			app: {
				app_memory: 512 * 2 ** 20,
				app_start_time: new Date(Date.parse(NOW) - 3600 * 1000).toISOString(),
			},
			harness: {
				uptime_seconds: 3600,
				heap_used_mb: 128,
				terminal_columns: 120,
				terminal_rows: 40,
				...expectedSessionContext(),
			},
		})
	})

	it("rebuilds feedback contexts, user, and breadcrumbs from their allowlists", () => {
		const subject = toFeedback(fullUserReport())
		const timestamp = Date.parse(NOW) / 1000
		const stuffed = {
			...subject,
			user: { ...subject.user, email: ["private", "example.com"].join("@"), username: "private" },
			contexts: {
				...subject.contexts,
				unknown: { value: "private" },
				os: { ...subject.contexts?.os, unknown: "private" },
			},
			breadcrumbs: [
				{ timestamp, category: "unknown", data: {} },
				{ timestamp, category: "turn_started", message: "private", data: {} },
			],
		} as Parameters<typeof scrubFeedback>[0]
		const cleaned = scrubFeedback(stuffed)
		expect(cleaned?.user).toEqual({ id: "org_123" })
		expect(cleaned?.contexts).not.toHaveProperty("unknown")
		expect(cleaned?.contexts?.os).toEqual({ name: "macOS", kernel_version: "25.6.0" })
		expect(cleaned?.breadcrumbs).toEqual([
			{ timestamp, category: "turn_started", type: "default", level: "info", data: {} },
		])
		expect(cleaned?.breadcrumbs?.[0]).not.toHaveProperty("message")
	})

	it("keeps the old feedback shape when the four additions are absent", () => {
		const event = scrubFeedback(toFeedback(userReport()))
		expect(event?.user).toBeUndefined()
		expect(event?.breadcrumbs).toBeUndefined()
		expect(Object.keys(event?.contexts ?? {})).toEqual(["feedback"])
	})

	it("adds exactly the four reviewed values to a full diagnostics attachment", async () => {
		const report = fullUserReport()
		const subject = fixture()
		await expect(subject.destination.sendFeedback(report, 1000)).resolves.toBe("sent")
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		expect(itemPayloads(subject.sinkPath, "attachment")).toEqual([
			{
				...Object.fromEntries(report.diagnostics.map((line) => [line.key, line.value])),
				organizationId: report.organizationId,
				system: report.system,
				session: report.session,
				trail: report.trail,
			},
		])
	})

	it("writes one feedback event and one diagnostics attachment with exactly the reviewed content", async () => {
		const secret = "sk-exampleSeed1234567890"
		const { message } = await prepareNote(
			`The /model command doesn't switch; see https://example.com/docs and /Users/alice/a.ts. ${secret}`,
			async (text) => text,
		)
		const report = userReport(message)
		const subject = fixture()
		await expect(subject.destination.sendFeedback(report, 1000)).resolves.toBe("sent")
		if (!subject.sinkPath) throw new Error("missing sink fixture")

		const events = itemPayloads(subject.sinkPath, "feedback")
		const attachments = itemPayloads(subject.sinkPath, "attachment")
		expect(events).toHaveLength(1)
		expect(attachments).toHaveLength(1)
		expect(events[0]).toMatchObject({
			type: "feedback",
			level: "info",
			platform: "node",
			sdk: SENTRY_SDK,
			contexts: { feedback: { message: report.message, source: "kimchi-report" } },
			tags: {
				sessionId: SESSION_ID,
				previousSessionId: "00000000-0000-4000-8000-000000000002",
				reportSource: "command",
				trigger: "model_failure",
				runMode: "tui",
				os: "darwin",
				arch: "arm64",
				harnessVersion: "1.2.3",
				sessionLogsIncluded: "false",
			},
		})
		expect(attachments[0]).toEqual(Object.fromEntries(report.diagnostics.map((line) => [line.key, line.value])))
		expect(sinkLines(subject.sinkPath)).toContainEqual(
			expect.objectContaining({ type: "attachment", filename: "diagnostics.json", content_type: "application/json" }),
		)
		const formatted = formatUserReport(report)
		expect(formatted).toContain(report.message)
		for (const line of report.diagnostics) expect(formatted).toContain(`${line.label}: ${String(line.value)}`)
		const raw = readFileSync(subject.sinkPath, "utf8")
		expect(raw).not.toContain(secret)
		expect(raw).not.toMatch(/"infer_ip"\s*:\s*"(?!never")[^"]*"/)
	})

	it("drops an unprepared message that still contains a token", async () => {
		const report = userReport("token sk-exampleSeed1234567890")
		const event = scrubFeedback({
			type: "feedback",
			contexts: { feedback: { message: report.message, source: "kimchi-report" } },
		})
		expect(event).toBeNull()
		const subject = fixture()
		await expect(subject.destination.sendFeedback(report, 1000)).resolves.toBe("failed")
		expect(subject.sinkPath && existsSync(subject.sinkPath)).toBe(false)
	})

	it.each([
		[200, "sent"],
		[500, "failed"],
	] as const)("resolves %s delivery as %s", async (status, expected) => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status })),
		)
		const subject = fixture(() => true, false)
		await expect(subject.destination.sendFeedback(userReport(), 1000)).resolves.toBe(expected)
	})

	it("resolves a rejected fetch as failed delivery", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("offline")
			}),
		)
		const subject = fixture(() => true, false)
		await expect(subject.destination.sendFeedback(userReport(), 1000)).resolves.toBe("failed")
	})

	it("resolves false at the delivery timeout", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise<Response>(() => {})),
		)
		const subject = fixture(() => true, false)
		await expect(subject.destination.sendFeedback(userReport(), 20)).resolves.toBe("failed")
	})

	it("attaches exactly the reviewed non-ASCII conversation and tags it as included", async () => {
		const text =
			'{"type":"session","version":3,"id":"s","timestamp":"2026-01-08T00:00:00.000Z","cwd":""}\n{"note":"José 世界"}\n'
		const subject = fixture()
		await expect(subject.destination.sendFeedback(userReport(undefined, text), 1000)).resolves.toBe("sent")
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		expect(sinkLines(subject.sinkPath).filter((item) => item.type === "attachment")).toHaveLength(2)
		const wrapper = JSON.parse(readFileSync(subject.sinkPath, "utf8").trimEnd()) as { body: string }
		expect(wrapper.body.endsWith(text)).toBe(true)
		expect(itemPayloads(subject.sinkPath, "feedback")[0].tags).toMatchObject({ sessionLogsIncluded: "true" })
	})

	it("attaches the exact reviewed log beside the conversation and tags its inclusion", async () => {
		const conversation = "{}\n"
		const log = "first plain log line\nsecond plain log line\n"
		const subject = fixture()
		await expect(subject.destination.sendFeedback(userReport(undefined, conversation, log), 1000)).resolves.toBe("sent")
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		const wrapper = JSON.parse(readFileSync(subject.sinkPath, "utf8").trimEnd()) as { body: string }
		const lines = wrapper.body.split("\n")
		const attachmentHeaders = lines
			.filter((line) => line.includes('"type":"attachment"'))
			.map((line) => JSON.parse(line) as { filename: string; content_type: string })
		expect(attachmentHeaders.map((header) => header.filename)).toEqual([
			"diagnostics.json",
			"session.jsonl",
			"harness.log",
		])
		expect(attachmentHeaders[2]?.content_type).toBe("text/plain")
		const feedbackHeader = lines.findIndex((line) => line.includes('"type":"feedback"'))
		expect(JSON.parse(lines[feedbackHeader + 1] ?? "{}").tags).toMatchObject({
			sessionLogsIncluded: "true",
			harnessLogIncluded: "true",
		})
		const logHeader = lines.findIndex(
			(line) => line.includes('"type":"attachment"') && line.includes('"filename":"harness.log"'),
		)
		expect(lines.slice(logHeader + 1).join("\n")).toBe(log)
	})

	it("omits the log attachment and tags it false when no log was reviewed", async () => {
		const subject = fixture()
		await expect(subject.destination.sendFeedback(userReport(undefined, "{}\n"), 1000)).resolves.toBe("sent")
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		expect(sinkLines(subject.sinkPath).filter((item) => item.type === "attachment")).toHaveLength(2)
		expect(readFileSync(subject.sinkPath, "utf8")).not.toContain("harness.log")
		expect(itemPayloads(subject.sinkPath, "feedback")[0].tags).toMatchObject({
			sessionLogsIncluded: "true",
			harnessLogIncluded: "false",
		})
	})

	it("uses the conversation timeout only for feedback that actually attaches one", async () => {
		const timeout = vi.spyOn(AbortSignal, "timeout")
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 200 })),
		)
		const withoutConversation = fixture(() => true, false)
		await expect(
			withoutConversation.destination.sendFeedback(userReport("The file session.jsonl was mentioned"), 1000),
		).resolves.toBe("sent")
		expect(timeout).toHaveBeenLastCalledWith(5000)
		const withConversation = fixture(() => true, false)
		await expect(
			withConversation.destination.sendFeedback(userReport(undefined, "conversation\n"), 1000),
		).resolves.toBe("sent")
		expect(timeout).toHaveBeenLastCalledWith(60_000)
	})

	it("gzip-compresses a large envelope and preserves its exact plain text", async () => {
		const text = `${"x".repeat(40_000)}\n`
		const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }))
		vi.stubGlobal("fetch", fetchMock)
		const subject = fixture(() => true, false)
		await expect(subject.destination.sendFeedback(userReport(undefined, text), 1000)).resolves.toBe("sent")
		const request = fetchMock.mock.calls[0]?.[1]
		expect(request?.headers).toMatchObject({ "content-encoding": "gzip" })
		const plain = gunzipSync(Buffer.from(request?.body as ArrayBuffer)).toString("utf8")
		expect(plain).toContain('"filename":"session.jsonl"')
		expect(plain.endsWith(text)).toBe(true)
	})

	it("does not compress a small envelope", async () => {
		const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }))
		vi.stubGlobal("fetch", fetchMock)
		const subject = fixture(() => true, false)
		await expect(subject.destination.sendFeedback(userReport(), 1000)).resolves.toBe("sent")
		const request = fetchMock.mock.calls[0]?.[1]
		expect(request?.headers).not.toMatchObject({ "content-encoding": "gzip" })
		expect(Buffer.from(request?.body as ArrayBuffer).toString("utf8")).toContain('"type":"feedback"')
	})

	it.each([
		"60:attachment:organization",
		"60::organization",
	])("returns an unsure conversation result when Sentry rate-limits attachments: %s", async (rateLimits) => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 200, headers: { "x-sentry-rate-limits": rateLimits } })),
		)
		const subject = fixture(() => true, false)
		await expect(subject.destination.sendFeedback(userReport(undefined, "conversation\n"), 1000)).resolves.toBe(
			"sent_conversation_unsure",
		)
	})

	it("does not report attachment uncertainty for another category or without a conversation", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () => new Response(null, { status: 200, headers: { "x-sentry-rate-limits": "60:error:organization" } }),
			),
		)
		const withConversation = fixture(() => true, false)
		await expect(
			withConversation.destination.sendFeedback(userReport(undefined, "conversation\n"), 1000),
		).resolves.toBe("sent")
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(null, { status: 200, headers: { "x-sentry-rate-limits": "60:attachment:organization" } }),
			),
		)
		const withoutConversation = fixture(() => true, false)
		await expect(withoutConversation.destination.sendFeedback(userReport(), 1000)).resolves.toBe("sent")
	})
})

describe("Sentry run-count sessions", () => {
	it("groups buckets by release and sends only validated aggregate fields", async () => {
		const subject = fixture(
			() => true,
			true,
			() => "org-e2e",
		)
		subject.destination.sendRunCounts?.([
			{
				hour: "2026-01-07T23:00:00.000Z",
				release: "1.2.3",
				channel: "release",
				exited: 2,
				errored: 1,
				crashed: 0,
			},
			{
				hour: "2026-01-07T22:00:00.000Z",
				release: "1.2.3",
				channel: "release",
				exited: 0,
				errored: 0,
				crashed: 1,
			},
			{
				hour: "2026-01-07T23:00:00.000Z",
				release: "2.0.0",
				channel: "release",
				exited: 1,
				errored: 0,
				crashed: 0,
			},
		])
		await subject.destination.flush(1000)
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		expect(itemPayloads(subject.sinkPath, "sessions")).toEqual([
			{
				attrs: { release: "1.2.3", environment: "release" },
				aggregates: [
					{
						started: "2026-01-07T23:00:00.000Z",
						exited: 2,
						errored: 1,
						did: "org-e2e",
					},
					{ started: "2026-01-07T22:00:00.000Z", crashed: 1, did: "org-e2e" },
				],
			},
			{
				attrs: { release: "2.0.0", environment: "release" },
				aggregates: [{ started: "2026-01-07T23:00:00.000Z", exited: 1, did: "org-e2e" }],
			},
		])
	})

	it("skips malformed buckets and omits zero counts and an absent organization", async () => {
		const subject = fixture()
		const valid = {
			hour: "2026-01-07T23:00:00.000Z",
			release: "1.2.3",
			channel: "release" as const,
			exited: 1,
			errored: 0,
			crashed: 0,
		}
		subject.destination.sendRunCounts?.([
			valid,
			{ ...valid, release: "/private/path" },
			{ ...valid, exited: -1 },
			{ ...valid, crashed: 1.5 },
			{ ...valid, hour: "2026-01-07T23:30:00.000Z" },
		])
		await subject.destination.flush(1000)
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		expect(itemPayloads(subject.sinkPath, "sessions")).toEqual([
			{
				attrs: { release: "1.2.3", environment: "release" },
				aggregates: [{ started: "2026-01-07T23:00:00.000Z", exited: 1 }],
			},
		])
	})
})

describe("Sentry report enrichment", () => {
	it("adds in_app to own and dependency frames only", () => {
		setSourceFilesForTests(["src/reporting/report.ts"])
		const event = toEvent(
			record({
				error: {
					type: "Error",
					frames: [
						{ filename: "external.ts", lineno: 5, colno: 6 },
						{ filename: "node_modules/name/a.js", lineno: 3, colno: 4 },
						{ filename: "src/reporting/report.ts", lineno: 1, colno: 2 },
					],
				},
			}),
		)
		expect(event.exception?.values?.[0]?.stacktrace?.frames).toEqual([
			{ filename: "src/reporting/report.ts", lineno: 1, colno: 2, in_app: true },
			{ filename: "node_modules/name/a.js", lineno: 3, colno: 4, in_app: false },
			{ filename: "external.ts", lineno: 5, colno: 6 },
		])
	})

	it("derives scrubbed in_app from the cleaned filename only", () => {
		expect(
			scrubEvent({
				exception: {
					values: [
						{
							value: "Error",
							stacktrace: {
								frames: [{ filename: "/Users/privateSeed/x.ts", lineno: 1, colno: 2, in_app: true }],
							},
						},
					],
				},
			} as Parameters<typeof scrubEvent>[0]),
		).toEqual({
			sdk: SENTRY_SDK,
			exception: {
				values: [
					{
						value: "Error",
						stacktrace: { frames: [{ filename: "x.ts", lineno: 1, colno: 2 }] },
					},
				],
			},
		})
	})

	it("adds exactly the declared system contexts for full facts", () => {
		expect(toEvent(record()).contexts).toEqual(expectedContexts())
	})

	it("omits system-derived context keys when system facts are absent", () => {
		const partialFacts = facts()
		partialFacts.system = undefined
		expect(toEvent(record({ facts: partialFacts })).contexts).toEqual({
			os: { name: "macOS" },
			device: { arch: "arm64" },
			app: { app_version: "1.2.3" },
			harness: { channel: "release", run_mode: "acp", client_name: "test-client" },
		})
	})

	it("adds all ten system attributes to handled logs", () => {
		expect(toLog(record({ class: "handled" })).attributes).toMatchObject(facts().system ?? {})
	})

	it("adds ordered breadcrumbs and all nine session context keys", () => {
		const event = toEvent(record({ session: sessionFacts(), trail: trail() }))
		expect(event.breadcrumbs).toEqual([
			{ timestamp: Date.parse(NOW) / 1000, category: "turn_started", type: "default", level: "info", data: {} },
			{
				timestamp: (Date.parse(NOW) + 1000) / 1000,
				category: "model_response",
				type: "default",
				level: "info",
				data: { status: 400 },
			},
			{
				timestamp: (Date.parse(NOW) + 2000) / 1000,
				category: "tool",
				type: "default",
				level: "info",
				data: { name: "bash", ok: false, durationMs: 12 },
			},
		])
		expect(event.contexts?.harness).toMatchObject(expectedSessionContext())
	})

	it("adds all nine session attributes and no trail to handled logs", () => {
		const log = toLog(record({ class: "handled", session: sessionFacts(), trail: trail() }))
		expect(log.attributes).toMatchObject(expectedSessionAttributes())
		expect(log).not.toHaveProperty("trail")
		expect(JSON.stringify(log)).not.toContain("turn_started")
	})

	it("drops invalid session attributes instead of scrubbing them as text", () => {
		const attributes = {
			sessionModel: ["/Users", "privateSessionAttributeSeed"].join("/"),
			sessionThinkingLevel: "extreme",
			sessionTurnCount: -1,
		}
		expect(scrubLog({ level: "warn", message: "model_request: bad_request", attributes })?.attributes).toEqual({})
		expect(scrubEvent({ tags: attributes } as Parameters<typeof scrubEvent>[0])?.tags).toEqual({})
	})

	it("scrubs unknown breadcrumb kinds, messages, and data keys and caps the trail", () => {
		const timestamp = Date.parse(NOW) / 1000
		const cleaned = scrubEvent({
			breadcrumbs: [
				{ timestamp, category: "unknown", message: "private" },
				{
					timestamp,
					category: "tool",
					message: "private",
					type: "navigation",
					level: "error",
					data: { name: "bash", ok: true, private: "discard" },
				},
			],
		} as Parameters<typeof scrubEvent>[0])
		expect(cleaned?.breadcrumbs).toEqual([
			{ timestamp, category: "tool", type: "default", level: "info", data: { name: "bash", ok: true } },
		])

		const capped = scrubEvent({
			breadcrumbs: Array.from({ length: 60 }, () => ({ timestamp, category: "turn_started" })),
		} as Parameters<typeof scrubEvent>[0])
		expect(capped?.breadcrumbs).toHaveLength(50)
	})

	it("adds only a valid organization id to events and logs", () => {
		expect(toEvent(record(), { organizationId: "org_123" })).toMatchObject({
			user: { id: "org_123" },
			tags: { organizationId: "org_123" },
		})
		expect(toLog(record({ class: "handled" }), { organizationId: "org_123" }).attributes.organizationId).toBe("org_123")
		expect(
			scrubEvent({
				user: {
					id: "org_123",
					email: ["private", "example.com"].join("@"),
					username: "private",
					ip_address: ["192.0.2", "1"].join("."),
				},
			} as Parameters<typeof scrubEvent>[0])?.user,
		).toEqual({ id: "org_123" })
		for (const id of [["/Users", "privateOrganizationSeed"].join("/"), "org with space"]) {
			expect(scrubEvent({ user: { id } } as Parameters<typeof scrubEvent>[0])?.user).toBeUndefined()
			expect(scrubEvent({ tags: { organizationId: id } } as Parameters<typeof scrubEvent>[0])?.tags).toEqual({})
		}
	})

	it("omits organization identity only for reports marked as signed out", async () => {
		const subject = fixture(
			() => true,
			true,
			() => "org-e2e",
		)
		subject.destination.send(record(), { withoutOrganization: true })
		subject.destination.send(record())
		subject.destination.send(record({ class: "handled" }), { withoutOrganization: true })
		subject.destination.send(record({ class: "handled" }))
		await subject.destination.flush(1000)
		if (!subject.sinkPath) throw new Error("missing sink fixture")

		const events = itemPayloads(subject.sinkPath, "event")
		expect(events).toHaveLength(2)
		expect(events[0]).not.toHaveProperty("user")
		expect(events[0].tags).not.toHaveProperty("organizationId")
		expect(events[1]).toMatchObject({ user: { id: "org-e2e" }, tags: { organizationId: "org-e2e" } })
		const logs = logItems(subject.sinkPath)
		expect(logs).toHaveLength(2)
		expect(attribute(logs[0], "organizationId")).toBeUndefined()
		expect(attribute(logs[1], "organizationId")).toBe("org-e2e")
	})

	it("captures event-provided breadcrumbs, session facts, and organization identity", async () => {
		const subject = fixture(
			() => true,
			true,
			() => "org-e2e",
		)
		subject.destination.send(record({ session: sessionFacts(), trail: trail() }))
		await subject.destination.flush(1000)
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		const events = itemPayloads(subject.sinkPath, "event")
		expect(events).toHaveLength(1)
		expect(events[0]).toMatchObject({
			user: { id: "org-e2e" },
			contexts: { harness: expectedSessionContext() },
		})
		expect(events[0].breadcrumbs).toHaveLength(3)
		expect(events[0].breadcrumbs).toEqual(toEvent(record({ trail: trail() })).breadcrumbs)
	})

	it("drops unknown contexts and keys and hostile context values", () => {
		const event = {
			contexts: {
				user: { id: "private" },
				culture: { locale: "private" },
				os: { name: "darwin", kernel_version: "/Users/privateSeed", build: "private" },
				device: { arch: "arm64", processor_count: "8", name: "private" },
				runtime: { name: "node", version: "1.0 my password is swordfish" },
				app: { app_version: "1.2.3", app_start_time: "yesterday", app_name: "private" },
				harness: { channel: "release", client_name: "/Users/privateSeed/client" },
			},
		} as unknown as Parameters<typeof scrubEvent>[0]
		expect(scrubEvent(event)).toEqual({
			sdk: SENTRY_SDK,
			contexts: {
				os: { name: "darwin" },
				device: { arch: "arm64" },
				runtime: { name: "node" },
				app: { app_version: "1.2.3" },
				harness: { channel: "release" },
			},
		})
	})

	it("keeps only fixed messages after an exception class and optional code", () => {
		const fixedMessage = "Callback server returned no code"
		setFixedErrorMessagesForTests([fixedMessage])
		const cases: [string, string][] = [
			[`Error: ${fixedMessage}`, `Error: ${fixedMessage}`],
			[`Error ENOENT: ${fixedMessage}`, `Error ENOENT: ${fixedMessage}`],
			["Error: /Users/privateSeed/file.ts", "Error"],
			[`Error: ${fixedMessage} and more`, "Error"],
			[`error: ${fixedMessage}`, ""],
		]
		for (const [value, expected] of cases) {
			expect(
				scrubEvent({
					exception: { values: [{ type: "model_request: bad_request", value }] },
				} as Parameters<typeof scrubEvent>[0]),
			).toEqual({
				sdk: SENTRY_SDK,
				exception: { values: [{ type: "model_request: bad_request", value: expected }] },
			})
		}
	})

	it("keeps errorMessage tags and log attributes only for fixed messages", () => {
		const fixedMessage = "Callback server returned no code"
		setFixedErrorMessagesForTests([fixedMessage])
		for (const value of [fixedMessage, `${fixedMessage} and more`, "/Users/privateSeed/file.ts", 42]) {
			const expected = value === fixedMessage ? fixedMessage : undefined
			expect(scrubEvent({ tags: { errorMessage: value } } as Parameters<typeof scrubEvent>[0])).toEqual({
				sdk: SENTRY_SDK,
				tags: expected === undefined ? {} : { errorMessage: expected },
			})
			expect(
				scrubLog({ level: "warn", message: "model_request: bad_request", attributes: { errorMessage: value } }),
			).toEqual({
				level: "warn",
				message: "model_request: bad_request",
				attributes: expected === undefined ? {} : { errorMessage: expected },
			})
		}
	})

	it("sends a fixed message in the exception and tag together with system contexts", async () => {
		const fixedMessage = "Callback server returned no code"
		setFixedErrorMessagesForTests([fixedMessage])
		const subject = fixture()
		subject.destination.send(
			record({ error: { type: "TypeError", code: "ERR_INVALID_ARG_TYPE", message: fixedMessage } }),
		)
		await subject.destination.flush(1000)
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		const events = itemPayloads(subject.sinkPath, "event")
		expect(events).toHaveLength(1)
		expect(events[0]).toMatchObject({
			exception: { values: [{ value: `TypeError ERR_INVALID_ARG_TYPE: ${fixedMessage}` }] },
			tags: { errorMessage: fixedMessage },
			contexts: expectedContexts(),
		})
	})
})

describe("Sentry content boundaries", () => {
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

	it("does not write seeded message or stack content to the sink", async () => {
		const subject = fixture()
		resetReportingForTests()
		initReporting({
			gate: {
				state: () => "allowed",
				userReportState: () => "allowed",
				revision: () => 1,
				account: () => "AccountA",
				policyKnown: () => true,
				onChange: () => () => {},
				dispose: () => {},
			},
			facts,
			pendingDir: join(temporaryDirectory(), "pending-reports"),
			runCountsDir: join(temporaryDirectory(), "report-runs"),
			release: "1.2.3",
			channel: "release",
			loadDestination: async () => subject.destination,
		})
		for (const [index, { message }] of seeds.entries()) {
			const error = new Error(message)
			error.stack = `Error: ${message}\n    at run (/Users/privateStackSeed/project/file.ts:1:2)`
			reportProblem({
				sessionId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
				site: "model_request",
				reason: "bad_request",
				class: "issue",
				error,
			})
		}
		await flushReporting()
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		const raw = readFileSync(subject.sinkPath, "utf-8")
		for (const { seed } of seeds) expect(raw).not.toContain(seed)
		expect(raw).not.toContain("/Users/privateStackSeed")
	})

	it("omits multiline message text and frame-looking message filenames from the sink", async () => {
		const subject = fixture()
		resetReportingForTests()
		initReporting({
			gate: {
				state: () => "allowed",
				userReportState: () => "allowed",
				revision: () => 1,
				account: () => "AccountA",
				policyKnown: () => true,
				onChange: () => () => {},
				dispose: () => {},
			},
			facts,
			pendingDir: join(temporaryDirectory(), "pending-reports"),
			runCountsDir: join(temporaryDirectory(), "report-runs"),
			release: "1.2.3",
			channel: "release",
			loadDestination: async () => subject.destination,
		})
		const error = new Error("unused")
		error.stack = [
			"Error privatePlainMessageToken904",
			"    at messageFrame (/$bunfs/root/privateTokenFilename831.js:1:2)",
			"last line privateMultilineToken227",
			"    at run (/$bunfs/root/safe.js:3:4)",
		].join("\n")
		reportProblem({
			sessionId: SESSION_ID,
			site: "model_request",
			reason: "bad_request",
			class: "issue",
			error,
		})
		await flushReporting()
		if (!subject.sinkPath) throw new Error("missing sink fixture")
		const raw = readFileSync(subject.sinkPath, "utf8")
		for (const token of ["privatePlainMessageToken904", "privateTokenFilename831.js", "privateMultilineToken227"])
			expect(raw).not.toContain(token)
		expect(raw).toContain("safe.js")
	})

	it("rebuilds a stuffed event from allowed and scrubbed fields only", () => {
		const stuffed = {
			event_id: "event-id",
			timestamp: 123.5,
			platform: "node",
			level: "error",
			release: "1.2.3",
			environment: "test",
			sdk: {
				name: "sdk",
				version: "1",
				settings: { infer_ip: "auto" },
				integrations: ["private"],
				packages: [{ name: "private", version: "1" }],
			},
			message: "mail privateSeed@example.com",
			exception: {
				values: [
					{
						type: "Error",
						value: "/Users/privateSeed/file.ts",
						mechanism: { type: "private", data: "private" },
						stacktrace: {
							frames: [
								{
									filename: "/Users/privateSeed/file.ts",
									function: "run",
									lineno: 1,
									colno: 2,
									abs_path: "/Users/privateSeed/file.ts",
									context_line: "private",
								},
							],
						},
					},
				],
			},
			contexts: {
				os: { name: "/Users/privateSeed/os" },
				device: { name: "device" },
				app: { app_name: "app" },
				trace: {
					trace_id: TRACE_ID,
					span_id: "0123456789abcdef",
					parent_span_id: "fedcba0987654321",
					op: "private",
					status: "private",
					data: { email: "privateSeed@example.com" },
				},
				culture: { locale: "private" },
			},
			tags: {
				scope: "model_request",
				errorCode: "bad_request",
				sessionId: SESSION_ID,
				traceId: TRACE_ID.toUpperCase(),
				model: "kimi-k3.1-pro",
				attempts: 2,
				release: "1.2.3",
				unknown: "private",
			},
			user: { id: "private user" },
			request: { url: "https://privateSeed.example" },
			server_name: "private",
			extra: { private: true },
			breadcrumbs: [{ message: "private" }],
			modules: { private: "1" },
		} as unknown as Parameters<typeof scrubEvent>[0]

		expect(scrubEvent(stuffed)).toEqual({
			event_id: "event-id",
			timestamp: 123.5,
			platform: "node",
			level: "error",
			release: "1.2.3",
			environment: "test",
			sdk: SENTRY_SDK,
			message: "mail <email>",
			exception: {
				values: [
					{
						value: "",
						stacktrace: { frames: [{ filename: "file.ts", function: "run", lineno: 1, colno: 2 }] },
					},
				],
			},
			contexts: {
				trace: { trace_id: TRACE_ID, span_id: "0123456789abcdef", parent_span_id: "fedcba0987654321" },
			},
			tags: {
				scope: "model_request",
				errorCode: "bad_request",
				sessionId: SESSION_ID,
				traceId: TRACE_ID,
				model: "kimi-k3.1-pro",
				attempts: "2",
				release: "1.2.3",
			},
		})
		expect(
			scrubEvent({
				exception: { values: [{ type: "model_request: bad_request", value: "Error" }] },
			} as Parameters<typeof scrubEvent>[0]),
		).toEqual({
			sdk: SENTRY_SDK,
			exception: { values: [{ type: "model_request: bad_request", value: "Error" }] },
		})
	})

	it("keeps only a generic mechanism with a boolean handled field", () => {
		const cases: Array<{ mechanism: unknown; kept?: { type: "generic"; handled: boolean } }> = [
			{ mechanism: { type: "onunhandledrejection", handled: false } },
			{
				mechanism: { type: "generic", handled: true, data: { private: "discard" } },
				kept: { type: "generic", handled: true },
			},
			{ mechanism: { type: "generic", handled: "no" } },
		]
		for (const { mechanism, kept } of cases) {
			expect(
				scrubEvent({
					exception: { values: [{ type: "model_request: bad_request", value: "Error", mechanism }] },
				} as Parameters<typeof scrubEvent>[0]),
			).toEqual({
				sdk: SENTRY_SDK,
				exception: {
					values: [
						{
							type: "model_request: bad_request",
							value: "Error",
							...(kept !== undefined ? { mechanism: kept } : {}),
						},
					],
				},
			})
		}
	})

	it("drops an exception title that is not a registered site and reason", () => {
		const invalidTitles = [
			"Error",
			"nosuchsite: failed",
			"model_request: made_up",
			"model_request: bad_request extra",
			"/Users/privateSeed/file.ts: failed",
			": failed",
			42,
			undefined,
		]
		for (const type of invalidTitles) {
			expect(scrubEvent({ exception: { values: [{ type }] } } as Parameters<typeof scrubEvent>[0])).toEqual({
				sdk: SENTRY_SDK,
				exception: { values: [{ value: "" }] },
			})
		}
	})

	it("keeps only a class name and a code in the exception detail", () => {
		const cases: [unknown, string][] = [
			["Error", "Error"],
			["TypeError ENOENT", "TypeError ENOENT"],
			["Error ERR_INVALID_ARG_TYPE", "Error ERR_INVALID_ARG_TYPE"],
			["ENOENT", "ENOENT"],
			["Error my password is swordfish", ""],
			["Error /Users/privateSeed", ""],
			["error", ""],
			["Error  ENOENT", ""],
			[["sk", "fakeKey123456"].join("-"), ""],
			[["ghp", "fakeToken1234567890"].join("_"), ""],
			[42, ""],
		]
		for (const [value, expected] of cases) {
			expect(
				scrubEvent({
					exception: { values: [{ type: "model_request: bad_request", value }] },
				} as Parameters<typeof scrubEvent>[0]),
			).toEqual({
				sdk: SENTRY_SDK,
				exception: { values: [{ type: "model_request: bad_request", value: expected }] },
			})
		}
	})

	it("drops invalid catalogue ids and invalid trace contexts", () => {
		for (const model of ["/Users/private/model", "a sentence chosen as the model"]) {
			expect(scrubEvent({ tags: { model } } as Parameters<typeof scrubEvent>[0])).toEqual({ sdk: SENTRY_SDK, tags: {} })
			expect(scrubLog({ level: "warn", message: "model_request: bad_request", attributes: { model } })).toEqual({
				level: "warn",
				message: "model_request: bad_request",
				attributes: {},
			})
		}
		expect(
			scrubEvent({
				contexts: { trace: { trace_id: "not-a-trace", span_id: "0123456789abcdef", op: "private" } },
			} as Parameters<typeof scrubEvent>[0]),
		).toEqual({ sdk: SENTRY_SDK, contexts: {} })
	})

	it("rechecks extension and event names in event tags and log attributes", () => {
		expect(
			scrubEvent({ tags: { extension: "third_party", event: "message_end" } } as Parameters<typeof scrubEvent>[0]),
		).toEqual({ sdk: SENTRY_SDK, tags: { extension: "third_party", event: "message_end" } })
		for (const tags of [
			{ extension: "/Users/private/extension" },
			{ extension: "PrivateExtension" },
			{ event: "handler failed" },
			{ event: "message-end" },
		]) {
			expect(scrubEvent({ tags } as Parameters<typeof scrubEvent>[0])).toEqual({ sdk: SENTRY_SDK, tags: {} })
			expect(scrubLog({ level: "warn", message: "extension_error: handler_failed", attributes: tags })).toEqual({
				level: "warn",
				message: "extension_error: handler_failed",
				attributes: {},
			})
		}
	})

	it("allowlists log attributes and fails closed on hostile inputs", () => {
		const log = {
			level: "warn",
			message: "privateSeed@example.com",
			attributes: {
				scope: "model_request",
				sessionId: "not-a-session",
				traceId: TRACE_ID.toUpperCase(),
				attempts: 2,
				unknown: "private",
				"sentry.release": "1.2.3",
				"sentry.message.template": "privateSeed@example.com",
				occurredAt: NOW,
			},
			severityNumber: 13,
			extra: "private",
		} as Parameters<typeof scrubLog>[0]
		expect(scrubLog(log)).toEqual({
			level: "warn",
			message: "<email>",
			attributes: {
				scope: "model_request",
				traceId: TRACE_ID,
				attempts: 2,
				"sentry.release": "1.2.3",
				"sentry.message.template": "<email>",
				occurredAt: NOW,
			},
			severityNumber: 13,
		})
		const hostile = new Proxy(
			{},
			{
				get() {
					throw new Error("hostile")
				},
			},
		) as Parameters<typeof scrubEvent>[0]
		expect(scrubEvent(hostile)).toBeNull()
	})
})
