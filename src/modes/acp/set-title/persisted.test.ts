import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent"
import { afterEach, describe, expect, it, vi } from "vitest"
import { asSession, BaseFakeAgentSession, makeAcpSessionFactory } from "../__mocks__/fake-agent-session.js"
import { createRecordingConnection } from "../__mocks__/recording-connection.js"
import { KimchiAcpAgent, registerAcpAgentHandlers } from "../server.js"
import { encodeCwdDir } from "../session-file.js"
import type { SubagentSessionCreatedEvent } from "../subagents.js"
import { appendSessionTitle, findSessionPathById, setPersistedSessionTitle } from "./persisted.js"

const canDenyDirectoryRead = process.platform !== "win32" && (process.getuid?.() ?? 0) !== 0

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

/** A manually released loader barrier for rename/load race regressions. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void
	const promise = new Promise<void>((done) => {
		resolve = done
	})
	return { promise, resolve }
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

	it("rejects a persisted subagent session without mutating its file", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-child-"))
		directories.push(agentDir)
		const path = writeSavedSession(agentDir, "child-session")
		const before = readFileSync(path, "utf8")
		const root = new FakeAgentSession("root-session")
		const { agent } = makeAgent(root, agentDir)
		await agent.initialize({ protocolVersion: 1, clientCapabilities: { subagents: {} } })
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		const child = new FakeAgentSession("child-session")
		const event: SubagentSessionCreatedEvent = {
			agentId: "child-run",
			sessionId: child.sessionId,
			parentSessionId: root.sessionId,
			toolCallId: "agent-call",
			prompt: "Investigate",
			description: "Child investigation",
			cwd: "/tmp/child",
			visibility: "user",
			remote: false,
			status: "running",
			background: false,
			agentSession: asSession(child),
		}
		Reflect.get(agent, "onSubagentSessionCreated").call(agent, event)

		await expect(
			agent.setSessionTitle({ sessionId: child.sessionId, title: "Must not persist" }),
		).rejects.toMatchObject({
			code: -32602,
		})
		expect(readFileSync(path, "utf8")).toBe(before)
		expect(child.setSessionName).not.toHaveBeenCalled()
	})

	it("applies a rename through the runtime when it overlaps a successful load", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-loading-"))
		directories.push(agentDir)
		writeSavedSession(agentDir, "loading-session")
		const loaded = new FakeAgentSession("loading-session")
		trackStoredName(loaded)
		const started = deferred()
		const release = deferred()
		const { conn } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir,
			sessionFactory: makeAcpSessionFactory(loaded),
			sessionLoader: async () => {
				started.resolve()
				await release.promise
				return asSession(loaded)
			},
		})

		const loading = agent.loadSession({ sessionId: loaded.sessionId, cwd: "/tmp", mcpServers: [] })
		await started.promise
		let renameSettled = false
		const renaming = agent.setSessionTitle({ sessionId: loaded.sessionId, title: "Renamed during load" }).then(
			(value) => {
				renameSettled = true
				return value
			},
			(error: unknown) => {
				renameSettled = true
				throw error
			},
		)
		await new Promise<void>((resolve) => setImmediate(resolve))
		const settledBeforeLoad = renameSettled
		release.resolve()

		await Promise.all([loading, renaming])
		expect(settledBeforeLoad).toBe(false)
		expect(loaded.setSessionName).toHaveBeenCalledWith("Renamed during load")
		expect(loaded.sessionName).toBe("Renamed during load")
	})

	it("persists a rename after an overlapping load fails", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-load-failure-"))
		directories.push(agentDir)
		const path = writeSavedSession(agentDir, "failed-load-session")
		const started = deferred()
		const release = deferred()
		const { conn } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir,
			sessionFactory: makeAcpSessionFactory(new FakeAgentSession("unused")),
			sessionLoader: async () => {
				started.resolve()
				await release.promise
				throw new Error("load failed")
			},
		})

		const loading = agent.loadSession({ sessionId: "failed-load-session", cwd: "/tmp", mcpServers: [] })
		await started.promise
		let renameSettled = false
		const renaming = agent
			.setSessionTitle({ sessionId: "failed-load-session", title: "Durable fallback" })
			.then((value) => {
				renameSettled = true
				return value
			})
		await new Promise<void>((resolve) => setImmediate(resolve))
		const settledBeforeLoad = renameSettled
		release.resolve()

		await expect(loading).rejects.toThrow("load failed")
		await expect(renaming).resolves.toEqual({ title: "Durable fallback" })
		expect(settledBeforeLoad).toBe(false)
		expect(parseSessionEntries(readFileSync(path, "utf8")).at(-1)).toMatchObject({
			type: "session_info",
			name: "Durable fallback",
		})
	})

	it("renames every session returned by an unscoped list from the configured root", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-unscoped-"))
		directories.push(agentDir)
		const path = writeSavedSession(agentDir, "saved-unscoped")
		const { agent } = makeAgent(new FakeAgentSession("unused"), agentDir)

		const { sessions } = await agent.listSessions({})
		expect(sessions.map((session) => session.sessionId)).toContain("saved-unscoped")
		await expect(agent.setSessionTitle({ sessionId: "saved-unscoped", title: "Unscoped rename" })).resolves.toEqual({
			title: "Unscoped rename",
		})
		expect(parseSessionEntries(readFileSync(path, "utf8")).at(-1)).toMatchObject({
			type: "session_info",
			name: "Unscoped rename",
		})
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
	it("propagates a sessions-root failure instead of reporting an unknown session", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-root-error-"))
		directories.push(agentDir)
		const rootFile = join(agentDir, "not-a-directory")
		writeFileSync(rootFile, "not a sessions directory", "utf8")

		await expect(findSessionPathById(rootFile, "saved-1")).rejects.toMatchObject({ code: "ENOTDIR" })
	})

	it.runIf(canDenyDirectoryRead)(
		"scans healthy directories but preserves an unreadable-directory failure",
		async () => {
			const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-dir-error-"))
			directories.push(agentDir)
			const path = writeSavedSession(agentDir, "saved-readable")
			const sessionsRoot = join(agentDir, "sessions")
			const blocked = join(sessionsRoot, "000-blocked")
			mkdirSync(blocked, { recursive: true })
			chmodSync(blocked, 0o000)
			try {
				await expect(findSessionPathById(sessionsRoot, "saved-readable")).resolves.toBe(path)
				await expect(findSessionPathById(sessionsRoot, "missing")).rejects.toMatchObject({ code: "EACCES" })
			} finally {
				chmodSync(blocked, 0o700)
			}
		},
	)

	it("returns null when no session file matches the id", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-missing-"))
		directories.push(agentDir)

		await expect(setPersistedSessionTitle(agentDir, "nope", "Title")).resolves.toBeNull()
	})

	it("preserves a valid final record without a trailing newline", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-unterminated-"))
		directories.push(agentDir)
		const path = writeSavedSession(agentDir, "saved-unterminated")
		writeFileSync(path, readFileSync(path, "utf8").trimEnd(), "utf8")
		const sessionDir = join(path, "..")

		await setPersistedSessionTitle(agentDir, "saved-unterminated", "Recovered title")

		const [listed] = await SessionManager.list(join(agentDir, "project"), sessionDir)
		expect(listed).toMatchObject({ name: "Recovered title", messageCount: 1 })
	})

	it("keeps a new title separate from a partial trailing record", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-partial-"))
		directories.push(agentDir)
		const path = writeSavedSession(agentDir, "saved-partial")
		const sessionDir = join(path, "..")
		writeFileSync(path, `${readFileSync(path, "utf8")}{"type":"message","id":"truncated`, "utf8")

		await setPersistedSessionTitle(agentDir, "saved-partial", "After partial write")

		const [listed] = await SessionManager.list(join(agentDir, "project"), sessionDir)
		expect(listed).toMatchObject({ name: "After partial write", messageCount: 1 })
		expect(parseSessionEntries(readFileSync(path, "utf8")).at(-1)).toMatchObject({
			type: "session_info",
			parentId: "entry0001",
			name: "After partial write",
		})
	})

	it("streams large Pi messages without JSON-parsing their bodies", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-large-"))
		directories.push(agentDir)
		const path = writeSavedSession(agentDir, "saved-large")
		const [header, message] = readFileSync(path, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
		message.message.content[0].text = "x".repeat(2 * 1024 * 1024)
		writeFileSync(path, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`, "utf8")
		const parse = vi.spyOn(JSON, "parse")
		try {
			await appendSessionTitle(path, "Large session")
			expect(parse).not.toHaveBeenCalled()
		} finally {
			parse.mockRestore()
		}

		const appended = parseSessionEntries(readFileSync(path, "utf8")).at(-1)
		expect(appended).toMatchObject({ type: "session_info", parentId: "entry0001", name: "Large session" })
		expect(appended?.type === "session_info" && appended.id).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
		)
	})

	it("uses the same session_info shape as pi", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-parity-"))
		directories.push(agentDir)
		const path = writeSavedSession(agentDir, "saved-parity")
		const original = readFileSync(path, "utf8")
		const pi = SessionManager.inMemory(join(agentDir, "project"), undefined, parseSessionEntries(original))
		pi.appendSessionInfo("Same title")
		const piEntry = pi.getLeafEntry()

		await appendSessionTitle(path, "Same title")
		const appended = parseSessionEntries(readFileSync(path, "utf8")).at(-1)

		expect(appended?.type).toBe("session_info")
		expect(piEntry?.type).toBe("session_info")
		if (appended?.type !== "session_info" || piEntry?.type !== "session_info") {
			throw new Error("Expected both append paths to produce a session_info entry")
		}
		const { id: appendedId, timestamp: appendedTimestamp, ...appendedRest } = appended
		const { id: piId, timestamp: piTimestamp, ...piRest } = piEntry
		expect(appendedRest).toEqual(piRest)
	})

	it("appends the entry to the newest session_info wins the title", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-title-twice-"))
		directories.push(agentDir)
		const path = writeSavedSession(agentDir, "saved-2")

		await setPersistedSessionTitle(agentDir, "saved-2", "First")
		await setPersistedSessionTitle(agentDir, "saved-2", "Second")

		const entries = readFileSync(path, "utf-8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
		const names = entries.filter((entry) => entry.type === "session_info").map((entry) => entry.name)
		expect(names).toEqual(["First", "Second"])
	})
})
