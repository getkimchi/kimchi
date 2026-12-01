import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, relative, resolve } from "node:path"
import JSZip from "jszip"
import { expect, it, vi } from "vitest"
import { extractArchive } from "./extract.js"

vi.mock("node:child_process", async (importOriginal) => {
	const childProcess = await importOriginal<typeof import("node:child_process")>()
	return { ...childProcess, execFileSync: vi.fn(childProcess.execFileSync) }
})

vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>()
	return { ...fs, existsSync: vi.fn(fs.existsSync) }
})

vi.mock("node:path", async (importOriginal) => {
	const path = await importOriginal<typeof import("node:path")>()
	return { ...path, relative: vi.fn(path.relative) }
})

it.each([
	{ description: "an absolute result from a different drive", archiveArgument: resolve("release.zip") },
	{ description: "non-ASCII characters in the relative path", archiveArgument: "新版/release.zip" },
])("uses PowerShell for $description and supplies only the system module path", async ({ archiveArgument }) => {
	const systemDir = join("C:\\Windows", "System32")
	const powerShellDir = join(systemDir, "WindowsPowerShell", "v1.0")
	const archivePath = resolve("release.zip")
	vi.stubGlobal("process", {
		...process,
		platform: "win32",
		env: { ...process.env, SystemRoot: "relative-root", PSMODULEPATH: "inherited", PSModulePath: "also inherited" },
	})
	vi.mocked(relative).mockReturnValueOnce(archiveArgument)
	vi.mocked(execFileSync).mockReturnValueOnce(Buffer.alloc(0))
	let extracted: string | undefined
	try {
		extracted = await extractArchive(archivePath)
		expect(execFileSync).toHaveBeenLastCalledWith(
			join(powerShellDir, "powershell.exe"),
			expect.any(Array),
			expect.objectContaining({
				env: expect.objectContaining({ PSModulePath: join(powerShellDir, "Modules"), KIMCHI_UPDATE_ZIP: archivePath }),
			}),
		)
		const options = vi.mocked(execFileSync).mock.lastCall?.[2]
		expect(Object.keys(options?.env ?? {}).filter((key) => key.toLowerCase() === "psmodulepath")).toEqual([
			"PSModulePath",
		])
	} finally {
		vi.unstubAllGlobals()
		vi.mocked(execFileSync).mockReset()
		vi.mocked(relative).mockReset()
		if (extracted) rmSync(extracted, { recursive: true, force: true })
	}
})

it("cleans up partial output and preserves the cause when tar rejects the ZIP", async () => {
	const failure = new Error("tar rejected the archive")
	let root: string | undefined
	vi.stubGlobal("process", { ...process, platform: "win32" })
	vi.mocked(existsSync).mockReturnValueOnce(true)
	vi.mocked(relative).mockReturnValueOnce("../release.zip")
	vi.mocked(execFileSync).mockImplementationOnce((file, _args, options) => {
		expect(basename(file)).toBe("tar.exe")
		expect(typeof options?.cwd).toBe("string")
		root = String(options?.cwd)
		writeFileSync(join(root, "partial"), "partial output")
		throw failure
	})
	try {
		await expect(extractArchive(resolve("release.zip"))).rejects.toMatchObject({
			message: "Failed to extract Windows update ZIP",
			cause: failure,
		})
		expect(root).toBeDefined()
		expect(existsSync(root as string)).toBe(false)
		expect(execFileSync).toHaveBeenCalledTimes(1)
	} finally {
		vi.unstubAllGlobals()
		vi.mocked(existsSync).mockReset()
		vi.mocked(execFileSync).mockReset()
		vi.mocked(relative).mockReset()
		if (root) rmSync(root, { recursive: true, force: true })
	}
})

it.runIf(process.platform === "win32").each([
	{ extractor: "system tar", tarAvailable: true },
	{ extractor: "PowerShell fallback", tarAvailable: false },
])(
	"extracts from a temp path with Unicode and a bracket using $extractor despite an incompatible archive module",
	async ({ tarAvailable }) => {
		const dir = mkdtempSync(join(tmpdir(), "kimchi-zip-张三[-"))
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
