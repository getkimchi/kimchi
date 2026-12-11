import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent"
import { bufferUserSourceEcho } from "./live-source-buffers.js"
import type { SessionRecord } from "./session-record.js"
import { reconcileQueue, takeSteerEchoOriginal } from "./steering.js"
import type { SubagentRoute } from "./subagent-registry.js"
import { subagentQueuePromptMessages } from "./subagents.js"

type QueueEvent = Extract<AgentSessionEvent, { type: "queue_update" }>

/** Queue removal precedes Pi's source user message, so retain raw source text while showing the client submission. */
export function projectRootQueue(sessionId: string, entry: SessionRecord, event: QueueEvent): void {
	if (!entry.previousQueue) entry.previousQueue = { steering: [], followUp: [] }
	const steering = reconcileQueue(entry.previousQueue.steering, event.steering)
	const followUp = reconcileQueue(entry.previousQueue.followUp, event.followUp)
	entry.previousQueue = { steering: steering.previousQueue, followUp: followUp.previousQueue }
	for (const update of steering.sessionUpdates) {
		if (update.sessionUpdate !== "user_message_chunk" || update.content.type !== "text") continue
		const sourceText = update.content.text
		update.content = {
			...update.content,
			text: takeSteerEchoOriginal(entry.steerEchoRewrites, sourceText),
		}
		bufferUserSourceEcho(entry, sourceText, [{ sessionId, update }])
	}
	for (const update of followUp.sessionUpdates) {
		if (update.sessionUpdate !== "user_message_chunk" || update.content.type !== "text") continue
		bufferUserSourceEcho(entry, update.content.text, [{ sessionId, update }])
	}
}

/** Orchestrator queue consumption is an inter-session message, not a human-user echo. */
export function projectSubagentQueue(route: SubagentRoute<SessionRecord>, event: QueueEvent): void {
	const entry = route.record
	if (!entry.previousQueue) entry.previousQueue = { steering: [], followUp: [] }
	const steering = reconcileQueue(entry.previousQueue.steering, event.steering)
	const followUp = reconcileQueue(entry.previousQueue.followUp, event.followUp)
	entry.previousQueue = { steering: steering.previousQueue, followUp: followUp.previousQueue }
	for (const update of steering.sessionUpdates) {
		if (update.sessionUpdate !== "user_message_chunk" || update.content.type !== "text") continue
		const sourceText = update.content.text
		const prompt = takeSteerEchoOriginal(entry.steerEchoRewrites, sourceText)
		const event = { sessionId: entry.session.sessionId, prompt }
		bufferUserSourceEcho(entry, sourceText, subagentQueuePromptMessages(route.parentSessionId, event))
	}
	for (const update of followUp.sessionUpdates) {
		if (update.sessionUpdate !== "user_message_chunk" || update.content.type !== "text") continue
		const sourceText = update.content.text
		const event = { sessionId: entry.session.sessionId, prompt: sourceText }
		bufferUserSourceEcho(entry, sourceText, subagentQueuePromptMessages(route.parentSessionId, event))
	}
}
