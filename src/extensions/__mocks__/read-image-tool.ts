import { ToolExecutionComponent } from "@earendil-works/pi-coding-agent"
import { ProcessTerminal, TuiMainScreen } from "@earendil-works/pi-tui"
import { expect, vi } from "vitest"
import type { createExtensionApi } from "./extension-api.js"
import { sizedPng } from "./sized-png.js"

/** A finished read ToolExecutionComponent with one image result, through the
 * read definition registered on `rendering`. */
export function createReadImageComponent(
	rendering: ReturnType<typeof createExtensionApi>,
	options: { callId?: string; path?: string; showImages?: boolean; image?: string } = {},
): ToolExecutionComponent {
	const definition = rendering.getRegisteredTool("read")
	expect(definition).toBeDefined()
	const callId = options.callId ?? "read-image"
	const tui = new TuiMainScreen(new ProcessTerminal())
	vi.spyOn(tui, "requestRender").mockImplementation(() => {})
	const component = new ToolExecutionComponent(
		"read",
		callId,
		{ path: options.path ?? `${callId}.png` },
		{ showImages: options.showImages ?? true, imageWidthCells: 32 },
		definition,
		tui,
		"/tmp",
	)
	component.updateResult({
		content: [
			{ type: "text", text: "Read image file [image/png]" },
			// 400x250: aspect-ratio fixture small enough not to need thumbnail preparation.
			{ type: "image", data: options.image ?? sizedPng(400, 250), mimeType: "image/png" },
		],
		isError: false,
	})
	return component
}
