/**
 * The chats saved in a workspace. The workspace's own kimchi lists them over
 * ACP, so this works with the release it has. ACP leaves out every chat with
 * a parent: subagent runs, and also forks.
 */

import { shellQuote } from "../../teleport/provisioning/sandbox-ssh.js"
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
const LOCATE_TIMEOUT_MS = 8_000
const ACP_COMMAND = "bash -lc 'exec kimchi --mode acp'"
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isSafeRemotePath(value: unknown): value is string {
	return typeof value === "string" && value.startsWith("/") && !/\p{Cc}/u.test(value)
}

function isChatId(value: unknown): value is string {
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
		// Login shell output without a line end can come before the message.
		const message: unknown = JSON.parse(line.slice(Math.max(0, line.indexOf('{"jsonrpc"'))))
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

function locateScript(chat: { id: string; cwd: string }): string {
	return [
		`for f in "$HOME"/.config/kimchi/harness/sessions/*/*_${chat.id}.jsonl; do`,
		`  if [ -f "$f" ]; then printf 'path=%s\\n' "$f"; break; fi`,
		"done",
		`cwd=${shellQuote(chat.cwd)}`,
		`[ -d "$cwd" ] || cwd="$HOME"`,
		`printf 'cwd=%s\\n' "$cwd"`,
		"",
	].join("\n")
}

/**
 * The file of a chat, and the folder to open it in. Undefined when the chat is
 * gone. kimchi gets the file and not the id, because it offers to fork a chat
 * that it finds by id in another folder.
 */
export async function locateChat(
	ssh: RemoteSsh,
	target: RemoteTarget,
	chat: { id: string; cwd: string },
	signal?: AbortSignal,
): Promise<{ path: string; cwd: string } | undefined> {
	if (!isChatId(chat.id)) throw new Error("Invalid chat id")
	const result = await ssh.exec(target, "bash -s", {
		stdin: locateScript(chat),
		timeoutMs: LOCATE_TIMEOUT_MS,
		signal,
	})
	if (result.code !== 0) {
		const detail = result.stderr.trim().split("\n")[0] || `ssh exited with code ${result.code}`
		throw new Error(`Could not find the chat: ${detail}`)
	}
	const value = (key: string) =>
		result.stdout
			.split("\n")
			.find((line) => line.startsWith(`${key}=`))
			?.slice(key.length + 1)
	const path = value("path")
	const cwd = value("cwd")
	const bad = () => new Error("Could not find the chat: the workspace sent a wrong answer")
	if (!isSafeRemotePath(cwd)) throw bad()
	if (path === undefined) return undefined
	if (!isSafeRemotePath(path) || !path.endsWith(".jsonl")) throw bad()
	return { path, cwd }
}
