import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import JSZip from "jszip"
import { expect, it, vi } from "vitest"
import { extractArchive } from "./extract.js"

vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>()
	return { ...fs, existsSync: vi.fn(fs.existsSync) }
})

it.runIf(process.platform === "win32").each([
	{ extractor: "system tar", tarAvailable: true },
	{ extractor: "PowerShell fallback", tarAvailable: false },
])(
	"extracts a release ZIP from a Unicode temp path with $extractor despite an incompatible PowerShell archive module",
	async ({ tarAvailable }) => {
		const dir = mkdtempSync(join(tmpdir(), "kimchi-zip-张三-"))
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
			vi.stubEnv("TEMP", dir)
			const archive = new JSZip()
			archive.file("bin/kimchi.exe", "release binary")
			const zipPath = join(dir, "Kimchi's release.zip")
			writeFileSync(zipPath, await archive.generateAsync({ type: "nodebuffer" }))

			const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
			const fs = await vi.importActual<typeof import("node:fs")>("node:fs")
			vi.mocked(existsSync).mockImplementation((path) => (path === tar ? tarAvailable : fs.existsSync(path)))
			extracted = await extractArchive(zipPath)
			expect(existsSync).toHaveBeenCalledWith(tar)
			expect(readFileSync(join(extracted, "bin", "kimchi.exe"), "utf8")).toBe("release binary")
		} finally {
			vi.mocked(existsSync).mockReset()
			vi.unstubAllEnvs()
			if (extracted) rmSync(extracted, { recursive: true, force: true })
			rmSync(dir, { recursive: true, force: true })
		}
	},
	20_000, // Windows PowerShell cold starts can exceed Vitest's default timeout.
)
