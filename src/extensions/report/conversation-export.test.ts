import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CURRENT_SESSION_VERSION, type SessionEntry } from "@earendil-works/pi-coding-agent"
import { afterEach, describe, expect, it } from "vitest"
import { assembleJsonlExportEntries, type ExportPipelineOptions } from "../../utils/export-post-process.js"
import { buildConversation } from "./conversation.js"

const directories: string[] = []
const identity = async <T>(value: T): Promise<T> => value
const neutralIdentity = { redact: identity, homeDir: "", userName: "", hostName: "" }

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "report-conversation-export-"))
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
		message: { role, content: "safe text", timestamp: 1_767_868_800_000, ...fields },
	})
}

function metadata(): NonNullable<ExportPipelineOptions["metadata"]> {
	return {
		os: {
			"telemetry.os": "linux",
			"telemetry.arch": "arm64",
			"telemetry.host_os": "linux",
			"telemetry.is_wsl": false,
		},
		config: {
			"config.model": "fixture/model",
			"config.provider": "fixture-provider",
			"config.search_provider": "fixture-search",
			"config.telemetry_enabled": false,
			"config.permission_mode": "default",
			"config.agents_enabled": true,
			"config.mcp_server_count": 0,
			"config.memory_enabled": true,
		},
		capturedAt: 1_700_000_000_000,
	}
}

function parsedLines(text: string): Array<Record<string, unknown>> {
	return text
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>)
}

function mapStringValues<T>(value: T, transform: (text: string) => string): T {
	if (typeof value === "string") return transform(value) as T
	if (Array.isArray(value)) return value.map((item) => mapStringValues(item, transform)) as T
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, child]) => [key, mapStringValues(child, transform)]),
		) as T
	}
	return value
}

function redactOutsideTraceValues(planted: string): <T>(value: T) => Promise<T> {
	const visit = (value: unknown, key?: string): unknown => {
		if (key !== undefined && ["traceid", "traceids"].includes(key.toLowerCase())) return value
		if (typeof value === "string") return value.replaceAll(planted, "[cleaned]")
		if (Array.isArray(value)) return value.map((item) => visit(item))
		if (value !== null && typeof value === "object") {
			return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, visit(child, childKey)]))
		}
		return value
	}
	return async <T>(value: T): Promise<T> => visit(value) as T
}

function traceValueFixture(value: string): { entries: SessionEntry[]; exportOptions: ExportPipelineOptions } {
	const directory = temporaryDirectory()
	const outputFile = join(directory, "trace-values.output")
	writeFileSync(
		outputFile,
		`${JSON.stringify({
			isSidechain: true,
			agentId: "trace-values-agent",
			type: "user",
			message: { role: "user", content: "transcript", traceId: value },
			timestamp: "2026-01-08T00:00:00.000Z",
		})}\n`,
	)
	const launchMetadata = metadata()
	Object.assign(launchMetadata.config, { traceId: value })
	return {
		entries: [
			message("result", "toolResult", {
				toolCallId: "call-id",
				toolName: "run",
				details: { traceId: value, nested: { traceIds: [value] } },
			}),
			entry("custom", "custom", {
				customType: "extension.trace",
				data: { inner: { traceId: value } },
			}),
			entry("unknown_type", "unknown", { payload: { traceID: value } }),
			entry("custom", "subagent", {
				customType: "subagents:record",
				data: { id: "trace-values-agent", type: "Explore", status: "completed", outputFile },
			}),
		],
		exportOptions: { metadata: launchMetadata, configChanges: [] },
	}
}

function keyShape(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(keyShape)
	if (value === null || typeof value !== "object") return null
	return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, keyShape(child)]))
}

function removeGenerated(value: unknown, position: "header" | "entry" | "nested" = "nested"): unknown {
	if (Array.isArray(value)) return value.map((item) => removeGenerated(item))
	if (value === null || typeof value !== "object") return value
	const source = value as Record<string, unknown>
	const result: Record<string, unknown> = {}
	for (const [key, child] of Object.entries(source)) {
		if (
			(position === "entry" && ["id", "parentId", "firstKeptEntryId", "targetId", "fromId"].includes(key)) ||
			(position === "header" && key === "timestamp") ||
			key === "toolCallId" ||
			(key === "id" && source.type === "toolCall")
		) {
			continue
		}
		result[key] = removeGenerated(child)
	}
	return result
}

function expectedExportEntries(entries: readonly SessionEntry[], options: ExportPipelineOptions) {
	let parentId: string | null = null
	const copies = entries.map((source) => {
		const copy = structuredClone(source) as unknown as Record<string, unknown>
		copy.parentId = parentId
		parentId = typeof copy.id === "string" ? copy.id : null
		return copy
	})
	const header = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: "report-session",
		timestamp: "2026-01-08T00:00:00.000Z",
		cwd: "/work",
	}
	const assembled = assembleJsonlExportEntries([header, ...copies], options)
	return JSON.parse(JSON.stringify(assembled)) as Array<Record<string, unknown>>
}

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function parityFixture(): { entries: SessionEntry[]; exportOptions: ExportPipelineOptions } {
	const directory = temporaryDirectory()
	const outputFile = join(directory, "fixture-agent.output")
	const transcript = [
		{
			isSidechain: true,
			agentId: "fixture-agent",
			type: "user",
			message: { role: "user", content: "Explore the fixture" },
			timestamp: "2026-01-08T00:00:01.000Z",
			cwd: "/work",
		},
		{
			isSidechain: true,
			agentId: "fixture-agent",
			type: "assistant",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Inspect it", signature: "provider-signature" },
					{ type: "toolCall", id: "subagent-call", name: "read", arguments: { path: "fixture.ts" } },
				],
			},
			timestamp: "2026-01-08T00:00:02.000Z",
			cwd: "/work",
		},
		{
			isSidechain: true,
			agentId: "fixture-agent",
			type: "toolResult",
			message: { role: "toolResult", toolCallId: "subagent-call", toolName: "read", content: "fixture" },
			timestamp: "2026-01-08T00:00:03.000Z",
			cwd: "/work",
		},
	]
	writeFileSync(outputFile, `${transcript.map((line) => JSON.stringify(line)).join("\n")}\n`)
	const entries = [
		message("system", "system", { content: "Structured system instructions", toolsAdded: [{ name: "read" }] }),
		message("user", "user", { content: "Run the fixture" }),
		message("assistant", "assistant", {
			content: [
				{ type: "thinking", thinking: "Use tools", signature: "assistant-signature" },
				{ type: "toolCall", id: "memory-call", name: "memory_search", arguments: { query: "fixture" } },
			],
			provider: "fixture",
			model: "model",
			usage: { input: 3, output: 4, extensionField: 5 },
		}),
		message("memory-result", "toolResult", {
			toolCallId: "memory-call",
			toolName: "memory_search",
			content: "A recalled fixture fact",
			details: { nested: "retained" },
		}),
		message("subagent-result", "toolResult", {
			toolCallId: "memory-call",
			toolName: "Agent",
			content: "A subagent result",
		}),
		entry("custom_message", "custom-message", {
			customType: "project-rule",
			content: "Previously unlisted custom content",
			display: false,
			details: { arbitrary: ["values", 3] },
		}),
		entry("custom", "custom-entry", {
			customType: "extension.private",
			data: { nested: { arbitrary: [true, { value: "kept" }] } },
		}),
		entry("unknown_type", "unknown-entry", { arbitrary: { nested: "also kept" } }),
		entry("custom", "trace-ids", {
			customType: "trace_ids",
			data: { traceIds: ["a".repeat(32)] },
		}),
		entry("custom", "subagent-record", {
			customType: "subagents:record",
			data: {
				id: "fixture-agent",
				type: "Explore",
				status: "completed",
				startedAt: 1_767_868_801_000,
				completedAt: 1_767_868_803_000,
				outputFile,
				sessionFile: join(directory, "agent-session.jsonl"),
			},
		}),
	]
	return {
		entries,
		exportOptions: {
			systemPrompt: "The effective fixture system prompt",
			metadata: metadata(),
			configChanges: [{ key: "theme", value: "dark", timestamp: 1_700_000_000_100 }],
		},
	}
}

function transcriptEntry(lineTexts: readonly string[]): SessionEntry {
	const directory = temporaryDirectory()
	const outputFile = join(directory, "line-cleaning-agent.output")
	const transcript = lineTexts.map((text, index) => ({
		isSidechain: true,
		agentId: "line-cleaning-agent",
		type: "user",
		message: { role: "user", content: text },
		timestamp: new Date(Date.parse("2026-01-08T00:00:00.000Z") + index).toISOString(),
	}))
	writeFileSync(outputFile, `${transcript.map((line) => JSON.stringify(line)).join("\n")}\n`)
	return entry("custom", "line-cleaning-subagent", {
		customType: "subagents:record",
		data: { id: "line-cleaning-agent", type: "Explore", status: "completed", outputFile },
	})
}

function transcriptLineTexts(): string[] {
	return Array.from({ length: 40 }, (_, index) => ["transcript", "line", String(index), "text"].join("-"))
}

function recordedValue(value: unknown): string {
	return JSON.stringify(value) ?? String(value)
}

describe("buildConversation — export parity", () => {
	it("matches every entry and field produced by the shared pre-redaction export assembly", async () => {
		const { entries, exportOptions } = parityFixture()
		const expected = expectedExportEntries(entries, exportOptions)
		const result = await buildConversation(
			{
				sessionId: "report-session",
				cwd: "/work",
				entries,
				crashes: [],
				exportOptions,
			},
			neutralIdentity,
		)
		const actual = parsedLines(result.text).filter(
			(line) => line.customType !== "kimchi_report_crashes" && line.customType !== "kimchi_report_cut",
		)

		expect(actual).toHaveLength(expected.length)
		expect(result.entries).toBe(expected.length - 1)
		expect(result.leftOut).toBe(0)
		expect(actual.map((line, index) => removeGenerated(line, index === 0 ? "header" : "entry"))).toEqual(
			expected.map((line, index) => removeGenerated(line, index === 0 ? "header" : "entry")),
		)
		const assistant = actual.find(
			(line) => line.type === "message" && (line.message as { role?: string }).role === "assistant",
		)
		expect(assistant?.traceIds).toEqual(["a".repeat(32)])
		const subagent = actual.find((line) => line.customType === "subagents:record")
		expect((subagent?.data as { transcript?: unknown[] }).transcript).toHaveLength(3)
		expect((subagent?.data as { outputFile?: unknown }).outputFile).toBeUndefined()
		expect(result.hasSystemPrompt).toBe(true)
		expect(result.subagentTranscripts).toBe(1)
	})

	it("does not span two transcript lines in any redaction call", async () => {
		const lineTexts = transcriptLineTexts()
		const recorded: string[] = []
		const redact = async <T>(value: T): Promise<T> => {
			recorded.push(recordedValue(value))
			return value
		}

		await buildConversation(
			{
				sessionId: "report-session",
				cwd: "/work",
				entries: [transcriptEntry(lineTexts)],
				crashes: [],
				exportOptions: { configChanges: [] },
			},
			{ ...neutralIdentity, redact },
		)

		const spanningCall = recorded.find((value) => lineTexts.filter((text) => value.includes(text)).length > 1)
		expect(spanningCall).toBeUndefined()
	})

	it("cancels in the middle of a transcript before cleaning its last line", async () => {
		const lineTexts = transcriptLineTexts()
		const controller = new AbortController()
		const recorded: string[] = []
		const redact = async <T>(value: T): Promise<T> => {
			const serialized = recordedValue(value)
			recorded.push(serialized)
			if (serialized.includes(lineTexts[2] as string)) controller.abort()
			return value
		}

		await expect(
			buildConversation(
				{
					sessionId: "report-session",
					cwd: "/work",
					entries: [transcriptEntry(lineTexts)],
					crashes: [],
					exportOptions: { configChanges: [] },
				},
				{ ...neutralIdentity, redact, signal: controller.signal },
			),
		).rejects.toMatchObject({ name: "ConversationError", reason: "cancelled" })
		expect(recorded.some((value) => value.includes(lineTexts[lineTexts.length - 1] as string))).toBe(false)
	})

	it("cleans secrets and personal data throughout the header, metadata, custom records, memory results, and transcripts", async () => {
		const directory = temporaryDirectory()
		const secret = ["hunter", "2"].join("")
		const planted = `password=${secret} at /Users/alice/project by alice`
		const outputFile = join(directory, "cleaning-agent.output")
		writeFileSync(
			outputFile,
			`${JSON.stringify({
				isSidechain: true,
				agentId: "cleaning-agent",
				type: "user",
				message: {
					role: "user",
					content: [
						{ type: "text", text: planted },
						{ type: "image", data: "raw-subagent-image", mimeType: "image/png" },
					],
				},
				timestamp: "2026-01-08T00:00:00.000Z",
				cwd: "/work",
			})}\n`,
		)
		const options = metadata()
		options.config["config.model"] = planted
		const entries = [
			message("memory", "toolResult", { toolName: "memory", toolCallId: "memory-call", content: planted }),
			entry("custom_message", "custom-message", { customType: "project-rule", content: planted, display: false }),
			entry("custom", "custom-entry", {
				customType: "extension.private",
				data: { deeply: { nested: [planted] } },
			}),
			entry("custom", "subagent", {
				customType: "subagents:record",
				data: { id: "cleaning-agent", type: "Explore", status: "completed", outputFile },
			}),
		]

		const result = await buildConversation(
			{
				sessionId: "report-session",
				cwd: "/work",
				entries,
				crashes: [],
				exportOptions: { systemPrompt: planted, metadata: options, configChanges: [] },
			},
			{ redact: identity, homeDir: "/Users/alice", userName: "alice", hostName: "" },
		)

		for (const value of [secret, "/Users/alice", "alice", "raw-subagent-image"]) {
			expect(result.text).not.toContain(value)
		}
		expect(result.text).toContain("~/project")
		expect(result.text).toContain("<user>")
		const subagent = parsedLines(result.text).find((line) => line.customType === "subagents:record")
		const data = subagent?.data as { transcript: Array<{ message: { content: unknown[] } }> }
		expect(data.transcript[0]?.message.content[1]).toEqual({ type: "text", text: "[image removed]" })
		expect(result.hasSystemPrompt).toBe(true)
		expect(result.subagentTranscripts).toBe(1)
	})

	it("leaves the live session entries unchanged, including subagent output paths", async () => {
		const directory = temporaryDirectory()
		const outputFile = join(directory, "unchanged-agent.output")
		writeFileSync(
			outputFile,
			`${JSON.stringify({
				isSidechain: true,
				agentId: "unchanged-agent",
				type: "user",
				message: { role: "user", content: "transcript" },
				timestamp: "2026-01-08T00:00:00.000Z",
				cwd: "/work",
			})}\n`,
		)
		const entries = [
			message("assistant", "assistant", {
				content: [{ type: "toolCall", id: "original-call", name: "read", arguments: { path: "a.ts" } }],
			}),
			entry("custom", "subagent", {
				customType: "subagents:record",
				data: { id: "unchanged-agent", type: "Explore", status: "completed", outputFile },
			}),
		]
		const snapshot = structuredClone(entries)

		await buildConversation(
			{ sessionId: "report-session", cwd: "/work", entries, crashes: [], exportOptions: { configChanges: [] } },
			neutralIdentity,
		)

		expect(entries).toEqual(snapshot)
		expect((entries[1] as unknown as { data: { outputFile: string } }).data.outputFile).toBe(outputFile)
	})

	it("counts only unrepresentable entries and context edits whose targets are gone", async () => {
		const entries = [
			42,
			{ id: "no-type", parentId: null },
			entry("context_edit", "missing-target-id", { replacement: null }),
			entry("context_edit", "unresolved-target", { targetId: "gone", replacement: null }),
			message("kept", "user"),
		] as unknown as SessionEntry[]

		const result = await buildConversation(
			{ sessionId: "report-session", cwd: "/work", entries, crashes: [], exportOptions: { configChanges: [] } },
			neutralIdentity,
		)

		expect(result.leftOut).toBe(4)
		expect(result.entries).toBe(1)
	})

	it("does not restore cleaned roles, custom types, or entry types outside their safe positions", async () => {
		const planted = ["planted", "sensitive", "value"].join("-")
		const redact = async <T>(value: T): Promise<T> =>
			mapStringValues(value, (text) => text.replaceAll(planted, "[cleaned]"))
		const entries = [
			message("call", "assistant", {
				content: [
					{
						type: "toolCall",
						id: "call-id",
						name: "run",
						arguments: { role: planted, ordinary: "argument value" },
					},
				],
			}),
			message("result", "toolResult", {
				toolCallId: "call-id",
				toolName: "run",
				details: { role: planted },
			}),
			entry("custom", "custom", {
				customType: `${planted} invalid`,
				data: { role: planted },
			}),
			entry(`${planted} invalid`, "unknown", { value: "unknown entry" }),
		]

		const result = await buildConversation(
			{ sessionId: "s", cwd: "/work", entries, crashes: [], exportOptions: { configChanges: [] } },
			{ ...neutralIdentity, redact },
		)

		expect(result.text).not.toContain(planted)
		expect(result.text).toContain("[cleaned]")
	})

	it("preserves entry and subagent message roles and identifier-shaped types under all-string redaction", async () => {
		const directory = temporaryDirectory()
		const outputFile = join(directory, "roles.output")
		const roles = ["user", "assistant", "toolResult"]
		const transcript = roles.map((role, index) => ({
			isSidechain: true,
			agentId: "roles-agent",
			type: role,
			message: { role, content: `content ${index}` },
			timestamp: `2026-01-08T00:00:0${index}.000Z`,
		}))
		writeFileSync(outputFile, `${transcript.map((line) => JSON.stringify(line)).join("\n")}\n`)
		const entries = [
			...roles.map((role, index) => message(`message-${index}`, role)),
			entry("custom", "custom", { customType: "extension.valid-type", data: { value: "custom" } }),
			entry("vendor_event", "unknown", { value: "unknown" }),
			entry("custom", "subagent", {
				customType: "subagents:record",
				data: { id: "roles-agent", type: "Explore", status: "completed", outputFile },
			}),
		]
		const redact = async <T>(value: T): Promise<T> => {
			// Direct strings are keys supplied by the key cleaner; object string values all change.
			if (typeof value === "string") return value
			return mapStringValues(value, () => "[changed]")
		}

		const result = await buildConversation(
			{ sessionId: "s", cwd: "/work", entries, crashes: [], exportOptions: { configChanges: [] } },
			{ ...neutralIdentity, redact },
		)
		const lines = parsedLines(result.text)

		expect(
			lines.filter((line) => line.type === "message").map((line) => (line.message as { role: string }).role),
		).toEqual(roles)
		expect(lines.find((line) => line.customType === "extension.valid-type")?.type).toBe("custom")
		expect(lines.some((line) => line.type === "vendor_event")).toBe(true)
		const subagent = lines.find((line) => line.customType === "subagents:record")
		const data = subagent?.data as { transcript: Array<{ message: { role: string } }> }
		expect(data.transcript.map((line) => line.message.role)).toEqual(roles)
	})

	it("cleans planted object keys in details, custom data, unknown entries, and header metadata", async () => {
		const planted = ["planted", "object", "key"].join("-")
		const redact = async <T>(value: T): Promise<T> =>
			mapStringValues(value, (text) => text.replaceAll(planted, "cleaned-key"))
		const baseMetadata = metadata()
		const launchMetadata = {
			...baseMetadata,
			config: { ...baseMetadata.config, [planted]: "header value" },
		}
		const entries = [
			message("result", "toolResult", {
				toolCallId: "call-id",
				toolName: "run",
				details: { [planted]: "details value" },
			}),
			entry("custom", "custom", {
				customType: "extension.data",
				data: { outer: { inner: { [planted]: "custom value" } } },
			}),
			entry("custom_message", "custom-message", {
				customType: "extension.message",
				content: "content",
				display: false,
				details: { [planted]: "message value" },
			}),
			entry("unknown_type", "unknown", { [planted]: "unknown value" }),
		]

		const result = await buildConversation(
			{
				sessionId: "s",
				cwd: "/work",
				entries,
				crashes: [],
				exportOptions: { metadata: launchMetadata, configChanges: [] },
			},
			{ ...neutralIdentity, redact },
		)

		expect(result.text).not.toContain(planted)
		for (const value of ["details value", "custom value", "message value", "unknown value", "header value"]) {
			expect(result.text).toContain(value)
		}
		expect(result.text).toContain("cleaned-key")
	})

	it("keeps both colliding cleaned keys with a numeric suffix on the second", async () => {
		const first = ["duplicate", "one"].join("-")
		const second = ["duplicate", "two"].join("-")
		const redact = async <T>(value: T): Promise<T> =>
			mapStringValues(value, (text) => text.replaceAll(first, "duplicate").replaceAll(second, "duplicate"))
		const result = await buildConversation(
			{
				sessionId: "s",
				cwd: "/work",
				entries: [
					entry("custom", "custom", {
						customType: "extension.data",
						data: { [first]: "first value", [second]: "second value" },
					}),
				],
				crashes: [],
				exportOptions: { configChanges: [] },
			},
			{ ...neutralIdentity, redact },
		)

		const custom = parsedLines(result.text).find((line) => line.customType === "extension.data")
		expect(custom?.data).toEqual({ duplicate: "first value", "duplicate (2)": "second value" })
	})

	it("redacts string values under secret-like keys throughout the conversation with the real redaction", async () => {
		const keys = ["dbPassword", "authToken", "accessKey", "passphrase", "private_key", "credentials"]
		const planted: string[] = []
		let serial = 0
		const secretFields = (): Record<string, string> =>
			Object.fromEntries(
				keys.map((key) => {
					const value = ["v", (serial++).toString(36).padStart(7, "0")].join("")
					planted.push(value)
					return [key, value]
				}),
			)
		const directory = temporaryDirectory()
		const outputFile = join(directory, "secret-fields.output")
		const transcript = [
			{
				isSidechain: true,
				agentId: "secret-fields-agent",
				type: "assistant",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "secret-fields-call", name: "run", arguments: secretFields() }],
				},
				timestamp: "2026-01-08T00:00:00.000Z",
			},
		]
		writeFileSync(outputFile, `${transcript.map((line) => JSON.stringify(line)).join("\n")}\n`)
		const launchMetadata = metadata()
		Object.assign(launchMetadata.config, secretFields())
		const entries = [
			message("secret-call", "assistant", {
				content: [{ type: "toolCall", id: "secret-call-id", name: "run", arguments: secretFields() }],
			}),
			message("secret-result", "toolResult", {
				toolCallId: "secret-call-id",
				toolName: "run",
				details: secretFields(),
			}),
			entry("custom", "secret-custom", {
				customType: "extension.secrets",
				data: { outer: { inner: secretFields() } },
			}),
			entry("custom", "secret-subagent", {
				customType: "subagents:record",
				data: { id: "secret-fields-agent", type: "Explore", status: "completed", outputFile },
			}),
		]

		const result = await buildConversation(
			{
				sessionId: "s",
				cwd: "/work",
				entries,
				crashes: [],
				exportOptions: { metadata: launchMetadata, configChanges: [] },
			},
			{ homeDir: "", userName: "", hostName: "" },
		)
		const lines = parsedLines(result.text)
		const expected = Object.fromEntries(keys.map((key) => [key, "[REDACTED-SECRET_FIELD]"]))
		const assistant = lines.find(
			(line) => line.type === "message" && (line.message as { role?: string }).role === "assistant",
		)
		const resultEntry = lines.find(
			(line) => line.type === "message" && (line.message as { role?: string }).role === "toolResult",
		)
		const custom = lines.find((line) => line.customType === "extension.secrets")
		const subagent = lines.find((line) => line.customType === "subagents:record")
		const toolCall = (assistant?.message as { content: Array<{ arguments: unknown }> }).content[0]
		const transcriptCall = (
			subagent?.data as { transcript: Array<{ message: { content: Array<{ arguments: unknown }> } }> }
		).transcript[0]?.message.content[0]

		expect(planted.every((value) => value.length === 8 && /^[A-Za-z0-9]+$/.test(value))).toBe(true)
		for (const value of planted) expect(result.text).not.toContain(value)
		expect(toolCall?.arguments).toEqual(expected)
		expect((resultEntry?.message as { details: unknown }).details).toEqual(expected)
		expect(custom?.data).toEqual({ outer: { inner: expected } })
		expect(transcriptCall?.arguments).toEqual(expected)
		expect(Object.fromEntries(keys.map((key) => [key, lines[0]?.[key]]))).toEqual(expected)
		expect(result.redactions).toBeGreaterThanOrEqual(30)
	})

	it("redacts every string in an array under a secret-like key with the real redaction", async () => {
		const first = ["array", "001"].join("")
		const second = ["array", "002"].join("")
		const result = await buildConversation(
			{
				sessionId: "s",
				cwd: "/work",
				entries: [
					entry("custom", "secret-array", {
						customType: "extension.secret_array",
						data: { tokens: [first, second], totalTokens: 1234 },
					}),
				],
				crashes: [],
				exportOptions: { configChanges: [] },
			},
			{ homeDir: "", userName: "", hostName: "" },
		)
		const custom = parsedLines(result.text).find((line) => line.customType === "extension.secret_array")

		expect(first).toHaveLength(8)
		expect(second).toHaveLength(8)
		expect(result.text).not.toContain(first)
		expect(result.text).not.toContain(second)
		expect(custom?.data).toEqual({
			tokens: ["[REDACTED-SECRET_FIELD]", "[REDACTED-SECRET_FIELD]"],
			totalTokens: 1234,
		})
		expect(result.redactions).toBeGreaterThanOrEqual(2)
	})

	it("keeps empty strings under secret-like keys with the real redaction", async () => {
		const planted = ["array", "003"].join("")
		const result = await buildConversation(
			{
				sessionId: "s",
				cwd: "/work",
				entries: [
					entry("custom", "secret-empty", {
						customType: "extension.secret_empty",
						data: { authToken: "", tokens: ["", planted] },
					}),
				],
				crashes: [],
				exportOptions: { configChanges: [] },
			},
			{ homeDir: "", userName: "", hostName: "" },
		)
		const custom = parsedLines(result.text).find((line) => line.customType === "extension.secret_empty")

		expect(result.text).not.toContain(planted)
		expect(custom?.data).toEqual({ authToken: "", tokens: ["", "[REDACTED-SECRET_FIELD]"] })
		expect(result.redactions).toBe(1)
	})

	it("keeps numbers and nested objects under secret-like keys with the real redaction", async () => {
		const result = await buildConversation(
			{
				sessionId: "s",
				cwd: "/work",
				entries: [
					entry("custom", "secret-structure", {
						customType: "extension.secret_structure",
						data: { totalTokens: 1234, credentials: { retries: 2, enabled: true, region: "safe-region" } },
					}),
				],
				crashes: [],
				exportOptions: { configChanges: [] },
			},
			{ homeDir: "", userName: "", hostName: "" },
		)
		const custom = parsedLines(result.text).find((line) => line.customType === "extension.secret_structure")

		expect(custom?.data).toEqual({
			totalTokens: 1234,
			credentials: { retries: 2, enabled: true, region: "safe-region" },
		})
	})

	it("keeps configuration-change key and value fields unchanged with the real redaction", async () => {
		const result = await buildConversation(
			{
				sessionId: "s",
				cwd: "/work",
				entries: [],
				crashes: [],
				exportOptions: { configChanges: [{ key: "theme", value: "dark", timestamp: 1_700_000_000_100 }] },
			},
			{ homeDir: "", userName: "", hostName: "" },
		)
		const configuration = parsedLines(result.text).find(
			(line) => (line.data as { key?: string } | undefined)?.key === "theme",
		)

		expect(configuration?.data).toMatchObject({ key: "theme", value: "dark" })
	})

	it("renames no ordinary field name with the real redaction across the parity fixture", async () => {
		const { entries, exportOptions } = parityFixture()
		const expected = expectedExportEntries(entries, exportOptions)
		const result = await buildConversation(
			{ sessionId: "report-session", cwd: "/work", entries, crashes: [], exportOptions },
			{ homeDir: "", userName: "", hostName: "" },
		)
		const actual = parsedLines(result.text).filter(
			(line) => line.customType !== "kimchi_report_crashes" && line.customType !== "kimchi_report_cut",
		)

		expect(keyShape(actual)).toEqual(keyShape(expected))
	})

	it("redacts each distinct key once across a 200-entry conversation", async () => {
		let calls = 0
		const keyCalls: string[] = []
		const redact = async <T>(value: T): Promise<T> => {
			calls++
			if (typeof value === "string") {
				keyCalls.push(value)
				return value
			}
			return mapStringValues(value, (text) => text)
		}
		const entries = Array.from({ length: 200 }, (_, index) =>
			message(`message-${index}`, "user", { content: `value ${index}` }),
		)

		await buildConversation(
			{ sessionId: "s", cwd: "/work", entries, crashes: [], exportOptions: { configChanges: [] } },
			{ ...neutralIdentity, redact },
		)

		expect(keyCalls).toContain("content")
		expect(keyCalls).toHaveLength(new Set(keyCalls).size)
		expect(calls).toBeLessThanOrEqual(201 + new Set(keyCalls).size)
	})

	it("replaces invalid trace values at every depth in details, entry data, unknown entries, transcripts, and the header", async () => {
		const planted = ["trace", "sensitive", "value"].join("-")
		const { entries, exportOptions } = traceValueFixture(planted)

		const result = await buildConversation(
			{ sessionId: "s", cwd: "/work", entries, crashes: [], exportOptions },
			{ ...neutralIdentity, redact: redactOutsideTraceValues(planted) },
		)
		const lines = parsedLines(result.text)
		const header = lines[0]
		const resultEntry = lines.find(
			(line) => line.type === "message" && (line.message as { role?: string }).role === "toolResult",
		)
		const custom = lines.find((line) => line.customType === "extension.trace")
		const unknown = lines.find((line) => line.type === "unknown_type")
		const subagent = lines.find((line) => line.customType === "subagents:record")

		expect(result.text).not.toContain(planted)
		expect(header?.traceId).toBe("[removed]")
		expect(resultEntry?.message).toMatchObject({
			details: { traceId: "[removed]", nested: { traceIds: ["[removed]"] } },
		})
		expect(custom?.data).toEqual({ inner: { traceId: "[removed]" } })
		expect(unknown?.payload).toEqual({ traceID: "[removed]" })
		const transcript = (subagent?.data as { transcript?: Array<{ message?: { traceId?: unknown } }> }).transcript
		expect(transcript?.[0]?.message?.traceId).toBe("[removed]")
	})

	it("keeps valid 32-hexadecimal trace values at every depth", async () => {
		const valid = "a1".repeat(16)
		const { entries, exportOptions } = traceValueFixture(valid)

		const result = await buildConversation(
			{ sessionId: "s", cwd: "/work", entries, crashes: [], exportOptions },
			{ ...neutralIdentity, redact: redactOutsideTraceValues(["unused", "planted"].join("-")) },
		)
		const lines = parsedLines(result.text)
		const resultEntry = lines.find(
			(line) => line.type === "message" && (line.message as { role?: string }).role === "toolResult",
		)
		const custom = lines.find((line) => line.customType === "extension.trace")
		const unknown = lines.find((line) => line.type === "unknown_type")
		const subagent = lines.find((line) => line.customType === "subagents:record")

		expect(lines[0]?.traceId).toBe(valid)
		expect(resultEntry?.message).toMatchObject({ details: { traceId: valid, nested: { traceIds: [valid] } } })
		expect(custom?.data).toEqual({ inner: { traceId: valid } })
		expect(unknown?.payload).toEqual({ traceID: valid })
		const transcript = (subagent?.data as { transcript?: Array<{ message?: { traceId?: unknown } }> }).transcript
		expect(transcript?.[0]?.message?.traceId).toBe(valid)
	})

	it("replaces invalid top-level transcript trace values and preserves valid ones", async () => {
		const invalid = ["invalid", "trace"].join("-")
		const valid = "a1".repeat(16)
		const directory = temporaryDirectory()
		const outputFile = join(directory, "top-level-trace-values.output")
		const transcript = [invalid, valid].map((value, index) => ({
			isSidechain: true,
			agentId: "top-level-trace-values-agent",
			type: "user",
			message: { role: "user", content: `transcript ${index}` },
			timestamp: `2026-01-08T00:00:0${index}.000Z`,
			traceId: value,
			traceIds: [value],
		}))
		writeFileSync(outputFile, `${transcript.map((line) => JSON.stringify(line)).join("\n")}\n`)
		const entries = [
			entry("custom", "top-level-trace-values-subagent", {
				customType: "subagents:record",
				data: { id: "top-level-trace-values-agent", type: "Explore", status: "completed", outputFile },
			}),
		]

		const result = await buildConversation(
			{ sessionId: "s", cwd: "/work", entries, crashes: [], exportOptions: { configChanges: [] } },
			neutralIdentity,
		)
		const subagent = parsedLines(result.text).find((line) => line.customType === "subagents:record")
		const cleanedTranscript = (subagent?.data as { transcript?: Array<Record<string, unknown>> }).transcript

		expect(cleanedTranscript?.[0]).toMatchObject({ traceId: "[removed]", traceIds: ["[removed]"] })
		expect(cleanedTranscript?.[1]).toMatchObject({ traceId: valid, traceIds: [valid] })
	})

	it("does not restore non-string compaction, branch, or context references after cleaning", async () => {
		const planted = ["reference", "sensitive", "value"].join("-")
		const entries = [
			entry("custom", "first-reference", {
				customType: "extension.first",
				firstKeptEntryId: { value: planted },
			}),
			entry("custom", "from-reference", {
				customType: "extension.from",
				fromId: { value: planted },
			}),
			entry("context_edit", "target-reference", {
				targetId: { value: planted },
				replacement: null,
			}),
		]

		const result = await buildConversation(
			{ sessionId: "s", cwd: "/work", entries, crashes: [], exportOptions: { configChanges: [] } },
			{ ...neutralIdentity, redact: redactOutsideTraceValues(planted) },
		)
		const lines = parsedLines(result.text)

		expect(result.text).not.toContain(planted)
		expect(lines.some((line) => line.type === "context_edit")).toBe(false)
	})
})
