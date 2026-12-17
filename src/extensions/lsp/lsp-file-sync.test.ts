// Regression tests for the "LSP file sync failed" code-frame dump observed in
// worktree sessions: a server that fails to start (e.g. typescript-language-server
// with no resolvable tsserver.js) must be reported once as a one-line message
// and never re-spawned for the rest of the session. The message routes through
// debuglog("kimchi:lsp") — a raw console write corrupts the interactive TUI
// (stray text lands on the input editor), so every test also asserts the raw
// console stays silent.
import fs from "node:fs"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetProjectScopeTrustForTests, setProjectWorkspaceCodeAllowed } from "../../project-scope-trust.js"
import { testTempDir } from "../../temp-dir.test-utils.js"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import {
	TYPESCRIPT_PROJECT_TRUST_ERROR,
	TYPESCRIPT_REVOCATION_ERROR,
	TypeScriptProjectTrustError,
	TypeScriptRevocationError,
} from "./trust-policy.js"
import { fileToUri } from "./utils.js"

const mocks = vi.hoisted(() => {
	const tsServer = {
		name: "typescript-language-server",
		command: "typescript-language-server",
		args: ["--stdio"],
		extensions: ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"],
		installHint: "npm i -g typescript-language-server typescript",
	}
	const goServer = {
		name: "gopls",
		command: "gopls",
		args: [],
		extensions: ["go"],
		installHint: "brew install gopls",
	}
	return {
		tsServer,
		goServer,
		getOrCreateClient: vi.fn(),
		ensureFileOpen: vi.fn(async () => {}),
		refreshFile: vi.fn(async () => {}),
		waitForDiagnostics: vi.fn(async () => false),
		pullDiagnostics: vi.fn(async () => []),
		detectServers: vi.fn(() => [tsServer]),
		detectMissingCandidates: vi.fn(() => []),
		detectTrustBlockedCandidates: vi.fn(() => []),
		detectServerForPath: vi.fn(() => null),
		serverForFile: vi.fn((filePath: string) => (filePath.endsWith(".ts") ? tsServer : null)),
		findRoot: vi.fn((_file: string, _server: string, sessionCwd: string) => sessionCwd),
	}
})

vi.mock("./client.js", () => ({
	getOrCreateClient: mocks.getOrCreateClient,
	ensureFileOpen: mocks.ensureFileOpen,
	pullDiagnostics: mocks.pullDiagnostics,
	refreshFile: mocks.refreshFile,
	waitForDiagnostics: mocks.waitForDiagnostics,
	sendRequest: vi.fn(),
	shutdownAll: vi.fn(),
	beginClientWork: vi.fn(() => () => {}),
	noteSessionStart: vi.fn(),
	noteSessionEnd: vi.fn(),
}))

vi.mock("./servers.js", () => ({
	detectServers: mocks.detectServers,
	detectMissingCandidates: mocks.detectMissingCandidates,
	detectTrustBlockedCandidates: mocks.detectTrustBlockedCandidates,
	detectServerForPath: mocks.detectServerForPath,
	serverForFile: mocks.serverForFile,
	findRoot: mocks.findRoot,
	resolveTsserverPath: vi.fn(() => undefined),
	findMainRepoRoot: vi.fn(() => undefined),
}))

vi.mock("../prompt-construction/index.js", () => ({
	createSystemPromptBlocks: vi.fn(() => ({ register: vi.fn() })),
}))
vi.mock("../prompt-construction/tool-visibility.js", () => ({
	createToolVisibility: vi.fn(() => ({ disable: vi.fn(), enable: vi.fn() })),
}))
vi.mock("../steer-marker.js", () => ({
	markHarnessSteer: vi.fn((content: string) => content),
}))

// Mock debuglog the same way work-attribution's tests do (#1362): capture the
// debug logger so tests can assert routing, while keeping node:util's other
// exports intact.
const { debug } = vi.hoisted(() => ({ debug: vi.fn() }))
vi.mock("node:util", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:util")>()),
	debuglog: () => debug,
}))

import lspExtension from "../lsp.js"

const INIT_FAILURE =
	"LSP error: Request initialize failed with message: Could not find a valid TypeScript installation."

function makeSession(files?: string[]) {
	const dir = testTempDir("kimchi-lsp-fail-")
	for (const name of files ?? []) {
		fs.writeFileSync(path.join(dir, name), "{}\n")
	}
	setProjectWorkspaceCodeAllowed(dir, true)
	const ext = createExtensionApi()
	lspExtension(ext.api)
	// Spy without silencing: the raw console must stay silent, so a regression
	// both fails the assertion and shows up in the test output.
	const consoleSpy = vi.spyOn(console, "error")
	return { dir, ext, consoleSpy }
}

function editToolResult(filePath: string) {
	return { toolName: "edit", isError: false, input: { path: filePath }, content: [], details: undefined }
}

function readToolResult(filePath: string) {
	return { toolName: "read", isError: false, input: { path: filePath }, content: [], details: undefined }
}

describe("lsp file sync failure handling", () => {
	beforeEach(() => {
		resetProjectScopeTrustForTests()
		debug.mockReset()
		mocks.getOrCreateClient.mockReset().mockRejectedValue(new Error(INIT_FAILURE))
		mocks.ensureFileOpen.mockReset().mockResolvedValue(undefined)
		mocks.refreshFile.mockReset().mockResolvedValue(undefined)
		mocks.waitForDiagnostics.mockReset().mockResolvedValue(false)
		mocks.pullDiagnostics.mockReset().mockResolvedValue([])
		mocks.detectServers.mockReset().mockReturnValue([mocks.tsServer])
		mocks.detectMissingCandidates.mockReset().mockReturnValue([])
		mocks.detectTrustBlockedCandidates.mockReset().mockReturnValue([])
		// No lazy mid-session activation by default — the lazy-activation
		// tests in lsp-lazy-activation.test.ts cover that wiring with the real
		// detection primitive.
		mocks.detectServerForPath.mockReset().mockReturnValue(null)
		mocks.serverForFile
			.mockReset()
			.mockImplementation((filePath: string) => (filePath.endsWith(".ts") ? mocks.tsServer : null))
		mocks.findRoot.mockReset().mockImplementation((_file: string, _server: string, sessionCwd: string) => sessionCwd)
	})

	afterEach(() => {
		vi.restoreAllMocks()
		resetProjectScopeTrustForTests()
	})

	it("ignores read tool results — no spawn, no open, no output", async () => {
		// No marker files in dir → session_start doesn't eagerly touch clients,
		// keeping the not-called assertions clean.
		const { dir, ext, consoleSpy } = makeSession()
		const sessionCtx = createContext({ cwd: dir })
		await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)
		expect(mocks.getOrCreateClient).not.toHaveBeenCalled()

		const toolResult = ext.getHandler<unknown, unknown>("tool_result")
		await toolResult(readToolResult("foo.ts"), createContext({ cwd: dir }))
		await toolResult(readToolResult("bar.ts"), createContext({ cwd: dir }))

		// Reads never spawn servers, never open documents, never log.
		expect(mocks.getOrCreateClient).not.toHaveBeenCalled()
		expect(mocks.ensureFileOpen).not.toHaveBeenCalled()
		expect(mocks.refreshFile).not.toHaveBeenCalled()
		expect(debug).not.toHaveBeenCalled()
		expect(consoleSpy).not.toHaveBeenCalled()
	})

	it("skips edits to files outside the session workspace", async () => {
		const { dir, ext, consoleSpy } = makeSession()
		const sessionCtx = createContext({ cwd: dir })
		await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)

		const toolResult = ext.getHandler<unknown, unknown>("tool_result")
		// Resolves to a sibling of the temp session dir → outside the workspace.
		await toolResult(editToolResult("../outside.ts"), createContext({ cwd: dir }))

		expect(mocks.getOrCreateClient).not.toHaveBeenCalled()
		expect(mocks.refreshFile).not.toHaveBeenCalled()
		expect(debug).not.toHaveBeenCalled()
		expect(consoleSpy).not.toHaveBeenCalled()
	})

	it("logs a single one-line error and stops respawning after a start failure", async () => {
		const { dir, ext, consoleSpy } = makeSession()
		const sessionCtx = createContext({ cwd: dir })
		await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)
		// No tsconfig/package.json in dir → no eager server start.
		expect(mocks.getOrCreateClient).not.toHaveBeenCalled()

		const toolResult = ext.getHandler<unknown, unknown>("tool_result")
		await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))
		await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))
		await toolResult(editToolResult("bar.ts"), createContext({ cwd: dir }))

		// One spawn attempt total; the failure is remembered for the session.
		expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(1)
		// The failure is logged exactly once via debuglog, as a plain single-line
		// message — never as an Error object (Bun would dump the bundled-source
		// code frame) and never to the raw console, which corrupts the TUI.
		expect(debug).toHaveBeenCalledTimes(1)
		const logged = debug.mock.calls[0][0]
		expect(typeof logged).toBe("string")
		expect(logged.startsWith("LSP: typescript-language-server failed to start: ")).toBe(true)
		expect(logged.includes(INIT_FAILURE)).toBe(true)
		expect(logged.includes("\n")).toBe(false)
		expect(consoleSpy).not.toHaveBeenCalled()
		// The status bar reflects the degraded server.
		const setStatus = sessionCtx.ui.setStatus as ReturnType<typeof vi.fn>
		expect(setStatus.mock.lastCall).toEqual(["lsp", "LSP: typescript-language-server failed to start"])
	})

	it("logs at most one line per server even when failures recur on different roots (monorepo)", async () => {
		const { dir, ext, consoleSpy } = makeSession()
		const sessionCtx = createContext({ cwd: dir })
		await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)
		// Each package in a monorepo resolves to its own root.
		mocks.findRoot.mockImplementation((file: string) =>
			file.endsWith("/a/foo.ts") ? `${dir}/packages/a` : `${dir}/packages/b`,
		)

		const toolResult = ext.getHandler<unknown, unknown>("tool_result")
		await toolResult(editToolResult("packages/a/foo.ts"), createContext({ cwd: dir }))
		await toolResult(editToolResult("packages/b/foo.ts"), createContext({ cwd: dir }))
		// A repeat of the first root is suppressed without another spawn attempt.
		await toolResult(editToolResult("packages/a/foo.ts"), createContext({ cwd: dir }))

		// One spawn attempt per distinct root (different roots are genuinely
		// different server processes), but only one console line for the whole
		// session — the issue's "one human-readable line per session".
		expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(2)
		expect(debug).toHaveBeenCalledTimes(1)
		const logged = debug.mock.calls[0][0]
		expect(logged.startsWith("LSP: typescript-language-server failed to start: ")).toBe(true)
		expect(consoleSpy).not.toHaveBeenCalled()
	})

	it("keeps the 'LSP file sync failed' label for mid-session sync failures", async () => {
		const { dir, ext, consoleSpy } = makeSession()
		mocks.getOrCreateClient.mockResolvedValue({ diagnostics: new Map() } as never)
		mocks.refreshFile.mockRejectedValue(new Error("sync boom"))
		const sessionCtx = createContext({ cwd: dir })
		await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)

		const toolResult = ext.getHandler<unknown, unknown>("tool_result")
		await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))
		await toolResult(editToolResult("bar.ts"), createContext({ cwd: dir }))

		expect(debug).toHaveBeenCalledTimes(1)
		const logged = debug.mock.calls[0][0]
		expect(logged.startsWith("LSP file sync failed: ")).toBe(true)
		expect(logged).toContain("sync boom")
		expect(consoleSpy).not.toHaveBeenCalled()
		// The status bar reports a mid-session failure, not a start failure.
		const setStatus = sessionCtx.ui.setStatus as ReturnType<typeof vi.fn>
		expect(setStatus.mock.lastCall).toEqual(["lsp", "LSP: typescript-language-server failed"])
	})

	it("never spawns at session_start, even with markers present", async () => {
		// Eager session-start spawning was removed: a boot costs a 4-process
		// ~400MB chain before any agent action. Chains spawn on first edit
		// sync or explicit lsp_* call instead.
		const { dir, ext, consoleSpy } = makeSession(["package.json"])
		const sessionCtx = createContext({ cwd: dir })
		await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)
		expect(mocks.getOrCreateClient).not.toHaveBeenCalled()
		expect(consoleSpy).not.toHaveBeenCalled()

		// The first edit triggers the single spawn attempt; it fails and is
		// remembered for the rest of the session.
		const toolResult = ext.getHandler<unknown, unknown>("tool_result")
		await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))
		expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(1)

		// No respawn, no repeat log, no file sync attempted on later edits.
		await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))
		expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(1)
		expect(debug).toHaveBeenCalledTimes(1)
		expect(consoleSpy).not.toHaveBeenCalled()
		expect(mocks.ensureFileOpen).not.toHaveBeenCalled()
		expect(mocks.refreshFile).not.toHaveBeenCalled()
	})

	it("retries server startup in a new session", async () => {
		const { dir, ext, consoleSpy } = makeSession()
		const toolResult = ext.getHandler<unknown, unknown>("tool_result")

		await ext.getHandler<unknown, unknown>("session_start")(null, createContext({ cwd: dir }))
		await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))
		expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(1)
		expect(debug).toHaveBeenCalledTimes(1)

		// session_start resets the failure cache — a new session retries once.
		await ext.getHandler<unknown, unknown>("session_start")(null, createContext({ cwd: dir }))
		await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))
		expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(2)
		expect(debug).toHaveBeenCalledTimes(2)
		expect(consoleSpy).not.toHaveBeenCalled()
	})

	it("lsp tools fail with an actionable message instead of respawning", async () => {
		const { dir, ext, consoleSpy } = makeSession()
		const sessionCtx = createContext({ cwd: dir })
		await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)

		const diagnosticTool = ext.getRegisteredTool("lsp_diagnostics")
		const filePath = path.join(dir, "foo.ts")
		const args = [filePath] as const

		// First call propagates the real server error (agent-readable).
		await expect(
			diagnosticTool.execute(
				"call-1",
				{ file_path: args[0] },
				undefined as never,
				undefined as never,
				sessionCtx as never,
			),
		).rejects.toThrow(INIT_FAILURE)
		expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(1)

		// The tool-path failure surfaces exactly like a file-sync failure: one
		// log line and a status-bar indicator (previously it was silent).
		expect(debug).toHaveBeenCalledTimes(1)
		expect(consoleSpy).not.toHaveBeenCalled()
		const setStatus = sessionCtx.ui.setStatus as ReturnType<typeof vi.fn>
		expect(setStatus.mock.lastCall).toEqual(["lsp", "LSP: typescript-language-server failed to start"])

		// Second call short-circuits with the actionable session-scoped message,
		// without logging or touching the status bar again.
		await expect(
			diagnosticTool.execute(
				"call-2",
				{ file_path: args[0] },
				undefined as never,
				undefined as never,
				sessionCtx as never,
			),
		).rejects.toThrow(/failed to start for this session/)
		expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(1)
		expect(debug).toHaveBeenCalledTimes(1)
	})

	it("returns only the policy error when revocation follows an operational failure", async () => {
		const { dir, ext, consoleSpy } = makeSession()
		const sessionCtx = createContext({ cwd: dir })
		await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)
		const diagnosticTool = ext.getRegisteredTool("lsp_diagnostics")
		const params = { file_path: path.join(dir, "foo.ts") }

		await expect(
			diagnosticTool.execute(
				"operational-failure",
				params,
				undefined as never,
				undefined as never,
				sessionCtx as never,
			),
		).rejects.toThrow(INIT_FAILURE)
		expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(1)
		expect(debug).toHaveBeenCalledTimes(1)

		setProjectWorkspaceCodeAllowed(dir, false)
		await expect(
			diagnosticTool.execute(
				"stale-after-revocation",
				params,
				undefined as never,
				undefined as never,
				sessionCtx as never,
			),
		).rejects.toMatchObject({
			name: "TypeScriptProjectTrustError",
			message: TYPESCRIPT_PROJECT_TRUST_ERROR,
		})
		expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(1)
		expect(debug).toHaveBeenCalledTimes(1)
		expect(consoleSpy).not.toHaveBeenCalled()
	})

	it("keeps trust denials out of operational failure state and returns only the policy error", async () => {
		const { dir, ext, consoleSpy } = makeSession()
		const sessionCtx = createContext({ cwd: dir })
		await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)
		const setStatus = sessionCtx.ui.setStatus as ReturnType<typeof vi.fn>
		setStatus.mockClear()
		const trustError = new TypeScriptProjectTrustError()
		mocks.getOrCreateClient.mockRejectedValue(trustError)

		const diagnosticTool = ext.getRegisteredTool("lsp_diagnostics")
		for (const callId of ["call-1", "call-2"]) {
			await expect(
				diagnosticTool.execute(
					callId,
					{ file_path: path.join(dir, "foo.ts") },
					undefined as never,
					undefined as never,
					sessionCtx as never,
				),
			).rejects.toBe(trustError)
		}
		expect(trustError.message).toBe(TYPESCRIPT_PROJECT_TRUST_ERROR)
		expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(2)
		expect(debug).not.toHaveBeenCalled()
		expect(consoleSpy).not.toHaveBeenCalled()
		expect(setStatus).not.toHaveBeenCalled()

		// File-sync policy denials are also non-operational: no failed-client
		// short circuit, failure status, or debug output on a later touch.
		const toolResult = ext.getHandler<unknown, unknown>("tool_result")
		await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))
		await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))
		expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(4)
		expect(debug).not.toHaveBeenCalled()
		expect(setStatus).not.toHaveBeenCalled()
	})

	describe("revocation", () => {
		const CACHED = { diagnostics: [{ message: "old error", range: { start: { line: 0, character: 0 } } }], version: 1 }

		function revocableClient(uri: string) {
			return { revoked: false, diagnostics: new Map([[uri, CACHED]]) }
		}

		async function runDiagnostics(ext: ReturnType<typeof makeSession>["ext"], dir: string, sessionCtx: unknown) {
			return ext
				.getRegisteredTool("lsp_diagnostics")
				.execute(
					"diagnostics",
					{ file_path: path.join(dir, "foo.ts"), wait_ms: 1 },
					undefined as never,
					undefined as never,
					sessionCtx as never,
				)
		}

		it("does not cache a revocation during start as a failure, so a re-grant restarts on the next touch", async () => {
			const { dir, ext, consoleSpy } = makeSession()
			const sessionCtx = createContext({ cwd: dir })
			await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)
			const setStatus = sessionCtx.ui.setStatus as ReturnType<typeof vi.fn>
			setStatus.mockClear()
			mocks.getOrCreateClient
				.mockReset()
				.mockRejectedValueOnce(new TypeScriptRevocationError())
				.mockResolvedValue({ revoked: false, diagnostics: new Map() })

			const toolResult = ext.getHandler<unknown, unknown>("tool_result")
			await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))
			await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))

			expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(2)
			expect(mocks.refreshFile).toHaveBeenCalledTimes(1)
			for (const call of setStatus.mock.calls) expect(call[1]).not.toMatch(/failed/)
			expect(debug).not.toHaveBeenCalled()
			expect(consoleSpy).not.toHaveBeenCalled()
		})

		it("does not cache a revocation during sync as a failure", async () => {
			const { dir, ext } = makeSession()
			const sessionCtx = createContext({ cwd: dir })
			await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)
			mocks.getOrCreateClient.mockReset().mockResolvedValue({ revoked: false, diagnostics: new Map() })
			mocks.refreshFile.mockRejectedValueOnce(new TypeScriptRevocationError())

			const toolResult = ext.getHandler<unknown, unknown>("tool_result")
			await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))
			await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))

			expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(2)
			expect(mocks.refreshFile).toHaveBeenCalledTimes(2)
			expect(debug).not.toHaveBeenCalled()
		})

		it("does not cache a revocation from a tool start as a failure", async () => {
			const { dir, ext } = makeSession()
			const sessionCtx = createContext({ cwd: dir })
			await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)
			mocks.getOrCreateClient
				.mockReset()
				.mockRejectedValueOnce(new TypeScriptRevocationError())
				.mockResolvedValue({ revoked: false, diagnostics: new Map() })

			await expect(runDiagnostics(ext, dir, sessionCtx)).rejects.toThrow(TYPESCRIPT_REVOCATION_ERROR)
			await expect(runDiagnostics(ext, dir, sessionCtx)).resolves.toBeDefined()
			expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(2)
		})

		it("keeps the status and diagnostics steer away from a sync that a revocation interrupts", async () => {
			const { dir, ext, consoleSpy } = makeSession()
			const sessionCtx = createContext({ cwd: dir })
			await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)
			const setStatus = sessionCtx.ui.setStatus as ReturnType<typeof vi.fn>
			setStatus.mockClear()
			const client = revocableClient(fileToUri(path.join(dir, "foo.ts")))
			mocks.getOrCreateClient.mockReset().mockResolvedValue(client)
			mocks.waitForDiagnostics.mockImplementation(async () => {
				client.revoked = true
				return true
			})

			const toolResult = ext.getHandler<unknown, unknown>("tool_result")
			await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))

			expect(setStatus).not.toHaveBeenCalled()
			expect(ext.sendMessage).not.toHaveBeenCalled()
			expect(debug).not.toHaveBeenCalled()
			expect(consoleSpy).not.toHaveBeenCalled()

			// Not recorded as a failure: a later touch reaches the server again.
			mocks.getOrCreateClient.mockResolvedValue({ revoked: false, diagnostics: new Map() })
			await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))
			expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(2)
		})

		it("fails a classic diagnostics wait that a revocation interrupts instead of returning cached results", async () => {
			const { dir, ext } = makeSession()
			const sessionCtx = createContext({ cwd: dir })
			await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)
			const client = revocableClient(fileToUri(path.join(dir, "foo.ts")))
			mocks.getOrCreateClient.mockReset().mockResolvedValue(client)
			mocks.refreshFile.mockImplementation(async () => {
				client.revoked = true
			})

			await expect(runDiagnostics(ext, dir, sessionCtx)).rejects.toMatchObject({
				name: "TypeScriptRevocationError",
				message: TYPESCRIPT_REVOCATION_ERROR,
			})
		})

		it("fails a native pull that a revocation rejects instead of returning cached results", async () => {
			const nativeServer = { ...mocks.tsServer, name: "typescript-native", command: "tsc", pullDiagnostics: true }
			mocks.detectServers.mockReturnValue([nativeServer])
			mocks.serverForFile.mockImplementation((filePath: string) => (filePath.endsWith(".ts") ? nativeServer : null))
			const { dir, ext } = makeSession()
			const sessionCtx = createContext({ cwd: dir })
			await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)
			const client = revocableClient(fileToUri(path.join(dir, "foo.ts")))
			mocks.getOrCreateClient.mockReset().mockResolvedValue(client)
			mocks.pullDiagnostics.mockImplementation(async () => {
				client.revoked = true
				throw new TypeScriptRevocationError()
			})

			await expect(runDiagnostics(ext, dir, sessionCtx)).rejects.toThrow(TYPESCRIPT_REVOCATION_ERROR)
		})

		it("still returns cached diagnostics when a native pull fails for an ordinary reason", async () => {
			const nativeServer = { ...mocks.tsServer, name: "typescript-native", command: "tsc", pullDiagnostics: true }
			mocks.detectServers.mockReturnValue([nativeServer])
			mocks.serverForFile.mockImplementation((filePath: string) => (filePath.endsWith(".ts") ? nativeServer : null))
			const { dir, ext } = makeSession()
			const sessionCtx = createContext({ cwd: dir })
			await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)
			mocks.getOrCreateClient.mockReset().mockResolvedValue(revocableClient(fileToUri(path.join(dir, "foo.ts"))))
			mocks.pullDiagnostics.mockRejectedValue(new Error("LSP textDocument/diagnostic timed out"))

			const result = await runDiagnostics(ext, dir, sessionCtx)
			expect(JSON.stringify(result)).toContain("old error")
		})
	})

	it("marks a mid-session sync failure as 'failed' (not 'failed to start') and stops syncing", async () => {
		const { dir, ext, consoleSpy } = makeSession()
		const sessionCtx = createContext({ cwd: dir })
		await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)

		// Server starts fine, then dies while syncing the first edit.
		mocks.getOrCreateClient.mockReset().mockResolvedValue({ diagnostics: new Map() })
		mocks.refreshFile.mockRejectedValue(new Error("LSP connection closed"))

		const toolResult = ext.getHandler<unknown, unknown>("tool_result")
		await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))

		// The status bar tells a mid-session crash apart from a start failure.
		const setStatus = sessionCtx.ui.setStatus as ReturnType<typeof vi.fn>
		expect(setStatus.mock.lastCall).toEqual(["lsp", "LSP: typescript-language-server failed"])
		expect(debug).toHaveBeenCalledTimes(1)
		expect(consoleSpy).not.toHaveBeenCalled()

		// Later edits skip the dead server without logging again…
		await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))
		expect(mocks.getOrCreateClient).toHaveBeenCalledTimes(1)
		expect(debug).toHaveBeenCalledTimes(1)
		expect(consoleSpy).not.toHaveBeenCalled()

		// …and tools report the mid-session failure accurately.
		const diagnosticTool = ext.getRegisteredTool("lsp_diagnostics")
		await expect(
			diagnosticTool.execute(
				"call-1",
				{ file_path: path.join(dir, "foo.ts") },
				undefined as never,
				undefined as never,
				sessionCtx as never,
			),
		).rejects.toThrow(/^LSP server typescript-language-server failed for this session/)
	})

	it("keeps a failed server's status indicator when a healthy server syncs afterwards", async () => {
		mocks.detectServers.mockReturnValue([mocks.tsServer, mocks.goServer])
		mocks.serverForFile.mockImplementation((filePath: string) =>
			filePath.endsWith(".go") ? mocks.goServer : mocks.tsServer,
		)
		mocks.getOrCreateClient.mockImplementation(async (server: { command: string }) => {
			if (server.command === "gopls") return { diagnostics: new Map() }
			throw new Error(INIT_FAILURE)
		})

		const { dir, ext } = makeSession()
		const sessionCtx = createContext({ cwd: dir })
		await ext.getHandler<unknown, unknown>("session_start")(null, sessionCtx)

		const toolResult = ext.getHandler<unknown, unknown>("tool_result")
		const setStatus = sessionCtx.ui.setStatus as ReturnType<typeof vi.fn>

		// typescript-language-server fails to start; gopls stays healthy.
		await toolResult(editToolResult("foo.ts"), createContext({ cwd: dir }))
		expect(setStatus.mock.lastCall).toEqual(["lsp", "LSP: typescript-language-server failed to start, gopls"])

		// A successful gopls sync follows — the failure indicator must survive.
		await toolResult(editToolResult("main.go"), createContext({ cwd: dir }))
		expect(mocks.refreshFile).toHaveBeenCalledTimes(1)
		expect(setStatus.mock.lastCall).toEqual(["lsp", "LSP: typescript-language-server failed to start, gopls"])
	})
})
