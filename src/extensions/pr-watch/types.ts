export type PRRepairMode = "ci" | "reviews" | "all"

export interface PRCheck {
	id: string
	name: string
	state: "pending" | "passed" | "failed" | "skipped" | "cancelled"
	url: string | null
	summary: string
}
export interface PRFeedback {
	id: string
	author: string
	body: string
	path: string | null
	line: number | null
	url: string
	trusted: boolean
}
export interface PRSnapshot {
	provider: "github" | "gitlab"
	repository: string
	number: number
	title: string
	url: string
	branch: string
	headSha: string
	state: "open" | "closed" | "merged"
	checks: PRCheck[]
	feedback: PRFeedback[]
}

/** One watched PR and what the user granted for it; saved with the session. */
export interface WatchTarget {
	url: string
	cwd: string
	/** False once stopped. Stopped targets stay listed so the saved general choice never restarts them. */
	enabled: boolean
	autoFix: boolean
	mode: PRRepairMode
	instructions: string
	attempts: number
	handled: string[]
	/** Identity of the failure the current budget is spent on; a different failure resets `attempts`. */
	failure?: string
	/** Review threads this PR's fixes answered but whose reply is not confirmed yet; they trigger no repair. */
	pending?: PendingReply[]
	/** Review threads whose settlement was already attempted once; they trigger no repair or reply again. */
	quiet?: string[]
}

/** A review thread a landed fix owes a reply to, keyed by its stable thread id. */
export interface PendingReply {
	/** The stable thread key, so follow-up comments and outdated threads keep pointing here. */
	thread: string
	/** The feedback event that queued the thread; it triggers no repair and is answered after the fix. */
	event: string
	/** Thread URL for user-facing messages, when the snapshot carried one. */
	url?: string
	/** The commit whose fix answered this thread; replies name it even if later heads have landed. */
	sha: string
	/** When a poll first saw no checks at all, so a green settle waits one poll for CI to register. */
	emptySince?: string
	/** The head the empty observation belongs to; a newer head earns its own observation window. */
	emptyHead?: string
}

export interface TargetState extends WatchTarget {
	phase: "watching" | "fixing" | "attention" | "error"
	pullRequest: PRSnapshot | null
	checkedAt: string | null
	message: string | null
}

export interface PRWatchState {
	targets: TargetState[]
	/** Requests that failed for some targets while the others started. */
	message: string | null
}
