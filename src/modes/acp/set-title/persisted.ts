// Rename a persisted (not live) session by appending a `session_info` entry
// to its JSONL.
//
// The canonical ACP `session/set_title` method may target a session that is not
// active on this connection — a client renames a session it found through
// `session/list`. There is no AgentSession runtime for such a session, so the
// title is written straight to the session log.
//
// The entry is appended rather than written through a `SessionManager`:
// opening a closed session through pi has two side effects a rename must not
// have. It registers the file as this process's "live session file", which
// repoints `globalThis.__kimchiSessionFile` — the fallback the *active*
// session's tool-output hydration reads (see src/extensions/side-chat/store.ts,
// which avoids the file-backed SessionManager for the same reason). And
// `open()` migrates old session versions in place, rewriting the whole file.
//
// Neither happens for a current-version session, but a rename has no business
// rewriting a transcript either way.

import { randomUUID } from "node:crypto"
import { appendFile, open, readdir } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { parseSessionEntries, type SessionInfoEntry } from "@earendil-works/pi-coding-agent"
import { resolveSessionPathById } from "../session-file.js"

/** Resolve the JSONL file for a session id anywhere under the sessions root. */
export async function findSessionPathById(sessionsRoot: string, sessionId: string): Promise<string | null> {
	let dirs: string[]
	try {
		dirs = (await readdir(sessionsRoot, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
			.map((entry) => join(sessionsRoot, entry.name))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
		throw error
	}
	let discoveryError: unknown
	for (const dir of dirs) {
		try {
			const match = resolveSessionPathById(dir, sessionId)
			if (match) return match
		} catch (error) {
			// An unreadable project directory must not hide sessions elsewhere,
			// but a failed lookup is not proof that the session is absent.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") discoveryError ??= error
		}
	}
	if (discoveryError !== undefined) throw discoveryError
	return null
}

// Pi serializes its normal entries with type first and id second. Read those
// fields without JSON-parsing large tool results or message bodies; unusual
// field ordering still takes the correctness fallback below.
const PI_ENTRY_PREFIX = /^\{\s*"type"\s*:\s*"([^"\\]+)"\s*,\s*"id"\s*:\s*"([A-Za-z0-9-]+)"/
const SESSION_HEADER_PREFIX = /^\{\s*"type"\s*:\s*"session"/

function readEntryId(line: string): string | null {
	if (SESSION_HEADER_PREFIX.test(line)) return null
	const prefix = PI_ENTRY_PREFIX.exec(line)
	if (prefix && line.trimEnd().endsWith("}")) return prefix[2]
	const entry = parseSessionEntries(line)[0]
	return entry && entry.type !== "session" ? entry.id : null
}

/** Read only entry identities, asynchronously, without building a transcript. */
async function readLeafAndTrailingNewline(sessionPath: string): Promise<{ leafId: string | null; newline: boolean }> {
	const file = await open(sessionPath, "r")
	try {
		const { size } = await file.stat()
		let newline = true
		if (size > 0) {
			const lastByte = Buffer.allocUnsafe(1)
			await file.read(lastByte, 0, 1, size - 1)
			newline = lastByte[0] === 10
		}
		const lines = createInterface({ input: file.createReadStream({ encoding: "utf8", start: 0 }), crlfDelay: Infinity })
		let leafId: string | null = null
		for await (const line of lines) {
			const id = readEntryId(line)
			if (id) leafId = id
		}
		return { leafId, newline }
	} finally {
		await file.close()
	}
}

/**
 * Append a `session_info` entry carrying `title` to the session file at
 * `sessionPath`. Returns the stored title.
 *
 * The entry mirrors pi's own `appendSessionInfo` shape, so `session/list`
 * (which reads the newest `session_info` entry) reports the new title.
 */
export async function appendSessionTitle(sessionPath: string, title: string): Promise<string> {
	const { leafId, newline } = await readLeafAndTrailingNewline(sessionPath)
	const entry: SessionInfoEntry = {
		type: "session_info",
		// The full UUID makes collisions across independently writing processes
		// vanishingly unlikely without retaining every historical entry id.
		id: randomUUID(),
		parentId: leafId,
		timestamp: new Date().toISOString(),
		name: title,
	}
	// A valid final JSONL record may be unterminated. Keep it separate from
	// the new entry instead of concatenating two objects on one line.
	const separator = newline ? "" : "\n"
	await appendFile(sessionPath, `${separator}${JSON.stringify(entry)}\n`, "utf8")
	return title
}

/**
 * Rename a persisted session by id, searching the agent dir's session tree.
 *
 * Returns the stored title, or `null` when no session file with that id
 * exists.
 */
export async function setPersistedSessionTitle(
	agentDir: string,
	sessionId: string,
	title: string,
): Promise<string | null> {
	const sessionsRoot = join(agentDir, "sessions")
	const sessionPath = await findSessionPathById(sessionsRoot, sessionId)
	if (!sessionPath) return null
	return appendSessionTitle(sessionPath, title)
}
