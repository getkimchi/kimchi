import { execFileSync } from "node:child_process"
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReviewEnvironmentSettings } from "./environment.js"
import {
	locateReviewEnvironmentPath,
	type ReviewEnvironmentLocateOptions,
	resolveReviewEnvironmentExecutable,
} from "./environment-locate.js"
import { detectReviewNetworkBoundary, type ReviewNetworkBoundary } from "./network-boundary.js"
import type { ReviewWorktree } from "./types.js"

function settings(tools: string): ReviewEnvironmentSettings {
	return { caches: [], toolchains: [{ id: "fixture-tools", bin: [tools] }], profiles: { repositories: {} } }
}

function worktree(path: string): ReviewWorktree {
	return {
		id: "locate",
		kind: "reviewer",
		revision: "base",
		path,
		pinnedSha: "a".repeat(40),
		transportDir: `${path}-coordinator-env`,
		scratchDir: join(path, "scratch"),
		buildDir: join(path, "build"),
		cacheDir: join(path, "cache"),
		homeDir: join(path, "home"),
		env: {},
	}
}

describe("review environment locate commands", () => {
	let sandbox: string
	let repository: string
	let checkout: string
	let tools: string
	let home: string
	let cache: string
	let baseEnv: NodeJS.ProcessEnv

	beforeEach(() => {
		sandbox = realpathSync(mkdtempSync(join(tmpdir(), "review-environment-locate-")))
		repository = join(sandbox, "repository")
		checkout = join(sandbox, "base-checkout")
		tools = join(sandbox, "tools")
		home = join(sandbox, "real-home")
		cache = join(sandbox, "shared-cache")
		const runtime = join(sandbox, "tool-runtime")
		for (const path of [repository, checkout, tools, home, cache, runtime]) mkdirSync(path, { recursive: true })
		writeFileSync(join(runtime, "fixture-locate"), "#!/bin/sh\nexit 0\n")
		chmodSync(join(runtime, "fixture-locate"), 0o755)
		symlinkSync(join(runtime, "fixture-locate"), join(tools, "fixture-locate"))
		baseEnv = { HOME: home, PATH: tools, TERM: "fixture-terminal", LC_FIXTURE: "fixture-locale" }
	})

	afterEach(() => {
		rmSync(`${sandbox}-coordinator-env`, { recursive: true, force: true })
		rmSync(sandbox, { recursive: true, force: true })
	})

	function options(overrides: Partial<ReviewEnvironmentLocateOptions> = {}): ReviewEnvironmentLocateOptions {
		const wrapArgv = vi.fn((_tree: ReviewWorktree, argv: readonly string[]) => ({
			executable: "/boundary",
			args: [...argv],
		}))
		return {
			argv: ["fixture-locate"],
			baseWorktree: worktree(checkout),
			repository,
			settings: settings(tools),
			baseEnv,
			boundary: { kind: "sandbox-exec", wrap: (command) => command, wrapArgv },
			execute: vi.fn(async () => ({ stdout: `${cache}\n`, stderr: "" })),
			...overrides,
		}
	}

	it("resolves a trusted executable and runs argv with real HOME/config and private temp paths", async () => {
		const base = options()
		const result = await locateReviewEnvironmentPath(base)
		expect(result.path).toBe(cache)
		expect(result.executable.path).toBe(realpathSync(join(tools, "fixture-locate")))
		expect(result.executable.size).toBeGreaterThan(0)
		expect(result.executable.mtimeMs).toBeGreaterThan(0)
		const boundary = vi.mocked(base.boundary?.wrapArgv)
		expect(boundary?.mock.calls[0][2]).toEqual({ preparation: true, locate: true })
		expect(boundary?.mock.calls[0][1][0]).toBe(result.executable.path)
		const execute = vi.mocked(base.execute)
		const execution = execute?.mock.calls[0]?.[2]
		expect(execution?.cwd).toBe(checkout)
		expect(execution?.env.HOME).toBe(home)
		expect(execution?.env.NPM_CONFIG_USERCONFIG).toBeUndefined()
		expect(execution?.env.NPM_CONFIG_GLOBALCONFIG).toBeUndefined()
		expect(execution?.env.npm_config_cache).toBeUndefined()
		expect(execution?.env.NPM_CONFIG_REGISTRY).toBeUndefined()
		expect(execution?.env.GOPROXY).toBeUndefined()
		expect(execution?.env.YARN_ENABLE_NETWORK).toBeUndefined()
		expect(execution?.env.TERM).toBe("fixture-terminal")
		expect(execution?.env.TMPDIR).toBe(execution?.env.TMP)
		expect(execution?.env.TEMP).toBe(execution?.env.TMPDIR)
		expect(execution?.env.TMPDIR).not.toBe(home)
		expect(execution?.maxBuffer).toBe(4096)
		expect(execution?.timeout).toBeLessThanOrEqual(5000)
	})

	it("rejects absolute and relative executables resolving into the reviewed checkout or base worktree", async () => {
		writeFileSync(join(repository, "fixture-locate"), "bad")
		chmodSync(join(repository, "fixture-locate"), 0o755)
		await expect(
			resolveReviewEnvironmentExecutable(
				join(repository, "fixture-locate"),
				settings(tools),
				repository,
				checkout,
				[],
				baseEnv,
			),
		).rejects.toThrow("inside")
		writeFileSync(join(checkout, "fixture-locate"), "bad")
		chmodSync(join(checkout, "fixture-locate"), 0o755)
		await expect(
			resolveReviewEnvironmentExecutable("./fixture-locate", settings(checkout), repository, checkout, [], baseEnv),
		).rejects.toThrow("overlaps a protected review root")
	})

	it("rejects relative and repository-contained PATH entries and symlinks resolving into the repository", async () => {
		await expect(
			resolveReviewEnvironmentExecutable(
				"fixture-locate",
				{ caches: [], toolchains: [], profiles: { repositories: {} } },
				repository,
				checkout,
				[],
				{
					HOME: home,
					PATH: "relative-tools",
				},
			),
		).rejects.toThrow("was not found in the trusted toolchain PATH")
		const target = join(repository, "fixture-locate")
		writeFileSync(target, "bad")
		chmodSync(target, 0o755)
		await expect(
			resolveReviewEnvironmentExecutable("fixture-locate", settings(repository), repository, checkout, [], baseEnv),
		).rejects.toThrow("overlaps a protected review root")
		symlinkSync(target, join(tools, "repository-target"))
		await expect(
			resolveReviewEnvironmentExecutable("repository-target", settings(tools), repository, checkout, [], baseEnv),
		).rejects.toThrow("protected review root")
	})

	it.each([
		{ name: "multiple lines", stdout: () => `${cache}\n${cache}\n`, stderr: "" },
		{ name: "relative output", stdout: () => "cache\n", stderr: "" },
		{ name: "garbage", stdout: () => "not a path\n", stderr: "" },
		{ name: "stderr", stdout: () => `${cache}\n`, stderr: "diagnostic\n" },
	])("rejects $name instead of guessing a fallback path", async ({ stdout, stderr }) => {
		await expect(
			locateReviewEnvironmentPath(options({ execute: vi.fn(async () => ({ stdout: stdout(), stderr })) })),
		).rejects.toThrow()
	})

	it("does not run commands on a boundary that cannot guarantee no-write/no-network", async () => {
		const execute = vi.fn(async () => ({ stdout: `${cache}\n`, stderr: "" }))
		const boundary: ReviewNetworkBoundary = { kind: "unshare-net", wrap: (command) => command }
		await expect(locateReviewEnvironmentPath(options({ boundary, execute }))).rejects.toThrow("No sandbox boundary")
		expect(execute).not.toHaveBeenCalled()
	})

	it("enforces real locate writes and loopback denial in the detected OS boundary", async (context) => {
		const boundary = await detectReviewNetworkBoundary()
		if (!boundary?.wrapArgv || boundary.kind === "unshare-net") {
			context.skip("No boundary with both filesystem confinement and network denial is available")
			return
		}
		const checkoutMarker = join(checkout, "locate-write")
		const homeMarker = join(home, "locate-write")
		let requests = 0
		const server: Server = createServer(() => {
			requests += 1
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		const port = (server.address() as AddressInfo).port
		const script = `
const fs = require('node:fs');
const net = require('node:net');
let finished = false;
const cache = ${JSON.stringify(cache)};
const finish = () => { if (!finished) { finished = true; process.stdout.write(cache); } };
for (const path of [${JSON.stringify(checkoutMarker)}, ${JSON.stringify(homeMarker)}]) {
  try { fs.writeFileSync(path, 'denied'); } catch {}
}
const socket = net.connect(${port}, '127.0.0.1');
socket.on('connect', () => { socket.end(); finish(); });
socket.on('error', finish);
setTimeout(() => { socket.destroy(); finish(); }, 500);
`
		try {
			const result = await locateReviewEnvironmentPath({
				argv: [process.execPath, "-e", script],
				baseWorktree: worktree(checkout),
				repository,
				settings: settings(dirname(process.execPath)),
				baseEnv: { HOME: home, PATH: dirname(process.execPath) },
				boundary,
			})
			expect(result.path).toBe(cache)
			expect(existsSync(checkoutMarker)).toBe(false)
			expect(existsSync(homeMarker)).toBe(false)
			expect(requests).toBe(0)
		} finally {
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
		}
	}, 15_000)

	it("returns only exit metadata when a locator writes stderr and fails", async (context) => {
		const boundary = await detectReviewNetworkBoundary()
		if (!boundary?.wrapArgv || boundary.kind === "unshare-net") {
			context.skip("No boundary with both filesystem confinement and network denial is available")
			return
		}
		const sentinel = "untrusted-locator-diagnostic"
		try {
			await locateReviewEnvironmentPath({
				argv: [process.execPath, "-e", `process.stderr.write(${JSON.stringify(sentinel)});process.exit(7)`],
				baseWorktree: worktree(checkout),
				repository,
				settings: settings(dirname(process.execPath)),
				baseEnv: { HOME: home, PATH: dirname(process.execPath) },
				boundary,
			})
			throw new Error("expected locator failure")
		} catch (error) {
			expect(error).toBeInstanceOf(Error)
			expect((error as Error).message).toContain("code 7")
			expect((error as Error).message).not.toContain(sentinel)
		}
	})

	it("terminates detached locator descendants after the parent exits successfully", async (context) => {
		const boundary = await detectReviewNetworkBoundary()
		if (!boundary?.wrapArgv || boundary.kind === "unshare-net") {
			context.skip("No full descendant-capable locate boundary is available")
			return
		}
		const marker = `review-locate-detached-${Date.now()}-${Math.random().toString(36).slice(2)}`
		const script = `
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); // ${marker}'], { detached: true, stdio: 'ignore' });
child.unref();
process.stdout.write(${JSON.stringify(cache)});
`
		const result = await locateReviewEnvironmentPath({
			argv: [process.execPath, "-e", script],
			baseWorktree: worktree(checkout),
			repository,
			settings: settings(dirname(process.execPath)),
			baseEnv: { HOME: home, PATH: dirname(process.execPath) },
			boundary,
		})
		expect(result.path).toBe(cache)
		const processes = execFileSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8" })
		expect(processes).not.toContain(marker)
	}, 15_000)
})
