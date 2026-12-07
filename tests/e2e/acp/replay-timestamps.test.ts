import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { AcpFixture } from "./support/acp-fixture.js"
import { startAcpFixture } from "./support/acp-fixture.js"

function encodeCwdDir(cwd: string): string {
	return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
}

function writeSessionFile(homeDir: string, sessionId: string, cwd: string, entries: unknown[]): void {
	const sessionDir = join(homeDir, ".config", "kimchi", "harness", "sessions", encodeCwdDir(cwd))
	mkdirSync(sessionDir, { recursive: true })
	const lines = entries.map((entry) => JSON.stringify(entry)).join("\n")
	writeFileSync(join(sessionDir, `2026-10-14T00-00-00.000Z_${sessionId}.jsonl`), `${lines}\n`)
}

const envelope = (sessionId: string, cwd: string) => ({
	type: "session",
	version: 3,
	id: sessionId,
	timestamp: "2026-10-14T00:00:00Z",
	cwd,
})

describe("ACP integration — replay source timestamps", () => {
	let fixture: AcpFixture

	afterEach(async () => {
		await fixture?.stop()
	})

	it("replays sourced message and result times without changing tool rawOutput", async () => {
		fixture = await startAcpFixture({ artifactName: "acp-replay-source-timestamps", responses: [] })
		const sessionId = "replay-source-timestamps"
		const cwd = fixture.workDir
		writeSessionFile(fixture.homeDir, sessionId, cwd, [
			envelope(sessionId, cwd),
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2030-01-01T00:00:00Z",
				message: { role: "user", content: "historic question", timestamp: 1_704_067_200_000 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2030-01-01T00:00:01Z",
				message: {
					role: "assistant",
					provider: "kimchi-dev",
					model: "auto",
					responseModel: "glm-5.3",
					timestamp: 1_704_067_200_123,
					content: [
						{ type: "thinking", thinking: "historic reasoning" },
						{ type: "text", text: "historic answer" },
						{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "/tmp/history.txt" } },
					],
				},
			},
			{
				type: "message",
				id: "r1",
				parentId: "a1",
				timestamp: "2030-01-01T00:00:02Z",
				message: {
					role: "toolResult",
					toolCallId: "tool-1",
					toolName: "read",
					content: [{ type: "text", text: "historic file" }],
					details: { size: 13 },
					isError: false,
					timestamp: 1_704_067_200_456,
				},
			},
		])

		await fixture.conn.request("session/load", { sessionId, cwd, mcpServers: [] })
		const updates = fixture.client.sessionUpdates.filter((notification) => notification.sessionId === sessionId)
		const user = updates.find((notification) => notification.update.sessionUpdate === "user_message_chunk")
		const answer = updates.find((notification) => notification.update.sessionUpdate === "agent_message_chunk")
		const thought = updates.find((notification) => notification.update.sessionUpdate === "agent_thought_chunk")
		const result = updates.find((notification) => notification.update.sessionUpdate === "tool_call_update")

		expect(user?.update._meta).toEqual({
			"kimchi.dev": { sourceTimestamp: "2024-01-01T00:00:00.000Z" },
		})
		expect(answer?.update._meta).toEqual({
			"kimchi.dev": {
				modelId: "kimchi-dev/glm-5.3",
				requestedModelId: "kimchi-dev/auto",
				sourceTimestamp: "2024-01-01T00:00:00.123Z",
			},
		})
		expect(thought?.update._meta).toEqual({
			"kimchi.dev": {
				modelId: "kimchi-dev/glm-5.3",
				requestedModelId: "kimchi-dev/auto",
			},
		})
		expect(result?.update).toMatchObject({ status: "completed" })
		expect(result?.update._meta).toEqual({
			piToolCallId: "tool-1",
			"kimchi.dev": { resultCreatedAt: "2024-01-01T00:00:00.456Z" },
		})
		expect(result?.update.rawOutput).toEqual({
			content: [{ type: "text", text: "historic file" }],
			details: { size: 13 },
			isError: false,
			toolName: "read",
		})
		expect(result?.update.rawOutput).not.toHaveProperty("resultCreatedAtMs")
	})

	it("omits metadata for missing and invalid source times", async () => {
		fixture = await startAcpFixture({ artifactName: "acp-replay-invalid-timestamps", responses: [] })
		const sessionId = "replay-invalid-timestamps"
		const cwd = fixture.workDir
		writeSessionFile(fixture.homeDir, sessionId, cwd, [
			envelope(sessionId, cwd),
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2030-01-01T00:00:00Z",
				message: { role: "user", content: "timeless question" },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2030-01-01T00:00:01Z",
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "claude",
					timestamp: "not-a-time",
					content: [
						{ type: "text", text: "timeless answer" },
						{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "/tmp/history.txt" } },
					],
				},
			},
			{
				type: "message",
				id: "r1",
				parentId: "a1",
				timestamp: "2030-01-01T00:00:02Z",
				message: {
					role: "toolResult",
					toolCallId: "tool-1",
					toolName: "read",
					content: [{ type: "text", text: "timeless file" }],
					isError: true,
					timestamp: 8_640_000_000_000_001,
				},
			},
		])

		await fixture.conn.request("session/load", { sessionId, cwd, mcpServers: [] })
		const updates = fixture.client.sessionUpdates.filter((notification) => notification.sessionId === sessionId)
		expect(
			updates.find((notification) => notification.update.sessionUpdate === "user_message_chunk")?.update._meta,
		).toBeUndefined()
		expect(
			updates.find((notification) => notification.update.sessionUpdate === "agent_message_chunk")?.update._meta,
		).toEqual({
			"kimchi.dev": { modelId: "anthropic/claude", requestedModelId: "anthropic/claude" },
		})
		const result = updates.find((notification) => notification.update.sessionUpdate === "tool_call_update")
		expect(result?.update._meta).toEqual({ piToolCallId: "tool-1" })
		expect(result?.update.rawOutput).not.toHaveProperty("resultCreatedAtMs")
	})

	it("preserves split-message times and associates repeated tool ids with results FIFO", async () => {
		fixture = await startAcpFixture({ artifactName: "acp-replay-repeated-tool-ids", responses: [] })
		const sessionId = "replay-repeated-tool-ids"
		const cwd = fixture.workDir
		writeSessionFile(fixture.homeDir, sessionId, cwd, [
			envelope(sessionId, cwd),
			{
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "2030-01-01T00:00:01Z",
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "claude",
					timestamp: 1_704_067_200_123,
					content: [
						{ type: "text", text: "before" },
						{ type: "toolCall", id: "reused-tool-id", name: "read", arguments: { path: "first" } },
						{ type: "text", text: "between" },
						{ type: "toolCall", id: "reused-tool-id", name: "read", arguments: { path: "second" } },
						{ type: "text", text: "after" },
					],
				},
			},
			{
				type: "message",
				id: "r1",
				parentId: "a1",
				timestamp: "2030-01-01T00:00:02Z",
				message: {
					role: "toolResult",
					toolCallId: "reused-tool-id",
					toolName: "read",
					content: [{ type: "text", text: "first-result" }],
					isError: false,
					timestamp: 1_704_067_200_456,
				},
			},
			{
				type: "message",
				id: "r2",
				parentId: "r1",
				timestamp: "2030-01-01T00:00:03Z",
				message: {
					role: "toolResult",
					toolCallId: "reused-tool-id",
					toolName: "read",
					content: [{ type: "text", text: "second-result" }],
					isError: true,
					timestamp: 1_704_067_300_789,
				},
			},
		])

		await fixture.conn.request("session/load", { sessionId, cwd, mcpServers: [] })
		const updates = fixture.client.sessionUpdates.filter((notification) => notification.sessionId === sessionId)
		const chunks = updates.filter((notification) => notification.update.sessionUpdate === "agent_message_chunk")
		expect(chunks.map((notification) => notification.update.content)).toEqual([
			{ type: "text", text: "before" },
			{ type: "text", text: "between" },
			{ type: "text", text: "after" },
		])
		expect(chunks.map((notification) => notification.update._meta?.["kimchi.dev"]?.sourceTimestamp)).toEqual([
			"2024-01-01T00:00:00.123Z",
			"2024-01-01T00:00:00.123Z",
			"2024-01-01T00:00:00.123Z",
		])

		const results = updates.filter((notification) => notification.update.sessionUpdate === "tool_call_update")
		expect(results).toHaveLength(2)
		expect(
			results.map((notification) => ({
				status: notification.update.status,
				piToolCallId: notification.update._meta?.piToolCallId,
				resultCreatedAt: notification.update._meta?.["kimchi.dev"]?.resultCreatedAt,
				text: notification.update.rawOutput?.content?.[0]?.text,
			})),
		).toEqual([
			{
				status: "completed",
				piToolCallId: "reused-tool-id",
				resultCreatedAt: "2024-01-01T00:00:00.456Z",
				text: "first-result",
			},
			{
				status: "failed",
				piToolCallId: "reused-tool-id",
				resultCreatedAt: "2024-01-01T00:01:40.789Z",
				text: "second-result",
			},
		])
	})
})
