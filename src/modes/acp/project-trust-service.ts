// ACP project-trust orchestration. Keeps persistence, live gate pins,
// notifications, and resource refresh behavior together without growing the
// main ACP server adapter.

import type { AgentContext } from "@agentclientprotocol/sdk/unstable"
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent"
import { terminateWorkspaceTypeScriptClients } from "../../extensions/lsp/client.js"
import { pinProjectTrustResolution } from "../../project-scope-trust.js"
import type { SessionRecord } from "./session-record.js"
import {
	buildPathTrustInfo,
	buildProjectTrustUpdateForNotification,
	isPathWithin,
	notifyProjectTrustUpdate,
	parsePathTrustDecision,
	pathTrustResponse,
	repinTrustAffectedSessions,
	requireAbsolutePath,
} from "./trust-updates.js"

export interface ProjectTrustServiceDeps {
	conn: AgentContext
	agentDir: string
	sessions: ReadonlyMap<string, SessionRecord>
	refreshSkillWatcher: () => void
	requestCommandsRefresh: () => void
	includeDecisionState: () => boolean
}

/** Owns ACP project-trust writes and the resulting live-session refreshes. */
export class ProjectTrustService {
	constructor(private readonly deps: ProjectTrustServiceDeps) {}

	/**
	 * Push trust state after session creation/load with deferred timing so
	 * clients register the session first. Unaware clients ignore this additive
	 * extNotification. Store failures stay contained in this fire-and-forget
	 * callback; the trust gates remain fail-closed.
	 */
	scheduleUpdate(sessionId: string): void {
		setImmediate(() => {
			const record = this.deps.sessions.get(sessionId)
			if (!record) return
			try {
				const includeDecisionState = this.deps.includeDecisionState()
				const update = buildProjectTrustUpdateForNotification(
					sessionId,
					record,
					new ProjectTrustStore(this.deps.agentDir),
					this.deps.agentDir,
					includeDecisionState,
				)
				if (update) notifyProjectTrustUpdate(this.deps.conn, update, includeDecisionState)
			} catch (error) {
				const errorType = error instanceof Error ? error.name : typeof error
				console.error(
					`[acp-project-trust] could not open trust store in ${JSON.stringify(this.deps.agentDir)} for session ${JSON.stringify(sessionId)}; skipping project trust notification (${errorType}). Repair or remove trust.json and retry.`,
				)
			}
		})
	}

	/** Resolve sessionless trust state through the store's nearest-wins walk. */
	getPathTrust(params: Record<string, unknown>): Record<string, unknown> {
		const path = requireAbsolutePath(params.path)
		return pathTrustResponse(buildPathTrustInfo(new ProjectTrustStore(this.deps.agentDir), path))
	}

	/** Persist a sessionless trust decision and refresh every affected session. */
	async setPathTrust(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const path = requireAbsolutePath(params.path)
		const decision = parsePathTrustDecision(params.decision)
		const trusted = decision === "trust"

		const store = new ProjectTrustStore(this.deps.agentDir)
		store.set(path, trusted)
		pinProjectTrustResolution(path, { projectScopeAllowed: trusted, workspaceCodeAllowed: trusted })

		// Re-mirror from the store rather than blindly clearing pins: a session's
		// cwd pin can otherwise shadow the newly written ancestor decision, while
		// a deeper stored decision must keep winning over an ancestor revoke.
		await this.refreshAffectedSessions(store, path, trusted)

		return pathTrustResponse(buildPathTrustInfo(store, path))
	}

	/**
	 * Re-mirror live gate pins under `root`, then notify and refresh those
	 * sessions. The commands sweep also invalidates cached system-prompt skill
	 * blocks. Notifications happen on grant and revoke, including when TypeScript
	 * teardown fails, because the gates have already changed.
	 */
	async refreshAffectedSessions(
		store: ProjectTrustStore,
		root: string,
		grant: boolean,
		inMemoryOverride?: { cwd: string; trusted: boolean },
		answeredRecord?: SessionRecord,
	): Promise<void> {
		repinTrustAffectedSessions(this.deps.sessions.values(), store, root, inMemoryOverride)
		try {
			// Denial is pinned above before this first await. The trust-write
			// response completes only after every TypeScript tree has exited.
			if (!grant) await terminateWorkspaceTypeScriptClients()
			// Only accepted session-bound answers change live record state.
			if (answeredRecord) answeredRecord.projectTrustAnswered = true
		} finally {
			for (const [id, other] of this.deps.sessions) {
				if (!isPathWithin(other.cwd, root)) continue
				const includeDecisionState = this.deps.includeDecisionState()
				const update = buildProjectTrustUpdateForNotification(
					id,
					other,
					store,
					this.deps.agentDir,
					includeDecisionState,
				)
				if (update) notifyProjectTrustUpdate(this.deps.conn, update, includeDecisionState)
			}
			if (grant) {
				// Re-derive watcher roots on grant: untrusted project skill roots were
				// not watched, so post-grant edits otherwise would not refresh palettes.
				this.deps.refreshSkillWatcher()
			}
			this.deps.requestCommandsRefresh()
		}
	}
}
