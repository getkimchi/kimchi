// Shared probes for the ACP continuation-nudge tests: what the client saw
// streamed, and which hidden nudges reached the provider.

import type { ContentChunk } from "@agentclientprotocol/sdk/unstable"
import type { AcpFixture } from "./acp-fixture.js"

// Distinctive phrases of the nudge texts in
// src/extensions/orchestration/continuation-nudge.ts and prompt-enrichment.
const CONTINUATION_NUDGE_PHRASE = "You ended your turn without calling a tool" // CONTINUATION_NUDGE_TEXT
const SECOND_NUDGE_PHRASE = "MUST call the required tool immediately" // SECOND_NUDGE_TEXT
const EMPTY_TURN_NUDGE_PHRASE = "If you have finished, please summarize the result for the user" // EMPTY_TURN_NUDGE_TEXT

/** Text the client received as agent_message_chunk updates, in order. */
export function agentMessageTexts(fixture: AcpFixture, sessionId: string): string[] {
	return fixture.client.sessionUpdates
		.filter((u) => u.sessionId === sessionId && u.update.sessionUpdate === "agent_message_chunk")
		.map((u) => ((u.update as ContentChunk).content as { type: "text"; text: string }).text)
}

/** Serialized bodies of the chat-completion requests the fake provider served. */
export function chatCompletionBodies(fixture: AcpFixture): string[] {
	return fixture.fake.requests
		.filter((request) => request.method === "POST" && request.url.startsWith("/openai/v1/chat/completions"))
		.map((request) => JSON.stringify(request.body ?? ""))
}

/** Which hidden nudges appear in any of the given provider request bodies. */
export function sentNudges(bodies: string[]): { continuation: boolean; second: boolean; emptyTurn: boolean } {
	const sent = (phrase: string) => bodies.some((body) => body.includes(phrase))
	return {
		continuation: sent(CONTINUATION_NUDGE_PHRASE),
		second: sent(SECOND_NUDGE_PHRASE),
		emptyTurn: sent(EMPTY_TURN_NUDGE_PHRASE),
	}
}
