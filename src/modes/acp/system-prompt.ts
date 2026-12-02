import { type NewSessionRequest, RequestError } from "@agentclientprotocol/sdk/unstable"
import type { SessionResourceFlags } from "../../cli-args.js"
import { CAPABILITIES_KEY } from "./capabilities.js"

export type AppendSystemPromptOptions = { appendSystemPrompt?: string[] }
export type AcpResourceOptions = SessionResourceFlags & { additionalSkillPaths?: string[] }
export type AcpSetupRequest = Pick<NewSessionRequest, "systemPrompt"> & { _meta?: unknown }
export type AcpPrompt = { mode: "append" | "override"; text: string }

function kimchiMeta(params: { _meta?: unknown }): Record<string, unknown> {
	const meta = (params._meta as Record<string, unknown> | null | undefined)?.[CAPABILITIES_KEY]
	return typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>) : {}
}

/** CLI appends precede the existing, literal per-session metadata append. */
export function resolveAcpAppendSystemPrompt(
	params: { _meta?: unknown },
	options: AppendSystemPromptOptions,
): string[] | undefined {
	const prompt = kimchiMeta(params).appendSystemPrompt
	const entries = [
		...(options.appendSystemPrompt ?? []),
		...(typeof prompt === "string" && prompt.trim() ? [prompt] : []),
	]
	return entries.length ? entries : undefined
}

export function readAcpSessionSetup(params: AcpSetupRequest): { prompt?: AcpPrompt; resources: AcpResourceOptions } {
	const meta = kimchiMeta(params)
	const resources: AcpResourceOptions = {}
	for (const key of ["noSkills", "noContextFiles"] as const) {
		const value = meta[key]
		if (value === undefined) continue
		if (typeof value !== "boolean") throw RequestError.invalidParams(undefined, `kimchi.dev.${key} must be a boolean`)
		resources[key] = value
	}
	const paths = meta.additionalSkillPaths
	if (paths !== undefined) {
		if (
			!Array.isArray(paths) ||
			!paths.every((path) => typeof path === "string" && path.trim() && !path.includes("\0"))
		) {
			throw RequestError.invalidParams(undefined, "kimchi.dev.additionalSkillPaths must be an array of nonempty paths")
		}
		resources.additionalSkillPaths = paths
	}
	const prompt = params.systemPrompt
	if (prompt == null) return { resources }
	if (prompt.mode !== "append" && prompt.mode !== "override") {
		throw RequestError.invalidParams(undefined, "systemPrompt.mode must be append or override")
	}
	if (!Array.isArray(prompt.content) || prompt.content.length === 0) {
		throw RequestError.invalidParams(undefined, "systemPrompt.content must contain at least one text block")
	}
	const text = prompt.content
		.map((block) => {
			if (block?.type !== "text" || typeof block.text !== "string") {
				throw RequestError.invalidParams(undefined, "systemPrompt only supports text blocks")
			}
			return block.text
		})
		.join("\n\n")
	if (prompt.mode === "override" && !text.trim())
		throw RequestError.invalidParams(undefined, "systemPrompt override needs nonempty text")
	return { resources, prompt: { mode: prompt.mode, text } }
}
