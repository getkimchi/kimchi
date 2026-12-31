import type { ImageContent } from "@earendil-works/pi-ai"
import type { Component, OverlayHandle, OverlayOptions } from "@earendil-works/pi-tui"
import { getCapabilities, visibleWidth } from "@earendil-works/pi-tui"
import { trailingImageMarker } from "../utils/image-marker.js"
import { type LayoutRect, rectOf, type SideChatHost } from "./side-chat/harness.js"
import { reportUserImagePreviewError } from "./user-image-preview-error.js"
import { createUserImagePreviewGalleryRenderer } from "./user-image-preview-row.js"
import type { UserImagePreviewDisplaySettings } from "./user-image-preview-settings.js"

interface DraftCursorEditor {
	getCursor(): { line: number; col: number }
	getLines(): string[]
}

/** Narrow the live host editor to the cursor API used by cursor-owned previews. */
export function supportsDraftCursorEditor(editor: object): editor is DraftCursorEditor & Component {
	const candidate = editor as Partial<DraftCursorEditor>
	return typeof candidate.getCursor === "function" && typeof candidate.getLines === "function"
}

/** Return the marker id only when the prompt cursor is directly after that marker. */
export function draftImagePreviewIdAtCursor(editor: DraftCursorEditor): number | undefined {
	const { line, col } = editor.getCursor()
	const marker = trailingImageMarker((editor.getLines()[line] ?? "").slice(0, col))
	return marker ? Number(/\[Image #(\d+)\]/.exec(marker)?.[1]) : undefined
}

interface DraftImagePreviewOverlayOptions {
	host: () => SideChatHost | undefined
	editor: () => DraftCursorEditor & Component
	editorContainer: () => Component | undefined
	images: () => readonly { id: number; source: () => ImageContent | undefined }[]
	terminalSettings: () => UserImagePreviewDisplaySettings
	sessionId: string
	color: (text: string) => string
}

export interface DraftImagePreviewOverlay {
	sync(): void
	dispose(): void
}

function sameEditorRect(a: LayoutRect, b: LayoutRect): boolean {
	return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/** Own one cursor-following, non-capturing overlay and its rendered images. */
export function createDraftImagePreviewOverlay(options: DraftImagePreviewOverlayOptions): DraftImagePreviewOverlay {
	const gallery = createUserImagePreviewGalleryRenderer()
	let overlayHandle: OverlayHandle | undefined
	let lines: readonly string[] = []
	let layoutSettleScheduled = false
	let disposed = false
	const overlayOptions: OverlayOptions = {
		nonCapturing: true,
		width: 1,
		row: 0,
		col: 0,
		visible: () => updateLayout() !== undefined,
	}
	const component: Component = {
		render: () => lines,
		invalidate: () => gallery.invalidate(),
	}

	function settleEditorLayout(host: SideChatHost, usedRect: LayoutRect): void {
		if (layoutSettleScheduled) return
		layoutSettleScheduled = true
		queueMicrotask(() => {
			layoutSettleScheduled = false
			if (disposed) return
			const frame = host.frame()
			const editorContainer = options.editorContainer()
			const currentRect = frame && editorContainer ? rectOf(frame, editorContainer) : undefined
			if (currentRect && !sameEditorRect(usedRect, currentRect)) host.ui.requestRender()
		})
	}

	function updateLayout(): LayoutRect | undefined {
		try {
			const host = options.host()
			const settings = options.terminalSettings()
			if (
				!host ||
				!host.isUserImagePreviewFullscreen() ||
				!settings.showImages ||
				!getCapabilities().images ||
				host.modalDialog()
			) {
				return undefined
			}
			const editor = options.editor()
			const cursorImageId = draftImagePreviewIdAtCursor(editor)
			const image = options.images().find((entry) => entry.id === cursorImageId)
			const frame = host.frame()
			const editorContainer = options.editorContainer()
			if (!image || !frame || !editorContainer) return undefined
			const rect = rectOf(frame, editorContainer)
			if (!rect) return undefined
			const rendered = gallery.render(
				[{ ...image, visibility: "small" }],
				{
					terminalColumns: host.ui.terminal.columns,
					terminalRows: host.ui.terminal.rows,
					availableWidth: rect.width,
					color: options.color,
					onImageReady: () => {
						if (!disposed) options.host()?.ui.requestRender()
					},
					borderColor: (text) => options.color(text),
				},
				options.sessionId,
			)
			if (rendered.lines.length === 0) return undefined
			const width = visibleWidth(rendered.lines[0])
			const row = rect.y - rendered.lines.length
			const col = rect.x + rect.width - width
			if (row < 0 || col < rect.x || width > rect.width) return undefined
			lines = rendered.lines
			overlayOptions.width = width
			overlayOptions.row = row
			overlayOptions.col = col
			settleEditorLayout(host, { ...rect })
			return rect
		} catch (error) {
			lines = []
			reportUserImagePreviewError(error)
			return undefined
		}
	}

	return {
		sync() {
			const host = options.host()
			if (!host) {
				lines = []
				overlayHandle?.hide()
				overlayHandle = undefined
				return
			}
			overlayHandle ??= host.ui.showOverlay(component, overlayOptions)
			if (updateLayout() === undefined) {
				lines = []
				return
			}
			host.ui.requestRender()
		},
		dispose() {
			disposed = true
			lines = []
			overlayHandle?.hide()
			overlayHandle = undefined
			gallery.invalidate()
		},
	}
}
