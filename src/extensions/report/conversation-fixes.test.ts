import type { SessionEntry } from "@earendil-works/pi-coding-agent"
import { describe, expect, it, vi } from "vitest"
import { buildConversation, type ConversationFailureReason } from "./conversation.js"

const identity = async <T>(value: T): Promise<T> => value
const deps = { redact: identity, homeDir: "/Users/joe", userName: "joe", hostName: "buildserver" }

function entry(type: string, id: string, fields: Record<string, unknown> = {}): SessionEntry {
	return { type, id, parentId: null, timestamp: "2026-01-08T00:00:00.000Z", ...fields } as SessionEntry
}

function message(id: string, role: string, fields: Record<string, unknown> = {}): SessionEntry {
	return entry("message", id, { message: { role, content: "safe", timestamp: 1, ...fields } })
}

async function build(entries: SessionEntry[], overrides: Partial<Parameters<typeof buildConversation>[1]> = {}) {
	return buildConversation({ sessionId: "session", cwd: "/work", entries, crashes: [] }, { ...deps, ...overrides })
}

// biome-ignore lint/suspicious/noExplicitAny: Parsed JSONL intentionally has dynamic shapes in these contract tests.
function lines(text: string): Array<Record<string, any>> {
	return text
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line))
}

describe("conversation hidden messages and sensitive tools", () => {
	it("keeps content only for listed custom messages and counts every withheld message", async () => {
		const result = await build([
			entry("custom_message", "allowed", { customType: "todo-state", content: "kept", display: false }),
			entry("custom_message", "instructions", {
				customType: "project-rule",
				content: "hidden rules",
				display: false,
			}),
			entry("custom_message", "invalid", { customType: "NOT VALID", content: "abc", display: true }),
			entry("custom_message", "memory", { customType: "memory-recall", content: "remember", display: false }),
		])
		const messages = lines(result.text).filter((item) => item.type === "custom_message")
		expect(messages[0]).toMatchObject({ customType: "todo-state", content: "kept", display: false })
		expect(messages[1]).toEqual(
			expect.objectContaining({
				customType: "other",
				content: "[not included, 12 characters]",
				display: false,
			}),
		)
		expect(messages[2]).toEqual(
			expect.objectContaining({ customType: "other", content: "[not included, 3 characters]", display: true }),
		)
		expect(messages[3]).toEqual(expect.objectContaining({ content: "[not included, 8 characters]" }))
		expect(result.withheld).toBe(3)
		expect(result.text).not.toContain("hidden rules")
	})

	it("withholds memory, subagent, and session tool results and clears message arguments", async () => {
		const tools = [
			"memory",
			"memory_search",
			"save_memory",
			"Agent",
			"subagent",
			"get_subagent_result",
			"resume_subagent",
			"steer_subagent",
			"list_agents",
			"message_agent",
			"read_session",
			"list_past_sessions",
			"watch_session",
		]
		const entries = [
			...tools.map((toolName) =>
				message(`result-${toolName}`, "toolResult", {
					toolName,
					toolCallId: `call-${toolName}`,
					content: `private result from ${toolName}`,
				}),
			),
			message("calls", "assistant", {
				content: [
					{ type: "toolCall", id: "memory-call", name: "memory", arguments: { query: "private" } },
					{
						type: "toolCall",
						id: "message-call",
						name: "message_agent",
						arguments: { to: "alice", message: "private" },
					},
					{ type: "toolCall", id: "read-call", name: "read", arguments: { path: "kept.ts" } },
				],
			}),
		]
		const result = await build(entries)
		const parsed = lines(result.text)
		for (const [index, toolName] of tools.entries()) {
			expect(parsed[index + 1].message.content).toEqual([
				{ type: "text", text: `[result of ${toolName} not included]` },
			])
			expect(result.text).not.toContain(`private result from ${toolName}`)
		}
		const calls = parsed.at(-1)?.message.content as Array<Record<string, unknown>>
		expect(calls[0]?.arguments).toEqual({})
		expect(calls[1]?.arguments).toEqual({})
		expect(calls[2]?.arguments).toEqual({ path: "kept.ts" })
		expect(result.withheld).toBe(tools.length)
	})
})

describe("conversation binary and invisible data", () => {
	it("removes image objects, every data URL, signed base64, and invisible characters before redaction", async () => {
		const png = `iVBORw0KGgo${"A".repeat(120)}`
		const result = await build([
			message("binaries", "user", {
				content: "data:image/png;base64,AA data:text/plain;base64,AA data:;base64,AA pass\u200bword: sword\u2060fish",
			}),
			message("arguments", "assistant", {
				content: [
					{
						type: "toolCall",
						id: "call",
						name: "run",
						arguments: {
							image: { data: "AAAA", mimeType: "image/png" },
							otherImage: { type: "image", data: "AAAA" },
							rawImage: png,
						},
					},
				],
			}),
		])
		expect(result.text).not.toContain("data:")
		expect(result.text).not.toContain(png)
		expect(result.text).not.toContain("swordfish")
		expect(result.text).toContain("[image removed]")
		expect(result.text).toContain("[data removed]")
		expect(result.text).toContain("[REDACTED-SECRET_FIELD]")
		expect(result.text).not.toMatch(/[\u200B-\u200D\u2060\uFEFF\u00AD\u{E0000}-\u{E007F}]/u)
	})

	it.each([
		"iVBORw0KGgo",
		"/9j/4",
		"R0lGOD",
		"UklGR",
	])("removes %s image data from code, JSON, bare strings, data URLs, and image objects", async (signature) => {
		const payload = `${"A".repeat(20)}\n${"B".repeat(20)}\\n${"C".repeat(20)}`
		const image = `${signature}${payload}`
		expect(image.length).toBeLessThan(100)
		const textShapes = [
			`const png = ${JSON.stringify(image)}`,
			JSON.stringify({ image }),
			image,
			`data:image/png;base64,${image}`,
		]
		const result = await build([
			...textShapes.map((content, index) => message(`shape-${index}`, "user", { content })),
			message("object", "assistant", {
				content: [
					{
						type: "toolCall",
						id: "call",
						name: "write",
						arguments: { image: { type: "image", data: image } },
					},
				],
			}),
		])
		expect(result.text).not.toContain(signature)
		expect(result.text).not.toContain("A".repeat(20))
		expect(result.text).not.toContain("B".repeat(20))
		expect(result.text).not.toContain("C".repeat(20))
		expect(result.text.match(/\[image removed\]/g)).toHaveLength(textShapes.length + 1)
	})

	it("removes non-base64 image data URLs through their SVG or URL boundary", async () => {
		const literal = "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'><text>MARKER</text></svg>"
		const encoded = "data:image/svg+xml,%3Csvg%3E%3Ctext%3EMARKER%3C/text%3E%3C/svg%3E"
		const result = await build([
			message("literal-svg", "user", { content: `before ${literal} after` }),
			message("encoded-svg", "user", { content: `before ${encoded} after` }),
			message("parenthesized-svg", "user", { content: `before (${encoded}) after` }),
		])
		expect(lines(result.text).map((item) => item.message?.content)).toEqual([
			undefined,
			"before [image removed] after",
			"before [image removed] after",
			"before ([image removed]) after",
		])
		expect(result.text).not.toContain("MARKER")
	})

	it("keeps the final image check as a safety net", async () => {
		await expect(
			build([message("residual", "user", { content: "prefix ;base64,abcdefghijklmnop suffix" })]),
		).rejects.toMatchObject({ reason: "image" })
		await expect(
			build([message("residual-data-url", "user")], {
				redact: async <T>(value: T): Promise<T> => {
					const candidate = value as { message?: { content?: unknown } }
					if (candidate.message?.content === "safe") {
						candidate.message.content = "data:image/svg+xml,%3Csvg%3EMARKER%3C/svg%3E"
					}
					return value
				},
			}),
		).rejects.toMatchObject({ reason: "image" })
	})
})

describe("conversation failure reasons", () => {
	const expectReason = async (preparing: Promise<unknown>, reason: ConversationFailureReason) => {
		await expect(preparing).rejects.toEqual(
			expect.objectContaining({
				name: "ConversationError",
				reason,
				message: "The conversation could not be prepared safely",
			}),
		)
	}

	it("reports an image that a redactor reintroduces", async () => {
		await expectReason(
			build([message("image", "user")], {
				redact: async <T>(value: T): Promise<T> => {
					const candidate = value as { message?: { content?: unknown } }
					if (candidate.message?.content === "safe") {
						candidate.message.content = `prefix iVBORw0KGgo${"A".repeat(80)}`
					}
					return value
				},
			}),
			"image",
		)
	})

	it("reports a surviving home directory", async () => {
		const homeDir = "C:\\Users\\alice"
		await expectReason(
			buildConversation(
				{ sessionId: `${homeDir}\\session`, cwd: "", entries: [], crashes: [] },
				{ ...deps, homeDir, userName: "", hostName: "" },
			),
			"home",
		)
	})

	it("reports a surviving user name", async () => {
		await expectReason(
			buildConversation(
				{ sessionId: "joe", cwd: "", entries: [], crashes: [] },
				{ ...deps, homeDir: "", userName: "joe", hostName: "" },
			),
			"user",
		)
	})

	it("reports the defensive final size check", async () => {
		const byteLength = Buffer.byteLength
		const spy = vi.spyOn(Buffer, "byteLength").mockImplementation((value, options) => {
			if (typeof value === "string" && value.startsWith('{"type":"session"') && value.includes("force final size"))
				return 11 * 1024 * 1024
			return byteLength(value, options)
		})
		try {
			await expectReason(build([message("size", "user", { content: "force final size" })]), "size")
		} finally {
			spy.mockRestore()
		}
	})

	it("reports a timeout", async () => {
		vi.useFakeTimers()
		try {
			const preparing = build([message("slow", "user")], { redact: () => new Promise<never>(() => {}) })
			const assertion = expectReason(preparing, "time")
			await vi.advanceTimersByTimeAsync(60_000)
			await assertion
		} finally {
			vi.useRealTimers()
		}
	})

	it("reports cancellation", async () => {
		const controller = new AbortController()
		controller.abort()
		await expectReason(build([message("cancel", "user")], { signal: controller.signal }), "cancelled")
	})

	it("reports redaction without propagating its error content", async () => {
		await expectReason(
			build([message("redact", "user")], {
				redact: async () => {
					throw new Error("sensitive redaction detail")
				},
			}),
			"redaction",
		)
	})

	it("reports other structural failures", async () => {
		let argumentsValue: Record<string, unknown> = { value: "safe" }
		for (let depth = 0; depth < 105; depth++) argumentsValue = { nested: argumentsValue }
		await expectReason(
			build([
				message("deep", "assistant", {
					content: [{ type: "toolCall", id: "call", name: "read", arguments: argumentsValue }],
				}),
			]),
			"other",
		)
	})
})

describe("conversation argument, trace, identity, and shape rules", () => {
	it("cleans every argument key recursively and removes non-hex trace values", async () => {
		const result = await build(
			[
				entry("custom_message", "custom", {
					customType: "todo-state",
					content: [
						{
							type: "toolCall",
							id: "call",
							name: "run",
							arguments: {
								ordinarySecret: {
									traceId: "not-a-trace",
									TraceId: "mixed-case",
									TRACEID: "upper-case",
									traceIds: ["a".repeat(32), "invalid"],
									nested: [{ traceids: ["b".repeat(32), "array-invalid"] }],
								},
							},
						},
					],
				}),
			],
			{
				redact: async <T>(value: T): Promise<T> => {
					const walk = (item: unknown): unknown => {
						if (typeof item === "string") return item.replaceAll("ordinarySecret", "cleanedKey")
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
		const args = lines(result.text)[1].content[0].arguments
		expect(args).toEqual({
			cleanedKey: {
				traceId: "[removed]",
				TraceId: "[removed]",
				TRACEID: "[removed]",
				traceIds: ["a".repeat(32), "[removed]"],
				nested: [{ traceids: ["b".repeat(32), "[removed]"] }],
			},
		})
	})

	it("removes short whole-word user names and path variants without changing longer words", async () => {
		const result = await build(
			[message("identity", "user", { content: "joe joey JOE /users/joe/a \\/Users\\/joe %2fusers%2fjoe buildserver" })],
			{ homeDir: "", userName: "joe", hostName: "buildserver" },
		)
		expect(result.text).not.toMatch(/\bjoe\b/i)
		expect(result.text).toContain("joey")
		expect(result.text).toContain("<host>")
		await expect(
			buildConversation(
				{ sessionId: "joe", cwd: "", entries: [], crashes: [] },
				{ ...deps, homeDir: "", userName: "joe", hostName: "" },
			),
		).rejects.toThrow("The conversation could not be prepared safely")
	})

	it("redacts a git author name and its words without changing longer words", async () => {
		const content = "Authored-by: Commit Author; commit; AUTHOR; Committer; Authoritative; admin"
		const result = await build([message("git-author", "user", { content })], {
			homeDir: "",
			userName: "",
			hostName: "",
			gitUserName: "Commit Author",
		})
		expect(result.text).not.toMatch(/\b(?:Commit Author|commit|author)\b/i)
		expect(result.text).toContain("Committer")
		expect(result.text).toContain("Authoritative")
		expect(result.text).toContain("admin")
		expect(result.text).toContain("<user>")
		await expect(
			buildConversation(
				{ sessionId: "Commit Author", cwd: "", entries: [], crashes: [] },
				{ ...deps, homeDir: "", userName: "", hostName: "", gitUserName: "Commit Author" },
			),
		).rejects.toMatchObject({ reason: "user" })
	})

	it("cuts back to whitespace before cleaning so an edge cannot hide partial content", async () => {
		const content = `${"x".repeat(99_995)} safe-tail PASSWORD = swordfish ${"y".repeat(100_100)}`
		const result = await build([message("cut", "user", { content })])
		expect(result.text).not.toContain("safe-")
		expect(result.text).not.toContain("swordfish")
		expect(result.text).toContain("characters removed")
	})

	it("gives up preparation after 60 seconds even when redaction hangs", async () => {
		vi.useFakeTimers()
		try {
			let failed = false
			const preparing = build([message("slow", "user")], { redact: () => new Promise<never>(() => {}) })
			void preparing.catch(() => {
				failed = true
			})
			await vi.advanceTimersByTimeAsync(60_000)
			expect(failed).toBe(true)
		} finally {
			vi.useRealTimers()
		}
	})

	it("copies only listed numeric usage and cache fields", async () => {
		const result = await build([
			message("usage", "assistant", {
				usage: {
					input: 1,
					output: 2,
					cacheRead: 3,
					cacheWrite: 4,
					totalTokens: 5,
					reasoning: 6,
					extra: 7,
					cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 5, extra: 6 },
				},
			}),
			entry("custom", "cache", {
				customType: "cache_summary",
				data: {
					turnIndex: 1,
					cumulative: {
						inputTokens: 1,
						outputTokens: 2,
						cacheReadTokens: 3,
						cacheWriteTokens: 4,
						costDollars: 5,
						messages: 6,
						extra: 7,
					},
				},
			}),
		])
		const parsed = lines(result.text)
		expect(parsed[1].message.usage).toEqual({
			input: 1,
			output: 2,
			cacheRead: 3,
			cacheWrite: 4,
			totalTokens: 5,
			reasoning: 6,
			cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 5 },
		})
		expect(parsed[2].data.cumulative).toEqual({
			inputTokens: 1,
			outputTokens: 2,
			cacheReadTokens: 3,
			cacheWriteTokens: 4,
			costDollars: 5,
			messages: 6,
		})
	})
})
