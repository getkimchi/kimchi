import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { dirname } from "node:path"
import { getVersion } from "../../../utils.js"
import { truncate } from "../../permissions/prompts.js"
import { a2aPeer, address, type MessageRequest, type Peer, shortHome } from "../peers.js"
import { MAX_FRAME_CHARS, type Reply } from "../transport.js"
import {
	A2A_VERSION,
	type A2aMessage,
	AGENT_CARD_PATH,
	isRpcError,
	RPC_ERRORS,
	type RpcError,
	readRpcRequest,
	readSendRequest,
	readTaskId,
	type Task,
	type TaskState,
	TERMINAL_STATES,
} from "./wire.js"

/** Like the replies a session can authorize (index.ts grants): enough open work, and memory stays bounded. */
const MAX_TASKS = 256
/** Enough of a request's first line to tell two tasks from one client apart in a list. */
const SUMMARY_CHARS = 60

/**
 * The bearer token clients send, made on first use: 32 random bytes as hex, readable only by this user. A token file
 * anyone else can read, or one that is not this user's own plain file, is refused rather than trusted.
 */
export function a2aToken(path: string): string {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
	try {
		writeFileSync(path, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" })
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
	}
	const shown = shortHome(path)
	const unsafe = new Error(
		`${shown} must be a file only you can read. Run chmod 600 ${shown}, or delete it to get a new token`,
	)
	// One open, and every check on what it opened: a path looked up twice could be swapped in between. No link is
	// followed, and a pipe in its place cannot block the open.
	let fd: number
	try {
		fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOOP") throw unsafe
		throw error
	}
	try {
		const file = fstatSync(fd)
		const owner = process.getuid?.()
		if (!file.isFile() || (owner !== undefined && file.uid !== owner) || (file.mode & 0o077) !== 0) throw unsafe
		const token = readFileSync(fd, "utf8").trim()
		if (token === "") throw new Error(`${shown} is empty. Delete it to get a new token`)
		return token
	} finally {
		closeSync(fd)
	}
}

export interface A2aServerOptions {
	tokenFile: string
	/** Whether this session takes messages at all; checked on every call. */
	open(): boolean
	/** Hands a client's message to this session the way a socket message comes in; the reply says if it was taken. */
	deliver(request: MessageRequest): Promise<Reply>
	/** The permission mode a new task's first message carries, as a socket sender's does. */
	mode(): string
	/** A client canceled a task this session works on. */
	canceled(peer: Peer): void
	/** A task is gone for good: what this session keeps about its client can go too. */
	forget(peer: Peer): void
}

/** A client's task, and what this session needs to answer it. */
interface Held {
	task: Task
	peer: Peer
	/** The reply token and mode of this session's last message to the client: its next message answers that one. */
	replyToken?: string
	mode?: string
	/** SendMessage calls waiting for the task to need input or end. */
	waiters: Array<() => void>
}

const NO_STREAMING: RpcError = { code: RPC_ERRORS.unsupportedOperation, message: "Streaming is not supported" }
const NO_PUSH: RpcError = {
	code: RPC_ERRORS.pushNotificationNotSupported,
	message: "Push notifications are not supported",
}
const UNSUPPORTED: Record<string, RpcError> = {
	SendStreamingMessage: NO_STREAMING,
	SubscribeToTask: NO_STREAMING,
	ListTasks: { code: RPC_ERRORS.unsupportedOperation, message: "Listing tasks is not supported" },
	GetExtendedAgentCard: { code: RPC_ERRORS.unsupportedOperation, message: "There is no extended agent card" },
	CreateTaskPushNotificationConfig: NO_PUSH,
	GetTaskPushNotificationConfig: NO_PUSH,
	ListTaskPushNotificationConfigs: NO_PUSH,
	DeleteTaskPushNotificationConfig: NO_PUSH,
}

const TASK_NOT_FOUND: RpcError = { code: RPC_ERRORS.taskNotFound, message: "Task not found" }

const ended = (held: Held) => TERMINAL_STATES.includes(held.task.status.state)

const wake = (held: Held) => {
	for (const waiter of held.waiters.splice(0)) waiter()
}

/** Hashes first, so the comparison takes as long whatever the length of what was sent. */
const digest = (value: string) => createHash("sha256").update(value).digest()

const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
	res.writeHead(status, { "Content-Type": "application/json", ...headers })
	res.end(JSON.stringify(body))
}

/**
 * The body as text, or undefined past MAX_FRAME_CHARS: the same limit a socket frame has. The rest is read and
 * dropped, so the client still gets the answer.
 */
function readBody(req: http.IncomingMessage): Promise<string | undefined> {
	return new Promise((resolve, reject) => {
		let body: string | undefined = ""
		req.setEncoding("utf8")
		req.on("data", (chunk: string) => {
			if (body === undefined) return
			body += chunk
			if (body.length > MAX_FRAME_CHARS) body = undefined
		})
		req.on("end", () => resolve(body))
		req.on("error", reject)
	})
}

/**
 * This session's A2A endpoint: the agent card, and SendMessage, GetTask and CancelTask over JSON-RPC, behind a bearer
 * token. A client's message reaches the agent the way a socket message does; the agent's answer to it moves the task
 * on (`reply`).
 */
export function createA2aServer(options: A2aServerOptions) {
	let server: http.Server | undefined
	let starting: Promise<string | undefined> | undefined
	let url: string | undefined
	let token = ""
	const tasks = new Map<string, Held>()

	/**
	 * The address the client used, from its Host header: through an SSH forward, tailcat or a proxy it differs from
	 * where this endpoint listens. It steers only the client that sent it.
	 */
	const reachedAt = (host: string | undefined) => {
		const reached = host ? `http://${host}/` : undefined
		if (!reached || !URL.canParse(reached)) return url
		const { protocol, host: named } = new URL(reached)
		return `${protocol}//${named}/`
	}

	const card = (host: string | undefined) => ({
		name: "Kimchi",
		description: "A Kimchi coding session. Send it a request in plain text; it replies, or first asks what it needs.",
		supportedInterfaces: [{ url: reachedAt(host), protocolBinding: "JSONRPC", protocolVersion: A2A_VERSION }],
		version: getVersion(),
		capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
		securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
		securityRequirements: [{ schemes: { bearer: { list: [] } } }],
		defaultInputModes: ["text/plain"],
		defaultOutputModes: ["text/plain"],
		skills: [
			{
				id: "message",
				name: "Message this session",
				description: "Ask for work in this session's project, or answer the questions it sent.",
				tags: ["coding"],
			},
		],
	})

	const authorized = (header: string | undefined) =>
		header !== undefined &&
		header.slice(0, 7).toLowerCase() === "bearer " &&
		timingSafeEqual(digest(header.slice(7).trim()), digest(token))

	function setState(held: Held, state: TaskState, message?: A2aMessage) {
		held.task.status = { state, ...(message ? { message } : {}), timestamp: new Date().toISOString() }
		wake(held)
	}

	function remove(held: Held) {
		tasks.delete(held.task.id)
		wake(held)
		options.forget(held.peer)
	}

	/** Room for a new task: a finished one makes way, the oldest first; open ones never do. */
	function makeRoom(): boolean {
		if (tasks.size < MAX_TASKS) return true
		const finished = [...tasks.values()].find(ended)
		if (finished) remove(finished)
		return finished !== undefined
	}

	async function sendMessage(params: unknown, hangUp: AbortSignal): Promise<unknown> {
		const sent = readSendRequest(params)
		if (isRpcError(sent)) return sent
		const { taskId, contextId } = sent.message
		let held: Held | undefined
		if (taskId !== undefined) {
			held = tasks.get(taskId)
			if (!held) return TASK_NOT_FOUND
			if (contextId !== undefined && contextId !== held.task.contextId)
				return { code: RPC_ERRORS.invalidParams, message: "Invalid parameters: message.contextId is not the task's" }
			if (ended(held))
				return { code: RPC_ERRORS.unsupportedOperation, message: "The task has ended and takes no more messages" }
		} else {
			if (!makeRoom())
				return {
					code: RPC_ERRORS.internal,
					message: `This session holds ${MAX_TASKS} open tasks; cancel some before sending more`,
				}
			const id = randomUUID()
			const summary = truncate(sent.text.trim().split("\n")[0] ?? "", SUMMARY_CHARS)
			held = {
				task: {
					id,
					contextId: contextId ?? randomUUID(),
					status: { state: "TASK_STATE_WORKING", timestamp: new Date().toISOString() },
				},
				peer: a2aPeer(sent.from ?? "A2A client", { kind: "requester", taskId: id, summary }, Date.now()),
				waiters: [],
			}
			// Listed before the agent sees the message, so its answer finds the client.
			tasks.set(id, held)
		}
		const delivered = await options.deliver({
			type: "message",
			from: address(held.peer),
			ref: held.peer.ref,
			mode: held.mode ?? options.mode(),
			text: sent.text,
			hops: sent.hops,
			inReplyTo: held.replyToken,
		})
		if (!delivered.ok) {
			if (taskId === undefined) remove(held)
			return { code: RPC_ERRORS.unsupportedOperation, message: `Not delivered: ${delivered.error}` }
		}
		const open = held
		open.replyToken = undefined
		if (open.task.status.state !== "TASK_STATE_WORKING") setState(open, "TASK_STATE_WORKING")
		// Blocking is the default (section 3.2.2): the answer waits until the agent replies or asks something, the
		// endpoint closes, or the caller hangs up.
		while (
			!sent.returnImmediately &&
			!hangUp.aborted &&
			open.task.status.state === "TASK_STATE_WORKING" &&
			tasks.get(open.task.id) === open
		)
			await new Promise<void>((resolve) => {
				const done = () => {
					hangUp.removeEventListener("abort", done)
					const at = open.waiters.indexOf(done)
					if (at !== -1) open.waiters.splice(at, 1)
					resolve()
				}
				open.waiters.push(done)
				hangUp.addEventListener("abort", done, { once: true })
			})
		return { task: open.task }
	}

	function getTask(params: unknown): unknown {
		const id = readTaskId(params)
		if (isRpcError(id)) return id
		return tasks.get(id)?.task ?? TASK_NOT_FOUND
	}

	function cancelTask(params: unknown): unknown {
		const id = readTaskId(params)
		if (isRpcError(id)) return id
		const held = tasks.get(id)
		if (!held) return TASK_NOT_FOUND
		if (ended(held)) return { code: RPC_ERRORS.taskNotCancelable, message: "The task has ended" }
		setState(held, "TASK_STATE_CANCELED")
		options.canceled(held.peer)
		return held.task
	}

	async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
		const target = new URL(req.url ?? "/", "http://127.0.0.1")
		if (req.method === "GET" && target.pathname === AGENT_CARD_PATH) return json(res, 200, card(req.headers.host))
		if (req.method !== "POST" || target.pathname !== "/") return json(res, 404, { error: "Not found" })
		if (!authorized(req.headers.authorization)) {
			res.writeHead(401, { "WWW-Authenticate": "Bearer" })
			return res.end()
		}
		const hangUp = new AbortController()
		res.once("close", () => hangUp.abort())
		const body = await readBody(req)
		if (body === undefined) return json(res, 413, { error: `The request is over ${MAX_FRAME_CHARS} characters` })
		const answer = (id: string | number | null, outcome: unknown) =>
			json(res, 200, { jsonrpc: "2.0", id, ...(isRpcError(outcome) ? { error: outcome } : { result: outcome }) })
		let parsed: unknown
		try {
			parsed = JSON.parse(body)
		} catch {
			return answer(null, { code: RPC_ERRORS.parse, message: "Invalid JSON payload" })
		}
		const call = readRpcRequest(parsed)
		if (isRpcError(call)) return answer(null, call)
		// Major and minor decide (section 3.6); no header means 0.3.
		const version = String(req.headers["a2a-version"] ?? target.searchParams.get("A2A-Version") ?? "")
		const [major, minor] = version.split(".")
		if (`${major}.${minor}` !== A2A_VERSION)
			return answer(call.id, {
				code: RPC_ERRORS.versionNotSupported,
				message: `A2A version ${version || "0.3"} is not supported; send A2A-Version: ${A2A_VERSION}`,
			})
		if (!options.open())
			return answer(call.id, {
				code: RPC_ERRORS.unsupportedOperation,
				message: "This session has session messages turned off",
			})
		if (call.method === "SendMessage") return answer(call.id, await sendMessage(call.params, hangUp.signal))
		if (call.method === "GetTask") return answer(call.id, getTask(call.params))
		if (call.method === "CancelTask") return answer(call.id, cancelTask(call.params))
		answer(call.id, UNSUPPORTED[call.method] ?? { code: RPC_ERRORS.methodNotFound, message: "Method not found" })
	}

	async function listen(): Promise<string | undefined> {
		token = a2aToken(options.tokenFile)
		const listening = http.createServer((req, res) => {
			handle(req, res).catch(() => {
				if (!res.headersSent) res.writeHead(500)
				res.end()
			})
		})
		// Owned at once, so a stop while it binds closes it.
		server = listening
		await new Promise<void>((resolve, reject) => {
			listening.once("error", reject)
			listening.listen(0, "127.0.0.1", resolve)
		})
		if (server !== listening) {
			listening.close()
			return undefined
		}
		// Never keep the process alive just to listen, as with the session's socket.
		listening.unref()
		url = `http://127.0.0.1:${(listening.address() as AddressInfo).port}/`
		return url
	}

	return {
		url: () => url,

		/**
		 * Opens the endpoint on a free port of 127.0.0.1; its address, or undefined when it was closed before it was
		 * ready. A second call while one opens waits for the same port.
		 */
		start(): Promise<string | undefined> {
			if (url) return Promise.resolve(url)
			if (!starting) {
				const opening: Promise<string | undefined> = listen().catch((error) => {
					if (starting === opening) starting = undefined
					throw error
				})
				starting = opening
			}
			return starting
		},

		/** Closes the endpoint and forgets its tasks; their clients can no longer reach this session. */
		stop() {
			for (const held of [...tasks.values()]) remove(held)
			if (server?.listening) server.close()
			server?.closeAllConnections()
			server = undefined
			starting = undefined
			url = undefined
		},

		/** The clients whose tasks are still open, as peers the agent can answer. */
		requesters: (): Peer[] => [...tasks.values()].filter((held) => !ended(held)).map((held) => held.peer),

		/**
		 * This session's agent answers a client: its questions leave the task waiting for input, anything else completes
		 * it. A2A clients cannot approve tool calls, so approvals never come here.
		 */
		reply(peer: Peer, request: MessageRequest): Reply {
			const held = peer.link.kind === "requester" ? tasks.get(peer.link.taskId) : undefined
			if (!held) return { ok: false, error: "its A2A task is gone" }
			if (ended(held)) return { ok: false, error: "its A2A task has ended, so it takes no more messages" }
			held.replyToken = request.replyToken
			held.mode = request.mode
			const parts = [{ text: request.text }]
			if (request.questions) {
				const { id: taskId, contextId } = held.task
				setState(held, "TASK_STATE_INPUT_REQUIRED", {
					messageId: randomUUID(),
					contextId,
					taskId,
					role: "ROLE_AGENT",
					parts,
				})
			} else {
				held.task.artifacts = [{ artifactId: randomUUID(), name: "Reply", parts }]
				setState(held, "TASK_STATE_COMPLETED")
			}
			return { ok: true }
		},
	}
}
