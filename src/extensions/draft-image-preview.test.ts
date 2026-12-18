import { getCapabilities, setCapabilities, type TerminalCapabilities } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createDraftImagePreviewComponent, type DraftImagePreviewSource } from "./draft-image-preview.js"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC"

const plainTheme = {
	fg: (_name: string, text: string) => text,
} as never

describe("draft image preview", () => {
	let capabilities: TerminalCapabilities

	beforeEach(() => {
		capabilities = { ...getCapabilities() }
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
	})

	afterEach(() => {
		setCapabilities(capabilities)
	})

	function preview(overrides?: {
		source?: Omit<DraftImagePreviewSource, "size">
		showImages?: boolean
		widthCells?: number
	}) {
		return createDraftImagePreviewComponent({
			source: () => (overrides?.source ? { ...overrides.source, size: "small" } : undefined),
			terminalSettings: () => ({ showImages: overrides?.showImages, imageWidthCells: overrides?.widthCells }),
			theme: plainTheme,
		})
	}

	it("right-aligns a compact image above the prompt", () => {
		const component = preview({ source: { id: 2, image: { type: "image", data: PNG, mimeType: "image/png" } } })

		const lines = component.render(80)

		expect(lines.some((line) => line.includes("\x1b_G"))).toBe(true)
		for (const line of lines) expect(line.startsWith(" ".repeat(58))).toBe(true)
		const imageLine = lines.find((line) => line.includes("\x1b_G"))
		expect(imageLine).toContain("c=20")
	})

	it("shrinks the compact preview on a narrow terminal and bounds it on a wide terminal", () => {
		const component = preview({ source: { id: 2, image: { type: "image", data: PNG, mimeType: "image/png" } } })

		const narrow = component.render(40)
		expect(narrow.find((line) => line.includes("\x1b_G"))).toContain("c=16")
		for (const line of narrow) expect(line.startsWith(" ".repeat(22))).toBe(true)

		const wide = component.render(180)
		expect(wide.find((line) => line.includes("\x1b_G"))).toContain("c=32")
		for (const line of wide) expect(line.startsWith(" ".repeat(146))).toBe(true)
	})

	it("honors a smaller configured width", () => {
		const component = preview({
			source: { id: 1, image: { type: "image", data: PNG, mimeType: "image/png" } },
			widthCells: 7,
		})

		const lines = component.render(80)

		expect(lines.find((line) => line.includes("\x1b_G"))).toContain("c=7")
		for (const line of lines) expect(line.startsWith(" ".repeat(71))).toBe(true)
	})

	it("renders no widget rows when showImages is disabled", () => {
		const component = preview({
			source: { id: 1, image: { type: "image", data: PNG, mimeType: "image/png" } },
			showImages: false,
		})

		expect(component.render(80)).toEqual([])
	})

	it("renders no rows while the marker is collapsed", () => {
		const component = preview()

		expect(component.render(80)).toEqual([])
	})
})
