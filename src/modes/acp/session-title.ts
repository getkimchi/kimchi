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
import { appendFileSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseSessionEntries, type SessionInfoEntry } from "@earendil-works/pi-coding-agent"
import { resolveSessionPathById } from "./session-file.js"

/** Resolve the JSONL file for a session id anywhere under the sessions root. */
export function findSessionPathById(sessionsRoot: string, sessionId: string): string | null {
	let dirs: string[]
	try {
		dirs = readdirSync(sessionsRoot, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
			.map((entry) => join(sessionsRoot, entry.name))
	} catch {
		return null
	}
	for (const dir of dirs) {
		try {
			const match = resolveSessionPathById(dir, sessionId)
			if (match) return match
		} catch {
			// An unreadable project directory must not hide sessions elsewhere.
		}
	}
	return null
}

/**
 * The id of the last entry in a session file, which is the leaf a new entry
 * attaches to, plus every id already in the file so a fresh id cannot
 * collide. The leaf is `null` when the file holds only its header.
 *
 * Pi's parser skips malformed lines, so a partially written trailing line
 * (a concurrent append) does not hide the leaf that came before it.
 */
function readLeaf(content: string): { id: string | null; taken: Set<string> } {
	const taken = new Set<string>()
	let leafId: string | null = null
	for (const entry of parseSessionEntries(content)) {
		if (entry.type === "session") continue
		taken.add(entry.id)
		leafId = entry.id
	}
	return { id: leafId, taken }
}

/** A fresh 8-hex entry id, matching pi's own `generateId` shape. */
function generateEntryId(taken: Set<string>): string {
	for (let i = 0; i < 100; i++) {
		const id = randomUUID().slice(0, 8)
		if (!taken.has(id)) return id
	}
	return randomUUID()
}

/**
 * Append a `session_info` entry carrying `title` to the session file at
 * `sessionPath`. Returns the stored title.
 *
 * The entry mirrors pi's own `appendSessionInfo` shape, so `session/list`
 * (which reads the newest `session_info` entry) reports the new title.
 */
export function appendSessionTitle(sessionPath: string, title: string): string {
	const content = readFileSync(sessionPath, "utf-8")
	const leaf = readLeaf(content)
	const entry: SessionInfoEntry = {
		type: "session_info",
		id: generateEntryId(leaf.taken),
		parentId: leaf.id,
		timestamp: new Date().toISOString(),
		name: title,
	}
	// A valid final JSONL record may be unterminated. Keep it separate from
	// the new entry instead of concatenating two objects on one line.
	const separator = content && !content.endsWith("\n") ? "\n" : ""
	appendFileSync(sessionPath, `${separator}${JSON.stringify(entry)}\n`, "utf8")
	return title
}

/**
 * Rename a persisted session by id, searching the agent dir's session tree.
 *
 * Returns the stored title, or `null` when no session file with that id
 * exists.
 */
export function setPersistedSessionTitle(agentDir: string, sessionId: string, title: string): string | null {
	const sessionsRoot = join(agentDir, "sessions")
	const sessionPath = findSessionPathById(sessionsRoot, sessionId)
	if (!sessionPath) return null
	return appendSessionTitle(sessionPath, title)
}
