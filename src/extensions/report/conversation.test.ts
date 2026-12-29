import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent"
import { afterEach, describe, expect, it } from "vitest"
import { buildConversation, type CrashRecord, readSessionCrashes } from "./conversation.js"

const directories: string[] = []
const identity = async <T>(value: T): Promise<T> => value
const baseDeps = { redact: identity, homeDir: "/Users/alice", userName: "alice", hostName: "buildserver" }

function tempDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "report-conversation-"))
	directories.push(directory)
	return directory
}

function entry(type: string, id: string, fields: Record<string, unknown> = {}): SessionEntry {
	return {
		type,
		id,
		parentId: null,
		timestamp: "2026-01-08T00:00:00.000Z",
		...fields,
	} as SessionEntry
}

function message(id: string, role: string, fields: Record<string, unknown> = {}): SessionEntry {
	return entry("message", id, {
		message: { role, content: "safe text", timestamp: 1_767_868_800_000, extra: `extra-${id}`, ...fields },
		extra: `outer-extra-${id}`,
	})
}

async function build(entries: SessionEntry[], crashes: readonly CrashRecord[] = []) {
	return buildConversation({ sessionId: "report-session", cwd: "/Users/alice/acme", entries, crashes }, baseDeps)
}

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("buildConversation — complete session shape", () => {
	it("keeps every entry and field while removing images and generating structural ids", async () => {
		const customTypes: Array<[string, Record<string, unknown>]> = [
			[
				"request_diagnostics",
				{
					requestStartedAt: 1,
					requestCompletedAt: 2,
					durationMs: 1,
					status: "ok",
					traceId: "a".repeat(32),
					isRetry: false,
					error: "none",
					extra: "DROP",
				},
			],
			["trace_ids", { traceIds: ["b".repeat(32), "invalid", "c".repeat(32)], extra: "DROP" }],
			["cache_summary", { turnIndex: 2, cumulative: { input: 3, output: 4, extra: "DROP" }, extra: "DROP" }],
			["permission_mode", { mode: "auto", source: "user", reason: "test", extra: "DROP" }],
			["kimchi_build", { version: "1.2.3", channel: "release", commit: "a".repeat(40), extra: "DROP" }],
			[
				"kimchi_error_classification",
				{
					rawMessage: "failure",
					reason: "bad_request",
					retryable: false,
					isInfrastructure: false,
					exitCode: 1,
					httpStatusCode: 400,
					extra: "DROP",
				},
			],
			[
				"kimchi_routed_model_resolution",
				{ requestedId: "auto", provider: "acme", modelId: "basic", routedProvider: "acme", extra: "DROP" },
			],
			[
				"kimchi_model_window_snapshot",
				{ provider: "acme", modelId: "basic", contextWindow: 1000, maxTokens: 100, extra: "DROP" },
			],
			["model_guard_compaction", { outcome: "done", text: "summary", extra: "DROP" }],
			[
				"context_assembly",
				{
					reason: "turn",
					promptHash: "a".repeat(40),
					prefixHash: "b".repeat(40),
					tools: [{ name: "read", extra: "DROP" }],
					extra: "DROP",
				},
			],
			["turn_duration", { durationMs: 12, extra: "DROP" }],
			["subagents:record", { type: "run", status: "done", startedAt: 1, completedAt: 2, extra: "DROP" }],
		]
		const entries = [
			message("user-real", "user", {
				content: [
					{ type: "text", text: "hello", extra: "DROP_TEXT" },
					{ type: "image", data: "DROP_IMAGE", mimeType: "image/png" },
				],
			}),
			message("assistant-real", "assistant", {
				content: [
					{ type: "thinking", thinking: "reasoning", signature: "DROP_SIGNATURE" },
					{
						type: "toolCall",
						id: "real-call",
						name: "read",
						arguments: { path: "a.ts" },
						thoughtSignature: "DROP_SIGNATURE",
					},
					{ type: "provider_specific", value: "DROP_PART" },
				],
				api: "messages",
				provider: "acme",
				model: "basic",
				responseModel: "basic-v1",
				usage: { input: 1, output: 2, cost: { total: 3 }, extra: "DROP_USAGE" },
				stopReason: "stop",
				rawStopReason: "end_turn",
				errorMessage: "",
				thinkingLevel: "high",
				durationMs: 10,
				responseId: "DROP_RESPONSE_ID",
			}),
			message("result-real", "toolResult", {
				toolCallId: "real-call",
				toolName: "read",
				content: "result",
				isError: false,
				durationMs: 2,
			}),
			message("bash-real", "bashExecution", {
				command: "pwd",
				output: "/tmp",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				excludeFromContext: false,
			}),
			message("system-real", "system", {
				content: "DROP_SYSTEM_PROMPT",
				toolsAdded: [{ name: "read" }],
				toolsRemoved: [{ name: "write" }],
			}),
			entry("compaction", "compaction-real", {
				summary: "short",
				firstKeptEntryId: "user-real",
				tokensBefore: 10,
				fromHook: true,
				details: "DROP_COMPACTION",
			}),
			entry("branch_summary", "branch-real", {
				summary: "branch",
				fromId: "missing",
				fromHook: false,
				details: "DROP_BRANCH",
			}),
			entry("context_edit", "edit-real", {
				targetId: "user-real",
				replacement: { content: "replacement" },
				extra: "DROP_EDIT",
			}),
			entry("model_change", "model-real", { provider: "acme", modelId: "basic", extra: "DROP_MODEL" }),
			entry("thinking_level_change", "thinking-real", { thinkingLevel: "high", extra: "DROP_THINKING" }),
			entry("session_info", "info-real", { name: "Session", extra: "DROP_INFO" }),
			entry("custom_message", "custom-real", {
				customType: "notice",
				content: "notice",
				display: true,
				details: "DROP_CUSTOM",
			}),
			entry("custom_message", "memory-real", { customType: "memory-recall", content: "DROP_MEMORY", display: true }),
			entry("unknown_type", "unknown-real", { value: "DROP_UNKNOWN" }),
			message("role-real", "custom", { content: "DROP_ROLE" }),
			entry("custom", "unknown-custom", { customType: "unknown", data: { value: "DROP_CUSTOM_TYPE" } }),
			...customTypes.map(([customType, data], index) => entry("custom", `custom-${index}`, { customType, data })),
		]
		const result = await build(entries, [
			{ timestamp: "now", version: "1", kind: "crash", message: "boom", stack: "stack" },
		])
		const lines = result.text
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>)
		expect(result.leftOut).toBe(0)
		expect(result.text).not.toContain("real-call")
		for (const marker of [
			"DROP_TEXT",
			"DROP_SIGNATURE",
			"DROP_PART",
			"DROP_RESPONSE_ID",
			"DROP_SYSTEM_PROMPT",
			"DROP_COMPACTION",
			"DROP_BRANCH",
			"DROP_EDIT",
			"DROP_MODEL",
			"DROP_THINKING",
			"DROP_INFO",
			"DROP_CUSTOM",
			"DROP_MEMORY",
			"DROP_UNKNOWN",
			"DROP_ROLE",
			"DROP_CUSTOM_TYPE",
			"DROP_USAGE",
			"outer-extra",
			'"extra"',
		])
			expect(result.text).toContain(marker)
		expect(result.text).not.toContain("DROP_IMAGE")
		expect(result.text).toContain("[image removed]")
		expect(result.text).toContain("provider_specific")
		expect(result.text).not.toContain("kimchi_report_system")
		expect(result.text).toContain("kimchi_report_crashes")
		expect(Number.isNaN(Date.parse(lines.at(-1)?.timestamp as string))).toBe(false)
		expect(result.text).not.toContain("invalid")
		const messages = lines.filter((line) => line.type === "message")
		expect(messages.map((line) => (line.message as { role: string }).role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"bashExecution",
			"system",
			"custom",
		])
		const assistant = messages[1].message as { content: Array<Record<string, unknown>> }
		const resultMessage = messages[2].message as { toolCallId: string }
		expect(assistant.content[1].id).toBe(resultMessage.toolCallId)
		expect(lines.slice(1).map((line) => line.id)).toEqual(
			Array.from({ length: lines.length - 1 }, (_, index) => String(index + 1).padStart(8, "0")),
		)
	})

	it("can be opened by the upstream session manager with the same messages and roles", async () => {
		const result = await build([message("u", "user"), message("a", "assistant")])
		const file = join(tempDirectory(), "session.jsonl")
		writeFileSync(file, result.text)
		const manager = SessionManager.open(file)
		const messages = manager.getEntries().filter((item) => item.type === "message")
		expect(messages).toHaveLength(2)
		expect(messages.map((item) => item.message.role)).toEqual(["user", "assistant"])
	})
})

describe("buildConversation — privacy and failure guarantees", () => {
	it("redacts values and argument keys, strips identities and data URLs, and filters crashes by session", async () => {
		const fakeKey = ["sk-", "live1234567890"].join("")
		const redact = async <T>(value: T): Promise<T> => {
			const walk = (item: unknown): unknown => {
				if (typeof item === "string") {
					return item
						.replaceAll("alice@example.com", "[REDACTED-EMAIL_ADDRESS]")
						.replaceAll(fakeKey, "[REDACTED-OPENAI_API_KEY]")
						.replaceAll("SECRET_VALUE", "[REDACTED-SECRET]")
				}
				if (Array.isArray(item)) return item.map(walk)
				if (item !== null && typeof item === "object") {
					return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, walk(child)]))
				}
				return item
			}
			return walk(value) as T
		}
		const dir = tempDirectory()
		const sessionFile = join(dir, "current.jsonl")
		writeFileSync(
			join(dir, "crashes.json"),
			JSON.stringify([
				{ sessionFile, message: "current SECRET_VALUE", stack: "alice@example.com" },
				{ sessionFile: join(dir, "other.jsonl"), message: "DROP_OTHER_CRASH" },
			]),
		)
		const crashes = readSessionCrashes(dir, sessionFile)
		expect(crashes).toHaveLength(1)
		const result = await buildConversation(
			{
				sessionId: "report-session",
				cwd: "/Users/alice/acme",
				crashes,
				entries: [
					message("u", "user", {
						content: `mail alice@example.com from /Users/alice/acme on buildserver and C:\\Users\\alice\\x`,
					}),
					message("a", "assistant", {
						content: [
							{
								type: "toolCall",
								id: "c",
								name: "run",
								arguments: { "bad key alice@example.com": fakeKey, output: `data:image/png;base64,${"A".repeat(200)}` },
							},
						],
						errorMessage: "SECRET_VALUE",
					}),
					entry("compaction", "compact", { summary: "alice@example.com", firstKeptEntryId: "u", tokensBefore: 10 }),
					entry("custom_message", "notice", { customType: "notice", content: "SECRET_VALUE", display: true }),
				],
			},
			{ ...baseDeps, redact },
		)
		for (const secret of [
			"alice@example.com",
			fakeKey,
			"SECRET_VALUE",
			"/Users/alice",
			"C:\\Users\\alice",
			"buildserver",
			";base64,",
			"DROP_OTHER_CRASH",
		])
			expect(result.text).not.toContain(secret)
		expect(result.text).toContain("bad key [REDACTED-EMAIL_ADDRESS]")
		expect(result.text).toContain("~/acme")
		expect(result.text).toContain("<host>")
		expect(result.redactions).toBeGreaterThan(5)
	})

	it("removes capitalised secret-assignment values containing a digit through the whole pipeline", async () => {
		const cases: ReadonlyArray<readonly [key: string, first: string, second: string]> = [
			["password", "Summer", "2024"],
			["api_key", "AKx9TqLm", "2Zp7QwEr"],
			["db_password", "Winter", "2025x"],
			["token", "Abcdef", "123456"],
		]
		const text = cases.map(([key, first, second]) => [key, ": ", first, second].join("")).join("\n")
		const session = SessionManager.inMemory("/x")
		session.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: 1 })
		const result = await buildConversation(
			{ sessionId: "s", cwd: "/x", entries: session.getBranch(), crashes: [] },
			{ homeDir: "/Users/jsmith", userName: "jsmith", hostName: "jsmith-mbp" },
		)
		for (const [, first, second] of cases) expect(result.text).not.toContain(first + second)
	})

	it("removes a data URL that has a charset", async () => {
		const session = SessionManager.inMemory("/x")
		const payload = Buffer.from('{"version":3,"sources":[]}').toString("base64")
		const text = ["//# sourceMappingURL=data:application/json", ";charset=utf-8", ";base64,", payload].join("")
		session.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: 1 })
		const result = await buildConversation(
			{ sessionId: "s", cwd: "/x", entries: session.getBranch(), crashes: [] },
			{ homeDir: "/Users/jsmith", userName: "jsmith", hostName: "jsmith-mbp" },
		)
		expect(result.text).toContain("[data removed]")
	})

	it("removes a data URL that has no parameters", async () => {
		const session = SessionManager.inMemory("/x")
		const payload = Buffer.from('{"version":3,"sources":[]}').toString("base64")
		const text = ["//# sourceMappingURL=data:application/json", ";base64,", payload].join("")
		session.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: 1 })
		const result = await buildConversation(
			{ sessionId: "s", cwd: "/x", entries: session.getBranch(), crashes: [] },
			{ homeDir: "/Users/jsmith", userName: "jsmith", hostName: "jsmith-mbp" },
		)
		expect(result.text).toContain("[data removed]")
	})

	it("removes a data URL that has two parameters", async () => {
		const session = SessionManager.inMemory("/x")
		const payload = Buffer.from('{"version":3,"sources":[]}').toString("base64")
		const text = ["//# sourceMappingURL=data:application/json", ";charset=utf-8;name=a.json", ";base64,", payload].join(
			"",
		)
		session.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: 1 })
		const result = await buildConversation(
			{ sessionId: "s", cwd: "/x", entries: session.getBranch(), crashes: [] },
			{ homeDir: "/Users/jsmith", userName: "jsmith", hostName: "jsmith-mbp" },
		)
		expect(result.text).toContain("[data removed]")
	})

	it("removes an image data URL that has a parameter", async () => {
		const session = SessionManager.inMemory("/x")
		const text = ["data:image/png", ";name=a.png", ";base64,", "A".repeat(60)].join("")
		session.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: 1 })
		const result = await buildConversation(
			{ sessionId: "s", cwd: "/x", entries: session.getBranch(), crashes: [] },
			{ homeDir: "/Users/jsmith", userName: "jsmith", hostName: "jsmith-mbp" },
		)
		expect(result.text).toContain("[image removed]")
	})

	it("redacts short secret assignments in values, headers, and argument keys", async () => {
		const tokenKey = `ghp_${"a".repeat(36)}`
		const redact = async <T>(value: T): Promise<T> => {
			const walk = (item: unknown): unknown => {
				if (typeof item === "string") return item.replaceAll(tokenKey, "redacted-key")
				if (Array.isArray(item)) return item.map(walk)
				if (item !== null && typeof item === "object") {
					return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, walk(child)]))
				}
				return item
			}
			return walk(value) as T
		}
		const result = await buildConversation(
			{
				sessionId: "s",
				cwd: "password=hunter2",
				crashes: [],
				entries: [
					message("u", "user", {
						content: 'DB_PASSWORD=hunter2 password: "hunter2" x-api-key: 9f8e7d6c5b4a',
					}),
					message("a", "assistant", {
						content: [
							{
								type: "toolCall",
								id: "call",
								name: "run",
								arguments: { [tokenKey]: "value", nested: { [`${tokenKey} secret`]: "value" } },
							},
						],
					}),
				],
			},
			{ ...baseDeps, redact },
		)
		expect(result.text).not.toContain("hunter2")
		expect(result.text).not.toContain("9f8e7d6c5b4a")
		expect(result.text).not.toContain(tokenKey)
		expect(result.text).toContain("[REDACTED-SECRET_FIELD]")
		expect(result.text).toContain("redacted-key")
	})

	it("removes private keys before redacting entry values, headers, and argument keys", async () => {
		const begin = `${"-".repeat(5)}BEGIN RSA PRIVATE KEY${"-".repeat(5)}`
		const privateKey = `${begin}\nprivate-body-material\n-----END RSA PRIVATE KEY-----`
		const privateInputs: string[] = []
		const redact = async <T>(value: T): Promise<T> => {
			const walk = (item: unknown): unknown => {
				if (typeof item === "string") {
					if (item.includes(begin)) privateInputs.push(item)
					return item.replaceAll(begin, "[REDACTED-PRIVATE_KEY]")
				}
				if (Array.isArray(item)) return item.map(walk)
				if (item !== null && typeof item === "object") {
					return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, walk(child)]))
				}
				return item
			}
			return walk(value) as T
		}
		const result = await buildConversation(
			{
				sessionId: "s",
				cwd: privateKey,
				crashes: [],
				entries: [
					message("u", "user", { content: privateKey }),
					message("a", "assistant", {
						content: [
							{
								type: "toolCall",
								id: "call",
								name: "run",
								arguments: { [privateKey]: "safe" },
							},
						],
					}),
				],
			},
			{ ...baseDeps, redact },
		)
		expect(privateInputs).toEqual([])
		expect(result.text).not.toContain("private-body-material")
		expect(result.text).not.toContain(begin)
		expect(result.text).toContain("[REDACTED-PRIVATE_KEY]")
	})

	it("normalizes parseable timestamps and restores declared custom message types", async () => {
		const result = await buildConversation(
			{
				sessionId: "s",
				cwd: "",
				crashes: [],
				entries: [
					entry("custom_message", "notice", {
						customType: "todo-state",
						content: "safe",
						display: true,
						timestamp: "2026-01-08",
					}),
				],
			},
			{
				...baseDeps,
				redact: async <T>(value: T): Promise<T> => {
					const walk = (item: unknown): unknown => {
						if (typeof item === "string") return item === "todo-state" ? "[REDACTED-CUSTOM]" : item
						if (Array.isArray(item)) return item.map(walk)
						if (item !== null && typeof item === "object") {
							return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, walk(child)]))
						}
						return item
					}
					return walk(value) as T
				},
			},
		)
		expect(result.text).toContain('"timestamp":"2026-01-08T00:00:00.000Z"')
		expect(result.text).toContain('"customType":"todo-state"')
		expect(result.text).not.toContain('"customType":"[REDACTED-CUSTOM]"')
		const odd = await buildConversation(
			{
				sessionId: "s",
				cwd: "",
				crashes: [],
				entries: [{ ...message("odd", "user"), timestamp: "alice-secret 1" }],
			},
			baseDeps,
		)
		expect(odd.text).toContain(`"timestamp":${JSON.stringify(new Date("alice-secret 1").toISOString())}`)
	})

	it("does not consume following lines while replacing path user segments", async () => {
		const result = await buildConversation(
			{
				sessionId: "s",
				cwd: "/Users/bob",
				crashes: [],
				entries: [
					message("u", "user", {
						content: "cd /Users/bob\nthis text must stay\nand this too / end C:\\\\Users\\\\alice\\\\file",
					}),
				],
			},
			{ ...baseDeps, homeDir: "", userName: "", hostName: "" },
		)
		expect(result.text).toContain("cd /Users/<user>\\nthis text must stay\\nand this too / end")
		expect(result.text).toContain("C:\\\\\\\\Users\\\\\\\\<user>\\\\\\\\file")
	})

	it.each([
		"",
		"/",
		"C:\\",
	])("does not use an unsafe home directory %j for replacement or final checks", async (homeDir) => {
		const result = await buildConversation(
			{ sessionId: "s", cwd: "/work", crashes: [], entries: [message("u", "user", { content: "/work" })] },
			{ ...baseDeps, homeDir },
		)
		expect(result.text).toContain("/work")
	})

	it("rejects a home directory that survives only in JSON-escaped form", async () => {
		const homeDir = "C:\\Users\\alice"
		await expect(
			buildConversation(
				{ sessionId: `${homeDir}\\session`, cwd: "", crashes: [], entries: [] },
				{ ...baseDeps, homeDir },
			),
		).rejects.toThrow("The conversation could not be prepared safely")
	})

	it("fails closed with a content-free error and no partial result", async () => {
		await expect(
			buildConversation(
				{ sessionId: "s", cwd: "", entries: [message("u", "user", { content: "fail this string" })], crashes: [] },
				{
					...baseDeps,
					redact: async <T>(value: T): Promise<T> => {
						if (JSON.stringify(value).includes("fail this string")) throw new Error("redaction failed")
						return value
					},
				},
			),
		).rejects.toThrow("The conversation could not be prepared safely")
	})

	it("honors an abort before work starts", async () => {
		const controller = new AbortController()
		controller.abort()
		await expect(
			buildConversation(
				{ sessionId: "s", cwd: "", entries: [message("u", "user")], crashes: [] },
				{ ...baseDeps, signal: controller.signal },
			),
		).rejects.toThrow("The conversation could not be prepared safely")
	})

	it("returns an empty conversation when there are no entries", async () => {
		const result = await build([])
		expect(result.entries).toBe(0)
		expect(result.leftOut).toBe(0)
		expect(result.text.trimEnd().split("\n")).toHaveLength(1)
	})
})

describe("buildConversation — size bounds", () => {
	it("drops oldest entries first, stays under 10 MB, and renumbers references", async () => {
		const large = "x".repeat(190_000)
		const entries = Array.from({ length: 60 }, (_, index) =>
			message(`message-${index}`, "user", { content: `${index}:${large}` }),
		)
		const result = await build(entries)
		expect(result.bytes).toBeLessThanOrEqual(10 * 1024 * 1024)
		expect(result.tooOld).toBeGreaterThan(0)
		expect(result.text).toContain("kimchi_report_cut")
		const lines = result.text
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>)
		const cut = lines.find((line) => line.customType === "kimchi_report_cut")
		expect(cut).toMatchObject({ id: "00000001", parentId: null })
		const body = lines.slice(1).filter((line) => line.customType !== "kimchi_report_cut")
		expect(body.map((line) => line.id)).toEqual(body.map((_, index) => String(index + 2).padStart(8, "0")))
		expect(body[0].parentId).toBe("00000001")
		for (let index = 1; index < body.length; index++) expect(body[index].parentId).toBe(body[index - 1].id)
		expect(result.entries).toBe(body.length)
		const file = join(tempDirectory(), "session.jsonl")
		writeFileSync(file, result.text)
		expect(SessionManager.open(file).getEntries()).toHaveLength(lines.length - 1)
	})

	it("cleans newest to oldest and never cleans entries dropped by the cap", async () => {
		const seen: number[] = []
		const redact = async <T>(value: T): Promise<T> => {
			const record = value as { message?: { content?: unknown } }
			if (typeof record.message?.content === "string" && /^\d+:/.test(record.message.content)) {
				seen.push(Number.parseInt(record.message.content, 10))
			}
			return value
		}
		const entries = Array.from({ length: 60 }, (_, index) =>
			message(`message-${index}`, "user", { content: `${index}:${"x".repeat(190_000)}` }),
		)
		const result = await buildConversation({ sessionId: "s", cwd: "", entries, crashes: [] }, { ...baseDeps, redact })
		expect(seen.length).toBeGreaterThan(0)
		expect(seen.length).toBeLessThan(entries.length)
		expect(seen).toEqual([...seen].sort((left, right) => right - left))
		expect(result.tooOld).toBe(entries.length - result.entries)
		const cut = result.text
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line))
			.find((line) => line.customType === "kimchi_report_cut")
		expect(Number.isNaN(Date.parse(cut.timestamp))).toBe(false)
	})

	it("finds the size-cap prefix without repeatedly serializing every entry", async () => {
		const entries = Array.from({ length: 3000 }, (_, index) =>
			message(`message-${index}`, "user", { content: `${index}:${"x".repeat(4000)}` }),
		)
		const started = Date.now()
		const result = await build(entries)
		// Finding the cap by serializing every entry repeatedly takes minutes; a slow machine needs a few seconds for the single pass.
		expect(Date.now() - started).toBeLessThan(15_000)
		expect(result.bytes).toBeLessThanOrEqual(10 * 1024 * 1024)
		expect(result.tooOld).toBeGreaterThan(0)
	})
})
