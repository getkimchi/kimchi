import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import JSZip from "jszip"
import { expect, it, vi } from "vitest"
import { extractArchive } from "./extract.js"

it.runIf(process.platform === "win32")(
	"extracts a release ZIP with an incompatible PowerShell archive module",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "kimchi-zip-"))
		let extracted: string | undefined
		try {
			// Model a parent shell whose Expand-Archive module cannot run on Windows PowerShell 5.1.
			const moduleDir = join(dir, "Microsoft.PowerShell.Archive")
			mkdirSync(moduleDir)
			writeFileSync(
				join(moduleDir, "Microsoft.PowerShell.Archive.psm1"),
				"function Expand-Archive { throw 'incompatible module' }",
			)
			vi.stubEnv("PSModulePath", dir)
			const archive = new JSZip()
			archive.file("bin/kimchi.exe", "release binary")
			const zipPath = join(dir, "release.zip")
			writeFileSync(zipPath, await archive.generateAsync({ type: "nodebuffer" }))

			extracted = await extractArchive(zipPath)
			expect(readFileSync(join(extracted, "bin", "kimchi.exe"), "utf8")).toBe("release binary")
		} finally {
			vi.unstubAllEnvs()
			if (extracted) rmSync(extracted, { recursive: true, force: true })
			rmSync(dir, { recursive: true, force: true })
		}
	},
)
