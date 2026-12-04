import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	atomicInstall,
	copySupportingFiles,
	InstallTargetNotWritableError,
	isInstallTargetWritable,
	macosCodesignReSign,
	refreshBridge,
	reportBridgeRefresh,
	smokeTestBinary,
} from "./install.js"

const { mocks } = vi.hoisted(() => ({
	mocks: {
		renameSync: null as ((oldPath: string, newPath: string) => void) | null,
	},
}))

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>()
	return {
		...actual,
		renameSync: (oldPath: string, newPath: string) => {
			if (mocks.renameSync) {
				return mocks.renameSync(oldPath, newPath)
			}
			return actual.renameSync(oldPath, newPath)
		},
	}
})

describe("copySupportingFiles", () => {
	let srcDir: string
	let dstDir: string

	beforeEach(() => {
		srcDir = mkdtempSync(join(tmpdir(), "kimchi-install-src-"))
		dstDir = mkdtempSync(join(tmpdir(), "kimchi-install-dst-"))
	})

	afterEach(() => {
		rmSync(srcDir, { recursive: true, force: true })
		rmSync(dstDir, { recursive: true, force: true })
	})

	// Regression: copyFileSync's third argument is COPYFILE_* flags (range 0–7),
	// not file mode. Passing stat.mode (e.g. 33188) used to throw
	// "mode is out of range: >= 0 && <= 7" on the very first regular file.
	it("copies a top-level file without throwing on file mode", () => {
		writeFileSync(join(srcDir, "config.json"), '{"hello":"world"}')

		expect(() => copySupportingFiles(srcDir, dstDir)).not.toThrow()
		expect(readFileSync(join(dstDir, "config.json"), "utf-8")).toBe('{"hello":"world"}')
	})

	it("recursively copies nested files", () => {
		mkdirSync(join(srcDir, "nested", "deeper"), { recursive: true })
		writeFileSync(join(srcDir, "nested", "a.txt"), "alpha")
		writeFileSync(join(srcDir, "nested", "deeper", "b.txt"), "beta")

		copySupportingFiles(srcDir, dstDir)

		expect(readFileSync(join(dstDir, "nested", "a.txt"), "utf-8")).toBe("alpha")
		expect(readFileSync(join(dstDir, "nested", "deeper", "b.txt"), "utf-8")).toBe("beta")
	})

	it("skips entries matching skipName", () => {
		writeFileSync(join(srcDir, "kimchi"), "binary")
		writeFileSync(join(srcDir, "keepme.txt"), "ok")

		copySupportingFiles(srcDir, dstDir, "kimchi")

		expect(readFileSync(join(dstDir, "keepme.txt"), "utf-8")).toBe("ok")
		expect(() => readFileSync(join(dstDir, "kimchi"))).toThrow()
	})
})

describe("atomicInstall", () => {
	let tmp: string
	let prevXdg: string | undefined
	let prevPlatform: PropertyDescriptor | undefined

	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "kimchi-atomic-install-test-"))
		prevXdg = process.env.XDG_CACHE_HOME
		process.env.XDG_CACHE_HOME = tmp
		mocks.renameSync = null
	})

	afterEach(() => {
		if (prevXdg === undefined) process.env.XDG_CACHE_HOME = undefined
		else process.env.XDG_CACHE_HOME = prevXdg
		rmSync(tmp, { recursive: true, force: true })
		mocks.renameSync = null
		if (prevPlatform) {
			Object.defineProperty(process, "platform", prevPlatform)
			prevPlatform = undefined
		}
	})

	function setPlatform(platform: string) {
		prevPlatform = Object.getOwnPropertyDescriptor(process, "platform")
		Object.defineProperty(process, "platform", {
			value: platform,
			configurable: true,
		})
	}

	it("same-fs rename: replaces current binary and creates backup on POSIX", () => {
		setPlatform("linux")
		const currentPath = join(tmp, "bin", "kimchi")
		const newPath = join(tmp, "new", "kimchi")
		mkdirSync(join(tmp, "bin"), { recursive: true })
		mkdirSync(join(tmp, "new"), { recursive: true })
		writeFileSync(currentPath, "old-binary")
		writeFileSync(newPath, "new-binary")

		const result = atomicInstall(newPath, currentPath)

		expect(readFileSync(currentPath, "utf-8")).toBe("new-binary")
		expect(result.backupPath).toBeDefined()
		expect(readFileSync(result.backupPath as string, "utf-8")).toBe("old-binary")
	})

	it("EXDEV fallback: copies and renames when rename crosses filesystems", async () => {
		setPlatform("linux")
		const currentPath = join(tmp, "bin", "kimchi")
		const newPath = join(tmp, "new", "kimchi")
		mkdirSync(join(tmp, "bin"), { recursive: true })
		mkdirSync(join(tmp, "new"), { recursive: true })
		writeFileSync(currentPath, "old-binary")
		writeFileSync(newPath, "new-binary")
		chmodSync(newPath, 0o755)

		const { renameSync: realRename } = await vi.importActual<typeof import("node:fs")>("node:fs")
		mocks.renameSync = (oldPath: string, newPathArg: string) => {
			if (oldPath === newPath) {
				const err = new Error("EXDEV: cross-device link not permitted") as NodeJS.ErrnoException
				err.code = "EXDEV"
				err.syscall = "rename"
				throw err
			}
			return realRename(oldPath, newPathArg)
		}

		const result = atomicInstall(newPath, currentPath)

		expect(readFileSync(currentPath, "utf-8")).toBe("new-binary")
		expect(result.backupPath).toBeDefined()
		expect(readFileSync(result.backupPath as string, "utf-8")).toBe("old-binary")

		// The temp copy → rename fallback must preserve the executable bit.
		expect(statSync(currentPath).mode & 0o111).toBeGreaterThan(0)
	})

	it("propagates non-EXDEV errors and leaves current binary intact", async () => {
		setPlatform("linux")
		const currentPath = join(tmp, "bin", "kimchi")
		const newPath = join(tmp, "new", "kimchi")
		mkdirSync(join(tmp, "bin"), { recursive: true })
		mkdirSync(join(tmp, "new"), { recursive: true })
		writeFileSync(currentPath, "old-binary")
		writeFileSync(newPath, "new-binary")

		const { renameSync: realRename } = await vi.importActual<typeof import("node:fs")>("node:fs")
		mocks.renameSync = (oldPath: string, newPathArg: string) => {
			if (oldPath === newPath) {
				const err = new Error("EPERM: operation not permitted") as NodeJS.ErrnoException
				err.code = "EPERM"
				throw err
			}
			return realRename(oldPath, newPathArg)
		}

		expect(() => atomicInstall(newPath, currentPath)).toThrow("EPERM")
		expect(readFileSync(currentPath, "utf-8")).toBe("old-binary")
	})

	it("cleans up temp file when EXDEV rename of temp fails", async () => {
		setPlatform("linux")
		const currentPath = join(tmp, "bin", "kimchi")
		const newPath = join(tmp, "new", "kimchi")
		mkdirSync(join(tmp, "bin"), { recursive: true })
		mkdirSync(join(tmp, "new"), { recursive: true })
		writeFileSync(currentPath, "old-binary")
		writeFileSync(newPath, "new-binary")

		const { renameSync: realRename } = await vi.importActual<typeof import("node:fs")>("node:fs")
		let tempPathSeen = ""
		mocks.renameSync = (oldPath: string, newPathArg: string) => {
			if (oldPath === newPath) {
				const err = new Error("EXDEV: cross-device link not permitted") as NodeJS.ErrnoException
				err.code = "EXDEV"
				throw err
			}
			if (newPathArg === currentPath && oldPath !== newPath) {
				// This is the temp -> current rename. Fail it once.
				if (!tempPathSeen) {
					tempPathSeen = oldPath
					const err = new Error("EIO: I/O error") as NodeJS.ErrnoException
					err.code = "EIO"
					throw err
				}
			}
			return realRename(oldPath, newPathArg)
		}

		expect(() => atomicInstall(newPath, currentPath)).toThrow("EIO")
		expect(readFileSync(currentPath, "utf-8")).toBe("old-binary")
		// Temp file should have been cleaned up
		expect(tempPathSeen).not.toBe("")
		if (tempPathSeen) {
			expect(() => readFileSync(tempPathSeen)).toThrow()
		}
	})
})

describe("isInstallTargetWritable", () => {
	let dir: string

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "kimchi-writable-check-"))
	})

	afterEach(() => {
		// chmod back so rmSync can clean up a read-only directory.
		chmodSync(dir, 0o755)
		rmSync(dir, { recursive: true, force: true })
	})

	it("reports a writable directory as writable", () => {
		expect(isInstallTargetWritable(join(dir, "kimchi"))).toBe(true)
	})

	it("judges a missing target directory by its nearest existing ancestor", () => {
		// atomicInstall mkdir -p's the leaf, so a writable ancestor is enough.
		expect(isInstallTargetWritable(join(dir, "made", "up", "kimchi"))).toBe(true)
	})

	// Root bypasses permission bits, so the denial cases only hold unprivileged.
	it.skipIf(process.platform === "win32" || (process.getuid?.() ?? 0) === 0)(
		"reports a read-only directory as not writable",
		() => {
			chmodSync(dir, 0o555)
			expect(isInstallTargetWritable(join(dir, "kimchi"))).toBe(false)
		},
	)

	it.skipIf(process.platform === "win32" || (process.getuid?.() ?? 0) === 0)(
		"reports a directory without search permission as not writable",
		() => {
			// Creating or renaming an entry needs x on the directory as well as w.
			chmodSync(dir, 0o200)
			expect(isInstallTargetWritable(join(dir, "kimchi"))).toBe(false)
		},
	)

	it.skipIf(process.platform === "win32" || (process.getuid?.() ?? 0) === 0)(
		"reports a missing target directory under a read-only ancestor as not writable",
		() => {
			// The walk passes through the missing levels and lets the nearest existing
			// ancestor decide — here the read-only one.
			chmodSync(dir, 0o555)
			expect(isInstallTargetWritable(join(dir, "made", "up", "kimchi"))).toBe(false)
		},
	)

	it("names the target path and reason in the error", () => {
		const err = new InstallTargetNotWritableError("/usr/local/bin/kimchi")
		expect(err.name).toBe("InstallTargetNotWritableError")
		expect(err.message).toContain("/usr/local/bin/kimchi")
		expect(err.message).toContain("read-only")
	})
})

describe.skipIf(process.platform === "win32")("refreshBridge", () => {
	let root: string
	let share: string
	let prefix: string

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "kimchi-bridge-refresh-"))
		share = join(root, "share")
		prefix = join(root, "prefix")
		mkdirSync(join(share, "bridge"), { recursive: true })
		mkdirSync(join(prefix, "installed"), { recursive: true })
		writeFileSync(join(share, "bridge", "VERSION"), "v0.2.0\n")
		writeFileSync(
			join(share, "bridge", "install.sh"),
			`printf '%s %s\\n' "$*" "$KIMCHI_BIN" >> "${join(root, "calls")}"\n[ "$2" != claude ] || exit 1\n`,
		)
	})

	afterEach(() => rmSync(root, { recursive: true, force: true }))

	it("runs the bundled installer for each added client when the code is newer, one after another", async () => {
		writeFileSync(join(prefix, "installed", "claude"), "kimchi-work-0123456789ab\n")
		writeFileSync(join(prefix, "installed", "codex"), "kimchi-work-0123456789ab\n")
		writeFileSync(join(prefix, "installed", "code"), "v0.1.0\n")
		expect(refreshBridge(share, "/opt/kimchi", prefix)).toEqual(["claude", "codex"])
		await vi.waitFor(() =>
			expect(readFileSync(join(root, "calls"), "utf8")).toBe("update claude /opt/kimchi\nupdate codex /opt/kimchi\n"),
		)
	})

	it("leaves current, never-added and Windows installs alone", () => {
		expect(refreshBridge(share, "/opt/kimchi", prefix)).toEqual([])
		writeFileSync(join(prefix, "installed", "codex"), "kimchi-work-0123456789ab\n")
		writeFileSync(join(prefix, "installed", "code"), "v0.2.0\n")
		symlinkSync(join(share, "bridge", "VERSION"), join(prefix, "runtime"))
		expect(refreshBridge(share, "/opt/kimchi", prefix)).toEqual([])
		rmSync(join(share, "bridge"), { recursive: true })
		writeFileSync(join(prefix, "installed", "code"), "v0.1.0\n")
		expect(refreshBridge(share, "/opt/kimchi", prefix)).toEqual([])
		expect(existsSync(join(root, "calls"))).toBe(false)
	})

	it("relinks current plugins whose runtime is gone, as after a Homebrew upgrade", async () => {
		writeFileSync(join(prefix, "installed", "codex"), "kimchi-work-0123456789ab\n")
		writeFileSync(join(prefix, "installed", "code"), "v0.2.0\n")
		symlinkSync(join(root, "Cellar", "kimchi", "1.0.0", "bin", "kimchi"), join(prefix, "runtime"))
		expect(refreshBridge(share, "/opt/kimchi", prefix)).toEqual(["codex"])
		await vi.waitFor(() => expect(readFileSync(join(root, "calls"), "utf8")).toBe("update codex /opt/kimchi\n"))
	})

	it("streams the installer child's output to refresh.log", async () => {
		writeFileSync(join(prefix, "installed", "codex"), "kimchi-work-0123456789ab\n")
		writeFileSync(join(prefix, "installed", "code"), "v0.1.0\n")
		writeFileSync(join(share, "bridge", "install.sh"), "echo log-marker-from-child\n")
		expect(refreshBridge(share, "/opt/kimchi", prefix)).toEqual(["codex"])
		await vi.waitFor(() => {
			expect(readFileSync(join(prefix, "refresh.log"), "utf8")).toContain("log-marker-from-child")
		})
	})

	it("notifies first-contact users once (and only once) when a bridge ships without receipts", async () => {
		const info = vi.spyOn(console, "log").mockImplementation(() => {})
		try {
			await reportBridgeRefresh(share, [], prefix)
			expect(info).toHaveBeenCalledWith(expect.stringContaining("kimchi bridge setup"))
			expect(existsSync(join(prefix, ".bridge-notice-shown"))).toBe(true)
			info.mockClear()
			await reportBridgeRefresh(share, [], prefix)
			expect(info).not.toHaveBeenCalled()
		} finally {
			info.mockRestore()
		}
	})

	it("returns as soon as the installed/code marker reaches the bundled version", async () => {
		const info = vi.spyOn(console, "log").mockImplementation(() => {})
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			writeFileSync(join(prefix, "installed", "codex"), "kimchi-work-0123456789ab\n")
			writeFileSync(join(prefix, "installed", "code"), "v0.1.0\n")
			const pending = reportBridgeRefresh(share, ["codex"], prefix, 5_000)
			// The detached installer writes the marker last; simulate it landing.
			await new Promise((resolve) => setTimeout(resolve, 700))
			writeFileSync(join(prefix, "installed", "code"), "v0.2.0\n")
			await pending
			expect(info).toHaveBeenCalledWith(expect.stringContaining("updating work reporting for: codex"))
			expect(error).not.toHaveBeenCalled()
		} finally {
			info.mockRestore()
			error.mockRestore()
		}
	})

	it("warns (without throwing) when the marker stays stale after a refresh", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			writeFileSync(join(prefix, "installed", "codex"), "kimchi-work-0123456789ab\n")
			writeFileSync(join(prefix, "installed", "code"), "v0.1.0\n")
			await reportBridgeRefresh(share, ["codex"], prefix, 400)
			expect(error).toHaveBeenCalledWith(expect.stringContaining("did not complete"))
		} finally {
			error.mockRestore()
		}
	})
})

describe("pre-swap binary checks run mid-session", () => {
	let dir: string

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "kimchi-smoke-test-"))
	})

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true })
	})

	function script(name: string, body: string): string {
		const path = join(dir, name)
		writeFileSync(path, `#!/bin/sh\n${body}\n`)
		chmodSync(path, 0o755)
		return path
	}

	it("smokeTestBinary resolves when the binary exits 0", async () => {
		await expect(smokeTestBinary(script("ok", "exit 0"))).resolves.toBeUndefined()
	})

	it("smokeTestBinary runs --version and then the parser self-check", async () => {
		const log = join(dir, "smoke.log")
		await smokeTestBinary(script("logged", `echo "$@" >> "${log}"`))
		expect(readFileSync(log, "utf-8")).toBe("--version\nversion --self-check\n")
	})

	it("smokeTestBinary rejects a binary whose parser self-check fails", async () => {
		const binary = script(
			"broken-parser",
			'if [ "$1" = version ]; then echo "Kimchi could not load the bash parser" >&2; exit 1; fi',
		)
		await expect(smokeTestBinary(binary)).rejects.toThrow(
			"new binary failed the self-check: Kimchi could not load the bash parser",
		)
	})

	// An older release prints its version and ignores --self-check, so a
	// downgrade still installs.
	it("smokeTestBinary accepts an older binary that ignores the self-check flag", async () => {
		await expect(smokeTestBinary(script("older", 'echo "kimchi 0.1.0"'))).resolves.toBeUndefined()
	})

	it("smokeTestBinary keeps the event loop running while the binary runs", async () => {
		let ticks = 0
		const timer = setInterval(() => {
			ticks++
		}, 5)
		await smokeTestBinary(script("slow", "sleep 0.2"))
		clearInterval(timer)
		expect(ticks).toBeGreaterThan(0)
	})

	it("macosCodesignReSign signs through codesign on macOS", async () => {
		const log = join(dir, "calls.log")
		script("codesign", `echo "$@" >> "${log}"`)
		const restore = stubDarwinWithPath(dir)
		try {
			await macosCodesignReSign("/tmp/kimchi-new")
		} finally {
			restore()
		}
		expect(readFileSync(log, "utf-8")).toBe("--remove-signature /tmp/kimchi-new\n--sign - --force /tmp/kimchi-new\n")
	})

	function stubDarwinWithPath(pathDir: string): () => void {
		const platform = process.platform
		const path = process.env.PATH
		Object.defineProperty(process, "platform", { value: "darwin" })
		process.env.PATH = `${pathDir}:${path}`
		return () => {
			Object.defineProperty(process, "platform", { value: platform })
			process.env.PATH = path
		}
	}

	it("smokeTestBinary rejects with the binary's output when it exits non-zero", async () => {
		await expect(smokeTestBinary(script("bad", "echo corrupt >&2; exit 3"))).rejects.toThrow("corrupt")
	})

	it("smokeTestBinary rejects instead of hanging when the binary never exits", async () => {
		await expect(smokeTestBinary(script("hang", "exec sleep 30"), 100)).rejects.toThrow("did not exit")
	})

	it("smokeTestBinary rejects when the binary cannot be started", async () => {
		await expect(smokeTestBinary(join(dir, "missing"))).rejects.toThrow("smoke test")
	})

	it("macosCodesignReSign rejects with codesign's error when signing fails", async () => {
		script("codesign", 'case "$1" in --remove-signature) exit 0;; esac; echo "bad identity" >&2; exit 1')
		const restore = stubDarwinWithPath(dir)
		try {
			await expect(macosCodesignReSign("/tmp/kimchi-new")).rejects.toThrow("bad identity")
		} finally {
			restore()
		}
	})
})
