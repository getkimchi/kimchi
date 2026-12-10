/**
 * Local/Remote backend selection — the single decision point for which
 * memory runtime a session gets. Local stays the default; Remote is an
 * explicit alternative that is only selected when the user (or org policy)
 * turns on its own resource AND the transport can honour it.
 *
 * This module is pure so the full matrix is unit-testable without touching
 * the filesystem, the org policy, or any network client. Callers supply the
 * already-resolved flags (`isResourceEnabled` and `memoryProcessEnabled`);
 * nothing here reads global state itself.
 */

export type MemoryBackendKind = "local" | "remote" | "none"

/**
 * Why the selection resolved the way it did. `unavailable` is for callers
 * that discover a runtime failure after selection (e.g. an unreachable
 * Remote store); it is never synthesized here.
 */
export type MemorySelectionReason =
	| "selected"
	| "disabled"
	| "conflict"
	| "process-disabled"
	| "capability-required"
	| "unavailable"

export interface MemoryBackendSelection {
	kind: MemoryBackendKind
	reason: MemorySelectionReason
	/** Whether the Local resource was on when the selection was resolved. */
	localEnabled: boolean
	/** Whether the Remote resource was on when the selection was resolved. */
	remoteEnabled: boolean
}

export interface MemoryBackendSelectionInput {
	localEnabled: boolean
	remoteEnabled: boolean
	/** `memoryProcessEnabled()` — the KIMCHI_MEMORY=off process kill switch. */
	processEnabled: boolean
	/**
	 * Whether this transport can represent Remote at all. Every non-ACP
	 * surface passes true; ACP passes the per-session `remoteMemory`
	 * capability declaration.
	 */
	remoteCapable: boolean
}

/**
 * Resolve one session's backend.
 *
 * Precedence:
 * 1. The process kill switch wins over both resources.
 * 2. Remote needs transport capability. This is checked BEFORE the conflict
 *    case: an incapable client must not be told about a Remote resource it
 *    cannot represent (and still gets no Local fallback).
 * 3. Both resources selected (locally or by FORCE_ON) is a conflict — never
 *    a silent winner, because double capture would duplicate every memory.
 * 4. Otherwise the single enabled resource is selected, or nothing is.
 */
export function resolveMemoryBackendSelection(input: MemoryBackendSelectionInput): MemoryBackendSelection {
	const { localEnabled, remoteEnabled, processEnabled, remoteCapable } = input
	const base = { localEnabled, remoteEnabled }
	if (!processEnabled) return { ...base, kind: "none", reason: "process-disabled" }
	if (remoteEnabled && !remoteCapable) return { ...base, kind: "none", reason: "capability-required" }
	if (localEnabled && remoteEnabled) return { ...base, kind: "none", reason: "conflict" }
	if (remoteEnabled) return { ...base, kind: "remote", reason: "selected" }
	if (localEnabled) return { ...base, kind: "local", reason: "selected" }
	return { ...base, kind: "none", reason: "disabled" }
}

/** True when the selection should load a memory runtime at all. */
export function hasActiveMemoryBackend(selection: MemoryBackendSelection): boolean {
	return selection.kind !== "none"
}

/**
 * Human wording for a non-selected state. Shared so the CLI, /memory, ACP
 * and the tool results cannot drift apart.
 */
export function describeMemoryBackendSelection(selection: MemoryBackendSelection): string {
	switch (selection.reason) {
		case "selected":
			return selection.kind === "remote" ? "Remote memory is enabled." : "Local memory is enabled."
		case "process-disabled":
			return "Persistent memory is disabled for this internal harness process."
		case "conflict":
			return "Local and Remote memory are both enabled — no memory backend is active. Disable one resource to resume."
		case "capability-required":
			return "Remote memory requires a client that declares the Remote memory capability."
		case "unavailable":
			return "Remote memory is currently unreachable — it is not an empty store."
		default:
			return "Persistent memory is disabled."
	}
}

/**
 * Monotonic epoch for one runtime's Remote state. Auth changes, resource
 * switches and pauses bump the epoch; in-flight work checks it before
 * mutating state or delivering results so a late settle can never write
 * into a successor generation or clear another backend's data.
 *
 * Retrieval and mutation are separate calls on purpose: a helper that awaited
 * a callback could drop a late *result*, but it could not undo a *mutation*
 * the callback already performed.
 */
export class MemoryRuntimeGeneration {
	private value = 0

	current(): number {
		return this.value
	}

	next(): number {
		this.value += 1
		return this.value
	}

	isCurrent(generation: number): boolean {
		return generation === this.value
	}

	/**
	 * Run a side-effect-free read only while `generation` is current, and
	 * discard its result if a newer generation starts while it is in flight.
	 * The callback MUST NOT mutate state: a late result is dropped, not
	 * rolled back. Mutating callers await their retrieval first, then commit
	 * through `commitIfCurrent`.
	 */
	async readIfCurrent<T>(generation: number, read: () => Promise<T> | T): Promise<T | undefined> {
		if (!this.isCurrent(generation)) return undefined
		const result = await read()
		return this.isCurrent(generation) ? result : undefined
	}

	/**
	 * Commit a synchronous mutation only while `generation` is current. Call
	 * this immediately before the commit, after any await, so a generation
	 * bump during the read cannot write into the successor generation.
	 */
	commitIfCurrent(generation: number, commit: () => void): boolean {
		if (!this.isCurrent(generation)) return false
		commit()
		return true
	}
}
