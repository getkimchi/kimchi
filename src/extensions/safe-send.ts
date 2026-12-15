/**
 * Guarded `pi.sendMessage` that swallows stale-ctx errors.
 *
 * Deferred callbacks can outlive a session replacement. Guard synchronous
 * stale-context failures while allowing genuine errors to surface.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { isStaleCtxError } from "./stale-ctx.js"

export function safeSendMessage(
	pi: ExtensionAPI,
	message: Parameters<ExtensionAPI["sendMessage"]>[0],
	options?: Parameters<ExtensionAPI["sendMessage"]>[1],
): void {
	try {
		pi.sendMessage(message, options)
	} catch (err) {
		if (!isStaleCtxError(err)) throw err
	}
}
