/**
 * Regression test: consecutive assistant messages with thinking blocks.
 *
 * Anthropic merges consecutive assistant messages into one logical turn and
 * verifies the merged thinking blocks against the original responses — a
 * sequence that never existed, so the request fails with 400 "blocks in the
 * latest assistant message cannot be modified". The harness can produce such
 * a run: reminder-driven micro-turns with no user message between them. The
 * serializer must keep thinking blocks only on the last assistant of every
 * run; system messages between them do not break a run.
 *
 * The serializer under test is the REAL anthropic-messages conversion from
 * pi-ai, captured through a stub fetch — the same technique as
 * anthropic-prefix-cache.test.ts.
 */

import type { Message, Model } from "@earendil-works/pi-ai"
import { stream } from "@earendil-works/pi-ai/api/anthropic-messages"
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript"
import type { ContextEvent } from "@earendil-works/pi-coding-agent"
import { convertToLlm } from "@earendil-works/pi-coding-agent"
import { describe, expect, it } from "vitest"

type AgentMessage = ContextEvent["messages"][number]

function userMessage(text: string): AgentMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as unknown as AgentMessage
}

function thinkingBlock(n: string) {
	return { type: "thinking", thinking: `reasoning ${n}`, thinkingSignature: `sig-${n}` }
}

function assistantStopTurn(text: string, n: string): AgentMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: "kimchi-dev/anthropic",
		model: "claude-opus-5-5",
		content: [thinkingBlock(n), { type: "text", text }],
		stopReason: "stop",
		timestamp: 2,
	} as unknown as AgentMessage
}

function assistantToolTurn(n: string, providerThinkingLevel?: string): AgentMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: "kimchi-dev/anthropic",
		model: "claude-opus-5-5",
		content: [thinkingBlock(n), { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "true" } }],
		stopReason: "toolUse",
		providerThinkingLevel,
		timestamp: 3,
	} as unknown as AgentMessage
}

function toolResult(): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "ok" }],
		timestamp: 4,
	} as unknown as AgentMessage
}

function systemMessage(text: string): AgentMessage {
	return { role: "system", content: [{ type: "text", text }], timestamp: 6 } as unknown as AgentMessage
}

const model = {
	id: "claude-opus-5-5",
	name: "claude-opus-5-5",
	api: "anthropic-messages",
	provider: "kimchi-dev/anthropic",
	baseUrl: "http://localhost:9", // intercepted by the capture fetch below
	maxTokens: 128000,
	input: ["text"],
	output: ["text"],
	reasoning: false,
} as unknown as Model<"anthropic-messages">

interface WireMessage {
	role?: string
	content?: Array<Record<string, unknown>>
}

async function captureMessages(
	messages: AgentMessage[],
	modelOverride: Model<"anthropic-messages"> = model,
): Promise<WireMessage[]> {
	let capturedBody: string | undefined
	const captureFetch = async (_url: unknown, init: unknown) => {
		capturedBody = String((init as { body?: unknown })?.body ?? "")
		return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "captured" } }), {
			status: 500,
			headers: { "content-type": "application/json" },
		})
	}
	try {
		const s = stream(
			modelOverride,
			normalizeContext({
				systemPrompt: "You are a serializer test.",
				tools: [],
				messages: convertToLlm(messages) as Message[],
			}),
			{ apiKey: "replay-key", fetch: captureFetch as unknown as typeof fetch },
		)
		for await (const ev of s) {
			if (ev?.type === "error") break
		}
	} catch {
		// The stub fetch always fails after the body was captured — expected.
	}
	expect(capturedBody, "request body was captured").toBeTruthy()
	return (JSON.parse(capturedBody as string) as { messages: WireMessage[] }).messages
}

function thinkingBlocks(message: WireMessage | undefined): number {
	return (message?.content ?? []).filter((block) => block.type === "thinking" || block.type === "redacted_thinking")
		.length
}

describe("anthropic serializer: consecutive assistant turns with thinking", () => {
	it("should keep thinking blocks only on the last assistant of a run", async () => {
		const messages = await captureMessages([
			userMessage("hi"),
			assistantStopTurn("one", "1"),
			assistantStopTurn("two", "2"),
			assistantToolTurn("3"),
			toolResult(),
		])
		const assistants = messages.filter((m) => m.role === "assistant")
		expect(assistants, "all three turns stay in the request").toHaveLength(3)
		for (const earlier of assistants.slice(0, -1)) {
			expect(thinkingBlocks(earlier), "an earlier turn of the run loses its thinking").toBe(0)
		}
		expect(thinkingBlocks(assistants.at(-1)), "the last turn of the run keeps its thinking").toBe(1)
		// The tool call and its result pair up.
		const tail = assistants.at(-1)?.content ?? []
		expect(tail.some((block) => block.type === "tool_use")).toBe(true)
		const result = messages.at(-1)?.content ?? []
		expect(result.some((block) => block.type === "tool_result")).toBe(true)
	})

	it("should drop an assistant turn that was only thinking", async () => {
		const messages = await captureMessages([
			userMessage("hi"),
			{
				role: "assistant",
				api: "anthropic-messages",
				provider: "kimchi-dev/anthropic",
				model: "claude-opus-5-5",
				content: [thinkingBlock("only")],
				stopReason: "stop",
				timestamp: 5,
			} as unknown as AgentMessage,
			assistantToolTurn("1"),
			toolResult(),
		])
		const assistants = messages.filter((m) => m.role === "assistant")
		expect(assistants, "the thinking-only turn is dropped from the request").toHaveLength(1)
		expect(thinkingBlocks(assistants[0]), "the remaining turn keeps its thinking").toBe(1)
	})

	it("should keep thinking blocks when assistant turns alternate with user turns", async () => {
		const messages = await captureMessages([userMessage("hi"), assistantToolTurn("1"), toolResult()])
		const assistants = messages.filter((m) => m.role === "assistant")
		expect(assistants).toHaveLength(1)
		expect(thinkingBlocks(assistants[0]), "a lone tool turn keeps its thinking").toBe(1)
	})

	it("should strip thinking from an earlier assistant separated only by a system message", async () => {
		const midSystemModel = {
			...model,
			compat: { supportsMidConvoSystemMessages: true },
		} as unknown as Model<"anthropic-messages">
		const messages = await captureMessages(
			[
				userMessage("hi"),
				assistantStopTurn("one", "1"),
				systemMessage("a turn-driving reminder"),
				assistantToolTurn("2"),
				toolResult(),
			],
			midSystemModel,
		)
		const assistants = messages.filter((m) => m.role === "assistant")
		expect(assistants, "both turns stay in the request").toHaveLength(2)
		expect(thinkingBlocks(assistants[0]), "the system message does not break the run").toBe(0)
		expect(thinkingBlocks(assistants[1]), "the last turn of the run keeps its thinking").toBe(1)
		expect(
			messages.some((m) => m.role === "system" && (m.content ?? []).length > 0),
			"the transcript system message is preserved",
		).toBe(true)
	})

	it("should place effort markers on the surviving turns after a drop", async () => {
		const effortModel = {
			...model,
			compat: { supportsMidConvoEffort: true },
		} as unknown as Model<"anthropic-messages">
		const thinkingOnlyTurn = {
			role: "assistant",
			api: "anthropic-messages",
			provider: "kimchi-dev/anthropic",
			model: "claude-opus-5-5",
			content: [thinkingBlock("only")],
			providerThinkingLevel: "high",
			stopReason: "stop",
			timestamp: 7,
		} as unknown as AgentMessage
		const messages = await captureMessages(
			[userMessage("hi"), thinkingOnlyTurn, assistantToolTurn("1", "high"), toolResult()],
			effortModel,
		)
		const assistants = messages.filter((m) => m.role === "assistant")
		expect(assistants, "the thinking-only turn is dropped").toHaveLength(1)
		expect(thinkingBlocks(assistants[0]), "the surviving turn keeps its thinking").toBe(1)
		const markers = messages.filter((m) => m.role === "system" && (m.content ?? []).length === 0)
		expect(markers, "one marker before the surviving turn, one at the end").toHaveLength(2)
		const assistantIndex = messages.indexOf(assistants[0])
		expect(
			messages[assistantIndex - 1]?.role === "system" && (messages[assistantIndex - 1]?.content ?? []).length === 0,
			"the marker sits directly before the surviving assistant turn",
		).toBe(true)
	})
})
