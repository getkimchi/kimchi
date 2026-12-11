// Session title validation and persistence, shared by the canonical ACP
// `session/set_title` method and the `_kimchi.dev/set_session_title` extension.
//
// Both surfaces write the same `session_info` entry to the session JSONL, so the
// validation and normalization live here: one implementation, no drift.

import { RequestError } from "@agentclientprotocol/sdk/unstable"
import type { AgentSession } from "@earendil-works/pi-coding-agent"

/** Maximum stored title length. Longer titles are rejected with -32602. */
export const SESSION_TITLE_MAX_LENGTH = 256

export type NormalizeSessionTitleOptions = {
	/**
	 * Accept a title that is empty after normalization and store it as such.
	 * An empty `session_info` name clears the session title in pi, so the
	 * Kimchi extension keeps that behavior; the canonical ACP method does not
	 * (the spec requires a non-empty title).
	 */
	allowEmpty?: boolean
}

/**
 * Validate and normalize a session title.
 *
 * Mirrors pi's own `appendSessionInfo` sanitization (newlines become spaces,
 * then the value is trimmed) and the ACP spec's normalization rules: the
 * response carries the stored title, which may differ from the requested one.
 *
 * Throws `RequestError.invalidParams` (-32602) for a non-string title, a title
 * that is empty after normalization (unless `allowEmpty`), or a title over the
 * length limit.
 */
export function normalizeSessionTitle(title: unknown, options: NormalizeSessionTitleOptions = {}): string {
	if (typeof title !== "string") {
		throw RequestError.invalidParams(undefined, "title is required and must be a string")
	}
	// Newlines and runs of whitespace collapse to single spaces; pi does the
	// newline part itself when it appends the entry.
	const normalized = title
		.replace(/[\r\n]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
	if (normalized.length === 0) {
		if (options.allowEmpty) return ""
		throw RequestError.invalidParams(undefined, "title must not be empty")
	}
	if (normalized.length > SESSION_TITLE_MAX_LENGTH) {
		throw RequestError.invalidParams(
			undefined,
			`title must be no longer than ${SESSION_TITLE_MAX_LENGTH} characters (received: ${normalized.length})`,
		)
	}
	return normalized
}

/**
 * Handler for the `_kimchi.dev/set_session_title` ACP extension method.
 *
 * Sets the display title of the requested session. This is the ACP equivalent
 * of the TUI `/name <name>` command: it writes a session_info entry to the
 * JSONL and emits a session_info_changed event, which the ACP agent surfaces
 * to the client as a session_info_update notification.
 *
 * Live sessions only — the extension predates the canonical method and keeps
 * its original contract (empty response, -32602 for an unknown session, an
 * empty title clears the name) so existing Kimchi clients see no change.
 */
export function handleSetSessionTitle(
	getSession: (sessionId: string) => AgentSession | undefined,
	params: Record<string, unknown>,
): Record<string, unknown> {
	const sessionId = params.sessionId
	if (typeof sessionId !== "string" || sessionId.length === 0) {
		throw RequestError.invalidParams(undefined, "sessionId is required and must be a non-empty string")
	}

	// An empty title clears the name in pi; the extension has always allowed it.
	const title = normalizeSessionTitle(params.title, { allowEmpty: true })

	const session = getSession(sessionId)
	if (!session) {
		throw RequestError.invalidParams(undefined, `unknown sessionId ${sessionId}`)
	}

	session.setSessionName(title)
	return {}
}
