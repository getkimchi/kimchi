import type { AgentContext } from "@agentclientprotocol/sdk/unstable"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import type { AgentSession, ResourceLoader } from "@earendil-works/pi-coding-agent"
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
		appendCustomEntry: () => "entry-id",
		// The ACP server reads the stored name back to answer session/set_title
		// with the title it actually persisted. Overridden by suites that
		// simulate a rename.
		getSessionName: (): string | undefined => undefined,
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
	subscribe = () => () => {}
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
