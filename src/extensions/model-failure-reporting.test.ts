import type { BeforeProviderHeadersEvent, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { ProblemRecord } from "../reporting/record.js"
import { flushReporting, initReporting, resetReportingForTests } from "../reporting/report.js"
import { createContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { preserveRawErrorMessage } from "./error-preservation.js"
import { createModelFailureReportingExtension, modelFailureClass } from "./model-failure-reporting.js"

const SESSION_ID = "00000000-0000-4000-8000-000000000001"
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
const GATEWAY_VALIDATION_ERROR = `2 validation errors:
  {'type': 'literal_error', 'loc': ('body', 'reasoning_effort', "literal['none','minimal','low','medium','high','xhigh','ultra','max']"), 'msg': "Input should be 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'ultra' or 'max'", 'input': 'off', 'ctx': {'expected': "'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'ultra' or 'max'"}}
  {'type': 'float_parsing', 'loc': ('body', 'reasoning_effort', 'constrained-float'), 'msg': 'Input should be a valid number, unable to parse string as a number', 'input': 'off'}`
let sent: ProblemRecord[]
let gateRevision = 1

function harness(options: { subagent?: boolean } = {}) {
	const api = createExtensionApi()
	const ctx = createContext({ sessionManager: { getSessionId: () => SESSION_ID } })
	createModelFailureReportingExtension({ subagent: options.subagent ?? false })(api.api)

	async function beforeHeaders(headers: Record<string, string> = {}) {
		const event: BeforeProviderHeadersEvent = { type: "before_provider_headers", headers }
		await api.getHandler("before_provider_headers")(event, ctx)
	}

	async function messageEnd(
		errorMessage: string | undefined,
		overrides: Record<string, unknown> = {},
		context: ExtensionContext = ctx,
	) {
		const message = {
			role: "assistant",
			provider: "kimchi-dev",
			model: "kimi-k3.1-pro",
			stopReason: errorMessage === undefined ? "stop" : "error",
			...(errorMessage !== undefined ? { errorMessage } : {}),
			...overrides,
		}
		await api.getHandler("message_end")({ message }, context)
		return message
	}

	async function settled(aborted = false, context: ExtensionContext = ctx) {
		await api.getHandler("agent_settled")({ aborted }, context)
	}

	async function shutdown(context: ExtensionContext = ctx) {
		await api.getHandler("session_shutdown")({}, context)
	}

	return { api, ctx, beforeHeaders, messageEnd, settled, shutdown }
}

beforeEach(() => {
	sent = []
	gateRevision = 1
	initReporting({
		gate: {
			state: () => "allowed",
			userReportState: () => "allowed",
			revision: () => gateRevision,
			account: () => "AccountA",
			policyKnown: () => true,
			onChange: () => () => {},
			dispose: () => {},
		},
		facts: () => ({ version: "1.2.3", channel: "release", os: "darwin", arch: "arm64", runMode: "acp" }),
		pendingDir: "/tmp/kimchi-model-failure-reporting-test-pending",
		runCountsDir: "/tmp/kimchi-model-failure-reporting-test-runs",
		release: "1.2.3",
		channel: "release",
		loadDestination: async () => ({
			send: (record) => sent.push(record),
			sendFeedback: async () => "sent" as const,
			flush: async () => true,
		}),
	})
})

afterEach(() => {
	resetReportingForTests()
})

describe("model failure reporting", () => {
	it("reports one issue with gateway values and the late traceparent, followed by a repeat summary", async () => {
		const subject = harness()
		const headers: Record<string, string> = {}
		await subject.beforeHeaders(headers)
		headers.Traceparent = `00-${TRACE_ID}-0123456789abcdef-01`
		await subject.messageEnd("400 Bad Request", { responseModel: "kimi-k3.1-pro-routed" })
		await subject.settled()
		await subject.messageEnd("400 Bad Request")
		await subject.settled()
		await subject.messageEnd("400 Bad Request")
		await subject.settled()
		await subject.shutdown()

		expect(sent).toHaveLength(2)
		expect(sent[0]).toMatchObject({
			site: "model_request",
			reason: "bad_request",
			class: "issue",
			sessionId: SESSION_ID,
			traceId: TRACE_ID,
			values: {
				httpStatusCode: 400,
				retryable: false,
				attempts: 1,
				subagent: false,
				thirdPartyProvider: false,
				provider: "kimchi-dev",
				model: "kimi-k3.1-pro",
				routedModel: "kimi-k3.1-pro-routed",
			},
		})
		expect(sent[1]).toMatchObject({
			site: "model_request",
			reason: "bad_request",
			class: "handled",
			repeatCount: 2,
		})
	})

	it("drops a run that settles after the reporting epoch changes", async () => {
		const subject = harness()
		await subject.beforeHeaders()
		await subject.messageEnd("400 Bad Request")
		gateRevision = 2
		await subject.settled()
		await flushReporting()
		expect(sent).toEqual([])
	})

	it("drops two retryable failures followed by success", async () => {
		const subject = harness()
		await subject.messageEnd("503 Service Unavailable")
		await subject.messageEnd("503 Service Unavailable")
		await subject.messageEnd(undefined)
		await subject.settled()
		await flushReporting()
		expect(sent).toEqual([])
	})

	it("reports retries exhausted once with the attempt count", async () => {
		const subject = harness()
		await subject.messageEnd("503 Service Unavailable")
		await subject.messageEnd("503 Service Unavailable")
		await subject.settled()
		await flushReporting()
		expect(sent).toHaveLength(1)
		expect(sent[0]).toMatchObject({
			reason: "provider_5xx",
			class: "handled",
			values: { attempts: 2, retryable: true },
		})
	})

	it("drops context overflow recovered through a chained agent run", async () => {
		const subject = harness()
		await subject.messageEnd("maximum context length exceeded")
		await subject.api.getHandler("message_end")(
			{ message: { role: "assistant", provider: "kimchi-dev", model: "kimi-k3.1-pro", stopReason: "stop" } },
			subject.ctx,
		)
		await subject.settled()
		await flushReporting()
		expect(sent).toEqual([])
	})

	it("drops a failure cancelled by an aborted stop reason", async () => {
		const subject = harness()
		await subject.messageEnd("503 Service Unavailable")
		await subject.messageEnd(undefined, { stopReason: "aborted" })
		await subject.settled()
		await flushReporting()
		expect(sent).toEqual([])
	})

	it("drops a failure carrying an aborted signal", async () => {
		const subject = harness()
		const aborted = createContext({
			sessionManager: { getSessionId: () => SESSION_ID },
			signal: { aborted: true } as AbortSignal,
		})
		await subject.messageEnd("503 Service Unavailable", {}, aborted)
		await subject.settled(false, aborted)
		await flushReporting()
		expect(sent).toEqual([])
	})

	it("drops a failure when the settled run was aborted", async () => {
		const subject = harness()
		await subject.messageEnd("503 Service Unavailable")
		await subject.settled(true)
		await flushReporting()
		expect(sent).toEqual([])
	})

	it("classifies preserved raw text after the display placeholder replaces it", async () => {
		const subject = harness()
		const message = {
			role: "assistant",
			provider: "kimchi-dev",
			model: "kimi-k3.1-pro",
			stopReason: "error",
			errorMessage: "503 Service Unavailable",
		}
		preserveRawErrorMessage(message)
		message.errorMessage = "Retrying…"
		await subject.api.getHandler("message_end")({ message }, subject.ctx)
		await subject.settled()
		await flushReporting()
		expect(sent[0]).toMatchObject({ reason: "provider_5xx", class: "handled" })
	})

	it.each([
		{ raw: '400: {"error":{"message":"private request"}}', reason: "bad_request", status: 400, className: "issue" },
		{ raw: '422: {"error":{"message":"private request"}}', reason: "bad_request", status: 422, className: "issue" },
		{ raw: "401 unauthorized", reason: "unclassified", status: 401, className: "handled" },
	])("classifies $raw from its leading status", async ({ raw, reason, status, className }) => {
		const subject = harness()
		await subject.messageEnd(raw)
		await subject.settled()
		await flushReporting()
		expect(sent[0]).toMatchObject({
			reason,
			class: className,
			values: { httpStatusCode: status, retryable: false },
		})
	})

	it("reports a gateway request-validation error as an issue without retaining its text", async () => {
		const subject = harness()
		await subject.messageEnd(GATEWAY_VALIDATION_ERROR)
		await subject.settled()
		await flushReporting()

		expect(sent).toHaveLength(1)
		expect(sent[0]).toMatchObject({
			reason: "request_validation_failed",
			class: "issue",
			values: { retryable: false },
		})
		expect(sent[0].values).not.toHaveProperty("httpStatusCode")
		for (const text of ["literal_error", "reasoning_effort", "Input should be", "'off'"]) {
			expect(JSON.stringify(sent[0])).not.toContain(text)
		}
	})

	it("accepts a validation heading immediately followed by a redaction marker", async () => {
		const raw = `2 validation errorREDACTED  {'type': 'literal_error', 'loc': ('body', 'reasoning_effort', "literal['none','minimal','low','medium','high','xhigh','ultra','max']"), 'msg': "Input should be 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'ultra' or 'max'", 'input': 'off'}`
		const subject = harness()
		await subject.messageEnd(raw)
		await subject.settled()
		await flushReporting()

		expect(sent[0]).toMatchObject({ reason: "request_validation_failed", class: "issue" })
	})

	it("accepts a singular validation heading, other preamble text, and bracketed body locations", async () => {
		const raw = GATEWAY_VALIDATION_ERROR.replace(
			"2 validation errors:\n  {",
			"1 validation error\nunstructured gateway text\n  {",
		).replace("'loc': ('body'", '"loc": ["body"')
		const subject = harness()
		await subject.messageEnd(raw)
		await subject.settled()
		await flushReporting()

		expect(sent[0]).toMatchObject({
			reason: "request_validation_failed",
			class: "issue",
			values: { retryable: false },
		})
		expect(sent[0].values).not.toHaveProperty("httpStatusCode")
	})

	it("keeps third-party request-validation failures handled", async () => {
		const subject = harness()
		await subject.messageEnd(GATEWAY_VALIDATION_ERROR, {
			provider: "user-provider",
			model: "user/private-model",
		})
		await subject.settled()
		await flushReporting()

		expect(sent[0]).toMatchObject({ reason: "request_validation_failed", class: "handled" })
	})

	it.each([
		"The response mentioned a validation error while explaining a request",
		"2 validation errors:\n {'type': 'literal_error', 'loc': ('reasoning_effort', 'x')}",
	])("leaves text without the complete validation shape unclassified: %s", async (raw) => {
		const subject = harness()
		await subject.messageEnd(raw)
		await subject.settled()
		await flushReporting()

		expect(sent[0]).toMatchObject({ reason: "unclassified", class: "handled" })
	})

	it("keeps invalid_request_payload specific to the shared empty-tools reason", async () => {
		const subject = harness()
		await subject.messageEnd("tools must not be an empty array")
		await subject.settled()
		await flushReporting()

		expect(sent[0]).toMatchObject({ reason: "invalid_request_payload", class: "issue" })
	})

	it("gives the validation shape precedence over the shared empty-tools reason", async () => {
		const subject = harness()
		await subject.messageEnd(
			"2 validation errors: tools must not be an empty array\n {'type': 'literal_error', 'loc': ('body', 'reasoning_effort')}",
		)
		await subject.settled()
		await flushReporting()

		expect(sent[0]).toMatchObject({ reason: "request_validation_failed", class: "issue" })
	})

	it("omits custom provider and model names from repeat summaries", async () => {
		const subject = harness()
		for (const model of ["private-first-model", "private-second-model", "private-latest-model"]) {
			await subject.messageEnd("400 Bad Request", { provider: "user-provider", model })
			await subject.settled()
		}
		await subject.shutdown()

		expect(sent).toHaveLength(2)
		expect(sent[1]).toMatchObject({
			class: "handled",
			repeatCount: 2,
			values: { retryable: false, attempts: 1, subagent: false, thirdPartyProvider: true },
		})
		expect(sent[1].values).not.toHaveProperty("provider")
		expect(sent[1].values).not.toHaveProperty("model")
		for (const text of ["user-provider", "private-latest-model"]) {
			expect(JSON.stringify(sent[1])).not.toContain(text)
		}
	})

	it("always handles custom providers and omits their names", async () => {
		const subject = harness()
		await subject.messageEnd("400 Bad Request", { provider: "user-provider", model: "user/private-model" })
		await subject.settled()
		await flushReporting()
		expect(sent[0]).toMatchObject({ reason: "bad_request", class: "handled", values: { thirdPartyProvider: true } })
		expect(sent[0].values).not.toHaveProperty("provider")
		expect(sent[0].values).not.toHaveProperty("model")
		expect(JSON.stringify(sent[0])).not.toContain("user-provider")
		expect(JSON.stringify(sent[0])).not.toContain("user/private-model")
	})

	it("does not retain seeded provider text", async () => {
		const subject = harness()
		await subject.messageEnd("400 Bad Request: privatePromptSeed must stay private")
		await subject.settled()
		await flushReporting()
		expect(sent).toHaveLength(1)
		expect(JSON.stringify(sent[0])).not.toContain("privatePromptSeed")
	})

	it("contains throwing event contexts", async () => {
		const subject = harness()
		const hostile = new Proxy(
			{},
			{
				get() {
					throw new Error("hostile context")
				},
			},
		) as ExtensionContext
		await expect(subject.messageEnd("400 Bad Request", {}, hostile)).resolves.toBeDefined()
		await expect(subject.settled(false, hostile)).resolves.toBeUndefined()
		await expect(subject.shutdown(hostile)).resolves.toBeUndefined()
	})

	it("classifies own request errors as issues and third-party failures as handled", () => {
		expect(modelFailureClass("bad_request", false)).toBe("issue")
		expect(modelFailureClass("invalid_request_payload", false)).toBe("issue")
		expect(modelFailureClass("request_validation_failed", false)).toBe("issue")
		expect(modelFailureClass("request_validation_failed", true)).toBe("handled")
		expect(modelFailureClass("provider_5xx", false)).toBe("handled")
		expect(modelFailureClass("bad_request", true)).toBe("handled")
	})
})
