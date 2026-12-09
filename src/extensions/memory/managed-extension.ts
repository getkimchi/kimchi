import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { isResourceEnabled } from "../../resources/store.js"
import { resolveMemoryBackendSelection } from "./backend-selection.js"
import { MEMORY_REMOTE_RESOURCE_ID, MEMORY_RESOURCE_ID } from "./config.js"
import { registerMemoryFlag } from "./flag.js"
import { createMemoryExtension } from "./index.js"
import { createRemoteMemoryExtension } from "./remote/runtime.js"
import { memoryProcessEnabled } from "./session-eligibility.js"

export interface ManagedMemoryExtensionOptions {
	/** ACP sessions pass the per-session capability; every other surface is capable. */
	remoteCapable?: boolean
	/** Test seam: resolve the selection without reading settings/org policy. */
	resolveSelection?: () => ReturnType<typeof resolveMemoryBackendSelection>
	/** Test seams forwarded to the selected runtime. */
	createLocalExtension?: () => (pi: ExtensionAPI) => void
	createRemoteExtension?: () => (pi: ExtensionAPI) => void
}

const installed = new WeakSet<ExtensionAPI>()

/**
 * Selection-aware memory loader.
 *
 * Exactly one runtime is installed per session. With neither resource on —
 * or on a conflict, an incapable transport, or the process kill switch — the
 * loader installs only the inert flag registration, so `--memory` stays a
 * known flag without starting any capture or network client.
 *
 * Idempotent per ExtensionAPI: cli.ts registers this factory under both
 * resource ids so either one can load it, and the second gated entry is a
 * no-op rather than a double registration.
 */
export function createManagedMemoryExtension(options: ManagedMemoryExtensionOptions = {}): (pi: ExtensionAPI) => void {
	return function managedMemoryExtension(pi: ExtensionAPI): void {
		if (installed.has(pi)) return
		installed.add(pi)
		const selection =
			options.resolveSelection?.() ??
			resolveMemoryBackendSelection({
				localEnabled: isResourceEnabled(MEMORY_RESOURCE_ID),
				remoteEnabled: isResourceEnabled(MEMORY_REMOTE_RESOURCE_ID),
				processEnabled: memoryProcessEnabled(),
				remoteCapable: options.remoteCapable ?? true,
			})
		if (selection.kind === "local") {
			;(options.createLocalExtension ?? (() => createMemoryExtension()))()(pi)
			return
		}
		if (selection.kind === "remote") {
			;(options.createRemoteExtension ?? (() => createRemoteMemoryExtension()))()(pi)
			return
		}
		registerMemoryFlag(pi)
	}
}
