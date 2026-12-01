import { randomUUID } from "node:crypto"
import { isIP } from "node:net"
import { a2aKey, address, type MessageRequest, type Peer } from "../peers.js"
import { REMOTE_TIMEOUT_MS, type Reply } from "../transport.js"
import { A2A_VERSION, isObject, isRpcError, peerText, readMessage, readTask, type Task } from "./wire.js"

const POLL_MS = 2_000
/** Five failed checks in a row: the peer is gone or its address is wrong. */
const MAX_FAILURES = 5

export interface A2aClientOptions {
	/** Hands a peer's answer to this session the way a socket reply comes in. */
	deliver(request: MessageRequest): Promise<Reply>
	/** Tells this session's agent and user what became of a message. */
	notify(content: string, title: string, text: string): void
	/** Tells this session's user alone. */
	tell(text: string): void
	/** The agents the settings file names now: a task with one no longer named is dropped. */
	configured(): Peer[]
}

/** The one task this session keeps open with a peer. */
interface Open {
	peer: Peer
	/** Empty until the peer names the task. */
	taskId: string
	/** From the message sent, so the answer counts as the reply to it. */
	replyToken?: string
	mode: string
	hops: number
	failures: number
	timer?: NodeJS.Timeout
	/** Set once the peer's questions reached this session: the next message answers them in this task. */
	question?: string
	/**
	 * The question the message sent answers, by its message id. A peer may still show it until it takes the answer
	 * up, so seeing it again means keep checking, not a new question.
	 */
	answers?: string
}

/** What a peer's failed task tells this session, worded for the agent and the user. */
const ENDINGS: Partial<Record<Task["status"]["state"], string>> = {
	TASK_STATE_FAILED: "its task failed",
	TASK_STATE_CANCELED: "its task was canceled",
	TASK_STATE_REJECTED: "it turned the request down",
	TASK_STATE_AUTH_REQUIRED: "it asks for a sign-in this session cannot give",
}

export const STILL_WORKING = "it is still working on your last request; its answer comes back here by itself"

/** The sender's name without its ref: the peer gives the task its own ref. */
function senderName(request: MessageRequest): string {
	const suffix = ` [${request.ref}]`
	return request.ref && request.from.endsWith(suffix) ? request.from.slice(0, -suffix.length) : request.from
}

/** A token may cross plain http only to this machine. */
function insecure(url: string): boolean {
	const { protocol, hostname } = new URL(url)
	const loopback =
		hostname === "localhost" || hostname === "[::1]" || (isIP(hostname) === 4 && hostname.startsWith("127."))
	return protocol === "http:" && !loopback
}

const capitalized = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`

/** A peer's task slot: its configured name and address together, in full, so no two entries ever share one. */
const slotOf = (peer: Peer) => (peer.link.kind === "a2a" ? a2aKey(peer.name, peer.link.url) : peer.ref)

/**
 * Sends messages to the A2A agents the settings file names and brings their answers back. Each peer has at most one
 * open task, checked every 2 seconds until the agent answers, asks something or gives up. Only configured addresses
 * are ever contacted.
 */
export function createA2aClient(options: A2aClientOptions) {
	/** By slot. */
	const open = new Map<string, Open>()
	/** Moves on at each stop, so an answer to a call made before it is dropped. */
	let generation = 0

	/** One JSON-RPC call; `answered` says the peer itself refused, rather than being out of reach. */
	async function call(
		peer: Peer,
		method: string,
		params: unknown,
	): Promise<{ result: unknown } | { error: string; answered: boolean }> {
		if (peer.link.kind !== "a2a") return { error: "it is not an A2A agent", answered: false }
		const { url, tokenEnv } = peer.link
		const token = tokenEnv === undefined ? undefined : process.env[tokenEnv]
		if (tokenEnv !== undefined && !token) return { error: `${tokenEnv} is not set`, answered: false }
		if (token && insecure(url))
			return { error: "its token would cross the network unencrypted: use an https address", answered: false }
		let response: Response
		try {
			response = await fetch(url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"A2A-Version": A2A_VERSION,
					...(token ? { Authorization: `Bearer ${token}` } : {}),
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
				// A redirect would reach an address nobody configured.
				redirect: "error",
				signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
			})
		} catch {
			return { error: "it did not answer", answered: false }
		}
		if (response.status === 401) {
			const why = tokenEnv
				? `it did not accept the token in ${tokenEnv}`
				: "it needs a token: name its variable in tokenEnv"
			return { error: why, answered: false }
		}
		const body: unknown = await response.json().catch(() => undefined)
		if (isObject(body) && isRpcError(body.error)) return { error: `it answered: ${body.error.message}`, answered: true }
		if (!response.ok || !isObject(body) || !("result" in body))
			return { error: `it answered with HTTP ${response.status}`, answered: false }
		return { result: body.result }
	}

	const answer = (wait: Open, text: string): MessageRequest => ({
		type: "message",
		from: address(wait.peer),
		ref: wait.peer.ref,
		mode: wait.mode,
		text,
		hops: wait.hops + 1,
		inReplyTo: wait.replyToken,
	})

	/**
	 * Hands an answer on. One this session does not take is refused for a reason, so only its user hears of it, and
	 * without its words: telling the agent would let them in after all.
	 */
	async function deliver(request: MessageRequest): Promise<boolean> {
		const taken = await options.deliver(request)
		if (!taken.ok) options.tell(`Answer from ${request.from} not taken: ${taken.error}.`)
		return taken.ok
	}

	/** Forgets tasks with peers the settings file no longer names, or names at another address. */
	function prune() {
		const named = new Set(options.configured().map(slotOf))
		for (const [slot, wait] of open) {
			if (named.has(slot)) continue
			clearTimeout(wait.timer)
			open.delete(slot)
		}
	}

	/** Acts on a task's state: keeps checking while it works, else delivers its answer or questions, or why not. */
	async function settle(wait: Open, task: Task) {
		const { state, message } = task.status
		const stale =
			state === "TASK_STATE_INPUT_REQUIRED" && message?.messageId !== undefined && message.messageId === wait.answers
		if (state === "TASK_STATE_SUBMITTED" || state === "TASK_STATE_WORKING" || stale) {
			wait.timer = setTimeout(() => void check(wait), POLL_MS).unref()
			return
		}
		const said = message ? peerText(message.parts) : ""
		if (state === "TASK_STATE_INPUT_REQUIRED") {
			const taken = await deliver({ ...answer(wait, said || "(The question had no text.)"), questions: true })
			// Answerable only once this session has the questions.
			if (taken && open.get(slotOf(wait.peer)) === wait) wait.question = message?.messageId ?? ""
			else if (open.get(slotOf(wait.peer)) === wait) open.delete(slotOf(wait.peer))
			return
		}
		open.delete(slotOf(wait.peer))
		if (state === "TASK_STATE_COMPLETED") {
			const result = peerText(task.artifacts?.flatMap((artifact) => artifact.parts) ?? []) || said
			await deliver(answer(wait, result || "(The answer had no text.)"))
			return
		}
		// Its words come from the peer as an answer's do, so they reach the agent only as an answer would.
		await deliver(answer(wait, `${capitalized(ENDINGS[state] ?? "its task stopped")}${said ? `: ${said}` : ""}.`))
	}

	async function check(wait: Open) {
		prune()
		if (open.get(slotOf(wait.peer)) !== wait) return
		const started = generation
		const result = await call(wait.peer, "GetTask", { id: wait.taskId, historyLength: 0 })
		if (generation !== started || open.get(slotOf(wait.peer)) !== wait) return
		const task = "result" in result ? readTask(result.result) : undefined
		if (task?.id === wait.taskId) {
			wait.failures = 0
			return settle(wait, task)
		}
		if (++wait.failures < MAX_FAILURES) {
			wait.timer = setTimeout(() => void check(wait), POLL_MS).unref()
			return
		}
		open.delete(slotOf(wait.peer))
		const to = address(wait.peer)
		options.notify(
			`${to} did not answer ${MAX_FAILURES} checks in a row, so this session stopped waiting for its answer.`,
			`No answer from ${to}`,
			`It did not answer ${MAX_FAILURES} checks in a row, so this session stopped waiting.`,
		)
	}

	return {
		/** Sends a message as a new task, or as the answer to the questions the peer's open task asked. */
		async send(peer: Peer, request: MessageRequest): Promise<Reply> {
			prune()
			const current = open.get(slotOf(peer))
			if (current && current.question === undefined) return { ok: false, error: STILL_WORKING }
			const started = generation
			const wait: Open = {
				peer,
				taskId: current?.taskId ?? "",
				replyToken: request.replyToken,
				mode: request.mode,
				hops: request.hops,
				failures: 0,
				answers: current?.question,
			}
			// Held from now on, so a second message while this one is out is refused too.
			open.set(slotOf(peer), wait)
			const message = {
				messageId: randomUUID(),
				role: "ROLE_USER",
				parts: [{ text: request.text }],
				...(current ? { taskId: current.taskId } : {}),
				metadata: { kimchi: { hops: request.hops, from: { name: senderName(request) } } },
			}
			const sent = await call(peer, "SendMessage", { message, configuration: { returnImmediately: true } })
			if (generation !== started || open.get(slotOf(peer)) !== wait)
				return { ok: false, error: "this session stopped waiting for answers" }
			if ("error" in sent) {
				// Out of reach, the peer still waits on its questions; refused, the task is over.
				if (current && !sent.answered) open.set(slotOf(peer), current)
				else open.delete(slotOf(peer))
				return { ok: false, error: sent.error }
			}
			const result = isObject(sent.result) ? sent.result : {}
			// A peer may answer at once with a message rather than a task.
			const direct = readMessage(result.message)
			const named = direct ? undefined : readTask(result.task)
			if (!direct && !named) {
				open.delete(slotOf(peer))
				return { ok: false, error: "it answered with neither a task nor a message" }
			}
			// The task the answer says it is about, checked before anything stands in for a missing one; a direct answer
			// that names none is about the task it answers.
			const about = direct ? direct.taskId : named?.id
			if (current && about !== undefined && about !== current.taskId) {
				open.delete(slotOf(peer))
				return { ok: false, error: "it answered about another task" }
			}
			const task: Task = named ?? {
				id: about ?? current?.taskId ?? "",
				contextId: "",
				status: { state: "TASK_STATE_COMPLETED", message: direct },
			}
			wait.taskId = task.id
			// After this send returns, as a reply over a socket arrives after the send that asked for it.
			setImmediate(() => {
				if (generation === started && open.get(slotOf(peer)) === wait) void settle(wait, task)
			})
			return { ok: true }
		},

		/** Stops every check: on shutdown, on a session switch, and when messages are turned off. */
		stop() {
			generation++
			for (const wait of open.values()) clearTimeout(wait.timer)
			open.clear()
		},
	}
}
