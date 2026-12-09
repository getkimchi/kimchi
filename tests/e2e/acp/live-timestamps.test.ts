// ACP integration — live Pi source timestamps.
//
// Unlike replay-timestamps.test.ts, these scenarios persist their source
// messages through a real session/prompt turn before reading the JSONL. Wire
// values are therefore compared with the actual source request/result times,
// never with fixture-controlled or wall-clock timestamps.

import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type * as acp from "@agentclientprotocol/sdk/unstable"
import { afterEach, describe, expect, it } from "vitest"
import { type AcpFixture, STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt, waitFor } from "./support/scenarios.js"

interface StoredMessage {
	role?: string
	timestamp?: unknown
	toolCallId?: string
	toolName?: string
	content?: unknown
	details?: unknown
	isError?: boolean
}

interface StoredEntry {
	type?: string
	id?: string
	message?: StoredMessage
}

type AgentMessageChunk = Extract<acp.SessionUpdate, { sessionUpdate: "agent_message_chunk" }>

function readSessionMessages(fixture: AcpFixture, sessionId: string): StoredMessage[] {
	const sessionsDir = join(fixture.homeDir, ".config", "kimchi", "harness", "sessions")
	const file = readdirSync(sessionsDir, { recursive: true })
		.map((entry) => join(sessionsDir, entry.toString()))
		.find((candidate) => {
			if (!candidate.endsWith(".jsonl")) return false
			const header = JSON.parse(readFileSync(candidate, "utf8").split("\n", 1)[0] ?? "{}") as StoredEntry
			return header.id === sessionId
		})
	if (!file) throw new Error(`Missing persisted session JSONL for ${sessionId}`)
	return readFileSync(file, "utf8")
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line) as StoredEntry)
		.flatMap((entry) => (entry.type === "message" && entry.message ? [entry.message] : []))
}

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {}
}

function messageText(message: StoredMessage): string {
	if (typeof message.content === "string") return message.content
	if (!Array.isArray(message.content)) return ""
	return message.content
		.map((part) => {
			const record = asRecord(part)
			return record.type === "text" && typeof record.text === "string" ? record.text : ""
		})
		.join("")
}

function hasToolCall(message: StoredMessage, toolCallId: string): boolean {
	return (
		Array.isArray(message.content) &&
		message.content.some((part) => {
			const record = asRecord(part)
			return record.type === "toolCall" && record.id === toolCallId
		})
	)
}

function requiredMessage(
	messages: StoredMessage[],
	predicate: (message: StoredMessage) => boolean,
	description: string,
): StoredMessage {
	const message = messages.find(predicate)
	if (!message) throw new Error(`Missing persisted ${description}`)
	return message
}

function sourceIso(message: StoredMessage): string {
	if (typeof message.timestamp !== "number" && typeof message.timestamp !== "string") {
		throw new Error(`Persisted ${message.role ?? "unknown"} message has no source timestamp`)
	}
	const date = new Date(message.timestamp)
	if (!Number.isFinite(date.getTime())) throw new Error(`Persisted source timestamp is invalid: ${message.timestamp}`)
	return date.toISOString()
}

function isAcpWarning(update: AgentMessageChunk): boolean {
	return update.content.type === "text" && update.content.text.startsWith("[ACP]")
}

function agentChunks(fixture: AcpFixture, sessionId: string): AgentMessageChunk[] {
	return fixture.client.sessionUpdates
		.filter(
			(notification): notification is { sessionId: string; update: AgentMessageChunk } =>
				notification.sessionId === sessionId && notification.update.sessionUpdate === "agent_message_chunk",
		)
		.map((notification) => notification.update)
		.filter((update) => !isAcpWarning(update))
}

function expectChunksUseOwnAssistantSources(
	fixture: AcpFixture,
	sessionId: string,
	messages: StoredMessage[],
	scriptedResponses: string[][],
): void {
	const chunks = agentChunks(fixture, sessionId)
	expect(chunks.map((chunk) => (chunk.content.type === "text" ? chunk.content.text : ""))).toEqual(
		scriptedResponses.flat(),
	)
	const sourceMessages = scriptedResponses.map((response) =>
		requiredMessage(
			messages,
			(message) => message.role === "assistant" && messageText(message) === response.join(""),
			`assistant response ${JSON.stringify(response.join(""))}`,
		),
	)
	const expectedTimestamps = sourceMessages.flatMap((message, index) =>
		scriptedResponses[index].map(() => sourceIso(message)),
	)
	expect(chunks.map((chunk) => chunk._meta?.["kimchi.dev"]?.sourceTimestamp)).toEqual(expectedTimestamps)
}

function expectTerminalResultUsesOwnSource(
	fixture: AcpFixture,
	sessionId: string,
	messages: StoredMessage[],
	piToolCallId: string,
	expectedRawOutput: (sourceResult: StoredMessage) => Record<string, unknown>,
): void {
	const updates = fixture.client.sessionUpdates.filter(
		(notification) =>
			notification.sessionId === sessionId &&
			notification.update.sessionUpdate === "tool_call_update" &&
			notification.update._meta?.piToolCallId === piToolCallId,
	)
	const terminal = updates.filter(
		(notification) =>
			notification.update.sessionUpdate === "tool_call_update" &&
			(notification.update.status === "completed" || notification.update.status === "failed"),
	)
	expect(terminal, "exactly one terminal update for the top-level tool execution").toHaveLength(1)
	const update = terminal[0]?.update
	if (update?.sessionUpdate !== "tool_call_update") throw new Error("Missing terminal tool update")
	const sourceResult = requiredMessage(
		messages,
		(message) => message.role === "toolResult" && message.toolCallId === piToolCallId,
		`tool result ${piToolCallId}`,
	)
	expect(update.status).toBe(sourceResult.isError === true ? "failed" : "completed")
	expect(update._meta).toEqual({ piToolCallId })
	const timestampPatches = updates.filter(
		(notification) => notification.update._meta?.["kimchi.dev"]?.resultCreatedAt !== undefined,
	)
	expect(timestampPatches).toHaveLength(1)
	expect(timestampPatches[0]?.update).toEqual({
		sessionUpdate: "tool_call_update",
		toolCallId: update.toolCallId,
		_meta: { piToolCallId, "kimchi.dev": { resultCreatedAt: sourceIso(sourceResult) } },
	})
	expect(updates.indexOf(terminal[0] as (typeof updates)[number])).toBeLessThan(
		updates.indexOf(timestampPatches[0] as (typeof updates)[number]),
	)

	// Live rawOutput is the execution result, not replay's persisted
	// ToolResultMessage projection. Each scenario supplies its exact tool shape;
	// source bookkeeping stays in _meta rather than leaking into rawOutput.
	expect(update.rawOutput).toEqual(expectedRawOutput(sourceResult))
	expect(update.rawOutput).not.toHaveProperty("timestamp")
	expect(update.rawOutput).not.toHaveProperty("toolCallId")
	expect(update.rawOutput).not.toHaveProperty("resultCreatedAtMs")

	for (const notification of updates) {
		if (notification.update.sessionUpdate !== "tool_call_update") continue
		if (terminal.includes(notification) || timestampPatches.includes(notification)) continue
		expect(notification.update._meta?.["kimchi.dev"]?.resultCreatedAt).toBeUndefined()
	}
}

describe("ACP integration — live source timestamps", () => {
	let fixture: AcpFixture

	afterEach(async () => {
		await fixture?.stop()
	})

	it(
		"timestamps every assistant delta and pairs one terminal bash result with its persisted source",
		async () => {
			const sourceToolCallId = "live-source-bash"
			const firstDeltas = ["Live ", "source ", "timestamps."]
			const finalDeltas = ["Finished."]
			fixture = await startAcpFixture({
				artifactName: "acp-live-source-timestamps",
				responses: [
					{
						thinking: ["Check the source."],
						stream: firstDeltas,
						toolCalls: [
							{
								id: sourceToolCallId,
								function: { name: "bash", arguments: JSON.stringify({ command: "echo live-source-result" }) },
							},
						],
					},
					{ stream: finalDeltas },
				],
			})
			const sessionId = await newSession(fixture, fixture.workDir)
			const result = await prompt(fixture, sessionId, "Run the live timestamp check")
			expect(result.stopReason).toBe("end_turn")

			const messages = readSessionMessages(fixture, sessionId)
			requiredMessage(
				messages,
				(message) => message.role === "assistant" && hasToolCall(message, sourceToolCallId),
				`assistant tool call ${sourceToolCallId}`,
			)
			expectChunksUseOwnAssistantSources(fixture, sessionId, messages, [firstDeltas, finalDeltas])
			expectTerminalResultUsesOwnSource(fixture, sessionId, messages, sourceToolCallId, (sourceResult) => ({
				content: sourceResult.content,
				details: sourceResult.details,
			}))

			const thoughtChunks = fixture.client.sessionUpdates.filter(
				(notification) =>
					notification.sessionId === sessionId && notification.update.sessionUpdate === "agent_thought_chunk",
			)
			expect(thoughtChunks.length).toBeGreaterThan(0)
			for (const notification of thoughtChunks) {
				expect(notification.update._meta?.["kimchi.dev"]?.sourceTimestamp).toBeUndefined()
			}
		},
		STARTUP_TIMEOUT_MS,
	)

	it(
		"timestamps an injected steering echo from its own persisted user message",
		async () => {
			const initialPrompt = "Hold the response for a queued steering check."
			const steeringText = "Use the queued steering source timestamp."
			let releaseResponse!: () => void
			const responseGate = new Promise<void>((resolve) => {
				releaseResponse = resolve
			})
			fixture = await startAcpFixture({
				artifactName: "acp-live-queued-user-source-timestamp",
				responses: [
					{
						match: (request) => {
							const body = JSON.stringify(request.body ?? {})
							return body.includes(initialPrompt) && body.includes('"tools"')
						},
						holdUntil: responseGate,
						stream: ["Working."],
						toolCalls: [{ function: { name: "bash", arguments: JSON.stringify({ command: "echo steering-source" }) } }],
					},
					{ stream: ["Done."] },
				],
			})
			const sessionId = await newSession(fixture, fixture.workDir)
			const promptPromise = fixture.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: initialPrompt }],
			})
			await waitFor(
				() =>
					fixture.fake.requests.some((request) => {
						const body = JSON.stringify(request.body ?? {})
						return body.includes(initialPrompt) && body.includes('"tools"')
					}),
				(arrived) => arrived,
			)

			let steeringResult: unknown
			try {
				steeringResult = await fixture.conn.request("_kimchi.dev/steering", {
					sessionId,
					prompt: steeringText,
				})
			} finally {
				releaseResponse()
			}
			expect(steeringResult).toMatchObject({ status: "injected" })
			expect((await promptPromise).stopReason).toBe("end_turn")

			const messages = readSessionMessages(fixture, sessionId)
			const sourceUser = requiredMessage(
				messages,
				(message) => message.role === "user" && messageText(message) === steeringText,
				`steering user message ${JSON.stringify(steeringText)}`,
			)
			const echoes = fixture.client.sessionUpdates.filter(
				(notification) =>
					notification.sessionId === sessionId && notification.update.sessionUpdate === "user_message_chunk",
			)
			expect(echoes).toHaveLength(1)
			const echo = echoes[0]?.update
			if (echo?.sessionUpdate !== "user_message_chunk") throw new Error("Missing steering echo")
			expect(echo.content).toEqual({ type: "text", text: steeringText })
			expect(echo._meta).toEqual({ "kimchi.dev": { sourceTimestamp: sourceIso(sourceUser) } })
		},
		STARTUP_TIMEOUT_MS * 2,
	)

	it(
		"uses native-child assistant and result sources instead of parent timestamps",
		async () => {
			const parentRequest = "Delegate the live timestamp investigation."
			const childTask = "Read live-child-source.txt and report its contents."
			const childSource = "native-child-source"
			const childFinal = "Native child finished."
			const parentToolCallId = "live-parent-agent"
			const childToolCallId = "live-child-read"
			const parentFirstDeltas = ["Parent ", "delegating."]
			const parentFinalDeltas = ["Parent received the child."]
			const childFirstDeltas = ["Child ", "source ", "reply."]
			const childFinalDeltas = [childFinal]

			fixture = await startAcpFixture({
				artifactName: "acp-live-native-child-source-timestamps",
				clientCapabilities: { subagents: {} },
				responses: [
					{
						match: (request) => JSON.stringify(request.body ?? {}).includes(parentRequest),
						stream: parentFirstDeltas,
						toolCalls: [
							{
								id: parentToolCallId,
								function: {
									name: "Agent",
									arguments: JSON.stringify({
										prompt: childTask,
										description: "Live child timestamps",
										subagent_type: "general-purpose",
									}),
								},
							},
						],
					},
					{
						forSubagent: true,
						match: (request) => JSON.stringify(request.body ?? {}).includes(childTask),
						stream: childFirstDeltas,
						toolCalls: [
							{
								id: childToolCallId,
								function: { name: "read", arguments: JSON.stringify({ path: "live-child-source.txt" }) },
							},
						],
					},
					{ forSubagent: true, stream: childFinalDeltas },
					{
						match: (request) => JSON.stringify(request.body ?? {}).includes(childFinal),
						stream: parentFinalDeltas,
					},
				],
			})
			writeFileSync(join(fixture.workDir, "live-child-source.txt"), childSource, "utf8")
			const parentId = await newSession(fixture, fixture.workDir)
			const result = await prompt(fixture, parentId, parentRequest)
			expect(result.stopReason).toBe("end_turn")

			const announcement = fixture.client.sessionUpdates.find(
				(notification) => notification.update.sessionUpdate === "subagent_update",
			)
			if (announcement?.update.sessionUpdate !== "subagent_update") throw new Error("Missing native child announcement")
			const childId = announcement.update.sessionId
			const parentMessages = readSessionMessages(fixture, parentId)
			const childMessages = readSessionMessages(fixture, childId)

			expectChunksUseOwnAssistantSources(fixture, parentId, parentMessages, [parentFirstDeltas, parentFinalDeltas])
			expectChunksUseOwnAssistantSources(fixture, childId, childMessages, [childFirstDeltas, childFinalDeltas])
			expectTerminalResultUsesOwnSource(fixture, childId, childMessages, childToolCallId, (sourceResult) => ({
				content: sourceResult.content,
				structuredContent: childSource,
			}))

			const childUpdates = fixture.client.sessionUpdates.filter(
				(notification) =>
					notification.sessionId === childId && notification.update.sessionUpdate === "tool_call_update",
			)
			for (const notification of childUpdates) {
				expect(notification.update._meta?.["kimchi.dev"]?.sourceTimestamp).toBeUndefined()
			}
		},
		STARTUP_TIMEOUT_MS * 3,
	)
})
