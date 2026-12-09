import { completeSimple } from "@earendil-works/pi-ai/compat"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createCommandContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { createModel } from "./__mocks__/model-registry.js"
import findCommandExtension, { findCommands, parseFindMatches } from "./find-command.js"

vi.mock("@earendil-works/pi-ai/compat", () => ({ completeSimple: vi.fn() }))

const completeSimpleMock = vi.mocked(completeSimple)

function reply(text: string): Awaited<ReturnType<typeof completeSimple>> {
	return { stopReason: "stop", content: [{ type: "text", text }] } as unknown as Awaited<
		ReturnType<typeof completeSimple>
	>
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

	it("should throw when model authentication is unavailable", async () => {
		const ctx = context()
		vi.mocked(ctx.modelRegistry.getApiKeyAndHeaders).mockResolvedValue({ ok: false, error: "auth expired" })

		await expect(findCommands("org_id", ctx)).rejects.toThrow("auth expired")
		expect(completeSimpleMock).not.toHaveBeenCalled()
	})

	it("should throw when the model reply is truncated", async () => {
		completeSimpleMock.mockResolvedValue({ stopReason: "length", content: [] } as unknown as Awaited<
			ReturnType<typeof completeSimple>
		>)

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

	it("should publish a display message for ACP instead of an invisible notification", async () => {
		const { api, getRegisteredCommand, sendMessage } = createExtensionApi()
		findCommandExtension(api)
		const ctx = { ...context(), mode: "rpc" as const }
		await getRegisteredCommand("find").handler(" ", ctx)

		expect(sendMessage).toHaveBeenCalledWith({
			customType: "find-command:output",
			content: "Usage: /find <what you want to do or see> — e.g. /find organization id",
			display: true,
		})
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
		completeSimpleMock.mockResolvedValue({
			stopReason: "error",
			errorMessage: "network down",
			content: [],
		} as unknown as Awaited<ReturnType<typeof completeSimple>>)
		const ctx = context()
		await registeredHandler()("org id", ctx)

		expect(ctx.ui.notify).toHaveBeenCalledWith("Could not find a command: network down", "error")
	})
})
