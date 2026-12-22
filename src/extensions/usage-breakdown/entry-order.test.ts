import type {
	BeforeAgentStartEvent,
	BeforeProviderRequestEvent,
	ContextWithSystemEvent,
	MessageEndEvent,
} from "@earendil-works/pi-coding-agent"
import { describe, expect, it } from "vitest"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import contextAssemblyExtension, { CONTEXT_ASSEMBLY_ENTRY_TYPE } from "../context-assembly.js"
import usageBreakdownExtension, { USAGE_BREAKDOWN_ENTRY_TYPE } from "./index.js"
import { buildUsageView } from "./view-model.js"

const CONTEXT = {
	sessionManager: { getSessionId: () => "session-1" },
	getSystemPrompt: () => "",
} as never

describe("usage breakdown entry order", () => {
	it("appends all context assembly entries before the usage breakdown entry", async () => {
		const { api, getHandlers, appendEntry } = createExtensionApi()
		contextAssemblyExtension(api)
		usageBreakdownExtension(api)

		const start = {
			type: "before_agent_start",
			prompt: "do the thing",
			systemPrompt: "Intro\n\n## Skills\n- alpha: test skill",
			systemPromptOptions: { cwd: "/tmp/project" },
		} as BeforeAgentStartEvent
		for (const handler of getHandlers<BeforeAgentStartEvent>("before_agent_start")) await handler(start, CONTEXT)

		const context = {
			type: "context_with_system",
			messages: [{ role: "user", content: "hello" }],
		} as unknown as ContextWithSystemEvent
		for (const handler of getHandlers<ContextWithSystemEvent>("context_with_system")) {
			await handler(context, CONTEXT)
		}

		const request = {
			type: "before_provider_request",
			payload: {
				system: "Intro\n\n## Skills\n- alpha: test skill",
				tools: [{ name: "read", description: "Read a file", input_schema: { type: "object" } }],
			},
		} as unknown as BeforeProviderRequestEvent
		for (const handler of getHandlers<BeforeProviderRequestEvent>("before_provider_request")) {
			await handler(request, CONTEXT)
		}

		const end = {
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "answer" }],
				model: "test-model",
				provider: "test-provider",
				responseId: "response-1",
				timestamp: 1234,
				stopReason: "stop",
				usage: { input: 40, output: 8, cacheRead: 5, cacheWrite: 5 },
			},
		} as unknown as MessageEndEvent
		for (const handler of getHandlers<MessageEndEvent>("message_end")) await handler(end, CONTEXT)

		const types = appendEntry.mock.calls.map(([type]) => type)
		expect(types).toEqual([CONTEXT_ASSEMBLY_ENTRY_TYPE, CONTEXT_ASSEMBLY_ENTRY_TYPE, USAGE_BREAKDOWN_ENTRY_TYPE])

		const entries = appendEntry.mock.calls.map(([customType, data]) => ({ type: "custom", customType, data }))
		const view = buildUsageView({
			sessionEntries: entries,
			branchEntries: entries,
			contextUsage: undefined,
			model: "test-model",
			modelContextWindow: 100_000,
		})
		const systemTools = view.rows.find((row) => row.group === "systemTools")
		expect(systemTools?.children.some((node) => node.label === "read")).toBe(true)
		for (const row of view.rows) {
			if (row.children.length > 0) {
				expect(row.session).toBe(row.children.reduce((sum, child) => sum + child.session, 0))
			}
		}
	})
})
