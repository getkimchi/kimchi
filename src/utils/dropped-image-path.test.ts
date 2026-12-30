import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { droppedImagePathCandidate } from "./dropped-image-path.js"
import { JPEG_SIGNATURE, PNG_SIGNATURE } from "./image-utils.js"

const { mockReadImageFileFromDisk } = vi.hoisted(() => ({ mockReadImageFileFromDisk: vi.fn() }))
vi.mock("./image-utils.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./image-utils.js")>()
	mockReadImageFileFromDisk.mockImplementation(actual.readImageFileFromDisk)
	return { ...actual, readImageFileFromDisk: mockReadImageFileFromDisk }
})

// Content sniffing requires the full magic — a truncated signature is rejected.
const PNG_BYTES = new Uint8Array(PNG_SIGNATURE)
const JPEG_BYTES = new Uint8Array(JPEG_SIGNATURE)

let dir: string

beforeEach(() => {
	mockReadImageFileFromDisk.mockClear()
	dir = mkdtempSync(join(tmpdir(), "dropped-image-path-"))
	writeFileSync(join(dir, "cat.png"), PNG_BYTES)
	writeFileSync(join(dir, "notes.txt"), "hello")
	writeFileSync(join(dir, "my cat.jpg"), JPEG_BYTES)
})

afterEach(() => {
	rmSync(dir, { recursive: true, force: true })
})

describe("droppedImagePathCandidate", () => {
	it("accepts a plain absolute path to a local image", () => {
		const match = droppedImagePathCandidate(join(dir, "cat.png"), dir)
		expect(match?.[0]?.resolvedPath).toBe(join(dir, "cat.png"))
		expect(match?.[0]?.image.mimeType).toBe("image/png")
	})

	it("accepts two dropped files in one payload, in drop order", () => {
		const matches = droppedImagePathCandidate(
			`${join(dir, "cat.png")} ${join(dir, "my cat.jpg").replace(" ", "\\ ")} `,
			dir,
		)
		expect(matches?.map((match) => match.resolvedPath)).toEqual([join(dir, "cat.png"), join(dir, "my cat.jpg")])
		expect(matches?.map((match) => match.image.mimeType)).toEqual(["image/png", "image/jpeg"])
	})

	it("accepts mixed quoted, escaped, and plain paths in one drop", () => {
		const pasted = `'${join(dir, "my cat.jpg")}' ${join(dir, "my cat.jpg").replace(" ", "\\ ")} ${join(dir, "cat.png")}`
		expect(droppedImagePathCandidate(pasted, dir)?.map((match) => match.resolvedPath)).toEqual([
			join(dir, "my cat.jpg"),
			join(dir, "my cat.jpg"),
			join(dir, "cat.png"),
		])
	})

	it("accepts a double-quoted path with spaces", () => {
		const match = droppedImagePathCandidate(`"${join(dir, "my cat.jpg")}"`, dir)
		expect(match?.[0]?.resolvedPath).toBe(join(dir, "my cat.jpg"))
		expect(match?.[0]?.image.mimeType).toBe("image/jpeg")
	})

	it("accepts a single-quoted and a backtick-quoted path", () => {
		expect(droppedImagePathCandidate(`'${join(dir, "cat.png")}'`, dir)?.[0]?.resolvedPath).toBe(join(dir, "cat.png"))
		expect(droppedImagePathCandidate(`\`${join(dir, "cat.png")}\``, dir)?.[0]?.resolvedPath).toBe(join(dir, "cat.png"))
	})

	it("accepts a shell-escaped path (backslash-space) from a terminal drop", () => {
		const match = droppedImagePathCandidate(join(dir, "my cat.jpg").replace(" ", "\\ "), dir)
		expect(match?.[0]?.resolvedPath).toBe(join(dir, "my cat.jpg"))
	})

	it("keeps backslash-alphanumeric sequences intact (Windows-style separators)", () => {
		// `\c` must stay `\c`; a Windows path with a real image extension would
		// resolve via the drive root, which does not exist here → null, but the
		// important part is the candidate was not mangled into `C:dir...`
		const escaped = droppedImagePathCandidate(`${dir.replaceAll("/", "\\").replaceAll(" ", "_")}\\cat.png`, dir)
		expect(escaped).toBeNull()
		// Sanity: same path with forward slashes does resolve.
		expect(droppedImagePathCandidate(join(dir, "cat.png"), dir)?.[0]?.resolvedPath).toBe(join(dir, "cat.png"))
	})

	it("resolves a relative path against cwd", () => {
		const match = droppedImagePathCandidate("cat.png", dir)
		expect(match?.[0]?.resolvedPath).toBe(join(dir, "cat.png"))
	})

	it("rejects multi-token payloads (path plus prose)", () => {
		expect(droppedImagePathCandidate(`${join(dir, "cat.png")} look at this`, dir)).toBeNull()
	})

	it("rejects a multi-file drop when any file is missing", () => {
		expect(droppedImagePathCandidate(`${join(dir, "cat.png")} ${join(dir, "missing.png")}`, dir)).toBeNull()
	})

	it("rejects a multi-file drop before reading files when any extension is not an image", () => {
		expect(droppedImagePathCandidate(`${join(dir, "cat.png")} ${join(dir, "notes.txt")}`, dir)).toBeNull()
		expect(mockReadImageFileFromDisk).not.toHaveBeenCalled()
	})

	it("rejects a multi-file drop before reading files when any part is a URL", () => {
		expect(droppedImagePathCandidate(`${join(dir, "cat.png")} https://example.com/cat.png`, dir)).toBeNull()
		expect(mockReadImageFileFromDisk).not.toHaveBeenCalled()
	})

	it("rejects multi-line payloads", () => {
		expect(droppedImagePathCandidate(`${join(dir, "cat.png")}\nhello`, dir)).toBeNull()
		expect(
			droppedImagePathCandidate(`${join(dir, "cat.png")}\r${join(dir, "my cat.jpg").replace(" ", "\\ ")}`, dir),
		).toBeNull()
		expect(
			droppedImagePathCandidate(`${join(dir, "cat.png")}\u2028${join(dir, "my cat.jpg").replace(" ", "\\ ")}`, dir),
		).toBeNull()
	})

	it("rejects non-image files", () => {
		expect(droppedImagePathCandidate(join(dir, "notes.txt"), dir)).toBeNull()
	})

	it("rejects URLs and file:// URIs", () => {
		expect(droppedImagePathCandidate("https://example.com/cat.png", dir)).toBeNull()
		expect(droppedImagePathCandidate(`file://${join(dir, "cat.png")}`, dir)).toBeNull()
	})

	it("rejects missing files silently", () => {
		expect(droppedImagePathCandidate(join(dir, "missing.png"), dir)).toBeNull()
	})

	it("rejects empty payloads", () => {
		expect(droppedImagePathCandidate("", dir)).toBeNull()
		expect(droppedImagePathCandidate("   ", dir)).toBeNull()
	})
})
