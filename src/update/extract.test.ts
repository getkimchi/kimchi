import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { gzipSync } from "node:zlib"
import { create as tarCreate } from "tar"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { extractTarGz } from "./extract.js"

describe("extractTarGz", () => {
	let tmp: string
	let extractionRoots: string[]

	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "kimchi-extract-test-"))
		extractionRoots = []
	})

	afterEach(() => {
		rmSync(tmp, { recursive: true, force: true })
		for (const root of extractionRoots) rmSync(root, { recursive: true, force: true })
	})

	it("extracts a release-shaped archive with its supporting files", async () => {
		const source = join(tmp, "release")
		mkdirSync(join(source, "bin"), { recursive: true })
		mkdirSync(join(source, "share", "kimchi"), { recursive: true })
		writeFileSync(join(source, "bin", "kimchi"), "test binary", { mode: 0o755 })
		writeFileSync(join(source, "share", "kimchi", "bridge.js"), "test bridge")
		const archive = join(tmp, "release.tar.gz")
		await tarCreate({ cwd: source, file: archive, gzip: true }, ["bin", "share"])

		const root = await extractTarGz(archive)
		extractionRoots.push(root)

		expect(readFileSync(join(root, "bin", "kimchi"), "utf8")).toBe("test binary")
		expect(readFileSync(join(root, "share", "kimchi", "bridge.js"), "utf8")).toBe("test bridge")
	})

	it("rejects an archive entry that traverses outside the extraction root", async () => {
		const source = join(tmp, "release")
		const escapedName = `${basename(tmp)}-escaped`
		mkdirSync(join(source, "bin"), { recursive: true })
		writeFileSync(join(source, "bin", escapedName), "escaped")
		const plainArchive = join(tmp, "release.tar")
		await tarCreate({ cwd: source, file: plainArchive, portable: true }, [`bin/${escapedName}`])

		// Rename the real archive's first entry to an equally long traversal path
		// and repair its header checksum before applying release-style gzip.
		const bytes = readFileSync(plainArchive)
		Buffer.from(`../${escapedName}\0`).copy(bytes, 0)
		bytes.fill(0x20, 148, 156)
		const checksum = bytes.subarray(0, 512).reduce((sum, byte) => sum + byte, 0)
		bytes.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 156)
		const archive = join(tmp, "traversal.tar.gz")
		writeFileSync(archive, gzipSync(bytes))

		await expect(extractTarGz(archive)).rejects.toThrow(/traversal|\.\./)
		expect(existsSync(join(tmpdir(), escapedName))).toBe(false)
	})
})
