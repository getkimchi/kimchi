import { fileURLToPath } from "node:url"
import { initTheme } from "@earendil-works/pi-coding-agent"
import {
	type Component,
	compositeTuiLine,
	getCapabilities,
	Image,
	ScrollView,
	setCapabilities,
	stripTerminalSequences,
	type TerminalCapabilities,
	TuiAltScreen,
} from "@earendil-works/pi-tui"
import { stripImageSequences } from "@earendil-works/pi-tui/dist/terminal-image.js"

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createChatViewport } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js"
import {
	loadThemeFromPath,
	setRegisteredThemes,
} from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js"
import { makeBackspaceKeybindings, makeEditor } from "../components/__mocks__/editor.js"
import { liveTheme } from "../components/live-theme.js"
import { createSideChatHost, frameBox, frameOf } from "./__mocks__/side-chat-host.js"
import { createDraftImagePreviewOverlay, draftImagePreviewIdAtCursor } from "./draft-image-preview.js"
import type { FrameBox, LayoutRect } from "./side-chat/harness.js"
import { installUserImagePreviewHarnessPatch } from "./user-image-preview-harness.js"
import { userImagePreviewFrameColor } from "./user-image-preview-row.js"

const thumbnailMock = vi.hoisted(() => ({ jobs: [] as Array<() => void | Promise<void>>, create: vi.fn() }))
vi.mock("./user-image-preview-thumbnail.js", () => ({
	createPreviewThumbnail: thumbnailMock.create,
	queuePreviewThumbnail: (job: () => void | Promise<void>) => thumbnailMock.jobs.push(job),
}))

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC"
const color = (text: string) => text

let capabilities: TerminalCapabilities

beforeAll(() => {
	expect(installUserImagePreviewHarnessPatch()).toBe(true)
})

beforeEach(() => {
	thumbnailMock.jobs.length = 0
	thumbnailMock.create.mockReset()
	thumbnailMock.create.mockResolvedValue({
		content: { type: "image", data: PNG, mimeType: "image/png" },
		dimensions: { widthPx: 800, heightPx: 500 },
	})
	initTheme("default")
	capabilities = { ...getCapabilities() }
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
})

afterEach(() => {
	setRegisteredThemes([])
	setCapabilities(capabilities)
})

function physicalCursorCells(line: string): number {
	const imageCells = [...line.matchAll(/width=(\d+)/g)].reduce((total, match) => total + Number(match[1]), 0)
	return Array.from(stripTerminalSequences(stripImageSequences(line))).length + imageCells
}

function editorWithMarkers(text: string) {
	const { editor } = makeEditor(makeBackspaceKeybindings())
	editor.setText(text)
	return editor
}

function sizedPng(widthPx: number, heightPx: number): string {
	const data = Buffer.from(PNG, "base64")
	data.writeUInt32BE(widthPx, 16)
	data.writeUInt32BE(heightPx, 20)
	return data.toString("base64")
}

async function finishNextThumbnail(): Promise<void> {
	const job = thumbnailMock.jobs.shift()
	if (!job) throw new Error("thumbnail job missing")
	await job()
}

describe("draft image preview cursor selection", () => {
	it("shows only a marker directly behind the prompt cursor and follows movement back to it", () => {
		const editor = editorWithMarkers("[Image #1]")
		expect(draftImagePreviewIdAtCursor(editor)).toBe(1)

		editor.handleInput(" ")
		expect(draftImagePreviewIdAtCursor(editor)).toBeUndefined()
		editor.handleInput("\x7f")
		expect(draftImagePreviewIdAtCursor(editor)).toBe(1)
		editor.handleInput("\x1b[D")
		expect(draftImagePreviewIdAtCursor(editor)).toBeUndefined()
		editor.handleInput("\x1b[C")
		expect(draftImagePreviewIdAtCursor(editor)).toBe(1)
		editor.handleInput("\x7f")
		expect(draftImagePreviewIdAtCursor(editor)).toBeUndefined()
	})

	it("selects the first adjacent marker between markers and the second at the end", () => {
		const editor = editorWithMarkers("[Image #1][Image #2]")
		expect(draftImagePreviewIdAtCursor(editor)).toBe(2)

		editor.handleInput("\x1b[D")
		expect(draftImagePreviewIdAtCursor(editor)).toBe(1)
		editor.handleInput("\x1b[D")
		expect(draftImagePreviewIdAtCursor(editor)).toBeUndefined()
		editor.handleInput("\x1b[C")
		expect(draftImagePreviewIdAtCursor(editor)).toBe(1)
		editor.handleInput("\x1b[C")
		expect(draftImagePreviewIdAtCursor(editor)).toBe(2)
	})
})

describe("draft image preview overlay", () => {
	it("shows the final-sized empty frame, then draws after the ready signal without more input", async () => {
		const editor = editorWithMarkers("[Image #1]")
		const altScreen = new TuiAltScreen({ columns: 80, rows: 24, write: () => {}, hideCursor: () => {} } as never, false)
		const { host } = createSideChatHost()
		const container = { render: () => [], invalidate: () => {} }
		Object.assign(host, {
			ui: altScreen,
			mainEditor: () => editor,
			mainEditorContainer: () => container,
			frame: () => frameOf(80, 24, [frameBox(container, { x: 0, y: 18, width: 80, height: 6 })]),
		})
		const preview = createDraftImagePreviewOverlay({
			host: () => host,
			editor: () => editor,
			editorContainer: () => container,
			images: () => [{ id: 1, source: () => ({ type: "image", mimeType: "image/png", data: sizedPng(800, 500) }) }],
			terminalSettings: () => ({ showImages: true }),
			sessionId: "draft-thumbnail-ready",
			color,
		})
		const base = Array.from({ length: 24 }, () => "chat text")
		const draw = () =>
			(Reflect.get(altScreen, "compositeOverlays").call(altScreen, base, 80, 24) as string[]).join("\n")

		preview.sync()
		const pending = draw()
		const pendingTop = pending.split("\n").find((line) => line.includes("╭"))
		expect(pendingTop).toBeDefined()
		expect(pending).not.toContain("\x1b_G")
		const requestRender = vi.spyOn(altScreen, "requestRender").mockImplementation(() => {})
		await finishNextThumbnail()

		expect(requestRender).toHaveBeenCalled()
		const ready = draw()
		expect(ready.split("\n").find((line) => line.includes("╭"))).toBe(pendingTop)
		expect(ready).toContain(PNG)
		preview.dispose()
	})

	it("recolours the visible frame after a theme switch without resending image data", () => {
		const themesDir = fileURLToPath(new URL("../../themes/", import.meta.url))
		setRegisteredThemes(["dark", "light"].map((name) => loadThemeFromPath(`${themesDir}${name}.json`, "truecolor")))
		initTheme("dark")
		const darkTheme = liveTheme()
		if (!darkTheme) throw new Error("dark preview theme missing")
		vi.spyOn(darkTheme, "fg").mockImplementation((role, text) => `<${role}>${text}</${role}>`)
		const editor = editorWithMarkers("[Image #1]")
		const altScreen = new TuiAltScreen({ columns: 80, rows: 24, write: () => {}, hideCursor: () => {} } as never, false)
		const { host } = createSideChatHost()
		const container = { render: () => [], invalidate: () => {} }
		Object.assign(host, {
			ui: altScreen,
			mainEditor: () => editor,
			mainEditorContainer: () => container,
			frame: () => frameOf(80, 24, [frameBox(container, { x: 0, y: 18, width: 80, height: 6 })]),
		})
		const preview = createDraftImagePreviewOverlay({
			host: () => host,
			editor: () => editor,
			editorContainer: () => container,
			images: () => [{ id: 1, source: () => ({ type: "image", mimeType: "image/png", data: PNG }) }],
			terminalSettings: () => ({ showImages: true }),
			sessionId: "draft-theme-switch",
			color: (text) => userImagePreviewFrameColor(liveTheme(), text),
		})
		const base = Array.from({ length: 24 }, () => "chat text")
		const draw = () => {
			const lines = Reflect.get(altScreen, "compositeOverlays").call(altScreen, base, 80, 24) as string[]
			const prepared = Reflect.get(altScreen, "prepareKittyScreen").call(altScreen, lines).lines as string[]
			return {
				output: lines.join("\n"),
				transmissions: prepared.join("\n").match(/a=T/g)?.length ?? 0,
				placements: prepared.join("\n").match(/a=p/g)?.length ?? 0,
			}
		}

		preview.sync()
		const dark = draw()
		expect(dark.output).toContain("<dim>╭")
		expect(dark).toMatchObject({ transmissions: 1, placements: 0 })

		initTheme("light")
		const lightTheme = liveTheme()
		if (!lightTheme) throw new Error("light preview theme missing")
		vi.spyOn(lightTheme, "fg").mockImplementation((role, text) => `<${role}>${text}</${role}>`)
		const light = draw()
		expect(light.output).toContain("<borderMuted>╭")
		expect(light.output).not.toContain("<dim>╭")
		expect(light).toMatchObject({ transmissions: 0, placements: 1 })
		preview.dispose()
	})

	it("keeps the prompt usable after a draft drawing failure and recovers later", () => {
		const editor = editorWithMarkers("[Image #1]")
		const altScreen = new TuiAltScreen({ columns: 80, rows: 24, write: () => {}, hideCursor: () => {} } as never, false)
		const { host } = createSideChatHost()
		const container = { render: () => [], invalidate: () => {} }
		Object.assign(host, {
			ui: altScreen,
			mainEditor: () => editor,
			mainEditorContainer: () => container,
			frame: () => frameOf(80, 24, [frameBox(container, { x: 0, y: 18, width: 80, height: 6 })]),
		})
		const preview = createDraftImagePreviewOverlay({
			host: () => host,
			editor: () => editor,
			editorContainer: () => container,
			images: () => [{ id: 1, source: () => ({ type: "image", mimeType: "image/png", data: PNG }) }],
			terminalSettings: () => ({ showImages: true }),
			sessionId: "draft-drawing-failure",
			color,
		})
		const base = Array.from({ length: 24 }, (_, row) => `chat [Image #1] row ${row}`)
		const draw = () => Reflect.get(altScreen, "compositeOverlays").call(altScreen, base, 80, 24) as string[]
		const report = vi.spyOn(console, "warn").mockImplementation(() => {})
		const failure = vi.spyOn(Image.prototype, "render").mockImplementation(() => {
			throw new Error("preview drawing failed")
		})
		const requestRender = vi.spyOn(altScreen, "requestRender")
		try {
			expect(() => preview.sync()).not.toThrow()
			expect(draw()).toEqual(base)
			requestRender.mockClear()
			expect(() => preview.sync()).not.toThrow()
			expect(draw()).toEqual(base)
			expect(requestRender).not.toHaveBeenCalled()
			expect(report).toHaveBeenCalledTimes(1)

			failure.mockRestore()
			preview.sync()
			expect(draw().join("\n")).toContain("╭")
		} finally {
			failure.mockRestore()
			report.mockRestore()
			requestRender.mockRestore()
			preview.dispose()
		}
	})

	it("floats without moving chat or focus and follows cursor, modal and disposal changes", () => {
		const editor = editorWithMarkers("")
		const altScreen = new TuiAltScreen({ columns: 80, rows: 24, write: () => {}, hideCursor: () => {} } as never, false)
		altScreen.setFocus(editor)
		const { host, setModal } = createSideChatHost()
		const layoutContainer = { render: () => [], invalidate: () => {} }
		Object.assign(host, { ui: altScreen, mainEditor: () => editor, mainEditorContainer: () => layoutContainer })
		const setFrame = (next: ReturnType<typeof frameOf>) => {
			Object.assign(host, { frame: () => next })
		}
		setFrame(frameOf(80, 24, [frameBox(layoutContainer, { x: 0, y: 18, width: 80, height: 6 })]))
		const settings = { showImages: true }
		const preview = createDraftImagePreviewOverlay({
			host: () => host,
			editor: () => editor,
			editorContainer: () => layoutContainer,
			images: () => [{ id: 1, source: () => ({ type: "image", mimeType: "image/png", data: PNG }) }],
			terminalSettings: () => settings,
			sessionId: "draft-overlay",
			color,
		})
		const base = Array.from({ length: 24 }, (_, row) => `chat row ${row}`)
		const draw = () => Reflect.get(altScreen, "compositeOverlays").call(altScreen, base, 80, 24) as string[]
		const uploadCounts = (lines: readonly string[]) => {
			const prepared = Reflect.get(altScreen, "prepareKittyScreen").call(altScreen, lines).lines as string[]
			const output = prepared.join("\n")
			return {
				transmissions: output.match(/a=T/g)?.length ?? 0,
				placements: output.match(/a=p/g)?.length ?? 0,
			}
		}

		preview.sync()
		editor.setText("[Image #1]")
		const shown = draw()
		const bounds = Reflect.get(altScreen, "renderedOverlayLayouts")[0] as
			| { row: number; col: number; width: number; height: number }
			| undefined
		expect(bounds).toBeDefined()
		if (!bounds) throw new Error("draft preview overlay bounds missing")
		expect(bounds.col).toBeGreaterThan(0)
		expect(bounds.col + bounds.width).toBe(80)
		expect(bounds.height).toBeLessThanOrEqual(8)
		const frameRow = shown.findIndex((line) => line.includes("╭"))
		const frameCol = shown[frameRow]?.indexOf("╭") ?? -1
		expect(frameRow).toBe(bounds.row)
		expect(physicalCursorCells(shown[frameRow]?.slice(0, frameCol) ?? "")).toBe(bounds.col)
		for (const row of shown.keys()) {
			if (row < bounds.row || row >= bounds.row + bounds.height) expect(shown[row]).toBe(base[row])
		}
		expect(altScreen.getFocusedComponent()).toBe(editor)
		expect(uploadCounts(shown)).toEqual({ transmissions: 1, placements: 0 })

		settings.showImages = false
		expect(draw()).toEqual(base)
		settings.showImages = true
		expect(draw().join("\n")).toContain("╭")

		editor.handleInput(" ")
		expect(draw()).toEqual(base)
		editor.handleInput("\x7f")
		expect(draw().join("\n")).toContain("╭")
		expect(uploadCounts(draw())).toEqual({ transmissions: 0, placements: 1 })
		setModal({ render: () => [], invalidate: () => {} })
		preview.sync()
		expect(draw()).toEqual(base)
		setModal(undefined)
		preview.sync()
		expect(draw().join("\n")).toContain("╭")

		Object.assign(altScreen.terminal, { columns: 120, rows: 40 })
		const resize = (frame: ReturnType<typeof frameOf>) => {
			setFrame(frame)
			preview.sync()
			const resizedBase = Array.from({ length: 40 }, (_, row) => `resized row ${row}`)
			const lines = Reflect.get(altScreen, "compositeOverlays").call(altScreen, resizedBase, 120, 40) as string[]
			const layout = Reflect.get(altScreen, "renderedOverlayLayouts")[0] as
				| { row: number; col: number; width: number; height: number }
				| undefined
			return { layout, lines }
		}
		const resized = resize(frameOf(120, 40, [frameBox(layoutContainer, { x: 0, y: 25, width: 90, height: 5 })]))
		const sidePane = resize(frameOf(120, 40, [frameBox(layoutContainer, { x: 4, y: 14, width: 70, height: 5 })]))
		if (!resized.layout || !sidePane.layout) throw new Error("resized overlay bounds missing")
		expect(resized.layout.col + resized.layout.width).toBe(90)
		expect(resized.layout.row).toBe(25 - resized.layout.height)
		expect(sidePane.layout.col + sidePane.layout.width).toBe(74)
		expect(sidePane.layout.row).toBe(14 - sidePane.layout.height)
		const tooSmall = resize(frameOf(120, 40, [frameBox(layoutContainer, { x: 0, y: 2, width: 90, height: 5 })]))
		expect(tooSmall.layout).toBeUndefined()

		preview.dispose()
		expect(draw()).toEqual(base)
		expect(altScreen.getFocusedComponent()).toBe(editor)
	})
})
it("resolves the host's current editor when the mounted instance is replaced", () => {
	const original = editorWithMarkers("")
	const current = { value: original }
	const replacement = editorWithMarkers("[Image #1]")
	const altScreen = new TuiAltScreen({ columns: 80, rows: 24, write: () => {}, hideCursor: () => {} } as never, false)
	const { host } = createSideChatHost()
	Object.assign(host, { ui: altScreen, mainEditor: () => current.value })
	const container = { render: () => [], invalidate: () => {} }
	const setEditorFrame = () => {
		Object.assign(host, {
			mainEditorContainer: () => container,
			frame: () => frameOf(80, 24, [frameBox(container, { x: 0, y: 18, width: 80, height: 6 })]),
		})
	}
	setEditorFrame()
	const preview = createDraftImagePreviewOverlay({
		host: () => host,
		editor: () => current.value,
		editorContainer: () => host.mainEditorContainer(),
		images: () => [{ id: 1, source: () => ({ type: "image", mimeType: "image/png", data: PNG }) }],
		terminalSettings: () => ({ showImages: true }),
		sessionId: "draft-editor-replacement",
		color,
	})
	const base = Array.from({ length: 24 }, () => "chat text")
	altScreen.setFocus(original)
	preview.sync()
	current.value = replacement
	setEditorFrame()
	preview.sync()

	const shown = Reflect.get(altScreen, "compositeOverlays").call(altScreen, base, 80, 24) as string[]
	expect(shown.join("\n")).toContain("╭")
	expect(altScreen.getFocusedComponent()).toBe(original)
	preview.dispose()
})
function editorLayoutRect(box: FrameBox, editor: Component): LayoutRect | undefined {
	if (box.component === editor) return box.rect
	for (const child of box.children) {
		const rect = editorLayoutRect(child, editor)
		if (rect) return rect
	}
	return undefined
}

describe("draft preview settles against the current viewport", () => {
	it.each([
		{ name: "the first image adds its indicator row", wraps: false },
		{ name: "a pasted marker wraps the prompt", wraps: true },
	])("repositions after $name without a render loop", async ({ wraps }) => {
		const editor = editorWithMarkers("")
		const altScreen = new TuiAltScreen({ columns: 80, rows: 24, write: () => {}, hideCursor: () => {} } as never, false)
		Reflect.set(altScreen, "altScreenActive", true)
		const empty = () => ({ render: () => [], invalidate: () => {} })
		const wrappedEditor = {
			children: [editor],
			render: (width: number) => editor.render(width),
			invalidate: () => editor.invalidate(),
		}
		const viewport = createChatViewport({
			document: { render: () => ["chat text"], invalidate: () => {} },
			pendingMessages: empty(),
			status: empty(),
			editor: wrappedEditor,
			footer: { render: () => ["footer"], invalidate: () => {} },
		})
		altScreen.setLayoutRoot(viewport.root)
		altScreen.renderNow()
		const beforeRect = { ...editorLayoutRect(Reflect.get(altScreen, "currentLayout").root, wrappedEditor) }
		const { host } = createSideChatHost()
		Object.assign(host, {
			ui: altScreen,
			mainEditor: () => editor,
			frame: () => Reflect.get(altScreen, "currentLayout"),
		})
		const preview = createDraftImagePreviewOverlay({
			host: () => host,
			editor: () => editor,
			editorContainer: () => wrappedEditor,
			images: () => [{ id: 1, source: () => ({ type: "image", mimeType: "image/png", data: PNG }) }],
			terminalSettings: () => ({ showImages: true }),
			sessionId: "draft-relayout",
			color,
		})
		preview.sync()
		if (!wraps) editor.setPendingImageIndicator("📎 1 image")
		const pastedText = wraps ? `${"prelude ".repeat(12)}[Image #1]` : "[Image #1]"
		editor.handleInput(`\x1b[200~${pastedText}\x1b[201~`)
		preview.sync()
		const requestRender = vi.spyOn(altScreen, "requestRender")

		altScreen.renderNow()
		await Promise.resolve()
		const layout = Reflect.get(altScreen, "currentLayout")
		const rect = editorLayoutRect(layout.root, wrappedEditor)
		expect(rect).toBeDefined()
		expect(rect).not.toEqual(beforeRect)
		expect(requestRender.mock.calls.length).toBeGreaterThan(0)
		altScreen.renderNow()
		const bounds = Reflect.get(altScreen, "renderedOverlayLayouts")[0] as
			| { row: number; col: number; width: number; height: number }
			| undefined
		const requestedAfterSettling = requestRender.mock.calls.length
		await Promise.resolve()
		altScreen.renderNow()

		expect(bounds).toBeDefined()
		if (!bounds) throw new Error("relocated overlay bounds missing")
		expect(bounds?.row).toBe((rect?.y ?? 0) - (bounds?.height ?? 0))
		expect(bounds?.col + bounds?.width).toBe((rect?.x ?? 0) + (rect?.width ?? 0))
		expect(requestRender).toHaveBeenCalledTimes(requestedAfterSettling)
		preview.dispose()
	})
})

describe("pi-tui image-aware overlay composition", () => {
	function imageLine(data: string): string {
		const image = new Image(data, "image/png", { fallbackColor: (text) => text }, { maxWidthCells: 12 })
		return `left${image.render(14)[0]}│`
	}

	function placeholderCount(baseLine: string): number {
		const set = vi.spyOn(Map.prototype, "set")
		try {
			compositeTuiLine(baseLine, "right", 60, 5, 80)
			return set.mock.calls.filter(([key]) => typeof key === "string" && key.startsWith("\x1b]1338;kimchi-image-"))
				.length
		} finally {
			set.mockRestore()
		}
	}

	it("uses one placeholder per transmission regardless of payload size", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
		const small = placeholderCount(imageLine(PNG))
		const large = Buffer.alloc(1_500_000, 7).toString("base64")
		const largeLine = imageLine(large)
		const largeMarkers = placeholderCount(largeLine)

		expect(small).toBe(1)
		expect(largeMarkers).toBe(small)
		expect(compositeTuiLine(largeLine, "right", 60, 5, 80)).toContain(large.slice(0, 4096))
	})

	it("passes a native iTerm2 base line through because fullscreen uses Kitty or no images", () => {
		const baseLine = "before\x1b]1337;File=inline=1;width=12:AAAA\x07after"
		expect(compositeTuiLine(baseLine, "right", 60, 5, 80)).toBe(baseLine)
	})

	function createSelectionFixture(nonCapturing: boolean) {
		const altScreen = new TuiAltScreen({ columns: 80, rows: 24, write: () => {}, hideCursor: () => {} } as never, false)
		Reflect.set(altScreen, "altScreenActive", true)
		const empty = () => ({ render: () => [], invalidate: () => {} })
		const document = {
			render: () => Array.from({ length: 50 }, (_, index) => `chat line ${index}`),
			invalidate: () => {},
		}
		const viewport = createChatViewport({
			document,
			pendingMessages: empty(),
			status: empty(),
			editor: empty(),
			footer: empty(),
		})
		altScreen.setLayoutRoot(viewport.root)
		altScreen.showOverlay(
			{ render: () => ["PREVIEW"], invalidate: () => {} },
			{ nonCapturing, row: 0, col: 60, width: 8 },
		)
		altScreen.renderNow()
		return { altScreen, viewport }
	}

	it("copies only chat lines beside a non-capturing overlay", async () => {
		const { altScreen } = createSelectionFixture(true)
		const input = (event: string) => Reflect.get(altScreen, "handleViewportInput").call(altScreen, event)
		input("\x1b[<0;1;1M")
		input("\x1b[<35;14;3M")
		input("\x1b[<0;14;3m")

		const selection = Reflect.get(altScreen, "getActiveSelectionText").call(altScreen) as string
		expect(selection).toContain("chat line")
		expect(selection).not.toContain("PREVIEW")
		expect(Reflect.get(altScreen, "selectionAnchor").scrollView).toBeDefined()
		await expect(altScreen.copyActiveSelectionToClipboard()).resolves.toBe(true)
	})

	it("keeps scrollbar and selection behavior inert for a focus-taking overlay", () => {
		const { altScreen, viewport } = createSelectionFixture(false)
		const target = Reflect.get(altScreen, "getScrollbarTargetAt").call(altScreen, 79, 3)
		Reflect.get(altScreen, "handleViewportInput").call(altScreen, "\x1b[<0;0;1M")
		Reflect.get(altScreen, "handleViewportInput").call(altScreen, "\x1b[<35;14;3M")
		Reflect.get(altScreen, "handleViewportInput").call(altScreen, "\x1b[<0;14;3m")

		expect(target).toBeUndefined()
		expect(Reflect.get(altScreen, "selectionAnchor").scrollView).toBeUndefined()
		expect(viewport.transcript).toBeDefined()
	})

	it("auto-scrolls when a selection drag passes the edge beside a non-capturing overlay", () => {
		const { altScreen } = createSelectionFixture(true)
		const input = (event: string) => Reflect.get(altScreen, "handleViewportInput").call(altScreen, event)
		input("\x1b[<0;1;1M")
		const scrollView = Reflect.get(altScreen, "selectionAnchor").scrollView as ScrollView | undefined
		if (!scrollView) throw new Error("selection did not anchor to a scroll view beside the preview")
		scrollView.scrollTo(0, { disableFollow: true })
		input("\x1b[<32;61;30M")

		expect(Reflect.get(altScreen, "selectionAutoScrollDirection")).toBe(1)
		expect(Reflect.get(altScreen, "selectionAutoScrollTimer")).toBeDefined()
		Reflect.get(altScreen, "autoScrollSelection").call(altScreen)
		expect(scrollView.scrollTop).toBeGreaterThan(0)
		input("\x1b[<0;61;30m")
		expect(Reflect.get(altScreen, "selectionAutoScrollDirection")).toBe(0)
	})

	it("accepts a scrollbar press beside a non-capturing overlay without reaching it", () => {
		const { altScreen, viewport } = createSelectionFixture(true)
		const target = Reflect.get(altScreen, "getScrollbarTargetAt").call(altScreen, 79, 3, true)
		expect(target?.scrollView).toBe(viewport.transcript)
		expect(target?.geometry.column).toBe(79)
	})
})
