import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable, Writable } from "node:stream"
import {
	type ClientConnection,
	agent as createAgentApp,
	client as createClient,
	methods,
	ndJsonStream,
	PROTOCOL_VERSION,
	type Stream,
} from "@agentclientprotocol/sdk/unstable"
import { afterEach, describe, expect, it } from "vitest"
import { BaseFakeAgentSession, makeAcpSessionFactory } from "./__mocks__/fake-agent-session.js"
import { createRecordingConnection } from "./__mocks__/recording-connection.js"
import { KimchiAcpAgent, registerAcpAgentHandlers } from "./server.js"
import { encodeCwdDir } from "./session-file.js"
import { setPersistedSessionTitle } from "./session-title.js"

class FakeAgentSession extends BaseFakeAgentSession {
	// The ACP server reads the stored name back to answer the canonical
	// method with the title it actually persisted.
	sessionName: string | undefined
	constructor(sessionId: string) {
		super(sessionId)
		this.sessionManager = {
			...this.sessionManager,
			getSessionName: () => this.sessionName,
		}
	}
}

const directories: string[] = []
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function makeAgent(session: FakeAgentSession, agentDir = "/tmp/fake-agent-dir") {
	const { conn, updates } = createRecordingConnection()
	const agent = new KimchiAcpAgent(conn, {
		extensionFactories: [],
		agentDir,
		sessionFactory: makeAcpSessionFactory(session),
	})
	return { agent, updates }
}

/** Record the name the server persisted, the way pi's session manager does. */
function trackStoredName(session: FakeAgentSession): void {
	session.setSessionName.mockImplementation((name: string) => {
		session.sessionName = name
	})
}

/** A saved session file that looks like one pi wrote: header plus one message. */
function writeSavedSession(agentDir: string, sessionId: string): string {
	const cwd = join(agentDir, "project")
	const sessionDir = join(agentDir, "sessions", encodeCwdDir(cwd))
	mkdirSync(sessionDir, { recursive: true })
	const path = join(sessionDir, `2026-12-11T00-00-00-000Z_${sessionId}.jsonl`)
	const header = {
		type: "session",
		version: 3,
		id: sessionId,
		timestamp: "2026-12-11T00:00:00.000Z",
		cwd,
	}
	const message = {
		type: "message",
		id: "entry0001",
		parentId: null,
		timestamp: "2026-12-11T00:00:01.000Z",
		message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
	}
	writeFileSync(path, `${[header, message].map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8")
	return path
}

describe("ACP session/set_title", () => {
	it("renames a live session and returns the stored title", async () => {
		const session = new FakeAgentSession("sess-1")
		trackStoredName(session)
		const { agent } = makeAgent(session)
		await agent.initialize({ protocolVersion: 1 })
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		const response = await agent.setSessionTitle({ sessionId: "sess-1", title: "Fix the login bug" })

		expect(response).toEqual({ title: "Fix the login bug" })
		expect(session.sessionName).toBe("Fix the login bug")
	})

	it("returns the normalized title", async () => {
		const session = new FakeAgentSession("sess-1")
		trackStoredName(session)
		const { agent } = makeAgent(session)
		await agent.initialize({ protocolVersion: 1 })
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		const response = await agent.setSessionTitle({ sessionId: "sess-1", title: "  Fix   the\nlogin bug  " })

		expect(response).toEqual({ title: "Fix the login bug" })
		expect(session.sessionName).toBe("Fix the login bug")
	})

	it("rejects an empty title with -32602", async () => {
		const session = new FakeAgentSession("sess-1")
		const { agent } = makeAgent(session)
		await agent.initialize({ protocolVersion: 1 })
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		await expect(agent.setSessionTitle({ sessionId: "sess-1", title: "   " })).rejects.toMatchObject({
			code: -32602,
		})
	})

	it("rejects a title over the length limit with -32602", async () => {
		const session = new FakeAgentSession("sess-1")
		const { agent } = makeAgent(session)
		await agent.initialize({ protocolVersion: 1 })
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		await expect(agent.setSessionTitle({ sessionId: "sess-1", title: "a".repeat(300) })).rejects.toMatchObject({
			code: -32602,
		})
	})

	it("returns -32002 for a session that does not exist", async () => {
		const session = new FakeAgentSession("sess-1")
		const { agent } = makeAgent(session)
		await agent.initialize({ protocolVersion: 1 })

		await expect(agent.setSessionTitle({ sessionId: "missing", title: "My Session" })).rejects.toMatchObject({
			code: -32002,
			data: { sessionId: "missing" },
		})
	})

	it("renames a persisted session that is not live on this connection", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-"))
		directories.push(agentDir)
		const path = writeSavedSession(agentDir, "saved-1")

		const session = new FakeAgentSession("sess-1")
		const { agent } = makeAgent(session, agentDir)
		await agent.initialize({ protocolVersion: 1 })

		const response = await agent.setSessionTitle({ sessionId: "saved-1", title: "Renamed while closed" })

		expect(response).toEqual({ title: "Renamed while closed" })
		const entries = readFileSync(path, "utf-8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
		const info = entries.find((entry) => entry.type === "session_info")
		expect(info).toMatchObject({ type: "session_info", name: "Renamed while closed", parentId: "entry0001" })
		// The transcript is untouched: only the session_info entry was added.
		expect(entries).toHaveLength(3)
		expect(entries.filter((entry) => entry.type === "message")).toHaveLength(1)
	})

	it("advertises the title capability at initialize", async () => {
		const session = new FakeAgentSession("sess-1")
		const { agent } = makeAgent(session)
		const response = await agent.initialize({ protocolVersion: 1 })

		expect(response.agentCapabilities?.sessionCapabilities?.title).toEqual({})
	})
})

describe("session/set_title over the wire", () => {
	let connection: ClientConnection | undefined

	afterEach(() => {
		connection?.close()
		connection = undefined
	})

	/** Wire the production handler registration to a real client over NDJSON. */
	function wireUp(session: FakeAgentSession): ClientConnection["agent"] {
		const agentToClient = new PassThrough()
		const clientToAgent = new PassThrough()
		const agentStream: Stream = ndJsonStream(
			Writable.toWeb(agentToClient) as WritableStream<Uint8Array>,
			Readable.toWeb(clientToAgent) as ReadableStream<Uint8Array>,
		)
		const clientStream: Stream = ndJsonStream(
			Writable.toWeb(clientToAgent) as WritableStream<Uint8Array>,
			Readable.toWeb(agentToClient) as ReadableStream<Uint8Array>,
		)
		let kimchi: KimchiAcpAgent
		const agentApp = createAgentApp().onConnect(({ client }) => {
			kimchi = new KimchiAcpAgent(client, {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: makeAcpSessionFactory(session),
			})
		})
		registerAcpAgentHandlers(agentApp, () => kimchi)
		agentApp.connect(agentStream)
		const clientApp = createClient()
			.onNotification(methods.client.session.update, () => {})
			.onRequest(methods.client.session.requestPermission, () => ({
				outcome: { outcome: "cancelled" as const },
			}))
		connection = clientApp.connect(clientStream)
		return connection.agent
	}

	it("renames a live session and returns the stored title", async () => {
		const session = new FakeAgentSession("wire-session")
		trackStoredName(session)
		const client = wireUp(session)

		await client.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
		const { sessionId } = await client.request(methods.agent.session.new, { cwd: "/tmp", mcpServers: [] })

		const result = await client.request(methods.agent.session.setTitle, {
			sessionId,
			title: "Renamed over the wire",
		})

		expect(result).toEqual({ title: "Renamed over the wire" })
		expect(session.sessionName).toBe("Renamed over the wire")
	})

	it("fails with -32002 for a session that does not exist", async () => {
		const session = new FakeAgentSession("wire-session")
		const client = wireUp(session)

		await client.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })

		await expect(
			client.request(methods.agent.session.setTitle, { sessionId: "missing", title: "Nope" }),
		).rejects.toMatchObject({ code: -32002 })
	})

	it("fails with -32602 for an empty title", async () => {
		const session = new FakeAgentSession("wire-session")
		const client = wireUp(session)

		await client.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
		const { sessionId } = await client.request(methods.agent.session.new, { cwd: "/tmp", mcpServers: [] })

		await expect(client.request(methods.agent.session.setTitle, { sessionId, title: "   " })).rejects.toMatchObject({
			code: -32602,
		})
	})
})

describe("setPersistedSessionTitle", () => {
	it("returns null when no session file matches the id", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-missing-"))
		directories.push(agentDir)

		expect(setPersistedSessionTitle(agentDir, "nope", "Title")).toBeNull()
	})

	it("appends the entry to the newest session_info wins the title", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-twice-"))
		directories.push(agentDir)
		const path = writeSavedSession(agentDir, "saved-2")

		setPersistedSessionTitle(agentDir, "saved-2", "First")
		setPersistedSessionTitle(agentDir, "saved-2", "Second")

		const entries = readFileSync(path, "utf-8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
		const names = entries.filter((entry) => entry.type === "session_info").map((entry) => entry.name)
		expect(names).toEqual(["First", "Second"])
	})
})
