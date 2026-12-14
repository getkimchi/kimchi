import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { defaultMemoryDir } from "./config.js"

/**
 * Shared per-session memory runtime toggle.
 *
 * The session override is deliberately module-level state: it is the one
 * channel through which the ACP server (`set_memory_enabled` ext-method,
 * writing via `AgentSession.sessionManager`) and the in-session `/memory`
 * command (writing via the command context's `ctx.sessionManager`) can act
 * on the same session's memory runtime without the server reaching into the
 * extension closure. The key is the session-manager instance — the same
 * object both surfaces see for one session runtime (verified against the pi
 * SDK types: `ExtensionContext.sessionManager` and `AgentSession.sessionManager` expose the same
 * `SessionManager`). WeakMap keys garbage-collect with dead sessions, so no unregister is needed.
 *
 * Semantics: `undefined` = default (memory active whenever the feature
 * resource is enabled); `false` = disabled for this session only (resets on
 * restart); `true` = explicitly re-enabled for this session. The effective
 * state is `getSessionMemoryOverride(key) ?? true`.
 */

const overrides = new WeakMap<object, boolean>()
const rememberedEpochs = new Map<string, number>()

function resetMarkerPath(root: string): string {
	return join(root, "reset-epoch.json")
}

function acquireResetEpochLock(root: string): () => void {
	const lock = join(root, ".reset-epoch.lock")
	const waitBuffer = new Int32Array(new SharedArrayBuffer(4))
	for (let attempt = 0; attempt < 50; attempt++) {
		try {
			mkdirSync(lock)
			return () => rmdirSync(lock)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
			Atomics.wait(waitBuffer, 0, 0, 1)
		}
	}
	throw new Error("reset epoch lock timed out")
}

/** Incremented after a successful store reset, regardless of which surface initiated it. */
export function bumpMemoryResetEpoch(root = defaultMemoryDir()): void {
	try {
		mkdirSync(root, { recursive: true })
		const release = acquireResetEpochLock(root)
		let next: number
		try {
			next = getMemoryResetEpoch(root) + 1
			const temporary = join(root, `reset-epoch-${process.pid}-${Date.now()}.tmp`)
			writeFileSync(temporary, JSON.stringify({ epoch: next }))
			renameSync(temporary, resetMarkerPath(root))
		} finally {
			release()
		}
		rememberedEpochs.set(root, next)
	} catch (error) {
		console.error(`[memory] failed to persist reset epoch: ${error instanceof Error ? error.message : String(error)}`)
	}
}

/** Live runtimes compare this epoch to discard facts from deleted stores, including CLI resets. */
export function getMemoryResetEpoch(root = defaultMemoryDir()): number {
	try {
		if (!existsSync(resetMarkerPath(root))) return rememberedEpochs.get(root) ?? 0
		const parsed = JSON.parse(readFileSync(resetMarkerPath(root), "utf-8")) as { epoch?: unknown }
		if (typeof parsed.epoch !== "number" || !Number.isSafeInteger(parsed.epoch) || parsed.epoch < 0) {
			throw new Error("invalid memory reset epoch")
		}
		rememberedEpochs.set(root, Math.max(parsed.epoch, rememberedEpochs.get(root) ?? 0))
	} catch (error) {
		console.error(`[memory] failed to read reset epoch: ${error instanceof Error ? error.message : String(error)}`)
	}
	return rememberedEpochs.get(root) ?? 0
}

/** The session's memory override, or undefined when it sits at the default. */
export function getSessionMemoryOverride(key: object): boolean | undefined {
	return overrides.get(key)
}

/**
 * Set (or clear, with undefined) the session's memory override. Flips are
 * picked up by the memory extension at the next agent start — flip
 * detection there resets the digest and delivery ledger.
 */
export function setSessionMemoryOverride(key: object, value: boolean | undefined): void {
	if (value === undefined) overrides.delete(key)
	else overrides.set(key, value)
}
