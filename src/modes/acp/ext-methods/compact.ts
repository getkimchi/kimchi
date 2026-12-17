// ACP extension method handler for manually compacting a session's context.
//
// Wire name: `_kimchi.dev/compact`, advertised via _meta["kimchi.dev"].compact.
//
// There is no ACP-native client→agent compaction request (the upstream Session
// Compaction RFD only covers agent→client status updates), so control rides a
// vendor-namespaced ext method — the affordance Zed explicitly asks external
// agents to expose (zed discussion 57947), including optional free-text
// instructions and a force flag that bypasses the token threshold (matching
// Zed's native /compact). Progress and the retained summary stream through the
// `_kimchi.dev/agent_activity` notification (compaction_start/compaction_end);
// this response only carries the terminal outcome.

import { RequestError } from "@agentclientprotocol/sdk/unstable"
import type { CompactionResult } from "@earendil-works/pi-coding-agent"
import { isExpectedCompactionError } from "../../../extensions/compaction-thresholds.js"
import type { SessionTurnTarget } from "../types.js"

export type CompactStatus = "completed" | "cancelled" | "failed"

export type CompactResponse = {
	status: CompactStatus
	summary?: string
	tokensBefore?: number
	firstKeptEntryId?: string
	error?: string
}

/* The bundled AgentSession d.ts declares compact(customInstructions?) only,
 * but the pinned+patched runtime accepts (customInstructions, force) — the
 * second parameter is added by patches/@earendil-works__pi-coding-agent@0.85.1.patch
 * (force bypasses the keep-recent threshold; upstream JS already reads it).
 * Drop this alias once the shipped types declare the force parameter. */
type SessionCompactWithForce = (customInstructions?: string, force?: boolean) => Promise<CompactionResult>

/** Message upstream compact() rejects with when abortCompaction() fires. */
const COMPACTION_CANCELLED_MESSAGE = "Compaction cancelled"

/**
 * Human-readable status line for a compaction outcome, as shown for the
 * /compact command's assistant message. Trailing blank line keeps the message
 * visually separate when a client concatenates chunks. Deliberately omits the
 * compaction summary: a completed compaction reports a one-line status
 * ("Context compacted from N tokens.") mirroring the TUI's collapsed-by-default
 * `[compaction]` row; the summary still reaches interested clients
 * programmatically via this ext method's response and stays in the
 * compaction entry itself.
 */
export function compactOutcomeText(outcome: CompactResponse): string {
	if (outcome.status === "completed") {
		const counts =
			typeof outcome.tokensBefore === "number" ? ` from ${outcome.tokensBefore.toLocaleString("en-US")} tokens` : ""
		return `Context compacted${counts}.\n\n`
	}
	return `Compaction ${outcome.status}${outcome.error ? `: ${outcome.error}` : ""}\n\n`
}

/**
 * Compaction handler for `_kimchi.dev/compact`.
 *
 * Params: `{ sessionId, instructions?, force? }` — instructions and force map
 * one-to-one onto AgentSession.compact(customInstructions, force).
 *
 * Terminal mapping: a successful compact resolves `completed` with the result
 * fields; the "Compaction cancelled" rejection (via `compact_abort`) resolves
 * `cancelled` rather than erroring, mirroring the upstream RFD's `cancelled`
 * terminal status so clients get a stable outcome shape; routine no-op guards
 * ("Nothing to compact", "Already compacted", …, classified by the shared
 * compaction-thresholds wording) resolve `failed` with the message in `error`.
 * Anything else is unexpected and propagates as a JSON-RPC internal error,
 * per the steering handler's convention.
 */
export async function handleCompact(
	getTarget: (sessionId: string) => SessionTurnTarget | undefined,
	params: Record<string, unknown>,
	beforeCompact?: (target: SessionTurnTarget) => void,
): Promise<CompactResponse> {
	const sessionId = params.sessionId
	if (typeof sessionId !== "string" || sessionId.length === 0) {
		throw RequestError.invalidParams(undefined, "sessionId is required and must be a non-empty string")
	}

	const instructions = params.instructions
	if (instructions !== undefined && typeof instructions !== "string") {
		throw RequestError.invalidParams(undefined, "instructions must be a string when provided")
	}

	const force = params.force
	if (force !== undefined && typeof force !== "boolean") {
		throw RequestError.invalidParams(undefined, "force must be a boolean when provided")
	}

	const target = getTarget(sessionId)
	if (!target) {
		throw RequestError.invalidParams(undefined, `unknown sessionId ${sessionId}`)
	}

	if (target.turnActive) {
		throw RequestError.invalidParams(
			undefined,
			"a prompt turn is in progress for this session — cancel it before requesting compaction",
		)
	}

	// Optional upstream hook (failed/stale commands can still replay) runs
	// first; then the credential freshness gate, shared by this handler and
	// the /compact command: a session stamped stale by a credential mutation
	// (e.g. a logout whose refresh sweep failed) must not compact —
	// session.compact() submits model work with the runtime's captured auth
	// snapshot. Invoked synchronously immediately before submission, with no
	// intervening await, so the check itself cannot go stale.
	beforeCompact?.(target)
	target.assertCredentialsFresh()

	try {
		const compact = target.session.compact.bind(target.session) as SessionCompactWithForce
		const result = await compact(instructions, force ?? false)
		return {
			status: "completed",
			summary: result.summary,
			tokensBefore: result.tokensBefore,
			firstKeptEntryId: result.firstKeptEntryId,
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		if (message.includes(COMPACTION_CANCELLED_MESSAGE)) {
			return { status: "cancelled", error: message }
		}
		if (isExpectedCompactionError(message)) {
			return { status: "failed", error: message }
		}
		throw err
	}
}
