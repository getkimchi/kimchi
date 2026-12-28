import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { draftImagePath } from "./image-open.js"

describe("draftImagePath", () => {
	let cacheDir: string

	beforeEach(() => {
		cacheDir = mkdtempSync(join(tmpdir(), "kimchi-draft-image-open-"))
	})

	afterEach(() => {
		rmSync(cacheDir, { recursive: true, force: true })
	})

	it("replaces an existing file when the same draft id contains a different image", () => {
		const first = { type: "image", data: Buffer.from("first image").toString("base64"), mimeType: "image/png" } as const
		const second = {
			type: "image",
			data: Buffer.from("second image").toString("base64"),
			mimeType: "image/png",
		} as const

		const firstPath = draftImagePath(cacheDir, 7, first)
		const secondPath = draftImagePath(cacheDir, 7, second)

		expect(secondPath).toBe(firstPath)
		expect(readFileSync(secondPath, "utf8")).toBe("second image")
	})
})
