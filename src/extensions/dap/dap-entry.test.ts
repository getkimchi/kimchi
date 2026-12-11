// extensions/dap/dap-entry.test.ts
//
// Verifies the DAP extension entry point (src/extensions/dap.ts):
//   - session_start detects adapters and sets the status footer
//     (`DAP: <names>` / `DAP: <names> not installed` / partial)
//   - session_shutdown calls clearAllSessions + shutdownAll and clears footer
//   - no before_agent_start handler: degraded state lives in the footer only
//   - system prompt block renders `## Debugger (DAP)` only when adapters active
//   - Layer 1 tools are registered on session_start
//
// We mock ./dap/adapters.js and ./dap/client.js so no subprocesses are spawned.
// The extension factory (default export) is called with a mock ExtensionAPI that
// captures `on` handlers, `registerTool` calls, and `setStatus`/`notify` calls.

import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetProjectScopeTrustForTests, setProjectScopeTrusted } from "../../project-scope-trust.js"
import { runAsAgentWorker } from "../agent-worker-context.js"
import { revealDeferredTool } from "../deferred-reveal.js"
import { DAP_PROJECT_TRUST_ERROR } from "./project-trust.js"
import type { DapAdapterConfig } from "./types.js"

// =============================================================================
// Mock adapter registry — controlled from tests via setAdapters()
// =============================================================================

const adapterState = vi.hoisted(() => ({
	active: [] as DapAdapterConfig[],
	missing: [] as DapAdapterConfig[],
}))

vi.mock("./adapters.js", () => ({
	detectAdapters: vi.fn(() => adapterState.active),
	detectMissingAdapters: vi.fn(() => adapterState.missing),
	adapterForFile: vi.fn(() => adapterState.active[0] ?? null),
	adapterForDirectory: vi.fn(() => null),
	adapterExists: vi.fn(() => true),
	allAdapters: vi.fn(() => adapterState.active),
	// Mirrors the old adapterForFile-driven behavior: first active adapter
	// resolves the program; an explicit name matches by name.
	resolveAdapterForProgram: vi.fn((opts: { adapterName?: string }) =>
		opts.adapterName
			? (adapterState.active.find((a) => a.name === opts.adapterName) ?? null)
			: (adapterState.active[0] ?? null),
	),
}))

// =============================================================================
// Mock DAP client — no subprocess; shutdownAll/clearAllSessions are stubs
// =============================================================================

const clientState = vi.hoisted(() => ({
	shutdownAllCalled: false,
	clearAllCalled: false,
	shutdownAllCalls: 0,
	clearAllCalls: 0,
	getOrCreateCalled: false,
	getOrCreateImpl: undefined as (() => Promise<unknown>) | undefined,
	createSessionCalls: 0,
	existingSession: undefined as { id: string } | undefined,
	registeredTools: [] as string[],
	toolObjects: new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>(),
	// sessionAfterCreate lets a test substitute the object sessionRegistry
	// .create returns — e.g. a session whose launch rejects.
	sessionAfterCreate: undefined as
		| { id: string; adapter?: DapAdapterConfig; launch: () => Promise<void>; terminate: () => Promise<void> }
		| undefined,
	removedSessionId: undefined as string | undefined,
}))

vi.mock("./client.js", () => ({
	// biome-ignore lint/complexity/useArrowFunction: vitest 4 invokes this mock with new — arrows are not constructable
	DapClientRegistry: vi.fn().mockImplementation(function () {
		return {
			getOrCreate: vi.fn(async () => {
				clientState.getOrCreateCalled = true
				if (clientState.getOrCreateImpl) return clientState.getOrCreateImpl()
				return {} as unknown
			}),
			shutdownAll: vi.fn(() => {
				clientState.shutdownAllCalled = true
				clientState.shutdownAllCalls++
			}),
			getAll: vi.fn(() => []),
		}
	}),
}))

vi.mock("./session.js", () => ({
	// biome-ignore lint/complexity/useArrowFunction: vitest 4 invokes this mock with new — arrows are not constructable
	DapSessionRegistry: vi.fn().mockImplementation(function () {
		return {
			create: vi.fn(() => {
				clientState.createSessionCalls++
				return clientState.sessionAfterCreate ?? { id: "test-session" }
			}),
			get: vi.fn((id: string) => (clientState.existingSession?.id === id ? clientState.existingSession : undefined)),
			remove: vi.fn((id: string) => {
				clientState.removedSessionId = id
			}),
			clearAll: vi.fn(() => {
				clientState.clearAllCalled = true
				clientState.clearAllCalls++
				clientState.existingSession = undefined
			}),
			getActive: vi.fn(() => []),
		}
	}),
}))

// Capture the createSystemPromptBlocks registration so we can invoke render().
const promptBlocks = vi.hoisted(() => ({
	blocks: [] as Array<{ id: string; render: () => string | undefined }>,
}))

vi.mock("../prompt-construction/index.js", () => ({
	createSystemPromptBlocks: () => ({
		register: (block: { id: string; render: () => string | undefined }) => {
			promptBlocks.blocks.push(block)
		},
	}),
}))

// Helper: render all blocks and concatenate non-undefined results
function renderAllPromptBlocks(): string | undefined {
	const parts = promptBlocks.blocks.map((b) => b.render()).filter((s): s is string => s !== undefined)
	if (parts.length === 0) return undefined
	return parts.join("\n\n")
}

// Import the default export AFTER mocks are set up.
const dapExtension = (await import("../dap.js")).default
const adapterMocks = vi.mocked(await import("./adapters.js"))

// =============================================================================
// Mock ExtensionAPI — captures event handlers and tool registrations
// =============================================================================

interface CapturedHandlers {
	session_start: ((event: unknown, ctx: ExtensionContext) => Promise<void>) | null
	session_shutdown: (() => Promise<void>) | null
	before_agent_start: (() => Promise<void>) | null
	tool_call: ((event: { toolName: string }, ctx: ExtensionContext) => unknown) | null
	/** All registered tool_call handlers (the extension registers several); kept
	 *  separately so tests can fan an event out to every listener. */
	tool_call_all: ((event: { toolName: string; input?: unknown }, ctx: ExtensionContext) => unknown)[]
}

function createMockPi(): { pi: ExtensionAPI; handlers: CapturedHandlers; activeTools: Set<string> } {
	const activeTools = new Set<string>(["bash", "read", "edit"])
	const handlers: CapturedHandlers = {
		session_start: null,
		session_shutdown: null,
		before_agent_start: null,
		tool_call: null,
		tool_call_all: [],
	}

	const pi = {
		on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
			if (event === "session_start") handlers.session_start = handler as never
			if (event === "session_shutdown") handlers.session_shutdown = handler as never
			if (event === "before_agent_start") handlers.before_agent_start = handler as never
			if (event === "tool_call") handlers.tool_call = handler as never
			if (event === "tool_call") handlers.tool_call_all.push(handler as never)
		}),
		registerTool: vi.fn((tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => {
			clientState.registeredTools.push(tool.name)
			clientState.toolObjects.set(tool.name, tool)
			activeTools.add(tool.name)
		}),
		getActiveTools: vi.fn(() => [...activeTools]),
		setActiveTools: vi.fn((tools: string[]) => {
			activeTools.clear()
			for (const t of tools) activeTools.add(t)
		}),
	} as unknown as ExtensionAPI

	return { pi, handlers, activeTools }
}

function createCtx(overrides?: Partial<ExtensionContext> & { ui?: Partial<ExtensionUIContext> }): ExtensionContext {
	const statusSet = vi.fn()
	return {
		cwd: "/tmp/test",
		mode: "tui",
		hasUI: true,
		ui: {
			setStatus: statusSet,
			notify: vi.fn(),
			...overrides?.ui,
		} as unknown as ExtensionUIContext,
		isProjectTrusted: () => true,
		sessionManager: {
			getSessionId: () => "test-session-id",
		} as unknown as ExtensionContext["sessionManager"],
		...overrides,
	} as unknown as ExtensionContext
}

// =============================================================================
// Test fixtures
// =============================================================================

const JS_DEBUG: DapAdapterConfig = {
	name: "js-debug",
	command: "js-debug-adapter",
	args: [],
	languages: ["typescript"],
	extensions: [".ts"],
	launchType: "node",
}

const DLV: DapAdapterConfig = {
	name: "dlv",
	command: "dlv",
	args: ["dap"],
	languages: ["go"],
	extensions: [".go"],
	launchType: "go",
}

const DEBUGPY: DapAdapterConfig = {
	name: "debugpy",
	command: "debugpy",
	args: [],
	languages: ["python"],
	extensions: [".py"],
	launchType: "python",
}

async function executeRegisteredTool(
	name: string,
	params: Record<string, unknown>,
	ctx: ExtensionContext,
): Promise<string> {
	const tool = clientState.toolObjects.get(name)
	if (!tool) throw new Error(`Tool ${name} was not registered`)
	const result = (await tool.execute("tc-trust", params, undefined, undefined, ctx)) as {
		content: Array<{ type: string; text: string }>
	}
	return result.content[0].text
}

async function flushTrustChange(): Promise<void> {
	await Promise.resolve()
}

// =============================================================================
// Tests
// =============================================================================

describe("DAP extension entry point", () => {
	let mock: ReturnType<typeof createMockPi>

	beforeEach(() => {
		vi.clearAllMocks()
		resetProjectScopeTrustForTests()
		setProjectScopeTrusted("/tmp/test", true)
		mock = createMockPi()
		adapterState.active = []
		adapterState.missing = []
		clientState.shutdownAllCalled = false
		clientState.clearAllCalled = false
		clientState.shutdownAllCalls = 0
		clientState.clearAllCalls = 0
		clientState.getOrCreateCalled = false
		clientState.getOrCreateImpl = undefined
		clientState.createSessionCalls = 0
		clientState.existingSession = undefined
		clientState.registeredTools = []
		clientState.toolObjects = new Map()
		clientState.sessionAfterCreate = undefined
		clientState.removedSessionId = undefined
		promptBlocks.blocks = []
		dapExtension(mock.pi)
	})

	afterEach(async () => {
		await mock.handlers.session_shutdown?.()
		resetProjectScopeTrustForTests()
	})

	describe("project trust lifecycle", () => {
		it("does not probe adapters during factory construction", () => {
			expect(adapterMocks.detectAdapters).not.toHaveBeenCalled()
			expect(adapterMocks.detectMissingAdapters).not.toHaveBeenCalled()
		})

		it("keeps an untrusted startup inert", async () => {
			adapterState.active = [JS_DEBUG]
			const ctx = createCtx({ isProjectTrusted: () => false })

			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			expect(adapterMocks.detectAdapters).not.toHaveBeenCalled()
			expect(adapterMocks.detectMissingAdapters).not.toHaveBeenCalled()
			expect(ctx.ui?.setStatus).toHaveBeenCalledWith("dap", undefined)
			expect(renderAllPromptBlocks()).toBeUndefined()
		})

		it("initializes trust and detection for a trusted inline worker", async () => {
			adapterState.active = [JS_DEBUG]
			const ctx = createCtx()

			await runAsAgentWorker(async () => {
				await mock.handlers.session_start?.({ type: "session_start" }, ctx)
			})

			expect(adapterMocks.detectAdapters).toHaveBeenCalledTimes(1)
			expect(renderAllPromptBlocks()).toContain("## Debugger (DAP)")
			expect([...mock.activeTools]).toContain("debug_launch")
		})

		it("keeps an untrusted inline worker blocked", async () => {
			adapterState.active = [JS_DEBUG]
			const ctx = createCtx({ isProjectTrusted: () => false })

			await runAsAgentWorker(async () => {
				await mock.handlers.session_start?.({ type: "session_start" }, ctx)
			})

			expect(adapterMocks.detectAdapters).not.toHaveBeenCalled()
			expect(renderAllPromptBlocks()).toBeUndefined()
			expect(await executeRegisteredTool("debug_launch", { program: "/test/app.ts" }, ctx)).toContain(
				DAP_PROJECT_TRUST_ERROR,
			)
		})

		it("refreshes detection and footer when a new trusted session changes cwd", async () => {
			setProjectScopeTrusted("/tmp/test-a", true)
			setProjectScopeTrusted("/tmp/test-b", true)
			adapterState.active = [JS_DEBUG]
			const firstCtx = createCtx({ cwd: "/tmp/test-a" })
			await mock.handlers.session_start?.({ type: "session_start" }, firstCtx)
			expect(firstCtx.ui?.setStatus).toHaveBeenLastCalledWith("dap", "DAP: js-debug")

			adapterState.active = [DLV]
			const secondCtx = createCtx({ cwd: "/tmp/test-b" })
			await mock.handlers.session_start?.({ type: "session_start" }, secondCtx)

			expect(adapterMocks.detectAdapters).toHaveBeenCalledTimes(2)
			expect(adapterMocks.detectAdapters).toHaveBeenLastCalledWith("/tmp/test-b")
			expect(adapterMocks.detectMissingAdapters).toHaveBeenLastCalledWith("/tmp/test-b")
			expect(secondCtx.ui?.setStatus).toHaveBeenLastCalledWith("dap", "DAP: dlv")
			expect(renderAllPromptBlocks()).toContain("## Debugger (DAP)")

			adapterMocks.detectAdapters.mockClear()
			adapterMocks.detectMissingAdapters.mockClear()
			setProjectScopeTrusted(secondCtx.cwd, true)
			await flushTrustChange()
			expect(adapterMocks.detectAdapters).not.toHaveBeenCalled()
			expect(adapterMocks.detectMissingAdapters).not.toHaveBeenCalled()
		})

		it("refreshes detection and footer when a trusted session restarts after shutdown", async () => {
			adapterState.active = [JS_DEBUG]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)
			await mock.handlers.session_shutdown?.()

			adapterState.active = [DLV]
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			expect(adapterMocks.detectAdapters).toHaveBeenCalledTimes(2)
			expect(adapterMocks.detectMissingAdapters).toHaveBeenCalledTimes(2)
			expect(ctx.ui?.setStatus).toHaveBeenLastCalledWith("dap", "DAP: dlv")
			expect(renderAllPromptBlocks()).toContain("## Debugger (DAP)")
		})

		it("detects on grant, clears state on revoke, and launches after regrant", async () => {
			const ctx = createCtx({ isProjectTrusted: () => false })
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)
			adapterMocks.detectAdapters.mockClear()
			adapterMocks.detectMissingAdapters.mockClear()
			adapterState.active = [DLV]

			setProjectScopeTrusted(ctx.cwd, true)
			await flushTrustChange()

			expect(adapterMocks.detectAdapters).toHaveBeenCalledTimes(1)
			expect(adapterMocks.detectMissingAdapters).toHaveBeenCalledTimes(1)
			expect(renderAllPromptBlocks()).toContain("## Debugger (DAP)")
			expect([...mock.activeTools]).not.toContain("debug_launch")
			await mock.handlers.tool_call?.({ toolName: "debug_launch" }, ctx)
			expect(renderAllPromptBlocks()).toContain("### Go Debugging")

			setProjectScopeTrusted(ctx.cwd, true)
			await flushTrustChange()
			expect(adapterMocks.detectAdapters).toHaveBeenCalledTimes(1)

			setProjectScopeTrusted(ctx.cwd, false)
			await flushTrustChange()

			expect(clientState.clearAllCalls).toBe(1)
			expect(clientState.shutdownAllCalls).toBe(1)
			expect(ctx.ui?.setStatus).toHaveBeenLastCalledWith("dap", undefined)
			expect(renderAllPromptBlocks()).toBeUndefined()
			expect([...mock.activeTools]).not.toContain("debug_launch")

			adapterState.active = [JS_DEBUG]
			clientState.sessionAfterCreate = {
				id: "test-session",
				adapter: JS_DEBUG,
				launch: () => Promise.resolve(),
				terminate: () => Promise.resolve(),
			}
			setProjectScopeTrusted(ctx.cwd, true)
			await flushTrustChange()

			expect(adapterMocks.detectAdapters).toHaveBeenCalledTimes(2)
			expect(renderAllPromptBlocks()).toContain("## Debugger (DAP)")
			expect(renderAllPromptBlocks()).not.toContain("### Go Debugging")
			expect(await executeRegisteredTool("debug_launch", { program: "/test/app.ts" }, ctx)).toContain(
				"session_id: test-session",
			)
			expect(clientState.getOrCreateCalled).toBe(true)
		})

		it.each([
			"debug_launch",
			"debug_state_at",
		])("returns the trust error from %s before adapter resolution or client creation", async (toolName) => {
			adapterState.active = [JS_DEBUG]
			const ctx = createCtx({ isProjectTrusted: () => false })
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)
			adapterMocks.allAdapters.mockClear()
			adapterMocks.resolveAdapterForProgram.mockClear()

			const params = toolName === "debug_launch" ? { program: "/test/app.ts" } : { file: "/test/app.ts", line: 1 }
			const output = await executeRegisteredTool(toolName, params, ctx)

			expect(output).toContain(DAP_PROJECT_TRUST_ERROR)
			expect(adapterMocks.allAdapters).not.toHaveBeenCalled()
			expect(adapterMocks.resolveAdapterForProgram).not.toHaveBeenCalled()
			expect(clientState.getOrCreateCalled).toBe(false)
		})

		it("kills a client returned after revocation instead of constructing a session", async () => {
			adapterState.active = [JS_DEBUG]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)
			const kill = vi.fn()
			let resolveClient!: () => void
			clientState.getOrCreateImpl = () =>
				new Promise((resolve) => {
					resolveClient = () => resolve({ proc: { kill } })
				})

			const launch = executeRegisteredTool("debug_launch", { program: "/test/app.ts" }, ctx)
			setProjectScopeTrusted(ctx.cwd, false)
			await flushTrustChange()
			resolveClient()

			expect(await launch).toContain(DAP_PROJECT_TRUST_ERROR)
			expect(kill).toHaveBeenCalledTimes(1)
			expect(clientState.createSessionCalls).toBe(0)
		})

		it("returns the trust error for primitive and composed existing-session activity after the revocation listener clears the registry", async () => {
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)
			clientState.existingSession = { id: "existing-session" }
			setProjectScopeTrusted(ctx.cwd, false)
			await flushTrustChange()

			const primitive = await executeRegisteredTool("debug_continue", { session_id: "existing-session" }, ctx)
			const composed = await executeRegisteredTool(
				"debug_state_at",
				{ session_id: "existing-session", file: "/test/app.ts", line: 1 },
				ctx,
			)

			expect(primitive).toContain(DAP_PROJECT_TRUST_ERROR)
			expect(composed).toContain(DAP_PROJECT_TRUST_ERROR)
			expect(primitive).not.toContain("No DAP session found")
			expect(composed).not.toContain("No DAP session found")
		})

		it("preserves deferred reveal while execution enforces trust", async () => {
			const ctx = createCtx({ isProjectTrusted: () => false })
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)
			expect([...mock.activeTools]).not.toContain("debug_launch")

			expect(revealDeferredTool("debug_launch")).toBeDefined()
			expect([...mock.activeTools]).toContain("debug_launch")
			expect(await executeRegisteredTool("debug_launch", { program: "/test/app.ts" }, ctx)).toContain(
				DAP_PROJECT_TRUST_ERROR,
			)
			expect([...mock.activeTools]).toContain("debug_launch")
		})

		it("unsubscribes from trust changes before shutdown cleanup", async () => {
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)
			await mock.handlers.session_shutdown?.()
			expect(clientState.clearAllCalls).toBe(1)
			expect(clientState.shutdownAllCalls).toBe(1)
			adapterMocks.detectAdapters.mockClear()

			setProjectScopeTrusted(ctx.cwd, false)
			setProjectScopeTrusted(ctx.cwd, true)
			await flushTrustChange()

			expect(clientState.clearAllCalls).toBe(1)
			expect(clientState.shutdownAllCalls).toBe(1)
			expect(adapterMocks.detectAdapters).not.toHaveBeenCalled()
		})
	})

	describe("session_start — status footer", () => {
		it("sets 'DAP: <names>' when adapters are detected", async () => {
			adapterState.active = [JS_DEBUG, DLV]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			expect(ctx.ui?.setStatus).toHaveBeenCalledWith("dap", "DAP: js-debug, dlv")
		})

		it("sets 'DAP: <names> not installed' when language markers present but binaries absent", async () => {
			adapterState.missing = [DEBUGPY]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			expect(ctx.ui?.setStatus).toHaveBeenCalledWith("dap", "DAP: debugpy not installed")
		})

		it("sets partial status when some adapters active and some missing", async () => {
			adapterState.active = [JS_DEBUG]
			adapterState.missing = [DLV]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			expect(ctx.ui?.setStatus).toHaveBeenCalledWith("dap", "DAP: js-debug · dlv not installed")
		})

		it("clears the footer when no adapters and no missing", async () => {
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			expect(ctx.ui?.setStatus).toHaveBeenCalledWith("dap", undefined)
		})

		it("registers all 16 DAP tools (12 Layer 1 + 4 Layer 2) on session_start", async () => {
			adapterState.active = [JS_DEBUG]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			expect(clientState.registeredTools.sort()).toEqual(
				[
					"debug_backtrace",
					"debug_continue",
					"debug_eval",
					"debug_launch",
					"debug_last_error",
					"debug_locals",
					"debug_restart",
					"debug_set_breakpoint",
					"debug_set_variable",
					"debug_state_at",
					"debug_terminate",
					"debug_trace_calls",
					"debug_watch_change",
					"step_in",
					"step_out",
					"step_over",
				].sort(),
			)
		})
	})

	describe("session_shutdown", () => {
		it("calls clearAllSessions and shutdownAll and clears the footer", async () => {
			adapterState.active = [JS_DEBUG]
			const startCtx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, startCtx)
			await mock.handlers.session_shutdown?.()

			expect(clientState.clearAllCalled).toBe(true)
			expect(clientState.shutdownAllCalled).toBe(true)
			expect(startCtx.ui?.setStatus).toHaveBeenCalledWith("dap", undefined)
		})
	})

	describe("system prompt block", () => {
		it("renders the ## Debugger (DAP) block when adapters are active", async () => {
			adapterState.active = [JS_DEBUG]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			expect(renderAllPromptBlocks()).toBeDefined()
			const output = renderAllPromptBlocks()
			expect(output).toBeDefined()
			expect(output).toContain("## Debugger (DAP)")
			expect(output).toContain("debug_launch")
		})

		it("omits the block when no adapters are active", async () => {
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			expect(renderAllPromptBlocks()).toBeUndefined()
		})
	})

	describe("on-demand skill injection", () => {
		it("skills return undefined before any debug tool call", async () => {
			adapterState.active = [DLV]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			const output = renderAllPromptBlocks()
			expect(output).toBeDefined()
			expect(output).toContain("## Debugger (DAP)")
			expect(output).not.toContain("### Go Debugging")
			expect(output).not.toContain("### Python Debugging")
		})

		it("Go skill activates after a debug_ tool call when dlv is active", async () => {
			adapterState.active = [DLV]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			// Before debug call — no skill
			expect(renderAllPromptBlocks()).not.toContain("### Go Debugging")

			// Fire a debug tool call
			await mock.handlers.tool_call?.({ toolName: "debug_state_at" }, ctx)

			// After debug call — skill is injected
			expect(renderAllPromptBlocks()).toContain("### Go Debugging")
		})

		it("non-debug tool calls do NOT activate skills", async () => {
			adapterState.active = [DLV]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			await mock.handlers.tool_call?.({ toolName: "bash" }, ctx)
			await mock.handlers.tool_call?.({ toolName: "read" }, ctx)

			expect(renderAllPromptBlocks()).not.toContain("### Go Debugging")
		})

		it("step_ tool calls also activate skills", async () => {
			adapterState.active = [DLV]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			await mock.handlers.tool_call?.({ toolName: "step_over" }, ctx)

			expect(renderAllPromptBlocks()).toContain("### Go Debugging")
		})

		it("flags reset on session_start", async () => {
			adapterState.active = [DLV]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			await mock.handlers.tool_call?.({ toolName: "debug_launch" }, ctx)
			expect(renderAllPromptBlocks()).toContain("### Go Debugging")

			// Re-fire session_start — flags should reset
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)
			expect(renderAllPromptBlocks()).not.toContain("### Go Debugging")
		})

		it("Python skill does not activate when only dlv is active", async () => {
			adapterState.active = [DLV]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			await mock.handlers.tool_call?.({ toolName: "debug_eval" }, ctx)

			expect(renderAllPromptBlocks()).toContain("### Go Debugging")
			expect(renderAllPromptBlocks()).not.toContain("### Python Debugging")
		})

		it("TypeScript skill activates after a debug_ tool call when js-debug is active", async () => {
			adapterState.active = [JS_DEBUG]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			expect(renderAllPromptBlocks()).not.toContain("### TypeScript/JavaScript Debugging")

			await mock.handlers.tool_call?.({ toolName: "debug_state_at" }, ctx)

			expect(renderAllPromptBlocks()).toContain("### TypeScript/JavaScript Debugging")
		})

		it("TypeScript skill does not activate when only dlv is active", async () => {
			adapterState.active = [DLV]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			await mock.handlers.tool_call?.({ toolName: "debug_launch" }, ctx)

			expect(renderAllPromptBlocks()).not.toContain("### TypeScript/JavaScript Debugging")
		})

		it("TypeScript skill resets on session_start", async () => {
			adapterState.active = [JS_DEBUG]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			await mock.handlers.tool_call?.({ toolName: "debug_continue" }, ctx)
			expect(renderAllPromptBlocks()).toContain("### TypeScript/JavaScript Debugging")

			await mock.handlers.session_start?.({ type: "session_start" }, ctx)
			expect(renderAllPromptBlocks()).not.toContain("### TypeScript/JavaScript Debugging")
		})
	})

	describe("launch failure cleanup", () => {
		it("removes the failed session and terminates its client when launch rejects (no adapter-process leak)", async () => {
			adapterState.active = [JS_DEBUG]
			const terminate = vi.fn(() => Promise.resolve())
			// A session whose launch rejects — e.g. the adapter died during its
			// internal build step (dlv) or rejected the launch request.
			clientState.sessionAfterCreate = {
				id: "test-session",
				launch: () => Promise.reject(new Error("adapter rejected launch")),
				terminate,
			}
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			const launchTool = clientState.toolObjects.get("debug_launch")
			expect(launchTool).toBeDefined()
			const result = (await launchTool?.execute("tc-1", { program: "/test/app.ts" }, undefined, undefined, ctx)) as {
				content: { type: string; text: string }[]
			}
			expect(result.content[0].text).toContain("adapter rejected launch")
			// The caller never received a session id, so debug_terminate could never
			// reach this session — launchSession must clean it up itself.
			expect(clientState.removedSessionId).toBeDefined()
			expect(terminate).toHaveBeenCalledTimes(1)
		})
	})

	describe("entry-tool visibility (deferred)", () => {
		it("entry tools are hidden at session start and revealed by the dap-debugging skill read", async () => {
			adapterState.active = [JS_DEBUG]
			const ctx = createCtx()
			await mock.handlers.session_start?.({ type: "session_start" }, ctx)

			// Hidden at session start: the entry set reveals only once the agent
			// loads the dap-debugging skill (the documented discovery path).
			expect([...mock.activeTools]).not.toContain("debug_launch")
			expect([...mock.activeTools]).not.toContain("debug_state_at")

			for (const h of mock.handlers.tool_call_all) {
				h({ toolName: "read", input: { path: "/x/dap-debugging/SKILL.md" } }, ctx)
			}
			expect([...mock.activeTools]).toContain("debug_launch")
			expect([...mock.activeTools]).toContain("debug_state_at")
			expect([...mock.activeTools]).toContain("debug_last_error")
			// Session-scoped tools stay hidden until an interactive session exists.
			expect([...mock.activeTools]).not.toContain("debug_set_breakpoint")
		})
	})
})
