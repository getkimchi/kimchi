import type { ImageContent } from "@earendil-works/pi-ai"
import { getCapabilities, setCapabilities, type TerminalCapabilities } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createDraftImagePreviewComponent } from "./draft-image-preview.js"
import type { UserImagePreviewEntry } from "./user-image-preview-row.js"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC"
const SECOND_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg=="
const theme = { fg: (_name: string, text: string) => text } as never

function entries(count: number): UserImagePreviewEntry[] {
	return Array.from({ length: count }, (_, index) => ({
		id: index + 1,
		source: { type: "image", data: PNG, mimeType: "image/png" },
		visibility: "small",
	}))
}

describe("draft image preview", () => {
	let capabilities: TerminalCapabilities

	beforeEach(() => {
		capabilities = { ...getCapabilities() }
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
	})

	afterEach(() => setCapabilities(capabilities))

	it("uses the shared gallery with draft-only right alignment", () => {
		const sources = entries(2)
		const component = createDraftImagePreviewComponent({
			sources: () => sources,
			selectedId: () => undefined,
			isFullscreen: () => true,
			terminalSettings: () => ({ previewMode: "always", showImages: true, imageWidthCells: 60 }),
			theme,
		})

		const lines = component.render(120)
		for (const line of lines) expect(line.startsWith(" ".repeat(56))).toBe(true)
		expect(lines[0]).toContain("┌")
		expect(lines.find((line) => line.includes("\x1b_G"))?.endsWith("│")).toBe(true)
	})

	it("avoids base64 cache keys and responds to image and settings changes", () => {
		let reads = 0
		let source: ImageContent = {
			type: "image",
			mimeType: "image/png",
			get data() {
				reads += 1
				return PNG
			},
		}
		let imageWidthCells = 7
		let showImages = true
		const sources: UserImagePreviewEntry[] = [{ id: 1, source, visibility: "configured" }]
		const component = createDraftImagePreviewComponent({
			sources: () => sources,
			selectedId: () => undefined,
			isFullscreen: () => true,
			terminalSettings: () => ({ previewMode: "always", showImages, imageWidthCells }),
			theme,
		})
		expect(component.render(80).join("\n")).toContain(PNG)

		reads = 0
		component.render(80)
		expect(reads).toBe(0)

		source = { type: "image", data: SECOND_PNG, mimeType: "image/png" }
		sources[0] = { id: 1, source, visibility: "configured" }
		expect(component.render(80).join("\n")).toContain(SECOND_PNG)
		imageWidthCells = 12
		expect(component.render(80).find((line) => line.includes("\x1b_G"))).toContain("c=12")
		showImages = false
		expect(component.render(80)).toEqual([])
	})

	it("renders only in fullscreen and follows live mode switches through its cache", () => {
		let mode = "regular"
		const sources = entries(1)
		const component = createDraftImagePreviewComponent({
			sources: () => sources,
			selectedId: () => undefined,
			isFullscreen: () => mode === "fullscreen",
			terminalSettings: () => ({ previewMode: "always", showImages: true, imageWidthCells: 28 }),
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
