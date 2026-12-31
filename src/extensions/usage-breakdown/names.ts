import { stripTerminalSequences } from "@earendil-works/pi-tui"
import {
	CONTEXT_ASSEMBLY_ENTRY_TYPE,
	CONTEXT_ASSEMBLY_SCHEMA_VERSION,
	type ContextAssemblyEntry,
} from "../context-assembly.js"
import { type DirectMcpTool, isMcpTool } from "./attribution.js"

export interface NamedShare {
	label: string
	chars: number
	children?: NamedShare[]
}

export interface PrefixNames {
	/** Sections of the system prompt, without the rules and skills sections. */
	systemSections: NamedShare[]
	ruleFiles: NamedShare[]
	skills: NamedShare[]
	systemTools: NamedShare[]
	/** One per MCP server with its tools as children, or one per tool when the name has no server part. */
	mcpTools: NamedShare[]
}

export interface TokenShare {
	label: string
	tokens: number
	children?: TokenShare[]
}

/** Names come from the session log; never print control sequences or line breaks from it. */
export function cleanName(value: string): string {
	return (
		stripTerminalSequences(value)
			// biome-ignore lint/suspicious/noControlCharactersInRegex: remove controls from untrusted session names
			.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
			.replace(/\s+/g, " ")
			.trim()
	)
}

export function emptyPrefixNames(): PrefixNames {
	return { systemSections: [], ruleFiles: [], skills: [], systemTools: [], mcpTools: [] }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined
}

function validChars(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER
}

function shareLabel(value: string): string {
	const cleaned = cleanName(value)
	if (cleaned === "Other") return '"Other"'
	return cleaned || "Other"
}

function ruleFileLabel(path: string): string {
	return shareLabel(path.split(/[/\\]/).slice(-2).join("/"))
}

function readNamedShares(value: unknown, label: (name: string) => string): NamedShare[] {
	if (!Array.isArray(value)) return []
	const shares: NamedShare[] = []
	for (const element of value) {
		const item = asRecord(element)
		if (typeof item?.name !== "string" || !validChars(item.chars)) continue
		shares.push({ label: shareLabel(label(item.name)), chars: item.chars })
	}
	return shares
}

function readSystemSections(value: unknown): NamedShare[] {
	const sections = Array.isArray(value)
		? value.filter((section) => {
				const name = asRecord(section)?.name
				return name !== "## Project Guidelines" && name !== "## Skills"
			})
		: []
	return readNamedShares(sections, (name) => {
		const cleaned = cleanName(name)
		return cleaned === "(intro)" ? "Intro" : cleaned.replace(/^## /, "")
	})
}

function readComponents(value: unknown): Pick<PrefixNames, "ruleFiles" | "skills"> {
	const components = Array.isArray(value) ? value : []
	return {
		ruleFiles: readNamedShares(
			components.filter((component) => asRecord(component)?.kind === "contextFile"),
			ruleFileLabel,
		),
		skills: readNamedShares(
			components.filter((component) => asRecord(component)?.kind === "skill"),
			(name) => name,
		),
	}
}

function readTools(value: unknown): Pick<PrefixNames, "systemTools" | "mcpTools"> {
	const systemTools: NamedShare[] = []
	const mcpTools: NamedShare[] = []
	const servers = new Map<string, NamedShare>()
	if (!Array.isArray(value)) return { systemTools, mcpTools }

	for (const element of value) {
		const tool = asRecord(element)
		if (
			typeof tool?.name !== "string" ||
			typeof tool.descriptionChars !== "number" ||
			!Number.isFinite(tool.descriptionChars) ||
			tool.descriptionChars < 0 ||
			tool.descriptionChars > Number.MAX_SAFE_INTEGER ||
			typeof tool.schemaChars !== "number" ||
			!Number.isFinite(tool.schemaChars) ||
			tool.schemaChars < 0 ||
			tool.schemaChars > Number.MAX_SAFE_INTEGER
		) {
			continue
		}
		const chars = tool.name.length + tool.descriptionChars + tool.schemaChars
		if (!validChars(chars)) continue

		if (!isMcpTool(tool.name)) {
			systemTools.push({ label: shareLabel(tool.name), chars })
			continue
		}

		const parts = tool.name.split("__")
		if (parts.length < 3 || parts[0].toLowerCase() !== "mcp") {
			mcpTools.push({ label: shareLabel(tool.name), chars })
			continue
		}

		const serverName = parts[1]
		const toolName = parts.slice(2).join("__")
		let server = servers.get(serverName)
		if (!server) {
			server = { label: shareLabel(serverName), chars: 0, children: [] }
			servers.set(serverName, server)
			mcpTools.push(server)
		}
		server.chars += chars
		server.children?.push({ label: shareLabel(toolName), chars })
	}
	return { systemTools, mcpTools }
}

export function applyDirectMcpTools(names: PrefixNames, tools: readonly DirectMcpTool[]): PrefixNames {
	if (tools.length === 0) return names
	const toolsByLabel = new Map<string, DirectMcpTool>()
	for (const tool of tools) {
		const label = shareLabel(tool.name)
		if (!toolsByLabel.has(label)) toolsByLabel.set(label, tool)
	}

	const systemTools: NamedShare[] = []
	const mcpTools = [...names.mcpTools]
	for (const share of names.systemTools) {
		const tool = toolsByLabel.get(share.label)
		if (tool === undefined) {
			systemTools.push(share)
			continue
		}
		if (tool.server === undefined) {
			mcpTools.push({ ...share })
			continue
		}

		const serverLabel = shareLabel(tool.server)
		const serverIndex = mcpTools.findIndex((server) => server.label === serverLabel && server.children !== undefined)
		if (serverIndex === -1) {
			mcpTools.push({ label: serverLabel, chars: share.chars, children: [{ ...share }] })
			continue
		}
		const server = mcpTools[serverIndex]
		mcpTools[serverIndex] = {
			...server,
			chars: server.chars + share.chars,
			children: [...(server.children ?? []), { ...share }],
		}
	}
	return { ...names, systemTools, mcpTools }
}

export function applyContextAssembly(names: PrefixNames, entry: unknown): PrefixNames {
	const sessionEntry = asRecord(entry)
	if (sessionEntry?.type !== "custom" || sessionEntry.customType !== CONTEXT_ASSEMBLY_ENTRY_TYPE) return names
	const data = asRecord(sessionEntry.data)
	if (data?.schemaVersion !== CONTEXT_ASSEMBLY_SCHEMA_VERSION) return names

	const assembly = data as unknown as ContextAssemblyEntry
	if (assembly.reason === "composition") {
		const hasSections = Array.isArray(assembly.sections)
		const hasComponents = Array.isArray(assembly.components)
		if (!hasSections && !hasComponents) return names
		return {
			...names,
			...(hasSections ? { systemSections: readSystemSections(assembly.sections) } : {}),
			...(hasComponents ? readComponents(assembly.components) : {}),
		}
	}
	if (assembly.reason === "prefix-change") {
		if (!Array.isArray(assembly.tools)) return names
		return { ...names, ...readTools(assembly.tools) }
	}
	return names
}

export function splitTokens(total: number, parentChars: number, shares: readonly NamedShare[]): TokenShare[] {
	const sum = shares.reduce((chars, share) => chars + share.chars, 0)
	if (!(total > 0) || shares.length === 0 || !(sum > 0)) return []

	const base = !(parentChars > 0) || sum >= 0.9 * parentChars ? sum : parentChars
	const result: TokenShare[] = []
	let cumulative = 0
	let previousEnd = 0
	for (const share of shares) {
		cumulative += share.chars
		const end = Math.min(total, Math.round((total * cumulative) / base))
		const tokens = end - previousEnd
		previousEnd = end
		if (tokens === 0) continue
		const tokenShare: TokenShare = { label: share.label, tokens }
		if (share.children !== undefined && share.children.length > 0) {
			tokenShare.children = splitTokens(tokens, share.chars, share.children)
		}
		result.push(tokenShare)
	}
	if (base > sum && previousEnd < total) result.push({ label: "Other", tokens: total - previousEnd })
	return result
}
