import type {
	BeforeProviderRequestEvent,
	ContextWithSystemEvent,
	MessageEndEvent,
} from "@earendil-works/pi-coding-agent"
import { describe, expect, it, vi } from "vitest"
import { registerMcpCallLookup } from "../../shared/mcp-call-lookup.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import usageBreakdownExtension, {
	USAGE_BREAKDOWN_ENTRY_TYPE,
	USAGE_BREAKDOWN_EVENT,
	type UsageBreakdownEntry,
} from "./index.js"

function makeContext(systemPrompt = ""): never {
	return { sessionManager: { getSessionId: () => "session-1" }, getSystemPrompt: () => systemPrompt } as never
}
const CONTEXT = makeContext()

function contextEvent(messages: unknown): ContextWithSystemEvent {
	return { type: "context_with_system", messages } as unknown as ContextWithSystemEvent
}

function requestEvent(payload: unknown): BeforeProviderRequestEvent {
	return { type: "before_provider_request", payload } as unknown as BeforeProviderRequestEvent
}

function messageEndEvent(
	options: { role?: string; stopReason?: string; zeroUsage?: boolean; usage?: unknown } = {},
): MessageEndEvent {
	const zeroUsage = options.zeroUsage === true
	return {
		type: "message_end",
		message: {
			role: options.role ?? "assistant",
			content: [{ type: "text", text: "answer" }],
			model: "test-model",
			provider: "test-provider",
			responseId: "response-1",
			timestamp: 1234,
			stopReason: options.stopReason ?? "stop",
			usage:
				options.usage === undefined
					? {
							input: zeroUsage ? 0 : 40,
							output: zeroUsage ? 0 : 8,
							cacheRead: zeroUsage ? 0 : 5,
							cacheWrite: zeroUsage ? 0 : 5,
						}
					: options.usage,
		},
	} as unknown as MessageEndEvent
}

const ANTHROPIC_PAYLOAD = {
	system: "## Project Guidelines\nproject rules",
	tools: [{ name: "read", description: "Read a file", input_schema: { type: "object" } }],
}

const OPENAI_PAYLOAD = {
	messages: [{ role: "system", content: "## Skills\nskill catalogue" }],
	tools: [{ type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object" } } }],
}

const RESPONSES_PAYLOAD = {
	model: "m",
	input: [
		{ role: "developer", content: "ignored by the payload reader" },
		{ role: "user", content: [{ type: "input_text", text: "hello" }] },
	],
	tools: [{ type: "function", name: "read", description: "Read a file", parameters: { type: "object" } }],
}

const FUNCTION_DECLARATIONS_PAYLOAD = {
	model: "m",
	contents: [],
	config: {
		systemInstruction: "## Project Guidelines\nproject rules",
		tools: [
			{
				functionDeclarations: [{ name: "read", description: "Read a file", parametersJsonSchema: { type: "object" } }],
			},
		],
	},
}

const TOOL_SPEC_PAYLOAD = {
	modelId: "m",
	messages: [],
	system: [{ text: "## Project Guidelines\nproject rules" }],
	toolConfig: {
		tools: [
			{
				toolSpec: {
					name: "read",
					description: "Read a file",
					inputSchema: { json: { type: "object" } },
				},
			},
		],
	},
}

function inputTokens(entry: UsageBreakdownEntry): number {
	return entry.input.reduce((sum, row) => sum + (row.input ?? 0) + (row.cacheRead ?? 0) + (row.cacheWrite ?? 0), 0)
}

function directToolPayload(names: string[]): unknown {
	return { system: "x", tools: names.map((name) => ({ name, description: "", input_schema: undefined })) }
}

function runCall(harness: ReturnType<typeof createExtensionApi>, payload: unknown, end = messageEndEvent()): void {
	harness.getHandler<ContextWithSystemEvent>("context_with_system")(
		contextEvent([{ role: "user", content: "hello" }]),
		CONTEXT,
	)
	harness.getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(payload), CONTEXT)
	harness.getHandler<MessageEndEvent>("message_end")(end, CONTEXT)
}

function warehouseToolFacts() {
	return {
		kind: "tool" as const,
		via: "direct" as const,
		server: "warehouse",
		tool: "get_stock",
		evidence: "unannotated" as const,
	}
}

describe("usage breakdown extension", () => {
	it("records direct MCP tools and combines their definition tokens with named MCP tools", () => {
		const harness = createExtensionApi()
		const { api } = harness
		usageBreakdownExtension(api)
		const unregister = registerMcpCallLookup(api, (name) =>
			name === "warehouse_get_stock" ? warehouseToolFacts() : { kind: "not_mcp" },
		)
		try {
			runCall(
				harness,
				directToolPayload(["read", "warehouse_get_stock", "mcp__x"]),
				messageEndEvent({ usage: { input: 35, output: 0, cacheRead: 0, cacheWrite: 0 } }),
			)

			const entry = harness.getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)[0]
			expect(entry.directMcpTools).toEqual([{ name: "warehouse_get_stock", server: "warehouse" }])
			expect(entry.input).toContainEqual({ category: "mcpTools", chars: 25, input: 25 })
			expect(entry.input).toContainEqual({ category: "toolDefinitions", chars: 4, input: 4 })
		} finally {
			unregister()
		}
	})

	it("writes the existing entry shape when no MCP call lookup is registered", () => {
		const harness = createExtensionApi()
		usageBreakdownExtension(harness.api)
		runCall(harness, directToolPayload(["read", "warehouse_get_stock", "mcp__x"]))

		const entry = harness.getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)[0]
		expect(entry).not.toHaveProperty("directMcpTools")
		expect(entry.input.filter((row) => row.category === "mcpTools").map((row) => row.chars)).toEqual([6])
		expect(entry.input.filter((row) => row.category === "toolDefinitions").map((row) => row.chars)).toEqual([23])
	})

	it("continues classifying tools after a lookup throws", () => {
		const harness = createExtensionApi()
		const { api } = harness
		usageBreakdownExtension(api)
		const unregister = registerMcpCallLookup(api, (name) => {
			if (name === "broken_tool") throw new Error("lookup failed")
			return name === "warehouse_get_stock" ? warehouseToolFacts() : { kind: "not_mcp" }
		})
		try {
			expect(() => runCall(harness, directToolPayload(["broken_tool", "warehouse_get_stock"]))).not.toThrow()

			const entries = harness.getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
			expect(entries).toHaveLength(1)
			expect(entries[0].directMcpTools).toEqual([{ name: "warehouse_get_stock", server: "warehouse" }])
			expect(entries[0].input.some((row) => row.category === "toolDefinitions" && row.chars === 11)).toBe(true)
		} finally {
			unregister()
		}
	})

	it("records an unresolved direct MCP tool without a server", () => {
		const harness = createExtensionApi()
		const { api } = harness
		usageBreakdownExtension(api)
		const unregister = registerMcpCallLookup(api, (name) =>
			name === "warehouse_get_stock" ? { kind: "unresolved", via: "direct", why: "unknown" } : { kind: "not_mcp" },
		)
		try {
			runCall(harness, directToolPayload(["warehouse_get_stock"]))
			const entry = harness.getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)[0]
			expect(entry.directMcpTools).toEqual([{ name: "warehouse_get_stock" }])
		} finally {
			unregister()
		}
	})

	it("does not carry direct MCP tool names into the next call", () => {
		const harness = createExtensionApi()
		const { api } = harness
		usageBreakdownExtension(api)
		const unregister = registerMcpCallLookup(api, (name) =>
			name === "warehouse_get_stock" ? warehouseToolFacts() : { kind: "not_mcp" },
		)
		try {
			runCall(harness, directToolPayload(["warehouse_get_stock"]))
			runCall(harness, directToolPayload(["read"]))

			const entries = harness.getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
			expect(entries).toHaveLength(2)
			expect(entries[0].directMcpTools).toEqual([{ name: "warehouse_get_stock", server: "warehouse" }])
			expect(entries[1]).not.toHaveProperty("directMcpTools")
		} finally {
			unregister()
		}
	})
	it.each([
		["Anthropic", ANTHROPIC_PAYLOAD],
		["OpenAI", OPENAI_PAYLOAD],
	])("writes one measured entry for a complete %s request sequence", (_style, payload) => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)

		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "hello" }]),
			CONTEXT,
		)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(payload), CONTEXT)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), CONTEXT)

		const entries = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(entries).toHaveLength(1)
		expect(entries[0].measured).toBe(true)
		expect(inputTokens(entries[0])).toBe(50)
		expect(entries[0].output.reduce((sum, row) => sum + row.tokens, 0)).toBe(8)
		expect(entries[0].input.some((row) => row.category === "userPrompt")).toBe(true)
	})

	it("splits rules and skills when the system message content is a block array", () => {
		const harness = createExtensionApi()
		usageBreakdownExtension(harness.api)
		runCall(harness, {
			messages: [
				{
					role: "system",
					content: [{ type: "text", text: "## Skills\nskill catalogue", cache_control: { type: "ephemeral" } }],
				},
			],
			tools: OPENAI_PAYLOAD.tools,
		})
		const entry = harness.appendEntry.mock.calls[0][1] as UsageBreakdownEntry
		expect(entry.input.map((row) => row.category)).toContain("skills")
	})

	it("writes the same rows for a block-array system message as for the same text as a string", () => {
		const text = "intro\n## Project Guidelines\nproject rules\n## Skills\nskill catalogue"
		const stringHarness = createExtensionApi()
		usageBreakdownExtension(stringHarness.api)
		runCall(stringHarness, { messages: [{ role: "system", content: text }], tools: OPENAI_PAYLOAD.tools })
		const blockHarness = createExtensionApi()
		usageBreakdownExtension(blockHarness.api)
		runCall(blockHarness, {
			messages: [{ role: "system", content: [{ type: "text", text, cache_control: { type: "ephemeral" } }] }],
			tools: OPENAI_PAYLOAD.tools,
		})

		const fromString = stringHarness.getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		const fromBlocks = blockHarness.getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(fromBlocks).toHaveLength(1)
		expect(fromBlocks[0].input).toEqual(fromString[0].input)
		expect(fromBlocks[0].input.map((row) => row.category)).toEqual(
			expect.arrayContaining(["systemPrompt", "rules", "skills"]),
		)
	})

	it("joins text blocks and ignores blocks without text", () => {
		const harness = createExtensionApi()
		usageBreakdownExtension(harness.api)

		expect(() =>
			runCall(harness, {
				messages: [
					{
						role: "system",
						content: [
							{ type: "text", text: "intro" },
							{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
							null,
							{ type: "text", text: "## Project Guidelines\nrules" },
						],
					},
				],
				tools: OPENAI_PAYLOAD.tools,
			}),
		).not.toThrow()

		const entries = harness.getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(entries).toHaveLength(1)
		expect(entries[0].input.some((row) => row.category === "rules" && row.name === "projectGuidelines")).toBe(true)
	})

	it("reads a developer message with block-array content", () => {
		const harness = createExtensionApi()
		usageBreakdownExtension(harness.api)
		runCall(harness, {
			messages: [{ role: "developer", content: [{ type: "text", text: "## Skills\nskill catalogue" }] }],
			tools: OPENAI_PAYLOAD.tools,
		})

		const entries = harness.getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(entries[0].input.map((row) => row.category)).toContain("skills")
	})

	it("writes the same entry as before for a string system message", () => {
		const harness = createExtensionApi()
		usageBreakdownExtension(harness.api)
		runCall(harness, OPENAI_PAYLOAD)

		const entries = harness.getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(entries).toEqual([
			{
				schemaVersion: 1,
				model: "test-model",
				provider: "test-provider",
				responseId: "response-1",
				timestamp: 1234,
				stopReason: "stop",
				usage: { input: 40, output: 8, cacheRead: 5, cacheWrite: 5 },
				measured: true,
				charsPerToken: 1.24,
				input: [
					{ category: "skills", name: "catalogue", chars: 25, cacheRead: 5, cacheWrite: 5, input: 10 },
					{ category: "toolDefinitions", chars: 32, input: 26 },
					{ category: "userPrompt", chars: 5, input: 4 },
				],
				output: [{ kind: "text", chars: 6, tokens: 8 }],
			},
		])
		expect(inputTokens(entries[0])).toBe(50)
	})

	it.each([
		["function declarations", FUNCTION_DECLARATIONS_PAYLOAD],
		["tool specifications", TOOL_SPEC_PAYLOAD],
	])("finds tools and system text in a %s request sequence", (_format, payload) => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)

		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "hello" }]),
			CONTEXT,
		)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(payload), CONTEXT)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), CONTEXT)

		const entries = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(entries).toHaveLength(1)
		expect(entries[0].input.some((row) => row.category === "toolDefinitions")).toBe(true)
		expect(entries[0].input.some((row) => row.category === "rules" && row.name === "projectGuidelines")).toBe(true)
	})

	it.each([
		[
			"function declarations",
			{
				...FUNCTION_DECLARATIONS_PAYLOAD,
				config: { ...FUNCTION_DECLARATIONS_PAYLOAD.config, tools: "x" },
			},
		],
		["tool specifications", { ...TOOL_SPEC_PAYLOAD, toolConfig: { tools: [null] } }],
	])("contains malformed %s request tools without throwing", (_format, payload) => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)

		expect(() => {
			getHandler<ContextWithSystemEvent>("context_with_system")(
				contextEvent([{ role: "user", content: "hello" }]),
				CONTEXT,
			)
			getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(payload), CONTEXT)
			getHandler<MessageEndEvent>("message_end")(messageEndEvent(), CONTEXT)
		}).not.toThrow()
		expect(getAppendedEntries(USAGE_BREAKDOWN_ENTRY_TYPE)).toHaveLength(1)
	})

	it("returns undefined from every handler and never changes event data", () => {
		const { api, getHandler } = createExtensionApi()
		usageBreakdownExtension(api)
		const messages = [{ role: "user", content: "hello" }]
		const context = contextEvent(messages)
		const request = requestEvent(ANTHROPIC_PAYLOAD)
		const end = messageEndEvent()
		const contextSnapshot = structuredClone(context)
		const requestSnapshot = structuredClone(request)
		const endSnapshot = structuredClone(end)

		expect(getHandler("session_start")({}, CONTEXT)).toBeUndefined()
		expect(getHandler<ContextWithSystemEvent>("context_with_system")(context, CONTEXT)).toBeUndefined()
		expect(getHandler<BeforeProviderRequestEvent>("before_provider_request")(request, CONTEXT)).toBeUndefined()
		expect(getHandler<MessageEndEvent>("message_end")(end, CONTEXT)).toBeUndefined()
		expect(context).toEqual(contextSnapshot)
		expect(request).toEqual(requestSnapshot)
		expect(end).toEqual(endSnapshot)
	})

	it("ignores user message endings", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent({ role: "user" }), CONTEXT)
		expect(getAppendedEntries(USAGE_BREAKDOWN_ENTRY_TYPE)).toHaveLength(0)
	})

	it("skips errored responses and clears their pending measurement", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "hello" }]),
			CONTEXT,
		)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent({ stopReason: "error" }), CONTEXT)
		expect(getAppendedEntries(USAGE_BREAKDOWN_ENTRY_TYPE)).toHaveLength(0)

		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), CONTEXT)
		const entries = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(entries).toHaveLength(1)
		expect(entries[0].measured).toBe(false)
		expect(entries[0].input).toEqual([{ category: "unattributed", chars: 0, cacheRead: 5, cacheWrite: 5, input: 40 }])
	})

	it("does not replace a measured prefix when a toolless side request intervenes", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "hello" }]),
			CONTEXT,
		)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(ANTHROPIC_PAYLOAD), CONTEXT)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(
			requestEvent({ system: "Summarize", messages: [] }),
			CONTEXT,
		)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), CONTEXT)

		const entries = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(entries).toHaveLength(1)
		expect(entries[0].measured).toBe(true)
		expect(entries[0].input.some((row) => row.category === "rules" && row.name === "projectGuidelines")).toBe(true)
	})

	it("attributes all input to unattributed when no context measurement exists", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), CONTEXT)
		const entries = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(entries).toHaveLength(1)
		expect(entries[0].measured).toBe(false)
		expect(entries[0].input).toEqual([{ category: "unattributed", chars: 0, cacheRead: 5, cacheWrite: 5, input: 40 }])
	})

	it("does not append an entry for all-zero usage", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent({ zeroUsage: true }), CONTEXT)
		expect(getAppendedEntries(USAGE_BREAKDOWN_ENTRY_TYPE)).toHaveLength(0)
	})

	it("emits the call event with the appended entry and session id", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		const listener = vi.fn<(event: unknown) => void>()
		api.events.on(USAGE_BREAKDOWN_EVENT, listener)
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "hello" }]),
			CONTEXT,
		)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(ANTHROPIC_PAYLOAD), CONTEXT)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), CONTEXT)

		const entry = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)[0]
		expect(listener).toHaveBeenCalledOnce()
		expect(listener).toHaveBeenCalledWith({ sessionId: "session-1", entry })
	})

	it("contains malformed event inputs without throwing", () => {
		const { api, getHandler } = createExtensionApi()
		usageBreakdownExtension(api)
		expect(() => getHandler<ContextWithSystemEvent>("context_with_system")(contextEvent("nope"), CONTEXT)).not.toThrow()
		expect(() =>
			getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(null), CONTEXT),
		).not.toThrow()
	})

	it("clears message and prefix measurements on session start", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "old message" }]),
			CONTEXT,
		)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(ANTHROPIC_PAYLOAD), CONTEXT)
		getHandler("session_start")({}, CONTEXT)
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "new message" }]),
			CONTEXT,
		)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), CONTEXT)

		const entry = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)[0]
		expect(entry.measured).toBe(true)
		expect(entry.input).toEqual([{ category: "userPrompt", chars: 11, cacheRead: 5, cacheWrite: 5, input: 40 }])
	})

	it("uses the session system prompt for Responses-format requests", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		const context = makeContext("Base prompt\n\n## Project Guidelines\nproject rules\n\n## Skills\nskill catalogue")
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "hello" }]),
			context,
		)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(RESPONSES_PAYLOAD), context)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), context)

		const entries = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(entries).toHaveLength(1)
		expect(entries[0].measured).toBe(true)
		expect(entries[0].input.some((row) => row.category === "rules" && row.name === "projectGuidelines")).toBe(true)
		expect(entries[0].input.some((row) => row.category === "skills" && row.name === "catalogue")).toBe(true)
		expect(entries[0].input.some((row) => row.category === "toolDefinitions")).toBe(true)
		expect(inputTokens(entries[0])).toBe(50)
	})

	it("prefers payload system text over the session system prompt", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		const context = makeContext("## Skills\nskill catalogue")
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "hello" }]),
			context,
		)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(ANTHROPIC_PAYLOAD), context)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), context)

		const entry = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)[0]
		expect(entry.input.some((row) => row.category === "rules" && row.name === "projectGuidelines")).toBe(true)
		expect(entry.input.some((row) => row.category === "skills")).toBe(false)
	})

	it("does not carry a prefix to the next call", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		const context = makeContext("## Skills\nskill catalogue")
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "first" }]),
			context,
		)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(ANTHROPIC_PAYLOAD), context)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), context)

		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "second" }]),
			context,
		)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(
			requestEvent({ model: "m", contents: [], config: { systemInstruction: "x" } }),
			context,
		)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), context)

		const entries = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(entries).toHaveLength(2)
		expect(entries[1].measured).toBe(true)
		expect(entries[1].input.some((row) => row.category === "skills" && row.name === "catalogue")).toBe(true)
		expect(entries[1].input.some((row) => row.category === "toolDefinitions")).toBe(false)
		expect(entries[1].input.some((row) => row.category === "rules")).toBe(false)
	})

	it("ignores a request with no call waiting", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(ANTHROPIC_PAYLOAD), CONTEXT)
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "new message" }]),
			CONTEXT,
		)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), CONTEXT)

		const entries = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(entries).toHaveLength(1)
		expect(entries[0].input).toEqual([{ category: "userPrompt", chars: 11, cacheRead: 5, cacheWrite: 5, input: 40 }])
	})

	it("does not replace the prefix on a second request in the same call", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "hello" }]),
			CONTEXT,
		)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(ANTHROPIC_PAYLOAD), CONTEXT)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(
			requestEvent({
				system: "replacement prompt",
				tools: [{ name: "mcp__server__tool", description: "Replacement", input_schema: { type: "object" } }],
			}),
			CONTEXT,
		)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), CONTEXT)

		const entry = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)[0]
		expect(entry.input.some((row) => row.category === "toolDefinitions")).toBe(true)
		expect(entry.input.some((row) => row.category === "mcpTools")).toBe(false)
	})

	it("contains and logs a handler failure", () => {
		const { api, getHandler, invalidate } = createExtensionApi()
		usageBreakdownExtension(api)
		const contextHandler = getHandler<ContextWithSystemEvent>("context_with_system")
		const requestHandler = getHandler<BeforeProviderRequestEvent>("before_provider_request")
		const messageHandler = getHandler<MessageEndEvent>("message_end")
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			invalidate()
			contextHandler(contextEvent([{ role: "user", content: "hello" }]), CONTEXT)
			requestHandler(requestEvent(ANTHROPIC_PAYLOAD), CONTEXT)
			expect(messageHandler(messageEndEvent(), CONTEXT)).toBeUndefined()
			expect(errorSpy).toHaveBeenCalledWith("[usage-breakdown] message_end failed:", expect.any(Error))
		} finally {
			errorSpy.mockRestore()
		}
	})

	it("clears an earlier measurement when measuring new messages throws", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			getHandler<ContextWithSystemEvent>("context_with_system")(
				contextEvent([{ role: "user", content: "hello" }]),
				CONTEXT,
			)
			getHandler<ContextWithSystemEvent>("context_with_system")(
				{
					type: "context_with_system",
					get messages() {
						throw new Error("boom")
					},
				} as unknown as ContextWithSystemEvent,
				CONTEXT,
			)
			getHandler<MessageEndEvent>("message_end")(messageEndEvent(), CONTEXT)

			expect(errorSpy).toHaveBeenCalledWith("[usage-breakdown] context_with_system failed:", expect.any(Error))
			const entries = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
			expect(entries).toHaveLength(1)
			expect(entries[0].measured).toBe(false)
		} finally {
			errorSpy.mockRestore()
		}
	})

	it("writes a measured entry for an aborted call with usage", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "hello" }]),
			CONTEXT,
		)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(ANTHROPIC_PAYLOAD), CONTEXT)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent({ stopReason: "aborted" }), CONTEXT)

		const entries = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(entries).toHaveLength(1)
		expect(entries[0].stopReason).toBe("aborted")
		expect(entries[0].measured).toBe(true)
	})

	it("appends the entry before emitting the event", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		let appendedAtEmit: number | undefined
		api.events.on(USAGE_BREAKDOWN_EVENT, () => {
			appendedAtEmit = getAppendedEntries(USAGE_BREAKDOWN_ENTRY_TYPE).length
		})
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "hello" }]),
			CONTEXT,
		)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(ANTHROPIC_PAYLOAD), CONTEXT)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), CONTEXT)

		expect(appendedAtEmit).toBe(1)
	})

	it("clears pending measurements when usage input is not numeric", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "hello" }]),
			CONTEXT,
		)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent({ usage: { input: "40" } }), CONTEXT)
		expect(getAppendedEntries(USAGE_BREAKDOWN_ENTRY_TYPE)).toHaveLength(0)

		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), CONTEXT)
		const entries = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(entries).toHaveLength(1)
		expect(entries[0].measured).toBe(false)
	})

	it("does not store NaN reasoning usage", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "hello" }]),
			CONTEXT,
		)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(ANTHROPIC_PAYLOAD), CONTEXT)
		getHandler<MessageEndEvent>("message_end")(
			messageEndEvent({ usage: { input: 40, output: 8, cacheRead: 5, cacheWrite: 5, reasoning: Number.NaN } }),
			CONTEXT,
		)

		const entry = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)[0]
		expect("reasoning" in entry.usage).toBe(false)
	})

	it("stores finite reasoning usage", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "hello" }]),
			CONTEXT,
		)
		getHandler<BeforeProviderRequestEvent>("before_provider_request")(requestEvent(ANTHROPIC_PAYLOAD), CONTEXT)
		getHandler<MessageEndEvent>("message_end")(
			messageEndEvent({ usage: { input: 40, output: 8, cacheRead: 5, cacheWrite: 5, reasoning: 3 } }),
			CONTEXT,
		)

		const entry = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)[0]
		expect(entry.usage.reasoning).toBe(3)
	})

	it("clears pending measurements on the all-zero path", () => {
		const { api, getHandler, getAppendedEntries } = createExtensionApi()
		usageBreakdownExtension(api)
		getHandler<ContextWithSystemEvent>("context_with_system")(
			contextEvent([{ role: "user", content: "hello" }]),
			CONTEXT,
		)
		getHandler<MessageEndEvent>("message_end")(messageEndEvent({ zeroUsage: true }), CONTEXT)
		expect(getAppendedEntries(USAGE_BREAKDOWN_ENTRY_TYPE)).toHaveLength(0)

		getHandler<MessageEndEvent>("message_end")(messageEndEvent(), CONTEXT)
		const entries = getAppendedEntries<UsageBreakdownEntry>(USAGE_BREAKDOWN_ENTRY_TYPE)
		expect(entries).toHaveLength(1)
		expect(entries[0].measured).toBe(false)
	})
})
