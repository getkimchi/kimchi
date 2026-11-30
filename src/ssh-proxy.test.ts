import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { findProxyHelper } from "./ssh-proxy.js"

vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }))

it("forwards a captured environment credential to proxy-helper without restoring it globally", async () => {
	vi.resetModules()
	vi.stubEnv("KIMCHI_API_KEY", "captured-environment-key")
	const exit = new Error("process exited")
	vi.spyOn(process, "exit").mockImplementation(() => {
		throw exit
	})
	vi.mocked(spawnSync).mockReturnValue({
		pid: 1,
		output: [],
		stdout: Buffer.alloc(0),
		stderr: Buffer.alloc(0),
		status: 0,
		signal: null,
	})
	try {
		const { captureApiKeyFromEnvironment } = await import("./config.js")
		captureApiKeyFromEnvironment()
		const { runProxy } = await import("./ssh-proxy.js")
		expect(() => runProxy("session-id", "/trusted/proxy-helper")).toThrow(exit)
		expect(spawnSync).toHaveBeenCalledWith(
			"/trusted/proxy-helper",
			["ssh-proxy", "session-id"],
			expect.objectContaining({
				env: expect.objectContaining({ KIMCHI_API_KEY: "captured-environment-key" }),
			}),
		)
		expect(process.env.KIMCHI_API_KEY).toBeUndefined()
	} finally {
		vi.unstubAllEnvs()
		vi.restoreAllMocks()
	}
})

describe("findProxyHelper", () => {
	let tmpBase: string

	beforeEach(() => {
		tmpBase = join(tmpdir(), `kimchi-proxy-helper-test-${process.pid}-${Date.now()}`)
		mkdirSync(tmpBase, { recursive: true })
	})

	afterEach(() => {
		rmSync(tmpBase, { recursive: true, force: true })
	})

	it("returns an explicit override without checking the filesystem", () => {
		expect(findProxyHelper("/custom/proxy-helper")).toBe("/custom/proxy-helper")
	})

	it("finds bundled proxy-helper.exe for Windows binary releases", () => {
		const shareDir = join(tmpBase, "share", "kimchi")
		const helper = join(shareDir, "bin", "proxy-helper.exe")
		mkdirSync(join(tmpBase, "bin"), { recursive: true })
		mkdirSync(join(shareDir, "bin"), { recursive: true })
		writeFileSync(join(shareDir, "package.json"), "{}")
		writeFileSync(helper, "")

		expect(
			findProxyHelper(undefined, {
				env: {},
				execPath: join(tmpBase, "bin", "kimchi.exe"),
				home: tmpBase,
				platform: "win32",
				pathDelimiter: ";",
				exists: existsSync,
			}),
		).toBe(helper)
	})

	it("finds bundled proxy-helper for POSIX binary releases", () => {
		const shareDir = join(tmpBase, "share", "kimchi")
		const helper = join(shareDir, "bin", "proxy-helper")
		mkdirSync(join(tmpBase, "bin"), { recursive: true })
		mkdirSync(join(shareDir, "bin"), { recursive: true })
		writeFileSync(join(shareDir, "package.json"), "{}")
		writeFileSync(helper, "")

		expect(
			findProxyHelper(undefined, {
				env: {},
				execPath: join(tmpBase, "bin", "kimchi"),
				home: tmpBase,
				platform: "linux",
				pathDelimiter: ":",
				exists: existsSync,
			}),
		).toBe(helper)
	})

	it("searches Windows PATH entries with semicolon delimiters", () => {
		const first = join(tmpBase, "first")
		const second = join(tmpBase, "second")
		const helper = join(second, "proxy-helper.exe")
		mkdirSync(first, { recursive: true })
		mkdirSync(second, { recursive: true })
		writeFileSync(helper, "")

		expect(
			findProxyHelper(undefined, {
				env: { PATH: `${first};${second}` },
				execPath: join(tmpBase, "bin", "kimchi.exe"),
				home: tmpBase,
				platform: "win32",
				pathDelimiter: ";",
				exists: existsSync,
			}),
		).toBe(helper)
	})

	it("searches POSIX PATH entries with colon delimiters", () => {
		const first = join(tmpBase, "first")
		const second = join(tmpBase, "second")
		const helper = join(second, "proxy-helper")
		mkdirSync(first, { recursive: true })
		mkdirSync(second, { recursive: true })
		writeFileSync(helper, "")

		expect(
			findProxyHelper(undefined, {
				env: { PATH: `${first}:${second}` },
				execPath: join(tmpBase, "bin", "kimchi"),
				home: tmpBase,
				platform: "linux",
				pathDelimiter: ":",
				exists: existsSync,
			}),
		).toBe(helper)
	})
})

describe("runProxy credentials", () => {
	const NO_CREDENTIALS = "kimchi --ssh-proxy: no credentials found. Run `kimchi` and sign in (API key or SSO).\n"
	let home: string
	const exit = new Error("process exited")

	beforeEach(() => {
		vi.resetModules()
		vi.mocked(spawnSync).mockReset()
		home = mkdtempSync(join(tmpdir(), "kimchi-ssh-proxy-creds-"))
		vi.stubEnv("HOME", home)
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", undefined)
		vi.stubEnv("KIMCHI_API_KEY", undefined)
		vi.stubEnv("KIMCHI_ORGANIZATION_ID", undefined)
		vi.spyOn(process, "exit").mockImplementation(() => {
			throw exit
		})
		vi.mocked(spawnSync).mockReturnValue({
			pid: 1,
			output: [],
			stdout: Buffer.alloc(0),
			stderr: Buffer.alloc(0),
			status: 0,
			signal: null,
		})
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		vi.restoreAllMocks()
		rmSync(home, { recursive: true, force: true })
	})

	function writeAuth(content: string): void {
		const dir = join(home, ".config", "kimchi", "harness")
		mkdirSync(dir, { recursive: true })
		writeFileSync(join(dir, "auth.json"), content)
	}

	function writeConfigKey(apiKey: string): void {
		const dir = join(home, ".config", "kimchi")
		mkdirSync(dir, { recursive: true })
		writeFileSync(join(dir, "config.json"), JSON.stringify({ apiKey }), { mode: 0o600 })
	}

	async function runAndGetEnv(): Promise<NodeJS.ProcessEnv> {
		const { runProxy } = await import("./ssh-proxy.js")
		expect(() => runProxy("session-id", "/trusted/proxy-helper")).toThrow(exit)
		expect(spawnSync).toHaveBeenCalledTimes(1)
		return vi.mocked(spawnSync).mock.calls[0]?.[2]?.env ?? {}
	}

	it("uses the saved SSO token and org in a fresh shell", async () => {
		writeAuth(JSON.stringify({ "kimchi-dev": { type: "oauth", access: "sso-tok", orgId: "org-picked" } }))
		const env = await runAndGetEnv()
		expect(env.KIMCHI_API_KEY).toBe("sso-tok")
		expect(env.KIMCHI_ORGANIZATION_ID).toBe("org-picked")
	})

	it("uses a saved api_key entry without an org", async () => {
		writeAuth(JSON.stringify({ "kimchi-dev": { type: "api_key", key: "stored-key" } }))
		vi.stubEnv("KIMCHI_ORGANIZATION_ID", "org-stray")
		const env = await runAndGetEnv()
		expect(env.KIMCHI_API_KEY).toBe("stored-key")
		expect(env.KIMCHI_ORGANIZATION_ID).toBeUndefined()
	})

	it("keeps the env token and inherited org from in-app SSH", async () => {
		writeAuth(JSON.stringify({ "kimchi-dev": { type: "oauth", access: "file-tok", orgId: "org-file" } }))
		vi.stubEnv("KIMCHI_API_KEY", "env-tok")
		vi.stubEnv("KIMCHI_ORGANIZATION_ID", "org-env")
		const env = await runAndGetEnv()
		expect(env.KIMCHI_API_KEY).toBe("env-tok")
		expect(env.KIMCHI_ORGANIZATION_ID).toBe("org-env")
	})

	it("drops a stray org for a configured API key", async () => {
		writeConfigKey("cfg-key")
		writeAuth(JSON.stringify({ "kimchi-dev": { type: "oauth", access: "file-tok", orgId: "org-file" } }))
		vi.stubEnv("KIMCHI_ORGANIZATION_ID", "org-stray")
		const env = await runAndGetEnv()
		expect(env.KIMCHI_API_KEY).toBe("cfg-key")
		expect(env.KIMCHI_ORGANIZATION_ID).toBeUndefined()
	})

	it.each([
		["no auth.json", undefined],
		["an invalid auth.json", "{ not json"],
	])("exits 1 with a sign-in hint and does not spawn when there is %s", async (_label, content) => {
		if (content !== undefined) writeAuth(content)
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
		const { runProxy } = await import("./ssh-proxy.js")
		expect(() => runProxy("session-id", "/trusted/proxy-helper")).toThrow(exit)
		expect(spawnSync).not.toHaveBeenCalled()
		expect(process.exit).toHaveBeenCalledWith(1)
		expect(stderr).toHaveBeenCalledWith(NO_CREDENTIALS)
	})
})
