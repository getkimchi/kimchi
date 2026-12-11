import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

/** Populate the real footer's extension-status provider with deterministic memory counts. */
export default function statusLineMemoryProbe(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		ctx.ui.setStatus("memory", "2")
		ctx.ui.setStatus("memory-saved", "1")
	})
}
