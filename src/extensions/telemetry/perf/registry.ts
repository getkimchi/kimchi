import type { StartMark } from "./marks.js"

export const STARTUP_KEY = "load:startup"
export const PENDING_KEY = "load:pending"
const PENDING_CAP_MS = 600_000

interface PendingLoadMark {
	oldSessionId: string
	mark: StartMark
	setAtMs: number
}

export class ActivityRegistry {
	private readonly keys = new Map<string, { overlapped: boolean }>()
	private busy = false
	private pending: PendingLoadMark | undefined

	constructor(private readonly nowMs: () => number) {}

	add(key: string): void {
		const others = this.keys.size > (this.keys.has(key) ? 1 : 0)
		if (others) for (const entry of this.keys.values()) entry.overlapped = true
		if (!this.keys.has(key)) this.keys.set(key, { overlapped: others })
		this.busy = true
	}

	/** True if any other key was present at some moment while this key was held. */
	isOverlapped(key: string): boolean {
		return this.keys.get(key)?.overlapped ?? false
	}

	remove(key: string): void {
		this.keys.delete(key)
	}

	/** True if the registry was non-empty at any moment since the last call. Then resets to the current state. */
	takeWasBusy(): boolean {
		const was = this.busy
		this.busy = this.keys.size > 0
		return was
	}

	setPending(oldSessionId: string, mark: StartMark): void {
		// Removing first gives the new mark a fresh overlapped flag.
		this.remove(PENDING_KEY)
		this.pending = { oldSessionId, mark, setAtMs: this.nowMs() }
		this.add(PENDING_KEY)
	}

	getPending(): PendingLoadMark | undefined {
		return this.pending
	}

	clearPending(): void {
		this.pending = undefined
		this.remove(PENDING_KEY)
	}

	/** Drops the pending mark if it is older than PENDING_CAP_MS. */
	expirePending(): void {
		if (this.pending && this.nowMs() - this.pending.setAtMs > PENDING_CAP_MS) this.clearPending()
	}
}
