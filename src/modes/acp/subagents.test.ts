import type { ClientCapabilities, SessionNotification } from "@agentclientprotocol/sdk/unstable"
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent"
import { afterEach, describe, expect, it, vi } from "vitest"
import { asSession } from "./__mocks__/fake-agent-session.js"
import { RecordingFakeAgentSession as ProjectionFakeSession } from "./__mocks__/recording-agent-session.js"
import { createRecordingConnection } from "./__mocks__/recording-connection.js"
import { KimchiAcpAgent } from "./server.js"
import {
	absoluteSubagentCwd,
	backgroundAgentIdFromResult,
	clientSupportsSubagents,
	parseSubagentSessionCreated,
	presentAgentToolCall,
	type SubagentSessionCreatedEvent,
	subagentPromptMessages,
	subagentSessionCreatedExtension,
	withSubagentSessionLink,
} from "./subagents.js"
import { buildToolCall } from "./tool-calls/utils.js"

const nativeSessions = new Map<string, ReturnType<typeof asSession>>()

function setCapabilities(agent: KimchiAcpAgent, capabilities: ClientCapabilities | undefined): void {
	Reflect.set(agent, "clientCapabilities", capabilities)
}

function subagentRegistry(agent: KimchiAcpAgent): {
	getLive(childId: string): { record: { unsubscribe: () => void } } | undefined
	childForTool(parentSessionId: string, toolCallId: string, upstreamId: string): string | undefined
	begin(parentSessionId: string): object | undefined
	replay(session: AgentSession, replayHistory: boolean): Promise<void>
} {
	return Reflect.get(agent, "subagentRegistry")
}

function createChild(agent: KimchiAcpAgent, event: SubagentSessionCreatedEvent): void {
	const receiver = agent as unknown as { onSubagentSessionCreated(event: SubagentSessionCreatedEvent): void }
	receiver.onSubagentSessionCreated(event)
}

async function createRoot(
	id: string,
	capabilities: ClientCapabilities | undefined = { subagents: {} } as ClientCapabilities,
	next?: ProjectionFakeSession,
): Promise<{
	agent: KimchiAcpAgent
	root: ProjectionFakeSession
	updates: SessionNotification[]
	extensions: unknown[]
}> {
	const root = new ProjectionFakeSession(id, "/workspace/root")
	const roots = next ? [root, next] : [root]
	const { conn, updates, extNotifications: extensions } = createRecordingConnection()
	const agent = new KimchiAcpAgent(conn, {
		extensionFactories: [],
		agentDir: "/tmp/acp-subagent-tests",
		sessionFactory: async () => {
			const next = roots.shift()
			if (!next) throw new Error("unexpected root creation")
			return asSession(next)
		},
		subagentSessionResolver: (agentId) => nativeSessions.get(agentId),
	})
	setCapabilities(agent, capabilities)
	await agent.newSession({ cwd: "/workspace/root", mcpServers: [] })
	updates.length = 0
	extensions.length = 0
	return { agent, root, updates, extensions }
}

function childEvent(
	parentSessionId: string,
	session: ProjectionFakeSession,
	overrides: Partial<SubagentSessionCreatedEvent> = {},
): SubagentSessionCreatedEvent {
	const agentId = `run-${session.sessionId}`
	nativeSessions.set(agentId, asSession(session))
	return {
		agentId,
		sessionId: session.sessionId,
		parentSessionId,
		toolCallId: "provider-agent-call",
		prompt: "Investigate the complete original prompt.\nKeep every line.",
		description: "Investigate the delegated task",
		cwd: "/workspace/root/.worktrees/child",
		visibility: "user",
		remote: false,
		status: "running",
		background: false,
		...overrides,
	}
}

function update(notification: SessionNotification): Record<string, unknown> {
	return notification.update as unknown as Record<string, unknown>
}

/** Consumer-side reconstruction: upserts replace content and chunks append. */
function reconstructMessageText(
	updates: SessionNotification[],
	messages = new Map<string, string>(),
): Map<string, string> {
	for (const { update } of updates) {
		if (update.sessionUpdate === "session_message") {
			const text = (update.content ?? []).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")
			messages.set(update.messageId, text)
		} else if (update.sessionUpdate === "session_message_chunk" && update.content.type === "text") {
			messages.set(update.messageId, `${messages.get(update.messageId) ?? ""}${update.content.text}`)
		}
	}
	return messages
}

function streamChild(session: ProjectionFakeSession, text: string): void {
	session.emit({ type: "agent_start" } as AgentSessionEvent)
	session.streamAssistantText(text)
	session.emit({ type: "agent_settled" } as AgentSessionEvent)
}

function emitAssistantSource(session: ProjectionFakeSession, text: string, timestamp: number): void {
	const message = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "test",
		provider: "test",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp,
	}
	session.emit({ type: "message_start", message } as AgentSessionEvent)
	session.emit({
		type: "message_update",
		message,
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text, partial: message },
	} as AgentSessionEvent)
	session.emit({ type: "message_end", message } as AgentSessionEvent)
}

function emitUserSource(session: ProjectionFakeSession, text: string, timestamp: number): void {
	session.emit({
		type: "message_start",
		message: { role: "user", content: [{ type: "text", text }], timestamp },
	} as AgentSessionEvent)
}

function emitToolResultSource(
	session: ProjectionFakeSession,
	toolCallId: string,
	toolName: string,
	text: string,
	timestamp: number,
): void {
	const message = {
		role: "toolResult" as const,
		toolCallId,
		toolName,
		content: [{ type: "text" as const, text }],
		details: {},
		isError: false,
		timestamp,
	}
	session.emit({ type: "message_start", message })
	session.emit({ type: "message_end", message })
}

function emitBackgroundAgentResult(
	root: ProjectionFakeSession,
	toolCallId: string,
	agentId: string,
	text: string,
): void {
	root.emit({
		type: "tool_execution_start",
		toolCallId,
		toolName: "Agent",
		args: { description: "Delegate", prompt: "Investigate", run_in_background: true },
	} as AgentSessionEvent)
	root.emit({
		type: "tool_execution_end",
		toolCallId,
		toolName: "Agent",
		result: { content: [{ type: "text", text }], details: { status: "background", agentId } },
		isError: false,
	} as unknown as AgentSessionEvent)
	emitToolResultSource(root, toolCallId, "Agent", text, 1)
}

describe("subagent event parsing and capability gate", () => {
	it("retains agent identity only from successful background handoff details", () => {
		expect(backgroundAgentIdFromResult({ details: { status: "background", agentId: "agent-1" } })).toBe("agent-1")
		expect(backgroundAgentIdFromResult({ details: { status: "completed", agentId: "agent-1" } })).toBeUndefined()
		expect(backgroundAgentIdFromResult({ details: { status: "background" } })).toBeUndefined()
		expect(backgroundAgentIdFromResult({ details: undefined })).toBeUndefined()
		expect(backgroundAgentIdFromResult(undefined)).toBeUndefined()
	})

	it("treats only a subagents capability object as opt-in", () => {
		expect(clientSupportsSubagents({ subagents: {} } as ClientCapabilities)).toBe(true)
		expect(clientSupportsSubagents({ subagents: null } as unknown as ClientCapabilities)).toBe(false)
		expect(clientSupportsSubagents({ subagents: false } as unknown as ClientCapabilities)).toBe(false)
		expect(clientSupportsSubagents({ subagents: "" } as unknown as ClientCapabilities)).toBe(false)
		expect(clientSupportsSubagents({} as ClientCapabilities)).toBe(false)
		expect(clientSupportsSubagents(undefined)).toBe(false)
	})

	it("parses the partner payload defensively without dropping the native session", () => {
		const session = new ProjectionFakeSession("native")
		const event = childEvent("parent", session)
		expect(parseSubagentSessionCreated(event)).toEqual(event)
		expect(parseSubagentSessionCreated({ ...event, prompt: "" })?.prompt).toBe("")
		expect(parseSubagentSessionCreated(undefined)).toBeUndefined()
		expect(parseSubagentSessionCreated({ ...event, sessionId: 42 })).toBeUndefined()
		expect(parseSubagentSessionCreated({ ...event, remote: "no" })).toBeUndefined()
	})

	it("registers on the existing inline event bus and forwards only valid events", () => {
		let listener: ((payload: unknown) => void) | undefined
		const on = vi.fn((name: string, callback: (payload: unknown) => void) => {
			expect(name).toBe("subagents:session_created")
			listener = callback
		})
		const received: SubagentSessionCreatedEvent[] = []
		const extension = subagentSessionCreatedExtension((event) => received.push(event))
		if (typeof extension !== "function") throw new Error("expected an inline extension function")
		extension({ events: { on } } as never)
		const event = childEvent("parent", new ProjectionFakeSession("native"))
		listener?.({ invalid: true })
		listener?.(event)
		expect(received).toEqual([event])
	})

	it("forwards valid terminal events without accepting malformed identity", () => {
		let listener: ((payload: unknown) => void) | undefined
		const on = vi.fn((name: string, callback: (payload: unknown) => void) => {
			if (name === "subagents:failed") listener = callback
		})
		const failed = vi.fn()
		const extension = subagentSessionCreatedExtension(vi.fn(), failed)
		if (typeof extension !== "function") throw new Error("expected an inline extension function")
		extension({ events: { on } } as never)
		listener?.({ agentId: "missing-parent" })
		listener?.({ agentId: "agent-1", parentSessionId: "parent" })
		expect(failed).toHaveBeenCalledWith({ agentId: "agent-1", parentSessionId: "parent" })
	})
})

describe("subagent registry and child projection", () => {
	const agents: KimchiAcpAgent[] = []
	afterEach(async () => {
		for (const agent of agents.splice(0)) await agent.shutdown()
	})

	it("announces before messages and child events, uses native child identity, and keeps routes unreadable directly", async () => {
		const { agent, updates } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("native-child")
		const event = childEvent("parent", child)
		createChild(agent, event)

		expect(updates).toHaveLength(5)
		expect(updates[0]?.sessionId).toBe("parent")
		expect(update(updates[0] as SessionNotification)).toMatchObject({
			sessionUpdate: "subagent_update",
			sessionId: "native-child",
			cwd: "/workspace/root/.worktrees/child",
			additionalDirectories: [],
			capabilities: {},
			state: { state: "running" },
		})
		expect(update(updates[0] as SessionNotification).capabilities).not.toHaveProperty("cancel")
		expect(updates[1]?.sessionId).toBe("native-child")
		expect(update(updates[1] as SessionNotification)).toMatchObject({
			sessionUpdate: "config_option_update",
		})
		expect(update(updates[2] as SessionNotification)).toMatchObject({
			sessionUpdate: "session_message",
			senderSessionId: "parent",
			recipientSessionId: "native-child",
		})
		expect(updates[3]?.sessionId).toBe("native-child")
		expect(update(updates[4] as SessionNotification)).toMatchObject({
			sessionUpdate: "session_message_chunk",
			content: { type: "text", text: "Investigate the complete original prompt.\nKeep every line." },
		})
		const parentMessage = update(updates[2] as SessionNotification)
		const childMessage = update(updates[3] as SessionNotification)
		expect(parentMessage.recipientMessageId).toBe(childMessage.messageId)
		expect(childMessage.senderMessageId).toBe(parentMessage.messageId)
		expect(parentMessage.messageId).not.toBe(childMessage.messageId)
		const reconstructed = reconstructMessageText(updates)
		expect(reconstructed.get(String(parentMessage.messageId))).toBe(event.prompt)
		expect(reconstructed.get(String(childMessage.messageId))).toBe(event.prompt)
		expect(childMessage.content).toEqual([])

		streamChild(child, "child answer")
		expect(
			updates.some((item) => update(item).sessionUpdate === "agent_message_chunk" && item.sessionId === "native-child"),
		).toBe(true)
		expect(update(updates.at(-1) as SessionNotification)).toMatchObject({
			sessionUpdate: "subagent_update",
			sessionId: "native-child",
			state: { state: "idle", stopReason: "end_turn" },
		})
		await expect(agent.prompt({ sessionId: "native-child", prompt: [] })).rejects.toThrow()
	})

	it.each([
		{ queue: "steering", prompt: "Review the failed assertion" },
		{ queue: "followUp", prompt: "Check the alternate fixture" },
	] as const)("projects a consumed $queue entry only to the child without duplicating a queue snapshot", async ({
		queue,
		prompt,
	}) => {
		const { agent, updates } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("native-child")
		createChild(agent, childEvent("parent", child))
		updates.length = 0
		const queued = { type: "queue_update", steering: [], followUp: [], [queue]: [prompt] } as AgentSessionEvent
		child.emit(queued)
		child.emit(queued)
		child.emit({ type: "queue_update", steering: [], followUp: [] } as AgentSessionEvent)
		expect(updates).toHaveLength(0)
		emitUserSource(child, prompt, queue === "steering" ? 101 : 202)

		expect(updates).toHaveLength(2)
		expect(updates.every((entry) => entry.sessionId === "native-child")).toBe(true)
		expect(updates.every((entry) => update(entry).sessionUpdate !== "user_message_chunk")).toBe(true)
		expect(
			updates.filter((entry) => entry.sessionId === "parent" && update(entry).sessionUpdate === "session_message"),
		).toEqual([])
		const childMessage = update(updates[0] as SessionNotification)
		expect(childMessage).toMatchObject({
			sessionUpdate: "session_message",
			senderSessionId: "parent",
			recipientSessionId: "native-child",
			content: [],
		})
		expect(childMessage.messageId).toEqual(expect.any(String))
		expect(childMessage).not.toHaveProperty("senderMessageId")
		expect(updates[1]).toMatchObject({
			sessionId: "native-child",
			update: {
				sessionUpdate: "session_message_chunk",
				messageId: childMessage.messageId,
				content: { type: "text", text: prompt },
			},
		})
		expect(reconstructMessageText(updates).get(String(childMessage.messageId))).toBe(prompt)
		const iso = queue === "steering" ? "1970-01-01T00:00:00.101Z" : "1970-01-01T00:00:00.202Z"
		expect(updates.map((entry) => update(entry)._meta)).toEqual([
			{ "kimchi.dev": { sourceTimestamp: iso } },
			{ "kimchi.dev": { sourceTimestamp: iso } },
		])
	})

	it("does not apply a child steer rewrite to an earlier follow-up", async () => {
		const { agent, updates } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("native-child")
		createChild(agent, childEvent("parent", child))
		const route = subagentRegistry(agent).getLive(child.sessionId)
		if (!route) throw new Error("Expected live child route")
		updates.length = 0

		child.emit({ type: "queue_update", steering: [], followUp: ["expanded source"] } as AgentSessionEvent)
		Reflect.set(route.record, "steerEchoRewrites", [{ original: "/skill:review", rewritten: "expanded source" }])
		child.emit({ type: "queue_update", steering: ["expanded source"], followUp: [] } as AgentSessionEvent)
		child.emit({ type: "queue_update", steering: [], followUp: [] } as AgentSessionEvent)
		emitUserSource(child, "expanded source", 20)
		emitUserSource(child, "expanded source", 30)

		const chunks = updates.filter((entry) => update(entry).sessionUpdate === "session_message_chunk")
		expect(chunks.map((entry) => update(entry))).toMatchObject([
			{
				content: { type: "text", text: "expanded source" },
				_meta: { "kimchi.dev": { sourceTimestamp: "1970-01-01T00:00:00.020Z" } },
			},
			{
				content: { type: "text", text: "/skill:review" },
				_meta: { "kimchi.dev": { sourceTimestamp: "1970-01-01T00:00:00.030Z" } },
			},
		])
	})

	it("keeps only a genuine resumption on the parent after queue projection", async () => {
		const { agent, updates } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("native-child")
		createChild(agent, childEvent("parent", child))
		child.emit({ type: "queue_update", steering: ["Budget reminder"], followUp: [] } as AgentSessionEvent)
		child.emit({ type: "queue_update", steering: [], followUp: [] } as AgentSessionEvent)
		emitUserSource(child, "Budget reminder", 303)
		updates.length = 0

		createChild(
			agent,
			childEvent("parent", child, { prompt: "Continue with the original requirements.", phase: "resumed" }),
		)

		expect(updates).toHaveLength(3)
		expect(updates.every((entry) => update(entry).sessionUpdate !== "subagent_update")).toBe(true)
		const parentMessage = update(updates[0] as SessionNotification)
		const childMessage = update(updates[1] as SessionNotification)
		expect(parentMessage.recipientMessageId).toBe(childMessage.messageId)
		expect(childMessage.senderMessageId).toBe(parentMessage.messageId)
		expect(reconstructMessageText(updates).get(String(childMessage.messageId))).toBe(
			"Continue with the original requirements.",
		)
	})

	it("emits no child behavior for absent or null client capabilities", async () => {
		for (const [label, capabilities] of [
			["absent", {} as ClientCapabilities],
			["null", { subagents: null } as unknown as ClientCapabilities],
		] as const) {
			const parentId = `parent-${label}`
			const { agent, updates } = await createRoot(parentId, capabilities)
			agents.push(agent)
			createChild(agent, childEvent(parentId, new ProjectionFakeSession(`${label}-child`)))
			expect(updates).toEqual([])
		}
	})

	it("skips system and remote children even for an opted-in client", async () => {
		const { agent, updates } = await createRoot("parent")
		agents.push(agent)
		createChild(agent, childEvent("parent", new ProjectionFakeSession("system-child"), { visibility: "system" }))
		createChild(agent, childEvent("parent", new ProjectionFakeSession("remote-child"), { remote: true }))
		createChild(
			agent,
			childEvent("parent", new ProjectionFakeSession("same-id"), { agentId: "same-id", sessionId: "same-id" }),
		)
		expect(updates).toEqual([])
	})

	it("keeps two roots and interleaved child streams isolated", async () => {
		const roots = [new ProjectionFakeSession("root-a"), new ProjectionFakeSession("root-b")]
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/acp-subagent-tests",
			sessionFactory: async () => asSession(roots.shift() as ProjectionFakeSession),
			subagentSessionResolver: (agentId) => nativeSessions.get(agentId),
		})
		agents.push(agent)
		setCapabilities(agent, { subagents: {} } as ClientCapabilities)
		await agent.newSession({ cwd: "/workspace/a", mcpServers: [] })
		await agent.newSession({ cwd: "/workspace/b", mcpServers: [] })
		updates.length = 0
		const childA = new ProjectionFakeSession("child-a")
		const childB = new ProjectionFakeSession("child-b")
		createChild(agent, childEvent("root-a", childA, { toolCallId: "a-launch" }))
		createChild(agent, childEvent("root-b", childB, { toolCallId: "b-launch" }))
		streamChild(childA, "A")
		streamChild(childB, "B")
		const childText = updates.filter((item) => update(item).sessionUpdate === "agent_message_chunk")
		expect(childText.map((item) => [item.sessionId, (update(item).content as { text: string }).text])).toEqual([
			["child-a", "A"],
			["child-b", "B"],
		])
		const idle = updates.filter(
			(item) =>
				(update(item).state as { state?: string } | undefined)?.state === "idle" && item.sessionId.startsWith("root-"),
		)
		expect(idle.map((item) => [item.sessionId, update(item).sessionId])).toEqual([
			["root-a", "child-a"],
			["root-b", "child-b"],
		])
	})

	it("uses each parent and child record's own assistant and result timestamps for repeated ids", async () => {
		const { agent, root, updates } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("native-child")
		createChild(agent, childEvent("parent", child))
		updates.length = 0
		root.emit({ type: "agent_start" } as AgentSessionEvent)
		child.emit({ type: "agent_start" } as AgentSessionEvent)
		emitAssistantSource(root, "parent text", 111)
		emitAssistantSource(child, "child text", 222)
		for (const [session, text] of [
			[root, "parent result"],
			[child, "child result"],
		] as const) {
			session.emit({
				type: "tool_execution_start",
				toolCallId: "shared-provider-id",
				toolName: "bash",
				args: { command: text },
			} as AgentSessionEvent)
			session.emit({
				type: "tool_execution_end",
				toolCallId: "shared-provider-id",
				toolName: "bash",
				result: { content: [{ type: "text", text }] },
				isError: false,
			} as AgentSessionEvent)
		}
		emitToolResultSource(child, "shared-provider-id", "bash", "child result", 444)
		emitToolResultSource(root, "shared-provider-id", "bash", "parent result", 333)
		child.emit({ type: "agent_settled" } as AgentSessionEvent)
		root.emit({ type: "agent_settled" } as AgentSessionEvent)

		const chunks = updates.filter((entry) => update(entry).sessionUpdate === "agent_message_chunk")
		expect(chunks.map((entry) => [entry.sessionId, update(entry)._meta])).toEqual([
			[
				"parent",
				{
					"kimchi.dev": {
						modelId: "test/test-model",
						requestedModelId: "test/test-model",
						sourceTimestamp: "1970-01-01T00:00:00.111Z",
					},
				},
			],
			[
				"native-child",
				{
					"kimchi.dev": {
						modelId: "test/test-model",
						requestedModelId: "test/test-model",
						sourceTimestamp: "1970-01-01T00:00:00.222Z",
					},
				},
			],
		])
		const terminal = updates.filter(
			(entry) => update(entry).sessionUpdate === "tool_call_update" && update(entry).status === "completed",
		)
		expect(terminal.map((entry) => [entry.sessionId, update(entry)._meta])).toEqual([
			["parent", { piToolCallId: "shared-provider-id" }],
			["native-child", { piToolCallId: "shared-provider-id" }],
		])
		const timestampPatches = updates.filter(
			(entry) =>
				(update(entry)._meta as Record<string, { resultCreatedAt?: string }> | undefined)?.["kimchi.dev"]
					?.resultCreatedAt !== undefined,
		)
		expect(timestampPatches.map((entry) => [entry.sessionId, update(entry)._meta])).toEqual([
			[
				"native-child",
				{
					piToolCallId: "shared-provider-id",
					"kimchi.dev": { resultCreatedAt: "1970-01-01T00:00:00.444Z" },
				},
			],
			[
				"parent",
				{
					piToolCallId: "shared-provider-id",
					"kimchi.dev": { resultCreatedAt: "1970-01-01T00:00:00.333Z" },
				},
			],
		])
	})

	it("releases child subscriptions and tool links when the parent closes", async () => {
		const { agent, updates } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("native-child")
		createChild(agent, childEvent("parent", child))
		const registry = subagentRegistry(agent)
		const route = registry.getLive("native-child")
		if (!route) throw new Error("Expected registered child route")
		const unsubscribe = vi.spyOn(route.record, "unsubscribe")
		await agent.unstable_closeSession({ sessionId: "parent" })

		expect(unsubscribe).toHaveBeenCalledOnce()
		expect(registry.getLive("native-child")).toBeUndefined()
		expect(registry.childForTool("parent", "provider-agent-call", "provider-agent-call")).toBeUndefined()
		updates.length = 0
		streamChild(child, "detached child output")
		expect(updates).toEqual([])
	})

	it("retires a child tool link before the provider reuses its tool-call id", async () => {
		const { agent, root, updates } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("native-child")
		root.emit({ type: "agent_start" } as AgentSessionEvent)
		const start = () => {
			root.emit({
				type: "tool_execution_start",
				toolCallId: "provider-agent-call",
				toolName: "Agent",
				args: { description: "Delegate", prompt: "Investigate" },
			} as AgentSessionEvent)
		}
		const finish = () => {
			root.emit({
				type: "tool_execution_end",
				toolCallId: "provider-agent-call",
				toolName: "Agent",
				result: { content: [{ type: "text", text: "done" }], details: {} },
				isError: false,
			} as unknown as AgentSessionEvent)
			emitToolResultSource(root, "provider-agent-call", "Agent", "done", 404)
		}
		start()
		createChild(agent, childEvent("parent", child))
		finish()
		const firstTerminal = updates.findLast((item) => update(item).status === "completed")
		expect(JSON.stringify(firstTerminal)).toContain('{"type":"session","sessionId":"native-child"}')
		expect(JSON.stringify(firstTerminal)).not.toContain("resultCreatedAt")
		expect(
			(update(updates.at(-1) as SessionNotification)._meta as Record<string, unknown> | undefined)?.["kimchi.dev"],
		).toEqual({
			resultCreatedAt: "1970-01-01T00:00:00.404Z",
		})

		updates.length = 0
		start()
		finish()
		expect(update(updates.at(-1) as SessionNotification).sessionUpdate).toBe("tool_call_update")
		expect(JSON.stringify(updates)).not.toContain('{"type":"session","sessionId":"native-child"}')
		expect(subagentRegistry(agent).childForTool("parent", "provider-agent-call", "provider-agent-call")).toBeUndefined()
	})

	it("does not retain a background result whose child is already linked", async () => {
		const { agent, root, updates } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("early-child")
		root.emit({ type: "agent_start" } as AgentSessionEvent)
		createChild(agent, childEvent("parent", child, { background: true }))
		emitBackgroundAgentResult(root, "provider-agent-call", "run-early-child", "Early result")

		const terminal = updates.findLast((item) => update(item).status === "completed")
		expect(update(terminal as SessionNotification).content).toEqual([
			{ type: "content", content: { type: "text", text: "Early result" } },
			{ type: "session", sessionId: "early-child" },
		])
		const sessions = Reflect.get(agent, "sessions") as Map<string, { pendingAgentSessionLinks: Map<string, unknown> }>
		expect(sessions.get("parent")?.pendingAgentSessionLinks.size).toBe(0)
	})

	it("patches a completed background Agent invocation when its child registers late", async () => {
		const { agent, root, updates } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("late-child")
		root.emit({ type: "agent_start" } as AgentSessionEvent)
		emitBackgroundAgentResult(root, "provider-agent-call", "run-late-child", "Agent started in background.")

		const terminal = updates.findLast((item) => update(item).status === "completed")
		if (!terminal) throw new Error("Expected the Agent result update")
		expect(update(terminal).content).toEqual([
			{ type: "content", content: { type: "text", text: "Agent started in background." } },
		])

		root.emit({ type: "agent_settled" } as AgentSessionEvent)
		createChild(agent, childEvent("parent", child, { background: true }))

		const patch = updates.at(-1)
		if (!patch) throw new Error("Expected a late Agent link patch")
		expect(update(patch)).toMatchObject({
			sessionUpdate: "tool_call_update",
			toolCallId: update(terminal).toolCallId,
			name: "subagent",
			kind: "other",
			content: [
				{ type: "content", content: { type: "text", text: "Agent started in background." } },
				{ type: "session", sessionId: "late-child" },
			],
		})
	})

	it("keys late links by agent id when the provider reuses a tool-call id", async () => {
		const { agent, root, updates } = await createRoot("parent")
		agents.push(agent)
		const first = new ProjectionFakeSession("first-late-child")
		const second = new ProjectionFakeSession("second-late-child")
		root.emit({ type: "agent_start" } as AgentSessionEvent)
		emitBackgroundAgentResult(root, "reused-provider-id", "run-first-late-child", "First result")
		emitBackgroundAgentResult(root, "reused-provider-id", "run-second-late-child", "Second result")

		createChild(agent, childEvent("parent", first, { background: true, toolCallId: "reused-provider-id" }))
		const firstPatch = updates.at(-1)
		expect(update(firstPatch as SessionNotification)).toMatchObject({
			sessionUpdate: "tool_call_update",
			toolCallId: "kt.Agent.0",
			content: [
				{ type: "content", content: { type: "text", text: "First result" } },
				{ type: "session", sessionId: "first-late-child" },
			],
		})

		createChild(agent, childEvent("parent", second, { background: true, toolCallId: "reused-provider-id" }))
		expect(update(updates.at(-1) as SessionNotification)).toMatchObject({
			sessionUpdate: "tool_call_update",
			toolCallId: "kt.Agent.1",
			content: [
				{ type: "content", content: { type: "text", text: "Second result" } },
				{ type: "session", sessionId: "second-late-child" },
			],
		})
		const sessions = Reflect.get(agent, "sessions") as Map<string, { pendingAgentSessionLinks: Map<string, unknown> }>
		expect(sessions.get("parent")?.pendingAgentSessionLinks.size).toBe(0)
	})

	it("retains early child links when duplicate Agent calls correlate later", async () => {
		const { agent, root, updates } = await createRoot("parent")
		agents.push(agent)
		const first = new ProjectionFakeSession("early-child-a")
		const second = new ProjectionFakeSession("early-child-b")
		root.emit({ type: "agent_start" } as AgentSessionEvent)
		for (const [text] of [["first background"], ["second background"]] as const) {
			root.emit({
				type: "tool_execution_start",
				toolCallId: "duplicate-agent",
				toolName: "Agent",
				args: { description: text, prompt: "Investigate", run_in_background: true },
			} as AgentSessionEvent)
		}
		for (const [text, agentId] of [
			["first background", "run-early-child-a"],
			["second background", "run-early-child-b"],
		] as const) {
			root.emit({
				type: "tool_execution_end",
				toolCallId: "duplicate-agent",
				toolName: "Agent",
				result: { content: [{ type: "text", text }], details: { status: "background", agentId } },
				isError: false,
			} as unknown as AgentSessionEvent)
		}
		createChild(agent, childEvent("parent", first, { background: true, toolCallId: "duplicate-agent" }))
		createChild(agent, childEvent("parent", second, { background: true, toolCallId: "duplicate-agent" }))
		emitToolResultSource(root, "duplicate-agent", "Agent", "first background", 11)
		emitToolResultSource(root, "duplicate-agent", "Agent", "second background", 12)

		const terminals = updates.filter((item) => update(item).status === "completed")
		expect(terminals.map((item) => item.update)).toMatchObject([
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "kt.Agent.0",
				content: [
					{ type: "content", content: { type: "text", text: "first background" } },
					{ type: "session", sessionId: "early-child-a" },
				],
			},
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "kt.Agent.1",
				content: [
					{ type: "content", content: { type: "text", text: "second background" } },
					{ type: "session", sessionId: "early-child-b" },
				],
			},
		])
	})

	it("drops an unregistered background link when the agent terminates", async () => {
		const { agent, root } = await createRoot("parent")
		agents.push(agent)
		root.emit({ type: "agent_start" } as AgentSessionEvent)
		emitBackgroundAgentResult(root, "provider-agent-call", "cancelled-agent", "Queued result")
		const sessions = Reflect.get(agent, "sessions") as Map<string, { pendingAgentSessionLinks: Map<string, unknown> }>
		expect(sessions.get("parent")?.pendingAgentSessionLinks.size).toBe(1)

		const receiver = agent as unknown as {
			onSubagentSessionFailed(event: { agentId: string; parentSessionId: string }): void
		}
		receiver.onSubagentSessionFailed({ agentId: "cancelled-agent", parentSessionId: "parent" })

		expect(sessions.get("parent")?.pendingAgentSessionLinks.size).toBe(0)
	})

	it("lets a registered root replace a colliding child route", async () => {
		const child = new ProjectionFakeSession("colliding-child", "/workspace/root")
		const { agent, updates } = await createRoot("parent", { subagents: {} } as ClientCapabilities, child)
		agents.push(agent)
		createChild(agent, childEvent("parent", child))
		const registry = subagentRegistry(agent)
		const route = registry.getLive(child.sessionId)
		if (!route) throw new Error("Expected registered child route")
		const unsubscribe = vi.spyOn(route.record, "unsubscribe")
		await agent.newSession({ cwd: "/workspace/root", mcpServers: [] })

		expect(unsubscribe).toHaveBeenCalledOnce()
		expect(registry.getLive(child.sessionId)).toBeUndefined()
		expect(registry.childForTool("parent", "provider-agent-call", "provider-agent-call")).toBeUndefined()
		updates.length = 0
		child.emit({ type: "queue_update", steering: ["root input"], followUp: [] } as AgentSessionEvent)
		child.emit({ type: "queue_update", steering: [], followUp: [] } as AgentSessionEvent)
		emitUserSource(child, "root input", 505)
		expect(updates.some((entry) => update(entry).sessionUpdate === "user_message_chunk")).toBe(true)
		expect(updates.every((entry) => update(entry).sessionUpdate !== "session_message")).toBe(true)
	})
})

describe("Agent invocation presentation and native links", () => {
	it("opts Agent into subagent/other without changing its title, ids, or rawInput", () => {
		const rawInput = { description: "x".repeat(100), prompt: "original" }
		const original = buildToolCall({
			toolName: "Agent",
			toolCallId: "kt.Agent.0",
			piToolCallId: "provider-agent-call",
			rawInput,
			status: "in_progress",
		})
		const optedIn = presentAgentToolCall(original, "Agent", true)
		expect(optedIn).toMatchObject({
			name: "subagent",
			kind: "other",
			toolCallId: "kt.Agent.0",
			rawInput,
			title: `${"x".repeat(80)}…`,
		})
		const optedOut = presentAgentToolCall(original, "Agent", false)
		expect(optedOut).not.toHaveProperty("name")
		expect(optedOut).toMatchObject({ kind: "think", rawInput })
		expect(presentAgentToolCall(original, "read", true)).toBe(original)
	})

	it("adds no link before announcement and preserves one native link on every later replacement", () => {
		expect(withSubagentSessionLink(undefined, undefined)).toBeUndefined()
		expect(withSubagentSessionLink(undefined, "child")).toEqual([{ type: "session", sessionId: "child" }])
		const before = [{ type: "content", content: { type: "text", text: "working" } }] as never
		expect(withSubagentSessionLink(before, undefined)).toBe(before)
		const linked = withSubagentSessionLink(before, "child")
		expect(linked?.at(-1)).toEqual({ type: "session", sessionId: "child" })
		const replacement = withSubagentSessionLink(
			[{ type: "content", content: { type: "text", text: "done" } }] as never,
			"child",
		)
		expect(replacement?.length).toBe(2)
		expect(replacement?.at(-1)).toEqual({ type: "session", sessionId: "child" })
		expect(withSubagentSessionLink(replacement, "child")?.filter((item) => item.type === "session")).toHaveLength(1)
	})

	it("allocates distinct message ids per prompt projection", () => {
		const session = new ProjectionFakeSession("child")
		const event = childEvent("parent", session)
		const first = subagentPromptMessages("parent", event)
		const second = subagentPromptMessages("parent", event)
		expect(update(first[0] as SessionNotification).messageId).not.toBe(
			update(second[0] as SessionNotification).messageId,
		)
	})

	it("resolves both relative and worktree-absolute child directories absolutely", () => {
		expect(absoluteSubagentCwd(".worktrees/child", "/workspace/root")).toBe("/workspace/root/.worktrees/child")
		expect(absoluteSubagentCwd("/outside/worktree", "/workspace/root")).toBe("/outside/worktree")
	})
})

describe("subagent cancellation", () => {
	const agents: KimchiAcpAgent[] = []
	afterEach(async () => {
		for (const agent of agents.splice(0)) await agent.shutdown()
	})

	it("advertises a real abort path and emits idle/cancelled only when the native run settles", async () => {
		const { agent, updates } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("child-cancel")
		let resolveStopped = () => {}
		const stopped = new Promise<void>((resolve) => {
			resolveStopped = resolve
		})
		const abort = vi.fn(() => ({ accepted: true, stopped }))
		createChild(agent, childEvent("parent", child, { abort }))
		expect(update(updates[0] as SessionNotification)).toMatchObject({ capabilities: { cancel: {} } })

		child.emit({ type: "agent_start" } as AgentSessionEvent)
		const cancelling = agent.cancel({ sessionId: child.sessionId })
		expect(abort).toHaveBeenCalledOnce()
		expect(updates.some((item) => (update(item).state as { state?: string } | undefined)?.state === "idle")).toBe(false)
		resolveStopped()
		await cancelling
		expect(updates.some((item) => (update(item).state as { state?: string } | undefined)?.state === "idle")).toBe(false)

		child.emit({ type: "agent_settled" } as AgentSessionEvent)
		expect(update(updates.at(-1) as SessionNotification)).toMatchObject({
			sessionUpdate: "subagent_update",
			sessionId: child.sessionId,
			state: { state: "idle", stopReason: "cancelled" },
		})
		expect(JSON.stringify(updates)).not.toContain('"status":"cancelled"')
		child.emit({ type: "agent_start" } as AgentSessionEvent)
		child.emit({ type: "agent_settled" } as AgentSessionEvent)
		expect(update(updates.at(-1) as SessionNotification)).toMatchObject({
			state: { state: "idle", stopReason: "end_turn" },
		})
	})

	it("awaits an in-flight stop on repeated cancel instead of treating accepted:false as stopped", async () => {
		const { agent, updates } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("repeat-cancel")
		let finishStop = () => {}
		const stopped = new Promise<void>((resolve) => (finishStop = resolve))
		const abort = vi
			.fn()
			.mockReturnValueOnce({ accepted: true, stopped })
			.mockReturnValueOnce({ accepted: false, stopped })
		createChild(agent, childEvent("parent", child, { abort }))
		child.emit({ type: "agent_start" } as AgentSessionEvent)
		const first = agent.cancel({ sessionId: child.sessionId })
		const second = agent.cancel({ sessionId: child.sessionId })
		await vi.waitFor(() => expect(abort).toHaveBeenCalledTimes(2))
		expect(updates.some((item) => (update(item).state as { state?: string } | undefined)?.state === "idle")).toBe(false)
		finishStop()
		await Promise.all([first, second])
		child.emit({ type: "agent_settled" } as AgentSessionEvent)
		expect(update(updates.at(-1) as SessionNotification)).toMatchObject({
			state: { state: "idle", stopReason: "cancelled" },
		})
	})

	it("cancels a pending parent prompt before stopping slow descendants", async () => {
		const { agent, root, updates } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("slow-close-child")
		let finishStop = () => {}
		const stopped = new Promise<void>((resolve) => (finishStop = resolve))
		const abort = vi.fn(() => ({ accepted: true, stopped }))
		createChild(agent, childEvent("parent", child, { abort }))
		const idle = new Promise<void>(() => {})
		Reflect.set(root, "waitForIdle", async () => await idle)
		root.emit({ type: "agent_start" } as AgentSessionEvent)
		const prompt = agent.prompt({ sessionId: "parent", prompt: [{ type: "text", text: "Wait for close." }] })
		const sessions = Reflect.get(agent, "sessions") as Map<string, { pendingPrompts?: Set<unknown> }>
		await vi.waitFor(() => expect(sessions.get("parent")?.pendingPrompts?.size).toBe(1))
		const closing = agent.closeSession({ sessionId: "parent" })
		await expect(prompt).resolves.toEqual({ stopReason: "cancelled" })
		expect(updates.some((item) => item.update.sessionUpdate === "agent_message_chunk")).toBe(false)
		finishStop()
		await closing
	})

	it("cleans up after a rejected child stop promise", async () => {
		const { agent } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("rejected-stop-child")
		let rejectStop!: (error: Error) => void
		const stopped = new Promise<void>((_, reject) => (rejectStop = reject))
		const abort = vi.fn(() => ({ accepted: true, stopped }))
		createChild(agent, childEvent("parent", child, { abort }))

		const closing = agent.closeSession({ sessionId: "parent" })
		rejectStop(new Error("child run failed while stopping"))
		await expect(closing).resolves.toEqual({})
		expect(subagentRegistry(agent).getLive(child.sessionId)).toBeUndefined()
	})

	it("serializes different load intents while allowing another root to recover", async () => {
		const { agent } = await createRoot("parent")
		agents.push(agent)
		const registry = Reflect.get(agent, "subagentRegistry") as ReturnType<typeof subagentRegistry>
		const begin = vi.spyOn(registry, "begin")
		const histories: boolean[] = []
		let releaseReplay!: () => void
		const blocked = new Promise<void>((resolve) => (releaseReplay = resolve))
		vi.spyOn(registry, "replay").mockImplementation(async (_session, replayHistory) => {
			histories.push(replayHistory)
			await blocked
		})
		const operations: Promise<unknown>[] = [
			agent.loadSession({ sessionId: "parent", cwd: "/workspace/root", mcpServers: [] }),
		]
		try {
			await vi.waitFor(() => expect(begin).toHaveBeenCalledOnce())
			operations.push(agent.resumeSession({ sessionId: "parent", cwd: "/workspace/root" }))
			expect(begin).toHaveBeenCalledOnce()
			const other = await createRoot("other")
			agents.push(other.agent)
			const otherLoad = other.agent.loadSession({ sessionId: "other", cwd: "/workspace/root", mcpServers: [] })
			operations.push(otherLoad)
			await otherLoad
			expect(begin).toHaveBeenCalledOnce()
			releaseReplay()
			await Promise.all(operations)
			expect(histories).toEqual([true, false])
		} finally {
			releaseReplay()
			await Promise.allSettled(operations)
		}
	})

	it("discards queued child events when root loading fails", async () => {
		const parentId = "failed-parent"
		const parent = new ProjectionFakeSession(parentId)
		const child = new ProjectionFakeSession("queued-child")
		const { conn, updates } = createRecordingConnection()
		let failLoad = true
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/acp-subagent-tests",
			sessionLoader: async () => {
				if (failLoad) {
					failLoad = false
					createChild(agent, childEvent(parentId, child))
					throw new Error("root loading failed")
				}
				return asSession(parent)
			},
			subagentSessionResolver: (agentId) => nativeSessions.get(agentId),
		})
		setCapabilities(agent, { subagents: {} } as ClientCapabilities)
		agents.push(agent)

		await expect(agent.loadSession({ sessionId: parentId, cwd: "/workspace/root", mcpServers: [] })).rejects.toThrow(
			"root loading failed",
		)
		await agent.loadSession({ sessionId: parentId, cwd: "/workspace/root", mcpServers: [] })
		expect(subagentRegistry(agent).getLive(child.sessionId)).toBeUndefined()
		expect(updates.some((entry) => entry.sessionId === child.sessionId)).toBe(false)
	})

	it("registers an adopted child once its cloned parent is registered", async () => {
		const child = new ProjectionFakeSession("adopted-child")
		const abort = vi.fn(() => ({ accepted: true, stopped: Promise.resolve() }))
		const event = childEvent("cloned-parent", child, { abort })
		const { agent, root, updates } = await createRoot(
			"cloned-parent-source",
			{ subagents: {} } as ClientCapabilities,
			new ProjectionFakeSession("cloned-parent"),
		)
		agents.push(agent)
		createChild(agent, event)
		Reflect.set(root, "sessionId", "cloned-parent")
		await agent.newSession({ cwd: "/workspace/root", mcpServers: [] })
		await vi.waitFor(() =>
			expect(
				updates.some((item) => update(item).sessionUpdate === "subagent_update" && item.sessionId === "cloned-parent"),
			).toBe(true),
		)
		expect(
			updates.filter((item) => update(item).sessionUpdate === "subagent_update" && item.sessionId === "cloned-parent"),
		).toHaveLength(1)
		await agent.cancel({ sessionId: child.sessionId })
		expect(abort).toHaveBeenCalledOnce()
	})

	it("ignores unavailable and unknown cancellation targets without changing state", async () => {
		const { agent, updates } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("child-without-abort")
		createChild(agent, childEvent("parent", child))
		const before = structuredClone(updates)
		await agent.cancel({ sessionId: child.sessionId })
		await agent.cancel({ sessionId: "missing-child" })
		expect(updates).toEqual(before)
	})

	it("admits child cancellation only when recovery publishes a current cancellation capability", async () => {
		const { agent, updates } = await createRoot("parent")
		agents.push(agent)
		const child = new ProjectionFakeSession("child-during-recovery")
		const abort = vi.fn(() => ({ accepted: true, stopped: Promise.resolve() }))
		createChild(agent, childEvent("parent", child, { abort }))
		const registry = Reflect.get(agent, "subagentRegistry") as { replay(): Promise<void> }
		const replay = vi.spyOn(registry, "replay")
		const states = () =>
			updates.filter(({ update }) => update.sessionUpdate === "subagent_update" && update.sessionId === child.sessionId)
		let rejectReplay!: (error: Error) => void
		replay.mockImplementationOnce(async () => {
			await new Promise<void>((_, reject) => (rejectReplay = reject))
		})
		const pending = agent.loadSession({ sessionId: "parent", cwd: "/workspace/root", mcpServers: [] })
		expect(states().at(-1)?.update).toMatchObject({ state: { state: "unknown" }, capabilities: {} })
		await agent.cancel({ sessionId: child.sessionId })
		expect(abort).not.toHaveBeenCalled()

		rejectReplay(new Error("parent recovery failed"))
		await expect(pending).rejects.toThrow("parent recovery failed")
		expect(states().at(-1)?.update).toMatchObject({ state: { state: "unknown" }, capabilities: {} })
		await agent.cancel({ sessionId: child.sessionId })
		expect(abort).not.toHaveBeenCalled()

		replay.mockResolvedValueOnce(undefined)
		await agent.loadSession({ sessionId: "parent", cwd: "/workspace/root", mcpServers: [] })
		await new Promise<void>((resolve) => setImmediate(resolve))
		expect(states().at(-1)?.update).toMatchObject({ state: { state: "running" }, capabilities: { cancel: {} } })
		await agent.cancel({ sessionId: child.sessionId })
		expect(abort).toHaveBeenCalledOnce()
	})

	it("cancels awaited children with the parent but leaves independent background children running", async () => {
		const { agent, root } = await createRoot("parent")
		agents.push(agent)
		const foregroundAbort = vi.fn(() => ({ accepted: true, stopped: Promise.resolve() }))
		const backgroundAbort = vi.fn(() => ({ accepted: true, stopped: Promise.resolve() }))
		const rootAbort = vi.spyOn(root, "abort")
		createChild(agent, childEvent("parent", new ProjectionFakeSession("child-fg"), { abort: foregroundAbort }))
		createChild(
			agent,
			childEvent("parent", new ProjectionFakeSession("child-bg"), {
				background: true,
				abort: backgroundAbort,
			}),
		)

		await agent.cancel({ sessionId: "parent" })
		expect(rootAbort).toHaveBeenCalledOnce()
		expect(foregroundAbort).toHaveBeenCalledOnce()
		expect(backgroundAbort).not.toHaveBeenCalled()
	})

	it("stops all children on parent close only for the closing root", async () => {
		const roots = [new ProjectionFakeSession("root-a"), new ProjectionFakeSession("root-b")]
		const { conn } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/acp-subagent-tests",
			sessionFactory: async () => asSession(roots.shift() as ProjectionFakeSession),
			subagentSessionResolver: (agentId) => nativeSessions.get(agentId),
		})
		agents.push(agent)
		setCapabilities(agent, { subagents: {} } as ClientCapabilities)
		await agent.newSession({ cwd: "/workspace/a", mcpServers: [] })
		await agent.newSession({ cwd: "/workspace/b", mcpServers: [] })
		for (const background of [false, true]) {
			createChild(
				agent,
				childEvent("root-a", new ProjectionFakeSession(`child-a-${background}`), {
					background,
					abort: vi.fn(() => ({ accepted: true, stopped: Promise.resolve() })),
				}),
			)
		}
		const otherAbort = vi.fn(() => ({ accepted: true, stopped: Promise.resolve() }))
		createChild(agent, childEvent("root-b", new ProjectionFakeSession("child-b"), { abort: otherAbort }))

		await agent.closeSession({ sessionId: "root-a" })
		const registry = Reflect.get(agent, "subagentRegistry") as { has(childId: string): boolean }
		expect(registry.has("child-b")).toBe(true)
		for (const background of [false, true]) {
			expect(registry.has(`child-a-${background}`)).toBe(false)
		}
		expect(otherAbort).not.toHaveBeenCalled()
		await agent.closeSession({ sessionId: "root-b" })
		expect(otherAbort).toHaveBeenCalledOnce()
	})
})
