import type { ImageContent } from "@earendil-works/pi-ai"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => {
	const raw = { free: vi.fn() }
	const image = { get_width: () => 800, get_height: () => 500, free: vi.fn() }
	const small = { get_bytes: () => new Uint8Array(Buffer.from("small")), free: vi.fn() }
	const photon = {
		PhotonImage: { new_from_byteslice: vi.fn(() => raw) },
		resize: vi.fn(() => small),
		SamplingFilter: { Triangle: "triangle" },
	}
	return { raw, image, small, photon, load: vi.fn(), orient: vi.fn() }
})
vi.mock("../../node_modules/@earendil-works/pi-coding-agent/dist/utils/photon.js", () => ({
	loadPhoton: mocks.load,
}))
vi.mock("../../node_modules/@earendil-works/pi-coding-agent/dist/utils/exif-orientation.js", () => ({
	applyExifOrientation: mocks.orient,
}))

import { createPreviewThumbnail, queuePreviewThumbnail } from "./user-image-preview-thumbnail.js"

const source: ImageContent = { type: "image", mimeType: "image/jpeg", data: Buffer.from("large").toString("base64") }

beforeEach(() => {
	mocks.load.mockResolvedValue(mocks.photon)
	mocks.orient.mockReturnValue(mocks.image)
})

afterEach(() => {
	vi.clearAllMocks()
	vi.useRealTimers()
})

describe("preview thumbnail creation", () => {
	it("resizes to both pixel bounds, emits PNG, and releases Photon images", async () => {
		await expect(createPreviewThumbnail(source, 52, 320)).resolves.toEqual({
			content: { type: "image", data: "c21hbGw=", mimeType: "image/png" },
			dimensions: { widthPx: 800, heightPx: 500 },
		})
		expect(mocks.orient).toHaveBeenCalledWith(mocks.photon, mocks.raw, new Uint8Array(Buffer.from("large")))
		expect(mocks.photon.resize).toHaveBeenCalledWith(mocks.image, 52, 33, "triangle")
		expect(mocks.raw.free).toHaveBeenCalledOnce()
		expect(mocks.image.free).toHaveBeenCalledOnce()
		expect(mocks.small.free).toHaveBeenCalledOnce()
	})

	it("falls back to the original when Photon is unavailable", async () => {
		mocks.load.mockResolvedValue(null)
		await expect(createPreviewThumbnail(source, 52, 320)).resolves.toBeUndefined()
	})
})

describe("preview thumbnail queue", () => {
	it("runs one job at a time, newest first", async () => {
		vi.useFakeTimers()
		const order: string[] = []
		let finishNewest: (() => void) | undefined
		queuePreviewThumbnail(() => {
			order.push("oldest")
		})
		queuePreviewThumbnail(() => {
			order.push("middle")
		})
		queuePreviewThumbnail(async () => {
			order.push("newest:start")
			await new Promise<void>((resolve) => {
				finishNewest = resolve
			})
			order.push("newest:end")
		})

		await vi.advanceTimersByTimeAsync(30)
		expect(order).toEqual(["newest:start"])
		finishNewest?.()
		await vi.advanceTimersByTimeAsync(8)
		expect(order).toEqual(["newest:start", "newest:end", "middle", "oldest"])
		await vi.runAllTimersAsync()
	})
})
