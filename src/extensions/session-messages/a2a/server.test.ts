import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import http from "node:http"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { hashRef, type MessageRequest } from "../peers.js"
import { MAX_FRAME_CHARS, type Reply } from "../transport.js"
import { createA2aServer } from "./server.js"

const cleanup: Array<() => void> = []
afterEach(() => {
	for (const done of cleanup.splice(0)) done()
})

function folder() {
	const dir = mkdtempSync(join(tmpdir(), "ksa-"))
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
	return dir
}

/** An endpoint whose session takes every message, or answers with `reply`; `messages.on` turns them off. */
async function endpoint(reply: Reply = { ok: true }) {
	const dir = folder()
	const delivered: MessageRequest[] = []
	const canceled = vi.fn()
	const forget = vi.fn()
	const messages = { on: true }
	const server = createA2aServer({
		tokenFile: join(dir, "a2a-token"),
		open: () => messages.on,
		mode: () => "default",
		deliver: async (request) => {
			delivered.push(request)
			return reply
		},
		canceled,
		forget,
	})
	const url = (await server.start()) as string
	cleanup.push(() => server.stop())
	const token = readFileSync(join(dir, "a2a-token"), "utf8")
	const post = (body: string, headers: Record<string, string> = {}) =>
		fetch(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"A2A-Version": "1.0",
				Authorization: `Bearer ${token}`,
				...headers,
			},
			body,
		})
	const rpc = async (method: string, params: unknown) =>
		(await (await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }))).json()) as {
			// biome-ignore lint/suspicious/noExplicitAny: the shapes under test
			result?: any
			error?: { code: number; message: string }
		}
	return { server, url, dir, token, post, rpc, delivered, canceled, forget, messages }
}

const send = (text: string, fields: Record<string, unknown> = {}, returnImmediately = true) => ({
	message: { messageId: randomUUID(), role: "ROLE_USER", parts: [{ text }], ...fields },
	configuration: { returnImmediately },
})

it("makes a private 32-byte token once, refuses calls without it, and shows its card to anyone", async () => {
	const { url, dir, token, post } = await endpoint()
	expect(token).toHaveLength(64)
	expect((statSync(join(dir, "a2a-token")).mode & 0o777).toString(8)).toBe("600")
	for (const headers of [{ Authorization: "" }, { Authorization: `Bearer ${token}x` }, { Authorization: token }]) {
		const refused = await post("{}", headers)
		expect([refused.status, refused.headers.get("www-authenticate")]).toEqual([401, "Bearer"])
	}
	const card = await (await fetch(`${url}.well-known/agent-card.json`)).json()
	expect(card).toEqual(
		expect.objectContaining({
			name: "Kimchi",
			supportedInterfaces: [{ url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
			capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
			securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
			securityRequirements: [{ schemes: { bearer: { list: [] } } }],
			defaultInputModes: ["text/plain"],
			defaultOutputModes: ["text/plain"],
			skills: [expect.objectContaining({ id: "message" })],
		}),
	)
	expect(JSON.stringify(card)).not.toContain(homedir())
})

it("starts a working task, hands the message on as an A2A client's, and completes it with the agent's reply", async () => {
	const { server, rpc, delivered } = await endpoint()
	const { result } = await rpc(
		"SendMessage",
		send("Run the tests.", { metadata: { kimchi: { hops: 2, from: { name: "ci" } } } }),
	)
	const { id } = result.task
	expect(result.task.status.state).toBe("TASK_STATE_WORKING")
	expect(delivered).toEqual([
		{
			type: "message",
			from: `ci [${hashRef(id)}]`,
			ref: hashRef(id),
			mode: "default",
			text: "Run the tests.",
			hops: 2,
		},
	])
	const [client] = server.requesters()
	expect(client.ref).toBe(hashRef(id))
	expect(server.reply(client, { ...delivered[0], text: "Tests pass.", replyToken: randomUUID() })).toEqual({ ok: true })
	const done = (await rpc("GetTask", { id })).result
	expect(done.status.state).toBe("TASK_STATE_COMPLETED")
	expect(done.artifacts).toEqual([expect.objectContaining({ parts: [{ text: "Tests pass." }] })])
	expect(server.requesters()).toEqual([])
	expect(server.reply(client, { ...delivered[0], text: "Also." })).toEqual({
		ok: false,
		error: "its A2A task has ended, so it takes no more messages",
	})
	expect((await rpc("SendMessage", send("More?", { taskId: id }))).error?.code).toBe(-32004)
})

it("leaves the task waiting for input on the agent's questions, and hands on the answer as the reply to them", async () => {
	const { server, rpc, delivered } = await endpoint()
	// Blocking, as the spec's default: the call returns once the agent asks.
	const pending = rpc("SendMessage", send("Add express shipping.", {}, false))
	await vi.waitFor(() => expect(delivered).toHaveLength(1))
	const replyToken = randomUUID()
	server.reply(server.requesters()[0], { ...delivered[0], text: "Which price?", replyToken, questions: true })
	const { task } = (await pending).result
	expect(task.status.state).toBe("TASK_STATE_INPUT_REQUIRED")
	expect(task.status.message).toEqual(
		expect.objectContaining({ role: "ROLE_AGENT", parts: [{ text: "Which price?" }] }),
	)
	const answered = await rpc("SendMessage", send("12 euros.", { taskId: task.id }))
	expect(answered.result.task.status.state).toBe("TASK_STATE_WORKING")
	expect(delivered[1]).toEqual(
		expect.objectContaining({ text: "12 euros.", ref: hashRef(task.id), inReplyTo: replyToken }),
	)
	expect((await rpc("SendMessage", send("x", { taskId: task.id, contextId: "other" }))).error?.code).toBe(-32602)
	expect((await rpc("SendMessage", send("x", { taskId: "nope" }))).error?.code).toBe(-32001)
})

it("cancels an open task once and tells the session, and finds no unknown task", async () => {
	const { rpc, canceled } = await endpoint()
	const { id } = (await rpc("SendMessage", send("Wait for it."))).result.task
	expect((await rpc("CancelTask", { id })).result.status.state).toBe("TASK_STATE_CANCELED")
	expect(canceled).toHaveBeenCalledWith(expect.objectContaining({ ref: hashRef(id) }))
	expect((await rpc("CancelTask", { id })).error?.code).toBe(-32002)
	expect((await rpc("GetTask", { id: "nope" })).error?.code).toBe(-32001)
})

it("refuses what it does not take: big bodies, other parts, other methods and versions, bad JSON", async () => {
	const { post, rpc } = await endpoint()
	expect((await post("x".repeat(MAX_FRAME_CHARS + 1))).status).toBe(413)
	expect(
		(await rpc("SendMessage", { message: { messageId: "m", role: "ROLE_USER", parts: [{ url: "https://x/a.png" }] } }))
			.error,
	).toEqual({ code: -32005, message: "Only text parts are supported" })
	expect((await rpc("ListTasks", {})).error?.code).toBe(-32004)
	expect((await rpc("Bogus", {})).error).toEqual({ code: -32601, message: "Method not found" })
	expect((await rpc("SendStreamingMessage", send("x"))).error?.code).toBe(-32004)
	expect((await rpc("CreateTaskPushNotificationConfig", {})).error?.code).toBe(-32003)
	const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "t" } })
	expect((await (await post(body, { "A2A-Version": "0.3" })).json()).error.code).toBe(-32009)
	// No version means 0.3; any 1.0 patch is 1.0.
	expect((await (await post(body, { "A2A-Version": "" })).json()).error.code).toBe(-32009)
	expect((await (await post(body, { "A2A-Version": "1.0.3" })).json()).error.code).toBe(-32001)
	expect((await (await post("{")).json()).error.code).toBe(-32700)
	expect((await (await post("[]")).json()).error.code).toBe(-32600)
})

it("creates no task the session would not take, and forgets every task when it closes", async () => {
	const refused = await endpoint({ ok: false, error: "it has session messages turned off" })
	expect((await refused.rpc("SendMessage", send("Hi."))).error).toEqual({
		code: -32004,
		message: "Not delivered: it has session messages turned off",
	})
	expect(refused.server.requesters()).toEqual([])

	const { server, url, rpc, forget } = await endpoint()
	await rpc("SendMessage", send("Hi."))
	server.stop()
	expect(server.requesters()).toEqual([])
	expect(forget).toHaveBeenCalledTimes(1)
	expect(server.url()).toBeUndefined()
	await expect(fetch(url)).rejects.toThrow()
})

it("refuses every call while session messages are off", async () => {
	const { rpc, messages, delivered } = await endpoint()
	messages.on = false
	expect((await rpc("SendMessage", send("Hi."))).error).toEqual({
		code: -32004,
		message: "This session has session messages turned off",
	})
	expect(delivered).toEqual([])
})

it("makes room by dropping finished tasks, and refuses new work while 256 are open", async () => {
	const { server, rpc, delivered, forget } = await endpoint()
	const ids: string[] = []
	for (let task = 0; task < 256; task++) ids.push((await rpc("SendMessage", send(`Job ${task}`))).result.task.id)
	expect((await rpc("SendMessage", send("One more."))).error?.code).toBe(-32603)
	server.reply(server.requesters()[0], { ...delivered[0], text: "Done." })
	expect((await rpc("SendMessage", send("One more."))).result.task.status.state).toBe("TASK_STATE_WORKING")
	expect((await rpc("GetTask", { id: ids[0] })).error?.code).toBe(-32001)
	expect(forget).toHaveBeenCalledWith(expect.objectContaining({ ref: hashRef(ids[0]) }))
})

it("opens one port for two quick starts, and none when stopped while it opens", async () => {
	const dir = folder()
	const options = {
		tokenFile: join(dir, "a2a-token"),
		open: () => true,
		mode: () => "default",
		deliver: async () => ({ ok: true }) as const,
		canceled: () => {},
		forget: () => {},
	}
	const server = createA2aServer(options)
	cleanup.push(() => server.stop())
	const [first, second] = await Promise.all([server.start(), server.start()])
	expect(first).toBe(second)
	server.stop()
	const opening = server.start()
	server.stop()
	expect(await opening).toBeUndefined()
	expect(server.url()).toBeUndefined()
})

it("refuses a token file others can read, or that is not a plain file, and says how to fix it", async () => {
	const dir = folder()
	const tokenFile = join(dir, "a2a-token")
	const server = createA2aServer({
		tokenFile,
		open: () => true,
		mode: () => "default",
		deliver: async () => ({ ok: true }),
		canceled: () => {},
		forget: () => {},
	})
	cleanup.push(() => server.stop())
	writeFileSync(tokenFile, "x".repeat(64))
	chmodSync(tokenFile, 0o644)
	await expect(server.start()).rejects.toThrow(
		`${tokenFile} must be a file only you can read. Run chmod 600 ${tokenFile}, or delete it to get a new token`,
	)
	rmSync(tokenFile)
	writeFileSync(join(dir, "elsewhere"), "x".repeat(64), { mode: 0o600 })
	symlinkSync(join(dir, "elsewhere"), tokenFile)
	await expect(server.start()).rejects.toThrow("must be a file only you can read")
	rmSync(tokenFile)
	expect(await server.start()).toContain("http://127.0.0.1:")
})

it("names in its card the address the client used, as through a forwarded port", async () => {
	const { url } = await endpoint()
	const { port } = new URL(url)
	const asked = http.get({
		host: "127.0.0.1",
		port,
		path: "/.well-known/agent-card.json",
		headers: { Host: "127.0.0.1:47100" },
	})
	const [response] = (await once(asked, "response")) as [http.IncomingMessage]
	let body = ""
	for await (const chunk of response) body += chunk
	expect(JSON.parse(body).supportedInterfaces).toEqual([
		{ url: "http://127.0.0.1:47100/", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
	])
})
