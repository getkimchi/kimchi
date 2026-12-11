// Dual-stack wire tests: real SDK clients (v1 and draft v2) negotiate with
// connectAcpProtocols over in-memory ndjson pipes, one core per connection,
// a fake pi session underneath. Covers the migration guide's dual-stack
// checklist (https://agentclientprotocol.com/protocol/v2/migration).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable, Writable } from "node:stream"
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable"
import * as v1 from "@agentclientprotocol/sdk/unstable"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent"
import { afterEach, describe, expect, it } from "vitest"
import { asSession, EventedFakeAgentSession } from "../__mocks__/fake-agent-session.js"
import { connectAcpProtocols, type KimchiAcpAgent, type RunAcpOptions } from "../server.js"
import { encodeCwdDir } from "../session-file.js"
import { userMessageIdForTimestamp } from "./translate.js"

const INSERTED_AT = Date.UTC(2026, 11, 1, 12, 0, 0, 0)

interface Pipes {
	agentStream: v1.Stream
	clientWritable: WritableStream<Uint8Array>
	clientReadable: ReadableStream<Uint8Array>
	close(): void
}

function pipes(): Pipes {
	const agentToClient = new PassThrough()
	const clientToAgent = new PassThrough()
	return {
		agentStream: v1.ndJsonStream(
			Writable.toWeb(agentToClient) as WritableStream<Uint8Array>,
			Readable.toWeb(clientToAgent) as ReadableStream<Uint8Array>,
		),
		clientWritable: Writable.toWeb(clientToAgent) as WritableStream<Uint8Array>,
		clientReadable: Readable.toWeb(agentToClient) as ReadableStream<Uint8Array>,
		close: () => {
			clientToAgent.end()
			agentToClient.end()
		},
	}
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function startAgent(fake: EventedFakeAgentSession, overrides: Partial<RunAcpOptions> = {}) {
	const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-v2-"))
	const io = pipes()
	const cores: KimchiAcpAgent[] = []
	connectAcpProtocols(
		io.agentStream,
		{ extensionFactories: [], agentDir, sessionFactory: async () => asSession(fake), ...overrides },
		(core) => cores.push(core),
	)
	cleanups.push(async () => {
		io.close()
		for (const core of cores) await core.shutdown().catch(() => {})
		rmSync(agentDir, { recursive: true, force: true })
	})
	return { io, cores, agentDir }
}

/** Leave a session file where the core looks for persisted sessions (pi writes `<timestamp>_<id>.jsonl`). */
function persistSession(agentDir: string, cwd: string, sessionId: string): void {
	const dir = join(agentDir, "sessions", encodeCwdDir(cwd))
	mkdirSync(dir, { recursive: true })
	writeFileSync(join(dir, `2026-12-01T12-00-00-000Z_${sessionId}.jsonl`), "")
}

interface V2Client {
	agent: v2.ClientContext
	updates: v2.SessionUpdate[]
	permissionRequests: v2.RequestPermissionRequest[]
}

function connectV2(io: Pipes): V2Client {
	const updates: v2.SessionUpdate[] = []
	const permissionRequests: v2.RequestPermissionRequest[] = []
	const connection = v2
		.client()
		.onNotification(v2.methods.client.session.update, ({ params }) => {
			updates.push(params.update)
		})
		.onRequest(v2.methods.client.session.requestPermission, ({ params }) => {
			permissionRequests.push(params)
			return { outcome: { outcome: "selected", optionId: params.options[0]?.optionId ?? "" } }
		})
		.connect(v2.ndJsonStream(io.clientWritable, io.clientReadable))
	cleanups.push(() => connection.close())
	return { agent: connection.agent, updates, permissionRequests }
}

async function initializeV2(client: V2Client): Promise<v2.InitializeResponse> {
	return client.agent.request(v2.methods.agent.initialize, {
		protocolVersion: 2,
		info: { name: "test-client", version: "1.0.0" },
		capabilities: {},
	})
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const start = Date.now()
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition")
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
}

function userMessage(text: string, timestamp = INSERTED_AT): AgentSessionEvent {
	return {
		type: "message_start",
		message: { role: "user", content: [{ type: "text", text }], timestamp },
	} as AgentSessionEvent
}

function textDelta(delta: string): AgentSessionEvent {
	return {
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta, contentIndex: 0, partial: {} as AssistantMessage },
		message: {} as AssistantMessage,
	} as AgentSessionEvent
}

const agentEnd: AgentSessionEvent = { type: "agent_end", messages: [], willRetry: false }

function stateUpdates(updates: v2.SessionUpdate[]): string[] {
	return updates.flatMap((u) =>
		u.sessionUpdate === "state_update"
			? [`${String(u.state)}${"stopReason" in u && u.stopReason ? `:${String(u.stopReason)}` : ""}`]
			: [],
	)
}

describe("ACP version negotiation", () => {
	it("serves the unchanged v1 surface to a v1 client", async () => {
		const { io } = startAgent(new EventedFakeAgentSession("s1"))
		const connection = v1.client().connect(v1.ndJsonStream(io.clientWritable, io.clientReadable))
		cleanups.push(() => connection.close())

		const init = await connection.agent.request(v1.methods.agent.initialize, {
			protocolVersion: v1.PROTOCOL_VERSION,
			clientCapabilities: {},
		})

		expect(init.protocolVersion).toBe(1)
		expect(init.agentInfo?.name).toBe("kimchi")
		expect(init.agentCapabilities?.loadSession).toBe(true)
	})

	it("serves v2 to a v2 client", async () => {
		const { io } = startAgent(new EventedFakeAgentSession("s1"))
		const client = connectV2(io)

		const init = await initializeV2(client)

		expect(init.protocolVersion).toBe(2)
		expect(init.info.name).toBe("kimchi")
		expect(init.capabilities?.session?.mcp).toMatchObject({ stdio: {}, http: {} })
		expect(init.authMethods?.length).toBeGreaterThan(0)
		for (const method of init.authMethods ?? []) {
			expect(method).toEqual(expect.objectContaining({ methodId: expect.any(String), type: expect.any(String) }))
		}
	})

	it("selects v2 for a client requesting a newer version", async () => {
		const { io } = startAgent(new EventedFakeAgentSession("s1"))
		const writer = io.clientWritable.getWriter()
		const reader = io.clientReadable.getReader()
		const decoder = new TextDecoder()
		await writer.write(
			new TextEncoder().encode(
				`${JSON.stringify({
					jsonrpc: "2.0",
					id: 0,
					method: "initialize",
					params: { protocolVersion: 99, info: { name: "future", version: "9" }, capabilities: {} },
				})}\n`,
			),
		)
		let text = ""
		while (!text.includes("\n")) {
			const chunk = (await reader.read()).value
			if (chunk) text += decoder.decode(chunk, { stream: true })
		}
		expect(JSON.parse(text.split("\n")[0] ?? "{}").result.protocolVersion).toBe(2)
		reader.releaseLock()
		writer.releaseLock()
	})
})

describe("ACP v2 prompt lifecycle", () => {
	it("acknowledges insertion with the user message id and reports completion through state updates", async () => {
		const fake = new EventedFakeAgentSession("s1")
		fake.promptImpl = async (text) => {
			fake.emit({ type: "agent_start" })
			fake.emit(userMessage(text))
			fake.emit(textDelta("hi there"))
			fake.emit(agentEnd)
		}
		const { io } = startAgent(fake)
		const client = connectV2(io)
		await initializeV2(client)
		const { sessionId } = await client.agent.request(v2.methods.agent.session.new, { cwd: "/tmp" })

		const response = await client.agent.request(v2.methods.agent.session.prompt, {
			sessionId,
			prompt: [{ type: "text", text: "hello" }],
		})

		expect(response.messageId).toBe(userMessageIdForTimestamp(INSERTED_AT))
		await waitFor(() => stateUpdates(client.updates).includes("idle:end_turn"))
		expect(stateUpdates(client.updates)).toEqual(["running", "idle:end_turn"])
		const kinds = client.updates.map((u) => u.sessionUpdate)
		expect(kinds.indexOf("user_message")).toBeLessThan(kinds.indexOf("agent_message_chunk"))
		expect(client.updates.find((u) => u.sessionUpdate === "user_message")).toEqual({
			sessionUpdate: "user_message",
			messageId: response.messageId,
			content: [{ type: "text", text: "hello" }],
		})
		const chunk = client.updates.find((u) => u.sessionUpdate === "agent_message_chunk")
		expect(chunk).toMatchObject({ messageId: expect.any(String), content: { type: "text", text: "hi there" } })
	})

	it("reports a failure after insertion as idle with the error stop reason", async () => {
		const fake = new EventedFakeAgentSession("s1")
		fake.promptImpl = async (text) => {
			fake.emit({ type: "agent_start" })
			fake.emit(userMessage(text))
			throw new Error("model exploded")
		}
		const { io } = startAgent(fake)
		const client = connectV2(io)
		await initializeV2(client)
		const { sessionId } = await client.agent.request(v2.methods.agent.session.new, { cwd: "/tmp" })

		const response = await client.agent.request(v2.methods.agent.session.prompt, {
			sessionId,
			prompt: [{ type: "text", text: "go" }],
		})

		expect(response.messageId).toBe(userMessageIdForTimestamp(INSERTED_AT))
		await waitFor(() => stateUpdates(client.updates).includes("idle:error"))
		const idle = client.updates.find((u) => u.sessionUpdate === "state_update" && u.state === "idle")
		expect(idle).toMatchObject({ stopReason: "error", error: { message: expect.stringContaining("model exploded") } })
	})

	it("holds a prompt sent during active work and answers it -32800 when cancelled before insertion", async () => {
		const fake = new EventedFakeAgentSession("s1")
		let release!: () => void
		const blocked = new Promise<void>((resolve) => {
			release = resolve
		})
		fake.abortImpl = async () => release()
		fake.promptImpl = async (text) => {
			fake.emit({ type: "agent_start" })
			fake.emit(userMessage(text))
			await blocked
			fake.emit(agentEnd)
		}
		const { io } = startAgent(fake)
		const client = connectV2(io)
		await initializeV2(client)
		const { sessionId } = await client.agent.request(v2.methods.agent.session.new, { cwd: "/tmp" })

		const first = await client.agent.request(v2.methods.agent.session.prompt, {
			sessionId,
			prompt: [{ type: "text", text: "first" }],
		})
		const held = client.agent.request(v2.methods.agent.session.prompt, {
			sessionId,
			prompt: [{ type: "text", text: "second" }],
		})
		await new Promise((resolve) => setTimeout(resolve, 20))
		await client.agent.notify(v2.methods.agent.session.cancel, { sessionId })

		await expect(held).rejects.toMatchObject({ code: -32800 })
		expect(first.messageId).toBe(userMessageIdForTimestamp(INSERTED_AT))
		await waitFor(() => stateUpdates(client.updates).includes("idle:cancelled"))
		// The held prompt never reached pi.
		expect(fake.promptCalls).toEqual(["first"])
	})

	it("answers -32002 for a prompt naming an unknown session", async () => {
		const { io } = startAgent(new EventedFakeAgentSession("s1"))
		const client = connectV2(io)
		await initializeV2(client)

		await expect(
			client.agent.request(v2.methods.agent.session.prompt, {
				sessionId: "nope",
				prompt: [{ type: "text", text: "x" }],
			}),
		).rejects.toMatchObject({ code: -32002, data: { sessionId: "nope" } })
	})

	it("rejects v1-only methods on a v2 connection", async () => {
		const { io } = startAgent(new EventedFakeAgentSession("s1"))
		const client = connectV2(io)
		await initializeV2(client)
		const { sessionId } = await client.agent.request(v2.methods.agent.session.new, { cwd: "/tmp" })

		await expect(client.agent.request("session/set_model", { sessionId, modelId: "x" })).rejects.toMatchObject({
			code: -32601,
		})
		await expect(client.agent.request("session/load", { sessionId, cwd: "/tmp" })).rejects.toMatchObject({
			code: -32601,
		})
	})
})

describe("ACP v2 session resume", () => {
	it("replays history with emptying primers, then replay_complete and a state snapshot", async () => {
		const loaded = new EventedFakeAgentSession("stored")
		const history = [
			{
				type: "message",
				message: { role: "user", content: [{ type: "text", text: "earlier" }], timestamp: INSERTED_AT },
			},
		]
		loaded.sessionManager = {
			...loaded.sessionManager,
			getEntries: () => history,
			getBranch: () => history,
		} as typeof loaded.sessionManager
		const { io, agentDir } = startAgent(new EventedFakeAgentSession("s1"), {
			sessionLoader: async () => asSession(loaded),
		})
		persistSession(agentDir, "/tmp", "stored")
		const client = connectV2(io)
		await initializeV2(client)

		const response = await client.agent.request(v2.methods.agent.session.resume, {
			sessionId: "stored",
			cwd: "/tmp",
			replayFrom: { type: "start" },
		})

		expect(response.configOptions?.every((option) => "configId" in option)).toBe(true)
		const kinds = client.updates.map((u) => u.sessionUpdate)
		const messageId = userMessageIdForTimestamp(INSERTED_AT)
		expect(client.updates.slice(0, 2)).toEqual([
			{ sessionUpdate: "user_message", messageId, content: [] },
			expect.objectContaining({ sessionUpdate: "user_message_chunk", messageId }),
		])
		expect(kinds.indexOf("replay_complete")).toBeLessThan(kinds.indexOf("state_update"))
		// The session's title/activity are re-announced before the response.
		expect(kinds).toContain("session_info_update")
		expect(client.updates.find((u) => u.sessionUpdate === "state_update")).toEqual({
			sessionUpdate: "state_update",
			state: "idle",
		})
	})

	it("rejects an unsupported replay cursor with -32602", async () => {
		const { io } = startAgent(new EventedFakeAgentSession("s1"))
		const client = connectV2(io)
		await initializeV2(client)

		await expect(
			client.agent.request(v2.methods.agent.session.resume, {
				sessionId: "stored",
				cwd: "/tmp",
				replayFrom: { type: "_com.example/from_entry" },
			}),
		).rejects.toMatchObject({ code: -32602 })
	})
})

describe("ACP v2 session setup and close contracts", () => {
	async function ready(fake = new EventedFakeAgentSession("s1")) {
		const started = startAgent(fake)
		const client = connectV2(started.io)
		await initializeV2(client)
		return { ...started, client, fake }
	}

	it("rejects a relative cwd on new, resume and the list filter with -32602", async () => {
		const { client } = await ready()

		await expect(client.agent.request(v2.methods.agent.session.new, { cwd: "relative/dir" })).rejects.toMatchObject({
			code: -32602,
		})
		await expect(
			client.agent.request(v2.methods.agent.session.resume, { sessionId: "x", cwd: "relative/dir" }),
		).rejects.toMatchObject({ code: -32602 })
		await expect(client.agent.request(v2.methods.agent.session.list, { cwd: "relative/dir" })).rejects.toMatchObject({
			code: -32602,
		})
	})

	it("answers -32002 when resuming a session that does not exist", async () => {
		const { client } = await ready()

		await expect(
			client.agent.request(v2.methods.agent.session.resume, { sessionId: "ghost", cwd: "/tmp" }),
		).rejects.toMatchObject({ code: -32002, data: { sessionId: "ghost" } })
	})

	it("closes idempotently: unknown and already-closed sessions succeed", async () => {
		const { client } = await ready()
		const { sessionId } = await client.agent.request(v2.methods.agent.session.new, { cwd: "/tmp" })

		await expect(client.agent.request(v2.methods.agent.session.close, { sessionId })).resolves.toEqual({})
		await expect(client.agent.request(v2.methods.agent.session.close, { sessionId })).resolves.toEqual({})
		await expect(client.agent.request(v2.methods.agent.session.close, { sessionId: "never" })).resolves.toEqual({})
	})

	it("sends the lists on the session/new response, not as updates before it", async () => {
		const { client } = await ready()
		const created = await client.agent.request(v2.methods.agent.session.new, { cwd: "/tmp" })
		await new Promise((resolve) => setTimeout(resolve, 30))

		expect(created.configOptions?.length).toBeGreaterThan(0)
		expect(client.updates.filter((u) => u.sessionUpdate === "config_option_update")).toEqual([])
		expect(client.updates.filter((u) => u.sessionUpdate === "available_commands_update")).toEqual([])
	})
})

describe("ACP v2 prompt idempotency keys", () => {
	function scriptedFake() {
		const fake = new EventedFakeAgentSession("s1")
		fake.promptImpl = async (text) => {
			fake.emit({ type: "agent_start" })
			fake.emit(userMessage(text))
			fake.emit(agentEnd)
		}
		return fake
	}

	it("answers a retry with the original messageId without a second insertion", async () => {
		const fake = scriptedFake()
		const { io } = startAgent(fake)
		const client = connectV2(io)
		await initializeV2(client)
		const { sessionId } = await client.agent.request(v2.methods.agent.session.new, { cwd: "/tmp" })
		const request = { sessionId, prompt: [{ type: "text" as const, text: "once" }], idempotencyKey: "key-1" }

		const first = await client.agent.request(v2.methods.agent.session.prompt, request)
		await waitFor(() => stateUpdates(client.updates).includes("idle:end_turn"))
		const retry = await client.agent.request(v2.methods.agent.session.prompt, request)

		expect(retry).toEqual(first)
		expect(fake.promptCalls).toEqual(["once"])
		expect(client.updates.filter((u) => u.sessionUpdate === "user_message")).toHaveLength(1)
	})

	it("rejects a recorded key sent with a different prompt (-32602) and keeps the original recorded", async () => {
		const fake = scriptedFake()
		const { io } = startAgent(fake)
		const client = connectV2(io)
		await initializeV2(client)
		const { sessionId } = await client.agent.request(v2.methods.agent.session.new, { cwd: "/tmp" })
		const first = await client.agent.request(v2.methods.agent.session.prompt, {
			sessionId,
			prompt: [{ type: "text", text: "original" }],
			idempotencyKey: "key-2",
		})
		await waitFor(() => stateUpdates(client.updates).includes("idle:end_turn"))

		await expect(
			client.agent.request(v2.methods.agent.session.prompt, {
				sessionId,
				prompt: [{ type: "text", text: "different" }],
				idempotencyKey: "key-2",
			}),
		).rejects.toMatchObject({ code: -32602 })
		await expect(
			client.agent.request(v2.methods.agent.session.prompt, {
				sessionId,
				prompt: [{ type: "text", text: "original" }],
				idempotencyKey: "key-2",
			}),
		).resolves.toEqual(first)
		expect(fake.promptCalls).toEqual(["original"])
	})
})

describe("ACP v2 fork and subagents", () => {
	async function ready() {
		const started = startAgent(new EventedFakeAgentSession("s1"))
		const client = connectV2(started.io)
		const init = await initializeV2(client)
		return { ...started, client, init }
	}

	it("advertises session.fork and validates session/fork requests", async () => {
		const { client, init } = await ready()

		expect(init.capabilities?.session?.fork).toEqual({})
		await expect(
			client.agent.request(v2.methods.agent.session.fork, { sessionId: "x", cwd: "relative" }),
		).rejects.toMatchObject({ code: -32602 })
		await expect(
			client.agent.request(v2.methods.agent.session.fork, { sessionId: "ghost", cwd: "/tmp" }),
		).rejects.toMatchObject({ code: -32002, data: { sessionId: "ghost" } })
	})

	it("turns the core's subagent gate on without any client capability", async () => {
		const { cores, client } = await ready()
		await client.agent.request(v2.methods.agent.session.new, { cwd: "/tmp" })

		const core = cores[0]
		expect(core).toBeDefined()
		// The v1 opt-in is implied by negotiating v2: initialize sent `subagents: {}` to the core.
		expect(JSON.stringify((core as unknown as { clientCapabilities?: unknown }).clientCapabilities)).toContain(
			'"subagents":{}',
		)
	})

	it("refuses restricted requests that name a child session with -32602", async () => {
		const { cores, client } = await ready()
		const { sessionId } = await client.agent.request(v2.methods.agent.session.new, { cwd: "/tmp" })
		// The core announces a child through the session/update path; the adapter learns it from there.
		const core = cores[0] as unknown as { send(notification: unknown): void }
		core.send({
			sessionId,
			update: { sessionUpdate: "subagent_update", sessionId: "child-1", state: { state: "running" } },
		})
		await waitFor(() => client.updates.some((u) => u.sessionUpdate === "subagent_update"))

		for (const request of [
			() =>
				client.agent.request(v2.methods.agent.session.prompt, {
					sessionId: "child-1",
					prompt: [{ type: "text", text: "x" }],
				}),
			() => client.agent.request(v2.methods.agent.session.close, { sessionId: "child-1" }),
			() => client.agent.request(v2.methods.agent.session.resume, { sessionId: "child-1", cwd: "/tmp" }),
			() => client.agent.request(v2.methods.agent.session.fork, { sessionId: "child-1", cwd: "/tmp" }),
		]) {
			await expect(request()).rejects.toMatchObject({ code: -32602 })
		}
		// The mirrored state also arrives as the child's own state_update.
		await waitFor(() => stateUpdates(client.updates).includes("running"))
	})
})
