import type { AgentContext } from "@agentclientprotocol/sdk/unstable"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import type {
	AgentSession,
	AgentSessionEvent,
	AgentSessionEventListener,
	ResourceLoader,
} from "@earendil-works/pi-coding-agent"
import { vi } from "vitest"
import type { AcpSessionFactory } from "../server.js"

// Shared scaffold for KimchiAcpAgent ext-method tests. Suites extend this
// base and override only the methods their behavior needs (e.g. prompt()
// semantics, steer/clearQueue). modelRegistry reports auth as always
// configured: session/new gates on assertSessionModelHasAuth, and these
// suites test extension methods, not the auth gate.
export class BaseFakeAgentSession {
	sessionId: string
	disposed = false
	model = { provider: "test", id: "test-model" }
	modelRegistry = {
		getAvailable: () => [{ provider: "test", id: "test-model", name: "Test" }],
		find: (provider: string, id: string) =>
			this.modelRegistry.getAvailable().find((m) => m.provider === provider && m.id === id),
		hasConfiguredAuth: (_model: { provider: string }) => true,
	}
	sessionManager = {
		getBranch: () => [],
		getSessionId: () => this.sessionId,
		getEntries: () => [],
		getSessionDir: () => "/tmp",
		getCwd: () => "/tmp",
		/** Never persisted: subagent recovery finds no stored child associations. */
		getSessionFile: (): string | undefined => undefined,
		getHeader: (): { parentSession?: string } | undefined => undefined,
		appendCustomEntry: () => "entry-id",
	}
	setSessionName = vi.fn()
	extensionRunner = { emit: async () => {} }
	resourceLoader = {
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getExtensions: () => ({ extensions: [], errors: [], runtime: undefined }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => undefined,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	} as unknown as ResourceLoader

	constructor(sessionId: string) {
		this.sessionId = sessionId
	}

	getToolDefinition = vi.fn((_name: string) => undefined)
	getActiveToolNames = vi.fn(() => ["read", "bash"])
	setActiveToolsByName = vi.fn()
	subscribe: (listener: AgentSessionEventListener) => () => void = () => () => {}
	async bindExtensions(): Promise<void> {}
	async extendResourcesFromExtensions(_reason: "reload" | "startup"): Promise<void> {}
	async prompt(): Promise<void> {}
	async abort(): Promise<void> {}
	getSteeringMessages(): readonly string[] {
		return []
	}
	dispose(): void {
		this.disposed = true
	}
}

/**
 * A fake whose prompt() runs `promptImpl` against live subscribers, for
 * suites that drive a turn through emitted session events.
 */
export class EventedFakeAgentSession extends BaseFakeAgentSession {
	private readonly listeners = new Set<AgentSessionEventListener>()
	isCompacting = false
	isStreaming = false
	promptCalls: string[] = []
	promptImpl: (text: string) => Promise<void> = async () => {}
	abortImpl: () => Promise<void> = async () => {}

	override subscribe = (listener: AgentSessionEventListener): (() => void) => {
		this.listeners.add(listener)
		return () => {
			this.listeners.delete(listener)
		}
	}

	emit(event: AgentSessionEvent): void {
		for (const listener of [...this.listeners]) listener(event)
	}

	override async prompt(text?: string): Promise<void> {
		this.promptCalls.push(text ?? "")
		await this.promptImpl(text ?? "")
	}

	override async abort(): Promise<void> {
		await this.abortImpl()
	}

	async waitForIdle(): Promise<void> {}
	getContextUsage(): undefined {
		return undefined
	}
	clearQueue(): { steering: string[]; followUp: string[] } {
		return { steering: [], followUp: [] }
	}
}

export function asSession(fake: BaseFakeAgentSession): AgentSession {
	return fake as unknown as AgentSession
}

/** A complete assistant message for ACP server event fixtures. */
export function makeAssistantMessage(content?: unknown[], timestamp = 0): AssistantMessage {
	return {
		role: "assistant",
		content: (content ?? [{ type: "text", text: "" }]) as AssistantMessage["content"],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	}
}

export function makeAcpConn(): AgentContext {
	return {
		// Return resolved promises — fire-and-forget ACP helpers chain .catch()
		// on the result, so a bare vi.fn() (undefined) throws a TypeError.
		notify: vi.fn(async (_method: string, _params: unknown) => {}),
		request: vi.fn(),
	} as unknown as AgentContext
}

export function makeAcpSessionFactory(session: BaseFakeAgentSession): AcpSessionFactory {
	return async () => asSession(session)
}
