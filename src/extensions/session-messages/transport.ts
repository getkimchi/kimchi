import net from "node:net"

export const SESSION_PROTOCOL = 2
export const MAX_FRAME_CHARS = 64 * 1024
export const REQUEST_TIMEOUT_MS = 600
export const HOLD_EXPIRY_MS = 5 * 60_000
/** A message names at most this many sessions tagged together with its target. */
export const MAX_TEAM = 64

export interface SessionInfo {
	protocol?: number
	name: string
	ref: string
	/** Saved session's ref when this live inbox needed a different one. */
	sessionRef?: string
	cwd: string
	repository: string
	branch?: string
	state: "idle" | "busy"
	startedAt: number
	/** It takes approval requests and answers them with a code; older sessions do not say so. */
	approvals?: boolean
	/** No user input yet: agents message it only after a user links it with @. */
	fresh?: boolean
}

export const isRef = (value: unknown): value is string =>
	typeof value === "string" && value.length === 6 && /^[0-9a-f]+$/.test(value)

function isInfo(value: unknown): value is SessionInfo {
	if (!value || typeof value !== "object") return false
	const p = value as Partial<SessionInfo>
	return (
		isRef(p.ref) &&
		(p.sessionRef === undefined || isRef(p.sessionRef)) &&
		typeof p.name === "string" &&
		typeof p.cwd === "string" &&
		typeof p.repository === "string" &&
		(p.branch === undefined || typeof p.branch === "string") &&
		(p.state === "idle" || p.state === "busy") &&
		(p.approvals === undefined || typeof p.approvals === "boolean") &&
		(p.fresh === undefined || typeof p.fresh === "boolean") &&
		Number.isFinite(p.startedAt)
	)
}

export type Request =
	| { type: "info" | "watch" }
	| {
			/** Registers that this session delegated work to `ref` and returns the proof token the worker echoes on approvals. */
			type: "delegate"
			ref: string
	  }
	| {
			type: "message"
			from: string
			ref?: string
			mode: string
			text: string
			hops: number
			replyToken?: string
			inReplyTo?: string
			/** Proof that the delegator handed work to the worker; carried on the delegated task and echoed on approval requests. */
			delegation?: string
			/** Marks the message that carries a session's held questions: the receiver asks its own user about them. */
			questions?: boolean
			/** The code of a call the sender asks the receiver to decide; a verdict naming the code decides it. */
			approval?: string
			/** The call needs the receiver's user, in a dialog, not its agent. */
			human?: boolean
			/** With `approval`: the sender no longer waits for that code, so its open dialog closes. */
			withdrawn?: boolean
			/** Refs of the sessions the sender's user tagged together with the target, which the receiver links. */
			team?: string[]
	  }
export type Reply =
	| { ok: true; info?: SessionInfo; held?: boolean; idle?: boolean; watching?: boolean; delegation?: string }
	| { ok: false; error: string }
export type Outcome = "idle" | "exited" | "approved" | "declined" | "expired" | "disconnected"

/** The newline is a delimiter. Both ends count UTF-16 code units in the JSON before it. */
export function writeFrame(socket: net.Socket, value: unknown, end = false): void {
	const line = JSON.stringify(value)
	if (line.length > MAX_FRAME_CHARS)
		throw new Error(`the message is over ${MAX_FRAME_CHARS} characters. Write it to a file and send the path`)
	if (end) socket.end(`${line}\n`)
	else socket.write(`${line}\n`)
}

/** Return true to read a second frame on the same connection, including one already in this chunk. */
export function readFrames(socket: net.Socket, accept: (frame: unknown) => boolean): void {
	let buffer = ""
	socket.setEncoding("utf8")
	const read = (chunk: string) => {
		try {
			let start = 0
			while (start < chunk.length) {
				const newline = chunk.indexOf("\n", start)
				const end = newline < 0 ? chunk.length : newline
				if (buffer.length + end - start > MAX_FRAME_CHARS) throw new Error("frame too large")
				buffer += chunk.slice(start, end)
				if (newline < 0) return
				const frame: unknown = JSON.parse(buffer)
				buffer = ""
				if (!accept(frame)) {
					socket.off("data", read)
					return
				}
				start = newline + 1
			}
		} catch (error) {
			socket.destroy(error instanceof Error ? error : new Error("malformed frame"))
		}
	}
	socket.on("data", read)
}

function parseReply(value: unknown): Reply {
	if (value && typeof value === "object" && "ok" in value) {
		if (value.ok === false && "error" in value && typeof value.error === "string")
			return { ok: false, error: value.error }
		if (
			value.ok === true &&
			(!("info" in value) || isInfo(value.info)) &&
			(!("held" in value) || typeof value.held === "boolean") &&
			(!("watching" in value) || typeof value.watching === "boolean") &&
			(!("idle" in value) || typeof value.idle === "boolean") &&
			(!("delegation" in value) || (typeof value.delegation === "string" && value.delegation.length === 36))
		)
			return value as Reply
	}
	throw new Error("malformed peer reply")
}

/** A watch or approval can produce one later outcome, only on the connection that requested it. */
export function ask(
	path: string,
	request: Request,
	pending?: { sockets: Set<net.Socket>; complete: (outcome: Outcome) => void },
	signal?: AbortSignal,
): Promise<Reply> {
	if (signal?.aborted) return Promise.reject(new Error("aborted"))
	return new Promise((resolve, reject) => {
		const socket = net.createConnection(path)
		pending?.sockets.add(socket)
		const timer = setTimeout(() => socket.destroy(new Error("no answer")), REQUEST_TIMEOUT_MS)
		const onAbort = () => socket.destroy(new Error("aborted"))
		signal?.addEventListener("abort", onAbort, { once: true })
		let waiting: "watch" | "approval" | undefined
		let expiry: NodeJS.Timeout | undefined
		const finish = (outcome: Outcome) => {
			waiting = undefined
			if (pending?.sockets.delete(socket)) pending.complete(outcome)
		}
		socket.on("error", reject)
		socket.once("close", () => {
			clearTimeout(timer)
			clearTimeout(expiry)
			signal?.removeEventListener("abort", onAbort)
			if (waiting) finish(waiting === "watch" ? "exited" : "disconnected")
			pending?.sockets.delete(socket)
			reject(new Error("connection closed before a reply"))
		})
		readFrames(socket, (value) => {
			if (waiting) {
				const outcome = value && typeof value === "object" && "outcome" in value ? value.outcome : undefined
				if (waiting === "watch" && (outcome === "idle" || outcome === "exited")) finish(outcome)
				else if (waiting === "approval" && (outcome === "approved" || outcome === "declined" || outcome === "expired"))
					finish(outcome)
				else throw new Error("unexpected peer outcome")
				socket.destroy()
				return false
			}
			const reply = parseReply(value)
			clearTimeout(timer)
			signal?.removeEventListener("abort", onAbort)
			if (pending && reply.ok) {
				if (request.type === "watch" && reply.watching === true) waiting = "watch"
				if (request.type === "message" && reply.held === true) {
					waiting = "approval"
					expiry = setTimeout(() => socket.destroy(), HOLD_EXPIRY_MS + REQUEST_TIMEOUT_MS).unref()
				}
			}
			if (waiting) socket.unref()
			else socket.destroy()
			resolve(reply)
			return waiting !== undefined
		})
		try {
			writeFrame(socket, { ...request, protocol: SESSION_PROTOCOL })
		} catch (error) {
			reject(error)
			socket.destroy()
		}
	})
}
