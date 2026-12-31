// extensions/lsp/client.test.ts
//
// Regression tests for the LSP JSON-RPC message reader.
//
// The core bug: when the server emitted a valid-JSON but non-object frame
// (e.g. bare `null`, a number) or an unparseable body, `JSON.parse` either
// returned a primitive (causing `"id" in message` to throw TypeError) or threw
// directly. The thrown error propagated to the reader's catch block, which
// rejected all pending requests and left a zombie client in the registry —
// every subsequent LSP operation then failed with timeouts.
//
// These tests verify:
//   1. Non-object frames (bare null, number) are skipped — reader survives.
//   2. Unparseable JSON frames are skipped — reader survives.
//   3. Valid frames after skipped ones still process.
//   4. On reader crash, the zombie client is removed from the registry.
//
import * as childProcess from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetProjectScopeTrustForTests, setProjectWorkspaceCodeAllowed } from "../../project-scope-trust.js"
import {
	beginClientWork,
	ensureFileOpen,
	evictClient,
	getAllClients,
	getOrCreateClient,
	noteSessionEnd,
	noteSessionStart,
	reapIdleClients,
	refreshFile,
	resetLiveTypeScriptClientsForTests,
	sendNotification,
	sendRequest,
	shutdownAll,
	splitStderrLines,
	terminateWorkspaceTypeScriptClients,
} from "./client.js"
import {
	LSP_EVICT_GRACE_MS,
	LSP_IDLE_EVICT_MS,
	LSP_REAPER_SWEEP_MS,
	MAX_CHAINS,
	OPEN_DOCS_MAX,
} from "./lifecycle-constants.js"
import * as servers from "./servers.js"
import {
	type LspExecutionScope,
	TYPESCRIPT_PROJECT_TRUST_ERROR,
	TypeScriptProjectTrustError,
	TypeScriptRevocationError,
} from "./trust-policy.js"
import type { BunProcess, LspClient, ServerConfig } from "./types.js"
import { fileToUri } from "./utils.js"

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof childProcess>()
	return { ...actual, execFile: vi.fn(actual.execFile) }
})

// =============================================================================
// Helpers
// =============================================================================

const CWD = "/tmp/lsp-client-test"
const SCOPE: LspExecutionScope = { sessionCwd: CWD }

const FAKE_CONFIG: ServerConfig = {
	name: "typescript-language-server",
	language: "TypeScript",
	command: "typescript-language-server",
	args: ["--stdio"],
	extensions: ["ts"],
}

function frame(msg: unknown): string {
	const content = JSON.stringify(msg)
	return `Content-Length: ${Buffer.byteLength(content, "utf-8")}\r\n\r\n${content}`
}

/** Frame a raw string body (for invalid JSON or non-object payloads). */
function frameRaw(content: string): string {
	return `Content-Length: ${Buffer.byteLength(content, "utf-8")}\r\n\r\n${content}`
}

function encode(s: string): Uint8Array {
	return new TextEncoder().encode(s)
}

interface FakeProc {
	proc: BunProcess
	written: string[]
	enqueue: (msg: unknown) => void
	enqueueRaw: (content: string) => void
	closeStdout: () => void
	errorStdout: (err: Error) => void
	errorStderr: (err: Error) => void
	isKilled: () => boolean
	killCount: () => number
	setKillThrows: (err: Error | null) => void
}

function createFakeProc(): FakeProc {
	let stdoutController: ReadableStreamDefaultController<Uint8Array> | null = null
	let stderrController: ReadableStreamDefaultController<Uint8Array> | null = null
	const stdout = new ReadableStream<Uint8Array>({
		start(c) {
			stdoutController = c
		},
	})
	const stderr = new ReadableStream<Uint8Array>({
		start(c) {
			stderrController = c
		},
	})
	const written: string[] = []
	let killed = false
	let kills = 0
	let killThrows: Error | null = null
	const proc: BunProcess = {
		stdin: {
			write(data: Uint8Array | string) {
				written.push(typeof data === "string" ? data : Buffer.from(data).toString())
			},
			flush() {
				return Promise.resolve()
			},
			end() {
				/* no-op */
			},
		},
		stdout,
		stderr,
		kill() {
			// Test knob: simulate a platform/runtime where kill() can throw,
			// so teardown paths can be proven not to hang or leak rejections.
			if (killThrows) throw killThrows
			killed = true
			kills++
			try {
				stdoutController?.close()
			} catch {
				/* already closed */
			}
			try {
				stderrController?.close()
			} catch {
				/* already closed */
			}
		},
		exited: new Promise<void>(() => {}),
		exitCode: null,
	}
	return {
		proc,
		written,
		enqueue: (msg: unknown) => {
			stdoutController?.enqueue(encode(frame(msg)))
		},
		enqueueRaw: (content: string) => {
			stdoutController?.enqueue(encode(frameRaw(content)))
		},
		closeStdout: () => {
			try {
				stdoutController?.close()
			} catch {
				/* already closed */
			}
		},
		errorStdout: (err: Error) => {
			try {
				stdoutController?.error(err)
			} catch {
				/* already closed */
			}
		},
		errorStderr: (err: Error) => {
			try {
				stderrController?.error(err)
			} catch {
				/* already closed */
			}
		},
		isKilled: () => killed,
		killCount: () => kills,
		setKillThrows: (err: Error | null) => {
			killThrows = err
		},
	}
}

/** Parse the initialize request the client writes on getOrCreateClient. */
function parseWrittenRequest(s: string): { id: number; method: string; params?: unknown } | null {
	const idx = s.indexOf("\r\n\r\n")
	if (idx === -1) return null
	try {
		return JSON.parse(s.slice(idx + 4))
	} catch {
		return null
	}
}

/**
 * Complete the initialize handshake so getOrCreateClient can resolve.
 * Must be called concurrently with the getOrCreateClient promise — the
 * client writes the initialize request synchronously inside getOrCreateClient,
 * but awaits the response + projectLoaded promise before returning.
 *
 * Usage:
 *   const clientPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
 *   await answerInitialize(fake)
 *   const client = await clientPromise
 */
async function answerInitialize(fake: FakeProc): Promise<void> {
	await Promise.resolve()
	await Promise.resolve()
	const initReq = parseWrittenRequest(fake.written[0])
	if (!initReq) throw new Error("no initialize request written")

	// Respond to initialize
	fake.enqueue({ jsonrpc: "2.0", id: initReq.id, result: { capabilities: {} } })
	// Resolve projectLoaded via $/progress end with empty token set
	fake.enqueue({
		jsonrpc: "2.0",
		method: "$/progress",
		params: { token: "test", value: { kind: "end" } },
	})
}

// =============================================================================
// Tests
// =============================================================================

// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
let originalBun: any

beforeAll(() => {
	// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
	originalBun = (globalThis as any).Bun
})

afterAll(() => {
	// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
	;(globalThis as any).Bun = originalBun
})

beforeEach(() => {
	resetProjectScopeTrustForTests()
	setProjectWorkspaceCodeAllowed(CWD, true)
})

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
	shutdownAll()
	resetLiveTypeScriptClientsForTests()
	resetProjectScopeTrustForTests()
})

describe("TypeScript project trust acquisition", () => {
	let fake: FakeProc
	let spawn: ReturnType<typeof vi.fn>

	beforeEach(() => {
		fake = createFakeProc()
		spawn = vi.fn(() => fake.proc)
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = { spawn }
	})

	async function makeClient(config = FAKE_CONFIG, cwd = CWD): Promise<LspClient> {
		const clientPromise = getOrCreateClient(config, cwd, SCOPE)
		await answerInitialize(fake)
		return clientPromise
	}

	it("rejects a revoked cached client without touching activity or spawning", async () => {
		const existing = await makeClient()
		existing.lastActivity = 1234
		setProjectWorkspaceCodeAllowed(CWD, false)

		await expect(getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)).rejects.toThrow(TYPESCRIPT_PROJECT_TRUST_ERROR)
		expect(existing.lastActivity).toBe(1234)
		expect(getAllClients()).toEqual([existing])
		expect(spawn).toHaveBeenCalledTimes(1)
	})

	it("rejects a denied caller before joining an existing creation lock", async () => {
		const creator = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		creator.catch(() => {})
		setProjectWorkspaceCodeAllowed(CWD, false)

		const denied = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		const outcome = await Promise.race([
			denied.then(
				() => "resolved",
				(err: unknown) => err,
			),
			new Promise<string>((resolve) => setTimeout(() => resolve("still awaiting lock"), 25)),
		])

		await answerInitialize(fake)
		await creator
		await denied.catch(() => {})
		expect(outcome).toBeInstanceOf(TypeScriptProjectTrustError)
		expect(spawn).toHaveBeenCalledTimes(1)
	})

	it("rechecks trust after an awaited creation lock resolves", async () => {
		const creator = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		const initializingClient = getAllClients()[0]
		const cacheKey = `${FAKE_CONFIG.command}:${CWD}`
		const originalMapGet = Map.prototype.get
		// Creation registers the client before initialization finishes. Hide only
		// that cache entry to exercise the separate existing-lock branch.
		vi.spyOn(Map.prototype, "get").mockImplementation(function (this: Map<unknown, unknown>, key: unknown) {
			const value = originalMapGet.call(this, key)
			return key === cacheKey && value === initializingClient ? undefined : value
		})
		const waiter = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		vi.restoreAllMocks()
		setProjectWorkspaceCodeAllowed(CWD, false)

		await answerInitialize(fake)
		await expect(creator).resolves.toBeDefined()
		await expect(waiter).rejects.toThrow(TYPESCRIPT_PROJECT_TRUST_ERROR)
	})

	it("denies a direct call before spawn without evicting cached clients", async () => {
		const fakes = [fake, createFakeProc()]
		spawn.mockImplementationOnce(() => fakes[0].proc).mockImplementationOnce(() => fakes[1].proc)
		const firstPromise = getOrCreateClient(FAKE_CONFIG, `${CWD}/a`, SCOPE)
		await answerInitialize(fakes[0])
		const first = await firstPromise
		const secondPromise = getOrCreateClient(FAKE_CONFIG, `${CWD}/b`, SCOPE)
		await answerInitialize(fakes[1])
		const second = await secondPromise
		expect(getAllClients()).toHaveLength(MAX_CHAINS)
		spawn.mockImplementation(() => {
			throw new Error("unexpected spawn")
		})
		setProjectWorkspaceCodeAllowed(CWD, false)

		await expect(getOrCreateClient(FAKE_CONFIG, `${CWD}/c`, SCOPE)).rejects.toThrow(TYPESCRIPT_PROJECT_TRUST_ERROR)
		expect(getAllClients()).toEqual([first, second])
		expect(fakes[0].isKilled()).toBe(false)
		expect(fakes[1].isKilled()).toBe(false)
		expect(spawn).toHaveBeenCalledTimes(2)
	})

	it("rechecks immediately before spawn and leaves no rejected lock", async () => {
		let policyReads = 0
		const revokingScope: LspExecutionScope = {
			get sessionCwd() {
				policyReads++
				if (policyReads === 4) setProjectWorkspaceCodeAllowed(CWD, false)
				return CWD
			},
		}
		spawn.mockImplementation(() => {
			throw new Error("unexpected spawn")
		})

		await expect(getOrCreateClient(FAKE_CONFIG, CWD, revokingScope)).rejects.toThrow(TYPESCRIPT_PROJECT_TRUST_ERROR)
		expect(spawn).not.toHaveBeenCalled()

		setProjectWorkspaceCodeAllowed(CWD, true)
		spawn.mockImplementation(() => fake.proc)
		const retry = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(fake)
		await expect(retry).resolves.toBeDefined()
	})

	it.each([
		"disjoint",
		"nested-separate",
	] as const)("denies a %s repository before compiler resolution or spawn", async (boundary) => {
		const sessionCwd = mkdtempSync(join(tmpdir(), "lsp-code-source-"))
		const clientRoot = boundary === "disjoint" ? join(sessionCwd, "..", "disjoint") : join(sessionCwd, "nested")
		try {
			if (boundary === "nested-separate") {
				mkdirSync(clientRoot, { recursive: true })
				writeFileSync(join(clientRoot, ".git"), "gitdir: /separate/repository/.git\n")
			}
			setProjectWorkspaceCodeAllowed(sessionCwd, true)
			const resolveTsserver = vi.spyOn(servers, "resolveTsserverPath")
			spawn.mockImplementation(() => {
				throw new Error("unexpected spawn")
			})

			await expect(getOrCreateClient(FAKE_CONFIG, clientRoot, { sessionCwd })).rejects.toThrow(
				TYPESCRIPT_PROJECT_TRUST_ERROR,
			)
			expect(resolveTsserver).not.toHaveBeenCalled()
			expect(spawn).not.toHaveBeenCalled()
			expect(getAllClients()).toEqual([])
		} finally {
			rmSync(sessionCwd, { recursive: true, force: true })
		}
	})

	it.each([
		"native",
		"classic",
	] as const)("denies a symlink into a disjoint repository's nested %s package before resolution or spawn", async (flavor) => {
		const sessionCwd = mkdtempSync(join(tmpdir(), "lsp-symlink-session-"))
		const otherRepo = mkdtempSync(join(tmpdir(), "lsp-symlink-other-repo-"))
		const clientRoot = join(otherRepo, "packages", "foo")
		const alias = join(sessionCwd, "link")
		const nativeBin = join(clientRoot, "node_modules", "typescript", "bin", "tsc")
		const classicTsserver = join(clientRoot, "node_modules", "typescript", "lib", "tsserver.js")
		try {
			mkdirSync(join(otherRepo, ".git"))
			if (flavor === "native") {
				mkdirSync(join(clientRoot, "node_modules", "typescript", "bin"), { recursive: true })
				writeFileSync(nativeBin, "")
			} else {
				mkdirSync(join(clientRoot, "node_modules", "typescript", "lib"), { recursive: true })
				writeFileSync(classicTsserver, "")
			}
			symlinkSync(clientRoot, alias, "dir")
			setProjectWorkspaceCodeAllowed(sessionCwd, true)
			const config: ServerConfig =
				flavor === "native"
					? {
							...FAKE_CONFIG,
							name: "typescript-native",
							command: join(alias, "node_modules", "typescript", "bin", "tsc"),
						}
					: FAKE_CONFIG
			const resolveTsserver = vi.spyOn(servers, "resolveTsserverPath")
			spawn.mockImplementation(() => {
				throw new Error("unexpected spawn")
			})

			await expect(getOrCreateClient(config, alias, { sessionCwd })).rejects.toThrow(TYPESCRIPT_PROJECT_TRUST_ERROR)
			expect(resolveTsserver).not.toHaveBeenCalled()
			expect(spawn).not.toHaveBeenCalled()
			expect(getAllClients()).toEqual([])
		} finally {
			rmSync(sessionCwd, { recursive: true, force: true })
			rmSync(otherRepo, { recursive: true, force: true })
		}
	})

	it("allows a nested package in the session repository and uses its local tsserver", async () => {
		const sessionCwd = mkdtempSync(join(tmpdir(), "lsp-code-source-nested-package-"))
		const clientRoot = join(sessionCwd, "packages", "web")
		const tsserverPath = join(clientRoot, "node_modules", "typescript", "lib", "tsserver.js")
		try {
			mkdirSync(join(clientRoot, "node_modules", "typescript", "lib"), { recursive: true })
			writeFileSync(tsserverPath, "")
			setProjectWorkspaceCodeAllowed(sessionCwd, true)

			const clientPromise = getOrCreateClient(FAKE_CONFIG, clientRoot, { sessionCwd })
			await Promise.resolve()
			await Promise.resolve()
			const initRequest = parseWrittenRequest(fake.written[0])
			expect(initRequest?.params).toMatchObject({ initializationOptions: { tsserver: { path: tsserverPath } } })
			await answerInitialize(fake)
			await expect(clientPromise).resolves.toBeDefined()
		} finally {
			rmSync(sessionCwd, { recursive: true, force: true })
		}
	})

	it("preserves the exact local tsserver path in trusted classic initialization", async () => {
		const localTsserverPath = `${CWD}/node_modules/typescript/lib/tsserver.js`
		vi.spyOn(servers, "resolveTsserverPath").mockReturnValue(localTsserverPath)
		const classicConfig: ServerConfig = {
			...FAKE_CONFIG,
			initOptions: { tsserver: { logVerbosity: "verbose" }, customOption: "preserved" },
		}
		const clientPromise = getOrCreateClient(classicConfig, CWD, SCOPE)
		await Promise.resolve()
		await Promise.resolve()
		const initRequest = parseWrittenRequest(fake.written[0])

		expect(initRequest?.params).toMatchObject({
			initializationOptions: {
				tsserver: { logVerbosity: "verbose", path: localTsserverPath },
				customOption: "preserved",
			},
		})
		await answerInitialize(fake)
		await expect(clientPromise).resolves.toBeDefined()
	})

	it("does not apply TypeScript trust policy to other servers", async () => {
		setProjectWorkspaceCodeAllowed(CWD, false)
		const goConfig: ServerConfig = { ...FAKE_CONFIG, name: "gopls", language: "Go", command: "gopls" }

		await expect(makeClient(goConfig)).resolves.toMatchObject({ name: `gopls:${CWD}` })
	})
})

describe("TypeScript project trust revocation", () => {
	const REVOCATION_ERROR = "TypeScript LSP stopped because project trust was revoked."
	let fixtureDir: string
	let workspaceScope: LspExecutionScope
	let nodeChildren: childProcess.ChildProcessWithoutNullStreams[]

	beforeEach(() => {
		fixtureDir = mkdtempSync(join(tmpdir(), "lsp-revocation-"))
		workspaceScope = { sessionCwd: fixtureDir }
		setProjectWorkspaceCodeAllowed(fixtureDir, true)
		for (const dir of ["native", "other", "classic"]) mkdirSync(join(fixtureDir, dir))
		nodeChildren = []
		// Exercise the production spawn contract with real controlled processes.
		// The fixture is JavaScript written below, never repository TypeScript.
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = {
			spawn(command: string[], options: { cwd: string; detached?: boolean }) {
				const child = childProcess.spawn(command[0], command.slice(1), {
					cwd: options.cwd,
					detached: options.detached,
					stdio: ["pipe", "pipe", "pipe"],
				})
				nodeChildren.push(child)
				const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
				return {
					pid: child.pid,
					stdin: {
						write(data: Uint8Array | string) {
							child.stdin.write(data)
						},
						end() {
							child.stdin.end()
						},
					},
					stdout: Readable.toWeb(child.stdout),
					stderr: Readable.toWeb(child.stderr),
					kill() {
						child.kill("SIGKILL")
					},
					exited,
					get exitCode() {
						return child.exitCode
					},
				}
			},
		}
	})

	afterEach(async () => {
		shutdownAll()
		for (const child of nodeChildren) {
			if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) continue
			try {
				if (process.platform === "win32") child.kill("SIGKILL")
				else process.kill(-child.pid, "SIGKILL")
			} catch {
				// The revocation assertion already reaped this tree.
			}
		}
		await Promise.all(
			nodeChildren.map((child) =>
				child.exitCode !== null || child.signalCode !== null
					? undefined
					: new Promise<void>((resolve) => child.once("exit", () => resolve())),
			),
		)
		rmSync(fixtureDir, { recursive: true, force: true })
	})

	function writeFakeServer(answerInitialize = true): string {
		const script = join(fixtureDir, answerInitialize ? "server.cjs" : "silent-server.cjs")
		writeFileSync(
			script,
			`const { spawn } = require("node:child_process")
const { writeFileSync } = require("node:fs")
const childPath = process.argv[2]
if (childPath) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  writeFileSync(childPath, String(child.pid))
}
let input = Buffer.alloc(0)
process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk])
  while (true) {
    const end = input.indexOf("\\r\\n\\r\\n")
    if (end < 0) break
    const length = Number(/Content-Length: (\\d+)/i.exec(input.subarray(0, end).toString())?.[1])
    if (!Number.isFinite(length) || input.length < end + 4 + length) break
    const message = JSON.parse(input.subarray(end + 4, end + 4 + length).toString())
    input = input.subarray(end + 4 + length)
    if (${answerInitialize} && message.method === "initialize") {
      const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } }))
      process.stdout.write(Buffer.concat([Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n"), body]))
    }
  }
})
setInterval(() => {}, 1000)
`,
		)
		return script
	}

	function config(name: string, script: string, childPath?: string): ServerConfig {
		return {
			name,
			language: name === "gopls" ? "Go" : "TypeScript",
			command: process.execPath,
			args: [script, childPath ?? ""],
			extensions: ["ts"],
			skipProjectLoadWait: true,
		}
	}

	function pidIsAlive(pid: number): boolean {
		try {
			process.kill(pid, 0)
			return true
		} catch {
			return false
		}
	}

	async function waitForPidDeath(pid: number): Promise<void> {
		const deadline = Date.now() + 5000
		while (pidIsAlive(pid)) {
			if (Date.now() >= deadline) throw new Error(`process ${pid} survived revocation`)
			await new Promise((resolve) => setTimeout(resolve, 20))
		}
	}

	async function startControlledClient(pid: number): Promise<{
		fake: FakeProc
		client: LspClient
		resolveExited: () => void
	}> {
		const fake = createFakeProc()
		let resolveExited!: () => void
		fake.proc.pid = pid
		fake.proc.exited = new Promise<void>((resolve) => {
			resolveExited = resolve
		})
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = { spawn: () => fake.proc }
		const pending = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(fake)
		return { fake, client: await pending, resolveExited }
	}

	function errno(code: string): Error {
		return Object.assign(new Error(code), { code })
	}

	function signalAttempts(kill: { mock: { calls: Array<Parameters<typeof process.kill>> } }): number {
		return kill.mock.calls.filter(([, signal]) => signal === "SIGKILL").length
	}

	it("revocation terminates native work, rejects pending requests, and preserves non-TypeScript clients", async () => {
		const script = writeFakeServer()
		const nativeRoot = join(fixtureDir, "native")
		const native = await getOrCreateClient(config("typescript-native", script), nativeRoot, workspaceScope)
		const other = await getOrCreateClient(config("gopls", script), join(fixtureDir, "other"), workspaceScope)
		const nativePid = native.proc.pid
		const otherPid = other.proc.pid
		if (nativePid === undefined || otherPid === undefined) throw new Error("real fixture PID missing")
		const pending = sendRequest(native, "textDocument/hover", {})
		const rejected = expect(pending).rejects.toThrow(REVOCATION_ERROR)
		setProjectWorkspaceCodeAllowed(fixtureDir, false)

		await terminateWorkspaceTypeScriptClients()

		await rejected
		await waitForPidDeath(nativePid)
		expect(pidIsAlive(otherPid)).toBe(true)
		expect(getAllClients()).toEqual([other])
		await expect(getOrCreateClient(config("typescript-native", script), nativeRoot, workspaceScope)).rejects.toThrow(
			TYPESCRIPT_PROJECT_TRUST_ERROR,
		)
	})

	it("revocation kills the classic wrapper and its real tsserver descendant", async () => {
		const childPath = join(fixtureDir, "child.pid")
		const classic = await getOrCreateClient(
			config("typescript-language-server", writeFakeServer(), childPath),
			join(fixtureDir, "classic"),
			workspaceScope,
		)
		const parentPid = classic.proc.pid
		if (parentPid === undefined) throw new Error("classic parent PID missing")
		const childPid = Number(readFileSync(childPath, "utf-8"))
		expect(pidIsAlive(parentPid)).toBe(true)
		expect(pidIsAlive(childPid)).toBe(true)
		setProjectWorkspaceCodeAllowed(fixtureDir, false)

		await terminateWorkspaceTypeScriptClients()

		await expect(classic.proc.exited).resolves.toBeUndefined()
		await waitForPidDeath(parentPid)
		await waitForPidDeath(childPid)
		expect(getAllClients()).toEqual([])
		await expect(
			getOrCreateClient(
				config("typescript-language-server", writeFakeServer()),
				join(fixtureDir, "classic"),
				workspaceScope,
			),
		).rejects.toThrow(TYPESCRIPT_PROJECT_TRUST_ERROR)
	})

	it("revocation kills an evicted classic chain that is still in its grace window", async () => {
		const childPath = join(fixtureDir, "child.pid")
		const classic = await getOrCreateClient(
			config("typescript-language-server", writeFakeServer(), childPath),
			join(fixtureDir, "classic"),
			workspaceScope,
		)
		const parentPid = classic.proc.pid
		if (parentPid === undefined) throw new Error("classic parent PID missing")
		const childPid = Number(readFileSync(childPath, "utf-8"))
		evictClient(classic, 60_000)
		expect(getAllClients()).toEqual([])
		expect(pidIsAlive(parentPid)).toBe(true)
		expect(pidIsAlive(childPid)).toBe(true)
		setProjectWorkspaceCodeAllowed(fixtureDir, false)

		await terminateWorkspaceTypeScriptClients()

		expect(pidIsAlive(parentPid)).toBe(false)
		expect(pidIsAlive(childPid)).toBe(false)
	})

	it("revocation does not signal a TypeScript chain whose process already exited", async () => {
		const native = await getOrCreateClient(
			config("typescript-native", writeFakeServer()),
			join(fixtureDir, "native"),
			workspaceScope,
		)
		native.proc.kill()
		await native.proc.exited
		const kill = vi.spyOn(process, "kill")
		setProjectWorkspaceCodeAllowed(fixtureDir, false)

		await terminateWorkspaceTypeScriptClients()

		expect(signalAttempts(kill)).toBe(0)
	})

	it.skipIf(process.platform === "win32")(
		"revocation kills a same-group descendant that outlived the classic wrapper",
		async () => {
			const childPath = join(fixtureDir, "child.pid")
			const classic = await getOrCreateClient(
				config("typescript-language-server", writeFakeServer(), childPath),
				join(fixtureDir, "classic"),
				workspaceScope,
			)
			const parentPid = classic.proc.pid
			if (parentPid === undefined) throw new Error("classic parent PID missing")
			const childPid = Number(readFileSync(childPath, "utf-8"))
			process.kill(parentPid, "SIGKILL")
			await classic.proc.exited
			expect(pidIsAlive(childPid)).toBe(true)
			setProjectWorkspaceCodeAllowed(fixtureDir, false)

			await terminateWorkspaceTypeScriptClients()

			expect(pidIsAlive(childPid)).toBe(false)
		},
	)

	it.skipIf(process.platform === "win32")(
		"stops tracking an exited wrapper once its last descendant exits, so revocation sends no signal",
		async () => {
			const childPath = join(fixtureDir, "child.pid")
			const classic = await getOrCreateClient(
				config("typescript-language-server", writeFakeServer(), childPath),
				join(fixtureDir, "classic"),
				workspaceScope,
			)
			const parentPid = classic.proc.pid
			if (parentPid === undefined) throw new Error("classic parent PID missing")
			const childPid = Number(readFileSync(childPath, "utf-8"))
			process.kill(parentPid, "SIGKILL")
			await classic.proc.exited
			process.kill(childPid, "SIGKILL")
			await waitForPidDeath(childPid)
			// Let the group poll notice that the group is empty.
			await new Promise((resolve) => setTimeout(resolve, 750))
			const kill = vi.spyOn(process, "kill")
			setProjectWorkspaceCodeAllowed(fixtureDir, false)

			await terminateWorkspaceTypeScriptClients()

			expect(signalAttempts(kill)).toBe(0)
		},
	)

	it("revocation rejects an initializing creator with a trust-policy error", async () => {
		const creator = getOrCreateClient(
			config("typescript-native", writeFakeServer(false)),
			join(fixtureDir, "native"),
			workspaceScope,
		)
		const rejection = creator.then(
			() => undefined,
			(err: unknown) => err,
		)
		setProjectWorkspaceCodeAllowed(fixtureDir, false)

		await terminateWorkspaceTypeScriptClients()

		const err = await rejection
		expect(err).toBeInstanceOf(TypeScriptRevocationError)
		expect(err).toBeInstanceOf(TypeScriptProjectTrustError)
		expect(err).toMatchObject({ message: REVOCATION_ERROR })
	})

	it("rejects a request sent to a revoked client at once", async () => {
		const native = await getOrCreateClient(
			config("typescript-native", writeFakeServer()),
			join(fixtureDir, "native"),
			workspaceScope,
		)
		expect(native.revoked).toBe(false)
		setProjectWorkspaceCodeAllowed(fixtureDir, false)
		await terminateWorkspaceTypeScriptClients()

		expect(native.revoked).toBe(true)
		await expect(sendRequest(native, "textDocument/hover", {})).rejects.toBeInstanceOf(TypeScriptRevocationError)
		await expect(sendRequest(native, "textDocument/hover", {})).rejects.toThrow(REVOCATION_ERROR)
	})

	it("revocation rejects creators and lock waiters and clears the old era", async () => {
		const classicConfig = config("typescript-language-server", writeFakeServer(false))
		const classicRoot = join(fixtureDir, "classic")
		const creator = getOrCreateClient(classicConfig, classicRoot, workspaceScope)
		const initializingClient = getAllClients()[0]
		const cacheKey = `${classicConfig.command}:${classicRoot}`
		const originalMapGet = Map.prototype.get
		vi.spyOn(Map.prototype, "get").mockImplementation(function (this: Map<unknown, unknown>, key: unknown) {
			const value = originalMapGet.call(this, key)
			return key === cacheKey && value === initializingClient ? undefined : value
		})
		const waiter = getOrCreateClient(classicConfig, classicRoot, workspaceScope)
		vi.restoreAllMocks()
		const creatorRejected = expect(creator).rejects.toThrow(REVOCATION_ERROR)
		const waiterRejected = expect(waiter).rejects.toThrow(REVOCATION_ERROR)
		setProjectWorkspaceCodeAllowed(fixtureDir, false)

		await terminateWorkspaceTypeScriptClients()

		await creatorRejected
		await waiterRejected
		expect(getAllClients()).toEqual([])
		setProjectWorkspaceCodeAllowed(fixtureDir, true)
		const replacement = await getOrCreateClient(
			config("typescript-language-server", writeFakeServer()),
			classicRoot,
			workspaceScope,
		)
		expect(getAllClients()).toEqual([replacement])
	})

	it("shares an outstanding teardown across overlapping revocations", async () => {
		const controlled = await startControlledClient(4101)
		let allowExit = false
		const kill = vi.spyOn(process, "kill").mockImplementation((_, signal) => {
			if (signal === 0 && allowExit) throw errno("ESRCH")
			return true
		})
		setProjectWorkspaceCodeAllowed(CWD, false)

		let firstSettled = false
		let secondSettled = false
		const first = terminateWorkspaceTypeScriptClients().finally(() => {
			firstSettled = true
		})
		const second = terminateWorkspaceTypeScriptClients().finally(() => {
			secondSettled = true
		})
		const both = Promise.all([first, second])
		await new Promise((resolve) => setTimeout(resolve, 40))
		const settledBeforeRelease = [firstSettled, secondSettled]
		allowExit = true
		controlled.resolveExited()
		await both

		expect(settledBeforeRelease).toEqual([false, false])
		expect(signalAttempts(kill)).toBe(1)
	})

	it("retries a retained tree after the initial process-group signal fails", async () => {
		const controlled = await startControlledClient(4102)
		let attempts = 0
		const kill = vi.spyOn(process, "kill").mockImplementation((_, signal) => {
			if (signal === 0) throw errno("ESRCH")
			attempts++
			if (attempts === 1) throw errno("EPERM")
			return true
		})
		setProjectWorkspaceCodeAllowed(CWD, false)

		await expect(terminateWorkspaceTypeScriptClients()).rejects.toThrow(/cannot terminate/i)
		controlled.resolveExited()
		await expect(terminateWorkspaceTypeScriptClients()).resolves.toBeUndefined()
		await expect(terminateWorkspaceTypeScriptClients()).resolves.toBeUndefined()

		expect(signalAttempts(kill)).toBe(2)
	})

	it("rejects a surviving process group, then permits a later retry", async () => {
		const controlled = await startControlledClient(4103)
		let alive = true
		const kill = vi.spyOn(process, "kill").mockImplementation((_, signal) => {
			if (signal === 0 && !alive) throw errno("ESRCH")
			return true
		})
		setProjectWorkspaceCodeAllowed(CWD, false)
		vi.useFakeTimers()

		const first = terminateWorkspaceTypeScriptClients()
		const rejected = expect(first).rejects.toThrow(/timed out|survived revocation/i)
		await vi.advanceTimersByTimeAsync(5001)
		await rejected
		expect(kill.mock.calls.filter(([, signal]) => signal === 0).length).toBeGreaterThan(2)
		vi.useRealTimers()
		alive = false
		controlled.resolveExited()
		await expect(terminateWorkspaceTypeScriptClients()).resolves.toBeUndefined()

		expect(signalAttempts(kill)).toBe(2)
	})

	it("rejects an unresolved process exit, then permits a later retry", async () => {
		const controlled = await startControlledClient(4104)
		const kill = vi.spyOn(process, "kill").mockImplementation((_, signal) => {
			if (signal === 0) throw errno("ESRCH")
			return true
		})
		setProjectWorkspaceCodeAllowed(CWD, false)
		vi.useFakeTimers()

		const first = terminateWorkspaceTypeScriptClients()
		const rejected = expect(first).rejects.toThrow(/timed out/i)
		await vi.advanceTimersByTimeAsync(5001)
		await rejected
		vi.useRealTimers()
		controlled.resolveExited()
		await expect(terminateWorkspaceTypeScriptClients()).resolves.toBeUndefined()

		// The group was confirmed gone, so the retry must not signal a group id
		// that the system may have reused.
		expect(signalAttempts(kill)).toBe(1)
	})

	it("surfaces Windows taskkill failure and retries the retained tree", async () => {
		const controlled = await startControlledClient(4105)
		vi.spyOn(process, "platform", "get").mockReturnValue("win32")
		let attempts = 0
		const execFile = vi.mocked(childProcess.execFile).mockImplementation(((
			...args: Parameters<typeof childProcess.execFile>
		) => {
			attempts++
			const callback = args.at(-1) as (error: Error | null) => void
			callback(attempts === 1 ? new Error("taskkill failed") : null)
		}) as typeof childProcess.execFile)
		setProjectWorkspaceCodeAllowed(CWD, false)

		await expect(terminateWorkspaceTypeScriptClients()).rejects.toThrow(/cannot terminate/i)
		controlled.resolveExited()
		await expect(terminateWorkspaceTypeScriptClients()).resolves.toBeUndefined()

		expect(attempts).toBe(2)
		expect(execFile.mock.calls[1]?.[0]).toBe("taskkill")
		expect(execFile.mock.calls[1]?.[1]).toEqual(["/PID", "4105", "/T", "/F"])
	})

	it("reports unsupported process metadata and retries after metadata becomes available", async () => {
		const controlled = await startControlledClient(4106)
		controlled.fake.proc.pid = undefined
		const kill = vi.spyOn(process, "kill").mockImplementation((_, signal) => {
			if (signal === 0) throw errno("ESRCH")
			return true
		})
		setProjectWorkspaceCodeAllowed(CWD, false)

		await expect(terminateWorkspaceTypeScriptClients()).rejects.toThrow(/cannot terminate/i)
		controlled.fake.proc.pid = 4106
		controlled.resolveExited()
		await expect(terminateWorkspaceTypeScriptClients()).resolves.toBeUndefined()

		expect(signalAttempts(kill)).toBe(1)
	})
})

describe("LSP client reader — malformed frame resilience", () => {
	let fake: FakeProc

	beforeEach(() => {
		fake = createFakeProc()
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = {
			spawn: () => fake.proc,
		}
	})

	it("skips a bare null frame and continues processing valid frames", async () => {
		const clientPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(fake)
		const client = await clientPromise

		// Enqueue a bare `null` (valid JSON, non-object) — this used to crash
		// the reader via `"id" in null` TypeError.
		fake.enqueueRaw("null")

		// Enqueue a valid publishDiagnostics notification — reader must still
		// be alive to process it.
		const uri = "file:///tmp/lsp-client-test/foo.ts"
		fake.enqueue({
			jsonrpc: "2.0",
			method: "textDocument/publishDiagnostics",
			params: {
				uri,
				diagnostics: [
					{
						message: "test error",
						range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
						severity: 1,
					},
				],
			},
		})

		// Give the reader a moment to process
		await new Promise((r) => setTimeout(r, 200))

		// Reader survived — diagnostics were stored
		const entry = client.diagnostics.get(uri)
		expect(entry).toBeDefined()
		expect(entry?.diagnostics).toHaveLength(1)
		expect(entry?.diagnostics[0].message).toBe("test error")
	})

	it("skips a bare number frame and continues processing valid frames", async () => {
		const clientPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(fake)
		const client = await clientPromise

		// Bare number — `typeof 42 !== "object"` → skipped
		fake.enqueueRaw("42")

		const uri = "file:///tmp/lsp-client-test/bar.ts"
		fake.enqueue({
			jsonrpc: "2.0",
			method: "textDocument/publishDiagnostics",
			params: { uri, diagnostics: [] },
		})

		await new Promise((r) => setTimeout(r, 200))

		// Reader survived — empty diagnostics entry was stored
		expect(client.diagnostics.has(uri)).toBe(true)
		expect(client.diagnostics.get(uri)?.diagnostics).toHaveLength(0)
	})

	it("skips an unparseable JSON frame and continues processing valid frames", async () => {
		const clientPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(fake)
		const client = await clientPromise

		// Invalid JSON body
		fake.enqueueRaw("{not valid json}")

		const uri = "file:///tmp/lsp-client-test/baz.ts"
		fake.enqueue({
			jsonrpc: "2.0",
			method: "textDocument/publishDiagnostics",
			params: {
				uri,
				diagnostics: [
					{ message: "after garbage", range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } } },
				],
			},
		})

		await new Promise((r) => setTimeout(r, 200))

		// Reader survived — diagnostics were stored
		const entry = client.diagnostics.get(uri)
		expect(entry).toBeDefined()
		expect(entry?.diagnostics[0].message).toBe("after garbage")
	})

	it("resolves diagnosticWaiters when publishDiagnostics uses equivalent percent-encoding", async () => {
		const clientPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(fake)
		const client = await clientPromise

		const cases = [
			{ filePath: "/tmp/café.go", serverUri: "file:///tmp/caf%c3%a9.go", message: "lowercase hex" },
			{ filePath: "/tmp/~tilde.go", serverUri: "file:///tmp/%7Etilde.go", message: "encoded unreserved" },
		]

		for (const c of cases) {
			const canonicalUri = fileToUri(c.filePath)
			let resolved = false
			const waiterPromise = new Promise<void>((resolve) => {
				const waiters = client.diagnosticWaiters.get(canonicalUri) ?? new Set()
				waiters.add({
					snapshot: 0,
					resolve: () => {
						resolved = true
						resolve()
					},
				})
				client.diagnosticWaiters.set(canonicalUri, waiters)
			})

			fake.enqueue({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					uri: c.serverUri,
					diagnostics: [
						{ message: c.message, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
					],
				},
			})

			await Promise.race([
				waiterPromise,
				new Promise((_, reject) => setTimeout(() => reject(new Error(`waiter timed out for ${c.serverUri}`)), 1000)),
			])
			expect(resolved).toBe(true)
			expect(client.diagnostics.get(canonicalUri)?.diagnostics[0].message).toBe(c.message)
		}
	})

	it("processes multiple valid frames interleaved with malformed ones", async () => {
		// Raw console writes corrupt the interactive TUI — the skip path must
		// route through debuglog ("kimchi:lsp"), never console.error.
		const consoleSpy = vi.spyOn(console, "error")
		const clientPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(fake)
		const client = await clientPromise

		const uri1 = "file:///tmp/lsp-client-test/a.ts"
		const uri2 = "file:///tmp/lsp-client-test/b.ts"

		// Valid → garbage → valid → non-object → valid
		fake.enqueue({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: uri1, diagnostics: [] } })
		fake.enqueueRaw("garbage content")
		fake.enqueue({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: uri2, diagnostics: [] } })
		fake.enqueueRaw("null")
		fake.enqueue({
			jsonrpc: "2.0",
			method: "textDocument/publishDiagnostics",
			params: {
				uri: uri1,
				diagnostics: [
					{ message: "updated", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
				],
			},
		})

		await new Promise((r) => setTimeout(r, 300))

		// All three valid frames were processed; garbage and null were skipped
		expect(client.diagnostics.get(uri1)?.diagnostics[0].message).toBe("updated")
		expect(client.diagnostics.has(uri2)).toBe(true)
		expect(consoleSpy).not.toHaveBeenCalled()
	})
})

describe("LSP client reader — zombie cleanup on crash", () => {
	let fake: FakeProc

	beforeEach(() => {
		fake = createFakeProc()
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = {
			spawn: () => fake.proc,
		}
	})

	it("removes the client from the registry when the reader crashes", async () => {
		const clientPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(fake)
		const client = await clientPromise

		// Verify client is registered
		expect(getAllClients()).toHaveLength(1)

		// Start a pending request so we can verify it gets rejected
		const requestPromise = sendRequest(client, "textDocument/hover", {}).catch(() => "rejected")

		// Crash the reader by erroring the stdout stream
		fake.errorStdout(new Error("simulated stream error"))

		// Wait for the rejection to propagate
		const result = await Promise.race([
			requestPromise,
			new Promise<string>((r) => setTimeout(() => r("timeout"), 2000)),
		])

		expect(result).toBe("rejected")

		// Give the catch block a moment to clean up
		await new Promise((r) => setTimeout(r, 100))

		// Zombie client should be removed — next getOrCreateClient would spawn fresh
		expect(getAllClients()).toHaveLength(0)
		// Process should have been killed
		expect(fake.isKilled()).toBe(true)
	})
})

describe("dead server pipe (EPIPE) resilience", () => {
	// Regression (crash report, harness v1.21.0): the typescript-native server
	// died mid-session; the next tool result ran refreshFile → didOpen, and
	// Bun threw EPIPE synchronously from proc.stdin.write. The raw rejection
	// escaped as an unhandled rejection and Bun treated it as fatal — the
	// whole harness crashed. Invariants at this seam:
	//   1. a failed write rejects with a labelled "pipe closed" error, and
	//   2. the failed write evicts the corpse so the next getOrCreateClient
	//      respawns a fresh server instead of handing out the dead one.
	const epipe = Object.assign(new Error("EPIPE: broken pipe, write"), {
		code: "EPIPE",
		errno: -32,
		syscall: "write",
	})

	let fakes: FakeProc[]

	beforeEach(() => {
		fakes = []
		// One fake proc per spawn so the respawn assertion can observe a
		// genuinely fresh chain.
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = {
			spawn: () => {
				const f = createFakeProc()
				fakes.push(f)
				return f.proc
			},
			file: (p: string) => ({ text: async () => `// content of ${p}` }),
		}
	})

	/** Corrupt stdin the way a dead server does: Bun throws EPIPE
	 *  synchronously from stdin.write once the child process is gone. */
	function killStdin(fake: FakeProc): void {
		fake.proc.stdin.write = () => {
			throw epipe
		}
	}

	async function startChain(): Promise<LspClient> {
		const clientPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(fakes[fakes.length - 1])
		return clientPromise
	}

	it("labels the write error and evicts the client when sendNotification hits a dead server", async () => {
		const client = await startChain()
		killStdin(fakes[0])

		await expect(
			sendNotification(client, "textDocument/didOpen", { textDocument: { uri: fileToUri(`${CWD}/f0.ts`) } }),
		).rejects.toThrow(/pipe closed/)
		// The original transport error survives as `cause` — code/errno/syscall
		// and the stack stay available to upstream classifiers and logs.
		await expect(
			sendNotification(client, "textDocument/didOpen", { textDocument: { uri: fileToUri(`${CWD}/f0.ts`) } }),
		).rejects.toMatchObject({ cause: epipe })

		// The corpse must not stay registered: otherwise the next file op keeps
		// writing into the dead pipe instead of respawning a fresh server.
		expect(getAllClients()).toHaveLength(0)
		expect(fakes[0].isKilled()).toBe(true)
	})

	it("rejects refreshFile cleanly (didOpen route) instead of leaking an unhandled rejection", async () => {
		const client = await startChain()
		killStdin(fakes[0])

		// The crash route: a tool result syncing a file the dead server never
		// opened. The rejection must stay a normal promise rejection — vitest
		// fails the run if it escapes as an unhandled rejection.
		await expect(refreshFile(client, `${CWD}/never-opened.ts`)).rejects.toThrow(/pipe closed/)
		expect(getAllClients()).toHaveLength(0)
	})

	it("labels the write error and evicts the client when sendRequest hits a dead server", async () => {
		const client = await startChain()
		killStdin(fakes[0])

		await expect(sendRequest(client, "textDocument/hover", {})).rejects.toThrow(/pipe closed/)
		expect(getAllClients()).toHaveLength(0)
		expect(fakes[0].isKilled()).toBe(true)
	})

	describe("after trust revocation", () => {
		/** The revocation lands while the write is in progress. */
		function revokeDuringWrite(fake: FakeProc, client: LspClient): void {
			fake.proc.stdin.write = () => {
				client.revoked = true
				throw epipe
			}
		}

		it("rejects a notification with the revocation error when revocation lands during the write", async () => {
			const client = await startChain()
			revokeDuringWrite(fakes[0], client)

			await expect(
				sendNotification(client, "textDocument/didOpen", { textDocument: { uri: fileToUri(`${CWD}/f0.ts`) } }),
			).rejects.toBeInstanceOf(TypeScriptRevocationError)
		})

		it("rejects a request with the revocation error when revocation lands during the write", async () => {
			const client = await startChain()
			revokeDuringWrite(fakes[0], client)

			await expect(sendRequest(client, "textDocument/hover", {})).rejects.toBeInstanceOf(TypeScriptRevocationError)
		})

		it("rejects refreshFile on a revoked client before writing anything", async () => {
			const client = await startChain()
			const writesBefore = fakes[0].written.length
			client.revoked = true

			await expect(refreshFile(client, `${CWD}/never-opened.ts`)).rejects.toBeInstanceOf(TypeScriptRevocationError)
			await expect(
				sendNotification(client, "textDocument/didOpen", { textDocument: { uri: fileToUri(`${CWD}/f0.ts`) } }),
			).rejects.toThrow("TypeScript LSP stopped because project trust was revoked.")
			expect(fakes[0].written.length).toBe(writesBefore)
		})
	})

	it("respawns a fresh server on the next getOrCreateClient after a write failure", async () => {
		const dead = await startChain()
		killStdin(fakes[0])
		await sendRequest(dead, "textDocument/hover", {}).catch(() => {})
		expect(getAllClients()).toHaveLength(0)

		const fresh = await startChain()
		expect(fresh).not.toBe(dead)
		expect(getAllClients()).toHaveLength(1)

		// The fresh chain is fully functional: didOpen reaches the new server.
		await ensureFileOpen(fresh, `${CWD}/f0.ts`)
		expect(fakes[1].written.some((w) => w.includes('"textDocument/didOpen"'))).toBe(true)
	})

	it("evicts the client when the reply to a server-initiated request hits a dead pipe", async () => {
		// Third write site: the reader's null reply to server-initiated requests
		// (workspace/configuration, window/workDoneProgress/create) must get the
		// same teardown as sendRequest/sendNotification — otherwise a pipe that
		// breaks exactly there leaves the corpse registered until stdout EOF
		// happens to fire. A real consumer request stays pending across the
		// failed reply write, so teardown must reject it too.
		const client = await startChain()
		const pending = sendRequest(client, "textDocument/hover", {}).catch(() => "rejected")
		killStdin(fakes[0])

		fakes[0].enqueue({ jsonrpc: "2.0", id: 7, method: "workspace/configuration", params: {} })

		const result = await Promise.race([pending, new Promise<string>((r) => setTimeout(() => r("timeout"), 2000))])
		expect(result).toBe("rejected")
		// Give the async reply-write catch a moment to run the teardown.
		await new Promise((r) => setTimeout(r, 100))

		expect(getAllClients()).toHaveLength(0)
		expect(fakes[0].isKilled()).toBe(true)
	})

	it("survives an errored stderr stream without leaking an unhandled rejection", async () => {
		// closeDeadClient's kill can race an in-flight stderr read; the errored
		// stream must not escape the drain IIFE as an unhandled rejection
		// (fatal in Bun — the exact crash class this module guards against).
		const client = await startChain()
		fakes[0].errorStderr(new Error("simulated stderr stream error"))
		await new Promise((r) => setTimeout(r, 100))

		// The chain itself is unaffected: writes still work.
		await expect(
			sendNotification(client, "textDocument/didOpen", { textDocument: { uri: fileToUri(`${CWD}/f0.ts`) } }),
		).resolves.toBeUndefined()
	})

	it("survives a reader crash racing a failed write (double teardown)", async () => {
		// Both death paths fire for the same chain: closeDeadClient must be
		// idempotent — double kill() and identity-checked registry removal
		// must not throw, and the corpse must be gone either way.
		const client = await startChain()
		const pending = sendRequest(client, "textDocument/hover", {}).catch(() => "rejected")
		killStdin(fakes[0])

		const notification = sendNotification(client, "textDocument/didOpen", {
			textDocument: { uri: fileToUri(`${CWD}/f0.ts`) },
		}).catch(() => "n-failed")
		fakes[0].errorStdout(new Error("simulated reader crash"))

		expect(await Promise.all([pending, notification])).toEqual(["rejected", "n-failed"])
		await new Promise((r) => setTimeout(r, 100))

		expect(getAllClients()).toHaveLength(0)
		// Both teardowns ran — the second kill is the point: it must not throw.
		expect(fakes[0].killCount()).toBe(2)
	})

	it("labels the error and evicts when only flush() rejects (write buffered OK)", async () => {
		// Bun's FileSink buffers writes; on some versions/paths the EPIPE
		// surfaces from flush() instead of write() — the write itself returns
		// normally. That variant exercises the await inside writeMessage's try
		// block; pin it so a refactor can't silently unguard it.
		const client = await startChain()
		fakes[0].proc.stdin.flush = () => Promise.reject(epipe)

		await expect(
			sendNotification(client, "textDocument/didOpen", { textDocument: { uri: fileToUri(`${CWD}/f0.ts`) } }),
		).rejects.toThrow(/pipe closed/)
		expect(getAllClients()).toHaveLength(0)
		expect(fakes[0].isKilled()).toBe(true)
	})

	it("rejects sendRequest without hanging when kill() throws during teardown", async () => {
		// Review (hardening): if kill() ever throws inside closeDeadClient,
		// sendRequest's write-catch has already cleared the timeout — an
		// escaping throw would leave the caller's promise unsettled forever and
		// surface as an unhandled rejection (fatal in Bun). kill() never throws
		// in real Bun today; this is insurance against runtime drift.
		const client = await startChain()
		fakes[0].setKillThrows(new Error("EPERM: operation not permitted"))
		killStdin(fakes[0])

		const result = await Promise.race([
			sendRequest(client, "textDocument/hover", {}).then(
				() => "settled without error" as const,
				(err) => `rejected: ${(err as Error).message}`,
			),
			new Promise((r) => setTimeout(() => r("hung"), 1500)),
		])
		expect(result).toMatch(/^rejected:/)
		expect(getAllClients()).toHaveLength(0)
	})
})

describe("splitStderrLines", () => {
	it("emits complete lines and keeps the trailing partial line buffered", () => {
		expect(splitStderrLines("first\nsecond\npar")).toEqual({ lines: ["first", "second"], rest: "par" })
		expect(splitStderrLines("tail\n")).toEqual({ lines: ["tail"], rest: "" })
		expect(splitStderrLines("")).toEqual({ lines: [], rest: "" })
		// A crash dump without a trailing newline stays buffered until done.
		expect(splitStderrLines("no newline at all")).toEqual({ lines: [], rest: "no newline at all" })
	})
})

describe("openFiles LRU bound", () => {
	let fake: FakeProc

	beforeEach(() => {
		fake = createFakeProc()
		// ensureFileOpen/refreshFile read file contents via Bun.file — stub it
		// alongside spawn so no real filesystem access happens.
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = {
			spawn: () => fake.proc,
			file: (p: string) => ({ text: async () => `// content of ${p}` }),
		}
	})

	async function makeClient() {
		const clientPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(fake)
		return clientPromise
	}

	it("evicts the least-recently-opened document beyond OPEN_DOCS_MAX with didClose", async () => {
		const client = await makeClient()
		const overflow = 5
		for (let i = 0; i < OPEN_DOCS_MAX + overflow; i++) {
			await ensureFileOpen(client, `${CWD}/f${i}.ts`)
		}

		expect(client.openFiles.size).toBe(OPEN_DOCS_MAX)
		// The first `overflow` documents are the ones evicted.
		for (let i = 0; i < overflow; i++) {
			expect(client.openFiles.has(fileToUri(`${CWD}/f${i}.ts`))).toBe(false)
		}
		for (let i = overflow; i < OPEN_DOCS_MAX + overflow; i++) {
			expect(client.openFiles.has(fileToUri(`${CWD}/f${i}.ts`))).toBe(true)
		}
		// Each eviction notified the server with didClose.
		const didCloses = fake.written.filter((w) => w.includes('"textDocument/didClose"'))
		expect(didCloses).toHaveLength(overflow)
		expect(didCloses[0]).toContain(fileToUri(`${CWD}/f0.ts`))
	})

	it("drops cached diagnostics when a document is evicted", async () => {
		const client = await makeClient()
		const evictedUri = fileToUri(`${CWD}/f0.ts`)
		await ensureFileOpen(client, `${CWD}/f0.ts`)
		client.diagnostics.set(evictedUri, {
			diagnostics: [
				{ message: "old diag", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
			],
			version: 1,
		})
		for (let i = 1; i <= OPEN_DOCS_MAX; i++) {
			await ensureFileOpen(client, `${CWD}/f${i}.ts`)
		}

		expect(client.openFiles.has(evictedUri)).toBe(false)
		expect(client.diagnostics.has(evictedUri)).toBe(false)
	})

	it("refreshFile bumps recency so a refreshed document survives eviction", async () => {
		const client = await makeClient()
		for (let i = 0; i < OPEN_DOCS_MAX; i++) {
			await ensureFileOpen(client, `${CWD}/f${i}.ts`)
		}
		// Refreshing f0 makes it the most-recently-used document.
		await refreshFile(client, `${CWD}/f0.ts`)
		// Opening one more forces exactly one eviction: f1 (the new oldest),
		// not f0 (just refreshed).
		await ensureFileOpen(client, `${CWD}/new.ts`)

		expect(client.openFiles.has(fileToUri(`${CWD}/f0.ts`))).toBe(true)
		expect(client.openFiles.has(fileToUri(`${CWD}/f1.ts`))).toBe(false)
		expect(client.openFiles.size).toBe(OPEN_DOCS_MAX)
	})
})

describe("chain cap (MAX_CHAINS)", () => {
	const fakes: FakeProc[] = []

	beforeEach(() => {
		fakes.length = 0
		// One fake proc per spawn so each chain can be asserted on separately.
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = {
			spawn: () => {
				const f = createFakeProc()
				fakes.push(f)
				return f.proc
			},
		}
	})

	async function makeClientAt(cwd: string) {
		// Bun.spawn runs synchronously inside getOrCreateClient, so the fake
		// for this chain is appended to `fakes` before the promise returns.
		const spawnIndex = fakes.length
		const clientPromise = getOrCreateClient(FAKE_CONFIG, cwd, SCOPE)
		await answerInitialize(fakes[spawnIndex])
		return clientPromise
	}

	it("spawning past MAX_CHAINS evicts the least-recently-active idle chain", async () => {
		vi.useFakeTimers()
		try {
			const a = await makeClientAt(`${CWD}/a`)
			const b = await makeClientAt(`${CWD}/b`)
			// A is the oldest by far; B recent.
			a.lastActivity = 1_000
			b.lastActivity = 2_000

			await makeClientAt(`${CWD}/c`)

			// Registry converges back to MAX_CHAINS: A evicted, B and C live.
			expect(
				getAllClients()
					.map((cl) => cl.cwd)
					.sort(),
			).toEqual([`${CWD}/b`, `${CWD}/c`])
			// Eviction rejects nothing (A had no pending requests) and kills A's
			// process after the grace timer — B and C stay alive.
			expect(fakes[0].isKilled()).toBe(false)
			vi.advanceTimersByTime(LSP_EVICT_GRACE_MS + 100)
			expect(fakes[0].isKilled()).toBe(true)
			expect(fakes[1].isKilled()).toBe(false)
			expect(fakes[2].isKilled()).toBe(false)
		} finally {
			vi.useRealTimers()
		}
	})

	it("never evicts a chain with in-flight requests; exceeds the cap instead", async () => {
		const a = await makeClientAt(`${CWD}/a`)
		const b = await makeClientAt(`${CWD}/b`)
		a.lastActivity = 1_000
		b.lastActivity = 2_000
		// Both chains are busy — their hover requests are never answered.
		const busyA = sendRequest(a, "textDocument/hover", {}).catch(() => "rejected")
		const busyB = sendRequest(b, "textDocument/hover", {}).catch(() => "rejected")

		await makeClientAt(`${CWD}/c`)

		// No eviction: all three chains live, cap exceeded temporarily.
		expect(getAllClients()).toHaveLength(MAX_CHAINS + 1)
		expect(fakes[0].isKilled()).toBe(false)
		expect(fakes[1].isKilled()).toBe(false)
		// Cleanup settles the dangling requests.
		shutdownAll()
		await busyA
		await busyB
	})
})

describe("idle client reaper", () => {
	let fake: FakeProc

	beforeEach(() => {
		fake = createFakeProc()
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = {
			spawn: () => fake.proc,
		}
	})

	async function makeClient() {
		const clientPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(fake)
		return clientPromise
	}

	it("reaps only chains idle past the threshold", async () => {
		const client = await makeClient()
		client.lastActivity = 1_000_000
		const evicted: string[] = []
		const now = 1_000_000 + LSP_IDLE_EVICT_MS

		// Idle exactly at the threshold → reaped.
		expect(reapIdleClients(now, LSP_IDLE_EVICT_MS, (c) => void evicted.push(c.name))).toBe(1)
		expect(evicted).toEqual([client.name])

		// Recent activity → kept.
		client.lastActivity = now
		expect(reapIdleClients(now + 1000, LSP_IDLE_EVICT_MS, (c) => void evicted.push(c.name))).toBe(0)
	})

	it("never reaps a chain with in-flight requests or diagnostic waiters", async () => {
		const client = await makeClient()
		client.lastActivity = 0 // ancient

		client.pendingRequests.set(1, { resolve: () => {}, reject: () => {}, method: "textDocument/hover" })
		expect(reapIdleClients(Date.now(), LSP_IDLE_EVICT_MS, () => {})).toBe(0)
		client.pendingRequests.clear()

		const uri = fileToUri(`${CWD}/waited.ts`)
		client.diagnosticWaiters.set(uri, new Set([{ snapshot: 0, resolve: () => {} }]))
		expect(reapIdleClients(Date.now(), LSP_IDLE_EVICT_MS, () => {})).toBe(0)
		client.diagnosticWaiters.clear()

		expect(reapIdleClients(Date.now(), LSP_IDLE_EVICT_MS, () => {})).toBe(1)
	})

	it("sweeps an idle chain end-to-end: reaped at the threshold, killed after grace", async () => {
		vi.useFakeTimers()
		try {
			await makeClient()
			expect(getAllClients()).toHaveLength(1)

			// 14 minutes idle: every sweep keeps the chain (threshold is 15).
			vi.advanceTimersByTime(LSP_IDLE_EVICT_MS - LSP_REAPER_SWEEP_MS)
			expect(getAllClients()).toHaveLength(1)
			expect(fake.isKilled()).toBe(false)

			// Past the threshold: the next sweep reaps, the grace timer kills.
			vi.advanceTimersByTime(2 * LSP_REAPER_SWEEP_MS + LSP_EVICT_GRACE_MS + 1_000)
			expect(getAllClients()).toHaveLength(0)
			expect(fake.isKilled()).toBe(true)
		} finally {
			vi.useRealTimers()
		}
	})

	it("keeps an active chain alive across sweeps", async () => {
		vi.useFakeTimers()
		try {
			const client = await makeClient()
			for (let i = 0; i < 5; i++) {
				// Simulate periodic tool activity: never idle for a full threshold.
				vi.advanceTimersByTime(LSP_IDLE_EVICT_MS - 60_000)
				client.lastActivity = Date.now()
			}
			expect(getAllClients()).toHaveLength(1)
			expect(fake.isKilled()).toBe(false)
		} finally {
			vi.useRealTimers()
		}
	})
})

describe("eviction/respawn lifecycle races", () => {
	const fakes: FakeProc[] = []

	beforeEach(() => {
		fakes.length = 0
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = {
			spawn: () => {
				const f = createFakeProc()
				fakes.push(f)
				return f.proc
			},
		}
	})

	async function makeClientAt(cwd: string) {
		const spawnIndex = fakes.length
		const clientPromise = getOrCreateClient(FAKE_CONFIG, cwd, SCOPE)
		await answerInitialize(fakes[spawnIndex])
		return clientPromise
	}

	it("a dying chain's exited handler must not remove a same-key respawn from the registry", async () => {
		// Race from the review: evictClient drops the registry entries while the
		// process lives through the grace window; a same-key getOrCreateClient
		// respawns in that window; when the old process finally exits, its
		// exited handler ran `clients.delete(key)` by name and removed the
		// healthy respawn from every registry — orphaned process, permanently
		// invisible to the reaper and shutdownAll.
		//
		// The old proc's exited promise must be controlled BEFORE spawn — the
		// client attaches its exited handler synchronously in getOrCreateClient.
		let resolveOldExited: (() => void) | undefined
		const oldExited = new Promise<void>((r) => {
			resolveOldExited = r
		})
		const oldFake = createFakeProc()
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(oldFake.proc as any).exited = oldExited
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = { spawn: () => oldFake.proc }
		const oldPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(oldFake)
		const old = await oldPromise

		evictClient(old)

		// Same-key respawn during the grace window: the old process is still
		// alive (its exited promise hasn't resolved).
		const freshFake = createFakeProc()
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = { spawn: () => freshFake.proc }
		const freshPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(freshFake)
		const fresh = await freshPromise
		expect(fresh).not.toBe(old)

		// The evicted process exits now (grace SIGTERM landed).
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(oldFake.proc as any).exitCode = 143
		resolveOldExited?.()
		await new Promise((r) => setTimeout(r, 10))

		// The respawn stays registered — this is the FAILING assertion before
		// identity-checked deletes.
		expect(getAllClients()).toContain(fresh)
		expect(getAllClients()).toHaveLength(1)
	})

	it("never evicts a chain with in-flight lifecycle work (file reads, timed waits)", async () => {
		// Race from the review: ensureFileOpen/refreshFile await `Bun.file(...)`
		// reads and lsp_diagnostics awaits a bare `setTimeout` — neither
		// registers a pendingRequest nor a diagnosticWaiter, so the old
		// evictable filter treated the chain as idle and SIGTERMed it mid-span.
		const a = await makeClientAt(`${CWD}/a`)
		const b = await makeClientAt(`${CWD}/b`)
		a.lastActivity = 1_000
		b.lastActivity = 2_000
		// Simulate lifecycle work on A (e.g. a file read inside ensureFileOpen;
		// without the fix A would be the evictable LRU chain).
		const endWork = beginClientWork(a)

		await makeClientAt(`${CWD}/c`)

		// A is busy: eviction falls to the next-LRU idle chain (B), not A.
		const cwds = getAllClients()
			.map((cl) => cl.cwd)
			.sort()
		expect(cwds).toEqual([`${CWD}/a`, `${CWD}/c`])
		expect(fakes[0].isKilled()).toBe(false) // A's process untouched

		endWork()
	})

	it("never evicts a chain that is still initializing (project-load wait)", async () => {
		// Race from the review: a chain mid-init (creator suspended at `await
		// client.projectLoaded` — mechanism documented at getOrCreateClient's
		// init span) looked idle to the cap filter, and the creating caller got
		// a dead client back as a normal success.
		//
		// Actor 1: chain A mid-init (initialize answered, no $/progress end).
		const { clientPromise: aPromise, fake: fakeA } = await startMidInitChain(`${CWD}/a`)
		const aRegistered = getAllClients().find((cl) => cl.cwd === `${CWD}/a`)
		if (!aRegistered) throw new Error("chain A not registered")
		aRegistered.lastActivity = 1_000 // oldest by far → pre-fix LRU victim

		// Actor 2: chain B fully initialized and idle, more recently active.
		await makeClientAt(`${CWD}/b`)

		// Actor 3: a tool touches root C — the cap check runs with A mid-init.
		await makeClientAt(`${CWD}/c`)

		// A is busy (init span): eviction falls to the next-LRU idle chain B.
		const cwds = getAllClients()
			.map((cl) => cl.cwd)
			.sort()
		expect(cwds).toEqual([`${CWD}/a`, `${CWD}/c`])
		expect(fakeA.isKilled()).toBe(false)

		// A's project load completes → the creator must resolve with a live
		// client, not a chain whose process was killed mid-startup.
		fakeA.enqueue({
			jsonrpc: "2.0",
			method: "$/progress",
			params: { token: "load", value: { kind: "end" } },
		})
		const a = await aPromise
		expect(fakeA.isKilled()).toBe(false)
		expect(getAllClients()).toContain(a)
	})

	it("the reaper skips chains with in-flight lifecycle work", async () => {
		const client = await makeClientAt(CWD)
		client.lastActivity = 0 // ancient

		const endWork = beginClientWork(client)
		const evicted: string[] = []
		expect(reapIdleClients(Date.now(), LSP_IDLE_EVICT_MS, (c) => void evicted.push(c.name))).toBe(0)
		endWork()

		// Once the span ends the ancient chain is reaped normally.
		expect(reapIdleClients(Date.now(), LSP_IDLE_EVICT_MS, (c) => void evicted.push(c.name))).toBe(1)
		expect(evicted).toEqual([client.name])
	})

	it("closeDeadClient fails creators parked on projectLoaded instead of stranding them", async () => {
		// Review (moderate): a write failure mid-creation evicted the chain but
		// never settled projectLoaded — the creator stayed parked for the full
		// 15s timeout and then resolved with an unregistered corpse. Awaiting
		// creators must throw (the invariant shutdownAll enforces), not receive
		// a dead chain as a normal success.
		const { clientPromise, fake } = await startMidInitChain(CWD)

		// Corrupt stdin the way a dead server does (EPIPE on write) and fail a
		// notification on the mid-creation chain to trigger closeDeadClient.
		const epipe = Object.assign(new Error("EPIPE: broken pipe, write"), { code: "EPIPE" })
		const midClient = getAllClients().find((cl) => cl.cwd === CWD)
		if (!midClient)
			throw new Error("mid-creation client not registered")
			// biome-ignore lint/suspicious/noExplicitAny: test-only stdin corruption
		;(midClient.proc.stdin as any).write = () => {
			throw epipe
		}
		await sendNotification(midClient, "textDocument/didOpen", {
			textDocument: { uri: fileToUri(`${CWD}/f.ts`) },
		}).catch(() => {})

		// The parked creator must reject (fast), not resolve with a corpse.
		const outcome = await Promise.race([
			clientPromise.then(
				() => "resolved with a client" as const,
				(err) => `rejected: ${(err as Error).message}`,
			),
			new Promise((r) => setTimeout(() => r("still parked after 2s"), 2000)),
		])
		expect(outcome).toMatch(/^rejected:/)
		// The corpse is gone either way; the next caller respawns fresh.
		expect(getAllClients()).toHaveLength(0)
		expect(fake.isKilled()).toBe(true)
	})

	it("a server exit mid-init rejects the awaiting creator instead of resolving a corpse", async () => {
		// Review (moderate, sibling site): the exited handler used to RESOLVE
		// projectLoaded — a server dying between initialize and $/progress end
		// handed the creating caller a dead chain as a normal success. Small
		// writes to dead pipes are silently swallowed in real Bun, so exit is
		// the only death signal for that class of crash.
		let resolveExited: (() => void) | undefined
		const exited = new Promise<void>((r) => {
			resolveExited = r
		})
		const exitedFake = createFakeProc()
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(exitedFake.proc as any).exited = exited
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = { spawn: () => exitedFake.proc }

		const clientPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await Promise.resolve()
		await Promise.resolve()
		const initReq = parseWrittenRequest(exitedFake.written[0])
		if (!initReq) throw new Error("no initialize request written")
		exitedFake.enqueue({ jsonrpc: "2.0", id: initReq.id, result: { capabilities: {} } })
		await new Promise((r) => setTimeout(r, 20)) // creator parks on projectLoaded

		// The server dies on its own mid-init.
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(exitedFake.proc as any).exitCode = 1
		resolveExited?.()

		await expect(clientPromise).rejects.toThrow(/LSP server exited/)
		expect(getAllClients()).toHaveLength(0)
	})

	/** A fake proc whose `exited` promise resolves when killed, like a real
	 *  process. The default fake's `exited` never settles, so the exited
	 *  handlers (registry removal, projectLoaded settle) never run in tests
	 *  that kill. Pushed onto the describe-level `fakes` array. */
	function spawnKillAwareFake(): FakeProc {
		const f = createFakeProc()
		const originalKill = f.proc.kill.bind(f.proc)
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(f.proc as any).exited = new Promise<void>((resolveExited) => {
			f.proc.kill = () => {
				resolveExited()
				originalKill()
			}
		})
		fakes.push(f)
		return f
	}

	/** Start a chain and park it mid-init: initialize answered, NO $/progress
	 *  end — the creator stays suspended at `await client.projectLoaded`.
	 *  Same microtask-tick contract as answerInitialize: the initialize
	 *  request is written synchronously inside getOrCreateClient. */
	async function startMidInitChain(cwd: string) {
		const spawnIndex = fakes.length
		const clientPromise = getOrCreateClient(FAKE_CONFIG, cwd, SCOPE)
		const fake = fakes[spawnIndex]
		await Promise.resolve()
		await Promise.resolve()
		const initReq = parseWrittenRequest(fake.written[0])
		if (!initReq) throw new Error("no initialize request written")
		fake.enqueue({ jsonrpc: "2.0", id: initReq.id, result: { capabilities: {} } })
		// Let the creator reach the projectLoaded wait.
		await new Promise((r) => setTimeout(r, 20))
		return { clientPromise, fake }
	}

	it("shutdownAll rejects an in-flight init instead of resolving with a dead chain", async () => {
		// Race: shutdownAll kills a chain whose creator is suspended at `await
		// client.projectLoaded`. The exited handler used to RESOLVE the wait, so
		// the creating caller received a dead chain as a normal success — while
		// mid-initialize chains cleanly threw "LSP shutdown".
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = { spawn: () => spawnKillAwareFake().proc }

		// Chain A mid-init: initialize answered, NO $/progress end.
		const { clientPromise: aPromise } = await startMidInitChain(CWD)

		// Shutdown while the creator is suspended on projectLoaded.
		noteSessionStart()
		noteSessionEnd()

		// The awaiting creator must throw, not resolve with a dead chain.
		await expect(aPromise).rejects.toThrow("LSP shutdown")
	})

	it("after shutdownAll, a same-key caller spawns a fresh chain instead of awaiting the dead one", async () => {
		// Race: shutdownAll cleared `clients` but not `clientLocks`, so a
		// same-key getOrCreateClient found the stale lock, awaited the dying
		// creator, and received the dead chain — breaking the lazy-respawn
		// invariant documented at the reader-crash cleanup.
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = { spawn: () => spawnKillAwareFake().proc }

		// Chain A mid-init: initialize answered, NO $/progress end.
		const { clientPromise: deadPromise, fake: fakeA } = await startMidInitChain(CWD)
		deadPromise.catch(() => {}) // rejects post-fix; unhandled rejections fail the run

		// Shutdown kills A and tears down its lock era.
		noteSessionStart()
		noteSessionEnd()

		// Same-key retry: must spawn a fresh chain, not await the dying creator.
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = { spawn: () => spawnKillAwareFake().proc }
		const retry = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		if (!fakes[1]) throw new Error("retry did not spawn a fresh chain")
		await answerInitialize(fakes[1])
		const client = await retry

		expect(fakes[1]).toBeDefined()
		expect(client.proc).not.toBe(fakeA.proc)
		expect(fakeA.isKilled()).toBe(true)
		// The dying creator's cleanup runs after the respawn registered; its
		// identity-checked deletes must not drop the fresh chain.
		expect(getAllClients()).toContain(client)
	})

	it("a stale file lock from a shutdown chain cannot drop a fresh chain's lock", async () => {
		// Race: shutdownAll never cleared fileOperationLocks, so a respawned
		// same-key chain's ensureFileOpen awaited the DEAD chain's lock and
		// returned without sending didOpen. And once shutdownAll clears the
		// locks, a dying chain's by-key finally delete could drop a fresh
		// chain's replacement lock — deletes must be identity-checked.
		const FILE = `${CWD}/era.ts`
		const FILE_URI = fileToUri(FILE)
		let fileCalls = 0
		const gates: Array<() => void> = []
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = {
			spawn: () => spawnKillAwareFake().proc,
			file: (p: string) => {
				fileCalls++
				return {
					text: () =>
						new Promise<string>((resolve) => {
							gates.push(() => resolve(`// content of ${p}`))
						}),
				}
			},
		}

		// (1) Chain A fully initialized; its file open is parked on gate 1.
		const aPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(fakes[0])
		const a = await aPromise
		const open1 = ensureFileOpen(a, FILE)
		await Promise.resolve()
		expect(fileCalls).toBe(1)

		// (2) Shutdown: post-fix this clears the stale file lock.
		noteSessionStart()
		noteSessionEnd()

		// (3) Fresh chain A' on the same key, full handshake.
		const retry = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		if (!fakes[1]) throw new Error("retry did not spawn a fresh chain")
		await answerInitialize(fakes[1])
		const aPrime = await retry
		expect(aPrime).not.toBe(a)

		// (4) The stale lock is gone: this open creates a NEW lock (Bun.file
		// call #2, gate 2) instead of awaiting the dead chain's lock.
		const open2 = ensureFileOpen(aPrime, FILE)

		// (5) Release gate 1 and let the dying chain's open settle, so its
		// finally runs NOW. With by-key deletes it would drop A''s live lock.
		gates[0]()
		await open1.catch(() => {})

		// (6) A same-file open arriving AFTER the dead finally must still find
		// open2's lock (identity-checked delete) and await it — not start a
		// third read. Assert before releasing gate 2 so a spurious third read
		// fails here instead of parking on an unreleased gate.
		const open3 = ensureFileOpen(aPrime, FILE)
		await Promise.resolve()
		expect(fileCalls).toBe(2)

		// (7) Release gate 2.
		gates[1]?.()
		await Promise.all([open2, open3])

		// open2 really opened the file on the fresh chain (pre-fix the stale
		// lock made it return without sending didOpen).
		expect(aPrime.openFiles.has(FILE_URI)).toBe(true)
	})
})

describe("session ref-counted shutdown", () => {
	beforeEach(() => {
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = {
			spawn: () => createFakeProc().proc,
		}
	})

	it("one session's close keeps another live session's chains; the last close kills them", async () => {
		// The ACP server hosts concurrent sessions in one process, sharing this
		// module's registry. Before the ref-count, EVERY session_shutdown ran
		// shutdownAll and killed the other session's chains mid-use.
		const doSpawn = () => {
			const f = createFakeProc()
			// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
			;(globalThis as any).Bun = { spawn: () => f.proc }
			return f
		}
		const fakeA = doSpawn()
		const aPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(fakeA)
		await aPromise

		noteSessionStart() // session 1
		noteSessionStart() // session 2

		noteSessionEnd() // session 1 closes while session 2 is live
		expect(fakeA.isKilled()).toBe(false)
		expect(getAllClients()).toHaveLength(1)

		noteSessionEnd() // last session closes → real shutdown
		expect(fakeA.isKilled()).toBe(true)
		expect(getAllClients()).toHaveLength(0)
	})

	it("a single-session shutdown behaves like the old shutdownAll (TUI)", async () => {
		const fake = createFakeProc()
		// biome-ignore lint/suspicious/noExplicitAny: Bun global is untyped in tests
		;(globalThis as any).Bun = { spawn: () => fake.proc }
		const clientPromise = getOrCreateClient(FAKE_CONFIG, CWD, SCOPE)
		await answerInitialize(fake)
		await clientPromise

		noteSessionStart()
		noteSessionEnd()
		expect(fake.isKilled()).toBe(true)
		expect(getAllClients()).toHaveLength(0)
	})
})
