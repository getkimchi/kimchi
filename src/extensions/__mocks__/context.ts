import type { Api, Model } from "@earendil-works/pi-ai"
import type {
	ContextUsage,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	ExtensionUIContext,
	ModelRegistry,
	SessionManager,
	TerminalInputHandler,
} from "@earendil-works/pi-coding-agent"
import { type Mocked, vi } from "vitest"
import { createModelRegistry } from "./model-registry.js"
import { testTheme } from "./theme.js"

export function createCommandContext(overrides?: Parameters<typeof createContext>[0]): ExtensionCommandContext {
	return {
		...createContext(overrides),
		getSystemPromptOptions: vi.fn(() => ({ cwd: overrides?.cwd ?? "/tmp" })),
		waitForIdle: vi.fn(async () => {}),
		newSession: vi.fn(async () => ({ cancelled: false })),
		fork: vi.fn(async () => ({ cancelled: false })),
		navigateTree: vi.fn(async () => ({ cancelled: false })),
		switchSession: vi.fn(async () => ({ cancelled: false })),
		reload: vi.fn(async () => {}),
	}
}

/** Upstream's `ReplacedSessionContext`, which the package root does not export. */
export type ReplacedSessionContext = Parameters<
	NonNullable<NonNullable<Parameters<ExtensionCommandContext["newSession"]>[0]>["withSession"]>
>[0]

/** Context a `newSession({ withSession })` callback receives for the replacement session. */
export function createReplacedSessionContext(): ReplacedSessionContext {
	return {
		...createCommandContext(),
		sendMessage: vi.fn(async () => {}),
		sendUserMessage: vi.fn(async () => {}),
	}
}

/**
 * Context for calling a tool's `execute()` directly in tests (upstream pi:
 * tool execution receives an `ExtensionToolContext`, not a plain
 * `ExtensionContext`).
 */
export function createToolContext(overrides?: Parameters<typeof createContext>[0]): ExtensionToolContext {
	return {
		...createContext(overrides),
		tools: [],
		executeTool: vi.fn(async () => {
			throw new Error("executeTool not supported by this mock")
		}),
	}
}

/** Dispatch raw terminal data to every handler an extension has subscribed. */
export function sendTerminalInput(ctx: ExtensionContext, data: string): void {
	const handlers = (ctx as unknown as { __terminalInputHandlers?: Set<TerminalInputHandler> }).__terminalInputHandlers
	for (const handler of handlers ?? []) {
		handler(data)
	}
}

/**
 * {@link createContext} built like Pi's runner context: each property is a getter read on access, and every read
 * throws once `invalidate()` marks the context stale. Use it for code that keeps or copies `ctx`, where plain data
 * properties would hide a frozen copy. Pi checks its methods when called; this mock checks them when read.
 */
export function createLiveContext(overrides?: Parameters<typeof createContext>[0]): {
	ctx: ExtensionContext
	/** Changes what later reads return, as a model switch does in Pi. */
	set<K extends keyof ExtensionContext>(key: K, value: ExtensionContext[K]): void
	/** Marks the context stale, as Pi does after a session replacement or reload. */
	invalidate(): void
} {
	const values: Record<string, unknown> = { ...createContext(overrides) }
	let stale = false
	const ctx = Object.defineProperties(
		{},
		Object.fromEntries(
			Object.keys(values).map((key) => [
				key,
				{
					enumerable: true,
					get: () => {
						if (stale) throw new Error("This extension ctx is stale after session replacement or reload.")
						return values[key]
					},
				},
			]),
		),
	) as ExtensionContext
	return {
		ctx,
		set: (key, value) => {
			values[key] = value
		},
		invalidate: () => {
			stale = true
		},
	}
}

export function createContext(
	overrides?: Mocked<
		Omit<Partial<ExtensionContext>, "ui" | "sessionManager" | "modelRegistry" | "model" | "getContextUsage"> & {
			ui?: Partial<ExtensionUIContext>
			sessionManager?: Partial<SessionManager>
			getContextUsage?(): Partial<ContextUsage> | undefined
			model?: Partial<Model<Api>>
			modelRegistry?: Omit<Partial<ModelRegistry>, "find" | "getAvailable"> & {
				find?(provider: string, modelId: string): Partial<Model<Api>> | undefined
				getAvailable?(): Partial<Model<Api>>[]
			}
		}
	>,
): ExtensionContext {
	const terminalInputHandlers = new Set<TerminalInputHandler>()
	return {
		__terminalInputHandlers: terminalInputHandlers,
		hasUI: true,
		mode: "tui",
		cwd: "/tmp",
		// Trust-gated paths (MCP config consent, settings trust sync) ask this;
		// default to trusted so suites that don't care skip the consent path.
		isProjectTrusted: vi.fn(() => true),
		scopedModels: [],
		isIdle: vi.fn(),
		hasPendingMessages: vi.fn(() => false),
		abort: vi.fn(),
		getContextUsage: vi.fn().mockReturnValue(undefined),
		// Production contexts always expose the effective system prompt
		// (pi's ExtensionContext.getSystemPrompt); the empty default keeps
		// event firers working without forcing every test to spell it out.
		getSystemPrompt: vi.fn(() => ""),
		...overrides,
		// Merge over the default: stubbing one member must not drop the rest.
		modelRegistry: {
			...createModelRegistry(),
			...overrides?.modelRegistry,
		} as unknown as ModelRegistry,
		model: overrides?.model
			? {
					provider: "kimchi-dev",
					name: overrides.model.name ?? overrides?.model.id,
					...overrides.model,
				}
			: undefined,
		ui: {
			theme: testTheme,
			setWorkingIndicator: vi.fn(),
			setWorkingMessage: vi.fn(),
			input: vi.fn(),
			select: vi.fn(),
			confirm: vi.fn(),
			editor: vi.fn(),
			addAutocompleteProvider: vi.fn(),
			notify: vi.fn(),
			custom: vi.fn(),
			setStatus: vi.fn(),
			setWidget: vi.fn(),
			setWorkingVisible: vi.fn(),
			setEditorText: vi.fn(),
			getEditorText: vi.fn(() => ""),
			// Real contract: returns an unsubscribe function. Handlers are kept
			// on `__terminalInputHandlers` so tests can dispatch raw key data
			// via `sendTerminalInput()`.
			onTerminalInput: vi.fn((handler: TerminalInputHandler) => {
				terminalInputHandlers.add(handler)
				return () => terminalInputHandlers.delete(handler)
			}),
			...overrides?.ui,
		} as unknown as ExtensionUIContext,
		sessionManager:
			typeof overrides?.sessionManager?.appendContextEdit === "function"
				? overrides.sessionManager
				: ({
						getSessionId: () => "test-session",
						getSessionDir: () => "",
						getSessionFile: () => undefined,
						getEntries: () => [],
						getBranch: () => [],
						buildContextEntries: () => [],
						buildSessionProjection: () => ({ entries: [], messages: [], thinkingLevel: "off", model: null }),
						getHeader: () => null,
						...overrides?.sessionManager,
					} as SessionManager),
	} as unknown as ExtensionContext
}
