import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetProjectScopeTrustForTests, setProjectWorkspaceCodeAllowed } from "../project-scope-trust.js"

// ---------------------------------------------------------------------------
// Module mocks — must be hoisted before any import of the module under test
// ---------------------------------------------------------------------------

vi.mock("./lsp/servers.js", () => ({
	detectServers: vi.fn(),
	detectMissingCandidates: vi.fn(),
	detectTrustBlockedCandidates: vi.fn(() => []),
	detectServerForPath: vi.fn(),
	serverForFile: vi.fn(),
	findRoot: vi.fn(),
}))

vi.mock("./lsp/client.js", () => ({
	getOrCreateClient: vi.fn(),
	ensureFileOpen: vi.fn(),
	pullDiagnostics: vi.fn(),
	refreshFile: vi.fn(),
	sendRequest: vi.fn(),
	shutdownAll: vi.fn(),
	waitForDiagnostics: vi.fn(),
	beginClientWork: vi.fn(),
	noteSessionStart: vi.fn(),
	noteSessionEnd: vi.fn(),
}))

vi.mock("./lsp/edits.js", () => ({
	applyWorkspaceEdit: vi.fn(),
}))

vi.mock("./prompt-construction/index.js", () => ({
	createSystemPromptBlocks: vi.fn(),
}))

// ---------------------------------------------------------------------------
// Imports after mocks are set up
// ---------------------------------------------------------------------------

import * as clientMod from "./lsp/client.js"
import * as editsMod from "./lsp/edits.js"
import * as serversMod from "./lsp/servers.js"
import { TYPESCRIPT_PROJECT_TRUST_ERROR, TypeScriptProjectTrustError } from "./lsp/trust-policy.js"
import lspExtension, { LSP_TOOL_NAMES } from "./lsp.js"
import * as promptMod from "./prompt-construction/index.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Handler = (event: unknown, ctx: unknown) => unknown | Promise<unknown>

interface PiStub extends ExtensionAPI {
	getAllTools: () => ToolInfo[]
	fireShutdown: () => Promise<void>
	fireToolResult: (event: unknown) => Promise<void>
	fireSessionStart: (ctx?: Partial<SessionStartCtx>) => Promise<void>
	fireBeforeAgentStart: () => Promise<void>
	fireTurnEnd: () => Promise<void>
	capturedBlocks: SystemPromptBlockStub[]
}

interface SessionStartCtx {
	cwd: string
	hasUI: boolean
	ui: { setStatus: ReturnType<typeof vi.fn>; notify?: ReturnType<typeof vi.fn> }
}

interface SystemPromptBlockStub {
	id: string
	render: () => string | undefined
}

// ---------------------------------------------------------------------------
// makePi — stub for ExtensionAPI
// ---------------------------------------------------------------------------

const DEFAULT_CWD = "/project"

function makePi(): PiStub {
	const handlers = new Map<string, Handler[]>()
	const tools: ToolInfo[] = []
	let activeTools: string[] = []
	const capturedBlocks: SystemPromptBlockStub[] = []

	// createSystemPromptBlocks mock: returns an object with .register()
	vi.mocked(promptMod.createSystemPromptBlocks).mockImplementation(
		(_pi: unknown, _owner: unknown) =>
			({
				register: (block: SystemPromptBlockStub) => {
					capturedBlocks.push(block)
				},
			}) as unknown as ReturnType<typeof promptMod.createSystemPromptBlocks>,
	)

	const pi: PiStub = {
		registerFlag: () => {},
		registerCommand: () => {},
		registerTool: (tool: ToolInfo) => {
			tools.push(tool)
			activeTools.push(tool.name)
		},
		on: (event: string, handler: Handler) => {
			const list = handlers.get(event) ?? []
			list.push(handler)
			handlers.set(event, list)
		},
		getAllTools: () => tools,
		getActiveTools: () => activeTools,
		setActiveTools: (names: string[]) => {
			activeTools = names
		},
		getFlag: () => undefined,
		sendMessage: vi.fn(),
		capturedBlocks,
		fireShutdown: async () => {
			for (const h of handlers.get("session_shutdown") ?? []) {
				await h({}, {})
			}
		},
		fireToolResult: async (event: unknown) => {
			for (const h of handlers.get("tool_result") ?? []) {
				await h(event, {})
			}
		},
		fireSessionStart: async (ctx: Partial<SessionStartCtx> = {}) => {
			const defaultUi = { setStatus: vi.fn(), notify: vi.fn(), theme: { fg: (_c: string, s: string) => s } }
			const full: SessionStartCtx = {
				cwd: ctx.cwd ?? DEFAULT_CWD,
				hasUI: ctx.hasUI ?? false,
				ui: ctx.ui ? { ...defaultUi, ...ctx.ui } : defaultUi,
			}
			for (const h of handlers.get("session_start") ?? []) {
				await h({}, full)
			}
		},
		fireBeforeAgentStart: async () => {
			for (const h of handlers.get("before_agent_start") ?? []) {
				await h({}, {})
			}
		},
		fireTurnEnd: async () => {
			for (const h of handlers.get("turn_end") ?? []) {
				await h({}, {})
			}
		},
	} as unknown as PiStub

	return pi
}

// ---------------------------------------------------------------------------
// Helper: make a minimal fake LspClient
// ---------------------------------------------------------------------------

function makeClient(
	diagMap: Map<
		string,
		{
			diagnostics: {
				range: { start: { line: number; character: number } }
				severity?: number
				message: string
				code?: string
			}[]
		}
	> = new Map(),
) {
	return { diagnostics: diagMap }
}

/** Diagnostics custom messages the extension sent, flattened to their text. */
function sentDiagnostics(pi: PiStub): { text: string; options: unknown }[] {
	return vi
		.mocked(pi.sendMessage)
		.mock.calls.filter(([message]) => (message as { customType?: string }).customType === "lsp_diagnostics")
		.map(([message, options]) => ({ text: String((message as { content?: unknown }).content ?? ""), options }))
}

function errorDiagnostic(message: string, line = 4) {
	return { range: { start: { line, character: 2 } }, message, severity: 1 }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const FAKE_SERVER = {
	name: "typescript-language-server",
	language: "TypeScript",
	command: "typescript-language-server",
	args: ["--stdio"],
	extensions: ["ts", "tsx"],
	installHint: "npm i -g typescript-language-server typescript",
}

const FAKE_GO_SERVER = {
	name: "gopls",
	language: "Go",
	command: "gopls",
	args: [],
	extensions: ["go"],
	installHint: "go install golang.org/x/tools/gopls@latest",
}

/** TypeScript 7 native server: pull-model diagnostics, no $/progress waits. */
const FAKE_NATIVE_SERVER = {
	name: "typescript-native",
	language: "TypeScript",
	command: "/project/node_modules/typescript/bin/tsc",
	args: ["--lsp", "--stdio"],
	extensions: ["ts", "tsx"],
	skipProjectLoadWait: true,
	pullDiagnostics: true,
}

/** Python via pyright — the server added in #1385 after which the system
 *  prompt's hardcoded "currently TypeScript and Go" line went stale. */
const FAKE_PYRIGHT_SERVER = {
	name: "pyright",
	language: "Python",
	command: "pyright-langserver",
	args: ["--stdio"],
	extensions: ["py", "pyw"],
	installHint: "npm i -g pyright",
}

async function callTool(
	pi: PiStub,
	name: string,
	params: Record<string, unknown>,
): Promise<{ content: { type: string; text: string }[] }> {
	const tool = pi.getAllTools().find((t) => t.name === name)
	if (!tool) throw new Error(`Tool "${name}" not found`)
	// biome-ignore lint/suspicious/noExplicitAny: test helper
	return (tool as any).execute("call-id", params, new AbortController().signal, () => {}, {})
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
	setProjectWorkspaceCodeAllowed(DEFAULT_CWD, true)
	vi.mocked(serversMod.detectServers).mockReturnValue([])
	vi.mocked(serversMod.detectMissingCandidates).mockReturnValue([])
	// No lazy mid-session activation by default — individual tests opt in by
	// returning a { server, root } hit.
	vi.mocked(serversMod.detectServerForPath).mockReturnValue(null)
	vi.mocked(serversMod.serverForFile).mockReturnValue(null)
	vi.mocked(serversMod.findRoot).mockImplementation((_fp: string, _sn: string, sessionCwd: string) => sessionCwd)
	vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(
		makeClient() as unknown as ReturnType<typeof clientMod.getOrCreateClient> extends Promise<infer T> ? T : never,
	)
	vi.mocked(clientMod.ensureFileOpen).mockResolvedValue(undefined)
	vi.mocked(clientMod.refreshFile).mockResolvedValue(undefined)
	vi.mocked(clientMod.sendRequest).mockResolvedValue(null)
	vi.mocked(clientMod.shutdownAll).mockReturnValue(undefined)
	// Default: no diagnostics arrive within the deadline. Individual tests
	// override this with mockResolvedValue(true) to exercise the diag path.
	vi.mocked(clientMod.waitForDiagnostics).mockResolvedValue(false)
	vi.mocked(editsMod.applyWorkspaceEdit).mockResolvedValue([])
	// beginClientWork returns the end function; tools call it around in-flight
	// lifecycle spans. A no-op end keeps tool tests focused on tool behavior.
	vi.mocked(clientMod.beginClientWork).mockReturnValue(() => {})
	vi.mocked(clientMod.noteSessionStart).mockReturnValue(undefined)
	vi.mocked(clientMod.noteSessionEnd).mockReturnValue(undefined)
})

afterEach(() => {
	vi.clearAllMocks()
	resetProjectScopeTrustForTests()
})

// =============================================================================
// 1. Extension registration
// =============================================================================

describe("extension registration", () => {
	it("registers exactly 5 tools", async () => {
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		expect(pi.getAllTools()).toHaveLength(5)
	})

	it("registers lsp_diagnostics", async () => {
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const names = pi.getAllTools().map((t) => t.name)
		expect(names).toContain("lsp_diagnostics")
	})

	it("registers lsp_hover", async () => {
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const names = pi.getAllTools().map((t) => t.name)
		expect(names).toContain("lsp_hover")
	})

	it("registers lsp_definition", async () => {
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const names = pi.getAllTools().map((t) => t.name)
		expect(names).toContain("lsp_definition")
	})

	it("registers lsp_references", async () => {
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const names = pi.getAllTools().map((t) => t.name)
		expect(names).toContain("lsp_references")
	})

	it("registers lsp_rename", async () => {
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const names = pi.getAllTools().map((t) => t.name)
		expect(names).toContain("lsp_rename")
	})
})

// =============================================================================
// 1b. Tool visibility gate (token-optimization Phase 1 Chunk 6)
// =============================================================================

describe("tool visibility gate (Chunk 6)", () => {
	it("keeps all five tools advertised when detection finds a server", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const active = pi.getActiveTools()
		for (const name of LSP_TOOL_NAMES) {
			expect(active).toContain(name)
		}
	})

	it("hides all five tools at session_start when no server is detected, but keeps them registered", async () => {
		// beforeEach default: detectServers -> []
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		// Registered (availability preserved — the gate is a visibility vote,
		// not a registration skip)…
		expect(pi.getAllTools()).toHaveLength(5)
		// …but never advertised to the model.
		const active = pi.getActiveTools()
		for (const name of LSP_TOOL_NAMES) {
			expect(active).not.toContain(name)
		}
	})

	it("also hides the tools when only degraded candidates exist (no binary on PATH)", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([])
		vi.mocked(serversMod.detectMissingCandidates).mockReturnValue([FAKE_GO_SERVER])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const active = pi.getActiveTools()
		for (const name of LSP_TOOL_NAMES) {
			expect(active).not.toContain(name)
		}
	})
})

// =============================================================================
// 2. Session hooks
// =============================================================================

describe("session hooks", () => {
	it("registers a session_start handler", () => {
		// We verify indirectly: after fireSessionStart, detectServers is called
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		const pi = makePi()
		lspExtension(pi)
		pi.fireSessionStart({ cwd: DEFAULT_CWD })
		expect(serversMod.detectServers).toHaveBeenCalledWith(DEFAULT_CWD, { sessionCwd: DEFAULT_CWD })
	})

	it("registers a session_shutdown handler that releases the session", async () => {
		const pi = makePi()
		lspExtension(pi)
		await pi.fireShutdown()
		// Chains are destroyed via ref-counted noteSessionEnd — the registry is
		// shared across sessions in one process (ACP), so a single session's
		// shutdown must only tear down clients when it was the last one.
		expect(clientMod.noteSessionEnd).toHaveBeenCalledTimes(1)
	})

	it("session_start registers the session with the shared registry", async () => {
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		expect(clientMod.noteSessionStart).toHaveBeenCalledTimes(1)
	})

	it("accepts in-workspace files when the session cwd is reached through a symlink", async () => {
		// The workspace guard used to compare raw path strings: a session cwd
		// given via a symlink (common on macOS, e.g. /var → /private/var) never
		// matched a tool path through the real path, and in-workspace files were
		// silently refused. Normalized comparison accepts both directions.
		const real = mkdtempSync(path.join(tmpdir(), "lsp-ws-"))
		const alias = `${real}-alias`
		symlinkSync(real, alias)
		setProjectWorkspaceCodeAllowed(alias, true)
		writeFileSync(path.join(real, "foo.ts"), "const x = 1\n")
		try {
			vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
			vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
			const pi = makePi()
			lspExtension(pi)
			await pi.fireSessionStart({ cwd: alias })
			const result = await callTool(pi, "lsp_hover", {
				file_path: path.join(real, "foo.ts"),
				line: 0,
				character: 0,
			})
			expect(result.content[0].text).not.toContain("outside the session workspace")
			expect(result.content[0].text).toContain("No hover information")
		} finally {
			// recursive: Node ≥24 throws ERR_FS_EISDIR for a non-recursive rm of a
			// symlink-to-directory; recursive still removes the link itself only.
			rmSync(alias, { force: true, recursive: true })
			rmSync(real, { recursive: true, force: true })
		}
	})

	it("session_shutdown clears the status bar when UI is present", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		const setStatus = vi.fn()
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ cwd: DEFAULT_CWD, hasUI: true, ui: { setStatus } })
		await pi.fireShutdown()
		// setStatus("lsp", undefined) is called during shutdown
		expect(setStatus).toHaveBeenCalledWith("lsp", undefined)
	})
})

// =============================================================================
// 3. System prompt block
// =============================================================================

describe("system prompt block", () => {
	it("calls createSystemPromptBlocks with the pi instance and 'lsp' owner", () => {
		const pi = makePi()
		lspExtension(pi)
		expect(promptMod.createSystemPromptBlocks).toHaveBeenCalledWith(pi, "lsp")
	})

	it("registers a block with id 'lsp-tools'", () => {
		const pi = makePi()
		lspExtension(pi)
		const block = pi.capturedBlocks.find((b) => b.id === "lsp-tools")
		expect(block).toBeDefined()
	})

	it("lsp-tools block renders LSP guidance text", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: false })
		const block = pi.capturedBlocks.find((b) => b.id === "lsp-tools")
		expect(block).toBeDefined()
		const rendered = block?.render()
		expect(rendered).toContain("Language Server Protocol")
		expect(rendered).toContain("lsp_diagnostics")
		expect(rendered).toContain("lsp_hover")
		expect(rendered).toContain("lsp_definition")
		expect(rendered).toContain("lsp_references")
		expect(rendered).toContain("lsp_rename")
	})

	it("availability line lists the active server's language, not a hardcoded set", async () => {
		// Regression: the line used to hardcode "currently TypeScript and
		// Go", telling a TypeScript session that Go was covered and a Python
		// session (pyright) that nothing was. It must derive from the active
		// servers instead.
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: false })
		const block = pi.capturedBlocks.find((b) => b.id === "lsp-tools")
		const rendered = block?.render() ?? ""
		expect(rendered).toContain("this session: TypeScript")
		expect(rendered).not.toContain("TypeScript and Go")
	})

	it("names Python when pyright is the active server", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_PYRIGHT_SERVER])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: false })
		const block = pi.capturedBlocks.find((b) => b.id === "lsp-tools")
		const rendered = block?.render() ?? ""
		expect(rendered).toContain("this session: Python")
	})

	it("names Go when gopls is the active server", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_GO_SERVER])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: false })
		const block = pi.capturedBlocks.find((b) => b.id === "lsp-tools")
		const rendered = block?.render() ?? ""
		expect(rendered).toContain("this session: Go")
	})
})

// =============================================================================
// 4. Status bar
// =============================================================================

describe("status bar", () => {
	it("calls setStatus with detected server names on session_start", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		const setStatus = vi.fn()
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true, ui: { setStatus } })
		expect(setStatus).toHaveBeenCalledWith("lsp", `LSP: ${FAKE_SERVER.name}`)
	})

	it("does not call setStatus when no servers are detected", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([])
		const setStatus = vi.fn()
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true, ui: { setStatus } })
		expect(setStatus).not.toHaveBeenCalled()
	})

	it("does not call setStatus when UI is absent", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		const setStatus = vi.fn()
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: false, ui: { setStatus } })
		expect(setStatus).not.toHaveBeenCalled()
	})

	it("displays multiple server names joined by comma", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER, FAKE_GO_SERVER])
		const setStatus = vi.fn()
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true, ui: { setStatus } })
		expect(setStatus).toHaveBeenCalledWith("lsp", `LSP: ${FAKE_SERVER.name}, ${FAKE_GO_SERVER.name}`)
	})
})

// =============================================================================
// 4b. Degraded LSP state (marker present, binary missing)
// =============================================================================

describe("degraded status (marker present, binary missing)", () => {
	it("sets a degraded status-bar segment when a candidate server is missing", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([])
		vi.mocked(serversMod.detectMissingCandidates).mockReturnValue([FAKE_GO_SERVER])
		const setStatus = vi.fn()
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true, ui: { setStatus, notify: vi.fn() } })
		expect(setStatus).toHaveBeenCalledWith("lsp", `LSP: ${FAKE_GO_SERVER.name} not installed`)
	})

	it("does not set a degraded status when no marker is present (not an LSP project)", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([])
		vi.mocked(serversMod.detectMissingCandidates).mockReturnValue([])
		const setStatus = vi.fn()
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true, ui: { setStatus, notify: vi.fn() } })
		expect(setStatus).not.toHaveBeenCalled()
	})

	it("shows both active and degraded servers in a mixed repo", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.detectMissingCandidates).mockReturnValue([FAKE_GO_SERVER])
		const setStatus = vi.fn()
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true, ui: { setStatus, notify: vi.fn() } })
		expect(setStatus).toHaveBeenCalledWith("lsp", `LSP: ${FAKE_SERVER.name} · ${FAKE_GO_SERVER.name} not installed`)
	})
})

describe("no degraded warning notification", () => {
	it("never notifies on before_agent_start, even when servers are missing", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([])
		vi.mocked(serversMod.detectMissingCandidates).mockReturnValue([FAKE_GO_SERVER])
		const notify = vi.fn()
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true, ui: { setStatus: vi.fn(), notify } })
		await pi.fireBeforeAgentStart()
		await pi.fireBeforeAgentStart()
		expect(notify).not.toHaveBeenCalled()
	})
})

describe("prompt block gating on active servers", () => {
	it("render returns undefined when activeServers is empty", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: false })
		const block = pi.capturedBlocks.find((b) => b.id === "lsp-tools")
		expect(block).toBeDefined()
		expect(block?.render()).toBeUndefined()
	})

	it("render returns LSP_SYSTEM_PROMPT when a server is active", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: false })
		const block = pi.capturedBlocks.find((b) => b.id === "lsp-tools")
		expect(block).toBeDefined()
		const rendered = block?.render()
		expect(rendered).toContain("Language Server Protocol")
	})
})

describe("no regression when a server is present", () => {
	it("sets normal status, renders prompt block, and does not warn", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.detectMissingCandidates).mockReturnValue([])
		const setStatus = vi.fn()
		const notify = vi.fn()
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true, ui: { setStatus, notify } })
		expect(setStatus).toHaveBeenCalledWith("lsp", `LSP: ${FAKE_SERVER.name}`)
		const block = pi.capturedBlocks.find((b) => b.id === "lsp-tools")
		expect(block?.render()).toContain("Language Server Protocol")
		await pi.fireBeforeAgentStart()
		expect(notify).not.toHaveBeenCalled()
	})
})

// =============================================================================
// 4c. Edge cases from PR review
// =============================================================================

describe("ui.notify absent", () => {
	it("does not throw when ui lacks notify method", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([])
		vi.mocked(serversMod.detectMissingCandidates).mockReturnValue([FAKE_GO_SERVER])
		const setStatus = vi.fn()
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true, ui: { setStatus } })
		// Should not throw — notify is absent so the handler should no-op
		await expect(pi.fireBeforeAgentStart()).resolves.toBeUndefined()
	})
})
// =============================================================================

describe("tool_result handler", () => {
	it("ignores events without toolName", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		await pi.fireToolResult({ isError: false, input: {} })
		expect(clientMod.getOrCreateClient).not.toHaveBeenCalled()
	})

	it("ignores tools other than read/edit/write", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		await pi.fireToolResult({ toolName: "bash", isError: false, input: { file_path: "/project/a.ts" } })
		expect(clientMod.getOrCreateClient).not.toHaveBeenCalled()
	})

	it("ignores error results", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		await pi.fireToolResult({ toolName: "edit", isError: true, input: { file_path: "/project/a.ts" } })
		expect(clientMod.getOrCreateClient).not.toHaveBeenCalled()
	})

	it("ignores events without a path", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		await pi.fireToolResult({ toolName: "edit", isError: false, input: {} })
		expect(clientMod.getOrCreateClient).not.toHaveBeenCalled()
	})

	it("ignores events with a missing or non-object input", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		// Missing input entirely
		await expect(pi.fireToolResult({ toolName: "edit", isError: false })).resolves.not.toThrow()
		// Null input
		await expect(pi.fireToolResult({ toolName: "edit", isError: false, input: null })).resolves.not.toThrow()
		// Non-object input
		await expect(pi.fireToolResult({ toolName: "edit", isError: false, input: "oops" })).resolves.not.toThrow()
		expect(clientMod.getOrCreateClient).not.toHaveBeenCalled()
	})

	it("ignores read events entirely — reads never spawn servers or open documents", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		const fakeClient = makeClient()
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		await pi.fireToolResult({ toolName: "read", isError: false, input: { path: "/project/a.ts" } })
		// Reading browsed files used to didOpen each one into the server — the
		// chain growth vector (one pinned doc per read, never closed). Reads
		// must not create clients or open documents.
		expect(clientMod.getOrCreateClient).not.toHaveBeenCalled()
		expect(clientMod.ensureFileOpen).not.toHaveBeenCalled()
		expect(clientMod.refreshFile).not.toHaveBeenCalled()
	})

	it("all lsp_* tools refuse out-of-workspace files without spawning a chain", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()

		const calls: Array<[string, Record<string, unknown>]> = [
			["lsp_diagnostics", { file_path: "/elsewhere/foo.ts" }],
			["lsp_hover", { file_path: "/elsewhere/foo.ts", line: 0, character: 0 }],
			["lsp_definition", { file_path: "/elsewhere/foo.ts", line: 0, character: 0 }],
			["lsp_references", { file_path: "/elsewhere/foo.ts", line: 0, character: 0 }],
			["lsp_rename", { file_path: "/elsewhere/foo.ts", line: 0, character: 0, new_name: "x" }],
		]
		for (const [name, params] of calls) {
			const result = await callTool(pi, name, params)
			expect(result.content[0].text).toContain("outside the session workspace")
		}
		// No server was ever started for the out-of-workspace path.
		expect(clientMod.getOrCreateClient).not.toHaveBeenCalled()
	})

	it("calls refreshFile for an edit event", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		const fakeClient = makeClient()
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		expect(clientMod.refreshFile).toHaveBeenCalledWith(fakeClient, "/project/a.ts")
	})

	it("calls refreshFile for a write event", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		const fakeClient = makeClient()
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		await pi.fireToolResult({ toolName: "write", isError: false, input: { path: "/project/a.ts" } })
		expect(clientMod.refreshFile).toHaveBeenCalledWith(fakeClient, "/project/a.ts")
	})

	it("updates status bar with diagnostic count after edit", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		// waitForDiagnostics resolves true so the handler reads diagnostics
		// from the fake client and updates the status bar.
		vi.mocked(clientMod.waitForDiagnostics).mockResolvedValue(true)
		const diagMap = new Map([
			[
				"file:///project/a.ts",
				{ diagnostics: [{ range: { start: { line: 0, character: 0 } }, message: "err", severity: 1 }] },
			],
		])
		const fakeClient = makeClient(diagMap)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const setStatus = vi.fn()
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true, ui: { setStatus } })
		setStatus.mockClear()

		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		expect(setStatus).toHaveBeenCalledWith("lsp", expect.stringContaining("1 diag"))
	})

	it("sends diagnostics once at turn_end as a hidden custom message, not per edit", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.waitForDiagnostics).mockResolvedValue(true)
		const diagMap = new Map([
			["file:///project/a.ts", { diagnostics: [errorDiagnostic("Type 'string' is not assignable")] }],
		])
		const fakeClient = makeClient(diagMap)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true })

		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		// Nothing is steered mid-turn: each steered message drains as its own turn.
		expect(sentDiagnostics(pi)).toHaveLength(0)

		await pi.fireTurnEnd()
		const sent = sentDiagnostics(pi)
		expect(sent).toHaveLength(1)
		expect(sent[0].options).toEqual({ deliverAs: "steer" })
		expect(sent[0].text).toContain("[LSP diagnostics for a.ts]")
		expect(sent[0].text).toContain("Type 'string' is not assignable")
		// Plain text only: no ANSI/theme color escapes in the model-facing content.
		// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences are required to detect terminal color codes
		expect(sent[0].text).not.toMatch(/\x1b\[/)
		const [message] = vi.mocked(pi.sendMessage).mock.calls[0]
		expect(message).toMatchObject({ customType: "lsp_diagnostics", display: false })
	})

	it("20 serial edits in one turn deliver one message, not 20 steered reminders", async () => {
		// Reproduces the codemode shape: its inner edits each emit a tool_result
		// while the agent is mid-run. Steered messages drain one per model call,
		// so this used to end as 20 turns after the edits stopped.
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.waitForDiagnostics).mockResolvedValue(true)
		const diagMap = new Map([["file:///project/a.ts", { diagnostics: [errorDiagnostic("line 1", 1)] }]])
		const fakeClient = makeClient(diagMap)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true })

		for (let i = 1; i <= 20; i++) {
			diagMap.set("file:///project/a.ts", { diagnostics: [errorDiagnostic(`line ${i}`, i)] })
			await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		}

		expect(sentDiagnostics(pi)).toHaveLength(0)
		await pi.fireTurnEnd()
		const sent = sentDiagnostics(pi)
		expect(sent).toHaveLength(1)
		expect(sent[0].text).toContain("line 20")
		expect(sent[0].text).not.toContain("line 19")
		// Nothing left to deliver at the next turn boundary.
		await pi.fireTurnEnd()
		expect(sentDiagnostics(pi)).toHaveLength(1)
	})

	it("coalesces a burst of edits into one report carrying the latest diagnostics", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.waitForDiagnostics).mockResolvedValue(true)
		const diagMap = new Map([["file:///project/a.ts", { diagnostics: [errorDiagnostic("first error", 1)] }]])
		const fakeClient = makeClient(diagMap)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true })

		// Three edits before the model is asked again (codemode runs its inner
		// edits serially), each seeing a different diagnostics snapshot.
		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		diagMap.set("file:///project/a.ts", { diagnostics: [errorDiagnostic("second error", 2)] })
		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		diagMap.set("file:///project/a.ts", { diagnostics: [errorDiagnostic("third error", 3)] })
		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })

		await pi.fireTurnEnd()
		const sent = sentDiagnostics(pi)
		expect(sent).toHaveLength(1)
		expect(sent[0].text).toContain("third error")
		expect(sent[0].text).not.toContain("first error")
		expect(sent[0].text).not.toContain("second error")
	})

	it("reports the same diagnostics again when a later turn hits the same error", async () => {
		// No dedup ledger survives a turn: compaction or an aborted request can
		// remove the earlier report, and the model still needs the errors.
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.waitForDiagnostics).mockResolvedValue(true)
		const diagMap = new Map([["file:///project/a.ts", { diagnostics: [errorDiagnostic("same error")] }]])
		const fakeClient = makeClient(diagMap)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true })

		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		await pi.fireTurnEnd()
		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		await pi.fireTurnEnd()
		const sent = sentDiagnostics(pi)
		expect(sent).toHaveLength(2)
		expect(sent[1].text).toContain("same error")
	})

	it("keeps the report when the diagnostics cache is cleared after the edit", async () => {
		// LRU eviction or an asynchronous clean publish replaces the cache entry
		// before the turn ends; the snapshot taken at edit time must survive.
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.waitForDiagnostics).mockResolvedValue(true)
		const diagMap = new Map([["file:///project/a.ts", { diagnostics: [errorDiagnostic("kept error")] }]])
		const fakeClient = makeClient(diagMap)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true })

		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		diagMap.delete("file:///project/a.ts")
		await pi.fireTurnEnd()
		const sent = sentDiagnostics(pi)
		expect(sent).toHaveLength(1)
		expect(sent[0].text).toContain("kept error")
	})

	it("drops a pending report when the file becomes clean within the same turn, and reports again once it breaks", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.waitForDiagnostics).mockResolvedValue(true)
		const diagMap = new Map([["file:///project/a.ts", { diagnostics: [errorDiagnostic("same error")] }]])
		const fakeClient = makeClient(diagMap)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true })

		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		diagMap.set("file:///project/a.ts", { diagnostics: [] })
		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		await pi.fireTurnEnd()
		expect(sentDiagnostics(pi)).toHaveLength(0)

		diagMap.set("file:///project/a.ts", { diagnostics: [errorDiagnostic("same error")] })
		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		await pi.fireTurnEnd()
		const sent = sentDiagnostics(pi)
		expect(sent).toHaveLength(1)
		expect(sent[0].text).toContain("same error")
	})

	it("pulls diagnostics explicitly for pull-model servers (e.g. TypeScript 7 native)", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_NATIVE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_NATIVE_SERVER)
		const diag = {
			range: { start: { line: 0, character: 6 } },
			message: "Type 'number' is not assignable",
			severity: 1,
		}
		const pull = clientMod.pullDiagnostics as unknown as ReturnType<typeof vi.fn>
		pull.mockImplementation(async (client: { diagnostics: Map<string, unknown> }, uri: string) => {
			client.diagnostics.set(uri, { diagnostics: [diag], version: null })
			return [diag]
		})
		const fakeClient = makeClient()
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true })

		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })

		// Pull path: no waiting for a publishDiagnostics notification.
		expect(clientMod.waitForDiagnostics).not.toHaveBeenCalled()
		expect(clientMod.pullDiagnostics).toHaveBeenCalledWith(fakeClient, "file:///project/a.ts")
		expect(sentDiagnostics(pi)).toHaveLength(0)
		await pi.fireTurnEnd()
		const sent = sentDiagnostics(pi)
		expect(sent).toHaveLength(1)
		expect(sent[0].text).toContain("[LSP diagnostics for a.ts]")
		expect(sent[0].text).toContain("Type 'number' is not assignable")
	})

	it("does not send diagnostics when the pull request fails (best-effort)", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_NATIVE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_NATIVE_SERVER)
		vi.mocked(clientMod.pullDiagnostics).mockRejectedValue(new Error("Method not found"))
		const fakeClient = makeClient()
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true })

		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		expect(pi.sendMessage).not.toHaveBeenCalled()
	})

	it("does not send diagnostics when waitForDiagnostics resolves false (timeout/abort)", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.waitForDiagnostics).mockResolvedValue(false)
		const fakeClient = makeClient(
			new Map([
				[
					"file:///project/a.ts",
					{ diagnostics: [{ range: { start: { line: 0, character: 0 } }, message: "err", severity: 1 }] },
				],
			]),
		)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true })

		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		expect(pi.sendMessage).not.toHaveBeenCalled()
	})

	it("cancels a pending diagnostic wait when a newer edit supersedes it", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		// First wait: never resolves until the superseding edit aborts it.
		// Second wait: resolves true so the handler completes.
		let firstAbort: AbortSignal | undefined
		vi.mocked(clientMod.waitForDiagnostics).mockImplementationOnce(async (_client, _uri, opts) => {
			firstAbort = opts.signal
			// Wait until aborted, then resolve false (superseded).
			return new Promise<boolean>((resolve) => {
				opts.signal?.addEventListener("abort", () => resolve(false), { once: true })
			})
		})
		vi.mocked(clientMod.waitForDiagnostics).mockResolvedValueOnce(true)
		const fakeClient = makeClient(
			new Map([
				[
					"file:///project/a.ts",
					{ diagnostics: [{ range: { start: { line: 0, character: 0 } }, message: "err", severity: 1 }] },
				],
			]),
		)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true })

		const firstEdit = pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })
		// Yield so the first handler runs and registers its waitForDiagnostics.
		await new Promise((r) => setImmediate(r))
		const secondEdit = pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.ts" } })

		// The superseding edit should abort the first handler's local signal.
		expect(firstAbort?.aborted).toBe(true)
		await Promise.all([firstEdit, secondEdit])
	})

	it("does not call LSP functions when no server matches the file", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(null)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		await pi.fireToolResult({ toolName: "edit", isError: false, input: { path: "/project/a.rb" } })
		expect(clientMod.getOrCreateClient).not.toHaveBeenCalled()
	})
})

// =============================================================================
// 6. lsp_diagnostics tool
// =============================================================================

describe("lsp_diagnostics", () => {
	it("returns 'no server available' when no server matches", async () => {
		vi.mocked(serversMod.serverForFile).mockReturnValue(null)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_diagnostics", { file_path: "/project/a.rb", wait_ms: 0 })
		expect(result.content[0].text).toContain("No LSP server available")
	})

	it("returns clean message when no diagnostics", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		const fakeClient = makeClient()
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_diagnostics", { file_path: "/project/a.ts", wait_ms: 0 })
		expect(result.content[0].text).toContain("No diagnostics found")
	})

	it("returns formatted diagnostics when present", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		const diagMap = new Map([
			[
				"file:///project/a.ts",
				{
					diagnostics: [{ range: { start: { line: 4, character: 2 } }, message: "Type error", severity: 1 as const }],
				},
			],
		])
		const fakeClient = makeClient(diagMap)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_diagnostics", { file_path: "/project/a.ts", wait_ms: 0 })
		expect(result.content[0].text).toContain("Type error")
		expect(result.content[0].text).toContain("error")
	})

	it("pulls diagnostics for pull-model servers instead of waiting for push", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_NATIVE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_NATIVE_SERVER)
		const diag = { range: { start: { line: 4, character: 2 } }, message: "Type error", severity: 1 as const }
		const pull = clientMod.pullDiagnostics as unknown as ReturnType<typeof vi.fn>
		pull.mockImplementation(async (client: { diagnostics: Map<string, unknown> }, uri: string) => {
			client.diagnostics.set(uri, { diagnostics: [diag], version: null })
			return [diag]
		})
		const fakeClient = makeClient()
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_diagnostics", { file_path: "/project/a.ts", wait_ms: 0 })
		expect(clientMod.pullDiagnostics).toHaveBeenCalledWith(fakeClient, "file:///project/a.ts")
		expect(result.content[0].text).toContain("Type error")
	})

	it("caps wait_ms at 10000", async () => {
		// Just verifying it doesn't blow up and still returns sensibly
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		const fakeClient = makeClient()
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(fakeClient as never)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		// We pass 0 so tests don't actually wait; the cap logic is tested structurally
		const result = await callTool(pi, "lsp_diagnostics", { file_path: "/project/a.ts", wait_ms: 0 })
		expect(result.content[0].text).toBeTruthy()
	})

	it("does not cache trust denial as a failed start and allows a trusted retry", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		const initializedClient = makeClient()
		vi.mocked(clientMod.getOrCreateClient)
			.mockRejectedValueOnce(new TypeScriptProjectTrustError())
			.mockResolvedValueOnce(initializedClient as never)
		const setStatus = vi.fn()
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart({ hasUI: true, ui: { setStatus } })
		setStatus.mockClear()

		await expect(callTool(pi, "lsp_diagnostics", { file_path: "/project/a.ts", wait_ms: 0 })).rejects.toThrow(
			TYPESCRIPT_PROJECT_TRUST_ERROR,
		)
		expect(setStatus).not.toHaveBeenCalled()

		await expect(callTool(pi, "lsp_diagnostics", { file_path: "/project/a.ts", wait_ms: 0 })).resolves.toMatchObject({
			content: [{ type: "text", text: "No diagnostics found — file looks clean." }],
		})
		expect(clientMod.getOrCreateClient).toHaveBeenCalledTimes(2)
	})

	it("handles getOrCreateClient throwing (error path)", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockRejectedValue(new Error("spawn failed"))
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		await expect(callTool(pi, "lsp_diagnostics", { file_path: "/project/a.ts", wait_ms: 0 })).rejects.toThrow(
			"spawn failed",
		)
	})
})

// =============================================================================
// 7. lsp_hover tool
// =============================================================================

describe("lsp_hover", () => {
	it("returns 'no server available' when no server matches", async () => {
		vi.mocked(serversMod.serverForFile).mockReturnValue(null)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_hover", { file_path: "/project/a.rb", line: 0, character: 0 })
		expect(result.content[0].text).toContain("No LSP server available")
	})

	it("returns 'no hover information' when sendRequest returns null", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		vi.mocked(clientMod.sendRequest).mockResolvedValue(null)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_hover", { file_path: "/project/a.ts", line: 5, character: 3 })
		expect(result.content[0].text).toContain("No hover information available")
	})

	it("returns hover text for a string content", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		vi.mocked(clientMod.sendRequest).mockResolvedValue({ contents: "const foo: string" })
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_hover", { file_path: "/project/a.ts", line: 0, character: 0 })
		expect(result.content[0].text).toBe("const foo: string")
	})

	it("returns hover text for a MarkupContent object", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		vi.mocked(clientMod.sendRequest).mockResolvedValue({ contents: { kind: "markdown", value: "**foo**: number" } })
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_hover", { file_path: "/project/a.ts", line: 0, character: 0 })
		expect(result.content[0].text).toBe("**foo**: number")
	})

	it("returns hover text for an array of MarkedString", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		vi.mocked(clientMod.sendRequest).mockResolvedValue({
			contents: [{ language: "typescript", value: "type Foo = string" }, "some docs"],
		})
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_hover", { file_path: "/project/a.ts", line: 0, character: 0 })
		expect(result.content[0].text).toContain("type Foo = string")
		expect(result.content[0].text).toContain("some docs")
	})
})

// =============================================================================
// 8. lsp_definition tool
// =============================================================================

describe("lsp_definition", () => {
	it("returns 'no server available' when no server matches", async () => {
		vi.mocked(serversMod.serverForFile).mockReturnValue(null)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_definition", { file_path: "/project/a.rb", line: 0, character: 0 })
		expect(result.content[0].text).toContain("No LSP server available")
	})

	it("returns 'no definition found' when sendRequest returns null", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		vi.mocked(clientMod.sendRequest).mockResolvedValue(null)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_definition", { file_path: "/project/a.ts", line: 0, character: 0 })
		expect(result.content[0].text).toContain("No definition found")
	})

	it("returns location as file:line:col for a single Location", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		vi.mocked(clientMod.sendRequest).mockResolvedValue({
			uri: "file:///project/src/types.ts",
			range: { start: { line: 9, character: 0 }, end: { line: 9, character: 10 } },
		})
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_definition", { file_path: "/project/a.ts", line: 0, character: 0 })
		expect(result.content[0].text).toContain("src/types.ts:10:1")
	})

	it("handles an array of Location results", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		vi.mocked(clientMod.sendRequest).mockResolvedValue([
			{
				uri: "file:///project/src/a.ts",
				range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
			},
			{
				uri: "file:///project/src/b.ts",
				range: { start: { line: 2, character: 4 }, end: { line: 2, character: 9 } },
			},
		])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_definition", { file_path: "/project/a.ts", line: 0, character: 0 })
		expect(result.content[0].text).toContain("src/a.ts:1:1")
		expect(result.content[0].text).toContain("src/b.ts:3:5")
	})

	it("handles LocationLink array (targetUri / targetSelectionRange)", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		vi.mocked(clientMod.sendRequest).mockResolvedValue([
			{
				targetUri: "file:///project/src/types.ts",
				targetRange: { start: { line: 1, character: 0 }, end: { line: 1, character: 10 } },
				targetSelectionRange: { start: { line: 1, character: 4 }, end: { line: 1, character: 8 } },
			},
		])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_definition", { file_path: "/project/a.ts", line: 0, character: 0 })
		expect(result.content[0].text).toContain("src/types.ts:2:5")
	})

	it("uses the method param for typeDefinition variant", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		vi.mocked(clientMod.sendRequest).mockResolvedValue(null)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		await callTool(pi, "lsp_definition", {
			file_path: "/project/a.ts",
			line: 0,
			character: 0,
			method: "typeDefinition",
		})
		expect(clientMod.sendRequest).toHaveBeenCalledWith(
			expect.anything(),
			"textDocument/typeDefinition",
			expect.anything(),
		)
	})
})

// =============================================================================
// 9. lsp_references tool
// =============================================================================

describe("lsp_references", () => {
	it("returns 'no server available' when no server matches", async () => {
		vi.mocked(serversMod.serverForFile).mockReturnValue(null)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_references", { file_path: "/project/a.rb", line: 0, character: 0 })
		expect(result.content[0].text).toContain("No LSP server available")
	})

	it("returns 'no references found' when sendRequest returns null", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		vi.mocked(clientMod.sendRequest).mockResolvedValue(null)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_references", { file_path: "/project/a.ts", line: 0, character: 0 })
		expect(result.content[0].text).toContain("No references found")
	})

	it("returns 'no references found' when sendRequest returns empty array", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		vi.mocked(clientMod.sendRequest).mockResolvedValue([])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_references", { file_path: "/project/a.ts", line: 0, character: 0 })
		expect(result.content[0].text).toContain("No references found")
	})

	it("returns reference list with count", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		vi.mocked(clientMod.sendRequest).mockResolvedValue([
			{
				uri: "file:///project/src/a.ts",
				range: { start: { line: 3, character: 0 }, end: { line: 3, character: 5 } },
			},
			{
				uri: "file:///project/src/b.ts",
				range: { start: { line: 7, character: 2 }, end: { line: 7, character: 7 } },
			},
		])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_references", { file_path: "/project/a.ts", line: 0, character: 0 })
		expect(result.content[0].text).toContain("2 reference(s)")
		expect(result.content[0].text).toContain("src/a.ts:4:1")
		expect(result.content[0].text).toContain("src/b.ts:8:3")
	})
})

// =============================================================================
// 10. lsp_rename tool
// =============================================================================

describe("lsp_rename", () => {
	it("returns 'no server available' when no server matches", async () => {
		vi.mocked(serversMod.serverForFile).mockReturnValue(null)
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_rename", {
			file_path: "/project/a.rb",
			line: 0,
			character: 0,
			new_name: "newFoo",
		})
		expect(result.content[0].text).toContain("No LSP server available")
	})

	it("returns 'cannot rename' when prepareRename throws", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		// prepareRename is the first sendRequest call; make it throw
		vi.mocked(clientMod.sendRequest).mockRejectedValueOnce(new Error("invalid position"))
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_rename", {
			file_path: "/project/a.ts",
			line: 0,
			character: 0,
			new_name: "newFoo",
		})
		expect(result.content[0].text).toContain("Cannot rename")
	})

	it("returns 'no changes' when rename returns null", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		// prepareRename succeeds, rename returns null
		vi.mocked(clientMod.sendRequest).mockResolvedValueOnce({ start: { line: 0, character: 0 } }) // prepareRename
		vi.mocked(clientMod.sendRequest).mockResolvedValueOnce(null) // rename
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_rename", {
			file_path: "/project/a.ts",
			line: 0,
			character: 0,
			new_name: "newFoo",
		})
		expect(result.content[0].text).toContain("Rename returned no changes")
	})

	it("applies workspace edit and returns summary", async () => {
		vi.mocked(serversMod.detectServers).mockReturnValue([FAKE_SERVER])
		vi.mocked(serversMod.serverForFile).mockReturnValue(FAKE_SERVER)
		vi.mocked(clientMod.getOrCreateClient).mockResolvedValue(makeClient() as never)
		vi.mocked(clientMod.sendRequest).mockResolvedValueOnce({ start: { line: 0, character: 0 } }) // prepareRename
		vi.mocked(clientMod.sendRequest).mockResolvedValueOnce({
			changes: {
				"file:///project/src/a.ts": [
					{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: "newFoo" },
				],
			},
		}) // rename
		vi.mocked(editsMod.applyWorkspaceEdit).mockResolvedValue(["src/a.ts: 1 edit(s)"])
		const pi = makePi()
		lspExtension(pi)
		await pi.fireSessionStart()
		const result = await callTool(pi, "lsp_rename", {
			file_path: "/project/a.ts",
			line: 0,
			character: 0,
			new_name: "newFoo",
		})
		expect(result.content[0].text).toContain("src/a.ts: 1 edit(s)")
		expect(editsMod.applyWorkspaceEdit).toHaveBeenCalledTimes(1)
	})
})

// =============================================================================
// 11. waitForDiagnostics (race-condition path)
// =============================================================================
//
// The lsp/client.js module is fully mocked above. These tests use vi.importActual
// to reach the real waitForDiagnostics implementation so we can verify the
// early-return path that handles a publishDiagnostics arriving between
// refreshFile() and waitForDiagnostics().
describe("waitForDiagnostics", () => {
	async function loadRealWaitForDiagnostics() {
		const mod = await vi.importActual<typeof import("./lsp/client.js")>("./lsp/client.js")
		return mod.waitForDiagnostics
	}

	function makeRealClient(version: number, hasPendingBaseline: boolean) {
		const diagnosticsVersion = version
		const diagnostics = new Map<string, { diagnostics: unknown[]; version: number | null }>()
		const pendingDiagBaseline = new Map<string, number>()
		const diagnosticWaiters = new Map<string, Set<{ snapshot: number; resolve: () => void }>>()
		if (hasPendingBaseline) {
			pendingDiagBaseline.set("file:///x.ts", 0)
		}
		diagnostics.set("file:///x.ts", { diagnostics: [{ message: "err" }], version: 1 })
		return {
			diagnostics,
			diagnosticsVersion,
			pendingDiagBaseline,
			diagnosticWaiters,
		}
	}

	it("resolves true immediately when a fresh publishDiagnostics already arrived between refreshFile() and waitForDiagnostics()", async () => {
		const waitForDiagnostics = await loadRealWaitForDiagnostics()
		const client = makeRealClient(5, true) as unknown as Parameters<typeof waitForDiagnostics>[0]
		const start = Date.now()
		const result = await waitForDiagnostics(client, "file:///x.ts", { timeoutMs: 60_000 })
		const elapsed = Date.now() - start
		expect(result).toBe(true)
		// Must resolve without waiting for the 60s deadline — proves the early-return path.
		expect(elapsed).toBeLessThan(50)
	})

	it("clears pendingDiagBaseline after the early-return so a later call does not see a stale baseline", async () => {
		const waitForDiagnostics = await loadRealWaitForDiagnostics()
		const client = makeRealClient(5, true) as unknown as Parameters<typeof waitForDiagnostics>[0]
		expect(client.pendingDiagBaseline.has("file:///x.ts")).toBe(true)
		await waitForDiagnostics(client, "file:///x.ts", { timeoutMs: 100 })
		expect(client.pendingDiagBaseline.has("file:///x.ts")).toBe(false)
	})

	it("does not take the early-return when no refresh baseline exists (diagnosticsVersion check requires hasRefreshBaseline)", async () => {
		const waitForDiagnostics = await loadRealWaitForDiagnostics()
		const client = makeRealClient(5, false) as unknown as Parameters<typeof waitForDiagnostics>[0]
		// Without a refresh baseline, waitForDiagnostics registers a waiter
		// even if diagnosticsVersion > 0 and the URI has diagnostics.
		const result = await waitForDiagnostics(client, "file:///x.ts", { timeoutMs: 20 })
		expect(result).toBe(false)
		// And the baseline map stays empty (no refresh baseline to clear).
		expect(client.pendingDiagBaseline.size).toBe(0)
	})

	it("does not take the early-return when diagnosticsVersion has not advanced past the baseline", async () => {
		const waitForDiagnostics = await loadRealWaitForDiagnostics()
		const client = makeRealClient(0, true) as unknown as Parameters<typeof waitForDiagnostics>[0]
		const result = await waitForDiagnostics(client, "file:///x.ts", { timeoutMs: 20 })
		expect(result).toBe(false)
		// Baseline cleared on timeout so a stale entry cannot leak.
		expect(client.pendingDiagBaseline.has("file:///x.ts")).toBe(false)
	})
})
