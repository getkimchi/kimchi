import type { BeforeProviderHeadersEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { isKimchiGatewayBlock } from "../kimchi-provider.js"
import { classifyLLMGatewayError } from "../llm-gateway-error.js"
import { endReportingSession, flushReporting, reportingEpoch, reportProblem } from "../reporting/report.js"
import type { ReasonOf, ReportClass } from "../reporting/sites.js"
import { getRawErrorMessage } from "./error-preservation.js"

interface Failure {
	reason: ReasonOf<"model_request">
	httpStatusCode?: number
	retryable: boolean
	provider: string
	model: string
	routedModel?: string
	traceId?: string
	epoch?: number
	attempts: number
}

const LEADING_HTTP_STATUS = /^(?:[\w./ -]{1,60} API error \()?([45]\d\d)\b/
const GATEWAY_VALIDATION_HEADING = /^\s*\d{1,3} validation error/i
const BODY_LOCATION = /["']loc["']\s*:\s*[([]\s*["']body["']/
const VALIDATION_SHAPE_LIMIT = 2_000

function isGatewayRequestValidationError(raw: string): boolean {
	const prefix = raw.slice(0, VALIDATION_SHAPE_LIMIT)
	const heading = GATEWAY_VALIDATION_HEADING.exec(prefix)
	return heading !== null && BODY_LOCATION.test(prefix.slice(heading[0].length))
}

const FAILURE_CLASSES: Record<ReasonOf<"model_request">, ReportClass> = {
	budget_exhausted: "handled",
	rate_limit: "handled",
	transport_failure: "handled",
	stream_interrupted: "handled",
	provider_5xx: "handled",
	provider_error: "handled",
	bad_request: "issue",
	content_filter: "handled",
	context_window_exceeded: "handled",
	invalid_request_payload: "issue",
	request_validation_failed: "issue",
	model_retired: "handled",
	platform_key_unavailable: "handled",
	credits_exhausted: "handled",
	unclassified: "handled",
}

export function modelFailureClass(reason: ReasonOf<"model_request">, thirdParty: boolean): ReportClass {
	return thirdParty ? "handled" : FAILURE_CLASSES[reason]
}

function traceIdFromHeaders(headers: BeforeProviderHeadersEvent["headers"] | undefined): string | undefined {
	for (const [name, value] of Object.entries(headers ?? {})) {
		if (name.toLowerCase() !== "traceparent" || typeof value !== "string") continue
		return value.split("-")[1]
	}
	return undefined
}

export function createModelFailureReportingExtension(options: { subagent: boolean }): (pi: ExtensionAPI) => void {
	return (pi) => {
		let headers: BeforeProviderHeadersEvent["headers"] | undefined
		let requestEpoch: number | undefined
		let failure: Failure | undefined

		pi.on("before_provider_headers", (event) => {
			try {
				requestEpoch = reportingEpoch()
				// Telemetry adds traceparent to this shared object after this handler.
				headers = event.headers
			} catch {
				headers = undefined
			}
		})

		pi.on("message_end", (event, ctx) => {
			try {
				const message = event.message
				if (message.role !== "assistant") return
				if (message.stopReason !== "error" || ctx.signal?.aborted) {
					failure = undefined
					return
				}
				const raw = getRawErrorMessage(message) ?? ""
				const classified = classifyLLMGatewayError(raw)
				const requestValidationError = isGatewayRequestValidationError(raw)
				const httpStatusCode =
					classified?.httpStatusCode ?? Number.parseInt(LEADING_HTTP_STATUS.exec(raw)?.[1] ?? "", 10)
				const status = Number.isFinite(httpStatusCode) ? httpStatusCode : undefined
				// The gateway rejected a request-body field before any model ran. The report
				// contains no gateway text; inspect the model, thinking level and tools sent at
				// that moment, and the code that builds those fields.
				const reason = requestValidationError
					? "request_validation_failed"
					: (classified?.reason ?? (status === 400 || status === 422 ? "bad_request" : "unclassified"))
				const traceId = traceIdFromHeaders(headers)
				const routedModel =
					typeof message.responseModel === "string" && message.responseModel !== message.model
						? message.responseModel
						: undefined
				failure = {
					reason,
					retryable: requestValidationError ? false : (classified?.retryable ?? false),
					provider: message.provider,
					model: message.model,
					attempts: (failure?.attempts ?? 0) + 1,
					...(status !== undefined ? { httpStatusCode: status } : {}),
					...(routedModel !== undefined ? { routedModel } : {}),
					...(traceId !== undefined ? { traceId } : {}),
					...(requestEpoch !== undefined ? { epoch: requestEpoch } : {}),
				}
			} catch {
				failure = undefined
			}
		})

		pi.on("agent_settled", (event, ctx) => {
			try {
				const current = failure
				failure = undefined
				if (current === undefined || event.aborted) return
				const thirdPartyProvider = !isKimchiGatewayBlock(current.provider)
				reportProblem({
					sessionId: ctx.sessionManager.getSessionId(),
					site: "model_request",
					reason: current.reason,
					class: modelFailureClass(current.reason, thirdPartyProvider),
					...(current.traceId !== undefined ? { traceId: current.traceId } : {}),
					...(current.epoch !== undefined ? { epoch: current.epoch } : {}),
					values: {
						...(current.httpStatusCode !== undefined ? { httpStatusCode: current.httpStatusCode } : {}),
						retryable: current.retryable,
						attempts: current.attempts,
						subagent: options.subagent,
						thirdPartyProvider,
						...(thirdPartyProvider
							? {}
							: {
									provider: current.provider,
									model: current.model,
									...(current.routedModel !== undefined ? { routedModel: current.routedModel } : {}),
								}),
					},
				})
			} catch {
				// Reporting must never change the run it observes.
			}
		})

		pi.on("session_shutdown", async (_event, ctx) => {
			try {
				endReportingSession(ctx.sessionManager.getSessionId())
				// Child runs return their result without waiting for the network.
				if (!options.subagent) await flushReporting()
			} catch {
				// Reporting must never delay or break session shutdown.
			}
		})
	}
}
