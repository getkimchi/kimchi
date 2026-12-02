import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable"
import { isHarnessSteer } from "../../extensions/steer-marker.js"
import { CAPABILITIES_KEY } from "./capabilities.js"

const MESSAGE_SOURCE_META_KEY = "messageSource"

/** Add harness provenance in place, preserving existing message metadata. */
export function addHarnessMessageSource(update: SessionUpdate, text: string, enabled: boolean): void {
	if (!enabled || !isHarnessSteer(text)) return
	const meta = update._meta ?? {}
	const namespace = (meta[CAPABILITIES_KEY] ?? {}) as Record<string, unknown>
	namespace[MESSAGE_SOURCE_META_KEY] = "harness"
	meta[CAPABILITIES_KEY] = namespace
	update._meta = meta
}
