import { randomUUID } from "node:crypto"

export const STARTUP_KEY = "load:startup"
export const PENDING_KEY = "load:pending"
const PENDING_CAP_MS = 600_000

interface PendingLoadMark {
	oldSessionId: string
	setAtMs: number
}

export class ActivityRegistry {
	private readonly keys = new Set<string>()
	private busy = false
	private pending: PendingLoadMark | undefined

	constructor(private readonly nowMs: () => number) {}

	add(key: string): void {
		this.keys.add(key)
		this.busy = true
	}

	remove(key: string): void {
		this.keys.delete(key)
	}

	/** Holds a fresh `<prefix><uuid>` key while `fn` runs, and removes it even when `fn` throws. */
	async track<T>(prefix: string, fn: (key: string) => Promise<T>): Promise<T> {
		const key = `${prefix}${randomUUID()}`
		this.add(key)
		try {
			return await fn(key)
		} finally {
			this.remove(key)
		}
	}

	/** True if the registry was non-empty at any moment since the last call. Then resets to the current state. */
	takeWasBusy(): boolean {
		const was = this.busy
		this.busy = this.keys.size > 0
		return was
	}

	setPending(oldSessionId: string): void {
		this.pending = { oldSessionId, setAtMs: this.nowMs() }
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
