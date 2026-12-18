import type { RemoteWorkspaceNode } from "../service.js"
import { ConnectError, NOT_READY_REASON } from "../sessions/connect.js"
import { remoteErrorReason } from "../sessions/remote-text.js"

export const WAKE_ROW = "Resume and load sessions"
export const WAIT_ROW = "Load sessions when ready"
export const HIBERNATED_NOTE = "Workspace is hibernated, no running sessions. Resume workspace to load sessions."
export const STARTING_NOTE = "This workspace is still starting. Load its sessions when it is ready."
export const WAKING_NOTE = "Resuming the workspace… This can take a minute."
export const WAITING_NOTE = "Waiting for the workspace to start…"
/** The reason when the workspace woke but its probe could not reach it. */
export const WOKEN_UNREACHABLE = "Could not reach the workspace after it resumed"

export function wakeFailedNote(reason: string): string {
	return `Could not resume the workspace: ${reason.replace(/\.+$/, "")}. Press Enter to try again.`
}

export type WakeFn = (node: RemoteWorkspaceNode, signal: AbortSignal) => Promise<RemoteWorkspaceNode>

export type WakeState = { kind: "waking"; controller: AbortController } | { kind: "failed"; reason: string }

/** Only these offer the wake row: kimchi cannot list their sessions without waking them. */
export function canWake(node: RemoteWorkspaceNode): boolean {
	return node.row.status === "hibernated" || node.row.status === "starting"
}

export function wakeRowTitle(node: RemoteWorkspaceNode): string {
	return node.row.status === "starting" ? WAIT_ROW : WAKE_ROW
}

/** The note under the wake row, by the state of the wake. */
export function wakeNote(node: RemoteWorkspaceNode, state: WakeState | undefined): string {
	const starting = node.row.status === "starting"
	if (state?.kind === "waking") return starting ? WAITING_NOTE : WAKING_NOTE
	if (state?.kind === "failed") return wakeFailedNote(state.reason)
	return starting ? STARTING_NOTE : HIBERNATED_NOTE
}

function reasonOf(err: unknown): string {
	// Its message ends with "Try again from …", which would repeat the note's own retry hint.
	if (err instanceof ConnectError && err.kind === "not-ready") return NOT_READY_REASON
	return remoteErrorReason(err)
}

/**
 * The wakes the panel started, by workspace ID. Leaving a wake only stops the
 * wait: the backend goes on, so a late result must never reach the panel.
 */
export class Wakes {
	private readonly states = new Map<string, WakeState>()

	constructor(
		private readonly wake: WakeFn,
		private readonly onWoken: (node: RemoteWorkspaceNode) => void,
		private readonly onChange: () => void,
	) {}

	get(id: string): WakeState | undefined {
		return this.states.get(id)
	}

	/** Enter on the wake row. A second Enter while it runs does nothing. */
	start(node: RemoteWorkspaceNode): void {
		const { id } = node.row
		if (this.states.get(id)?.kind === "waking") return
		const controller = new AbortController()
		this.states.set(id, { kind: "waking", controller })
		const settle = (apply: () => void) => {
			if (controller.signal.aborted) return
			apply()
			this.onChange()
		}
		this.wake(node, controller.signal).then(
			(woken) =>
				settle(() => {
					if (woken.unreachable) {
						this.states.set(id, { kind: "failed", reason: WOKEN_UNREACHABLE })
						return
					}
					this.states.delete(id)
					this.onWoken(woken)
				}),
			(err) => settle(() => this.states.set(id, { kind: "failed", reason: reasonOf(err) })),
		)
	}

	/** The user left the workspace: stop waiting, and show a fresh wake row when they come back. */
	leave(id: string): void {
		const state = this.states.get(id)
		if (state?.kind === "waking") state.controller.abort()
		this.states.delete(id)
	}

	leaveAll(): void {
		for (const id of [...this.states.keys()]) this.leave(id)
	}
}
