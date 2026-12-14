import type { ExtensionAPI, ExtensionContext, ExtensionHandler, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { vi } from "vitest"
import { STALE_CTX_MESSAGE_PREFIX } from "../stale-ctx.js"
import { createMiniEventBus } from "./mini-event-bus.js"

type RegisteredHandler = ExtensionHandler<unknown, unknown>

export function createExtensionApi(): {
	api: ExtensionAPI
	/** Mark the runtime stale, as Pi's runner does after a session replacement or reload. */
	invalidate(): void
	getHandler<E, R = undefined>(event: string): ExtensionHandler<E, R>
	getHandlers<E, R = undefined>(event: string): ExtensionHandler<E, R>[]
	/** Invoke every handler registered for `event`, awaiting each in turn; returns their results. */
	emit(event: string, payload: unknown, ctx?: ExtensionContext): Promise<unknown[]>
	getRegisteredTool(name: string): Parameters<ExtensionAPI["registerTool"]>[0]
	getRegisteredCommand(name: string): Parameters<ExtensionAPI["registerCommand"]>[1]
	sendMessage: ReturnType<typeof vi.fn<ExtensionAPI["sendMessage"]>>
	sendUserMessage: ReturnType<typeof vi.fn<ExtensionAPI["sendUserMessage"]>>
	getThinkingLevel: ReturnType<typeof vi.fn<ExtensionAPI["getThinkingLevel"]>>
	setThinkingLevel: ReturnType<typeof vi.fn<ExtensionAPI["setThinkingLevel"]>>
	appendEntry: ReturnType<typeof vi.fn<ExtensionAPI["appendEntry"]>>
	getCommands: ReturnType<typeof vi.fn<ExtensionAPI["getCommands"]>>
	setModel: ReturnType<typeof vi.fn<ExtensionAPI["setModel"]>>
	registerEntryRenderer: ReturnType<typeof vi.fn<ExtensionAPI["registerEntryRenderer"]>>
	getEntryRenderer(customType: string): Parameters<ExtensionAPI["registerEntryRenderer"]>[1]
	registerCommand: ReturnType<typeof vi.fn<ExtensionAPI["registerCommand"]>>
	registerProvider: ReturnType<typeof vi.fn>
	emitEvent: ReturnType<typeof vi.fn<(channel: string, data: unknown) => void>>
	registerTool: ReturnType<typeof vi.fn<ExtensionAPI["registerTool"]>>
	setActiveTools: ReturnType<typeof vi.fn<ExtensionAPI["setActiveTools"]>>
	getRegisteredTools(): ToolDefinition[]
	getActiveToolNames(): string[]
	registerMessageRenderer: ReturnType<typeof vi.fn<ExtensionAPI["registerMessageRenderer"]>>
	getMessageRenderer(customType: string): (...args: never[]) => unknown
	/** Registered markdown transformers (captures pi.registerMarkdownTransformer). */
	getMarkdownTransformers(): ReadonlyArray<(markdown: string, context: unknown) => string>
	getAppendedEntries<T = unknown>(type: string): T[]
	registerShortcut: ReturnType<typeof vi.fn<ExtensionAPI["registerShortcut"]>>
	getShortcutHandler(key: string): ((ctx: ExtensionContext) => Promise<void> | void) | undefined
	getRegisteredShortcutKeys(): string[]
	getShortcutDescription(key: string): string | undefined
} {
	const handlers = new Map<string, RegisteredHandler[]>()
	// Pi invalidates the per-call extension runtime together with its ctx on
	// session replace/fork/reload: every API method (including events.emit)
	// then throws via assertActive (loader.js). Simulated here so tests
	// exercising stale-ctx behavior are not masked by an always-permissive
	// mock — the pre-fix appendEntry mock masked exactly this failure class.
	// The message starts with STALE_CTX_MESSAGE_PREFIX so the spelling stays
	// shared with production's isStaleCtxError.
	let stale = false
	const assertFresh = () => {
		if (stale) throw new Error(`${STALE_CTX_MESSAGE_PREFIX} after session replacement or reload.`)
	}
	const on = vi.fn((event: string, handler: RegisteredHandler) => {
		const registered = handlers.get(event) ?? []
		registered.push(handler)
		handlers.set(event, registered)
	})
	const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>(() => {
		assertFresh()
	})
	const sendUserMessage = vi.fn<ExtensionAPI["sendUserMessage"]>(() => {
		assertFresh()
	})
	const registerEntryRenderer = vi.fn<ExtensionAPI["registerEntryRenderer"]>()
	const appendedEntries: Array<{ type: string; payload: unknown }> = []
	const appendEntry = vi.fn((type: string, payload: unknown) => {
		assertFresh()
		appendedEntries.push({ type, payload })
	})
	const setModel = vi.fn<ExtensionAPI["setModel"]>(async () => true)
	const getCommands = vi.fn<ExtensionAPI["getCommands"]>(() => [])
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>()
	// Both overloads are captured; narrowing to the name+config overload would
	// incorrectly report the single Provider object overload as a string.
	const registerProvider = vi.fn()
	const registerFlag = vi.fn<ExtensionAPI["registerFlag"]>()
	const getFlag = vi.fn<ExtensionAPI["getFlag"]>(() => undefined)
	const registeredTools = new Map<string, ToolDefinition>()
	const activeToolNames = new Set<string>()
	const registerTool = vi.fn((tool: ToolDefinition) => {
		registeredTools.set(tool.name, tool)
		activeToolNames.add(tool.name)
	}) as ReturnType<typeof vi.fn<ExtensionAPI["registerTool"]>>
	const unregisterTool = vi.fn((name: string) => {
		activeToolNames.delete(name)
		return registeredTools.delete(name)
	})
	const setActiveTools = vi.fn((toolNames: string[]) => {
		activeToolNames.clear()
		for (const name of toolNames) activeToolNames.add(name)
	})
	const getActiveTools = vi.fn(() => [...activeToolNames])
	const getAllTools = vi.fn(() => [...registeredTools.values()])
	const { events: busEvents, emit: busEmit } = createMiniEventBus()
	// api.events routes through the stale guard like every other asserting
	// API method; the raw bus emit stays exposed as `emitEvent` so delivery
	// assertions still observe every (fresh) emission. The wrapper must stay
	// a vi.fn: shared-harness consumers across extensions (todos, agents, …)
	// assert on events.emit.mock.calls — a plain arrow silently breaks that
	// mock contract (seen as a CI failure in todos' early-nudge tests).
	const events = {
		emit: vi.fn((channel: string, data: unknown) => {
			assertFresh()
			return busEmit(channel, data)
		}),
		on: busEvents.on,
	}
	const shortcuts = new Map<
		string,
		{ description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void }
	>()
	const registerShortcut = vi.fn(
		(key: string, options: { description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void }) => {
			shortcuts.set(key, options)
		},
	)
	const registerMessageRenderer = vi.fn()
	const markdownTransformers: Array<(markdown: string, context: unknown) => string> = []
	const registerMarkdownTransformer = vi.fn((transformer: (markdown: string, context: unknown) => string) => {
		markdownTransformers.push(transformer)
	})
	const getThinkingLevel = vi.fn<ExtensionAPI["getThinkingLevel"]>(() => "off")
	const setThinkingLevel = vi.fn<ExtensionAPI["setThinkingLevel"]>()

	return {
		api: {
			on,
			registerCommand,
			registerProvider,
			registerFlag,
			getFlag,
			registerTool,
			unregisterTool,
			getAllTools,
			getSettings: () => ({}),
			getActiveTools,
			setActiveTools,
			sendMessage,
			sendUserMessage,
			appendEntry,
			setModel,
			registerEntryRenderer,
			registerShortcut,
			registerMessageRenderer,
			registerMarkdownTransformer,
			getCommands,
			getThinkingLevel,
			setThinkingLevel,
			events,
		} as unknown as ExtensionAPI,
		invalidate: () => {
			stale = true
		},
		getHandler<E, R = undefined>(event: string): ExtensionHandler<E, R> {
			const handler = handlers.get(event)?.[0]
			if (!handler) throw new Error(`Extension did not register a ${event} handler`)
			return handler as ExtensionHandler<E, R>
		},
		getHandlers<E, R = undefined>(event: string): ExtensionHandler<E, R>[] {
			return (handlers.get(event) ?? []) as ExtensionHandler<E, R>[]
		},
		async emit(event: string, payload: unknown, ctx?: ExtensionContext): Promise<unknown[]> {
			const results: unknown[] = []
			for (const handler of handlers.get(event) ?? []) {
				results.push(await handler(payload, ctx as ExtensionContext))
			}
			return results
		},
		getRegisteredTool(name: string): Parameters<ExtensionAPI["registerTool"]>[0] {
			const tool = registeredTools.get(name)
			if (!tool) throw new Error(`Tool ${name} was not registered`)
			return tool
		},
		getRegisteredCommand(name: string): Parameters<ExtensionAPI["registerCommand"]>[1] {
			const call = registerCommand.mock.calls.find(([cmd]) => cmd === name)
			if (!call) throw new Error(`Command ${name} was not registered`)
			return call[1]
		},
		sendMessage,
		sendUserMessage,
		setModel,
		getThinkingLevel,
		setThinkingLevel,
		registerEntryRenderer,
		getEntryRenderer(customType: string): Parameters<ExtensionAPI["registerEntryRenderer"]>[1] {
			const call = registerEntryRenderer.mock.calls.find(([type]) => type === customType)
			if (!call) throw new Error(`No entry renderer registered for ${customType}`)
			return call[1]
		},
		emitEvent: busEmit,
		registerTool,
		registerCommand,
		registerProvider,
		setActiveTools,
		getRegisteredTools: () => [...registeredTools.values()],
		/** Access to the registered markdown transformers (TUI paint path). */
		getMarkdownTransformers: () => markdownTransformers,
		getActiveToolNames: () => [...activeToolNames],
		appendEntry: appendEntry as unknown as ReturnType<typeof vi.fn<ExtensionAPI["appendEntry"]>>,
		getCommands,
		registerMessageRenderer,
		/** Return the renderer callback registered for a message or entry type. */
		getMessageRenderer(customType: string): (...args: never[]) => unknown {
			const call = registerMessageRenderer.mock.calls.find(([type]) => type === customType)
			if (!call) throw new Error(`No message renderer registered for ${customType}`)
			return call[1] as (...args: never[]) => unknown
		},
		getAppendedEntries<T = unknown>(type: string): T[] {
			return appendedEntries.filter((entry) => entry.type === type).map((entry) => entry.payload as T)
		},
		registerShortcut: registerShortcut as unknown as ReturnType<typeof vi.fn<ExtensionAPI["registerShortcut"]>>,
		getShortcutHandler(key: string) {
			return shortcuts.get(key)?.handler
		},
		getRegisteredShortcutKeys(): string[] {
			return [...shortcuts.keys()]
		},
		getShortcutDescription(key: string): string | undefined {
			return shortcuts.get(key)?.description
		},
	}
}
