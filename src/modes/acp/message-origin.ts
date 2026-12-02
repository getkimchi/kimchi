import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable"
import { isHarnessSteer } from "../../extensions/steer-marker.js"
import { kimchiDevMetaOf } from "./capabilities.js"

/** Attach harness provenance without changing the message content or legacy
 * client behavior. The caller supplies the complete message text even for an
 * empty directed-message upsert, so its chunks carry the same provenance. */
export function withHarnessMessageSource<T extends SessionUpdate>(update: T, text: string, enabled: boolean): T {
	if (!enabled || !isHarnessSteer(text)) return update
	return {
		...update,
		_meta: {
			...update._meta,
			...kimchiDevMetaOf({ messageSource: "harness" }),
		},
	}
}
