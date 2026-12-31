import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { ImageContent } from "@earendil-works/pi-ai"
import {
	detectCapabilities,
	getCapabilities,
	getImageDimensions,
	HStack,
	ScrollView,
	setCapabilities,
	setImageTranscoder,
	type TerminalCapabilities,
	TuiAltScreen,
} from "@earendil-works/pi-tui"
import { getScrollViewBox, renderLayoutFrame } from "@earendil-works/pi-tui/dist/layout.js"
import {
	cropKittyImageLine,
	getCellDimensions,
	registerKittyImageMetadata,
	setCellDimensions,
	stripImageSequences,
} from "@earendil-works/pi-tui/dist/terminal-image.js"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { loadThemeFromPath } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js"
import { themeBgRgb } from "../utils/theme-rgb.js"
import { finishNextThumbnail, resetPreviewThumbnailMock } from "./__mocks__/thumbnail-preview.js"

const thumbnailMock = await vi.hoisted(async () => {
	const { mockPreviewThumbnail } = await import("./__mocks__/thumbnail-preview.js")
	return mockPreviewThumbnail()
})
vi.mock("./user-image-preview-thumbnail.js", () => ({
	createPreviewThumbnail: thumbnailMock.create,
	queuePreviewThumbnail: (job: () => void | Promise<void>) => thumbnailMock.jobs.push(job),
}))

import { installUserImagePreviewHarnessPatch } from "./user-image-preview-harness.js"
import {
	createUserImagePreviewGalleryRenderer,
	type UserImagePreviewEntry,
	type UserImagePreviewVisibility,
	userImagePreviewFrameColor,
} from "./user-image-preview-row.js"
import { calculateUserImagePreviewSize } from "./user-image-preview-size.js"

const PNG = "iVBORw0KGgoAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC"
beforeAll(() => {
	expect(installUserImagePreviewHarnessPatch()).toBe(true)
})

type GalleryOptions = Parameters<ReturnType<typeof createUserImagePreviewGalleryRenderer>["render"]>

function sourceWithSize(widthPx: number, heightPx: number): ImageContent {
	const data = Buffer.from(PNG, "base64")
	data.writeUInt32BE(widthPx, 16)
	data.writeUInt32BE(heightPx, 20)
	return { type: "image", mimeType: "image/png", data: data.toString("base64") }
}

function entry(
	id: number,
	visibility: UserImagePreviewVisibility,
	source = sourceWithSize(480, 300),
): UserImagePreviewEntry {
	return { id, source: () => source, visibility }
}

beforeEach(() => {
	resetPreviewThumbnailMock(thumbnailMock)
	thumbnailMock.create.mockImplementation((source: ImageContent) =>
		Promise.resolve({
			content: sourceWithSize(52, 32),
			dimensions: getImageDimensions(source.data, source.mimeType) ?? { widthPx: 800, heightPx: 600 },
		}),
	)
})

function entries(count: number, visibility: UserImagePreviewVisibility): UserImagePreviewEntry[] {
	return Array.from({ length: count }, (_, index) => entry(index + 1, visibility))
}

function chunkedEntry(id: number): UserImagePreviewEntry {
	const data = Buffer.concat([Buffer.from(sourceWithSize(480, 300).data, "base64"), Buffer.alloc(9000, id)])
	return entry(id, "small", { type: "image", mimeType: "image/png", data: data.toString("base64") })
}

function gallery(
	images: UserImagePreviewEntry[],
	overrides: Partial<GalleryOptions[1]> = {},
	renderer = createUserImagePreviewGalleryRenderer(),
) {
	return renderer.render(images, {
		terminalColumns: 130,
		terminalRows: 42,
		availableWidth: 130,
		color: (text) => text,
		borderColor: (text, hovered) => (hovered ? `<bright>${text}</bright>` : `<dim>${text}</dim>`),
		...overrides,
	})
}

function kittyImageControls(line: string): string[] {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: Kitty fixture parser
	return [...line.matchAll(/\x1b_G([^;\x1b]*)(?:;|\x1b\\)/g)]
		.map((match) => match[1])
		.filter((controls) => /(?:^|,)a=/.test(controls))
}

function kittyImageIds(line: string): number[] {
	return kittyImageControls(line).map((controls) => Number(/(?:^|,)i=(\d+)(?:,|$)/.exec(controls)?.[1]))
}

function createFullscreenAltScreen() {
	return new TuiAltScreen(
		{ columns: 160, rows: 40, write: () => {}, hideCursor: () => {}, showCursor: () => {} } as never,
		false,
		undefined,
		{ mouse: false, scrollToEndIndicator: () => "Jump to latest message" },
	)
}

function prepareKittyScreen(altScreen: TuiAltScreen, lines: string[]) {
	return Reflect.get(altScreen, "prepareKittyScreen").call(altScreen, lines) as {
		lines: string[]
		evictedImageDeletion: string
	}
}

function renderJumpToLatest(
	lines: readonly string[],
	width: number,
	height: number,
	altScreen = createFullscreenAltScreen(),
) {
	const component = { render: () => lines, invalidate: () => {} }
	const scrollView = new ScrollView(component, { follow: "end", primary: true })
	const layout = renderLayoutFrame(scrollView, width, height, () => {})
	Reflect.set(scrollView, "followingEnd", false)
	const screen = [...layout.lines]
	const composite = Reflect.get(altScreen, "compositeScrollToEndIndicator")
	return { altScreen, layout, scrollView, screen, result: composite.call(altScreen, screen, layout, width) }
}

describe("user image preview frame colors", () => {
	const themesDir = fileURLToPath(new URL("../../themes/", import.meta.url))
	const lightThemes = new Set(["github-light.json", "kimchi-light.json", "light.json", "solarized-light.json"])
	const shippedThemes = readdirSync(themesDir)
		.filter((file) => file.endsWith(".json"))
		.flatMap((file) => {
			const theme = loadThemeFromPath(`${themesDir}${file}`, "truecolor")
			return themeBgRgb(theme, "userMessageBg")
				? [{ file, theme, normalRole: lightThemes.has(file) ? "borderMuted" : "dim" }]
				: []
		})

	it.each(shippedThemes)("uses $normalRole for $file", ({ theme, normalRole }) => {
		vi.spyOn(theme, "fg").mockImplementation((role, text) => `<${role}>${text}</${role}>`)
		expect(userImagePreviewFrameColor(theme, "frame")).toBe(`<${normalRole}>frame</${normalRole}>`)
	})

	it("uses borderMuted for a light user message background in 256-color mode", () => {
		const theme = loadThemeFromPath(`${themesDir}light.json`, "256color")
		vi.spyOn(theme, "fg").mockImplementation((role, text) => `<${role}>${text}</${role}>`)
		expect(userImagePreviewFrameColor(theme, "frame")).toBe("<borderMuted>frame</borderMuted>")
	})

	it("uses accent for a hovered sent-image frame", () => {
		const theme = loadThemeFromPath(`${themesDir}dark.json`, "truecolor")
		vi.spyOn(theme, "fg").mockImplementation((role, text) => `<${role}>${text}</${role}>`)
		expect(userImagePreviewFrameColor(theme, "frame", true)).toBe("<accent>frame</accent>")
	})

	it("falls back to dim when the user message background cannot be read", () => {
		const theme = loadThemeFromPath(`${themesDir}light.json`, "truecolor")
		vi.spyOn(theme, "getBgAnsi").mockReturnValue("")
		vi.spyOn(theme, "fg").mockImplementation((role, text) => `<${role}>${text}</${role}>`)
		expect(userImagePreviewFrameColor(theme, "frame")).toBe("<dim>frame</dim>")
	})
})

describe("user image preview layout", () => {
	let capabilities: TerminalCapabilities
	let cellDimensions: ReturnType<typeof getCellDimensions>

	beforeEach(() => {
		capabilities = { ...getCapabilities() }
		cellDimensions = { ...getCellDimensions() }
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
		setCellDimensions({ widthPx: 10, heightPx: 20 })
	})

	afterEach(() => {
		setCapabilities(capabilities)
		setCellDimensions(cellDimensions)
	})

	it("uses shared small and enlarged bounds with a hugging rounded dim frame", () => {
		const small = gallery(entries(1, "small"))
		expect(small.lines).toHaveLength(10)
		expect(small.lines[0]).toBe(`<dim>╭${"─".repeat(26)}╮</dim>`)
		expect(small.lines.at(-1)).toBe(`<dim>╰${"─".repeat(26)}╯</dim>`)
		expect(small.lines.find((line) => line.includes("\x1b_G"))).toContain("c=26")
		expect(small.regions).toEqual([{ id: 1, startX: 0, endX: 28, startY: 0, endY: 10 }])

		const expanded = gallery(entries(1, "expanded"))
		expect(expanded.lines).toHaveLength(32)
		expect(expanded.lines[0]).toBe(`<dim>╭${"─".repeat(96)}╮</dim>`)
		expect(expanded.lines.find((line) => line.includes("\x1b_G"))).toContain("c=96")
		expect(expanded.regions[0]?.endX).toBe(98)
	})

	it("keeps images side by side, caps at three plus a remainder, and only expands the selected frame", () => {
		const images = entries(5, "small")
		images[2].visibility = "expanded"
		const rendered = gallery(images)
		const top = rendered.lines[0] ?? ""

		expect(top.match(/╭/g)).toHaveLength(3)
		expect(kittyImageControls(rendered.lines[1] ?? "")).toHaveLength(3)
		expect(rendered.lines.at(-1)).toBe("+2 images")
		expect(rendered.regions.map((region) => region.id)).toEqual([3, 4, 5])
		expect(rendered.regions.map((region) => region.endX - region.startX)).toEqual([74, 28, 28])
	})

	it("changes only border color on hover and reuses every image upload", () => {
		const renderer = createUserImagePreviewGalleryRenderer()
		const initial = gallery(entries(2, "small"), {}, renderer)
		expect(initial.lines[0]).toBe(`<dim>╭${"─".repeat(26)}╮</dim><dim>╭${"─".repeat(26)}╮</dim>`)
		const altScreen = createFullscreenAltScreen()
		const firstUpload = prepareKittyScreen(altScreen, initial.lines)
		expect(firstUpload.lines.join("\n").match(/a=T/g)).toHaveLength(2)

		const hovered = gallery(entries(2, "small"), { hoveredId: 2 }, renderer)
		expect(hovered.lines[0]).toBe(`<dim>╭${"─".repeat(26)}╮</dim><bright>╭${"─".repeat(26)}╮</bright>`)
		const reused = prepareKittyScreen(altScreen, hovered.lines)
		expect(reused.lines.join("\n")).not.toContain("a=T")
		expect(reused.lines.join("\n").match(/a=p/g)).toHaveLength(2)

		const left = gallery(entries(2, "small"), { hoveredId: 1 }, renderer)
		expect(left.lines[0]).toBe(`<bright>╭${"─".repeat(26)}╮</bright><dim>╭${"─".repeat(26)}╮</dim>`)
		expect(prepareKittyScreen(altScreen, left.lines).lines.join("\n")).not.toContain("a=T")
	})

	it("returns the last render while nothing changed, rebuilding on hover, expansion and theme colours", () => {
		const renderer = createUserImagePreviewGalleryRenderer()
		const initial = gallery(entries(2, "small"), {}, renderer)
		expect(gallery(entries(2, "small"), {}, renderer)).toBe(initial)
		expect(gallery(entries(2, "small"), { hoveredId: 1 }, renderer)).not.toBe(initial)
		expect(gallery(entries(2, "expanded"), {}, renderer)).not.toBe(initial)
		const themed = gallery(entries(2, "small"), { borderColor: (text) => `<theme>${text}</theme>` }, renderer)
		expect(themed).not.toBe(initial)
		expect(themed.lines[0]).toContain("<theme>")
	})

	it("recomputes expanded height on a height-only terminal resize", () => {
		const renderer = createUserImagePreviewGalleryRenderer()
		expect(gallery(entries(1, "expanded"), {}, renderer).lines).toHaveLength(32)
		const resized = gallery(entries(1, "expanded"), { terminalRows: 30 }, renderer)
		expect(resized.lines).toHaveLength(20)
		expect(resized.lines.find((line) => line.includes("\x1b_G"))).toContain("r=18")
	})

	it("retains each source and dimensions across hover and expansion changes", () => {
		let reads = 0
		const images = entries(2, "small").map((image) => ({
			...image,
			source: () => {
				reads++
				return image.source()
			},
		}))
		const renderer = createUserImagePreviewGalleryRenderer()
		gallery(images, {}, renderer)
		expect(reads).toBe(2)

		gallery(images, { hoveredId: 1 }, renderer)
		gallery(images, { hoveredId: undefined }, renderer)
		images[0].visibility = "expanded"
		gallery(images, { hoveredId: 2 }, renderer)
		images[0].visibility = "small"
		gallery(images, {}, renderer)
		expect(reads).toBe(2)
	})

	it("draws a final-sized empty frame, then sends the small thumbnail and the enlarged original", async () => {
		const renderer = createUserImagePreviewGalleryRenderer()
		const onImageReady = vi.fn()
		const original = sourceWithSize(800, 500)
		const thumbnail = sourceWithSize(52, 32)
		thumbnailMock.create.mockResolvedValue({ content: thumbnail, dimensions: { widthPx: 800, heightPx: 500 } })
		const pending = gallery([entry(1, "small", original)], { onImageReady }, renderer)

		expect(pending.complete).toBe(false)
		expect(pending.lines.join("\n")).not.toContain("\x1b_G")
		expect(thumbnailMock.create).not.toHaveBeenCalled()
		await finishNextThumbnail()
		const small = gallery([entry(1, "small", original)], { onImageReady }, renderer)
		expect(onImageReady).toHaveBeenCalledOnce()
		expect(thumbnailMock.create).toHaveBeenCalledWith(original, 520, 320)
		expect(small.lines).toHaveLength(pending.lines.length)
		expect(small.lines[0]).toBe(pending.lines[0])
		expect(small.lines.join("\n")).toContain(thumbnail.data)
		expect(small.lines.join("\n")).not.toContain(original.data)

		const expanded = gallery([entry(1, "expanded", original)], { onImageReady }, renderer)
		expect(expanded.lines.join("\n")).toContain(original.data)
		expect(expanded.lines.join("\n")).not.toContain(thumbnail.data)
	})

	it.each([
		["normal", { widthPx: 800, heightPx: 500 }, { widthPx: 52, heightPx: 32 }],
		["very wide", { widthPx: 1600, heightPx: 400 }, { widthPx: 104, heightPx: 26 }],
		["rotated", { widthPx: 400, heightPx: 600 }, { widthPx: 80, heightPx: 120 }],
	])("crops the $name thumbnail inside its uploaded bitmap and proportionally", async (_name, dimensions, bitmap) => {
		const original = sourceWithSize(dimensions.widthPx, dimensions.heightPx)
		const thumbnail = sourceWithSize(bitmap.widthPx, bitmap.heightPx)
		thumbnailMock.create.mockResolvedValue({ content: thumbnail, dimensions })
		const renderer = createUserImagePreviewGalleryRenderer()
		gallery([entry(1, "small", original)], {}, renderer)
		await finishNextThumbnail()
		const rendered = gallery([entry(1, "small", original)], {}, renderer)
		const image = rendered.lines.find((line) => line.includes("\x1b_G"))
		if (!image) throw new Error("prepared image line missing")
		const imageRows = calculateUserImagePreviewSize(dimensions, getCellDimensions(), 41, 8).rows

		for (const hiddenRows of [2, imageRows - 3]) {
			const cropped = cropKittyImageLine(image, hiddenRows, 3)
			const y = Number(/(?:^|,)y=(\d+)(?:,|$)/.exec(cropped)?.[1] ?? 0)
			const h = Number(/(?:^|,)h=(\d+)(?:,|$)/.exec(cropped)?.[1])
			const expectedY = Math.floor((bitmap.heightPx * hiddenRows) / imageRows)
			const expectedHeight = Math.ceil((bitmap.heightPx * (hiddenRows + 3)) / imageRows) - expectedY
			expect({ y, h }).toEqual({ y: expectedY, h: expectedHeight })
			expect(y + h).toBeLessThanOrEqual(bitmap.heightPx)
		}
	})

	it("keeps enlarged-original cropping at its original pixel dimensions", () => {
		const dimensions = { widthPx: 800, heightPx: 500 }
		const original = sourceWithSize(dimensions.widthPx, dimensions.heightPx)
		const rendered = gallery([entry(1, "expanded", original)])
		const image = rendered.lines.find((line) => line.includes("\x1b_G"))
		if (!image) throw new Error("expanded original image line missing")
		const cropped = cropKittyImageLine(image, 2, 3)

		expect(cropped).toContain("y=33")
		expect(cropped).toContain("h=51")
	})

	it("uses EXIF-rotated proportions for small, enlarged, and fallback previews with one job", async () => {
		const transcode = await import(
			"../../node_modules/@earendil-works/pi-coding-agent/dist/utils/image-convert.js"
		).then((module) => module.loadPngTranscoder())
		if (!transcode) throw new Error("PNG transcoder missing")
		setImageTranscoder(transcode)
		const actual = await vi.importActual<typeof import("./user-image-preview-thumbnail.js")>(
			"./user-image-preview-thumbnail.js",
		)
		thumbnailMock.create.mockImplementation(actual.createPreviewThumbnail)
		const original: ImageContent = {
			type: "image",
			mimeType: "image/jpeg",
			data: readFileSync(fileURLToPath(new URL("./__fixtures__/exif-rotated.jpg", import.meta.url))).toString("base64"),
		}
		const oriented = { widthPx: 400, heightPx: 600 }
		function expectGrid(result: ReturnType<typeof gallery>, columns: number, rows: number): void {
			const expected = calculateUserImagePreviewSize(oriented, getCellDimensions(), columns, rows)
			const image = result.lines.find((line) => line.includes("\x1b_G"))
			expect(image).toContain(`c=${expected.columns}`)
			expect(image).toContain(`r=${expected.rows}`)
			expect(result.lines[0]).toBe(`<dim>╭${"─".repeat(expected.columns)}╮</dim>`)
		}

		const renderer = createUserImagePreviewGalleryRenderer()
		gallery([entry(1, "small", original)], {}, renderer)
		const expandedWhilePending = gallery([entry(1, "expanded", original)], {}, renderer)
		expect(expandedWhilePending.lines.some((line) => line.includes("\x1b_G"))).toBe(true)
		gallery([entry(1, "small", original)], {}, renderer)
		await finishNextThumbnail()
		expectGrid(gallery([entry(1, "small", original)], {}, renderer), 41, 8)
		expect(thumbnailMock.create).toHaveBeenCalledTimes(1)
		expectGrid(gallery([entry(1, "expanded", original)], {}, renderer), 128, 30)
		expect(thumbnailMock.create).toHaveBeenCalledTimes(1)
		expect(thumbnailMock.jobs).toHaveLength(0)

		thumbnailMock.create.mockResolvedValue(undefined)
		const fallbackRenderer = createUserImagePreviewGalleryRenderer()
		gallery([entry(2, "small", original)], {}, fallbackRenderer)
		await finishNextThumbnail()
		expectGrid(gallery([entry(2, "small", original)], {}, fallbackRenderer), 41, 8)
	})

	it("uses the height bound for a very tall picture", async () => {
		const original = sourceWithSize(20, 1600)
		const pending = gallery([entry(1, "small", original)])
		expect(pending.complete).toBe(false)
		await finishNextThumbnail()
		expect(thumbnailMock.create).toHaveBeenCalledWith(original, expect.any(Number), 320)
	})

	it("falls back to the original when shrinking fails", async () => {
		const original = sourceWithSize(800, 500)
		const renderer = createUserImagePreviewGalleryRenderer()
		thumbnailMock.create.mockResolvedValue(undefined)
		gallery([entry(1, "small", original)], {}, renderer)
		await finishNextThumbnail()

		const fallback = gallery([entry(1, "small", original)], {}, renderer)
		expect(fallback.complete).toBe(true)
		expect(fallback.lines.join("\n")).toContain(original.data)
	})

	it("bounds each image region to its own frame instead of blank space under a shorter neighbour", async () => {
		const renderer = createUserImagePreviewGalleryRenderer()
		const images = [entry(1, "small", sourceWithSize(480, 30)), entry(2, "small", sourceWithSize(20, 1600))]
		gallery(images, {}, renderer)
		await finishNextThumbnail()
		const rendered = gallery(images, {}, renderer)
		expect(rendered.regions[0]?.endY).toBeLessThan(rendered.regions[1]?.endY ?? 0)
		expect(rendered.regions[1]?.endY).toBe(10)
	})

	it("skips work for an old size and prepares only the resized layout", async () => {
		const renderer = createUserImagePreviewGalleryRenderer()
		const original = sourceWithSize(800, 500)
		const images = [entry(1, "small", original)]
		gallery(images, {}, renderer)
		const oldJob = thumbnailMock.jobs.shift()
		if (!oldJob) throw new Error("old-size thumbnail job missing")
		gallery(images, { terminalColumns: 80, availableWidth: 80 }, renderer)

		await oldJob()
		expect(thumbnailMock.create).not.toHaveBeenCalled()
		await finishNextThumbnail()
		expect(thumbnailMock.create).toHaveBeenCalledOnce()
		expect(thumbnailMock.create.mock.calls[0]?.[1]).toBeLessThan(520)
		const resized = gallery(images, { terminalColumns: 80, availableWidth: 80 }, renderer)
		expect(resized.complete).toBe(true)
		expect(resized.lines.join("\n")).toContain(sourceWithSize(52, 32).data)
	})

	it("omits unconvertible images without regressing to metadata frames", async () => {
		setImageTranscoder(undefined)
		const renderer = createUserImagePreviewGalleryRenderer()
		const images = [
			entry(1, "small"),
			entry(2, "small", { type: "image", mimeType: "image/jpeg", data: "/9j/4AAQSkZJRg==" }),
		]
		thumbnailMock.create.mockResolvedValue(undefined)
		gallery(images, {}, renderer)
		await finishNextThumbnail()
		const rendered = gallery(images, {}, renderer)
		expect(rendered.lines[0]?.match(/╭/g)).toHaveLength(1)
		expect(rendered.regions.map((region) => region.id)).toEqual([1])
	})

	it("returns no lines when the terminal cannot render images", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: false })
		expect(gallery(entries(1, "small")).lines).toEqual([])
	})

	it("keeps the whole single-image frame as its click area instead of the full row", () => {
		const rendered = gallery(entries(1, "small"), { availableWidth: 130 })
		expect(rendered.regions[0]?.endX).toBe(28)
		expect(rendered.regions[0]?.endX).not.toBe(130)
	})
})

describe("pi-tui image-aware overlay composition", () => {
	beforeEach(() => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
		setCellDimensions({ widthPx: 10, heightPx: 20 })
	})

	it.each([
		{ name: "whole", images: () => entries(3, "small"), overlayColumn: 60 },
		{ name: "chunked", images: () => [chunkedEntry(1), chunkedEntry(2), chunkedEntry(3)], overlayColumn: 60 },
	])("keeps $name neighbours and the overlay when only the right image intersects it", ({ images, overlayColumn }) => {
		const imageLine = gallery(images(), { borderColor: (text) => text }).lines[1] ?? ""
		const originalIds = kittyImageIds(imageLine)
		const altScreen = createFullscreenAltScreen()
		const draw = () =>
			Reflect.get(altScreen, "compositeOverlays").call(altScreen, [imageLine, "", ""], 130, 3) as string[]
		altScreen.showOverlay(
			{ render: () => ["OVERLAY"], invalidate: () => {} },
			{ nonCapturing: true, row: 0, col: overlayColumn, width: 10 },
		)
		const covered = draw()

		expect(originalIds).toHaveLength(3)
		expect(kittyImageIds(covered[0] ?? "")).toEqual(originalIds.slice(0, 2))
		expect(covered[0]).toContain("OVERLAY")
		altScreen.hideOverlay()
		expect(draw()[0]).toBe(imageLine)
	})

	it("keeps both neighbours and the full overlay row when only the middle image intersects it", () => {
		const imageLine = gallery(entries(3, "small"), { borderColor: (text) => text }).lines[1] ?? ""
		const originalIds = kittyImageIds(imageLine)
		const altScreen = createFullscreenAltScreen()
		altScreen.showOverlay(
			{ render: () => ["X".repeat(28)], invalidate: () => {} },
			{ nonCapturing: true, row: 0, col: 28, width: 28 },
		)

		const covered = Reflect.get(altScreen, "compositeOverlays").call(altScreen, [imageLine, "", ""], 130, 3) as string[]

		expect(kittyImageIds(covered[0] ?? "")).toEqual([originalIds[0], originalIds[2]])
		expect(covered[0]).toContain("X".repeat(28))
	})

	it("preserves a chat image when HStack draws a side panel on the same row", () => {
		const imageLine = gallery(entries(1, "small")).lines[1] ?? ""
		const originalIds = kittyImageIds(imageLine)
		const stack = new HStack([
			{
				component: { render: () => [imageLine], invalidate: () => {} },
				basis: 84,
				grow: 0,
				shrink: 0,
				minSize: 84,
			},
			{ component: { render: () => ["SIDE PANEL"], invalidate: () => {} }, basis: 16, grow: 0, shrink: 0, minSize: 16 },
		])

		const composed = stack.render(100)[0] ?? ""

		expect(kittyImageIds(composed)).toEqual(originalIds)
		expect(composed).toContain("SIDE PANEL")
	})

	it("adds Kitty below-text layering only to the first command in each chunked transmission", () => {
		const imageLine = gallery([chunkedEntry(1), chunkedEntry(2)]).lines.find((line) => line.includes("\x1b_G"))
		// biome-ignore lint/suspicious/noControlCharactersInRegex: Kitty fixture parser
		const commands = [...(imageLine ?? "").matchAll(/\x1b_G([^;]*);/g)].map((match) => match[1] ?? "")
		const firstCommands = commands.filter((controls) => controls.includes("a=T"))
		const continuations = commands.filter((controls) => !controls.includes("a=T"))
		expect(firstCommands.every((controls) => controls.startsWith("z=-1,a=T"))).toBe(true)
		expect(continuations.length).toBeGreaterThan(0)
		expect(continuations.every((controls) => controls === "m=1" || controls === "m=0")).toBe(true)
	})

	it("crops every Kitty image at the edge of a gallery row", () => {
		const imageLine = gallery(entries(2, "small")).lines[1]
		const cropped = cropKittyImageLine(imageLine, 2, 2)
		// biome-ignore lint/suspicious/noControlCharactersInRegex: Kitty fixture parser
		const transmissions = [...cropped.matchAll(/\x1b_G([^;]*);/g)].map((match) => match[1])
		expect(transmissions).toHaveLength(2)
		expect(transmissions.every((controls) => /(?:^|,)r=2(?:,|$)/.test(controls))).toBe(true)
		expect(stripImageSequences(cropped)).toBe(stripImageSequences(imageLine))
	})

	it("reuses every chunked upload independently", () => {
		const imageLines = Array.from(
			{ length: 9 },
			(_, index) => gallery([chunkedEntry(index * 2 + 1), chunkedEntry(index * 2 + 2)]).lines[1],
		)
		const altScreen = Object.create(TuiAltScreen.prototype)
		altScreen.uploadedKittyImages = new Map()
		expect(altScreen.prepareKittyScreen(imageLines).lines).toEqual(imageLines)
		expect(altScreen.uploadedKittyImages.size).toBe(18)
		for (const line of altScreen.prepareKittyScreen(imageLines).lines) {
			expect(line).not.toContain("a=T")
			expect(kittyImageControls(line).every((controls) => controls.startsWith("a=p"))).toBe(true)
			expect(kittyImageControls(line)).toHaveLength(2)
		}
	})

	it("keeps zero and one image transformations byte-identical and leaves iTerm2 alone", () => {
		expect(cropKittyImageLine("plain text", 1, 2)).toBe("plain text")
		const iterm2Line = "before\x1b]1337;File=inline=1;width=2:AAAA\x07after"
		expect(cropKittyImageLine(iterm2Line, 1, 2)).toBe(iterm2Line)
		registerKittyImageMetadata({ imageId: 101, columns: 2, rows: 4, widthPx: 80, heightPx: 160 })
		const imageLine = "before\x1b_Ga=T,f=100,q=2,c=2,r=4,i=101;AAAA\x1b\\after"
		expect(cropKittyImageLine(imageLine, 0, 4)).toBe(imageLine)
		expect(cropKittyImageLine(imageLine, 1, 2)).toBe(
			"before\x1b_Ga=T,f=100,q=2,c=2,i=101,y=40,h=80,r=2;AAAA\x1b\\after",
		)
		const altScreen = Object.create(TuiAltScreen.prototype)
		altScreen.uploadedKittyImages = new Map()
		prepareKittyScreen(altScreen, [imageLine])
		const cached = prepareKittyScreen(altScreen, [imageLine]).lines[0] ?? ""
		expect(cached).toContain("a=p")
		expect(cached).toContain("after")
	})
})

const FULLSCREEN_ENVIRONMENT_KEYS = [
	"TMUX",
	"TERM",
	"TERM_PROGRAM",
	"TERM_PROGRAM_VERSION",
	"ITERM_SESSION_ID",
	"KITTY_WINDOW_ID",
	"GHOSTTY_RESOURCES_DIR",
	"WEZTERM_PANE",
	"WARP_SESSION_ID",
	"WARP_TERMINAL_SESSION_UUID",
	"ORCA_IMAGE_PROTOCOL",
	"PI_IMAGE_PROTOCOL",
] as const

describe("fullscreen Kitty lifecycle and jump label", () => {
	let capabilities: TerminalCapabilities
	let originalEnvironment: Record<string, string | undefined>

	beforeEach(() => {
		capabilities = { ...getCapabilities() }
		originalEnvironment = Object.fromEntries(FULLSCREEN_ENVIRONMENT_KEYS.map((key) => [key, process.env[key]]))
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
		setCellDimensions({ widthPx: 10, heightPx: 20 })
	})

	afterEach(() => {
		for (const key of FULLSCREEN_ENVIRONMENT_KEYS) {
			const value = originalEnvironment[key]
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
		setCapabilities(capabilities)
	})

	it("crops every primary-scroll image above the label and leaves other frames unchanged", () => {
		const imageLine = gallery(entries(2, "small")).lines[1]
		const { altScreen, result, screen } = renderJumpToLatest([imageLine, "", "after"], 120, 3)
		expect(kittyImageControls(result[0]).every((controls) => controls.includes("r=2"))).toBe(true)
		expect(kittyImageControls(result[0])).toHaveLength(2)
		expect(result[2]).toContain("Jump to latest message")
		expect(stripImageSequences(result[0])).toBe(stripImageSequences(imageLine))

		Reflect.set(altScreen, "scrollToEndIndicator", undefined)
		const composite = Reflect.get(altScreen, "compositeScrollToEndIndicator")
		const unchanged = composite.call(
			altScreen,
			screen,
			renderJumpToLatest([imageLine, "", "after"], 120, 3).layout,
			120,
		)
		expect(unchanged).toEqual(screen)
	})

	it("draws the label instead of an image whose anchor is on its row without caching an upload", () => {
		const imageLine = gallery(entries(1, "small")).lines[1]
		const { altScreen, result } = renderJumpToLatest([imageLine, "after"], 120, 1)
		expect(result[0]).not.toContain("\x1b_G")
		expect(result[0]).toContain("Jump to latest message")
		expect(result[0]).toContain("│")
		prepareKittyScreen(altScreen, result)
		expect(Reflect.get(altScreen, "uploadedKittyImages").size).toBe(0)
	})

	it("reduces both-ends crops relative to the current source rectangle and reuses the upload", () => {
		registerKittyImageMetadata({ imageId: 201, columns: 4, rows: 12, widthPx: 120, heightPx: 120 })
		const imageLine = "before\x1b_Ga=T,f=100,q=2,c=4,r=12,i=201;AAAA\x1b\\after"
		const topCropped = cropKittyImageLine(imageLine, 3, 6)
		const altScreen = createFullscreenAltScreen()
		prepareKittyScreen(altScreen, [imageLine])
		const { result } = renderJumpToLatest([topCropped, "", "tail"], 80, 3, altScreen)
		expect(result[0]).toContain("y=30,h=20,r=2")
		expect(result[2]).toContain("Jump to latest message")
		expect(prepareKittyScreen(altScreen, [result[0]]).lines[0]).toContain("a=p")
	})

	it("does not crop an image outside the primary scroll clip", () => {
		registerKittyImageMetadata({ imageId: 202, columns: 4, rows: 12, widthPx: 120, heightPx: 120 })
		const imageLine = `${" ".repeat(100)}\x1b_Ga=T,f=100,q=2,c=4,r=12,i=202;AAAA\x1b\\`
		const { altScreen, layout, scrollView } = renderJumpToLatest([imageLine, "tail"], 160, 2)
		const box = getScrollViewBox(layout, scrollView)
		if (!box) throw new Error("primary scroll box missing")
		box.clip.width = 60
		const composite = Reflect.get(altScreen, "compositeScrollToEndIndicator")
		const clipped = composite.call(altScreen, [imageLine, "tail"], layout, 160)
		expect(clipped[0]).toBe(imageLine)
	})

	it.each([
		{ name: "3.7.6 disables iTerm2 images", version: "3.7.6", expected: "iterm2" },
		{ name: "3.7.7 uses Kitty", version: "3.7.7", expected: "kitty" },
		{ name: "3.7.11 uses Kitty", version: "3.7.11", expected: "kitty" },
		{ name: "3.10.0 uses Kitty", version: "3.10.0", expected: "kitty" },
		{ name: "beta suffixes are accepted", version: "3.7.11beta1", expected: "kitty" },
		{ name: "missing versions disable iTerm2 images", expected: "iterm2" },
		{
			name: "a leaked session cannot lend another program's version",
			version: "3.7.11",
			termProgram: "xterm",
			expected: "iterm2",
		},
		{ name: "tmux still disables images", version: "3.7.11", tmux: true, expected: null },
		{ name: "PI_IMAGE_PROTOCOL=kitty still works", version: "3.7.6", override: "kitty", expected: "kitty" },
		{ name: "PI_IMAGE_PROTOCOL=none still works", version: "3.7.11", override: "none", expected: null },
	] satisfies Array<{
		name: string
		version?: string
		termProgram?: string
		tmux?: boolean
		override?: string
		expected: "kitty" | "iterm2" | null
	}>)("selects $name only while fullscreen and restores capabilities on stop", (testCase) => {
		for (const key of FULLSCREEN_ENVIRONMENT_KEYS) delete process.env[key]
		process.env.TERM = testCase.tmux ? "tmux-256color" : "xterm-256color"
		process.env.TERM_PROGRAM = testCase.termProgram ?? "iTerm.app"
		process.env.ITERM_SESSION_ID = "outer-session"
		if (testCase.version !== undefined) process.env.TERM_PROGRAM_VERSION = testCase.version
		if (testCase.tmux) process.env.TMUX = "1"
		if (testCase.override !== undefined) process.env.PI_IMAGE_PROTOCOL = testCase.override
		const original = detectCapabilities(() => false)
		setCapabilities(original)
		const altScreen = createFullscreenAltScreen()
		Reflect.get(altScreen, "beforeTerminalStart").call(altScreen)
		expect(Reflect.get(altScreen, "imageProtocol")).toBe(testCase.expected)
		expect(getCapabilities().images).toBe(testCase.expected === "iterm2" ? null : testCase.expected)
		Reflect.get(altScreen, "beforeTerminalStop").call(altScreen, { preserveScreen: true })
		Reflect.get(altScreen, "afterTerminalStop").call(altScreen, { preserveScreen: true })
		expect(getCapabilities().images).toBe(original.images)
	})
})
