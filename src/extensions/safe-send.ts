/**
 * Guarded wrappers around `pi` action methods that swallow stale-ctx errors.
 *
 * Deferred callbacks can outlive a session replacement. Guard synchronous
 * stale-context failures while allowing genuine errors to surface.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { isStaleCtxError } from "./stale-ctx.js"

/** Run an action, returning false only when its context is stale. */
function tryPiAction(action: () => void): boolean {
	try {
		action()
		return true
	} catch (err) {
		if (isStaleCtxError(err)) return false
		throw err
	}
}

export function safeSendMessage(
	pi: ExtensionAPI,
	message: Parameters<ExtensionAPI["sendMessage"]>[0],
	options?: Parameters<ExtensionAPI["sendMessage"]>[1],
): void {
	tryPiAction(() => {
		pi.sendMessage(message, options)
	})
}
