import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CanaryReleaseInfo, GitHubClient, ReleaseInfo, Repo } from "./github.js"
import { backupDir } from "./paths.js"
import { saveRepoState } from "./state.js"

const mocks = vi.hoisted(() => ({
	extractArchive: vi.fn(),
	verifyChecksum: vi.fn(),
	fetchChecksum: vi.fn(),
	downloadArchive: vi.fn(),
	atomicInstall: vi.fn(),
	copySupportingFiles: vi.fn(),
	macosCodesignReSign: vi.fn(),
	refreshBridge: vi.fn<() => string[]>(() => []),
	reportBridgeRefresh: vi.fn().mockResolvedValue(undefined),
	smokeTestBinary: vi.fn(),
	rmSync: null as ((path: string, options: { recursive?: boolean; force?: boolean }) => void) | null,
}))

vi.mock("./extract.js", () => ({
	extractArchive: mocks.extractArchive,
	verifyChecksum: mocks.verifyChecksum,
}))

vi.mock("./install.js", () => ({
	atomicInstall: mocks.atomicInstall,
	copySupportingFiles: mocks.copySupportingFiles,
	macosCodesignReSign: mocks.macosCodesignReSign,
	refreshBridge: mocks.refreshBridge,
	reportBridgeRefresh: mocks.reportBridgeRefresh,
	smokeTestBinary: mocks.smokeTestBinary,
}))

// Wraps only rmSync so tests can arm a failure for the legacy-backups cleanup
// (same pattern as install.test.ts). The armed handler is a guard, not a
// replacement: it throws to simulate a removal failure, and the wrapper then
// falls through to the real fs so unrelated deletions (temp dirs) still happen.
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>()
	return {
		...actual,
		rmSync: (path: string, options: { recursive?: boolean; force?: boolean }) => {
			if (mocks.rmSync) {
				mocks.rmSync(path, options)
			}
			return actual.rmSync(path, options)
		},
	}
})

const { checkForUpdate, parseCanarySha7, applyUpdate, isRestartPending, readInstalledVersion } = await import(
	"./workflow.js"
)

const REPO: Repo = { owner: "castai", name: "kimchi-dev", binary: "kimchi" }

function fakeClient(release: ReleaseInfo): GitHubClient {
	return {
		latestRelease: async () => release,
		releaseByTag: async () => release,
	} as unknown as GitHubClient
}

function fakeCanaryClient(release: CanaryReleaseInfo): GitHubClient {
	return {
		canaryRelease: async () => release,
	} as unknown as GitHubClient
}

describe("checkForUpdate version comparison", () => {
	let tmp: string
	let prevHome: string | undefined
	let prevXdg: string | undefined

	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "kimchi-workflow-test-"))
		prevHome = process.env.HOME
		prevXdg = process.env.XDG_CACHE_HOME
		process.env.XDG_CACHE_HOME = tmp
	})

	afterEach(() => {
		if (prevHome === undefined) delete process.env.HOME
		else process.env.HOME = prevHome
		if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME
		else process.env.XDG_CACHE_HOME = prevXdg
		rmSync(tmp, { recursive: true, force: true })
	})

	it("does not flag a v-prefixed older tag as an update", async () => {
		const client = fakeClient({ tagName: "v0.0.23", htmlUrl: "https://example/release" })
		const result = await checkForUpdate({ repo: REPO, currentVersion: "0.1.0", skipCache: true, client })
		expect(result.hasUpdate).toBe(false)
		// display string keeps the "v" — only the comparison should be normalized
		expect(result.latestVersion).toBe("v0.0.23")
	})

	it("flags a v-prefixed newer tag as an update", async () => {
		const client = fakeClient({ tagName: "v0.2.0", htmlUrl: "https://example/release" })
		const result = await checkForUpdate({ repo: REPO, currentVersion: "0.1.0", skipCache: true, client })
		expect(result.hasUpdate).toBe(true)
	})

	it("still works for an unprefixed newer tag", async () => {
		const client = fakeClient({ tagName: "0.2.0", htmlUrl: "https://example/release" })
		const result = await checkForUpdate({ repo: REPO, currentVersion: "0.1.0", skipCache: true, client })
		expect(result.hasUpdate).toBe(true)
	})

	it("stable path returns the tag for downloads", async () => {
		const client = fakeClient({ tagName: "v0.2.0", htmlUrl: "https://example/release" })
		const result = await checkForUpdate({ repo: REPO, currentVersion: "0.1.0", skipCache: true, client })
		expect(result.tag).toBe("v0.2.0")
		expect(result.latestVersion).toBe("v0.2.0")
	})
})

describe("checkForUpdate explicit tag", () => {
	let tmp: string
	let prevHome: string | undefined
	let prevXdg: string | undefined

	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "kimchi-workflow-tag-test-"))
		prevHome = process.env.HOME
		prevXdg = process.env.XDG_CACHE_HOME
		process.env.XDG_CACHE_HOME = tmp
	})

	afterEach(() => {
		if (prevHome === undefined) delete process.env.HOME
		else process.env.HOME = prevHome
		if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME
		else process.env.XDG_CACHE_HOME = prevXdg
		rmSync(tmp, { recursive: true, force: true })
	})

	it("returns an update when the requested tag differs from currentVersion", async () => {
		const release = { tagName: "v0.0.24-rc.1", htmlUrl: "https://example/rc" }
		const releaseByTag = vi.fn().mockResolvedValue(release)
		const client = { releaseByTag } as unknown as GitHubClient
		const result = await checkForUpdate({
			repo: REPO,
			currentVersion: "0.0.23",
			tag: "v0.0.24-rc.1",
			client,
		})
		expect(releaseByTag).toHaveBeenCalledWith(REPO, "v0.0.24-rc.1")
		expect(result.hasUpdate).toBe(true)
		expect(result.latestVersion).toBe("v0.0.24-rc.1")
		expect(result.tag).toBe("v0.0.24-rc.1")
		expect(result.releaseUrl).toBe("https://example/rc")
		expect(result.cached).toBe(false)
	})

	it("returns no update when the requested tag matches currentVersion", async () => {
		const release = { tagName: "v0.0.24-rc.1", htmlUrl: "https://example/rc" }
		const releaseByTag = vi.fn().mockResolvedValue(release)
		const client = { releaseByTag } as unknown as GitHubClient
		const result = await checkForUpdate({
			repo: REPO,
			currentVersion: "v0.0.24-rc.1",
			tag: "v0.0.24-rc.1",
			client,
		})
		expect(result.hasUpdate).toBe(false)
		expect(result.latestVersion).toBe("v0.0.24-rc.1")
	})

	it("returns no update when the tag matches a bare (un-prefixed) currentVersion", async () => {
		// getVersion() reports "0.0.24" from package.json while the release
		// tag is "v0.0.24" — that mismatch must not trigger a reinstall.
		const release = { tagName: "v0.0.24", htmlUrl: "https://example/release" }
		const releaseByTag = vi.fn().mockResolvedValue(release)
		const client = { releaseByTag } as unknown as GitHubClient
		const result = await checkForUpdate({
			repo: REPO,
			currentVersion: "0.0.24",
			tag: "v0.0.24",
			client,
		})
		expect(result.hasUpdate).toBe(false)
		expect(result.latestVersion).toBe("v0.0.24")
	})

	it("propagates errors for a missing or unknown tag", async () => {
		const releaseByTag = vi.fn().mockRejectedValue(new Error("github API returned 404"))
		const client = { releaseByTag } as unknown as GitHubClient
		await expect(checkForUpdate({ repo: REPO, currentVersion: "0.0.23", tag: "v0.0.99", client })).rejects.toThrow(
			"github API returned 404",
		)
	})

	it("bypasses the cache when a tag is provided", async () => {
		// Seed the cache with a version that would otherwise be returned.
		saveRepoState(REPO.owner, REPO.name, {
			checked_at: new Date().toISOString(),
			latest_version: "v9.9.9",
			release_url: "https://example/cached",
		})
		const release = { tagName: "v0.0.24-rc.1", htmlUrl: "https://example/rc" }
		const releaseByTag = vi.fn().mockResolvedValue(release)
		const client = { releaseByTag } as unknown as GitHubClient
		const result = await checkForUpdate({
			repo: REPO,
			currentVersion: "0.0.23",
			tag: "v0.0.24-rc.1",
			client,
		})
		expect(releaseByTag).toHaveBeenCalledTimes(1)
		expect(result.latestVersion).toBe("v0.0.24-rc.1")
		expect(result.hasUpdate).toBe(true)
		expect(result.cached).toBe(false)
	})
})

describe("checkForUpdate canary path", () => {
	let tmp: string
	let prevHome: string | undefined
	let prevXdg: string | undefined

	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "kimchi-workflow-canary-test-"))
		prevHome = process.env.HOME
		prevXdg = process.env.XDG_CACHE_HOME
		process.env.XDG_CACHE_HOME = tmp
	})

	afterEach(() => {
		if (prevHome === undefined) delete process.env.HOME
		else process.env.HOME = prevHome
		if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME
		else process.env.XDG_CACHE_HOME = prevXdg
		rmSync(tmp, { recursive: true, force: true })
	})

	it("returns the canary tag for downloads and the version parsed from the title", async () => {
		const client = fakeCanaryClient({
			tagName: "canary",
			targetCommitish: "abc1234abc1234abc1234abc1234abc1234abc12",
			htmlUrl: "https://example/canary",
			name: "Canary 0.0.0-canary.20260509.abc1234",
		})
		const result = await checkForUpdate({ repo: REPO, currentVersion: "0.1.0", canary: true, client })
		expect(result.tag).toBe("canary")
		expect(result.latestVersion).toBe("0.0.0-canary.20260509.abc1234")
		expect(result.hasUpdate).toBe(true)
		expect(result.releaseUrl).toBe("https://example/canary")
		expect(result.cached).toBe(false)
	})

	it("falls back to the tag when the release title is missing", async () => {
		const client = fakeCanaryClient({
			tagName: "canary",
			targetCommitish: "abc1234abc1234abc1234abc1234abc1234abc12",
			htmlUrl: "",
			name: "",
		})
		const result = await checkForUpdate({ repo: REPO, currentVersion: "0.1.0", canary: true, client })
		expect(result.latestVersion).toBe("canary")
	})

	it("reports already-current when local SHA7 matches targetCommitish", async () => {
		const client = fakeCanaryClient({
			tagName: "canary",
			targetCommitish: "abc1234abc1234abc1234abc1234abc1234abc12",
			htmlUrl: "https://example/canary",
			name: "Canary 0.0.0-canary.20260509.abc1234",
		})
		const result = await checkForUpdate({
			repo: REPO,
			currentVersion: "0.0.0-canary.20260509.abc1234",
			canary: true,
			client,
		})
		expect(result.hasUpdate).toBe(false)
	})

	it("reports an update when local SHA7 differs from targetCommitish", async () => {
		const client = fakeCanaryClient({
			tagName: "canary",
			targetCommitish: "def5678def5678def5678def5678def5678def56",
			htmlUrl: "https://example/canary",
			name: "Canary 0.0.0-canary.20260509.def5678",
		})
		const result = await checkForUpdate({
			repo: REPO,
			currentVersion: "0.0.0-canary.20260508.abc1234",
			canary: true,
			client,
		})
		expect(result.hasUpdate).toBe(true)
	})

	it("treats date-only difference (same SHA) as already current", async () => {
		// Two canaries can land on the same UTC day; matching SHA wins
		// regardless of date stamp drift.
		const client = fakeCanaryClient({
			tagName: "canary",
			targetCommitish: "abc1234abc1234abc1234abc1234abc1234abc12",
			htmlUrl: "https://example/canary",
			name: "Canary 0.0.0-canary.20260510.abc1234",
		})
		const result = await checkForUpdate({
			repo: REPO,
			currentVersion: "0.0.0-canary.20260509.abc1234",
			canary: true,
			client,
		})
		expect(result.hasUpdate).toBe(false)
	})

	it("treats a non-hex targetCommitish (branch name) as update available", async () => {
		// gh release create --target "$GITHUB_SHA" guarantees a SHA today, but
		// targetCommitish is whatever was passed and could be a branch like
		// "master". Don't silently match the junk prefix.
		const client = fakeCanaryClient({
			tagName: "canary",
			targetCommitish: "master",
			htmlUrl: "https://example/canary",
			name: "Canary 0.0.0-canary.20260509.mastert",
		})
		const result = await checkForUpdate({
			repo: REPO,
			currentVersion: "0.0.0-canary.20260509.mastert",
			canary: true,
			client,
		})
		expect(result.hasUpdate).toBe(true)
	})

	it("treats a non-canary local as update available under --canary", async () => {
		const client = fakeCanaryClient({
			tagName: "canary",
			targetCommitish: "abc1234abc1234abc1234abc1234abc1234abc12",
			htmlUrl: "https://example/canary",
			name: "Canary 0.0.0-canary.20260509.abc1234",
		})
		const result = await checkForUpdate({ repo: REPO, currentVersion: "0.1.0", canary: true, client })
		expect(result.hasUpdate).toBe(true)
	})
})

describe("checkForUpdate: bare update from a canary install", () => {
	it("flags stable as an update when local is a canary build (0.0.0-* < any stable)", async () => {
		const client = fakeClient({ tagName: "v0.0.23", htmlUrl: "https://example/release" })
		const result = await checkForUpdate({
			repo: REPO,
			currentVersion: "0.0.0-canary.20260509.abc1234",
			skipCache: true,
			client,
		})
		expect(result.hasUpdate).toBe(true)
		expect(result.tag).toBe("v0.0.23")
	})
})

describe("parseCanarySha7", () => {
	it("extracts the SHA7 from a well-formed canary version", () => {
		expect(parseCanarySha7("0.0.0-canary.20260509.abc1234")).toBe("abc1234")
	})

	it("returns null for a stable version", () => {
		expect(parseCanarySha7("0.1.0")).toBeNull()
		expect(parseCanarySha7("v0.0.23")).toBeNull()
	})

	it("returns null for a malformed canary version", () => {
		// uppercase hex
		expect(parseCanarySha7("0.0.0-canary.20260509.ABC1234")).toBeNull()
		// SHA too short
		expect(parseCanarySha7("0.0.0-canary.20260509.abc123")).toBeNull()
		// SHA too long
		expect(parseCanarySha7("0.0.0-canary.20260509.abc12345")).toBeNull()
		// date wrong length
		expect(parseCanarySha7("0.0.0-canary.2026050.abc1234")).toBeNull()
		// trailing garbage
		expect(parseCanarySha7("0.0.0-canary.20260509.abc1234-dirty")).toBeNull()
		// empty / unrelated
		expect(parseCanarySha7("")).toBeNull()
		expect(parseCanarySha7("canary")).toBeNull()
	})
})

describe("applyUpdate share destination", () => {
	let extractRoot: string
	let fakePrefix: string
	let fakeBinPath: string
	let prevXdgData: string | undefined
	let prevPiPackageDir: string | undefined

	beforeEach(() => {
		mocks.extractArchive.mockReset()
		mocks.verifyChecksum.mockReset()
		mocks.fetchChecksum.mockReset()
		mocks.downloadArchive.mockReset()
		mocks.atomicInstall.mockReset()
		mocks.copySupportingFiles.mockReset()
		mocks.refreshBridge.mockReset()
		mocks.macosCodesignReSign.mockReset()
		mocks.smokeTestBinary.mockReset()

		// Create a fake install prefix (e.g. /usr/local or ~/.local).
		fakePrefix = mkdtempSync(join(tmpdir(), "kimchi-prefix-test-"))
		fakeBinPath = join(fakePrefix, "bin", "kimchi")
		mkdirSync(join(fakePrefix, "bin"), { recursive: true })
		writeFileSync(fakeBinPath, "")

		// Create extracted archive root.
		extractRoot = mkdtempSync(join(tmpdir(), "kimchi-extract-test-"))
		mkdirSync(join(extractRoot, "bin"), { recursive: true })
		mkdirSync(join(extractRoot, "share", "kimchi"), { recursive: true })
		writeFileSync(join(extractRoot, "bin", "kimchi"), "")
		writeFileSync(join(extractRoot, "share", "kimchi", "package.json"), "{}")

		mocks.extractArchive.mockResolvedValue(extractRoot)
		mocks.verifyChecksum.mockResolvedValue(undefined)
		mocks.fetchChecksum.mockResolvedValue("sha256:fff")
		mocks.downloadArchive.mockResolvedValue(undefined)
		mocks.atomicInstall.mockReturnValue({})
		mocks.copySupportingFiles.mockReturnValue(undefined)
		mocks.macosCodesignReSign.mockReturnValue(undefined)
		mocks.smokeTestBinary.mockReturnValue(undefined)

		// Isolate from host env so resolution is deterministic.
		prevXdgData = process.env.XDG_DATA_HOME
		delete process.env.XDG_DATA_HOME
		prevPiPackageDir = process.env.PI_PACKAGE_DIR
		delete process.env.PI_PACKAGE_DIR
	})

	afterEach(() => {
		if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME
		else process.env.XDG_DATA_HOME = prevXdgData
		if (prevPiPackageDir === undefined) delete process.env.PI_PACKAGE_DIR
		else process.env.PI_PACKAGE_DIR = prevPiPackageDir
		rmSync(extractRoot, { recursive: true, force: true })
		rmSync(fakePrefix, { recursive: true, force: true })
	})

	it("writes share files to the sibling share when it exists", async () => {
		// Create the sibling share directory with package.json so
		// resolveAuxiliaryFilesDir resolves to it.
		const siblingShare = join(fakePrefix, "share", "kimchi")
		mkdirSync(join(siblingShare, "bridge"), { recursive: true })
		writeFileSync(join(siblingShare, "package.json"), "{}")
		writeFileSync(join(siblingShare, "bridge", "dropped-by-the-new-release"), "")

		const client = {
			fetchChecksum: mocks.fetchChecksum,
			downloadArchive: mocks.downloadArchive,
		} as unknown as GitHubClient

		await applyUpdate({
			tag: "v0.0.24",
			executablePath: fakeBinPath,
			client,
		})

		expect(mocks.copySupportingFiles).toHaveBeenCalledWith(join(extractRoot, "share", "kimchi"), siblingShare, "kimchi")
		expect(mocks.refreshBridge).toHaveBeenCalledWith(siblingShare, fakeBinPath)
		expect(mocks.reportBridgeRefresh).toHaveBeenCalledWith(siblingShare, [])
		expect(existsSync(join(siblingShare, "bridge"))).toBe(false)
	})

	it("reports which clients the bridge refresh was dispatched for", async () => {
		mocks.refreshBridge.mockReturnValue(["claude", "codex"])
		const fakePrefix = mkdtempSync(join(tmpdir(), "kimchi-update-test-"))
		try {
			const siblingShare = join(fakePrefix, "share", "kimchi")
			mkdirSync(join(siblingShare, "bridge"), { recursive: true })
			writeFileSync(join(siblingShare, "package.json"), "{}")

			const client = {
				fetchChecksum: mocks.fetchChecksum,
				downloadArchive: mocks.downloadArchive,
			} as unknown as GitHubClient

			await applyUpdate({
				tag: "v0.0.24",
				executablePath: join(fakePrefix, "bin", "kimchi"),
				client,
			})

			expect(mocks.refreshBridge).toHaveBeenCalledTimes(1)
			expect(mocks.reportBridgeRefresh).toHaveBeenCalledWith(expect.any(String), ["claude", "codex"])
		} finally {
			rmSync(fakePrefix, { recursive: true, force: true })
		}
	})

	it("falls back to ~/.local/share/kimchi when the sibling share does not exist", async () => {
		const client = {
			fetchChecksum: mocks.fetchChecksum,
			downloadArchive: mocks.downloadArchive,
		} as unknown as GitHubClient

		await applyUpdate({
			tag: "v0.0.24",
			executablePath: fakeBinPath,
			client,
		})

		expect(mocks.copySupportingFiles).toHaveBeenCalledWith(
			join(extractRoot, "share", "kimchi"),
			expect.stringContaining(".local/share/kimchi"),
			"kimchi",
		)
	})

	it("uses kimchi.exe from Windows archives", async () => {
		const origPlatform = process.platform
		const origArch = process.arch
		Object.defineProperty(process, "platform", { value: "win32" })
		// Pin the arch too: the assertion below hard-codes amd64, which
		// otherwise fails on arm64 development machines.
		Object.defineProperty(process, "arch", { value: "x64" })
		try {
			const winBinPath = join(fakePrefix, "bin", "kimchi.exe")
			writeFileSync(join(extractRoot, "bin", "kimchi.exe"), "")
			const client = {
				fetchChecksum: mocks.fetchChecksum,
				downloadArchive: mocks.downloadArchive,
			} as unknown as GitHubClient

			await applyUpdate({
				repo: REPO,
				tag: "v0.0.24",
				executablePath: winBinPath,
				client,
			})

			const newBinaryPath = join(extractRoot, "bin", "kimchi.exe")
			expect(mocks.downloadArchive).toHaveBeenCalledWith(
				REPO,
				"v0.0.24",
				expect.stringMatching(/kimchi_windows_amd64\.zip$/),
			)
			expect(mocks.macosCodesignReSign).toHaveBeenCalledWith(newBinaryPath)
			expect(mocks.smokeTestBinary).toHaveBeenCalledWith(newBinaryPath)
			expect(mocks.atomicInstall).toHaveBeenCalledWith(newBinaryPath, winBinPath)
		} finally {
			Object.defineProperty(process, "platform", { value: origPlatform })
			Object.defineProperty(process, "arch", { value: origArch })
		}
	})
})

describe("applyUpdate removes the legacy pre-1.67 backups dir regardless of outcome", () => {
	let extractRoot: string
	let fakePrefix: string
	let fakeBinPath: string
	let cacheTmp: string
	let prevXdgCache: string | undefined
	let prevXdgData: string | undefined
	let prevPiPackageDir: string | undefined

	beforeEach(() => {
		mocks.extractArchive.mockReset()
		mocks.verifyChecksum.mockReset()
		mocks.fetchChecksum.mockReset()
		mocks.downloadArchive.mockReset()
		mocks.atomicInstall.mockReset()
		mocks.copySupportingFiles.mockReset()
		mocks.refreshBridge.mockReset()
		mocks.refreshBridge.mockReturnValue([])
		mocks.reportBridgeRefresh.mockReset()
		mocks.reportBridgeRefresh.mockResolvedValue(undefined)
		mocks.macosCodesignReSign.mockReset()
		mocks.smokeTestBinary.mockReset()
		mocks.rmSync = null

		extractRoot = mkdtempSync(join(tmpdir(), "kimchi-extract-backup-test-"))
		mkdirSync(join(extractRoot, "bin"), { recursive: true })
		mkdirSync(join(extractRoot, "share", "kimchi"), { recursive: true })
		writeFileSync(join(extractRoot, "bin", "kimchi"), "")
		writeFileSync(join(extractRoot, "share", "kimchi", "package.json"), "{}")
		mocks.extractArchive.mockResolvedValue(extractRoot)
		mocks.verifyChecksum.mockResolvedValue(undefined)
		mocks.fetchChecksum.mockResolvedValue("sha256:fff")
		mocks.downloadArchive.mockResolvedValue(undefined)
		mocks.atomicInstall.mockReturnValue({})
		mocks.copySupportingFiles.mockReturnValue(undefined)
		mocks.macosCodesignReSign.mockReturnValue(undefined)
		mocks.smokeTestBinary.mockReturnValue(undefined)

		fakePrefix = mkdtempSync(join(tmpdir(), "kimchi-prefix-backup-test-"))
		fakeBinPath = join(fakePrefix, "bin", "kimchi")
		mkdirSync(join(fakePrefix, "bin"), { recursive: true })
		writeFileSync(fakeBinPath, "")

		// Isolate the cache so backupDir() lands in a temp dir, never in the
		// real ~/.cache/kimchi; the share destination under a temp XDG_DATA_HOME.
		cacheTmp = mkdtempSync(join(tmpdir(), "kimchi-cache-backup-test-"))
		prevXdgCache = process.env.XDG_CACHE_HOME
		process.env.XDG_CACHE_HOME = cacheTmp
		prevXdgData = process.env.XDG_DATA_HOME
		process.env.XDG_DATA_HOME = join(fakePrefix, "data")
		prevPiPackageDir = process.env.PI_PACKAGE_DIR
		delete process.env.PI_PACKAGE_DIR
	})

	afterEach(() => {
		mocks.rmSync = null
		if (prevXdgCache === undefined) delete process.env.XDG_CACHE_HOME
		else process.env.XDG_CACHE_HOME = prevXdgCache
		if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME
		else process.env.XDG_DATA_HOME = prevXdgData
		if (prevPiPackageDir === undefined) delete process.env.PI_PACKAGE_DIR
		else process.env.PI_PACKAGE_DIR = prevPiPackageDir
		rmSync(cacheTmp, { recursive: true, force: true })
		rmSync(extractRoot, { recursive: true, force: true })
		rmSync(fakePrefix, { recursive: true, force: true })
	})

	function createLegacyBackups(): void {
		mkdirSync(backupDir(), { recursive: true })
		writeFileSync(join(backupDir(), "kimchi.1700000000000"), "old-binary")
		writeFileSync(join(backupDir(), "kimchi.1700000001000"), "older-binary")
	}

	function fakeChecksumClient(): GitHubClient {
		return {
			fetchChecksum: mocks.fetchChecksum,
			downloadArchive: mocks.downloadArchive,
		} as unknown as GitHubClient
	}

	it("removes the legacy backups dir even when the update fails", async () => {
		// Regression: pre-1.67 updaters backed the current binary up on every
		// install attempt and only cleaned the copies up on success, so an
		// update that failed on every launch filled the disk. A failing
		// attempt must still remove them.
		createLegacyBackups()
		mocks.fetchChecksum.mockRejectedValue(new Error("github API returned 403"))

		await expect(
			applyUpdate({ tag: "v0.0.24", executablePath: fakeBinPath, client: fakeChecksumClient() }),
		).rejects.toThrow("github API returned 403")
		expect(existsSync(backupDir())).toBe(false)
	})

	it("removes the legacy backups dir on a successful install", async () => {
		createLegacyBackups()

		await applyUpdate({ tag: "v0.0.24", executablePath: fakeBinPath, client: fakeChecksumClient() })

		expect(existsSync(backupDir())).toBe(false)
	})

	it("does not fail the update when the legacy backups dir cannot be removed", async () => {
		createLegacyBackups()
		mocks.rmSync = (path: string) => {
			if (path === backupDir()) throw new Error("EACCES: permission denied")
		}
		mocks.fetchChecksum.mockRejectedValue(new Error("github API returned 500"))

		// The update still fails with its own error — never the cleanup
		// error — and the untouched dir survives for a later attempt.
		await expect(
			applyUpdate({ tag: "v0.0.24", executablePath: fakeBinPath, client: fakeChecksumClient() }),
		).rejects.toThrow("github API returned 500")
		expect(existsSync(backupDir())).toBe(true)
	})
})

describe("isRestartPending", () => {
	it.each([
		["the installed release is newer", "1.28.0", "1.29.0", true],
		["the installed tag carries a v prefix", "1.28.0", "v1.29.0", true],
		["the running version matches", "1.29.0", "1.29.0", false],
		["the running version is newer", "1.30.0", "1.29.0", false],
		["a canary is installed under a stable session", "1.28.0", "0.0.0-canary.20260601.def5678", true],
		["the installed version cannot be read", "1.28.0", null, false],
		["the installed version is not semver", "1.28.0", "unknown", false],
	])("when %s", (_case, running, installed, want) => {
		expect(isRestartPending(running, installed)).toBe(want)
	})
})

describe("readInstalledVersion", () => {
	let dir: string
	let prevPackageDir: string | undefined

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "kimchi-installed-version-"))
		prevPackageDir = process.env.PI_PACKAGE_DIR
		process.env.PI_PACKAGE_DIR = dir
	})

	afterEach(() => {
		if (prevPackageDir === undefined) delete process.env.PI_PACKAGE_DIR
		else process.env.PI_PACKAGE_DIR = prevPackageDir
		rmSync(dir, { recursive: true, force: true })
	})

	it("re-reads the version from the installed files on every call", () => {
		writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.28.0" }))
		expect(readInstalledVersion()).toBe("1.28.0")
		writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.29.0" }))
		expect(readInstalledVersion()).toBe("1.29.0")
	})
})

describe("readInstalledVersion when the installed files are unusable", () => {
	let dir: string
	let prevPackageDir: string | undefined

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "kimchi-installed-version-"))
		prevPackageDir = process.env.PI_PACKAGE_DIR
		process.env.PI_PACKAGE_DIR = dir
	})

	afterEach(() => {
		if (prevPackageDir === undefined) delete process.env.PI_PACKAGE_DIR
		else process.env.PI_PACKAGE_DIR = prevPackageDir
		rmSync(dir, { recursive: true, force: true })
	})

	it("returns null when package.json is missing", () => {
		expect(readInstalledVersion()).toBeNull()
	})

	it("returns null when package.json is corrupt", () => {
		writeFileSync(join(dir, "package.json"), "{ not json")
		expect(readInstalledVersion()).toBeNull()
	})

	it("returns null when package.json has no version", () => {
		writeFileSync(join(dir, "package.json"), "{}")
		expect(readInstalledVersion()).toBeNull()
	})
})
