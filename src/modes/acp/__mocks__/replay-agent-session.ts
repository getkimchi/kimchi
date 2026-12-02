import { RecordingFakeAgentSession } from "./recording-agent-session.js"

/** Recording fake whose session branch is a settable list of entries, for replay tests. */
export class ReplayFakeSession extends RecordingFakeAgentSession {
	entries: unknown[] = []
	failBranch = false

	constructor(sessionId: string, cwd = "/workspace", parentSessionFile?: string) {
		super(sessionId)
		this.sessionManager.getCwd = () => cwd
		Object.assign(this.sessionManager, {
			getBranch: () => {
				if (this.failBranch) throw new Error("parent recovery failed")
				return this.entries
			},
			getEntries: () => this.entries,
			getSessionFile: () => `/sessions/${sessionId}.jsonl`,
			getHeader: () => ({ cwd, parentSession: parentSessionFile }),
		})
	}
}
