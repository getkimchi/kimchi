import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ImageContent } from "@earendil-works/pi-ai"
import { openUrlInBrowser } from "./open-url-in-browser.js"

const EXTENSIONS: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/webp": ".webp",
	"image/gif": ".gif",
	"image/avif": ".avif",
}

export function draftImagePath(cacheDir: string, id: number, image: ImageContent): string {
	const path = join(cacheDir, `draft-${id}${EXTENSIONS[image.mimeType] ?? ".bin"}`)
	writeFileSync(path, Buffer.from(image.data, "base64"))
	return path
}

export async function openImageInDefaultViewer(path: string): Promise<void> {
	await openUrlInBrowser(path)
}
