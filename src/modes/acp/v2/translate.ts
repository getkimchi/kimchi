// ACP v1 → v2 projection of the session updates the shared Kimchi core emits.
//
// The core (KimchiAcpAgent) speaks v1 shapes. A v2 connection reuses it and
// reshapes each outbound `session/update` here. This is a per-variant
// projection of update payloads only: the prompt lifecycle (state_update,
// insertion acknowledgement) is not translated, it is implemented by the
// v2 adapter in ./agent.ts.
//
// Spec: https://agentclientprotocol.com/protocol/v2/migration

import type * as V2 from "@agentclientprotocol/sdk/experimental/v2/unstable"
import type * as V1 from "@agentclientprotocol/sdk/unstable"
import { formatPatch, structuredPatch } from "diff"
import { CAPABILITIES_KEY } from "../capabilities.js"

/** The single plan Kimchi keeps per session (the todo checklist). */
export const KIMCHI_PLAN_ID = "km.plan"

/** Prefix of v2 user message ids derived from the pi message timestamp. */
const USER_MESSAGE_ID_PREFIX = "km.user."

/**
 * Stable v2 id for a user message pi stored with `timestamp` (epoch ms).
 * Live insertion and replay derive the same id from the same timestamp, so
 * the id returned by `session/prompt` survives replay and restarts
 * without a persisted mapping.
 */
export function userMessageIdForTimestamp(timestamp: number): string {
	return `${USER_MESSAGE_ID_PREFIX}${timestamp}`
}

type ChunkKind = "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk" | "session_message_chunk"

/** The whole-message upsert that empties a chunked message (replay primer). */
function emptyMessage(kind: ChunkKind, messageId: string): V2.SessionUpdate {
	switch (kind) {
		case "user_message_chunk":
			return { sessionUpdate: "user_message", messageId, content: [] }
		case "agent_message_chunk":
			return { sessionUpdate: "agent_message", messageId, content: [] }
		case "agent_thought_chunk":
			return { sessionUpdate: "agent_thought", messageId, content: [] }
		case "session_message_chunk":
			return { sessionUpdate: "session_message", messageId, content: [] }
	}
}

function messageChunk(kind: Exclude<ChunkKind, "session_message_chunk">, chunk: V2.ContentChunk): V2.SessionUpdate {
	switch (kind) {
		case "user_message_chunk":
			return { ...chunk, sessionUpdate: "user_message_chunk" }
		case "agent_message_chunk":
			return { ...chunk, sessionUpdate: "agent_message_chunk" }
		case "agent_thought_chunk":
			return { ...chunk, sessionUpdate: "agent_thought_chunk" }
	}
}

interface SessionTranslationState {
	/** Entity keys (`kind:id`) primed during the current replay; undefined when live. */
	replayPrimed?: Set<string>
	/** Last synthesized chunk id, reused while consecutive chunks of one kind lack ids. */
	lastSynthesized?: { kind: ChunkKind; messageId: string }
	availableCommands?: V2.AvailableCommand[]
}

/**
 * Per-connection v1 → v2 update projection. Stateful only where v2 needs
 * identity the v1 stream omits (message ids, replay primers) and to keep the
 * latest command list for setup responses.
 */
export class V2UpdateTranslator {
	private readonly sessions = new Map<string, SessionTranslationState>()
	/** Child session id → its parent, from the `subagent_update` announcements seen on this connection. */
	private readonly children = new Map<string, string>()
	/** The open replay: its root session and every other session whose history it carried. */
	private replayWindow?: { root: string; sessions: Set<string> }
	private nextSyntheticId = 0

	/**
	 * Updates sent between begin/end are history: chunked entities get an emptying primer first. The window
	 * covers the root and any child session whose history the core replays inside it.
	 */
	beginReplay(sessionId: string): void {
		this.state(sessionId).replayPrimed = new Set()
		this.replayWindow = { root: sessionId, sessions: new Set() }
	}

	/** Closes the replay and returns the child sessions it replayed (each owes its own `replay_complete`). */
	endReplay(sessionId: string): string[] {
		this.state(sessionId).replayPrimed = undefined
		const replayedChildren = [...(this.replayWindow?.sessions ?? [])]
		for (const child of replayedChildren) this.state(child).replayPrimed = undefined
		this.replayWindow = undefined
		return replayedChildren
	}

	/** True for a session announced as a child (subagent) on this connection. */
	isChild(sessionId: string): boolean {
		return this.children.has(sessionId)
	}

	/** Latest command list sent for the session, for `session/new` / `session/resume` responses. */
	availableCommands(sessionId: string): V2.AvailableCommand[] | undefined {
		return this.sessions.get(sessionId)?.availableCommands
	}

	forget(sessionId: string): void {
		this.sessions.delete(sessionId)
		// Closing a session stops its descendants; the client can no longer name them.
		for (const [child, parent] of [...this.children]) {
			if (parent !== sessionId) continue
			this.children.delete(child)
			this.forget(child)
		}
	}

	translate(notification: V1.SessionNotification): V2.UpdateSessionNotification[] {
		const { sessionId } = notification
		const state = this.state(sessionId)
		if (this.replayWindow && sessionId !== this.replayWindow.root) {
			// A child's history arrives inside its parent's replay: same priming rules as the root.
			state.replayPrimed ??= new Set()
			this.replayWindow.sessions.add(sessionId)
		}
		const update = notification.update
		const wrap = (u: V2.SessionUpdate): V2.UpdateSessionNotification => ({
			sessionId,
			update: u,
			...(notification._meta ? { _meta: notification._meta } : {}),
		})
		switch (update.sessionUpdate) {
			case "user_message_chunk":
			case "agent_message_chunk":
			case "agent_thought_chunk": {
				const kind = update.sessionUpdate
				const messageId = this.chunkMessageId(state, kind, update.messageId, update._meta)
				const out = this.primer(state, kind, messageId).map(wrap)
				out.push(
					wrap(
						messageChunk(kind, {
							messageId,
							content: update.content as V2.ContentBlock,
							...(update._meta ? { _meta: update._meta } : {}),
						}),
					),
				)
				return out
			}
			case "session_message_chunk": {
				state.lastSynthesized = undefined
				const out = this.primer(state, "session_message_chunk", update.messageId).map(wrap)
				out.push(wrap(update as V2.SessionUpdate))
				return out
			}
			case "tool_call": {
				state.lastSynthesized = undefined
				const { sessionUpdate: _kind, status, content, locations, ...rest } = update
				return [
					wrap({
						...rest,
						sessionUpdate: "tool_call_update",
						// v1 defaults an omitted create status to pending; v2 omission means unknown.
						status: status ?? "pending",
						...(content !== undefined ? { content: content.map(toV2ToolCallContent) } : {}),
						...(locations !== undefined ? { locations: locations.map(toV2Location) } : {}),
					}),
				]
			}
			case "tool_call_update": {
				state.lastSynthesized = undefined
				return [wrap({ ...toV2ToolCallUpdate(update), sessionUpdate: "tool_call_update" })]
			}
			case "plan": {
				state.lastSynthesized = undefined
				return [
					wrap({
						sessionUpdate: "plan_update",
						plan: { type: "items", planId: KIMCHI_PLAN_ID, entries: update.entries },
						...(update._meta ? { _meta: update._meta } : {}),
					}),
				]
			}
			case "available_commands_update": {
				state.lastSynthesized = undefined
				const availableCommands = update.availableCommands.map(toV2AvailableCommand)
				state.availableCommands = availableCommands
				return [
					wrap({
						sessionUpdate: "available_commands_update",
						availableCommands,
						...(update._meta ? { _meta: update._meta } : {}),
					}),
				]
			}
			case "config_option_update": {
				state.lastSynthesized = undefined
				return [
					wrap({
						sessionUpdate: "config_option_update",
						configOptions: update.configOptions.map(toV2ConfigOption),
						...(update._meta ? { _meta: update._meta } : {}),
					}),
				]
			}
			case "compaction_summary_chunk": {
				state.lastSynthesized = undefined
				const out: V2.UpdateSessionNotification[] = []
				const primed = state.replayPrimed
				const key = `compaction:${update.compactionId}`
				if (primed && !primed.has(key)) {
					primed.add(key)
					out.push(wrap({ sessionUpdate: "compaction_update", compactionId: update.compactionId, summary: [] }))
				}
				out.push(wrap(update as V2.SessionUpdate))
				return out
			}
			case "compaction_update": {
				state.lastSynthesized = undefined
				state.replayPrimed?.add(`compaction:${update.compactionId}`)
				return [wrap(update as V2.SessionUpdate)]
			}
			case "subagent_update": {
				state.lastSynthesized = undefined
				this.children.set(update.sessionId, sessionId)
				const out = [wrap(update as V2.SessionUpdate)]
				// A child reports its own foreground state with `state_update` on its session; the parent's
				// `subagent_update.state` is the mirror. History never replays a state, so only live snapshots
				// fan out. The announcement above precedes any update carrying the child's id.
				if (update.state && !this.replayWindow) {
					out.push({
						sessionId: update.sessionId,
						update: { sessionUpdate: "state_update", ...update.state } as V2.SessionUpdate,
					})
				}
				return out
			}
			case "plan_update":
			case "plan_removed":
			case "session_info_update":
			case "usage_update":
			case "notice":
			case "session_message":
				// Same wire shape in both versions.
				state.lastSynthesized = undefined
				return [wrap(update as V2.SessionUpdate)]
			default:
				// v1-only variants (current_mode_update, prompt suggestions,
				// cursors, …) have no v2 counterpart: modes are config options.
				return []
		}
	}

	private state(sessionId: string): SessionTranslationState {
		let state = this.sessions.get(sessionId)
		if (!state) {
			state = {}
			this.sessions.set(sessionId, state)
		}
		return state
	}

	private chunkMessageId(
		state: SessionTranslationState,
		kind: ChunkKind,
		messageId: string | null | undefined,
		meta: { [key: string]: unknown } | null | undefined,
	): string {
		if (messageId) {
			state.lastSynthesized = undefined
			return messageId
		}
		if (kind === "user_message_chunk") {
			const timestamp = sourceTimestampMs(meta)
			if (timestamp !== undefined) {
				state.lastSynthesized = undefined
				return userMessageIdForTimestamp(timestamp)
			}
		}
		// v1 chunks without an id belong to the message the previous chunk of the
		// same kind started; any other update ends that run.
		if (state.lastSynthesized?.kind === kind) return state.lastSynthesized.messageId
		const synthesized = `km.v2.${this.nextSyntheticId++}`
		state.lastSynthesized = { kind, messageId: synthesized }
		return synthesized
	}

	/** During replay, empty an entity before its first chunk so chunks don't append to content the client holds. */
	private primer(state: SessionTranslationState, kind: ChunkKind, messageId: string): V2.SessionUpdate[] {
		const primed = state.replayPrimed
		if (!primed) return []
		const key = `${kind}:${messageId}`
		if (primed.has(key)) return []
		primed.add(key)
		return [emptyMessage(kind, messageId)]
	}
}

/** `_meta["kimchi.dev"].sourceTimestamp` (ISO) → epoch ms, as written by source-timestamps.ts. */
function sourceTimestampMs(meta: { [key: string]: unknown } | null | undefined): number | undefined {
	const kimchi = meta?.[CAPABILITIES_KEY]
	if (!kimchi || typeof kimchi !== "object") return undefined
	const value = (kimchi as { sourceTimestamp?: unknown }).sourceTimestamp
	if (typeof value !== "string") return undefined
	const ms = Date.parse(value)
	return Number.isFinite(ms) ? ms : undefined
}

export function toV2ToolCallUpdate(update: V1.ToolCallUpdate): V2.ToolCallUpdate {
	const { content, locations, ...rest } = update as V1.ToolCallUpdate & { sessionUpdate?: unknown }
	const { sessionUpdate: _kind, ...fields } = rest as typeof rest & { sessionUpdate?: unknown }
	return {
		...fields,
		...(content !== undefined ? { content: content === null ? null : content.map(toV2ToolCallContent) } : {}),
		...(locations !== undefined ? { locations: locations === null ? null : locations.map(toV2Location) } : {}),
	}
}

function toV2Location(location: V1.ToolCallLocation): V2.ToolCallLocation {
	// v2 lines start at 1; v1 allowed 0.
	if (location.line === 0) {
		const { line: _line, ...rest } = location
		return rest
	}
	return location
}

export function toV2ToolCallContent(content: V1.ToolCallContent): V2.ToolCallContent {
	if (content.type === "diff") return toV2Diff(content)
	return content as V2.ToolCallContent
}

/**
 * v1 `{ path, oldText, newText }` → v2 structured diff. Kimchi's v1 diffs
 * carry whole-file text (see fileChangeToDiffContent), so the git patch has
 * real line numbers. Operation mirrors that adapter: no newText → delete,
 * null oldText → add, both → modify.
 */
export function toV2Diff(diff: V1.Diff & { type: "diff" }): V2.ToolCallContent {
	const newText = (diff as { newText?: string | null }).newText ?? undefined
	const oldText = diff.oldText ?? undefined
	const operation = newText === undefined ? "delete" : oldText === undefined ? "add" : "modify"
	const patch = gitPatch(diff.path, operation, oldText ?? "", newText ?? "")
	const change: V2.DiffChange =
		operation === "add"
			? { operation: "add", path: diff.path, fileType: "text" }
			: operation === "delete"
				? { operation: "delete", path: diff.path, fileType: "text" }
				: { operation: "modify", path: diff.path, fileType: "text" }
	return {
		type: "diff",
		changes: [change],
		...(patch !== undefined ? { patch: { format: "git_patch", text: patch } } : {}),
		...(diff._meta ? { _meta: diff._meta } : {}),
	}
}

/** Git `--patch` text with absolute paths and no a/ b/ prefixes, as v2 requires. Undefined when nothing changed. */
export function gitPatch(
	path: string,
	operation: "add" | "delete" | "modify",
	oldText: string,
	newText: string,
): string | undefined {
	const oldName = operation === "add" ? "/dev/null" : path
	const newName = operation === "delete" ? "/dev/null" : path
	const structured = structuredPatch(oldName, newName, oldText, newText)
	if (structured.hunks.length === 0 && operation === "modify") return undefined
	return formatPatch({
		...structured,
		isGit: true,
		isCreate: operation === "add",
		isDelete: operation === "delete",
	})
}

export function toV2AvailableCommand(command: V1.AvailableCommand): V2.AvailableCommand {
	const { input, ...rest } = command
	return {
		...rest,
		type: "command",
		...(input ? { input: { ...input, type: "text" } } : {}),
	}
}

export function toV2ConfigOption(option: V1.SessionConfigOption): V2.SessionConfigOption {
	const { id, ...rest } = option
	if (option.type === "select") {
		const options = option.options.map((entry) => {
			if ("group" in entry) {
				const { group, ...groupRest } = entry
				return { ...groupRest, groupId: group }
			}
			return entry
		}) as V2.SessionConfigSelectOptions
		return { ...rest, configId: id, options } as V2.SessionConfigOption
	}
	return { ...rest, configId: id } as V2.SessionConfigOption
}

export function toV2AuthMethod(method: V1.AuthMethod): V2.AuthMethod {
	if ("type" in method && method.type === "terminal") {
		const { id, env, ...rest } = method
		return {
			...rest,
			methodId: id,
			type: "terminal",
			...(env ? { env: Object.entries(env).map(([name, value]) => ({ name, value })) } : {}),
		}
	}
	const { id, ...rest } = method as V1.AuthMethodAgent & { type?: string }
	const { type: _type, ...agentRest } = rest
	return { ...agentRest, methodId: id, type: "agent" }
}
