import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { gzipSync } from "node:zlib"
import { create as tarCreate } from "tar"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { extractTarGz } from "./extract.js"

describe("extractTarGz", () => {
	let tmp: string
	let extractionRoots: string[]

	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "kimchi-extract-test-"))
		extractionRoots = []
	})

	afterEach(() => {
		vi.unstubAllEnvs()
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
		writeFileSync(join(source, "bin", "kimchi"), "partial payload".repeat(100))
		writeFileSync(join(source, "bin", escapedName), "escaped")
		const plainArchive = join(tmp, "release.tar")
		await tarCreate({ cwd: source, file: plainArchive, portable: true }, ["bin/kimchi", `bin/${escapedName}`])

		// Rename the second real entry to an equally long traversal path and
		// repair its header checksum before applying release-style gzip.
		const bytes = readFileSync(plainArchive)
		const traversalHeader = 512 + Math.ceil("partial payload".repeat(100).length / 512) * 512
		Buffer.from(`../${escapedName}\0`).copy(bytes, traversalHeader)
		bytes.fill(0x20, traversalHeader + 148, traversalHeader + 156)
		const checksum = bytes.subarray(traversalHeader, traversalHeader + 512).reduce((sum, byte) => sum + byte, 0)
		bytes.write(`${checksum.toString(8).padStart(6, "0")}\0 `, traversalHeader + 148, traversalHeader + 156)
		const archive = join(tmp, "traversal.tar.gz")
		writeFileSync(archive, gzipSync(bytes))
		// Isolate extraction from other update suites sharing the worker's temp dir.
		const extractionTmp = join(tmp, "tmp")
		mkdirSync(extractionTmp)
		vi.stubEnv("TMPDIR", extractionTmp)

		await expect(extractTarGz(archive)).rejects.toThrow(/traversal|\.\./)
		expect(existsSync(join(extractionTmp, escapedName))).toBe(false)
		expect(readdirSync(extractionTmp)).toEqual([])
	})
})
