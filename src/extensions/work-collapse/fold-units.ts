import {
	AssistantMessageComponent,
	SkillInvocationMessageComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent"
import { Spacer, type TUI } from "@earendil-works/pi-tui"
import { isUserDecisionTool } from "../../shared/planning/tool-catalog.js"
import { isFailedToolResult, isHiddenToolBlockName, isToolExecutionLike } from "../tool-rendering.js"
import { type FoldMode, type FoldOptions, type FoldPlan, type FoldUnit, planFold } from "./fold-plan.js"
import { messagePartKind, thinkingPartInfo } from "./message-parts.js"

interface ToolState {
	args?: unknown
	isPartial?: unknown
	result?: { isError?: unknown; content?: unknown }
}

/**
 * Upstream gives each tool a reference to the TUI, which follows a mode switch.
 * The field is private there, so a test on the real component guards it.
 */
interface ToolUi {
	ui?: Pick<TUI, "mode">
}

interface AssistantLike {
	lastMessage?: { role?: unknown; stopReason?: unknown; content?: readonly { type?: unknown }[] }
	contentContainer?: { children?: unknown }
	/** Upstream sets it on message start and update, and clears it on message end. */
	isStreaming?: unknown
}

/** Duck-typed so plain objects work in tests. */
function assistantParts(
	child: object,
): { parts: readonly object[]; live: boolean; stopReason?: unknown; hasToolCall: boolean } | undefined {
	const c = child as AssistantLike
	const isAssistant = child instanceof AssistantMessageComponent || c.lastMessage?.role === "assistant"
	if (!isAssistant) return undefined
	const children = c.contentContainer?.children
	return Array.isArray(children)
		? {
				parts: children,
				live: c.isStreaming === true,
				stopReason: c.lastMessage?.stopReason,
				hasToolCall: c.lastMessage?.content?.some((part) => part.type === "toolCall") === true,
			}
		: undefined
}

/**
 * `agentIdle`: no agent run is active. A tool without a result can then never
 * finish (an abort, or a session killed mid-tool and resumed), so it is
 * interrupted, not running.
 */
export function collectFoldUnits(children: readonly object[], agentIdle: boolean): FoldUnit[] {
	const units: FoldUnit[] = []
	for (const child of children) {
		if (child instanceof Spacer) continue
		if (isToolExecutionLike<ToolState>(child)) {
			// Hidden blocks render nothing, so they must not count or split.
			if (isHiddenToolBlockName(child.toolName, child.args)) continue
			if (isUserDecisionTool(child.toolName)) {
				units.push({ kind: "breaker", ref: child, decision: true })
				continue
			}
			const pending = child.isPartial === true
			units.push({
				kind: "tool",
				ref: child,
				key: child.toolCallId,
				running: pending && !agentIdle,
				failed: isFailedToolResult(child.toolName, child.result),
				interrupted: pending && agentIdle,
			})
			continue
		}
		if (child instanceof UserMessageComponent || child instanceof SkillInvocationMessageComponent) {
			units.push({ kind: "breaker", ref: child, turnStart: true })
			continue
		}
		const message = assistantParts(child)
		if (message) {
			let hasText = false
			for (const part of message.parts) {
				const kind = messagePartKind(part)
				if (kind === "spacer") continue
				if (kind === "status") units.push({ kind: "breaker", ref: part })
				else if (kind === "thinking") units.push({ kind, ref: part, live: message.live, ...thinkingPartInfo(part) })
				else {
					hasText = true
					units.push({ kind, ref: part, live: message.live })
				}
			}
			// Error, length, and aborted messages can render text without proving a clean run boundary.
			// A stop with tool calls still runs those tools, so it is not a run end either.
			if (!message.live && message.stopReason === "stop" && hasText && !message.hasToolCall) {
				units.push({ kind: "breaker", ref: child })
			}
			continue
		}
		units.push({ kind: "breaker", ref: child })
	}
	return units
}

// Containers whose tools belong to their own agent run, like the side chat.
// The main session's idle state says nothing about them.
const separateRuns = new WeakSet<object>()

/** Keep the main session's run state and ctrl+o rows away from this container. */
export function markSeparateRun(container: object): void {
	separateRuns.add(container)
}

function isRegularTui(children: readonly object[]): boolean {
	const tool = children.findLast((child) => isToolExecutionLike<ToolState>(child)) as ToolUi | undefined
	return tool?.ui?.mode === "regular"
}

interface CachedPlan {
	children: readonly object[]
	length: number
	mode: FoldMode
	agentIdle: boolean
	quiet: boolean
	plan: FoldPlan
}

// Outlives the one-tick cache: the main chat's `FoldOptions.settledTool`.
let settledTool: string | undefined

// Every component asks for the plan while one frame renders, and a frame
// renders synchronously. So the cache lives for one tick only and can never
// serve a stale plan to the next frame.
let cache: CachedPlan[] = []
let clearScheduled = false
// ctrl+o can fire after the microtask that ended the last frame, so both the
// frame being rendered and the one before it count.
let rowsThisFrame = false
let rowsLastFrame = false

function endFrame(): void {
	cache = []
	clearScheduled = false
	rowsLastFrame = rowsThisFrame
	rowsThisFrame = false
}

/**
 * `agentIdle`: the main session's run state. `quiet`: quiet work is active.
 * A separate-run container ignores both: its run state is not the main
 * session's, so it cannot know when its turn ends.
 */
export function getFoldPlan(
	container: { readonly children: readonly object[] },
	mode: FoldMode,
	isRowOpen: (key: string) => boolean,
	agentIdle: boolean,
	quiet: boolean,
): FoldPlan {
	const { children } = container
	const separate = separateRuns.has(container)
	const idle = agentIdle && !separate
	const quietRows = quiet && !separate
	// The length guards against a child added and rendered in the same tick.
	const hit = cache.find(
		(c) =>
			c.children === children &&
			c.length === children.length &&
			c.mode === mode &&
			c.agentIdle === idle &&
			c.quiet === quietRows,
	)
	if (hit) return hit.plan
	const options: FoldOptions = {
		quiet: quietRows,
		turnActive: !idle && !separate,
		settledTool,
		regularTui: isRegularTui(children),
	}
	const plan = planFold(collectFoldUnits(children, idle), mode, isRowOpen, options)
	cache.push({ children, length: children.length, mode, agentIdle: idle, quiet: quietRows, plan })
	if (idle) settledTool = plan.segments.at(-1)?.tools.at(-1)?.key
	if (plan.hasCurrentTurnRow && !separate) rowsThisFrame = true
	if (!clearScheduled) {
		clearScheduled = true
		queueMicrotask(endFrame)
	}
	return plan
}

/** True when the main chat's current turn had a row in the last frame. Read by ctrl+o. */
export function lastFrameHadCurrentTurnRow(): boolean {
	return rowsThisFrame || rowsLastFrame
}

export function resetFoldPlanCache(): void {
	cache = []
	settledTool = undefined
	rowsThisFrame = false
	rowsLastFrame = false
}

/** Drop cached plans after a row-state change, so the next render sees it. */
export function invalidateFoldPlans(): void {
	cache = []
}
