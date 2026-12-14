import { RequestError } from "@agentclientprotocol/sdk/unstable"
import { ensureOrgPolicyCurrent, withOrgPolicySignInTransition } from "../../auth/org-policy-lifecycle.js"
import { needsOrgPolicyRebind } from "../../resources/filter.js"
import type { PendingPrompt, SessionRecord } from "./session-record.js"
import type { SessionTurnTarget } from "./types.js"

/** Coordinate credential commits with work admission without adding a wire event. */
export class AcpOrgPolicyAdmission {
	private committing = false
	private opening = 0

	assertNotCommitting(): void {
		if (this.committing) {
			throw RequestError.invalidRequest(undefined, "Kimchi sign-in is being applied. Retry after it finishes.")
		}
	}

	async commit<T>(hasWork: () => boolean, commit: () => Promise<T>): Promise<T> {
		if (this.committing || this.opening || hasWork()) {
			throw RequestError.invalidRequest(
				undefined,
				"Wait for current work to finish before changing your Kimchi sign-in.",
			)
		}
		this.committing = true
		try {
			return await withOrgPolicySignInTransition(commit)
		} finally {
			this.committing = false
		}
	}

	async refresh(): Promise<void> {
		this.assertNotCommitting()
		await ensureOrgPolicyCurrent()
		this.assertNotCommitting()
	}

	/** Reserve the current policy across asynchronous session setup or manual compaction. */
	async open<T>(open: () => Promise<T>): Promise<T> {
		this.assertNotCommitting()
		this.opening++
		try {
			await this.refresh()
			return await open()
		} finally {
			this.opening--
		}
	}

	async compact<T>(options: {
		sessions: ReadonlyMap<string, SessionRecord>
		getTarget: (id: string) => SessionTurnTarget | undefined
		run: (getTarget: (id: string) => SessionTurnTarget | undefined) => Promise<T>
		ownPrompt?: PendingPrompt
	}): Promise<T> {
		const { sessions, getTarget, run, ownPrompt } = options
		let reserved: SessionRecord | undefined
		try {
			return await this.open(() =>
				run((id) => {
					const entry = sessions.get(id)
					const target = getTarget(id)
					if (!entry || !target) return undefined
					const otherPrompt = [...(entry.pendingPrompts ?? [])].some((prompt) => prompt !== ownPrompt)
					if (target.turnActive || otherPrompt) return { ...target, turnActive: true }
					if (entry.manualCompaction || entry.session.isCompacting) {
						throw RequestError.invalidRequest(undefined, "compaction is already in progress for this session")
					}
					this.requireCurrent(entry.session.sessionManager)
					// Pi awaits abort() before setting isCompacting. Keep prompts and
					// credential commits out of that window as well as the summary run.
					entry.manualCompaction = true
					reserved = entry
					return target
				}),
			)
		} finally {
			if (reserved) reserved.manualCompaction = false
		}
	}

	requireCurrent(sessionManager: object): void {
		if (needsOrgPolicyRebind(sessionManager, true)) {
			throw RequestError.invalidRequest(
				undefined,
				"Organization policy changed. Close and reopen this session before continuing.",
			)
		}
	}
}
