import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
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

// Mock the config dir so getAgentConfigDir returns a fixed path.
const MOCK_CONFIG_DIR = "/home/test/.config/kimchi/harness"
let configDirOverride: string | undefined
vi.mock("../../../config.js", () => ({
	getAgentConfigDir: () => configDirOverride ?? MOCK_CONFIG_DIR,
}))

import { SANDBOX_USER } from "./constants.js"
// Import after mocks are registered so the mocked modules are wired in.
import { HARNESS_CONFIG_ALLOWLIST, provisionHarnessConfig, REMOTE_HARNESS_CONFIG_DIR } from "./harness-config.js"
import { runRsync } from "./rsync-runner.js"

const mockedRunRsync = vi.mocked(runRsync)

function baseArgs(overrides: Partial<{ remoteHost: string; signal: AbortSignal }> = {}) {
	return {
		remoteHost: "session-host.example.com",
		credentials: { token: "sso-token", organizationId: "org-picked" },
		...overrides,
	}
}

describe("provisionHarnessConfig", () => {
	it("calls runRsync with the correct options", async () => {
		mockedRunRsync.mockResolvedValueOnce({ fileCount: 0, totalBytes: 0, durationMs: 0 })
		const signal = new AbortController().signal

		await provisionHarnessConfig(baseArgs({ signal }))

		expect(mockedRunRsync).toHaveBeenCalledTimes(1)
		expect(mockedRunRsync).toHaveBeenCalledWith({
			localPath: `${MOCK_CONFIG_DIR}/`,
			remotePath: REMOTE_HARNESS_CONFIG_DIR,
			isSourceDirectory: true,
			remoteHost: "session-host.example.com",
			remoteUser: SANDBOX_USER,
			credentials: { token: "sso-token", organizationId: "org-picked" },
			filesFrom: [...HARNESS_CONFIG_ALLOWLIST],
			deleteExtraneous: false,
			signal,
		})
	})

	it("returns { ok: true } on success", async () => {
		mockedRunRsync.mockResolvedValueOnce({ fileCount: 3, totalBytes: 1024, durationMs: 50 })
		const result = await provisionHarnessConfig(baseArgs())
		expect(result).toEqual({ ok: true, omittedLocalPackages: [] })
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

describe("provisionHarnessConfig local package filtering", () => {
	const dirs: string[] = []

	function makeConfigDir(files: Record<string, string>): string {
		const dir = mkdtempSync(join(tmpdir(), "harness-config-test-"))
		dirs.push(dir)
		for (const [name, content] of Object.entries(files)) {
			mkdirSync(join(dir, name, ".."), { recursive: true })
			writeFileSync(join(dir, name), content)
		}
		configDirOverride = dir
		return dir
	}

	afterEach(() => {
		configDirOverride = undefined
		for (const dir of dirs.splice(0)) {
			chmodSafe(join(dir, "models.json"))
			rmSync(dir, { recursive: true, force: true })
		}
		mockedRunRsync.mockReset()
	})

	function chmodSafe(path: string) {
		try {
			chmodSync(path, 0o644)
		} catch {
			// file may not exist
		}
	}

	interface Staged {
		localPath: string
		settings: unknown
		files: string[]
	}

	function captureStaged(staged: Staged[]) {
		mockedRunRsync.mockImplementationOnce(async (opts) => {
			const settingsPath = join(opts.localPath, "settings.json")
			staged.push({
				localPath: opts.localPath,
				settings: JSON.parse(readFileSync(settingsPath, "utf-8")),
				files: ["settings.json", "keybindings.json", "models.json", "themes/dark.json"].filter((f) =>
					existsSync(join(opts.localPath, f)),
				),
			})
			return { fileCount: 0, totalBytes: 0, durationMs: 0 }
		})
	}

	const MIXED = `{
		// user comment
		"theme": "dark",
		"extensions": ["./local-ext"],
		"packages": [
			"npm:keep",
			"./local-package",
			{ "source": "git:keep-too", "skills": ["a"] },
			"/Users/me/other"
		]
	}
`

	it("stages sanitized settings for a mixed JSONC file and reports omitted sources in order", async () => {
		const dir = makeConfigDir({
			"settings.json": MIXED,
			"keybindings.json": "{}",
			"models.json": "{}",
			"themes/dark.json": "{}",
		})
		const staged: Staged[] = []
		captureStaged(staged)

		const result = await provisionHarnessConfig(baseArgs())

		expect(result).toEqual({ ok: true, omittedLocalPackages: ["./local-package", "/Users/me/other"] })
		expect(staged).toHaveLength(1)
		expect(staged[0].localPath).not.toBe(`${dir}/`)
		expect(staged[0].localPath.endsWith("/")).toBe(true)
		expect(staged[0].settings).toEqual({
			theme: "dark",
			extensions: ["./local-ext"],
			packages: ["npm:keep", { source: "git:keep-too", skills: ["a"] }],
		})
		expect(staged[0].files).toEqual(["settings.json", "keybindings.json", "models.json", "themes/dark.json"])
	})

	it("leaves the local settings file unchanged", async () => {
		const dir = makeConfigDir({ "settings.json": MIXED })
		captureStaged([])
		await provisionHarnessConfig(baseArgs())
		expect(readFileSync(join(dir, "settings.json"), "utf-8")).toBe(MIXED)
	})

	it("keeps rsync arguments other than the source path", async () => {
		makeConfigDir({ "settings.json": '{"packages":["./x"]}' })
		const signal = new AbortController().signal
		mockedRunRsync.mockResolvedValueOnce({ fileCount: 0, totalBytes: 0, durationMs: 0 })
		await provisionHarnessConfig(baseArgs({ signal }))
		expect(mockedRunRsync).toHaveBeenCalledWith({
			localPath: expect.any(String),
			remotePath: REMOTE_HARNESS_CONFIG_DIR,
			isSourceDirectory: true,
			remoteHost: "session-host.example.com",
			remoteUser: SANDBOX_USER,
			credentials: { token: "sso-token", organizationId: "org-picked" },
			filesFrom: [...HARNESS_CONFIG_ALLOWLIST],
			deleteExtraneous: false,
			signal,
		})
	})

	it("removes the temporary source after success", async () => {
		makeConfigDir({ "settings.json": '{"packages":["./x"]}' })
		const staged: Staged[] = []
		captureStaged(staged)
		await provisionHarnessConfig(baseArgs())
		expect(existsSync(staged[0].localPath)).toBe(false)
	})

	it("removes the temporary source after rsync failure and keeps the error mapping", async () => {
		makeConfigDir({ "settings.json": '{"packages":["./x"]}' })
		const err = new RsyncError(23, "boom")
		mockedRunRsync.mockRejectedValueOnce(err)
		const result = await provisionHarnessConfig(baseArgs())
		expect(result).toEqual({ ok: false, error: formatRsyncFailure(err) })
		const used = mockedRunRsync.mock.calls[0][0].localPath
		expect(used).not.toBe(`${configDirOverride}/`)
		expect(existsSync(used)).toBe(false)
	})

	it("removes the temporary source and rethrows on abort", async () => {
		makeConfigDir({ "settings.json": '{"packages":["./x"]}' })
		const err = new RsyncError(143, "")
		mockedRunRsync.mockRejectedValueOnce(err)
		const controller = new AbortController()
		controller.abort()
		await expect(provisionHarnessConfig(baseArgs({ signal: controller.signal }))).rejects.toBe(err)
		expect(existsSync(mockedRunRsync.mock.calls[0][0].localPath)).toBe(false)
	})

	it("stages the copy when only kimchictl is removed and reports no omissions", async () => {
		makeConfigDir({ "settings.json": '{"packages":["npm:@kimchi-dev/kimchictl@0.0.30","npm:other"]}' })
		const staged: Staged[] = []
		captureStaged(staged)
		const result = await provisionHarnessConfig(baseArgs())
		expect(staged[0].settings).toEqual({ packages: ["npm:other"] })
		expect(result).toEqual({ ok: true, omittedLocalPackages: [] })
	})

	it("removes kimchictl and local packages together and reports only the local one", async () => {
		makeConfigDir({ "settings.json": '{"packages":["npm:@kimchi-dev/kimchictl","./mine","npm:other"]}' })
		const staged: Staged[] = []
		captureStaged(staged)
		const result = await provisionHarnessConfig(baseArgs())
		expect(staged[0].settings).toEqual({ packages: ["npm:other"] })
		expect(result).toEqual({ ok: true, omittedLocalPackages: ["./mine"] })
	})

	it.each([
		["missing settings", undefined],
		["malformed settings", "{ not json"],
		["no packages", '{"theme":"dark"}'],
		["only non-local packages", '{"packages":["npm:a","git:b",{"source":"github:c/d"}]}'],
		["invalid packages shape", '{"packages":"./local"}'],
		["local paths in unrelated settings", '{"extensions":["./e"],"skills":["/s"],"packages":[]}'],
	])("uses the original config dir for %s", async (_name, settings) => {
		const dir = makeConfigDir(settings === undefined ? { "keybindings.json": "{}" } : { "settings.json": settings })
		mockedRunRsync.mockResolvedValueOnce({ fileCount: 0, totalBytes: 0, durationMs: 0 })
		const result = await provisionHarnessConfig(baseArgs())
		expect(mockedRunRsync.mock.calls[0][0].localPath).toBe(`${dir}/`)
		expect(result).toEqual({ ok: true, omittedLocalPackages: [] })
	})

	it("fails the config sync without running rsync when staging fails", async () => {
		const dir = makeConfigDir({ "settings.json": '{"packages":["./x"]}', "models.json": "{}" })
		chmodSync(join(dir, "models.json"), 0o000)
		const result = await provisionHarnessConfig(baseArgs())
		expect(result).toEqual({ ok: false, error: expect.any(String) })
		expect(mockedRunRsync).not.toHaveBeenCalled()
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
