import type { AssistantMessage } from "@earendil-works/pi-ai"
import { completeSimple } from "@earendil-works/pi-ai/compat"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createCommandContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { createModel } from "./__mocks__/model-registry.js"
import findCommandExtension, { findCommands, parseFindMatches } from "./find-command.js"
import { isRedactionEnabled } from "./pii-redaction/config.js"
import { redactTextOrThrow } from "./pii-redaction/redactor.js"

vi.mock("@earendil-works/pi-ai/compat", () => ({ completeSimple: vi.fn() }))
vi.mock("./pii-redaction/config.js", () => ({ isRedactionEnabled: vi.fn(() => false) }))
vi.mock("./pii-redaction/redactor.js", () => ({ redactTextOrThrow: vi.fn(async (text: string) => text) }))

const completeSimpleMock = vi.mocked(completeSimple)
const isRedactionEnabledMock = vi.mocked(isRedactionEnabled)
const redactTextOrThrowMock = vi.mocked(redactTextOrThrow)

function assistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider: "kimchi-dev",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
		...overrides,
	}
}

function reply(text: string): AssistantMessage {
	return assistantMessage({ content: [{ type: "text", text }] })
}

function context() {
	return { ...createCommandContext(), model: createModel("test-model") }
}

describe("parseFindMatches", () => {
	it("should parse ranked matches when the reply is a JSON object", () => {
		expect(parseFindMatches('{"matches":[{"command":"status","reason":"shows login identity"}]}')).toEqual([
			{ command: "status", reason: "shows login identity" },
		])
	})

	it("should strip code fences and leading slashes when the model decorates its reply", () => {
		expect(parseFindMatches('```json\n{"matches":[{"command":"/status","reason":"identity"}]}\n```')).toEqual([
			{ command: "status", reason: "identity" },
		])
	})

	it("should drop unknown commands when the model invents them", () => {
		expect(
			parseFindMatches(
				'{"matches":[{"command":"org-id","reason":"invented"},{"command":"help","reason":"lists commands"}]}',
			),
		).toEqual([{ command: "help", reason: "lists commands" }])
	})

	it("should deduplicate commands and normalize reason whitespace", () => {
		expect(
			parseFindMatches(
				'{"matches":[{"command":"status","reason":"  shows\\n org   ID "},{"command":"/status","reason":"duplicate"}]}',
			),
		).toEqual([{ command: "status", reason: "shows org ID" }])
	})

	it("should return no matches when the model finds nothing", () => {
		expect(parseFindMatches('{"matches":[]}')).toEqual([])
	})

	it("should ignore malformed entries and accept whitespace before a slash", () => {
		expect(
			parseFindMatches(
				'{"matches":[null,{"command":1,"reason":"bad"},{"command":"help"},{"command":" /help","reason":" lists commands "},{"command":"status","reason":"   "}]}',
			),
		).toEqual([{ command: "help", reason: "lists commands" }])
	})

	it("should reject a reply without a matches array", () => {
		expect(() => parseFindMatches("{}")).toThrow("Find command reply is missing a matches array")
	})

	it("should report malformed JSON without leaking a raw SyntaxError", () => {
		expect(() => parseFindMatches("not json")).toThrow("The model returned an invalid JSON response")
	})
})

describe("findCommands", () => {
	beforeEach(() => completeSimpleMock.mockReset())

	it("should send the query and the slash-command catalog when searching", async () => {
		completeSimpleMock.mockResolvedValue(reply('{"matches":[{"command":"status","reason":"shows org identity"}]}'))
		const ctx = context()

		await expect(findCommands("org_id", ctx)).resolves.toEqual([{ command: "status", reason: "shows org identity" }])

		const request = completeSimpleMock.mock.calls[0]?.[1]
		const content = request?.messages[0]?.content
		expect(typeof content).toBe("string")
		const payload = JSON.parse(content as string) as {
			query: string
			commands: Array<{ name: string; description: string }>
		}
		expect(payload.query).toBe("org_id")
		expect(payload.commands).toContainEqual({
			name: "status",
			description: "Show version, login, session, model, and MCP status",
		})
		expect(payload.commands.some(({ name }) => name === "find")).toBe(true)
		expect(payload.commands.some(({ name }) => name === "review" || name === "factories")).toBe(false)
		expect(completeSimpleMock.mock.calls[0]?.[2]?.samplingParams).toMatchObject({
			response_format: { type: "json_schema" },
		})
	})

	it("should cap results at five when the model returns more", async () => {
		const matches = ["status", "help", "model", "stats", "budget", "tags", "mcp"].map((command) => ({
			command,
			reason: `${command} fits`,
		}))
		completeSimpleMock.mockResolvedValue(reply(JSON.stringify({ matches })))

		await expect(findCommands("anything", context())).resolves.toHaveLength(5)
	})

	it("should omit structured-output sampling for non-Kimchi providers", async () => {
		completeSimpleMock.mockResolvedValue(reply('{"matches":[]}'))
		const ctx = { ...createCommandContext(), model: createModel("test-model", "anthropic") }

		await findCommands("org_id", ctx)

		expect(completeSimpleMock.mock.calls[0]?.[2]?.samplingParams).toBeUndefined()
	})

	it("should throw when no model is selected", async () => {
		await expect(findCommands("org_id", createCommandContext())).rejects.toThrow("No model is selected")
		expect(completeSimpleMock).not.toHaveBeenCalled()
	})

	it("should redact the query before sending it when PII redaction is enabled", async () => {
		isRedactionEnabledMock.mockReturnValue(true)
		redactTextOrThrowMock.mockImplementation(async (text: string) => text.replaceAll("sk-prod-secret", "[REDACTED]"))
		completeSimpleMock.mockResolvedValue(reply('{"matches":[]}'))
		try {
			await findCommands("where is sk-prod-secret shown?", context())

			expect(redactTextOrThrowMock).toHaveBeenCalledOnce()
			const content = completeSimpleMock.mock.calls[0]?.[1]?.messages[0]?.content
			expect(content).not.toContain("sk-prod-secret")
			expect(content).toContain("[REDACTED]")
		} finally {
			isRedactionEnabledMock.mockReturnValue(false)
			redactTextOrThrowMock.mockImplementation(async (text: string) => text)
		}
	})

	it("should throw when model authentication is unavailable", async () => {
		const ctx = context()
		vi.mocked(ctx.modelRegistry.getApiKeyAndHeaders).mockResolvedValue({ ok: false, error: "auth expired" })

		await expect(findCommands("org_id", ctx)).rejects.toThrow("auth expired")
		expect(completeSimpleMock).not.toHaveBeenCalled()
	})

	it("should throw when the model reply is truncated", async () => {
		completeSimpleMock.mockResolvedValue(assistantMessage({ stopReason: "length" }))

		await expect(findCommands("org_id", context())).rejects.toThrow("Reply ended: length")
	})
})

describe("find command handler", () => {
	beforeEach(() => completeSimpleMock.mockReset())

	function registeredHandler() {
		const { api, getRegisteredCommand } = createExtensionApi()
		findCommandExtension(api)
		return getRegisteredCommand("find").handler
	}

	it("should show usage when no query is supplied", async () => {
		const ctx = context()
		await registeredHandler()("  ", ctx)

		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Usage: /find"), "info")
		expect(completeSimpleMock).not.toHaveBeenCalled()
	})

	it("should print ranked commands and reasons when matches are found", async () => {
		completeSimpleMock.mockResolvedValue(
			reply('{"matches":[{"command":"status","reason":"shows org ID"},{"command":"help","reason":"lists commands"}]}'),
		)
		const ctx = context()
		await registeredHandler()("organization id", ctx)

		expect(ctx.ui.notify).toHaveBeenCalledWith("/status — shows org ID\n/help — lists commands", "info")
	})

	it("should report when no command matches", async () => {
		completeSimpleMock.mockResolvedValue(reply('{"matches":[]}'))
		const ctx = context()
		await registeredHandler()("make me a sandwich", ctx)

		expect(ctx.ui.notify).toHaveBeenCalledWith('No command found for "make me a sandwich".', "info")
	})

	it("should append metadata-only output for ACP instead of polluting model context", async () => {
		const { api, getRegisteredCommand, getAppendedEntries, sendMessage } = createExtensionApi()
		findCommandExtension(api)
		const ctx = { ...context(), mode: "rpc" as const }
		await getRegisteredCommand("find").handler(" ", ctx)

		expect(getAppendedEntries<{ text: string }>("find-command-output")).toEqual([
			{ text: "Usage: /find <what you want to do or see> — e.g. /find organization id" },
		])
		expect(sendMessage).not.toHaveBeenCalled()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("should serialize output as a non-steering display message in JSON mode", async () => {
		const { api, getRegisteredCommand, sendMessage } = createExtensionApi()
		findCommandExtension(api)
		const ctx = { ...context(), mode: "json" as const, hasUI: false }
		await getRegisteredCommand("find").handler(" ", ctx)

		expect(sendMessage).toHaveBeenCalledWith(
			{
				customType: "find-command:output",
				content: "Usage: /find <what you want to do or see> — e.g. /find organization id",
				display: true,
			},
			{ triggerTurn: false },
		)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("should print usage in headless mode", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		try {
			const ctx = { ...context(), mode: "print" as const, hasUI: false }
			await registeredHandler()(" ", ctx)

			expect(log).toHaveBeenCalledWith(expect.stringContaining("Usage: /find"))
			expect(ctx.ui.notify).not.toHaveBeenCalled()
		} finally {
			log.mockRestore()
		}
	})

	it("should surface model errors without throwing", async () => {
		completeSimpleMock.mockResolvedValue(assistantMessage({ stopReason: "error", errorMessage: "network down" }))
		const ctx = context()
		await registeredHandler()("org id", ctx)

		expect(ctx.ui.notify).toHaveBeenCalledWith("Could not find a command: network down", "error")
	})
})
