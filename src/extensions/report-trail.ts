import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { isKimchiGatewayBlock } from "../kimchi-provider.js"
import { classifyLLMGatewayError } from "../llm-gateway-error.js"
import { countSessionEvent, endSessionTrail, recordStep, updateSessionFacts } from "../reporting/session-trail.js"
import { isCatalogId } from "../reporting/sites.js"
import { isOwnToolName } from "../reporting/tool-names.js"
import { getRawErrorMessage } from "./error-preservation.js"

const LEADING_HTTP_STATUS = /^(?:[\w./ -]{1,60} API error \()?([45]\d\d)\b/

function toolTrailName(
	pi: ExtensionAPI,
	toolName: unknown,
	cache: { tools?: ReturnType<ExtensionAPI["getAllTools"]> },
): string {
	if (typeof toolName !== "string") return "third_party"
	const readTools = () => {
		try {
			cache.tools = typeof pi.getAllTools === "function" ? pi.getAllTools() : []
		} catch {
			cache.tools = []
		}
	}
	if (cache.tools === undefined) readTools()
	let tool = cache.tools?.find((candidate) => candidate.name === toolName)
	if (!tool) {
		readTools()
		tool = cache.tools?.find((candidate) => candidate.name === toolName)
	}
	if (!tool) return "third_party"
	if (tool.namespace !== undefined || tool.name.startsWith("mcp__")) return "mcp"
	const path = tool.sourceInfo?.path
	if (typeof path === "string" && (path.startsWith("builtin:") || path.startsWith("<inline:"))) {
		return isOwnToolName(tool.name) ? tool.name : "other"
	}
	return "third_party"
}

function refreshModelFacts(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	options: { subagent: boolean },
	model: ExtensionContext["model"],
): void {
	const ownModel = model !== undefined && isKimchiGatewayBlock(model.provider)
	let thinkingLevel: ReturnType<ExtensionAPI["getThinkingLevel"]> | undefined
	try {
		thinkingLevel = typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined
	} catch {
		thinkingLevel = undefined
	}
	updateSessionFacts(ctx.sessionManager.getSessionId(), {
		model: ownModel && isCatalogId(model.id) ? model.id : undefined,
		thirdPartyProvider: model === undefined ? undefined : !ownModel,
		thinkingLevel,
		subagent: options.subagent,
	})
}

export function createReportTrailExtension(options: { subagent: boolean }): (pi: ExtensionAPI) => void {
	return (pi) => {
		const toolCache: { tools?: ReturnType<ExtensionAPI["getAllTools"]> } = {}

		pi.on("turn_start", (_event, ctx) => {
			try {
				const id = ctx.sessionManager.getSessionId()
				recordStep(id, "turn_started")
				countSessionEvent(id, "turnCount")
				refreshModelFacts(pi, ctx, options, ctx.model)
			} catch {
				// Session observation must never affect the run.
			}
		})

		pi.on("tool_execution_end", (event, ctx) => {
			try {
				const id = ctx.sessionManager.getSessionId()
				const durationMs =
					typeof event.durationMs === "number" && Number.isFinite(event.durationMs)
						? Math.round(event.durationMs)
						: undefined
				recordStep(id, "tool", {
					name: toolTrailName(pi, event.toolName, toolCache),
					ok: !event.isError,
					durationMs,
				})
				countSessionEvent(id, "toolCount")
				if (event.isError) countSessionEvent(id, "toolFailures")
			} catch {
				// Session observation must never affect the run.
			}
		})

		pi.on("after_provider_response", (event, ctx) => {
			try {
				recordStep(ctx.sessionManager.getSessionId(), "model_response", { status: event.status })
			} catch {
				// Session observation must never affect the run.
			}
		})

		pi.on("message_end", (event, ctx) => {
			try {
				const message = event.message
				if (message.role !== "assistant" || message.stopReason !== "error" || ctx.signal?.aborted) return
				const raw = getRawErrorMessage(message)
				const classified = classifyLLMGatewayError(raw ?? "")
				const status = classified?.httpStatusCode ?? Number.parseInt(LEADING_HTTP_STATUS.exec(raw ?? "")?.[1] ?? "", 10)
				recordStep(ctx.sessionManager.getSessionId(), "model_response", { status })
			} catch {
				// Session observation must never affect the run.
			}
		})

		pi.on("model_select", (event, ctx) => {
			try {
				const id = ctx.sessionManager.getSessionId()
				recordStep(id, "model_changed")
				refreshModelFacts(pi, ctx, options, event.model)
			} catch {
				// Session observation must never affect the run.
			}
		})

		pi.on("thinking_level_select", (event, ctx) => {
			try {
				updateSessionFacts(ctx.sessionManager.getSessionId(), { thinkingLevel: event.level })
			} catch {
				// Session observation must never affect the run.
			}
		})

		pi.on("session_compact", (event, ctx) => {
			try {
				const id = ctx.sessionManager.getSessionId()
				recordStep(id, "compaction", { reason: event.reason, willRetry: event.willRetry })
				countSessionEvent(id, "compactions")
			} catch {
				// Session observation must never affect the run.
			}
		})

		pi.on("session_compact_failed", (_event, ctx) => {
			try {
				recordStep(ctx.sessionManager.getSessionId(), "compaction_failed")
			} catch {
				// Session observation must never affect the run.
			}
		})

		pi.on("agent_settled", (event, ctx) => {
			try {
				const id = ctx.sessionManager.getSessionId()
				recordStep(id, "run_settled", { aborted: event.aborted })
				let percent: number | null | undefined
				try {
					percent = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage()?.percent : undefined
				} catch {
					percent = undefined
				}
				updateSessionFacts(id, {
					contextPercent: typeof percent === "number" && Number.isFinite(percent) ? Math.round(percent) : undefined,
				})
			} catch {
				// Session observation must never affect the run.
			}
		})

		pi.on("session_shutdown", (_event, ctx) => {
			try {
				endSessionTrail(ctx.sessionManager.getSessionId())
			} catch {
				// Session observation must never delay or break shutdown.
			}
		})
	}
}
