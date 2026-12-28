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

	it("writes distinct draft copies to private OS temp directories outside the session cache", () => {
		const first = { type: "image", data: Buffer.from("first image").toString("base64"), mimeType: "image/png" } as const
		const second = {
			type: "image",
			data: Buffer.from("second image").toString("base64"),
			mimeType: "image/png",
		} as const

		const firstPath = draftImagePath(7, first)
		const secondPath = draftImagePath(7, second)

		expect(firstPath).not.toBe(secondPath)
		expect(firstPath.startsWith(cacheDir)).toBe(false)
		expect(secondPath.startsWith(cacheDir)).toBe(false)
		expect(firstPath.startsWith(tmpdir())).toBe(true)
		expect(secondPath.startsWith(tmpdir())).toBe(true)
		expect(readFileSync(firstPath, "utf8")).toBe("first image")
		expect(readFileSync(secondPath, "utf8")).toBe("second image")
	})
})
