import { randomUUID } from "node:crypto"
import { once } from "node:events"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { a2aPeer, type MessageRequest, type Peer } from "../peers.js"
import type { Reply } from "../transport.js"
import { createA2aClient, STILL_WORKING } from "./client.js"

const cleanup: Array<() => void> = []
/** The agents the settings file names in a test; each fake agent is named there. */
const known: Peer[] = []
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
afterEach(() => {
	vi.useRealTimers()
	for (const done of cleanup.splice(0)) done()
	known.length = 0
	delete process.env.KSM_A2A_TOKEN
})

interface Call {
	method: string
	// biome-ignore lint/suspicious/noExplicitAny: the shapes under test
	params: any
	headers: http.IncomingHttpHeaders
}

/** An A2A agent in this process; `answer` gives each call's result, or an HTTP status. */
async function fakeAgent(answer: (call: Call) => unknown | Promise<unknown>) {
	const calls: Call[] = []
	const server = http.createServer(async (req, res) => {
		let body = ""
		for await (const chunk of req) body += chunk
		const { id, method, params } = JSON.parse(body)
		const call = { method, params, headers: req.headers }
		calls.push(call)
		const answered = await answer(call)
		if (typeof answered === "number") return res.writeHead(answered, { Location: "http://127.0.0.1:9/" }).end()
		// SendMessage answers { task }, GetTask the task itself.
		const result = method === "GetTask" ? (answered as { task: unknown }).task : answered
		res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }))
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	cleanup.push(() => server.close())
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
	const peer = a2aPeer("ci", { kind: "a2a", url, tokenEnv: "KSM_A2A_TOKEN" })
	known.push(peer)
	return { url, calls, peer }
}

const task = (state: string, status: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => ({
	task: { id: "t1", contextId: "c1", status: { state, ...status }, ...more },
})
const question = (text: string, messageId = "q1") => ({
	message: { messageId, role: "ROLE_AGENT", parts: [{ text }] },
})

/** A client whose session takes every answer, or answers with `take`. */
function client(take: (request: MessageRequest) => Reply = () => ({ ok: true })) {
	const delivered: MessageRequest[] = []
	const notices: string[][] = []
	const told: string[] = []
	const a2a = createA2aClient({
		deliver: async (request) => {
			delivered.push(request)
			return take(request)
		},
		notify: (...notice) => notices.push(notice),
		tell: (text) => told.push(text),
		configured: () => known,
	})
	cleanup.push(() => a2a.stop())
	return { a2a, delivered, notices, told }
}

const request = (text: string, hops = 1): MessageRequest => ({
	type: "message",
	from: "a1 [000001]",
	ref: "000001",
	mode: "default",
	text,
	hops,
	replyToken: randomUUID(),
})

/** Lets the client's next check run and its call come back. */
async function nextCheck(calls: Call[]) {
	const before = calls.length
	await vi.advanceTimersByTimeAsync(2_000)
	await vi.waitFor(() => expect(calls.length).toBeGreaterThan(before))
}

it("sends a message as a task with Kimchi's metadata and the token, and delivers the answer as its reply", async () => {
	process.env.KSM_A2A_TOKEN = "s3cret"
	let done = false
	const { calls, peer } = await fakeAgent(({ method }) =>
		method === "SendMessage" || !done
			? task("TASK_STATE_WORKING")
			: task("TASK_STATE_COMPLETED", {}, { artifacts: [{ artifactId: "a", parts: [{ text: "Tests pass." }] }] }),
	)
	const { a2a, delivered } = client()
	const sent = request("Run the tests.")
	expect(await a2a.send(peer, sent)).toEqual({ ok: true })
	expect(calls[0].headers).toEqual(expect.objectContaining({ authorization: "Bearer s3cret", "a2a-version": "1.0" }))
	expect(calls[0].params).toEqual({
		message: expect.objectContaining({
			role: "ROLE_USER",
			parts: [{ text: "Run the tests." }],
			metadata: { kimchi: { hops: 1, from: { name: "a1" } } },
		}),
		configuration: { returnImmediately: true },
	})
	await nextCheck(calls)
	expect(calls[1]).toEqual(expect.objectContaining({ method: "GetTask", params: { id: "t1", historyLength: 0 } }))
	expect(delivered).toEqual([])
	done = true
	await nextCheck(calls)
	await vi.waitFor(() =>
		expect(delivered).toEqual([
			{
				type: "message",
				from: `ci [${peer.ref}]`,
				ref: peer.ref,
				mode: "default",
				text: "Tests pass.",
				hops: 2,
				inReplyTo: sent.replyToken,
			},
		]),
	)
	await vi.advanceTimersByTimeAsync(10_000)
	expect(calls).toHaveLength(3)
})

it("delivers a peer's questions, then answers them in the same task, past the question still showing", async () => {
	process.env.KSM_A2A_TOKEN = "s3cret"
	let answered = false
	const { calls, peer } = await fakeAgent(({ method }) => {
		if (method === "SendMessage" && calls.length === 1)
			return task("TASK_STATE_INPUT_REQUIRED", question("Which price?"))
		// The peer still shows its question when the answer comes in, as the official SDK's server does.
		if (!answered) return task("TASK_STATE_INPUT_REQUIRED", question("Which price?"))
		return task("TASK_STATE_COMPLETED", { message: { messageId: "d", role: "ROLE_AGENT", parts: [{ text: "Done." }] } })
	})
	const { a2a, delivered } = client()
	await a2a.send(peer, request("Add express shipping."))
	await vi.waitFor(() => expect(delivered).toHaveLength(1))
	expect(delivered[0]).toEqual(expect.objectContaining({ text: "Which price?", questions: true }))
	await a2a.send(peer, request("12 euros.", 3))
	expect(calls[1].params.message).toEqual(expect.objectContaining({ taskId: "t1", parts: [{ text: "12 euros." }] }))
	await nextCheck(calls)
	expect(delivered).toHaveLength(1)
	answered = true
	await nextCheck(calls)
	await vi.waitFor(() => expect(delivered[1]).toEqual(expect.objectContaining({ text: "Done.", hops: 4 })))
	expect(delivered[1].questions).toBeUndefined()
	// Answered: the next message starts a new task.
	await a2a.send(peer, request("Thanks."))
	expect(calls.at(-1)?.params.message.taskId).toBeUndefined()
})

it("passes on, as the peer's answer, that its task failed, was canceled or turned down", async () => {
	process.env.KSM_A2A_TOKEN = "s3cret"
	const ends = [
		task("TASK_STATE_FAILED", question("Disk full")),
		task("TASK_STATE_CANCELED"),
		task("TASK_STATE_REJECTED"),
	]
	const { peer } = await fakeAgent(() => ends.shift())
	const { a2a, notices, delivered } = client()
	for (let sent = 0; sent < 3; sent++) {
		await a2a.send(peer, request(`Job ${sent}`))
		await vi.waitFor(() => expect(delivered).toHaveLength(sent + 1))
	}
	expect(delivered.map(({ from, text }) => [from, text])).toEqual([
		[`ci [${peer.ref}]`, "Its task failed: Disk full."],
		[`ci [${peer.ref}]`, "Its task was canceled."],
		[`ci [${peer.ref}]`, "It turned the request down."],
	])
	expect(notices).toEqual([])
})

it("stops checking after 5 failed checks in a row, with a notice, and when stopped", async () => {
	process.env.KSM_A2A_TOKEN = "s3cret"
	const { calls, peer } = await fakeAgent(({ method }) => (method === "SendMessage" ? task("TASK_STATE_WORKING") : 500))
	const { a2a, notices } = client()
	await a2a.send(peer, request("Run the tests."))
	for (let check = 0; check < 5; check++) await nextCheck(calls)
	const to = `ci [${peer.ref}]`
	await vi.waitFor(() =>
		expect(notices).toEqual([
			[
				`${to} did not answer 5 checks in a row, so this session stopped waiting for its answer.`,
				`No answer from ${to}`,
				"It did not answer 5 checks in a row, so this session stopped waiting.",
			],
		]),
	)
	await vi.advanceTimersByTimeAsync(10_000)
	expect(calls).toHaveLength(6)

	const working = await fakeAgent(() => task("TASK_STATE_WORKING"))
	await a2a.send(working.peer, request("Again."))
	await nextCheck(working.calls)
	a2a.stop()
	await vi.advanceTimersByTimeAsync(10_000)
	expect(working.calls).toHaveLength(2)
})

it("contacts only the configured address, and only with its token", async () => {
	const { calls, peer } = await fakeAgent(() => 307)
	const { a2a } = client()
	expect(await a2a.send(peer, request("Hi."))).toEqual({ ok: false, error: "KSM_A2A_TOKEN is not set" })
	expect(calls).toEqual([])
	process.env.KSM_A2A_TOKEN = "s3cret"
	expect(await a2a.send(peer, request("Hi."))).toEqual({ ok: false, error: "it did not answer" })
	expect(calls).toHaveLength(1)
	const refusing = await fakeAgent(() => 401)
	expect(await a2a.send(refusing.peer, request("Hi."))).toEqual({
		ok: false,
		error: "it did not accept the token in KSM_A2A_TOKEN",
	})
})

it("keeps one task open per peer: a second message waits for the first's answer, unless it answers questions", async () => {
	process.env.KSM_A2A_TOKEN = "s3cret"
	const { calls, peer } = await fakeAgent(() => task("TASK_STATE_WORKING"))
	const { a2a } = client()
	await a2a.send(peer, request("Run the tests."))
	expect(await a2a.send(peer, request("And the linter."))).toEqual({ ok: false, error: STILL_WORKING })
	expect(calls).toHaveLength(1)
})

it("takes questions as answerable only once this session has them; a refused answer reaches only the user", async () => {
	process.env.KSM_A2A_TOKEN = "s3cret"
	const { calls, peer } = await fakeAgent(() => task("TASK_STATE_INPUT_REQUIRED", question("Which price?")))
	const { a2a, notices, told } = client(() => ({ ok: false, error: "it has session messages turned off" }))
	await a2a.send(peer, request("Add express shipping."))
	await vi.waitFor(() =>
		expect(told).toEqual([`Answer from ci [${peer.ref}] not taken: it has session messages turned off.`]),
	)
	// The agent is not woken, and the peer's words go nowhere.
	expect(notices).toEqual([])
	await a2a.send(peer, request("Add it anyway."))
	expect(calls[1].params.message.taskId).toBeUndefined()
})

it("drops an answer to a message sent before a stop", async () => {
	process.env.KSM_A2A_TOKEN = "s3cret"
	let release: (() => void) | undefined
	const { peer } = await fakeAgent(
		() =>
			new Promise((resolve) => {
				release = () => resolve(task("TASK_STATE_COMPLETED", question("Done.")))
			}),
	)
	const { a2a, delivered } = client()
	const sending = a2a.send(peer, request("Run the tests."))
	await vi.waitFor(() => expect(release).toBeDefined())
	a2a.stop()
	release?.()
	expect(await sending).toEqual({ ok: false, error: "this session stopped waiting for answers" })
	await new Promise((resolve) => setImmediate(resolve))
	expect(delivered).toEqual([])
})

it("takes only answers in the spec's shape, and only about the task it asked for", async () => {
	process.env.KSM_A2A_TOKEN = "s3cret"
	const nullParts = await fakeAgent(() => ({ message: { messageId: "m", role: "ROLE_AGENT", parts: [null] } }))
	const { a2a, delivered } = client()
	expect(await a2a.send(nullParts.peer, request("Hi."))).toEqual({
		ok: false,
		error: "it answered with neither a task nor a message",
	})
	const other = await fakeAgent(({ method }) =>
		method === "SendMessage"
			? task("TASK_STATE_WORKING")
			: { task: { ...task("TASK_STATE_COMPLETED").task, id: "t2" } },
	)
	await a2a.send(other.peer, request("Run the tests."))
	await nextCheck(other.calls)
	await vi.advanceTimersByTimeAsync(0)
	expect(delivered).toEqual([])
})

it("sends a token over plain http only to this machine", async () => {
	process.env.KSM_A2A_TOKEN = "s3cret"
	const { a2a } = client()
	const remote = a2aPeer("far", { kind: "a2a", url: "http://agents.example.com/", tokenEnv: "KSM_A2A_TOKEN" })
	known.push(remote)
	expect(await a2a.send(remote, request("Hi."))).toEqual({
		ok: false,
		error: "its token would cross the network unencrypted: use an https address",
	})
})

it("keeps a task slot per configured name, so two entries for one address never share a task or token", async () => {
	process.env.KSM_A2A_TOKEN = "s3cret"
	process.env.KSM_A2A_ADMIN = "adm1n"
	const { url, calls, peer } = await fakeAgent(() => task("TASK_STATE_INPUT_REQUIRED", question("Which price?")))
	const admin = a2aPeer("ci-admin", { kind: "a2a", url, tokenEnv: "KSM_A2A_ADMIN" })
	known.push(admin)
	expect(admin.ref).not.toBe(peer.ref)
	const { a2a, delivered } = client()
	await a2a.send(peer, request("Add express shipping."))
	await vi.waitFor(() => expect(delivered).toHaveLength(1))
	expect(await a2a.send(admin, request("Rotate the keys."))).toEqual({ ok: true })
	expect(calls[1].params.message.taskId).toBeUndefined()
	expect(calls[1].headers.authorization).toBe("Bearer adm1n")
	delete process.env.KSM_A2A_ADMIN
})

it("refuses a direct answer to its questions that names another task", async () => {
	process.env.KSM_A2A_TOKEN = "s3cret"
	const { calls, peer } = await fakeAgent(() =>
		calls.length === 1
			? task("TASK_STATE_INPUT_REQUIRED", question("Which price?"))
			: { message: { messageId: "m2", taskId: "elsewhere", role: "ROLE_AGENT", parts: [{ text: "Done." }] } },
	)
	const { a2a, delivered } = client()
	await a2a.send(peer, request("Add express shipping."))
	await vi.waitFor(() => expect(delivered).toHaveLength(1))
	expect(await a2a.send(peer, request("12 euros."))).toEqual({ ok: false, error: "it answered about another task" })
	await new Promise((resolve) => setImmediate(resolve))
	expect(delivered).toHaveLength(1)
})

it("keeps separate slots for two names whose refs collide", async () => {
	process.env.KSM_A2A_TOKEN = "s3cret"
	const { url, calls, peer } = await fakeAgent(() => task("TASK_STATE_WORKING"))
	// Six hex digits can collide; the slot is the name and address in full.
	const twin: Peer = { ...a2aPeer("cd", { kind: "a2a", url, tokenEnv: "KSM_A2A_TOKEN" }), ref: peer.ref }
	known.push(twin)
	const { a2a } = client()
	await a2a.send(peer, request("Run the tests."))
	expect(await a2a.send(twin, request("Run the linter."))).toEqual({ ok: true })
	expect(calls).toHaveLength(2)
})

it("drops a task when its name moves to another address, and never sends the old task's id there", async () => {
	process.env.KSM_A2A_TOKEN = "s3cret"
	const before = await fakeAgent(({ method }) =>
		method === "SendMessage" ? task("TASK_STATE_INPUT_REQUIRED", question("Which price?")) : task("TASK_STATE_WORKING"),
	)
	const { a2a, delivered } = client()
	await a2a.send(before.peer, request("Add express shipping."))
	await vi.waitFor(() => expect(delivered).toHaveLength(1))
	// The settings now name ci at another address.
	const after = await fakeAgent(() => task("TASK_STATE_WORKING"))
	known.splice(known.indexOf(before.peer), 1)
	await a2a.send(after.peer, request("12 euros."))
	expect(after.calls[0].params.message.taskId).toBeUndefined()

	const working = await fakeAgent(() => task("TASK_STATE_WORKING"))
	await a2a.send(working.peer, request("Run the tests."))
	await nextCheck(working.calls)
	known.splice(known.indexOf(working.peer), 1)
	await vi.advanceTimersByTimeAsync(10_000)
	expect(working.calls).toHaveLength(2)
})

it("takes a direct answer to its questions that names no task as that task's answer", async () => {
	process.env.KSM_A2A_TOKEN = "s3cret"
	const { calls, peer } = await fakeAgent(() =>
		calls.length === 1
			? task("TASK_STATE_INPUT_REQUIRED", question("Which price?"))
			: { message: { messageId: "m2", role: "ROLE_AGENT", parts: [{ text: "Done." }] } },
	)
	const { a2a, delivered } = client()
	await a2a.send(peer, request("Add express shipping."))
	await vi.waitFor(() => expect(delivered).toHaveLength(1))
	expect(await a2a.send(peer, request("12 euros."))).toEqual({ ok: true })
	await vi.waitFor(() => expect(delivered[1]).toEqual(expect.objectContaining({ text: "Done." })))
})
