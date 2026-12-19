import { EventEmitter } from "node:events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { childEnv, type LiveEnv, startHttpServers } from "./env.ts"
import type { InstalledServers } from "./mcp-matrix.ts"

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock("node:child_process", () => ({ spawn: spawnMock }))

const liveEnv: LiveEnv = {
	home: "/tmp/isolated-home",
	agentDir: "/tmp/isolated-home/.config/kimchi/harness",
	project: "/tmp/project",
	memoryFile: "/tmp/memory.jsonl",
	ticketSecret: "ticket-secret",
	model: "kimchi-dev/test-model",
}

const installed: InstalledServers = {
	cacheDir: "/tmp/cache",
	nodeEntry: {
		"everything-sdk1": "/tmp/everything-v1.js",
		"everything-sdk2": "/tmp/everything-v2.js",
		memory: "/tmp/memory.js",
		filesystem: "/tmp/filesystem.js",
	},
	python: { "1.30.0": "/tmp/python1", "2.3.0": "/tmp/python2" },
}

beforeEach(() => spawnMock.mockReset())
afterEach(() => {
	vi.unstubAllEnvs()
	vi.unstubAllGlobals()
})

describe("childEnv", () => {
	it("keeps required runtime variables and removes ambient credentials", () => {
		vi.stubEnv("PATH", "/safe/bin")
		vi.stubEnv("LANG", "en_US.UTF-8")
		vi.stubEnv("LC_ALL", "en_US.UTF-8")
		vi.stubEnv("TERM", "xterm-256color")
		vi.stubEnv("KIMCHI_API_KEY", "allowed-key")
		vi.stubEnv("GITHUB_TOKEN", "must-not-leak")
		vi.stubEnv("AWS_SECRET_ACCESS_KEY", "must-not-leak")

		const env = childEnv(liveEnv)

		expect(env).toMatchObject({
			PATH: "/safe/bin",
			HOME: liveEnv.home,
			LANG: "en_US.UTF-8",
			LC_ALL: "en_US.UTF-8",
			TERM: "xterm-256color",
			KIMCHI_API_KEY: "allowed-key",
			KIMCHI_NO_UPDATE_CHECK: "1",
			KIMCHI_TELEMETRY_ENABLED: "false",
			KIMCHI_MCP_E2E_KEYRING_DIR: "/tmp/isolated-home/mcp-keyring",
			BROWSER: "/bin/false",
			DISPLAY: "",
		})
		expect(env.GITHUB_TOKEN).toBeUndefined()
		expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
	})

	it("maps the legacy API_KEY without forwarding it", () => {
		vi.stubEnv("KIMCHI_API_KEY", "")
		vi.stubEnv("API_KEY", "legacy-key")
		const env = childEnv(liveEnv)
		expect(env.KIMCHI_API_KEY).toBe("legacy-key")
		expect(env.API_KEY).toBeUndefined()
	})
})

describe("startHttpServers", () => {
	it("pins the TypeScript HTTP server to loopback despite the parent environment", async () => {
		vi.stubEnv("HOST", "0.0.0.0")
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 405 })))
		spawnMock.mockImplementation(() => {
			const child = new EventEmitter() as EventEmitter & {
				stdout: EventEmitter
				stderr: EventEmitter
				exitCode: number | null
				kill: ReturnType<typeof vi.fn>
			}
			child.stdout = new EventEmitter()
			child.stderr = new EventEmitter()
			child.exitCode = null
			child.kill = vi.fn(() => {
				child.exitCode = 0
				return true
			})
			return child
		})

		const servers = await startHttpServers(installed, "secret", "/tmp/server-logs")
		servers.stop()

		expect(spawnMock).toHaveBeenCalledTimes(2)
		expect(spawnMock.mock.calls[0][2].env).toMatchObject({
			HOST: "127.0.0.1",
			PORT: "18731",
		})
	})
})
