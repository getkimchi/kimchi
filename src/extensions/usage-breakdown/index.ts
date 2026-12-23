import type {
	BeforeProviderRequestEvent,
	ContextWithSystemEvent,
	ExtensionAPI,
	ExtensionContext,
	MessageEndEvent,
} from "@earendil-works/pi-coding-agent"
import { lookupMcpCall } from "../../shared/mcp-call-lookup.js"
import { extractPayloadSurface } from "../context-assembly.js"
import type { DirectMcpTool, MeasuredItem, UsageBreakdownEntry } from "./attribution.js"
import {
	buildEntry,
	isMcpTool,
	MAX_DIRECT_MCP_TOOLS,
	measureMessages,
	measurePrefix,
	recordedUsage,
	USAGE_BREAKDOWN_ENTRY_TYPE,
} from "./attribution.js"

export type {
	DirectMcpTool,
	MeasuredItem,
	UsageBreakdownEntry,
	UsageBreakdownOutputRow,
	UsageBreakdownRow,
	UsageBreakdownTotals,
	UsageBreakdownUsage,
	UsageCategory,
} from "./attribution.js"
export {
	attributeInput,
	attributeOutput,
	buildEntry,
	contentChars,
	directMcpToolsOf,
	IMAGE_CHARS_ESTIMATE,
	isMcpTool,
	MAX_DIRECT_MCP_TOOLS,
	measureMessages,
	measurePrefix,
	readUsageBreakdownEntries,
	sumUsageBreakdown,
	USAGE_BREAKDOWN_ENTRY_TYPE,
	USAGE_BREAKDOWN_SCHEMA_VERSION,
} from "./attribution.js"

/** One attribution-ledger entry per completed model request.
 *
 * Instrumentation only: handlers never replace the request or conversation. Measurements
 * are captured from context_with_system and before_provider_request, then appended with
 * pi.appendEntry after a clean assistant message_end. That junction avoids disturbing
 * upstream compaction cut-point arithmetic, matching the context-assembly accounting.
 *
 * Part sizes are character-based estimates scaled to the provider's reported token counts.
 * The exact reported totals are retained; only their division between request parts is estimated.
 */
export const USAGE_BREAKDOWN_EVENT = "usage-breakdown:call"
export interface UsageBreakdownCallEvent {
	sessionId: string | undefined
	entry: UsageBreakdownEntry
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined
}

function requestSurface(payload: unknown): {
	systemText: string
	tools: Array<{ name: string; description: string; schema: unknown }>
} {
	try {
		const surface = extractPayloadSurface(payload)
		let systemText = surface.systemText
		const tools = [...surface.tools]
		const record = asRecord(payload)
		const config = asRecord(record?.config)

		// extractPayloadSurface turns block-array system content into JSON text, which hides its headings.
		const system = record?.system
		if (typeof system !== "string" && !Array.isArray(system) && Array.isArray(record?.messages)) {
			const texts: string[] = []
			let hasBlockContent = false
			for (const value of record.messages) {
				const message = asRecord(value)
				if (message?.role !== "system" && message?.role !== "developer") continue
				const content = message.content
				if (typeof content === "string") {
					texts.push(content)
				} else if (Array.isArray(content)) {
					hasBlockContent = true
					const blockTexts: string[] = []
					for (const block of content) {
						const text = asRecord(block)?.text
						if (typeof text === "string") blockTexts.push(text)
					}
					texts.push(blockTexts.join("\n"))
				}
			}
			if (hasBlockContent) systemText = texts.join("\n")
		}

		if (tools.length === 0 && Array.isArray(config?.tools)) {
			for (const value of config.tools) {
				const declarations = asRecord(value)?.functionDeclarations
				if (!Array.isArray(declarations)) continue
				for (const value of declarations) {
					const declaration = asRecord(value)
					if (typeof declaration?.name !== "string" || declaration.name.length === 0) continue
					tools.push({
						name: declaration.name,
						description: String(declaration.description ?? ""),
						schema: declaration.parametersJsonSchema ?? declaration.parameters,
					})
				}
			}
		}

		const toolConfig = asRecord(record?.toolConfig)
		if (tools.length === 0 && Array.isArray(toolConfig?.tools)) {
			for (const value of toolConfig.tools) {
				const toolSpec = asRecord(asRecord(value)?.toolSpec)
				if (typeof toolSpec?.name !== "string" || toolSpec.name.length === 0) continue
				tools.push({
					name: toolSpec.name,
					description: String(toolSpec.description ?? ""),
					schema: asRecord(toolSpec.inputSchema)?.json,
				})
			}
		}

		if (
			systemText.length === 0 &&
			typeof config?.systemInstruction === "string" &&
			config.systemInstruction.length > 0
		) {
			systemText = config.systemInstruction
		}
		return { systemText, tools }
	} catch {
		return { systemText: "", tools: [] }
	}
}

function sessionSystemPrompt(ctx: ExtensionContext): string {
	try {
		const prompt = ctx.getSystemPrompt()
		return typeof prompt === "string" ? prompt : ""
	} catch {
		return ""
	}
}

export default function usageBreakdownExtension(pi: ExtensionAPI): void {
	let pendingMessages: MeasuredItem[] | undefined
	let pendingPrefix: MeasuredItem[] | undefined
	let pendingDirectMcpTools: DirectMcpTool[] | undefined

	pi.on("session_start", () => {
		try {
			pendingMessages = undefined
			pendingPrefix = undefined
			pendingDirectMcpTools = undefined
		} catch (err) {
			console.error("[usage-breakdown] session_start failed:", err)
		}
		return undefined
	})

	pi.on("context_with_system", (event: ContextWithSystemEvent) => {
		try {
			pendingMessages = undefined
			pendingPrefix = undefined
			pendingDirectMcpTools = undefined
			pendingMessages = measureMessages(event.messages)
		} catch (err) {
			console.error("[usage-breakdown] context_with_system failed:", err)
		}
		return undefined
	})

	pi.on("before_provider_request", (event: BeforeProviderRequestEvent, ctx) => {
		try {
			if (pendingMessages === undefined) return undefined
			if (pendingPrefix !== undefined) return undefined
			const { systemText, tools } = requestSurface(event.payload)
			// Toolless requests are side calls such as compaction summaries, not the session prefix.
			if (tools.length === 0) return undefined
			const directMcpTools: DirectMcpTool[] = []
			const seen = new Set<string>()
			for (const tool of tools) {
				if (isMcpTool(tool.name) || seen.has(tool.name) || directMcpTools.length >= MAX_DIRECT_MCP_TOOLS) continue
				seen.add(tool.name)
				try {
					const facts = lookupMcpCall(pi, tool.name, {})
					if (facts.kind === "not_mcp") continue
					directMcpTools.push({
						name: tool.name,
						...(facts.kind === "tool" && typeof facts.server === "string" && facts.server.length > 0
							? { server: facts.server }
							: {}),
					})
				} catch {
					// A failed lookup leaves this tool under system tools without affecting the others.
				}
			}
			// Responses-format requests carry the prompt in input, which extractPayloadSurface does not read.
			const prefix = measurePrefix(
				systemText.length > 0 ? systemText : sessionSystemPrompt(ctx),
				tools,
				new Set(directMcpTools.map((tool) => tool.name)),
			)
			pendingPrefix = prefix
			pendingDirectMcpTools = directMcpTools
		} catch (err) {
			console.error("[usage-breakdown] before_provider_request failed:", err)
		}
		return undefined
	})

	pi.on("message_end", (event: MessageEndEvent, ctx) => {
		try {
			const message = event.message
			let messages: MeasuredItem[] | undefined
			let measuredPrefix: MeasuredItem[] | undefined
			let directMcpTools: DirectMcpTool[] | undefined
			if (message.role === "assistant") {
				messages = pendingMessages
				measuredPrefix = pendingPrefix
				directMcpTools = pendingDirectMcpTools
				pendingMessages = undefined
				pendingPrefix = undefined
				pendingDirectMcpTools = undefined
			}
			const usage = recordedUsage(message)
			if (usage === undefined) return undefined

			let items: MeasuredItem[] | undefined
			if (messages !== undefined) {
				// No recognised tool definitions in the request (a session without tools, or a request
				// format the payload readers do not know): still measure the system prompt.
				const prefix = measuredPrefix ?? measurePrefix(sessionSystemPrompt(ctx), [])
				items = [...prefix, ...messages]
			}
			const entry = buildEntry({
				message,
				usage,
				items,
				...(measuredPrefix === undefined ? {} : { directMcpTools }),
			})
			pi.appendEntry(USAGE_BREAKDOWN_ENTRY_TYPE, entry)

			let sessionId: string | undefined
			try {
				sessionId = ctx.sessionManager.getSessionId()
			} catch {
				sessionId = undefined
			}
			pi.events.emit(USAGE_BREAKDOWN_EVENT, { sessionId, entry } satisfies UsageBreakdownCallEvent)
		} catch (err) {
			console.error("[usage-breakdown] message_end failed:", err)
		}
		return undefined
	})
}
