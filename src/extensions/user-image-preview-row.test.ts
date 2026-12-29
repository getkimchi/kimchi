import type { ImageContent } from "@earendil-works/pi-ai"
import {
	detectCapabilities,
	getCapabilities,
	ScrollView,
	setCapabilities,
	setImageTranscoder,
	type TerminalCapabilities,
	TuiAltScreen,
	visibleWidth,
} from "@earendil-works/pi-tui"
import { getScrollViewBox, renderLayoutFrame } from "@earendil-works/pi-tui/dist/layout.js"
import {
	cropKittyImageLine,
	getImageLineExtent,
	getKittyImageMetadata,
	getKittyImagePlacement,
	getKittyImagePlacementRows,
	registerKittyImageMetadata,
	stripImageSequences,
} from "@earendil-works/pi-tui/dist/terminal-image.js"
import { compositeTuiLine } from "@earendil-works/pi-tui/dist/tui.js"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
	createUserImagePreviewGalleryRenderer,
	type UserImagePreviewEntry,
	type UserImagePreviewVisibility,
} from "./user-image-preview-row.js"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC"
const SECOND_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg=="
const source: ImageContent = { type: "image", mimeType: "image/png", data: PNG }

function entry(id: number, visibility: UserImagePreviewEntry["visibility"], image = source): UserImagePreviewEntry {
	return { id, source: () => image, visibility }
}

function entries(count: number, visibility: UserImagePreviewVisibility, firstSource = source): UserImagePreviewEntry[] {
	return Array.from({ length: count }, (_, index) => entry(index + 1, visibility, index === 0 ? firstSource : source))
}

function portraitEntry(id: number): UserImagePreviewEntry {
	const data = Buffer.from(PNG, "base64")
	data.writeUInt32BE(300, 16)
	data.writeUInt32BE(1200, 20)
	return entry(id, "small", { type: "image", mimeType: "image/png", data: data.toString("base64") })
}

function landscapeEntry(id: number): UserImagePreviewEntry {
	const data = Buffer.from(PNG, "base64")
	data.writeUInt32BE(1200, 16)
	data.writeUInt32BE(300, 20)
	return entry(id, "small", { type: "image", mimeType: "image/png", data: data.toString("base64") })
}

type GalleryOptions = Parameters<ReturnType<typeof createUserImagePreviewGalleryRenderer>["render"]>

function gallery(images: UserImagePreviewEntry[], overrides: Partial<GalleryOptions[1]> = {}) {
	return createUserImagePreviewGalleryRenderer().render(images, {
		width: overrides.width ?? 120,
		availableWidth: overrides.availableWidth ?? 30,
		configuredWidth: overrides.configuredWidth ?? 28,
		maxHeightCells: overrides.maxHeightCells,
		color: (text) => text,
	})
}

function columnsBefore(line: string, token: string | RegExp): number[] {
	const pattern = typeof token === "string" ? new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g") : token
	return [...line.matchAll(pattern)].map((match) => {
		const prefix = line.slice(0, match.index)
		// biome-ignore lint/suspicious/noControlCharactersInRegex: iTerm2 reservation sequence
		return visibleWidth(prefix.replace(/\x1b\[\d+A/g, ""))
	})
}

/** Physical cursor cells: Kitty payloads occupy zero; each iTerm2 payload occupies its declared cell width. */
function physicalCursorCells(line: string): number {
	const imageCells = [...line.matchAll(/width=(\d+)/g)].reduce((total, match) => total + Number(match[1]), 0)
	return Array.from(stripImageSequences(line)).length + imageCells
}

function rightBorderColumns(line: string): number[] {
	return columnsBefore(line, /│/g).filter((_, index) => index % 2 === 1)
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

function chunkedEntry(id: number): UserImagePreviewEntry {
	const data = Buffer.concat([Buffer.from(PNG, "base64"), Buffer.alloc(9000, id)])
	return entry(id, "small", { type: "image", mimeType: "image/png", data: data.toString("base64") })
}

function createFullscreenAltScreen() {
	return new TuiAltScreen(
		{ columns: 160, rows: 40, write: () => {}, hideCursor: () => {}, showCursor: () => {} } as never,
		false,
		undefined,
		{
			mouse: false,
			scrollToEndIndicator: () => "Jump to latest message",
		},
	)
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

function prepareKittyScreen(altScreen: TuiAltScreen, lines: string[]) {
	return Reflect.get(altScreen, "prepareKittyScreen").call(altScreen, lines) as {
		lines: string[]
		evictedImageDeletion: string
	}
}

describe("user image preview layout", () => {
	let capabilities: TerminalCapabilities

	beforeEach(() => {
		capabilities = { ...getCapabilities() }
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
	})

	afterEach(() => setCapabilities(capabilities))

	it.each([
		{ width: 80, visibility: "small", configuredWidth: undefined, imageWidth: 20 },
		{ width: 40, visibility: "small", configuredWidth: undefined, imageWidth: 16 },
		{ width: 180, visibility: "small", configuredWidth: undefined, imageWidth: 32 },
		{ width: 80, visibility: "configured", configuredWidth: 7, imageWidth: 7 },
		{ width: 80, visibility: "expanded", configuredWidth: undefined, imageWidth: 64 },
		{ width: 40, visibility: "expanded", configuredWidth: undefined, imageWidth: 35 },
		{ width: 320, visibility: "expanded", configuredWidth: undefined, imageWidth: 120 },
	] as const)("bounds one $visibility preview at width $width", ({
		width,
		visibility,
		configuredWidth,
		imageWidth,
	}) => {
		const rendered = gallery(entries(1, visibility), {
			width,
			availableWidth: width - 3,
			configuredWidth: configuredWidth ?? 60,
		})
		expect(rendered.lines.find((line) => line.includes("\x1b_G"))).toContain(`c=${imageWidth}`)
	})

	it("omits an unconvertible gallery image without a blank cell or click region", () => {
		setImageTranscoder(undefined)
		const rendered = gallery(
			[entry(1, "small"), entry(2, "small", { type: "image", mimeType: "image/jpeg", data: "/9j/4AAQSkZJRg==" })],
			{ width: 80, availableWidth: 77 },
		)

		const topBorder = rendered.lines.find((line) => line.includes("┌"))
		expect(topBorder?.match(/┌/g)).toHaveLength(1)
		expect(visibleWidth(topBorder ?? "")).toBe(22)
		expect(rendered.lines.some((line) => line.includes(PNG))).toBe(true)
		expect(rendered.regions.map((region) => region.id)).toEqual([1])
	})

	it("keeps height-bounded gallery rows contiguous and at one physical cursor width", () => {
		for (const protocol of ["kitty", "iterm2"] as const) {
			setCapabilities({ images: protocol, trueColor: true, hyperlinks: false })
			const rendered = gallery([portraitEntry(1), landscapeEntry(2)], {
				availableWidth: 120,
				configuredWidth: 60,
				maxHeightCells: 6,
			})
			const topBorder = rendered.lines[0] ?? ""
			const expectedWidth = physicalCursorCells(topBorder)
			const secondFrameStart = topBorder.indexOf("┌", 1)

			expect(secondFrameStart).toBeGreaterThan(0)
			expect(physicalCursorCells(topBorder.slice(0, secondFrameStart))).toBe(secondFrameStart)
			for (const line of rendered.lines) {
				expect(physicalCursorCells(line), protocol).toBe(expectedWidth)
			}
		}
	})

	it("places every image and right border at its allocated cells on both protocols", () => {
		for (const protocol of ["kitty", "iterm2"] as const) {
			setCapabilities({ images: protocol, trueColor: true, hyperlinks: false })
			const sequence = protocol === "kitty" ? "\x1b_G" : "\x1b]1337;File="
			const imageLine = gallery([portraitEntry(1), portraitEntry(2)], {
				availableWidth: 120,
				configuredWidth: 60,
			}).lines.find((line) => line.includes(sequence))

			const starts = columnsBefore(imageLine ?? "", sequence)
			const borders = rightBorderColumns(imageLine ?? "")
			if (protocol === "iterm2") {
				// Image cells are real but upstream text measurement omits them, so
				// the remaining split-pane layout depends on iTerm2's own handling.
				const extent = getImageLineExtent(imageLine ?? "")
				const imageCells = extent ? extent.endCol - extent.startCol : 0
				expect(starts.map((column, index) => column + index * imageCells)).toEqual([1, 33])
				expect(borders.map((column, index) => column + (index + 1) * imageCells)).toEqual([31, 63])
			} else {
				expect(starts).toEqual([1, 33])
				expect(borders).toEqual([31, 63])
			}
		}
	})

	it("preserves Kitty extent, placement-only reconstruction, and text layering", () => {
		const imageLine = gallery(entries(1, "small")).lines.find((line) => line.includes("\x1b_G")) ?? ""

		expect(imageLine).toContain("\x1b_Gz=-1,a=T")
		expect(getImageLineExtent(imageLine)).toMatchObject({ startCol: 1, endCol: 29 })
		expect(getKittyImagePlacement(imageLine)?.replacementLine).toContain(`${" ".repeat(28)}│`)
	})

	it.each([
		{ name: "whole", images: () => entries(3, "small") },
		{ name: "chunked", images: () => [chunkedEntry(1), chunkedEntry(2), chunkedEntry(3)] },
	])("keeps $name neighbours and the overlay when only the right image intersects it", ({ name, images }) => {
		const imageLine = gallery(images(), { availableWidth: 120, configuredWidth: 60 }).lines[1] ?? ""
		const originalIds = kittyImageIds(imageLine)
		const altScreen = createFullscreenAltScreen()
		const overlay = { render: () => ["OVERLAY"], invalidate: () => {} }
		const draw = () =>
			Reflect.get(altScreen, "compositeOverlays").call(altScreen, [imageLine, "", ""], 120, 3) as string[]

		altScreen.showOverlay(overlay, { nonCapturing: true, row: 0, col: 70, width: 10 })
		const covered = draw()

		expect(originalIds).toHaveLength(3)
		expect(kittyImageIds(covered[0] ?? "")).toEqual(originalIds.slice(0, 2))
		expect(covered[0]).toContain("OVERLAY")
		if (name === "chunked") expect(covered[0]).toContain("m=1")

		altScreen.hideOverlay()
		expect(draw()[0]).toBe(imageLine)
	})

	it("adds Kitty below-text layering only to the first command in each chunked transmission", () => {
		const imageLine = gallery([chunkedEntry(1), chunkedEntry(2)], {
			availableWidth: 120,
			configuredWidth: 60,
		}).lines.find((line) => line.includes("\x1b_G"))
		// biome-ignore lint/suspicious/noControlCharactersInRegex: Kitty fixture parser
		const commands = [...(imageLine ?? "").matchAll(/\x1b_G([^;]*);/g)].map((match) => match[1] ?? "")
		const firstCommands = commands.filter((controls) => controls.includes("a=T"))
		const continuations = commands.filter((controls) => !controls.includes("a=T"))

		expect(firstCommands).toHaveLength(2)
		expect(firstCommands.every((controls) => controls.startsWith("z=-1,a=T"))).toBe(true)
		expect(continuations.length).toBeGreaterThan(0)
		expect(continuations.every((controls) => controls === "m=1" || controls === "m=0")).toBe(true)
	})

	it.each([
		{ width: 80, count: 2, expectedWidths: [22, 58] },
		{ width: 80, count: 3, expectedWidths: [22, 36, 22] },
		{ width: 160, count: 2, expectedWidths: [34, 122] },
		{ width: 160, count: 3, expectedWidths: [34, 92, 34] },
	])("fits one expanded image among small neighbours at width $width with $count images", ({
		width,
		count,
		expectedWidths,
	}) => {
		const images = entries(count, "small")
		images[Math.floor(count / 2)].visibility = "expanded"
		const rendered = gallery(images, { width, availableWidth: width, configuredWidth: 60 })
		const topBorder = rendered.lines.find((line) => line.includes("┌")) ?? ""
		const cells = [...topBorder.matchAll(/┌(─*)┐/g)].map((match) => ({
			start: match.index ?? 0,
			width: (match[1]?.length ?? 0) + 2,
		}))

		expect(cells.map(({ width }) => width)).toEqual(expectedWidths)
		expect(rendered.regions).toEqual(
			cells.map(({ start, width: end }) => ({
				id: expect.any(Number),
				startX: start,
				endX: start + end,
				startY: 0,
				endY: rendered.lines.length,
			})),
		)
		for (const line of rendered.lines) {
			expect(visibleWidth(stripImageSequences(line))).toBeLessThanOrEqual(width)
		}
	})

	it.each([
		{ paneWidth: 100, startColumn: 0, expectedBorders: [39, 69, 99] },
		{ paneWidth: 60, startColumn: 100, expectedBorders: [119, 139, 159] },
	])("keeps expanded Kitty galleries inside a split pane at column $startColumn", ({
		paneWidth,
		startColumn,
		expectedBorders,
	}) => {
		const images = entries(3, "small")
		images[0].visibility = "expanded"
		const row = gallery(images, { width: 160, availableWidth: paneWidth }).lines.find((line) => line.includes("\x1b_G"))
		const composited = compositeTuiLine("", row ?? "", startColumn, paneWidth, 160)

		expect(rightBorderColumns(composited)).toEqual(expectedBorders)
		expect(visibleWidth(composited)).toBeLessThanOrEqual(160)
	})

	it("does not reread image sources when shrinking and enlarging a cached image", () => {
		const reads = [0, 0]
		const images = entries(2, "small").map((item, index) => ({
			...item,
			source: () => {
				reads[index] += 1
				return item.source()
			},
		}))
		const renderer = createUserImagePreviewGalleryRenderer()
		const render = () =>
			renderer.render(images, {
				width: 80,
				availableWidth: 77,
				configuredWidth: 60,
				color: (text) => text,
			})

		render()
		expect(reads).toEqual([1, 1])
		images[0].visibility = "expanded"
		render()
		reads.fill(0)
		images[0].visibility = "small"
		render()
		images[0].visibility = "expanded"
		render()
		expect(reads).toEqual([0, 0])
	})

	it("keeps blank height-reservation rows compatible with scrollbar painting", () => {
		const content = gallery([portraitEntry(1), portraitEntry(2)], { availableWidth: 120, configuredWidth: 60 }).lines
		const component = { render: () => content, invalidate: () => {} }
		const scroll = new ScrollView(component, {
			scrollbar: "always",
			follow: "none",
			scrollbarTrackStyle: (text: string) => `<track:${text}>`,
			scrollbarThumbStyle: (text: string) => `<thumb:${text}>`,
		})
		const frame = renderLayoutFrame(scroll, 120, 4, () => {})
		const scrollbarIndex = frame.lines[2]?.indexOf("<track:") ?? -1

		expect(visibleWidth(frame.lines[2]?.slice(0, scrollbarIndex) ?? "")).toBe(119)
	})

	it("keeps a one-cell configured image inside each gallery cell", () => {
		expect(() => gallery(entries(2, "small"), { availableWidth: 120, configuredWidth: 1 })).not.toThrow()
	})

	it("caps the gallery at the latest three images and summarizes the unreachable remainder", () => {
		const images = entries(5, "small", { ...source, data: SECOND_PNG })
		images[2].visibility = "expanded"
		const rendered = gallery(images, {
			width: 160,
			availableWidth: 157,
			configuredWidth: 60,
		})
		const imageLine = rendered.lines.find((line) => line.includes("\x1b_G")) ?? ""

		expect(imageLine).not.toContain(SECOND_PNG)
		expect(imageLine.split("\x1b_G")).toHaveLength(4)
		expect(
			kittyImageControls(imageLine).map((controls) => Number(/(?:^|,)c=(\d+)(?:,|$)/.exec(controls)?.[1])),
		).toEqual([87, 32, 32])
		expect(rendered.regions.map((region) => region.id)).toEqual([3, 4, 5])
		expect(rendered.regions.map((region) => region.endX - region.startX)).toEqual([89, 34, 34])
		expect(rendered.lines.at(-1)).toBe("+2 images")
	})

	it("keeps non-image rows within the terminal for every count, size and width", () => {
		for (const width of [10, 20, 50, 80, 120, 200]) {
			for (const count of [1, 2, 3, 5]) {
				for (const visibility of ["small", "expanded", "configured"] as const) {
					const lines = gallery(entries(count, visibility), {
						width,
						availableWidth: width,
						configuredWidth: 60,
					}).lines
					for (const line of lines.filter((line) => !line.includes("\x1b_G"))) {
						expect(visibleWidth(line), `${count} ${visibility} images at width ${width}`).toBeLessThanOrEqual(width)
					}
				}
			}
		}
	})

	it("returns no lines when the terminal cannot render images", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: false })
		expect(gallery(entries(1, "small")).lines).toEqual([])
	})

	it.each([
		{ edge: "top", hiddenRows: 4, visibleRows: 2 },
		{ edge: "bottom", hiddenRows: 0, visibleRows: 2 },
	])("crops every Kitty image at the $edge of a gallery row", ({ hiddenRows, visibleRows }) => {
		const imageLine = gallery(entries(2, "small")).lines[1]
		const cropped = cropKittyImageLine(imageLine, hiddenRows, visibleRows)
		// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape fixture
		const transmissions = [...cropped.matchAll(/\x1b_G([^;]*);/g)].map((match) => match[1])

		expect(transmissions).toHaveLength(2)
		expect(transmissions.every((controls) => /(?:^|,)r=2(?:,|$)/.test(controls))).toBe(true)
		expect(stripImageSequences(cropped)).toBe(stripImageSequences(imageLine))
	})

	it("drops a fully hidden shorter image and uses the tallest image for line accounting", () => {
		const imageLine = gallery([landscapeEntry(1), portraitEntry(2)], {
			availableWidth: 120,
			configuredWidth: 60,
		}).lines[1]
		const rows = kittyImageControls(imageLine).map((controls) => Number(/(?:^|,)r=(\d+)(?:,|$)/.exec(controls)?.[1]))
		const tallestRows = rows[1]
		expect(rows).toHaveLength(2)
		expect(tallestRows).toBeGreaterThan(rows[0])

		const cropped = cropKittyImageLine(imageLine, rows[0], 3)
		const remaining = kittyImageControls(cropped)
		expect(remaining).toHaveLength(1)
		expect(remaining[0]).toContain(kittyImageControls(imageLine)[1].match(/i=\d+/)?.[0])
		expect(remaining[0]).toContain("r=3")
		expect(stripImageSequences(cropped)).toBe(stripImageSequences(imageLine))
		expect(getKittyImagePlacementRows(imageLine)).toBe(tallestRows)
		expect(getKittyImageMetadata(imageLine)?.rows).toBe(tallestRows)
		expect(getImageLineExtent(imageLine)).toMatchObject({ startCol: 1, lastRow: tallestRows - 1 })

		const altScreen = Object.create(TuiAltScreen.prototype)
		altScreen.uploadedKittyImages = new Map()
		altScreen.prepareKittyScreen([imageLine])
		const reusedCrop = altScreen.prepareKittyScreen([cropped]).lines[0]
		expect(reusedCrop).not.toContain("a=T")
		expect(kittyImageControls(reusedCrop)).toHaveLength(1)
		expect(kittyImageControls(reusedCrop)[0]).toContain("a=p")
	})

	it("reuses every chunked upload and accounts for every image during eviction", () => {
		const imageLines = Array.from(
			{ length: 9 },
			(_, index) =>
				gallery([chunkedEntry(index * 2 + 1), chunkedEntry(index * 2 + 2)], {
					availableWidth: 120,
					configuredWidth: 60,
				}).lines[1],
		)
		expect(imageLines.every((line) => line.includes("m=1"))).toBe(true)
		const altScreen = Object.create(TuiAltScreen.prototype)
		altScreen.uploadedKittyImages = new Map()

		expect(altScreen.prepareKittyScreen(imageLines).lines).toEqual(imageLines)
		expect(altScreen.uploadedKittyImages.size).toBe(18)
		for (const cached of altScreen.uploadedKittyImages.values()) {
			expect(cached.transmissionBytes).toBeGreaterThan(4096)
			expect(cached.estimatedDecodedBytes).toBeGreaterThan(0)
		}

		for (const [index, line] of altScreen.prepareKittyScreen(imageLines).lines.entries()) {
			expect(line).not.toContain("a=T")
			expect(line).not.toContain("m=1")
			expect(line).not.toContain("m=0")
			expect(kittyImageControls(line).every((controls) => controls.startsWith("a=p"))).toBe(true)
			expect(kittyImageControls(line), JSON.stringify(line.slice(0, 400))).toHaveLength(2)
			expect(stripImageSequences(line)).toBe(stripImageSequences(imageLines[index]))
		}

		const evictedIds = kittyImageIds(imageLines[0])
		const eviction = altScreen.prepareKittyScreen([])
		expect(altScreen.uploadedKittyImages.size).toBe(16)
		for (const id of evictedIds) {
			expect(eviction.evictedImageDeletion).toContain(`a=d,d=I,i=${id},`)
			expect(altScreen.uploadedKittyImages.has(id)).toBe(false)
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
		expect(getKittyImagePlacement(imageLine)?.replacementLine).toBe("before\x1b_Ga=p,q=2,c=2,r=4,i=101\x1b\\after")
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
		expect(topCropped).toContain("y=30,h=60,r=6")
		const altScreen = createFullscreenAltScreen()
		prepareKittyScreen(altScreen, [imageLine])
		const { result } = renderJumpToLatest([topCropped, "", "tail"], 80, 3, altScreen)

		expect(result[0]).toContain("y=30,h=20,r=2")
		expect(result[2]).toContain("Jump to latest message")
		const reused = prepareKittyScreen(altScreen, [result[0]]).lines[0]
		expect(reused).not.toContain("a=T")
		expect(reused).toContain("a=p")
		expect(reused).toContain("y=30,h=20,r=2")
	})

	it("does not crop an image outside the primary scroll clip", () => {
		registerKittyImageMetadata({ imageId: 202, columns: 4, rows: 12, widthPx: 120, heightPx: 120 })
		const imageLine = `${" ".repeat(100)}\x1b_Ga=T,f=100,q=2,c=4,r=12,i=202;AAAA\x1b\\`
		const { altScreen, layout, scrollView } = renderJumpToLatest([imageLine, "tail"], 160, 2)
		const box = getScrollViewBox(layout, scrollView)
		expect(box).toBeDefined()
		if (!box) throw new Error("primary scroll box missing")
		box.clip.width = 60
		const composite = Reflect.get(altScreen, "compositeScrollToEndIndicator")
		const clipped = composite.call(altScreen, [imageLine, "tail"], layout, 160)

		expect(clipped[0]).toBe(imageLine)
		expect(clipped[1]).toContain("Jump to latest message")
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
