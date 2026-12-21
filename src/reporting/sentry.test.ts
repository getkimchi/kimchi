import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ProblemRecord, ProcessFacts } from "./record.js"
import { flushReporting, initReporting, reportProblem, resetReportingForTests } from "./report.js"
import { createSentryDestination, scrubEvent, scrubFeedback, scrubLog, toEvent } from "./sentry.js"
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

function userReport(message = "The /model command doesn't switch", conversationText?: string): UserReport {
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
						withheld: 0,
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

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "reporting-sentry-"))
	directories.push(directory)
	return directory
}

function fixture(canSend: () => boolean = () => true, withSink = true) {
	const sinkPath = withSink ? join(temporaryDirectory(), "reports.ndjson") : undefined
	const destination = createSentryDestination({
		dsn: "http://public@localhost/1",
		release: "1.2.3",
		environment: "test",
		canSend,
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
	resetReportingForTests()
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

	it("marks repeat summaries and retains the repeat count", async () => {
		const subject = fixture()
		subject.destination.send(record({ class: "handled", repeatCount: 2 }))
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
			user: { id: "private" },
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
				os: { name: "<path>" },
				device: { name: "device" },
				app: { app_name: "app" },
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
