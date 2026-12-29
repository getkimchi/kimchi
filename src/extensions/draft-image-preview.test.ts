import { getCapabilities, setCapabilities, type TerminalCapabilities } from "@earendil-works/pi-tui"
import { renderLayoutFrame } from "@earendil-works/pi-tui/dist/layout.js"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createChatViewport } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js"
import { createDraftImagePreviewComponent } from "./draft-image-preview.js"
import type { UserImagePreviewEntry } from "./user-image-preview-row.js"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC"
const theme = { fg: (_name: string, text: string) => text } as never

function sizedPng(width: number, height: number): string {
	const data = Buffer.from(PNG, "base64")
	data.writeUInt32BE(width, 16)
	data.writeUInt32BE(height, 20)
	return data.toString("base64")
}

function entries(count: number): UserImagePreviewEntry[] {
	return Array.from({ length: count }, (_, index) => ({
		id: index + 1,
		source: () => ({ type: "image" as const, data: PNG, mimeType: "image/png" }),
		visibility: "small" as const,
	}))
}

describe("draft image preview", () => {
	let capabilities: TerminalCapabilities

	beforeEach(() => {
		capabilities = { ...getCapabilities() }
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
	})

	afterEach(() => setCapabilities(capabilities))

	it("uses the shared gallery with draft-only right alignment and no mouse handling", () => {
		const sources = entries(2)
		const component = createDraftImagePreviewComponent({
			sources: () => sources,
			isFullscreen: () => true,
			terminalSettings: () => ({ showImages: true, imageWidthCells: 60 }),
			terminalRows: () => 160,
			theme,
		})

		const lines = component.render(120)
		for (const line of lines) expect(line.startsWith(" ".repeat(56))).toBe(true)
		expect(lines[0]).toContain("┌")
		expect(lines.find((line) => line.includes("\x1b_G"))?.endsWith("│")).toBe(true)
		expect(component.handleMouse).toBeUndefined()
	})

	it("caches by id and visibility while following real preview state changes", () => {
		let reads = 0
		const source = () => {
			reads += 1
			return { type: "image" as const, data: PNG, mimeType: "image/png" }
		}
		let imageWidthCells = 7
		let showImages = true
		const sources: UserImagePreviewEntry[] = [{ id: 1, source, visibility: "configured" }]
		const component = createDraftImagePreviewComponent({
			sources: () => sources,
			isFullscreen: () => true,
			terminalSettings: () => ({ showImages, imageWidthCells }),
			terminalRows: () => 160,
			theme,
		})
		expect(component.render(80).join("\n")).toContain(PNG)

		reads = 0
		component.render(80)
		expect(reads).toBe(0)

		sources[0].visibility = "small"
		expect(component.render(80).join("\n")).toContain(PNG)
		sources[0].visibility = "configured"
		imageWidthCells = 12
		expect(component.render(80).find((line) => line.includes("\x1b_G"))).toContain("c=12")
		showImages = false
		expect(component.render(80)).toEqual([])
	})

	it("fits complete gallery frames, the editor and the footer in an 80x24 chat viewport", () => {
		const sources: UserImagePreviewEntry[] = [
			{
				id: 1,
				source: () => ({ type: "image", mimeType: "image/png", data: sizedPng(300, 300) }),
				visibility: "small",
			},
			{
				id: 2,
				source: () => ({ type: "image", mimeType: "image/png", data: sizedPng(300, 1200) }),
				visibility: "small",
			},
		]
		const preview = createDraftImagePreviewComponent({
			sources: () => sources,
			isFullscreen: () => true,
			terminalSettings: () => ({ showImages: true, imageWidthCells: 60 }),
			terminalRows: () => 24,
			theme,
		})
		const component = (text = "") => ({ render: () => (text ? [text] : []), invalidate: () => {} })
		const viewport = createChatViewport({
			document: component(),
			pendingMessages: component(),
			status: component(),
			widgetsAbove: preview,
			editor: component("EDITOR"),
			footer: component("FOOTER"),
		})

		const lines = renderLayoutFrame(viewport.root, 80, 24, () => {}).lines
		const output = lines.join("\n")
		expect(output).toContain("EDITOR")
		expect(output).toContain("FOOTER")
		expect(output.match(/┌/g)).toHaveLength(2)
		expect(output.match(/└/g)).toHaveLength(2)
		const firstFrame = lines.findIndex((line) => line.includes("┌"))
		const lastFrame = lines.findLastIndex((line) => line.includes("└"))
		expect(lastFrame - firstFrame + 1).toBeLessThanOrEqual(8)
	})

	it("recomputes the height budget on resize and omits frames that cannot fit", () => {
		let rows = 24
		const sources: UserImagePreviewEntry[] = [
			{
				id: 1,
				source: () => ({ type: "image", mimeType: "image/png", data: sizedPng(300, 1200) }),
				visibility: "configured",
			},
		]
		const component = createDraftImagePreviewComponent({
			sources: () => sources,
			isFullscreen: () => true,
			terminalSettings: () => ({ showImages: true, imageWidthCells: 60 }),
			terminalRows: () => rows,
			theme,
		})

		const short = component.render(80)
		expect(short).toHaveLength(8)
		rows = 40
		const taller = component.render(80)
		expect(taller).toHaveLength(13)
		expect(taller[0]).not.toBe(short[0])
		rows = 3
		expect(component.render(80)).toEqual([])
	})

	it("renders only in fullscreen and follows live mode switches through its cache", () => {
		let mode = "regular"
		const sources = entries(1)
		const component = createDraftImagePreviewComponent({
			sources: () => sources,
			isFullscreen: () => mode === "fullscreen",
			terminalSettings: () => ({ showImages: true, imageWidthCells: 28 }),
			terminalRows: () => 160,
			theme,
		})

		expect(component.render(80)).toEqual([])
		mode = "fullscreen"
		expect(component.render(80).join("\n")).toContain(PNG)
		mode = "regular"
		expect(component.render(80)).toEqual([])
		mode = "fullscreen"
		expect(component.render(80).join("\n")).toContain(PNG)
	})
})
