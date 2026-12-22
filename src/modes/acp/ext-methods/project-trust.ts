// ACP extension method handler for the `_kimchi.dev/set_project_trust`
// trust-survey decision (LLM-3628). Extracted verbatim from server.ts — the
// server wires in its session map and the shared
// refreshTrustAffectedSessions tail via a host object.

import { RequestError } from "@agentclientprotocol/sdk/unstable"
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent"
import {
	isProjectScopeAllowed,
	setProjectScopeTrusted,
	setProjectWorkspaceCodeAllowed,
} from "../../../project-scope-trust.js"
import type { SessionRecord } from "../session-record.js"
import {
	computeBlockedTrustCategories,
	parentTrustPath,
	parseProjectTrustDecision,
	projectTrustResponse,
} from "../trust-updates.js"

/**
 * Server-side dependencies `handleSetProjectTrust` needs. The server supplies
 * its live session map (for looking up the requesting session and its cwd),
 * the agent directory backing pi's ProjectTrustStore, and its bound
 * `refreshTrustAffectedSessions` tail (store-backed pin re-mirroring, watcher
 * refresh, refresher sweep, and per-session notification pushes).
 */
export interface ProjectTrustHost {
	/** Agent config dir; trust.json lives under it via ProjectTrustStore. */
	agentDir: string
	/** The server's live sessions, for sessionId -> record.cwd resolution. */
	sessions: ReadonlyMap<string, SessionRecord>
	/**
	 * The server's shared trust-write tail: re-mirror every live session's
	 * in-memory gate pin under `root` from `store`'s nearest-wins resolution,
	 * then notify and refresh those sessions.
	 */
	refreshAffectedSessions: (
		store: ProjectTrustStore,
		root: string,
		grant: boolean,
		inMemoryOverride?: { cwd: string; trusted: boolean },
		sessionDecisionRecord?: SessionRecord,
	) => Promise<void>
}

/**
 * `_kimchi.dev/set_project_trust` — record the client's trust-survey decision
 * for the session's project (LLM-3628).
 *
 * - "trust" / "deny_persist" persist via pi's ProjectTrustStore (canonical
 *   keying is the store's job — the /var vs /private/var trap lives there).
 * - "trust_parent" mirrors the TUI's "Trust parent folder" option exactly:
 *   it persists { [parent]: true, [cwd]: null } (one level up — the same
 *   single-level semantics pi's getProjectTrustOptions offers) and the
 *   clearing write keeps the parent's grant the nearest entry for the cwd.
 *   Sessions under that parent are refreshed and notified too.
 * - "trust_session" opens the gate for this connection only — the mirror
 *   of "deny": skills load live, but nothing is stored and the next
 *   session asks again.
 * - "deny" keeps the decision in-memory for this connection only.
 * - The kimchi project-scope gate is updated immediately, and the skill
 *   palette + system-prompt skill list refresh live on BOTH grant and
 *   revoke (no session restart): the refresher sweep re-runs
 *   resources_discover per session, and the per-loader skill-list block
 *   cache is invalidated so the next prompt rebuild advertises (or
 *   drops) the project skills.
 * - "deny" does NOT override an existing persisted grant for the cwd: it
 *   is meaningful only for a previously-undecided project, keeping this
 *   connection untrusted while the stored decision (if any) keeps
 *   governing new sessions. To override a stored grant, the client must
 *   send "deny_persist".
 * - Other gated categories (project config, .pi settings) keep applying on
 *   the next session; the returned `blocked` list tells the client what.
 */
export async function handleSetProjectTrust(
	host: ProjectTrustHost,
	params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const sessionId = params.sessionId
	if (typeof sessionId !== "string" || sessionId.length === 0) {
		throw RequestError.invalidParams(undefined, "sessionId must be a non-empty string")
	}
	const record = host.sessions.get(sessionId)
	if (!record) {
		throw RequestError.invalidParams(undefined, `unknown sessionId ${sessionId}`)
	}
	const decision = parseProjectTrustDecision(params.decision)
	const trusted = decision === "trust" || decision === "trust_session" || decision === "trust_parent"
	const cwd = record.cwd
	const store = new ProjectTrustStore(host.agentDir)
	// Validate the store before changing any live state. Persisted writes know
	// their result on success; session-only decisions reuse this snapshot.
	const persistedEntry = store.getEntry(cwd)

	// The directory whose stored decision governs the requesting session —
	// the cwd for every decision except trust_parent, which grants the
	// parent. Also the subtree of live sessions that must be notified and
	// refreshed: trust is per-directory, not per-session, and the gate
	// lookup walks ancestors, so a parent grant covers sibling sessions
	// under it too.
	let affectedRoot = cwd
	if (decision === "trust_parent") {
		const parent = parentTrustPath(cwd)
		if (parent === undefined) {
			throw RequestError.invalidParams(undefined, "session cwd is at the filesystem root; no parent to trust")
		}
		// Same update shape pi's "Trust parent folder" option writes
		// (getProjectTrustOptions): grant the parent, clear any decision
		// pinned on the cwd so the parent's is the nearest entry.
		new ProjectTrustStore(host.agentDir).setMany([
			{ path: parent, decision: true },
			{ path: cwd, decision: null },
		])
		setProjectScopeTrusted(parent, true)
		setProjectWorkspaceCodeAllowed(parent, true)
		affectedRoot = parent
	} else if (decision === "trust") {
		new ProjectTrustStore(host.agentDir).set(cwd, true)
		setProjectScopeTrusted(cwd, true)
		setProjectWorkspaceCodeAllowed(cwd, true)
	} else if (decision === "deny_persist") {
		new ProjectTrustStore(host.agentDir).set(cwd, false)
		setProjectScopeTrusted(cwd, false)
		setProjectWorkspaceCodeAllowed(cwd, false)
	} else {
		// "trust_session" / "deny": in-memory only, nothing persisted. Scope
		// caveat: the gate pin is keyed by cwd in the process-wide map
		// (src/project-scope-trust.ts), not by session — so a second session
		// on the SAME cwd shares the decision, and a new session at that cwd
		// re-pins fail-closed at start (createSessionSettings), stomping a
		// prior trust_session grant. Session-granular pins are a known v1
		// limitation; only different-cwd sessions are isolated.
		setProjectScopeTrusted(cwd, trusted)
		setProjectWorkspaceCodeAllowed(cwd, trusted)
	}

	// Session start pins a fail-closed decision on the session cwd when the
	// project is undecided — and the ancestor-walking lookup would find that
	// pin BEFORE the decision just recorded on affectedRoot, shadowing it
	// (the in-memory analogue of why pi's "Trust parent folder" clears the
	// cwd's store entry with `decision: null`). The sweep below re-mirrors
	// every live session's pin from the store so the walk resolves through
	// the new decision. Session-scoped decisions (trust_session/deny) live
	// only in this in-memory map — the store has no entry for them — so the
	// requester's own cwd is overridden with the in-memory decision instead
	// of a store lookup. Sessions AT affectedRoot are included: without
	// them a session pinned untrusted at the parent would keep shadowing a
	// trust_parent grant.
	const refresh = host.refreshAffectedSessions(
		store,
		affectedRoot,
		trusted,
		decision === "trust_session" || decision === "deny" ? { cwd, trusted } : undefined,
		record,
	)

	// refreshAffectedSessions repins synchronously before its first teardown
	// await. Snapshot the requester's actual post-repin state now, rather than
	// deriving trusted/blocked from the requested decision or letting a later
	// concurrent write change the response. Session-only persisted state keeps
	// the pre-write snapshot; persisted writes use the canonical nearest entry.
	const responseTrusted = isProjectScopeAllowed(cwd)
	const response = {
		sessionId,
		trusted: responseTrusted,
		hasPersistedDecision:
			decision === "trust_session" || decision === "deny" ? persistedEntry !== null : store.getEntry(cwd) !== null,
		hasSessionDecision: true,
		blocked: responseTrusted ? [] : computeBlockedTrustCategories(cwd),
	}

	await refresh
	return projectTrustResponse(response)
}
