import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AgentSession, ExtensionError } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { installExtensionErrorReporting } from "./extension-error-reporting.js"
import { setFixedErrorMessagesForTests } from "./reporting/fixed-messages.js"
import type { ProblemRecord } from "./reporting/record.js"
import { initReporting, reportProblem, resetReportingForTests } from "./reporting/report.js"

vi.mock("./reporting/report.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./reporting/report.js")>()
	return { ...actual, reportProblem: vi.fn() }
})

type ExtensionBindings = Parameters<AgentSession["bindExtensions"]>[0]

const SESSION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const reportProblemMock = vi.mocked(reportProblem)
const directories: string[] = []

class FakeSession {
	sessionManager = { getSessionId: () => SESSION_ID }
	captured?: ExtensionBindings

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		this.captured = bindings
	}
}

beforeEach(() => {
	vi.clearAllMocks()
	reportProblemMock.mockReset()
})

afterEach(() => {
	resetReportingForTests()
	setFixedErrorMessagesForTests(undefined)
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

async function boundListener(onError: (error: ExtensionError) => void = () => {}) {
	installExtensionErrorReporting(FakeSession)
	const session = new FakeSession()
	await session.bindExtensions({ onError })
	if (!session.captured?.onError) throw new Error("missing bound listener")
	return { session, listener: session.captured.onError }
}

function extensionError(overrides: Partial<ExtensionError> = {}): ExtensionError {
	return {
		extensionPath: "<inline:example>",
		event: "message_end",
		error: "handler failed",
		stack: "Error: handler failed\n    at handler (/private/project/file.ts:1:2)",
		...overrides,
	}
}

async function capturedRecord(extensionFailure: ExtensionError): Promise<ProblemRecord> {
	const actual = await vi.importActual<typeof import("./reporting/report.js")>("./reporting/report.js")
	reportProblemMock.mockImplementation(actual.reportProblem)
	const directory = mkdtempSync(join(tmpdir(), "extension-error-reporting-"))
	directories.push(directory)
	const records: ProblemRecord[] = []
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
		facts: () => ({ version: "1.2.3", channel: "release", os: "darwin", arch: "arm64", runMode: "acp" }),
		pendingDir: join(directory, "pending-reports"),
		runCountsDir: join(directory, "report-runs"),
		release: "1.2.3",
		channel: "release",
		loadDestination: async () => ({
			send(record) {
				records.push(record)
			},
			sendFeedback: async () => "sent" as const,
			flush: async () => true,
		}),
	})
	const { listener } = await boundListener()
	listener(extensionFailure)
	await vi.waitFor(() => expect(records).toHaveLength(1))
	const record = records[0]
	if (!record) throw new Error("missing reported record")
	return record
}

describe("installExtensionErrorReporting", () => {
	it("reports string stack and message facts before calling the original listener with the same error", async () => {
		const original = vi.fn()
		const { listener } = await boundListener(original)
		const error = extensionError()

		listener(error)

		expect(reportProblemMock).toHaveBeenCalledExactlyOnceWith({
			site: "extension_error",
			reason: "handler_failed",
			class: "issue",
			sessionId: SESSION_ID,
			errorText: { stack: error.stack, message: error.error },
			values: { extension: "example", event: "message_end" },
		})
		expect(original).toHaveBeenCalledExactlyOnceWith(error)
		expect(reportProblemMock.mock.invocationCallOrder[0]).toBeLessThan(original.mock.invocationCallOrder[0])
	})

	it("includes a fixed extension error message in the record", async () => {
		const fixedMessage = "Callback server returned no code"
		setFixedErrorMessagesForTests([fixedMessage])

		const record = await capturedRecord(extensionError({ error: fixedMessage }))

		expect(record.error).toMatchObject({ message: fixedMessage })
	})

	it("omits a run-time extension error message and its seed from the record", async () => {
		const seed = ["private", "RuntimeExtensionSeed"].join("")

		const record = await capturedRecord(extensionError({ error: `handler failed: ${seed}` }))

		expect(record.error).not.toHaveProperty("message")
		expect(JSON.stringify(record)).not.toContain(seed)
	})

	it.each([
		{ path: "<inline:worker.name-2>", expected: "worker.name-2" },
		{ path: "<inline:Bad Name>", expected: "third_party" },
		{ path: "builtin:example", expected: "third_party" },
		{ path: "/private/project/extension.js", expected: "third_party" },
		{ path: "<boundary>", expected: "third_party" },
	])("maps $path to $expected", async ({ path, expected }) => {
		const { listener } = await boundListener()
		listener(extensionError({ extensionPath: path }))
		expect(reportProblemMock).toHaveBeenCalledWith(
			expect.objectContaining({ values: expect.objectContaining({ extension: expected }) }),
		)
	})

	it("maps event bus errors to event_bus", async () => {
		const { listener } = await boundListener()
		listener(extensionError({ event: "events:private.channel" }))
		expect(reportProblemMock).toHaveBeenCalledWith(
			expect.objectContaining({ values: { extension: "example", event: "event_bus" } }),
		)
	})

	it.each(["command:private", "Not-An-Event", ""])("omits the undeclared event %s", async (event) => {
		const { listener } = await boundListener()
		listener(extensionError({ event }))
		expect(reportProblemMock).toHaveBeenCalledWith(expect.objectContaining({ values: { extension: "example" } }))
	})

	it("leaves bindings without an error listener untouched", async () => {
		installExtensionErrorReporting(FakeSession)
		const session = new FakeSession()
		const bindings: ExtensionBindings = {}

		await session.bindExtensions(bindings)

		expect(session.captured).toBe(bindings)
		expect(reportProblemMock).not.toHaveBeenCalled()
	})

	it("does not let reporting or the original listener throw into upstream", async () => {
		const original = vi.fn(() => {
			throw new Error("listener failed")
		})
		reportProblemMock.mockImplementation(() => {
			throw new Error("reporting failed")
		})
		const { listener } = await boundListener(original)

		expect(() => listener(extensionError())).not.toThrow()
		expect(original).toHaveBeenCalledOnce()
	})

	it("continues without a readable session id", async () => {
		const original = vi.fn()
		const { session, listener } = await boundListener(original)
		vi.spyOn(session.sessionManager, "getSessionId").mockImplementation(() => {
			throw new Error("gone")
		})

		listener(extensionError())

		expect(reportProblemMock).toHaveBeenCalledWith(expect.not.objectContaining({ sessionId: expect.anything() }))
		expect(original).toHaveBeenCalledOnce()
	})

	it("installs once and tolerates a missing upstream method", () => {
		class SingleSession {
			sessionManager = { getSessionId: () => SESSION_ID }
			async bindExtensions(_bindings: ExtensionBindings): Promise<void> {}
		}
		const original = SingleSession.prototype.bindExtensions
		installExtensionErrorReporting(SingleSession)
		const wrapped = SingleSession.prototype.bindExtensions
		installExtensionErrorReporting(SingleSession)
		expect(SingleSession.prototype.bindExtensions).toBe(wrapped)
		expect(wrapped).not.toBe(original)
		expect(() =>
			installExtensionErrorReporting(
				class {
					sessionManager = { getSessionId: () => SESSION_ID }
				},
			),
		).not.toThrow()
	})
})
