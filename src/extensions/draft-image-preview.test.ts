import { getCapabilities, setCapabilities, setImageTranscoder, type TerminalCapabilities } from "@earendil-works/pi-tui"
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
		setImageTranscoder(undefined)
	})

	function preview(overrides?: {
		source?: Omit<DraftImagePreviewSource, "size">
		sources?: readonly Omit<DraftImagePreviewSource, "size">[]
		size?: DraftImagePreviewSource["size"]
		showImages?: boolean
		widthCells?: number
	}) {
		const requested = overrides?.sources ?? (overrides?.source ? [overrides.source] : [])
		return createDraftImagePreviewComponent({
			sources: () => requested.map((source) => ({ ...source, size: overrides?.size ?? "small" })),
			selectedId: () => undefined,
			terminalSettings: () => ({ showImages: overrides?.showImages, imageWidthCells: overrides?.widthCells }),
			theme: plainTheme,
		})
	}

	it("right-aligns a compact image above the prompt", () => {
		const component = preview({ source: { id: 2, image: { type: "image", data: PNG, mimeType: "image/png" } } })

		const lines = component.render(80)

		expect(lines.some((line) => line.includes("\x1b_G"))).toBe(true)
		expect(lines[0]).toContain("┌")
		expect(lines.at(-1)).toContain("└")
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
			size: "configured",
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

	it("suppresses metadata fallback text when a draft image cannot be rendered", () => {
		setImageTranscoder(undefined)
		const component = preview({
			source: { id: 1, image: { type: "image", data: "/9j/4AAQSkZJRg==", mimeType: "image/jpeg" } },
		})

		expect(component.render(80)).toEqual([])
	})

	it("renders equal-width bordered cells for two pasted images on one row", () => {
		const component = preview({
			sources: [
				{ id: 1, image: { type: "image", data: PNG, mimeType: "image/png" } },
				{ id: 2, image: { type: "image", data: PNG, mimeType: "image/png" } },
			],
		})

		const lines = component.render(120)
		const imageLines = lines.filter((line) => line.includes("\x1b_G"))
		const imageLine = imageLines[0]

		const diagnostic = JSON.stringify(lines).replaceAll(PNG, "<PNG>")
		expect(imageLines, diagnostic).toHaveLength(1)
		expect(imageLine.match(/c=\d+/g), diagnostic).toEqual(["c=30", "c=30"])
		expect(lines[0]).toContain("┌")
		expect(lines.at(-1)).toContain("└")
		expect(lines.at(-1)).not.toContain("\x1b_G")
		expect(lines.join("\n")).not.toContain("image/png")
	})

	it("renders no rows when no image protocol is supported", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: false })
		const component = preview({ source: { id: 1, image: { type: "image", data: PNG, mimeType: "image/png" } } })

		expect(component.render(80)).toEqual([])
	})

	it("renders no rows while the marker is collapsed", () => {
		const component = preview()

		expect(component.render(80)).toEqual([])
	})
})
