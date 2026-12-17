import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { formatRsyncFailure, RsyncError } from "./rsync-runner.js"

// Mock runRsync so tests never invoke rsync. formatRsyncFailure is kept real
// so we can assert the exact error string the helper produces.
vi.mock("./rsync-runner.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./rsync-runner.js")>()
	return {
		...actual,
		runRsync: vi.fn(),
	}
})

const MOCK_CONFIG_DIR = mkdtempSync(join(tmpdir(), "kimchi-harness-config-test-"))

// Mock the config dir so getAgentConfigDir returns a fixed path.
vi.mock("../../../config.js", () => ({
	getAgentConfigDir: () => MOCK_CONFIG_DIR,
}))

import { SANDBOX_USER } from "./constants.js"
// Import after mocks are registered so the mocked modules are wired in.
import { HARNESS_CONFIG_ALLOWLIST, provisionHarnessConfig, REMOTE_HARNESS_CONFIG_DIR } from "./harness-config.js"
import { runRsync } from "./rsync-runner.js"

const mockedRunRsync = vi.mocked(runRsync)
const SETTINGS_PATH = join(MOCK_CONFIG_DIR, "settings.json")
const LOCAL_PACKAGE_WARNING =
	"Local packages are not available in a remote workspace and were not copied: /Users/me/my-package, ./relative-package, file:/tmp/file-package."

function baseArgs(overrides: Partial<{ remoteHost: string; signal: AbortSignal }> = {}) {
	return {
		remoteHost: "session-host.example.com",
		credentials: { token: "sso-token", organizationId: "org-picked" },
		...overrides,
	}
}

function directRsyncArgs(signal?: AbortSignal) {
	return {
		localPath: `${MOCK_CONFIG_DIR}/`,
		remotePath: REMOTE_HARNESS_CONFIG_DIR,
		isSourceDirectory: true,
		remoteHost: "session-host.example.com",
		remoteUser: SANDBOX_USER,
		credentials: { token: "sso-token", organizationId: "org-picked" },
		filesFrom: [...HARNESS_CONFIG_ALLOWLIST],
		deleteExtraneous: false,
		signal,
	}
}

function writeSettings(contents: string): void {
	writeFileSync(SETTINGS_PATH, contents)
}

beforeEach(() => {
	rmSync(MOCK_CONFIG_DIR, { recursive: true, force: true })
	mkdirSync(MOCK_CONFIG_DIR, { recursive: true })
	mockedRunRsync.mockReset().mockResolvedValue({ fileCount: 0, totalBytes: 0, durationMs: 0 })
})

afterAll(() => {
	rmSync(MOCK_CONFIG_DIR, { recursive: true, force: true })
})

describe("provisionHarnessConfig", () => {
	it("uses the unchanged rsync arguments when settings.json is absent", async () => {
		const signal = new AbortController().signal

		await expect(provisionHarnessConfig(baseArgs({ signal }))).resolves.toEqual({ ok: true })

		expect(mockedRunRsync).toHaveBeenCalledTimes(1)
		expect(mockedRunRsync).toHaveBeenCalledWith(directRsyncArgs(signal))
	})

	it("uses the unchanged rsync path when no packages need removing", async () => {
		const original = `{\n  "theme": "dark",\n  "packages": [\n    "npm:pkg@1.2.3",\n    "git:https://example.test/repo.git",\n    { "source": "https://example.test/repo.git", "autoload": false }\n  ]\n}\n`
		writeSettings(original)

		await expect(provisionHarnessConfig(baseArgs())).resolves.toEqual({ ok: true })

		expect(mockedRunRsync).toHaveBeenCalledOnce()
		expect(mockedRunRsync).toHaveBeenCalledWith(directRsyncArgs())
		expect(readFileSync(SETTINGS_PATH, "utf8")).toBe(original)
	})

	it.each([
		["malformed JSON", "{not json"],
		["a non-object root", `["/Users/me/my-package"]`],
		["a non-array packages setting", `{"packages":"/Users/me/my-package"}`],
	])("preserves today's transfer for %s", async (_label, original) => {
		writeSettings(original)

		await expect(provisionHarnessConfig(baseArgs())).resolves.toEqual({ ok: true })

		expect(mockedRunRsync).toHaveBeenCalledOnce()
		expect(mockedRunRsync).toHaveBeenCalledWith(directRsyncArgs())
		expect(readFileSync(SETTINGS_PATH, "utf8")).toBe(original)
	})

	it("filters BOM-prefixed settings accepted by the settings reader", async () => {
		const original =
			'\uFEFF{"theme":"dark","packages":["/Users/me/my-package","npm:@kimchi-dev/kimchictl@2.1.0","npm:allowed"]}'
		writeSettings(original)
		let transferred: unknown
		mockedRunRsync.mockImplementation(async (args) => {
			if (!args.isSourceDirectory) transferred = JSON.parse(readFileSync(args.localPath, "utf8"))
			return { fileCount: 1, totalBytes: 1, durationMs: 1 }
		})

		await expect(provisionHarnessConfig(baseArgs())).resolves.toEqual({
			ok: true,
			warning: "Local packages are not available in a remote workspace and were not copied: /Users/me/my-package.",
		})

		expect(transferred).toEqual({ theme: "dark", packages: ["npm:allowed"] })
		expect(mockedRunRsync).toHaveBeenCalledTimes(2)
		expect(readFileSync(SETTINGS_PATH, "utf8")).toBe(original)
	})

	it("filters string and object local paths plus kimchictl, preserving everything else", async () => {
		const original = `{\n  "theme": "dark",\n  "packages": [\n    "/Users/me/my-package",\n    "npm:@scope/allowed@1.2.3",\n    { "source": "./relative-package", "autoload": false, "skills": ["skills/local"] },\n    "npm:@kimchi-dev/kimchictl@^1.0.0",\n    "git:https://example.test/repo.git",\n    { "source": "npm:other-package" },\n    "file:/tmp/file-package",\n    "npm:@kimchi-dev/kimchictl"\n  ],\n  "extensions": ["/Users/me/keep-this-extension"]\n}\n`
		writeSettings(original)
		let stagedSettingsPath: string | undefined
		let transferred: unknown
		mockedRunRsync.mockImplementation(async (args) => {
			if (!args.isSourceDirectory) {
				stagedSettingsPath = args.localPath
				transferred = JSON.parse(readFileSync(args.localPath, "utf8"))
			}
			return { fileCount: 1, totalBytes: 1, durationMs: 1 }
		})

		const result = await provisionHarnessConfig(baseArgs())

		expect(result).toEqual({ ok: true, warning: LOCAL_PACKAGE_WARNING })
		expect(mockedRunRsync).toHaveBeenCalledTimes(2)
		expect(mockedRunRsync).toHaveBeenNthCalledWith(1, {
			...directRsyncArgs(),
			filesFrom: HARNESS_CONFIG_ALLOWLIST.filter((entry) => entry !== "settings.json"),
		})
		expect(mockedRunRsync).toHaveBeenNthCalledWith(2, {
			...directRsyncArgs(),
			localPath: stagedSettingsPath,
			isSourceDirectory: false,
			filesFrom: undefined,
		})
		expect(transferred).toEqual({
			theme: "dark",
			packages: ["npm:@scope/allowed@1.2.3", "git:https://example.test/repo.git", { source: "npm:other-package" }],
			extensions: ["/Users/me/keep-this-extension"],
		})
		expect(stagedSettingsPath).toBeDefined()
		expect(existsSync(stagedSettingsPath ?? "")).toBe(false)
		expect(readFileSync(SETTINGS_PATH, "utf8")).toBe(original)
	})

	it("silently filters versioned and unversioned kimchictl without returning a warning", async () => {
		writeSettings(
			JSON.stringify({
				packages: ["npm:@kimchi-dev/kimchictl", { source: "npm:@kimchi-dev/kimchictl@2.1.0", autoload: true }],
			}),
		)
		let transferred: unknown
		mockedRunRsync.mockImplementation(async (args) => {
			if (!args.isSourceDirectory) transferred = JSON.parse(readFileSync(args.localPath, "utf8"))
			return { fileCount: 1, totalBytes: 1, durationMs: 1 }
		})

		await expect(provisionHarnessConfig(baseArgs())).resolves.toEqual({ ok: true })

		expect(transferred).toEqual({ packages: [] })
		expect(mockedRunRsync).toHaveBeenCalledTimes(2)
	})

	it("cleans up staged settings when rsync fails", async () => {
		writeSettings(JSON.stringify({ packages: ["/Users/me/my-package"] }))
		let stagedSettingsPath: string | undefined
		const err = new RsyncError(23, "rsync: link_stat failed")
		mockedRunRsync.mockImplementation(async (args) => {
			if (!args.isSourceDirectory) {
				stagedSettingsPath = args.localPath
				throw err
			}
			return { fileCount: 1, totalBytes: 1, durationMs: 1 }
		})

		const result = await provisionHarnessConfig(baseArgs())

		expect(result.ok).toBe(false)
		expect(result.error).toBe(formatRsyncFailure(err))
		expect(result.error).toContain("rsync exited with code 23")
		expect(stagedSettingsPath).toBeDefined()
		expect(existsSync(stagedSettingsPath ?? "")).toBe(false)
	})

	it("returns { ok: false, error } on rsync failure without throwing", async () => {
		const err = new RsyncError(23, "rsync: link_stat failed")
		mockedRunRsync.mockRejectedValueOnce(err)

		const result = await provisionHarnessConfig(baseArgs())

		expect(result.ok).toBe(false)
		expect(result.error).toBe(formatRsyncFailure(err))
		expect(result.error).toContain("rsync exited with code 23")
	})

	it("re-throws when the signal is already aborted", async () => {
		const err = new RsyncError(143, "")
		mockedRunRsync.mockRejectedValueOnce(err)
		const controller = new AbortController()
		controller.abort()

		await expect(provisionHarnessConfig(baseArgs({ signal: controller.signal }))).rejects.toBe(err)
	})
})

describe("HARNESS_CONFIG_ALLOWLIST", () => {
	it("contains exactly the synced harness config entries", () => {
		// Directory entries must keep their trailing slash: in --files-from
		// mode a bare `themes` syncs as an empty dir (still exit 0) on both
		// GNU rsync and macOS openrsync.
		expect([...HARNESS_CONFIG_ALLOWLIST]).toEqual(["settings.json", "keybindings.json", "themes/", "models.json"])
	})
})
