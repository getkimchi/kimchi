/**
 * Extracts upgrade-relevant facts from a kimchi session JSONL: which tools ran (and failed), which
 * MCP servers were reached, which skills loaded, which build wrote each part, and token usage.
 * The scenario checkers and the continuity check assert on this digest, not on model prose.
 */
import { readJsonl } from "./env.ts"

export interface ToolCallRecord {
	id: string
	name: string
	/** MCP server the call was routed to, if it was an MCP call. */
	mcpServer?: string
	/** MCP tool invoked (absent for proxy `describe`/`search` calls). */
	mcpTool?: string
	isError?: boolean
	resultText?: string
}

export interface SessionDigest {
	file: string
	sessionId: string | null
	headerVersion: number | null
	/** `kimchi_build` versions in order of appearance (one per process that wrote to the file). */
	builds: string[]
	userPrompts: number
	assistantMessages: number
	assistantErrors: string[]
	toolCalls: ToolCallRecord[]
	toolErrors: number
	skillsLoaded: string[]
	mcpServersCalled: string[]
	usage: { input: number; output: number }
	/** `provider/model` of every assistant response; the harness pins one model (no auto routing). */
	models: string[]
	entryTypes: Record<string, number>
	lastAssistantText: string
}

type Entry = Record<string, unknown>

function mcpRouting(name: string, args: Record<string, unknown>): { server?: string; tool?: string } {
	if (name.startsWith("mcp__")) {
		const server = name.slice("mcp__".length)
		let tool = typeof args.tool === "string" ? args.tool : undefined
		// The tool may be given by its prefixed name here too (`<server>_<tool>`).
		if (tool?.startsWith(`${server}_`)) tool = tool.slice(server.length + 1)
		return { server, tool }
	}
	if (name === "mcp" && (typeof args.server === "string" || typeof args.tool === "string")) {
		const server = typeof args.server === "string" ? args.server : undefined
		let tool = typeof args.tool === "string" ? args.tool : undefined
		// The proxy addresses tools by their prefixed name (`<server>_<tool>`).
		if (server && tool?.startsWith(`${server}_`)) tool = tool.slice(server.length + 1)
		return { server, tool }
	}
	return {}
}

/**
 * Digest of a session file. `fromLine` restricts the digest to entries appended after that line
 * (the continuity check digests each binary's part separately); the header is always read.
 */
export function digestSession(file: string, fromLine = 0): SessionDigest {
	const all = readJsonl(file) as Entry[]
	const entries = fromLine > 0 ? [...all.filter((e) => e.type === "session").slice(0, 1), ...all.slice(fromLine)] : all
	const digest: SessionDigest = {
		file,
		sessionId: null,
		headerVersion: null,
		builds: [],
		userPrompts: 0,
		assistantMessages: 0,
		assistantErrors: [],
		toolCalls: [],
		toolErrors: 0,
		skillsLoaded: [],
		mcpServersCalled: [],
		usage: { input: 0, output: 0 },
		models: [],
		entryTypes: {},
		lastAssistantText: "",
	}
	const byId = new Map<string, ToolCallRecord>()
	for (const e of entries) {
		const type = String(e.type)
		const key = type === "custom" || type === "custom_message" ? `${type}:${String(e.customType)}` : type
		digest.entryTypes[key] = (digest.entryTypes[key] ?? 0) + 1
		if (type === "session") {
			digest.sessionId = typeof e.id === "string" ? e.id : null
			digest.headerVersion = typeof e.version === "number" ? e.version : null
		}
		if (type === "custom" && e.customType === "kimchi_build") {
			const v = (e.data as { version?: string } | undefined)?.version
			if (v) digest.builds.push(v)
		}
		if (type === "custom" && e.customType === "skill_autoload_loaded") {
			const n = (e.data as { name?: string } | undefined)?.name
			if (n) digest.skillsLoaded.push(n)
		}
		if (type !== "message") continue
		const m = (e.message ?? {}) as Record<string, unknown>
		const content = Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : []
		if (m.role === "user") digest.userPrompts++
		if (m.role === "assistant") {
			digest.assistantMessages++
			if (typeof m.provider === "string" && typeof m.model === "string") digest.models.push(`${m.provider}/${m.model}`)
			if (m.stopReason === "error" || m.stopReason === "aborted") {
				digest.assistantErrors.push(String(m.errorMessage ?? m.stopReason))
			}
			const usage = m.usage as { input?: number; output?: number } | undefined
			digest.usage.input += usage?.input ?? 0
			digest.usage.output += usage?.output ?? 0
			const text = content
				.filter((c) => c.type === "text")
				.map((c) => String(c.text))
				.join("\n")
			if (text.trim()) digest.lastAssistantText = text
			for (const c of content) {
				if (c.type !== "toolCall") continue
				const args = (c.arguments ?? {}) as Record<string, unknown>
				const name = String(c.name)
				const routing = mcpRouting(name, args)
				const rec: ToolCallRecord = { id: String(c.id), name, mcpServer: routing.server, mcpTool: routing.tool }
				if (name === "skill_view" && typeof args.name === "string") digest.skillsLoaded.push(args.name)
				digest.toolCalls.push(rec)
				byId.set(rec.id, rec)
			}
		}
		if (m.role === "toolResult") {
			const rec = byId.get(String(m.toolCallId))
			const text = content
				.filter((c) => c.type === "text")
				.map((c) => String(c.text))
				.join("\n")
			if (rec) {
				rec.isError = m.isError === true
				rec.resultText = text.slice(0, 2000)
			}
			if (m.isError === true) digest.toolErrors++
		}
	}
	digest.skillsLoaded = [...new Set(digest.skillsLoaded)]
	digest.models = [...new Set(digest.models)]
	digest.mcpServersCalled = [
		...new Set(
			digest.toolCalls.filter((c) => c.mcpServer && c.mcpTool && c.isError === false).map((c) => c.mcpServer as string),
		),
	]
	return digest
}

/** True when some successful MCP call reached `server` (optionally a specific tool). */
export function calledMcp(d: SessionDigest, server: string, tool?: string): boolean {
	return d.toolCalls.some((c) => {
		if (c.isError !== false || c.mcpTool === undefined) return false
		// A proxy call may name only the prefixed tool, without `server`.
		const t =
			c.mcpServer === undefined && c.mcpTool.startsWith(`${server}_`) ? c.mcpTool.slice(server.length + 1) : c.mcpTool
		const s = c.mcpServer ?? (t !== c.mcpTool ? server : undefined)
		return s === server && (!tool || t === tool)
	})
}
