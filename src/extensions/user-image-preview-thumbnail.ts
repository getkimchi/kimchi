import type { ImageContent } from "@earendil-works/pi-ai"
import type { ImageDimensions } from "@earendil-works/pi-tui"
import { applyExifOrientation } from "../../node_modules/@earendil-works/pi-coding-agent/dist/utils/exif-orientation.js"
import { loadPhoton } from "../../node_modules/@earendil-works/pi-coding-agent/dist/utils/photon.js"

const INITIAL_DELAY_MS = 30
const YIELD_DELAY_MS = 4

type ThumbnailJob = () => void | Promise<void>
const queue: ThumbnailJob[] = []
let draining = false

export interface PreviewThumbnail {
	content: ImageContent | undefined
	dimensions: ImageDimensions
}

/** Resize off the render path; undefined means the original should be drawn, and a result without
 * content means the original is already small enough. */
export async function createPreviewThumbnail(
	source: ImageContent,
	maxWidth: number,
	maxHeight: number,
): Promise<PreviewThumbnail | undefined> {
	try {
		const photon = await loadPhoton()
		if (!photon) return undefined
		const bytes = new Uint8Array(Buffer.from(source.data, "base64"))
		const raw = photon.PhotonImage.new_from_byteslice(bytes)
		const image = applyExifOrientation(photon, raw, bytes)
		if (image !== raw) raw.free()
		try {
			const dimensions = { widthPx: image.get_width(), heightPx: image.get_height() }
			const scale = Math.min(maxWidth / dimensions.widthPx, maxHeight / dimensions.heightPx)
			if (scale >= 1) return { content: undefined, dimensions }
			const width = Math.max(1, Math.round(dimensions.widthPx * scale))
			const height = Math.max(1, Math.round(dimensions.heightPx * scale))
			const small = photon.resize(image, width, height, photon.SamplingFilter.Triangle)
			try {
				return {
					content: { type: "image", data: Buffer.from(small.get_bytes()).toString("base64"), mimeType: "image/png" },
					dimensions,
				}
			} finally {
				small.free()
			}
		} finally {
			image.free()
		}
	} catch {
		return undefined
	}
}

function schedule(delayMs: number): void {
	const timer = setTimeout(() => void drain(), delayMs)
	timer.unref?.()
}

async function drain(): Promise<void> {
	const job = queue.pop()
	if (!job) {
		draining = false
		return
	}
	try {
		await job()
	} catch {
		// One failed job must not stop the queue.
	}
	schedule(YIELD_DELAY_MS)
}

/** Prepare previews after painting text, one at a time, newest first. */
export function queuePreviewThumbnail(job: ThumbnailJob): void {
	queue.push(job)
	if (draining) return
	draining = true
	schedule(INITIAL_DELAY_MS)
}
