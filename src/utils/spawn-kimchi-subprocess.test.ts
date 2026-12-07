import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

vi.mock("node:child_process", () => ({ spawn: vi.fn() }))
const acpHost = vi.hoisted(() => ({ value: false }))
vi.mock("../modes/acp/state.js", () => ({ isAcpSessionHost: () => acpHost.value }))
vi.mock("../env.js", () => ({ isBunBinary: true, isRunningUnderBun: false }))

let homeDir: string

beforeEach(() => {
	homeDir = mkdtempSync(join(tmpdir(), "kimchi-subprocess-auth-"))
	vi.stubEnv("HOME", homeDir)
	vi.stubEnv("KIMCHI_API_KEY", undefined)
	vi.stubEnv("KIMCHI_MEMORY", "on")
	vi.spyOn(process, "cwd").mockReturnValue(homeDir)
	acpHost.value = false
	vi.resetModules()
	vi.mocked(spawn).mockClear()
})

afterEach(() => {
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
	rmSync(homeDir, { recursive: true, force: true })
})

it.each([
	{ scenario: "environment-only login", environmentKey: "environment-key", savedKey: undefined },
	{ scenario: "environment overriding a saved login", environmentKey: "environment-key", savedKey: "saved-key" },
	{ scenario: "saved login", environmentKey: undefined, savedKey: "saved-key" },
])("forwards the effective credential for $scenario without restoring the parent environment", async ({
	environmentKey,
	savedKey,
}) => {
	const configPath = join(homeDir, ".config", "kimchi", "config.json")
	const originalConfig = JSON.stringify({ apiKey: savedKey })
	if (savedKey) {
		mkdirSync(join(homeDir, ".config", "kimchi"), { recursive: true })
		writeFileSync(configPath, originalConfig, { mode: 0o600 })
	}
	vi.stubEnv("KIMCHI_API_KEY", environmentKey)
	const { captureApiKeyFromEnvironment } = await import("../config.js")
	captureApiKeyFromEnvironment()
	expect(process.env.KIMCHI_API_KEY).toBeUndefined()
	const { spawnKimchiSubprocess } = await import("./spawn-kimchi-subprocess.js")
	spawnKimchiSubprocess({
		args: ["--print", "review"],
		env: { KIMCHI_SESSION_REVIEW: "1", KIMCHI_MEMORY: "on" },
	})
	expect(spawn).toHaveBeenCalledWith(
		process.execPath,
		["--print", "review"],
		expect.objectContaining({
			env: expect.objectContaining({
				KIMCHI_API_KEY: environmentKey ?? savedKey,
				KIMCHI_SESSION_REVIEW: "1",
				KIMCHI_MEMORY: "off",
			}),
		}),
	)
	expect(process.env.KIMCHI_API_KEY).toBeUndefined()
	expect(process.env.KIMCHI_MEMORY).toBe("on")
	if (savedKey) expect(readFileSync(configPath, "utf-8")).toBe(originalConfig)
	else expect(existsSync(configPath)).toBe(false)
})

async function spawnedEnv(env?: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv | undefined> {
	const { spawnKimchiSubprocess } = await import("./spawn-kimchi-subprocess.js")
	spawnKimchiSubprocess({ args: ["--print", "x"], env })
	return (vi.mocked(spawn).mock.calls[0][2] as { env?: NodeJS.ProcessEnv }).env
}

it("sets KIMCHI_PARENT_SOURCE=acp in an ACP host", async () => {
	acpHost.value = true
	expect((await spawnedEnv())?.KIMCHI_PARENT_SOURCE).toBe("acp")
})

it("does not set it outside an ACP host", async () => {
	vi.stubEnv("KIMCHI_PARENT_SOURCE", undefined)
	expect((await spawnedEnv())?.KIMCHI_PARENT_SOURCE).toBeUndefined()
})

it("a child inherits KIMCHI_PARENT_SOURCE from its own env", async () => {
	vi.stubEnv("KIMCHI_PARENT_SOURCE", "acp")
	expect((await spawnedEnv())?.KIMCHI_PARENT_SOURCE).toBe("acp")
})

it("keeps the inherited parent source while forcing child memory off", async () => {
	acpHost.value = true
	vi.stubEnv("KIMCHI_MEMORY", "on")

	expect((await spawnedEnv({ KIMCHI_MEMORY: "on" }))?.KIMCHI_MEMORY).toBe("off")
	expect((await spawnedEnv())?.KIMCHI_PARENT_SOURCE).toBe("acp")
	expect(process.env.KIMCHI_MEMORY).toBe("on")
})
