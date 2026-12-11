/**
 * The chats saved in a workspace. The workspace's own kimchi lists them over
 * ACP, so this works with the release it has. ACP leaves out every chat with
 * a parent: subagent runs, and also forks.
 */

import type { LineIo, RemoteSsh, RemoteTarget } from "./remote-ssh.js"
import { cleanRemoteText } from "./remote-text.js"

export interface SavedChat {
	id: string
	title?: string
	cwd: string
	updatedAt?: Date
}

const LIST_TIMEOUT_MS = 15_000
const LIST_MAX_BYTES = 8 * 1024 * 1024
const ACP_COMMAND = "bash -lc 'exec kimchi --mode acp'"
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function isSafeRemotePath(value: unknown): value is string {
	return typeof value === "string" && value.startsWith("/") && !/\p{Cc}/u.test(value)
}

export function isChatId(value: unknown): value is string {
	return typeof value === "string" && UUID_RE.test(value)
}

function parseChat(entry: unknown): SavedChat | undefined {
	if (!isObject(entry) || !isChatId(entry.sessionId) || !isSafeRemotePath(entry.cwd)) return undefined
	const chat: SavedChat = { id: entry.sessionId, cwd: entry.cwd }
	const title = typeof entry.title === "string" ? cleanRemoteText(entry.title) : ""
	if (title) chat.title = title
	const updatedAt = typeof entry.updatedAt === "string" ? new Date(entry.updatedAt) : undefined
	if (updatedAt && !Number.isNaN(updatedAt.getTime())) chat.updatedAt = updatedAt
	return chat
}

/** Everything here comes from the workspace, so an entry that looks wrong is left out. */
export function parseSessionList(result: unknown): SavedChat[] {
	if (!isObject(result) || !Array.isArray(result.sessions)) throw new Error("kimchi sent no session list")
	return result.sessions.map(parseChat).filter((chat) => chat !== undefined)
}

function parseMessage(line: string): JsonObject | undefined {
	try {
		const message: unknown = JSON.parse(line)
		return isObject(message) && message.jsonrpc === "2.0" ? message : undefined
	} catch {
		// Output of the login shell.
		return undefined
	}
}

async function request(io: LineIo, id: number, method: string, params: JsonObject): Promise<unknown> {
	io.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
	while (true) {
		const line = await io.next()
		if (line === undefined) throw new Error("kimchi did not answer")
		const message = parseMessage(line)
		if (message?.id !== id) continue
		if (isObject(message.error)) {
			const text = typeof message.error.message === "string" ? cleanRemoteText(message.error.message) : ""
			throw new Error(text || "kimchi could not list the chats")
		}
		return message.result
	}
}

export function listSavedChats(ssh: RemoteSsh, target: RemoteTarget, signal?: AbortSignal): Promise<SavedChat[]> {
	return ssh.converse(
		target,
		ACP_COMMAND,
		{ timeoutMs: LIST_TIMEOUT_MS, maxBytes: LIST_MAX_BYTES, signal },
		async (io) => {
			await request(io, 1, "initialize", { protocolVersion: 1, clientCapabilities: {} })
			return parseSessionList(await request(io, 2, "session/list", {}))
		},
	)
}
