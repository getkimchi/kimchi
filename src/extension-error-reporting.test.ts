import type { AgentSession, ExtensionError } from "@earendil-works/pi-coding-agent"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { installExtensionErrorReporting } from "./extension-error-reporting.js"
import { reportProblem } from "./reporting/report.js"

vi.mock("./reporting/report.js", () => ({ reportProblem: vi.fn() }))

type ExtensionBindings = Parameters<AgentSession["bindExtensions"]>[0]

const SESSION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const reportProblemMock = vi.mocked(reportProblem)

class FakeSession {
	sessionManager = { getSessionId: () => SESSION_ID }
	captured?: ExtensionBindings

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		this.captured = bindings
	}
}

beforeEach(() => {
	vi.clearAllMocks()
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

describe("installExtensionErrorReporting", () => {
	it("reports scrubbed string facts before calling the original listener with the same error", async () => {
		const original = vi.fn()
		const { listener } = await boundListener(original)
		const error = extensionError()

		listener(error)

		expect(reportProblemMock).toHaveBeenCalledExactlyOnceWith({
			site: "extension_error",
			reason: "handler_failed",
			class: "issue",
			sessionId: SESSION_ID,
			errorText: { message: error.error, stack: error.stack },
			values: { extension: "example", event: "message_end" },
		})
		expect(original).toHaveBeenCalledExactlyOnceWith(error)
		expect(reportProblemMock.mock.invocationCallOrder[0]).toBeLessThan(original.mock.invocationCallOrder[0])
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
