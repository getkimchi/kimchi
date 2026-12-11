import { RequestError } from "@agentclientprotocol/sdk/unstable"
import { ensureOrgPolicyCurrent } from "../../auth/org-policy-lifecycle.js"
import { needsOrgPolicyRebind } from "../../resources/filter.js"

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
			return await commit()
		} finally {
			this.committing = false
		}
	}

	async refresh(): Promise<void> {
		this.assertNotCommitting()
		await ensureOrgPolicyCurrent()
		this.assertNotCommitting()
	}

	/** Keep authentication commits out until session setup and extension binding finish. */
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

	requireCurrent(sessionManager: object): void {
		if (needsOrgPolicyRebind(sessionManager, true)) {
			throw RequestError.invalidRequest(
				undefined,
				"Organization policy changed. Close and reopen this session before continuing.",
			)
		}
	}
}
