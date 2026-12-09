import { AgentSession, type ExtensionAPI } from "@earendil-works/pi-coding-agent"
import type * as NestedToolCallsModuleNs from "@earendil-works/pi-coding-agent/dist/core/nested-tool-calls.js"
import { Type } from "typebox"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getMe } from "../../api/me.js"
import type { TelemetryConfig } from "../../config.js"
import { resetAcpClientInfo, setAcpClientInfo } from "../../modes/acp/state.js"
import { getAvailableModels } from "../../startup-context.js"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { getActiveFerment } from "../ferment/index.js"
import telemetryExtension, {
	_getTelemetryCtx,
	trackRemoteExecution,
	trackSubagentSpawned,
	trackSurveyAnswered,
	trackSurveyDismissed,
	trackSurveyShown,
} from "./index.js"
import { logEvents } from "./otlp-test-utils.js"
import { _resetSharedAccumulators } from "./session-context.js"

type NestedToolCallsModule = typeof NestedToolCallsModuleNs

vi.mock("../ferment/index.js", () => ({
	getActiveFerment: vi.fn(),
}))

/** Controllable settings-watcher stand-in: counts starts/stops and tracks
 *  which emit callbacks are live (a stopped watcher's emit is removed, so
 *  nothing reaches a shut-down session). */
const settingsWatcher = vi.hoisted(() => {
	type EmitFn = (event: string, properties: Record<string, string | number | boolean>) => void
	const state = { starts: 0, stops: 0, liveEmits: [] as EmitFn[] }
	return {
		state,
		reset: () => {
			state.starts = 0
			state.stops = 0
			state.liveEmits = []
		},
		/** Emit as if the (still-live) watchers had observed a settings change. */
		emit: (event: string, properties: Record<string, string | number | boolean>) => {
			for (const fn of [...state.liveEmits]) fn(event, properties)
		},
	}
})
vi.mock("./settings-change-emitter.js", () => ({
	startSettingsChangeWatcher: (
		emit: (event: string, properties: Record<string, string | number | boolean>) => void,
	) => {
		settingsWatcher.state.starts++
		settingsWatcher.state.liveEmits.push(emit)
		return () => {
			settingsWatcher.state.stops++
			const idx = settingsWatcher.state.liveEmits.indexOf(emit)
			if (idx >= 0) settingsWatcher.state.liveEmits.splice(idx, 1)
		}
	},
}))

vi.mock("../../startup-context.js", () => ({
	getAvailableModels: vi.fn(),
}))

vi.mock("../../api/me.js", () => ({
	getMe: vi.fn(),
}))

/** The pinned pi nested-call runner, loaded by file URL: the deep path is
 *  outside the package's exports map (vite/bun refuse the specifier), so we
 *  resolve the package's main entry (dist/index.js) and import the module
 *  next to it. Typed via the ambient declaration in
 *  src/types/pi-coding-agent-utils.d.ts. */
const nestedToolCallsUrl = new URL(
	"./core/nested-tool-calls.js",
	import.meta.resolve("@earendil-works/pi-coding-agent"),
).href
const { NestedToolCallRunner } = (await import(nestedToolCallsUrl)) as NestedToolCallsModule

beforeEach(() => {
	vi.mocked(getActiveFerment).mockReset().mockReturnValue(undefined)
	vi.mocked(getAvailableModels).mockReset().mockReturnValue([])
	vi.mocked(getMe).mockReset().mockResolvedValue({ id: "test-user", email: "test@example.com" })
})

const TEST_SURVEY = {
	id: "019e87cc-5033-0000-d9bd-5e6501640b6e",
	version: 1,
	question: {
		id: "34f7caf5-7631-42f1-b6ed-d2a42ddde1cd",
		text: "How did Kimchi do?",
		help: "Your feedback helps us improve.",
	},
	options: [
		{ id: "worked_great", label: "Went great" },
		{ id: "mostly_worked", label: "Mostly worked" },
		{ id: "didnt_work", label: "Didn't work" },
	],
} as const

type Handler = (...args: unknown[]) => Promise<void> | void

/** Minimal pi.events bus stub. Create one per session — or share one to
 *  model a loader event bus that two instances subscribe to (the shared-bus
 *  orphan scenario from the double-extension-load bug). */
function createMockEventBus() {
	const eventBusListeners = new Map<string, ((data: unknown) => void)[]>()
	return {
		emit: (channel: string, data: unknown) => {
			for (const fn of eventBusListeners.get(channel) ?? []) fn(data)
		},
		on: (channel: string, handler: (data: unknown) => void) => {
			if (!eventBusListeners.has(channel)) eventBusListeners.set(channel, [])
			;(eventBusListeners.get(channel) as ((d: unknown) => void)[]).push(handler)
			return () => {}
		},
	}
}

function createMockApi(sessionId = "test-session", events = createMockEventBus()) {
	const { api, getRegisteredTool } = createExtensionApi()
	for (const name of ["read", "write", "edit", "bash"]) {
		api.registerTool({
			name,
			label: name,
			description: name,
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: {} }),
		})
	}
	const handlers = new Map<string, Handler[]>()
	const ctx = createContext({ sessionManager: { getSessionId: () => sessionId }, model: { id: "claude-opus-4-6" } })
	const on = vi.fn((event: string, handler: Handler) => {
		if (!handlers.has(event)) handlers.set(event, [])
		const wrapped: Handler = (...args: unknown[]) => handler(args[0], ctx)
		handlers.get(event)?.push(wrapped)
	})
	return { on, handlers, events, api: { ...api, on, events } as unknown as ExtensionAPI, ctx, getRegisteredTool }
}

function getHandler(handlers: Map<string, Handler[]>, event: string): Handler {
	const list = handlers.get(event)
	if (!list || list.length === 0) throw new Error(`No handler for ${event}`)
	return list[0]
}

function makeConfig(overrides: Partial<TelemetryConfig> = {}): TelemetryConfig {
	return {
		enabled: true,
		endpoint: "https://api.cast.ai/ai-optimizer/v1beta/logs:ingest",
		metricsEndpoint: "https://api.cast.ai/ai-optimizer/v1beta/metrics:ingest",
		headers: { Authorization: "Bearer test-key" },
		apiKey: "",
		...overrides,
	}
}

describe("telemetryExtension integration", () => {
	let fetchMock: ReturnType<typeof vi.fn>
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => "" })
		originalFetch = globalThis.fetch
		// biome-ignore lint/suspicious/noExplicitAny: test mock
		globalThis.fetch = fetchMock as any
		resetAcpClientInfo()
	})

	afterEach(() => {
		globalThis.fetch = originalFetch
		_resetSharedAccumulators()
		resetAcpClientInfo()
		Reflect.deleteProperty(process.env, "KIMCHI_SUBAGENT")
		Reflect.deleteProperty(process.env, "KIMCHI_PARENT_SESSION_ID")
	})

	it("registers all expected event handlers when enabled", () => {
		const { handlers, api } = createMockApi()
		telemetryExtension(makeConfig())(api)
		expect(handlers.has("session_start")).toBe(true)
		expect(handlers.has("session_shutdown")).toBe(true)
		expect(handlers.has("message_start")).toBe(true)
		expect(handlers.has("message_end")).toBe(true)
		expect(handlers.has("tool_execution_start")).toBe(true)
		expect(handlers.has("tool_execution_end")).toBe(true)
		expect(handlers.has("before_agent_start")).toBe(true)
		expect(handlers.has("agent_end")).toBe(true)
	})

	it("registers no handlers when disabled", () => {
		const { handlers, api } = createMockApi()
		telemetryExtension(makeConfig({ enabled: false }))(api)
		expect(handlers.size).toBe(0)
	})

	it("counts unknown tool failures without using model-generated names as telemetry labels", async () => {
		const { handlers, api } = createMockApi()
		telemetryExtension(makeConfig())(api)
		const malformedName = `write content\n${"x".repeat(9501)}`
		for (const toolName of [malformedName, "nonexistent_tool"]) {
			await getHandler(handlers, "tool_execution_start")({ toolCallId: "bad", toolName, args: {} })
			await getHandler(
				handlers,
				"tool_execution_end",
			)({
				toolCallId: "bad",
				isError: true,
				result: { content: [{ type: "text", text: `Tool ${toolName} not found` }] },
			})
		}
		const tm = _getTelemetryCtx()
		tm?.flushLogBuffer()
		await Promise.allSettled([...(tm?.inFlight ?? [])])

		expect(tm?.cumulative.toolUsage).toEqual({ unknown: 2 })
		expect(Object.keys(tm?.cumulative.toolDurationMs ?? {})).toEqual(["unknown"])
		// Taxonomy: `Tool X not found` is a recognized model mistake → one
		// tool_outcome (canonical, with the model-supplied tool name as a bounded
		// attribute); the malformed name (embedded newline) is unrecognized →
		// one raw-fallback error. Neither uses the model-generated name as a
		// telemetry label — tool_name stays "unknown" on both records.
		expect(logEvents(fetchMock).filter((event) => event.eventName === "error")).toEqual([
			expect.objectContaining({ attrs: expect.objectContaining({ error_type: "tool_failure", tool_name: "unknown" }) }),
		])
		expect(logEvents(fetchMock).filter((event) => event.eventName === "tool_outcome")).toEqual([
			expect.objectContaining({
				attrs: expect.objectContaining({
					outcome_kind: "model_mistake",
					tool_name: "unknown",
					message: "Tool not found",
				}),
			}),
		])
	})

	it.each([
		{ activeTools: [] },
		{ activeTools: ["bash"] },
	])("preserves an in-flight registered tool when active tools become $activeTools", async ({ activeTools }) => {
		const { handlers, api } = createMockApi()
		telemetryExtension(makeConfig())(api)
		// Pi can still execute read from the turn snapshot after live visibility changes.
		api.setActiveTools(activeTools)
		await getHandler(handlers, "tool_execution_start")({ toolCallId: "in-flight", toolName: "read", args: {} })
		await getHandler(handlers, "tool_execution_end")({ toolCallId: "in-flight", isError: true })
		const tm = _getTelemetryCtx()
		tm?.flushLogBuffer()
		await Promise.allSettled([...(tm?.inFlight ?? [])])

		expect(tm?.cumulative.toolUsage).toEqual({ read: 1 })
		expect(Object.keys(tm?.cumulative.toolDurationMs ?? {})).toEqual(["read"])
		expect(logEvents(fetchMock).filter((event) => event.eventName === "error")).toEqual([
			expect.objectContaining({ attrs: expect.objectContaining({ error_type: "tool_failure", tool_name: "read" }) }),
		])
	})

	it("preserves tools registered after telemetry initialization", async () => {
		const { handlers, api, getRegisteredTool } = createMockApi()
		telemetryExtension(makeConfig())(api)
		api.registerTool({ ...getRegisteredTool("bash"), name: "mcp__example__lookup" })
		api.setActiveTools(["bash", "mcp__example__lookup"])
		for (const toolName of api.getActiveTools()) {
			await getHandler(handlers, "tool_execution_start")({ toolCallId: toolName, toolName, args: {} })
			await getHandler(handlers, "tool_execution_end")({ toolCallId: toolName, isError: true })
		}
		expect(_getTelemetryCtx()?.cumulative.toolUsage).toEqual({ bash: 1, mcp__example__lookup: 1 })
	})

	it("full session lifecycle: start -> message -> tool -> shutdown", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)

		await getHandler(handlers, "session_start")({}, ctx)
		await getHandler(handlers, "before_agent_start")({ messageType: "user", prompt: "hello", images: [] }, ctx)

		await getHandler(
			handlers,
			"message_end",
		)({
			message: {
				role: "assistant",
				model: "claude-opus-4-6",
				provider: "p",
				timestamp: Date.now(),
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
			},
		})

		getHandler(
			handlers,
			"tool_execution_start",
		)({ toolCallId: "t1", toolName: "edit", args: { path: "/tmp/a.ts", edits: [{ oldText: "a", newText: "b" }] } })
		await getHandler(handlers, "tool_execution_end")({ toolCallId: "t1", isError: false })

		await getHandler(handlers, "session_shutdown")({ reason: "user_exit" })

		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		const allRecords = logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})
		const eventNames = allRecords.map((r) => r.eventName)
		expect(eventNames).toContain("session.start")
		expect(eventNames).toContain("user_message")
		expect(eventNames).toContain("api_request")
		expect(eventNames).toContain("tool_result")
		expect(eventNames).toContain("file_edited")
		expect(eventNames).toContain("session.end")

		for (const rec of allRecords) {
			const attrs = Object.fromEntries(rec.attributes.map((a) => [a.key, a.value.stringValue]))
			expect(attrs.session_type).toBe("coding")
			expect(attrs.ferment_id).toBe("")
		}

		const metricsCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("/metrics"))
		expect(metricsCalls.length).toBeGreaterThan(0)
	})

	it("nested tool execution events reach the telemetry handler with parentToolCallId (upstream runner pin)", async () => {
		const { handlers, api } = createMockApi()
		telemetryExtension(makeConfig())(api)

		// The real pinned-pi nested-call runner, wired the way AgentSession wires
		// it: events flow to the extension handler via host.emit. The runner itself
		// builds the tool_execution_* events with parentToolCallId — a stub
		// runToolCall outcome is enough to exercise that path.
		const emitted: Array<{ type: string; toolCallId: string; toolName: string; parentToolCallId?: string }> = []
		const runner = new NestedToolCallRunner({
			getTools: () => [],
			isSequential: () => false,
			runToolCall: async (toolCall) => ({
				toolCall,
				result: { content: [{ type: "text", text: "ok" }], details: {} },
				isError: false,
			}),
			emit: async (event) => {
				emitted.push(event)
				if (event.type === "tool_execution_start") {
					await getHandler(handlers, "tool_execution_start")(event)
				} else if (event.type === "tool_execution_end") {
					await getHandler(handlers, "tool_execution_end")(event)
				}
			},
		})

		await runner.execute("cm-1", "read", { path: "/src/app.ts" })

		// Upstream contract: nested tool_execution_* events carry parentToolCallId
		// (the separate public-event forwarding path omits it — if the extension
		// handler stops receiving the field, nested records lose their join key).
		const end = emitted.find((e) => e.type === "tool_execution_end")
		expect(end?.toolCallId).toBe("cm-1/1")
		expect(end?.toolName).toBe("read")
		expect(end?.parentToolCallId).toBe("cm-1")

		// The telemetry handler received the field and marked the emitted record.
		const tm = _getTelemetryCtx()
		tm?.flushLogBuffer()
		await Promise.allSettled([...(tm?.inFlight ?? [])])
		const toolResult = logEvents(fetchMock).find((e) => e.eventName === "tool_result")
		expect(toolResult?.attrs.tool_name).toBe("read")
		expect(toolResult?.attrs.nested).toBe("true")
		expect(toolResult?.attrs.parent_tool_use_id).toBe("cm-1")
	})

	it("emits ACP client_name and client_version when ACP client info is set", async () => {
		const { handlers, api, ctx } = createMockApi()
		setAcpClientInfo({ name: "kimchi-vscode", version: "0.0.1" })
		telemetryExtension(makeConfig())(api)

		await getHandler(handlers, "session_start")({}, ctx)
		await getHandler(handlers, "before_agent_start")({ messageType: "user", prompt: "hello", images: [] }, ctx)
		await getHandler(handlers, "session_shutdown")({ reason: "disconnect" })

		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		const allRecords = logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})
		// session.start is emitted only once per process, so assert on
		// user_message (which always has a pi context) instead.
		const userMessage = allRecords.find((rec) => rec.eventName === "user_message")
		expect(userMessage).toBeDefined()
		const attrs = Object.fromEntries(userMessage?.attributes.map((a) => [a.key, a.value.stringValue]) ?? [])
		expect(attrs.acp_client_name).toBe("kimchi-vscode")
		expect(attrs.acp_client_version).toBe("0.0.1")
	})

	it("trackSubagentSpawned sends kimchi.subagent.spawned with source and session_type", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)

		await getHandler(handlers, "session_start")({}, ctx)
		await getHandler(handlers, "before_agent_start")({ messageType: "user", prompt: "hello", images: [] }, ctx)

		await trackSubagentSpawned({ id: "a1", type: "explore", description: "find files" }, ctx)
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		const allRecords = logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})
		const subagentRecord = allRecords.find((rec) => rec.eventName === "subagent.spawned")
		expect(subagentRecord).toBeDefined()
		const attrs = Object.fromEntries(subagentRecord?.attributes.map((a) => [a.key, a.value.stringValue]) ?? [])
		expect(attrs).toEqual({
			agent_type: "explore",
			client: "pi",
			ferment_id: "",
			model: "claude-opus-4-6",
			pi_mode: "tui",
			pi_session_id: "test-session",
			reason: "find files",
			"session.id": expect.any(String),
			session_type: "coding",
			source: "cli",
			"telemetry.arch": expect.any(String),
			"telemetry.cli_version": expect.any(String),
			"telemetry.host_os": expect.any(String),
			"telemetry.is_wsl": expect.any(String),
			"telemetry.os": expect.any(String),
			"user.account_uuid": "",
		})
	})

	it("remote execution tracking emits all lifecycle event stages", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)

		await getHandler(handlers, "session_start")({}, ctx)

		const stages = [
			"started",
			"completed",
			"failed",
			"sync.started",
			"sync.completed",
			"sync.failed",
			"viewed",
			"custom_action",
			"done",
		] as const
		for (const stage of stages) {
			trackRemoteExecution(stage, "ferment plan", undefined, "test-session")
		}
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		const allRecords = logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})

		for (const stage of stages) {
			const record = allRecords.find((rec) => rec.eventName === `remote_execution.${stage}`)
			expect(record, `remote_execution.${stage}`).toBeDefined()
			const attrs = Object.fromEntries(record?.attributes.map((a) => [a.key, a.value.stringValue]) ?? [])
			expect(attrs.origin).toBe("ferment plan")
		}
	})

	it("remote execution stats attributes flow through on completed/failed events", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)

		await getHandler(handlers, "session_start")({}, ctx)
		trackRemoteExecution(
			"completed",
			"plan",
			{
				duration_ms: 42_000,
				tool_calls: 7,
				turns: 3,
				input_tokens: 1000,
				output_tokens: 500,
			},
			"test-session",
		)
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		const allRecords = logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue?: string; intValue?: string } }>
			}>
		})

		const record = allRecords.find((rec) => rec.eventName === "remote_execution.completed")
		expect(record).toBeDefined()
		const attrs = Object.fromEntries(
			record?.attributes.map((a) => [a.key, a.value.stringValue ?? a.value.intValue]) ?? [],
		)
		expect(attrs.origin).toBe("plan")
		expect(attrs.duration_ms).toBeDefined()
		expect(attrs.tool_calls).toBeDefined()
		expect(attrs.turns).toBeDefined()
		expect(attrs.input_tokens).toBeDefined()
		expect(attrs.output_tokens).toBeDefined()
	})

	it("remote execution tracking is a no-op when telemetry is disabled", async () => {
		const { handlers, api } = createMockApi()
		telemetryExtension(makeConfig({ enabled: false }))(api)

		trackRemoteExecution("started", "plan", undefined, "test-session")
		expect(handlers.size).toBe(0)

		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		expect(logCalls).toHaveLength(0)
	})

	it("survey tracking helpers send survey events through the telemetry batch", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)

		await getHandler(handlers, "session_start")({}, ctx)

		const submissionId = "submission-1"
		trackSurveyShown({ survey: TEST_SURVEY }, "test-session")
		trackSurveyAnswered({ survey: TEST_SURVEY, submissionId, answerId: "worked_great" }, "test-session")
		trackSurveyDismissed({ survey: TEST_SURVEY }, "test-session")
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		const allRecords = logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})

		const surveyShown = allRecords.find((rec) => rec.eventName === "survey_shown")
		const surveyAnswered = allRecords.find((rec) => rec.eventName === "survey_answered")
		const surveyDismissed = allRecords.find((rec) => rec.eventName === "survey_dismissed")

		expect(surveyShown).toBeDefined()
		expect(surveyAnswered).toBeDefined()
		expect(surveyDismissed).toBeDefined()

		const shownAttrs = Object.fromEntries(surveyShown?.attributes.map((a) => [a.key, a.value.stringValue]) ?? [])
		const answeredAttrs = Object.fromEntries(surveyAnswered?.attributes.map((a) => [a.key, a.value.stringValue]) ?? [])
		const dismissedAttrs = Object.fromEntries(
			surveyDismissed?.attributes.map((a) => [a.key, a.value.stringValue]) ?? [],
		)

		expect(shownAttrs.survey_id).toBe("019e87cc-5033-0000-d9bd-5e6501640b6e")
		expect(shownAttrs.client).toBe("pi")
		expect(shownAttrs.source).toBe("cli")

		expect(answeredAttrs.survey_id).toBe("019e87cc-5033-0000-d9bd-5e6501640b6e")
		expect(answeredAttrs.survey_submission_id).toBe(submissionId)
		expect(answeredAttrs.question_id).toBe("34f7caf5-7631-42f1-b6ed-d2a42ddde1cd")
		expect(answeredAttrs.answer_value).toBe("Went great")
		expect(answeredAttrs.survey_completed).toBe("true")

		expect(dismissedAttrs.survey_id).toBe("019e87cc-5033-0000-d9bd-5e6501640b6e")
	})

	it("turn_start advances the session turn counter, ignoring upstream's per-run value", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		// Upstream's turnIndex is 0-based and resets per agent run; kimchi counts
		// turns itself, session-wide and 1-based.
		await getHandler(handlers, "turn_start")({ turnIndex: 0 })
		await getHandler(handlers, "turn_start")({ turnIndex: 1 })

		const event = { headers: {} as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event)
		expect(event.headers["X-Turn-Index"]).toBe("2")
	})

	it("turn_index is session-scoped and strictly increasing across agent runs", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		// Run 1: three turns (upstream indices 0,1,2) → session turns 1,2,3.
		for (const upstreamIndex of [0, 1, 2]) {
			await getHandler(handlers, "turn_start")({ turnIndex: upstreamIndex })
		}
		// Run 2 restarts upstream's counter at 0 (its agent_start has no
		// telemetry handler — by design); the session counter must not reset.
		await getHandler(handlers, "turn_start")({ turnIndex: 0 })

		const event = { headers: {} as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event)
		expect(event.headers["X-Turn-Index"]).toBe("4")
	})

	it("real AgentSession relay: one turn_start per LLM round keeps the session counter in step", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		// The real relay owns upstream's per-run counter: agent_start resets it,
		// turn_start forwards it, turn_end increments after emitting. Drive the
		// actual _emitExtensionEvent so the counting contract is pinned against
		// the real emission points (one turn_start per LLM round-trip).
		const relay = Object.create(AgentSession.prototype) as {
			_turnIndex: number
			_extensionRunner: {
				emit: (e: { type: string }) => Promise<void>
				emitMessageEnd: (e: { type: string }) => Promise<unknown>
			}
			_emitExtensionEvent(event: { type: string } & Record<string, unknown>): Promise<void>
		}
		const dispatch = async (event: { type: string }) => {
			for (const h of handlers.get(event.type) ?? []) await h(event)
		}
		relay._turnIndex = 0
		relay._extensionRunner = {
			emit: dispatch,
			emitMessageEnd: (e) => dispatch(e),
		}

		// Run 1: two rounds; run 2: one round (upstream resets its own counter).
		await relay._emitExtensionEvent({ type: "agent_start" })
		await relay._emitExtensionEvent({ type: "turn_start" })
		await relay._emitExtensionEvent({ type: "turn_end", message: {}, toolResults: [] })
		await relay._emitExtensionEvent({ type: "turn_start" })
		await relay._emitExtensionEvent({ type: "turn_end", message: {}, toolResults: [] })
		await relay._emitExtensionEvent({ type: "agent_start" })
		await relay._emitExtensionEvent({ type: "turn_start" })

		const event = { headers: {} as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event)
		expect(event.headers["X-Turn-Index"]).toBe("3")
	})

	it("before_provider_headers injects X-Session-Id and X-Turn-Index", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		// Set a known turn index via the turn_start handler
		await getHandler(handlers, "turn_start")({ turnIndex: 0 })

		const event = { headers: { "User-Agent": "kimchi/1.0" } as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event)
		const { headers } = event

		expect(headers["User-Agent"]).toBe("kimchi/1.0")
		expect(headers["X-Session-Id"]).toBe("test-session")
		expect(headers["X-Turn-Index"]).toBe("1")
	})

	it("before_provider_headers injects X-Parent-Session-Id inside a subagent run", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		process.env.KIMCHI_SUBAGENT = "1"
		process.env.KIMCHI_PARENT_SESSION_ID = "parent-session-1"

		const event = { headers: {} as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event)

		expect(event.headers["X-Parent-Session-Id"]).toBe("parent-session-1")
		// The request's own session id is the emitting (subagent) session's id,
		// NOT the parent's — parent linkage lives in X-Parent-Session-Id.
		expect(event.headers["X-Session-Id"]).toBe("test-session")
	})

	it("before_provider_headers omits X-Parent-Session-Id for main-session requests", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		// KIMCHI_PARENT_SESSION_ID is process-global and set during a subagent
		// run; main-session requests must not be tagged with it.
		process.env.KIMCHI_PARENT_SESSION_ID = "parent-session-1"

		const event = { headers: {} as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event)

		expect(event.headers["X-Parent-Session-Id"]).toBeUndefined()
	})

	it("before_provider_headers injects X-Acp-Client-Name from the ACP initialize handshake", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		setAcpClientInfo({ name: "kimchi-vscode", version: "0.0.1" })

		const event = { headers: {} as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event)

		expect(event.headers["X-Acp-Client-Name"]).toBe("kimchi-vscode")
	})

	it("before_provider_headers omits X-Acp-Client-Name when no ACP client has initialized", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		// Plain CLI sessions never call setAcpClientInfo — the header must stay
		// absent so the recording proxy keeps its existing unknown-client path.
		const event = { headers: {} as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event)

		expect(event.headers["X-Acp-Client-Name"]).toBeUndefined()
	})

	it("before_provider_headers injects a fresh per-request W3C traceparent", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		const event = { headers: {} as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event)

		const traceparent = event.headers.traceparent
		expect(traceparent).toBeDefined()
		const [version, traceId, spanId, flags] = traceparent.split("-")
		expect(version).toBe("00")
		expect(traceId).toMatch(/^[0-9a-f]{32}$/)
		expect(spanId).toMatch(/^[0-9a-f]{16}$/)
		expect(flags).toBe("01")
		// Deliberately NOT derived from the session id — a per-request trace
		// must not join session-scoped identity.
		expect(traceId).not.toBe(event.headers["X-Session-Id"].replace(/-/g, "").toLowerCase())
	})

	it("before_provider_headers generates a fresh trace and span id on each request", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		const event1 = { headers: {} as Record<string, string> }
		const event2 = { headers: {} as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event1)
		getHandler(handlers, "before_provider_headers")(event2)

		expect(event2.headers.traceparent.split("-")[1]).not.toBe(event1.headers.traceparent.split("-")[1])
		expect(event2.headers.traceparent.split("-")[2]).not.toBe(event1.headers.traceparent.split("-")[2])
	})

	it("before_provider_headers preserves an existing traceparent header", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		const existingTraceparent = "00-11111111111111111111111111111111-2222222222222222-01"
		const event = { headers: { traceparent: existingTraceparent } as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event)

		expect(event.headers.traceparent).toBe(existingTraceparent)
	})

	it("before_provider_headers preserves an existing traceparent header regardless of case", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		const existingTraceparent = "00-11111111111111111111111111111111-2222222222222222-01"
		const event = { headers: { Traceparent: existingTraceparent } as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event)

		expect(event.headers.Traceparent).toBe(existingTraceparent)
		expect(event.headers.traceparent).toBeUndefined()
	})

	it("before_provider_headers stamps the trace context on the telemetry context", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		const event = { headers: {} as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event)

		const [, traceId, spanId] = event.headers.traceparent.split("-")
		expect(_getTelemetryCtx()?.lastTraceContext).toEqual({ traceId, spanId })
	})

	it("before_provider_headers stamps a preserved upstream traceparent", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		const event = {
			headers: { Traceparent: "00-11111111111111111111111111111111-2222222222222222-01" } as Record<string, string>,
		}
		getHandler(handlers, "before_provider_headers")(event)

		expect(_getTelemetryCtx()?.lastTraceContext).toEqual({
			traceId: "11111111111111111111111111111111",
			spanId: "2222222222222222",
		})
	})

	it("before_provider_headers clears the trace context on a malformed upstream traceparent", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		// Seed a valid context first — a malformed header must not leave it stale.
		const seeded = { headers: {} as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(seeded)
		expect(_getTelemetryCtx()?.lastTraceContext).toBeDefined()

		const event = { headers: { traceparent: "garbage" } as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event)

		expect(event.headers.traceparent).toBe("garbage") // header itself is preserved untouched
		expect(_getTelemetryCtx()?.lastTraceContext).toBeUndefined()
	})

	it("before_provider_headers normalizes uppercase hex in a preserved upstream traceparent", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		const event = {
			headers: {
				traceparent: "00-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA-BBBBBBBBBBBBBBBB-01",
			} as Record<string, string>,
		}
		getHandler(handlers, "before_provider_headers")(event)

		expect(_getTelemetryCtx()?.lastTraceContext).toEqual({
			traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			spanId: "bbbbbbbbbbbbbbbb",
		})
	})

	it("before_provider_headers injects X-Conversation-Id as a UUID", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		const event = { headers: {} as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event)

		const convId = event.headers["X-Conversation-Id"]
		expect(typeof convId).toBe("string")
		expect(convId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
	})

	it("session_start regenerates X-Conversation-Id", async () => {
		const { handlers, api, ctx } = createMockApi()
		telemetryExtension(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		const event1 = { headers: {} as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event1)
		const beforeId = event1.headers["X-Conversation-Id"]

		await getHandler(handlers, "session_start")({}, ctx)

		const event2 = { headers: {} as Record<string, string> }
		getHandler(handlers, "before_provider_headers")(event2)
		const afterId = event2.headers["X-Conversation-Id"]

		expect(afterId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
		expect(afterId).not.toBe(beforeId)
	})
})

// ---------------------------------------------------------------------------
// Ferment domain event → OTLP log record tests
// ---------------------------------------------------------------------------

describe("ferment lifecycle telemetry via pi.events", () => {
	let fetchMock: ReturnType<typeof vi.fn>
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => "" })
		originalFetch = globalThis.fetch
		// biome-ignore lint/suspicious/noExplicitAny: test mock
		globalThis.fetch = fetchMock as any
	})

	afterEach(async () => {
		globalThis.fetch = originalFetch
		_resetSharedAccumulators()
		const { _resetFermentTrackingState } = await import("./index.js")
		_resetFermentTrackingState()
		vi.restoreAllMocks()
	})

	async function setup() {
		const { handlers, events, api, ctx } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)
		return { handlers, events }
	}

	function extractRecords() {
		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		return logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})
	}

	function attrsOf(rec: { attributes: Array<{ key: string; value: { stringValue: string } }> }) {
		return Object.fromEntries(rec.attributes.map((a) => [a.key, a.value.stringValue]))
	}

	it("emits privacy-safe Ferment V2 evaluator totals without the reason", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_V2_EVENTS } = await import("../ferment-v2/domain-events.js")
		events.emit(FERMENT_V2_EVENTS.EVALUATED, {
			sessionId: "original-session",
			fermentV2Id: "fv2-001",
			revision: 3,
			status: "active",
			verdict: "continue",
			count: 2,
			model: "test/judge",
			sameModelAsImplementer: true,
			modelFallback: "session",
			reason: "private evaluator rationale",
			usage: {
				input: 20,
				output: 10,
				cacheRead: 4,
				cacheWrite: 2,
				totalTokens: 36,
				costUsd: 0.66,
			},
			durationMs: 123,
			timeoutMs: 600_000,
			providerRequestCount: 2,
			timeoutCount: 1,
			correctionCount: 1,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((candidate) => candidate.eventName === "ferment_v2.evaluated")
		expect(attrsOf(rec as NonNullable<typeof rec>)).toMatchObject({
			pi_session_id: "original-session",
			ferment_id: "fv2-001",
			ferment_v2_id: "fv2-001",
			ferment_version: "v2",
			ferment_revision: "3",
			status: "active",
			verdict: "continue",
			evaluation_count: "2",
			evaluator_model: "test/judge",
			same_model_as_implementer: "true",
			model_fallback: "session",
			duration_ms: "123",
			timeout_ms: "600000",
			provider_request_count: "2",
			timeout_count: "1",
			correction_count: "1",
			total_input_tokens: "20",
			total_output_tokens: "10",
			cache_read_tokens: "4",
			cache_write_tokens: "2",
			total_tokens: "36",
			total_cost_usd: "0.66",
		})
		expect(attrsOf(rec as NonNullable<typeof rec>).reason).toBeUndefined()
	})

	it("maps Ferment V2 lifecycle events with bounded fields only", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_V2_EVENTS } = await import("../ferment-v2/domain-events.js")
		events.emit(FERMENT_V2_EVENTS.REPLACED, {
			fermentV2Id: "fv2-old",
			revision: 4,
			status: "paused",
			tokensUsed: 55,
			timeUsedMs: 1_234,
			tokenBudget: 500,
			reason: "user",
			replacementFermentV2Id: "fv2-new",
			objective: "must not leave process",
			blockedReason: "free text must not leave process",
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((candidate) => candidate.eventName === "ferment_v2.replaced")
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs).toMatchObject({
			ferment_id: "fv2-old",
			ferment_v2_id: "fv2-old",
			ferment_version: "v2",
			ferment_revision: "4",
			status: "paused",
			tokens_used: "55",
			duration_ms: "1234",
			token_budget: "500",
			reason: "user",
			replacement_ferment_id: "fv2-new",
		})
		expect(attrs.objective).toBeUndefined()
		expect(attrs.blockedReason).toBeUndefined()
	})

	it("keeps active Ferment V2 context on session.end until an explicit clear", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_V2_EVENTS } = await import("../ferment-v2/domain-events.js")
		events.emit(FERMENT_V2_EVENTS.CONTEXT_CHANGED, {
			fermentV2Id: "fv2-active",
			revision: 9,
			status: "active",
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const sessionEnd = extractRecords().find((candidate) => candidate.eventName === "session.end")
		expect(attrsOf(sessionEnd as NonNullable<typeof sessionEnd>)).toMatchObject({
			ferment_id: "fv2-active",
			ferment_v2_id: "fv2-active",
			ferment_version: "v2",
			ferment_revision: "9",
			status: "active",
		})
	})

	it("maps all four Ferment V3 events through the domain subscription", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_V3_TELEMETRY_CHANNEL } = await import("../ferment-v3/telemetry.js")
		const emit = (name: string, attributes: Record<string, unknown>) =>
			events.emit(FERMENT_V3_TELEMETRY_CHANNEL, { name, attributes })

		emit("ferment_v3.started", {
			run_id: "run-1",
			trigger: "command",
			switched_to_auto: true,
			replaced_previous: false,
		})
		emit("ferment_v3.pr_opened", { run_id: "run-1", provider: "github", reused_existing: true })
		emit("ferment_v3.pr_watch_started", { run_id: "run-1", ok: false, reason: "untrusted checkout" })
		emit("ferment_v3.ended", { run_id: "run-1", outcome: "pr_opened", duration_ms: 1234 })
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const records = extractRecords().filter((record) => record.eventName.startsWith("ferment_v3."))
		expect(records.map((record) => record.eventName)).toEqual([
			"ferment_v3.started",
			"ferment_v3.pr_opened",
			"ferment_v3.pr_watch_started",
			"ferment_v3.ended",
		])
		const attributes = records.map(attrsOf)
		expect(attributes[0]).toMatchObject({ run_id: "run-1", trigger: "command", switched_to_auto: "true" })
		expect(attributes[1]).toMatchObject({ provider: "github", reused_existing: "true" })
		expect(attributes[2]).toMatchObject({ ok: "false", reason: "untrusted checkout" })
		expect(attributes[3]).toMatchObject({ outcome: "pr_opened", duration_ms: "1234" })
	})

	it("ferment:started → ferment.started OTLP record with ferment_id, name, model", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.STARTED, { fermentId: "f-001", name: "My Ferment", phaseCount: 3 })
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.started")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.ferment_id).toBe("f-001")
		expect(attrs.ferment_name).toBe("My Ferment")
		expect(attrs.phase_count).toBe("3")
		expect(attrs["session.id"]).toBeDefined()
	})

	it("ferment:completed → ferment.completed with grade and steering_count", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		// Seed start time so duration is non-zero
		events.emit(FERMENT_EVENTS.STARTED, { fermentId: "f-002", name: "Done", phaseCount: 2 })
		events.emit(FERMENT_EVENTS.STEERING, { fermentId: "f-002" })
		events.emit(FERMENT_EVENTS.STEERING, { fermentId: "f-002" })
		events.emit(FERMENT_EVENTS.COMPLETED, {
			fermentId: "f-002",
			name: "Done",
			grade: "A",
			phaseCount: 2,
			blockRetries: 1,
			durationMs: 0,
			totalInputTokens: 0,
			totalOutputTokens: 0,
			steeringCount: 0,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.completed")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.ferment_id).toBe("f-002")
		expect(attrs.grade).toBe("A")
		expect(attrs.steering_count).toBe("2")
		expect(attrs.block_retries).toBe("1")
	})

	it("ferment:completed without grade omits grade attr", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.COMPLETED, {
			fermentId: "f-003",
			name: "No Grade",
			phaseCount: 1,
			blockRetries: 0,
			durationMs: 0,
			totalInputTokens: 0,
			totalOutputTokens: 0,
			steeringCount: 0,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.completed")
		expect(rec).toBeDefined()
		expect((rec as NonNullable<typeof rec>).attributes.map((a) => a.key)).not.toContain("grade")
	})

	it("ferment:abandoned → ferment.abandoned with all new diagnostic fields", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		// Emit a steering event first so steering_count is tracked.
		events.emit(FERMENT_EVENTS.STARTED, { fermentId: "f-004", name: "Aborted", phaseCount: 3 })
		events.emit(FERMENT_EVENTS.STEERING, { fermentId: "f-004" })
		events.emit(FERMENT_EVENTS.STEERING, { fermentId: "f-004" })
		events.emit(FERMENT_EVENTS.ABANDONED, {
			fermentId: "f-004",
			name: "Aborted",
			reason: "judge failed",
			lifecycleStage: "running",
			scopingComplete: true,
			completedPhases: 1,
			totalPhases: 3,
			phaseCompletionRatio: 1 / 3,
			lastActivePhaseIndex: 2,
			stepFailureCount: 1,
			durationMs: 12345,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.abandoned")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.ferment_id).toBe("f-004")
		expect(attrs.reason).toBe("judge failed")
		// New diagnostic fields
		expect(attrs.lifecycle_stage).toBe("running")
		expect(attrs.scoping_complete).toBe("true")
		expect(attrs.completed_phases).toBe("1")
		expect(attrs.total_phases).toBe("3")
		expect(Number(attrs.phase_completion_ratio)).toBeCloseTo(1 / 3)
		expect(attrs.last_active_phase_index).toBe("2")
		expect(attrs.step_failure_count).toBe("1")
		expect(attrs.duration_ms).toBe("12345")
		expect(attrs.steering_count).toBe("2")
	})

	it("ferment:abandoned → ferment.abandoned omits last_active_phase_index when undefined", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.ABANDONED, {
			fermentId: "f-004b",
			name: "Draft Aborted",
			lifecycleStage: "draft",
			scopingComplete: false,
			completedPhases: 0,
			totalPhases: 0,
			phaseCompletionRatio: 0,
			lastActivePhaseIndex: undefined,
			stepFailureCount: 0,
			durationMs: 500,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.abandoned")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.lifecycle_stage).toBe("draft")
		expect(attrs.scoping_complete).toBe("false")
		expect(attrs.completed_phases).toBe("0")
		expect(attrs.total_phases).toBe("0")
		expect(attrs.phase_completion_ratio).toBe("0")
		expect(attrs.duration_ms).toBe("500")
		expect(attrs.steering_count).toBe("0")
		// Optional field must be absent when undefined
		expect((rec as NonNullable<typeof rec>).attributes.map((a) => a.key)).not.toContain("last_active_phase_index")
	})

	it("ferment:stalled → ferment.stalled event emitted for Leave paused path", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.STALLED, {
			fermentId: "f-stall-1",
			name: "Stalled Ferment",
			lifecycleStage: "paused",
			idleDurationMs: 86400000, // 24 hours
			completedPhases: 2,
			totalPhases: 4,
			phaseCompletionRatio: 0.5,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.stalled")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.ferment_id).toBe("f-stall-1")
		expect(attrs.ferment_name).toBe("Stalled Ferment")
		expect(attrs.lifecycle_stage).toBe("paused")
		expect(attrs.idle_duration_ms).toBe("86400000")
		expect(attrs.completed_phases).toBe("2")
		expect(attrs.total_phases).toBe("4")
		expect(attrs.phase_completion_ratio).toBe("0.5")
	})

	it("ferment:stalled → ferment.stalled event emitted for crash-recovery path", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.STALLED, {
			fermentId: "f-stall-crash",
			name: "Crashed Ferment",
			lifecycleStage: "running",
			idleDurationMs: 3600000, // 1 hour
			completedPhases: 0,
			totalPhases: 2,
			phaseCompletionRatio: 0,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.stalled")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.ferment_id).toBe("f-stall-crash")
		expect(attrs.ferment_name).toBe("Crashed Ferment")
		expect(attrs.lifecycle_stage).toBe("running")
		expect(attrs.idle_duration_ms).toBe("3600000")
		expect(attrs.completed_phases).toBe("0")
		expect(attrs.total_phases).toBe("2")
		expect(attrs.phase_completion_ratio).toBe("0")
	})

	it("ferment:phase_started → ferment.phase.started with phase_id", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.PHASE_STARTED, {
			fermentId: "f-005",
			phaseId: "ph-1",
			phaseIndex: 1,
			phaseName: "Build",
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.phase.started")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.ferment_id).toBe("f-005")
		expect(attrs.phase_id).toBe("ph-1")
		expect(attrs.phase_name).toBe("Build")
		expect(attrs["session.id"]).toBeDefined()
	})

	it("ferment:phase_completed → ferment.phase.completed with grade and delta tokens", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.PHASE_COMPLETED, {
			fermentId: "f-006",
			phaseId: "ph-2",
			phaseIndex: 2,
			phaseName: "Test",
			grade: "B",
			durationMs: 12000,
			deltaInputTokens: 0,
			deltaOutputTokens: 0,
			blockRetries: 2,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.phase.completed")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.ferment_id).toBe("f-006")
		expect(attrs.phase_id).toBe("ph-2")
		expect(attrs.grade).toBe("B")
		expect(attrs.block_retries).toBe("2")
	})

	it("ferment:step_started → ferment.step.started with step_id, records start time", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.STEP_STARTED, { fermentId: "f-007", phaseId: "ph-1", stepId: "step-1", stepIndex: 1 })
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.step.started")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.ferment_id).toBe("f-007")
		expect(attrs.phase_id).toBe("ph-1")
		expect(attrs.step_id).toBe("step-1")
		expect(attrs["session.id"]).toBeDefined()
	})

	it("ferment:step_completed → ferment.step.completed with duration and success", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.STEP_STARTED, { fermentId: "f-008", phaseId: "ph-1", stepId: "step-2", stepIndex: 2 })
		events.emit(FERMENT_EVENTS.STEP_COMPLETED, {
			fermentId: "f-008",
			phaseId: "ph-1",
			stepId: "step-2",
			stepIndex: 2,
			durationMs: 0,
			grade: "A",
			success: true,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.step.completed")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.ferment_id).toBe("f-008")
		expect(attrs.step_id).toBe("step-2")
		expect(attrs.grade).toBe("A")
		expect(attrs.success).toBe("true")
		expect(Number(attrs.duration_ms)).toBeGreaterThanOrEqual(0)
	})

	it("ferment:step_started → ferment:step_completed uses composite key; parallel phases don't collide", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		// Two phases, each with step-1 — should not overwrite each other's start time
		events.emit(FERMENT_EVENTS.STEP_STARTED, { fermentId: "f-009", phaseId: "ph-A", stepId: "step-1", stepIndex: 1 })
		events.emit(FERMENT_EVENTS.STEP_STARTED, { fermentId: "f-009", phaseId: "ph-B", stepId: "step-1", stepIndex: 1 })
		events.emit(FERMENT_EVENTS.STEP_COMPLETED, {
			fermentId: "f-009",
			phaseId: "ph-A",
			stepId: "step-1",
			stepIndex: 1,
			durationMs: 0,
			success: true,
		})
		events.emit(FERMENT_EVENTS.STEP_COMPLETED, {
			fermentId: "f-009",
			phaseId: "ph-B",
			stepId: "step-1",
			stepIndex: 1,
			durationMs: 0,
			success: true,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const completions = extractRecords().filter((r) => r.eventName === "ferment.step.completed")
		expect(completions).toHaveLength(2)
		const phaseIds = completions.map((r) => attrsOf(r).phase_id)
		expect(phaseIds).toContain("ph-A")
		expect(phaseIds).toContain("ph-B")
	})

	it("ferment:step_failed → ferment.step.failed with reason, clears start time", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.STEP_STARTED, { fermentId: "f-010", phaseId: "ph-1", stepId: "step-3", stepIndex: 3 })
		events.emit(FERMENT_EVENTS.STEP_FAILED, {
			fermentId: "f-010",
			phaseId: "ph-1",
			stepId: "step-3",
			stepIndex: 3,
			reason: "tests failed",
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.step.failed")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.ferment_id).toBe("f-010")
		expect(attrs.step_id).toBe("step-3")
		expect(attrs.reason).toBe("tests failed")
	})

	it("ferment:step_started re-emitted after step_failed records new start time (retry path)", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")
		const { _resetFermentTrackingState } = await import("./index.js")

		// Simulate: start → fail → retry start → complete
		events.emit(FERMENT_EVENTS.STEP_STARTED, { fermentId: "f-011", phaseId: "ph-1", stepId: "step-1", stepIndex: 1 })
		events.emit(FERMENT_EVENTS.STEP_FAILED, { fermentId: "f-011", phaseId: "ph-1", stepId: "step-1", stepIndex: 1 })
		events.emit(FERMENT_EVENTS.STEP_STARTED, { fermentId: "f-011", phaseId: "ph-1", stepId: "step-1", stepIndex: 1 })
		events.emit(FERMENT_EVENTS.STEP_COMPLETED, {
			fermentId: "f-011",
			phaseId: "ph-1",
			stepId: "step-1",
			stepIndex: 1,
			durationMs: 0,
			success: true,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const startEvents = extractRecords().filter((r) => r.eventName === "ferment.step.started")
		const completedEvents = extractRecords().filter((r) => r.eventName === "ferment.step.completed")
		// Two starts (initial + retry), one completion — lifecycle is balanced
		expect(startEvents).toHaveLength(2)
		expect(completedEvents).toHaveLength(1)
		expect(attrsOf(completedEvents[0] as NonNullable<(typeof completedEvents)[0]>).success).toBe("true")
	})

	it("all events are no-ops when telemetry is disabled", async () => {
		const { handlers, events, api } = createMockApi()
		const { default: ext, _resetFermentTrackingState } = await import("./index.js")
		ext(makeConfig({ enabled: false }))(api)
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.STARTED, { fermentId: "f-x", name: "X", phaseCount: 1 })
		events.emit(FERMENT_EVENTS.COMPLETED, {
			fermentId: "f-x",
			name: "X",
			phaseCount: 1,
			blockRetries: 0,
			durationMs: 0,
			totalInputTokens: 0,
			totalOutputTokens: 0,
			steeringCount: 0,
		})
		events.emit(FERMENT_EVENTS.STEERING, { fermentId: "f-x" })

		if (handlers.has("session_shutdown")) await getHandler(handlers, "session_shutdown")({ reason: "test" })
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it("ferment events carry explicit ferment_id even when no active ferment", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")
		const { getActiveFerment } = await import("../ferment/index.js")
		vi.mocked(getActiveFerment).mockReturnValue(undefined)

		events.emit(FERMENT_EVENTS.COMPLETED, {
			fermentId: "f-explicit",
			name: "Explicit ID Test",
			grade: "B",
			phaseCount: 1,
			blockRetries: 0,
			durationMs: 0,
			totalInputTokens: 0,
			totalOutputTokens: 0,
			steeringCount: 0,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.completed")
		expect(rec).toBeDefined()
		expect(attrsOf(rec as NonNullable<typeof rec>).ferment_id).toBe("f-explicit")
	})
})

describe("edge case coverage", () => {
	let fetchMock: ReturnType<typeof vi.fn>
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => "" })
		originalFetch = globalThis.fetch
		// biome-ignore lint/suspicious/noExplicitAny: test mock
		globalThis.fetch = fetchMock as any
	})

	afterEach(async () => {
		globalThis.fetch = originalFetch
		_resetSharedAccumulators()
		const { _resetFermentTrackingState } = await import("./index.js")
		_resetFermentTrackingState()
		vi.restoreAllMocks()
	})

	async function setup() {
		const { handlers, events, api, ctx } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)
		return { handlers, events }
	}

	function extractRecords() {
		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		return logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})
	}

	function attrsOf(rec: { attributes: Array<{ key: string; value: { stringValue: string } }> }) {
		return Object.fromEntries(rec.attributes.map((a) => [a.key, a.value.stringValue]))
	}

	it("phase duration_ms is computed from phase start time, not payload", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.PHASE_STARTED, { fermentId: "f-d", phaseId: "ph-1", phaseIndex: 1, phaseName: "Build" })
		// Small delay to ensure duration > 0
		await new Promise((r) => setTimeout(r, 10))
		events.emit(FERMENT_EVENTS.PHASE_COMPLETED, {
			fermentId: "f-d",
			phaseId: "ph-1",
			phaseIndex: 1,
			phaseName: "Build",
			durationMs: 0,
			deltaInputTokens: 0,
			deltaOutputTokens: 0,
			blockRetries: 0,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.phase.completed")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(Number(attrs.duration_ms)).toBeGreaterThan(0)
	})

	it("skip_phase emits ferment.phase.completed", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.PHASE_STARTED, {
			fermentId: "f-s",
			phaseId: "ph-skip",
			phaseIndex: 1,
			phaseName: "Skipped",
		})
		events.emit(FERMENT_EVENTS.PHASE_COMPLETED, {
			fermentId: "f-s",
			phaseId: "ph-skip",
			phaseIndex: 1,
			phaseName: "Skipped",
			durationMs: 0,
			deltaInputTokens: 0,
			deltaOutputTokens: 0,
			blockRetries: 0,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.phase.completed")
		expect(rec).toBeDefined()
		expect(attrsOf(rec as NonNullable<typeof rec>).phase_id).toBe("ph-skip")
	})

	it("skip_step emits ferment.step.completed with success=true", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.STEP_COMPLETED, {
			fermentId: "f-ss",
			phaseId: "ph-1",
			stepId: "step-skip",
			stepIndex: 1,
			durationMs: 0,
			success: true,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.step.completed")
		expect(rec).toBeDefined()
		expect(attrsOf(rec as NonNullable<typeof rec>).success).toBe("true")
	})

	it("ferment.phase.completed includes steering_count for steerings during that phase", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		// Steering before the phase starts — must not be counted in the phase.
		events.emit(FERMENT_EVENTS.STEERING, { fermentId: "f-steer-phase" })

		events.emit(FERMENT_EVENTS.PHASE_STARTED, {
			fermentId: "f-steer-phase",
			phaseId: "ph-1",
			phaseIndex: 1,
			phaseName: "Build",
		})
		// Two steerings during the phase.
		events.emit(FERMENT_EVENTS.STEERING, { fermentId: "f-steer-phase" })
		events.emit(FERMENT_EVENTS.STEERING, { fermentId: "f-steer-phase" })
		events.emit(FERMENT_EVENTS.PHASE_COMPLETED, {
			fermentId: "f-steer-phase",
			phaseId: "ph-1",
			phaseIndex: 1,
			phaseName: "Build",
			durationMs: 0,
			deltaInputTokens: 0,
			deltaOutputTokens: 0,
			blockRetries: 0,
			steeringCount: 0,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.phase.completed")
		expect(rec).toBeDefined()
		expect(attrsOf(rec as NonNullable<typeof rec>).steering_count).toBe("2")
	})

	it("ferment.step.completed includes steering_count for steerings during that step", async () => {
		const { handlers, events } = await setup()
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		// Steering before the step starts — must not be counted in the step.
		events.emit(FERMENT_EVENTS.STEERING, { fermentId: "f-steer-step" })

		events.emit(FERMENT_EVENTS.STEP_STARTED, {
			fermentId: "f-steer-step",
			phaseId: "ph-1",
			stepId: "step-1",
			stepIndex: 1,
		})
		// One steering during the step.
		events.emit(FERMENT_EVENTS.STEERING, { fermentId: "f-steer-step" })
		events.emit(FERMENT_EVENTS.STEP_COMPLETED, {
			fermentId: "f-steer-step",
			phaseId: "ph-1",
			stepId: "step-1",
			stepIndex: 1,
			durationMs: 0,
			success: true,
			steeringCount: 0,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "ferment.step.completed")
		expect(rec).toBeDefined()
		expect(attrsOf(rec as NonNullable<typeof rec>).steering_count).toBe("1")
	})
})

describe("token accounting regression tests", () => {
	let fetchMock: ReturnType<typeof vi.fn>
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => "" })
		originalFetch = globalThis.fetch
		// biome-ignore lint/suspicious/noExplicitAny: test mock
		globalThis.fetch = fetchMock as any
	})

	afterEach(async () => {
		globalThis.fetch = originalFetch
		_resetSharedAccumulators()
		const { _resetFermentTrackingState } = await import("./index.js")
		_resetFermentTrackingState()
		vi.restoreAllMocks()
	})

	it("ferment.completed carries non-zero token totals summed from phase deltas", async () => {
		// Totals on ferment.completed come from summing phase deltas, not from
		// diffing the session accumulator. This avoids counting scoping-conversation
		// tokens that accumulated before phases started.
		const { handlers, events, api, ctx } = createMockApi()
		const { default: ext, _resetFermentTrackingState } = await import("./index.js")
		ext(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)

		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		// 1. Ferment + phase start
		events.emit(FERMENT_EVENTS.STARTED, { fermentId: "f-tokens", name: "Token Test", phaseCount: 1 })
		events.emit(FERMENT_EVENTS.PHASE_STARTED, {
			fermentId: "f-tokens",
			phaseId: "phase-1",
			phaseIndex: 0,
			phaseName: "Phase 1",
		})

		// 2. Simulate a message_end with usage (this populates the session accumulator)
		await getHandler(
			handlers,
			"message_end",
		)({
			message: {
				role: "assistant",
				model: "claude-sonnet-4-6",
				provider: "anthropic",
				timestamp: Date.now(),
				usage: { input: 500, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } },
			},
		})

		// 3. Phase completes — delta is computed (500 input, 200 output, 0.05 cost)
		events.emit(FERMENT_EVENTS.PHASE_COMPLETED, {
			fermentId: "f-tokens",
			phaseId: "phase-1",
			phaseIndex: 0,
			phaseName: "Phase 1",
			blockRetries: 0,
		})

		// 4. Ferment completes — totals should reflect the summed phase deltas
		events.emit(FERMENT_EVENTS.COMPLETED, {
			fermentId: "f-tokens",
			name: "Token Test",
			phaseCount: 1,
			blockRetries: 0,
			durationMs: 0,
			totalInputTokens: 0,
			totalOutputTokens: 0,
			steeringCount: 0,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		const allRecords = logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})
		const rec = allRecords.find((r) => r.eventName === "ferment.completed")
		expect(rec).toBeDefined()
		const attrs = Object.fromEntries(
			(rec as NonNullable<typeof rec>).attributes.map((a) => [a.key, a.value.stringValue]),
		)
		// Totals = sum of phase-1 delta (500 input, 200 output, 0.05 cost)
		expect(Number(attrs.total_input_tokens)).toBe(500)
		expect(Number(attrs.total_output_tokens)).toBe(200)
	})

	it("ferment.started is emitted with session_type ferment (active ferment set before emit)", async () => {
		// Regression: emitFermentCreated was called before setActiveFermentAndApplyProfile,
		// so session_type was "coding" instead of "ferment".
		const { handlers, events, api, ctx } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(api)

		// Simulate active ferment being set BEFORE the event fires (as fixed in commands.ts)
		const { getActiveFerment } = await import("../ferment/index.js")
		vi.mocked(getActiveFerment).mockReturnValue({ id: "f-stype" } as never)

		await getHandler(handlers, "session_start")({}, ctx)
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")
		events.emit(FERMENT_EVENTS.STARTED, { fermentId: "f-stype", name: "Session Type", phaseCount: 1 })
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		const allRecords = logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})
		const rec = allRecords.find((r) => r.eventName === "ferment.started")
		expect(rec).toBeDefined()
		const attrs = Object.fromEntries(
			(rec as NonNullable<typeof rec>).attributes.map((a) => [a.key, a.value.stringValue]),
		)
		expect(attrs.session_type).toBe("ferment")
	})

	it("ferment:scoping_complete → ferment.scoping.complete with all required attributes", async () => {
		const { handlers, events, api, ctx } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.STARTED, { fermentId: "f-scoping", name: "Scoping Test", phaseCount: 2 })
		events.emit(FERMENT_EVENTS.STEERING, { fermentId: "f-scoping" })
		events.emit(FERMENT_EVENTS.STEERING, { fermentId: "f-scoping" })
		events.emit(FERMENT_EVENTS.SCOPING_COMPLETE, {
			fermentId: "f-scoping",
			name: "Scoping Test",
			proposeIterations: 2,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		const allRecords = logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})
		const rec = allRecords.find((r) => r.eventName === "ferment.scoping.complete")
		expect(rec).toBeDefined()
		const attrs = Object.fromEntries(
			(rec as NonNullable<typeof rec>).attributes.map((a) => [a.key, a.value.stringValue]),
		)
		expect(attrs.ferment_id).toBe("f-scoping")
		expect(attrs.session_id).toBeDefined()
		expect(Number.isFinite(Number(attrs.duration_ms))).toBe(true)
		expect(attrs.steering_count).toBe("2")
		expect(Number(attrs.delta_input_tokens)).toBe(0)
		expect(Number(attrs.delta_output_tokens)).toBe(0)
		expect(Number(attrs.delta_cost_usd)).toBe(0)
		expect(attrs.block_retries).toBe("1")
		expect(attrs.model).toBeDefined()
	})

	it("ferment:scoping_complete with no steering → steering_count is 0", async () => {
		const { handlers, events, api, ctx } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.STARTED, { fermentId: "f-scoping-2", name: "No Steer", phaseCount: 1 })
		events.emit(FERMENT_EVENTS.SCOPING_COMPLETE, {
			fermentId: "f-scoping-2",
			name: "No Steer",
			proposeIterations: 0,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		const allRecords = logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})
		const rec = allRecords.find((r) => r.eventName === "ferment.scoping.complete")
		expect(rec).toBeDefined()
		const attrs = Object.fromEntries(
			(rec as NonNullable<typeof rec>).attributes.map((a) => [a.key, a.value.stringValue]),
		)
		expect(attrs.ferment_id).toBe("f-scoping-2")
		expect(attrs.session_id).toBeDefined()
		expect(attrs.steering_count).toBe("0")
		expect(attrs.block_retries).toBe("0")
	})

	it("draft resume preserves an existing scoping baseline and restores a missing one", async () => {
		const { handlers, events, api, ctx } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000)

		events.emit(FERMENT_EVENTS.STARTED, { fermentId: "same-process", name: "Same Process", phaseCount: 1 })
		now.mockReturnValue(5_000)
		events.emit(FERMENT_EVENTS.SCOPING_RESUMED, { fermentId: "same-process", startedAtMs: 4_000 })
		events.emit(FERMENT_EVENTS.SCOPING_RESUMED, { fermentId: "new-process", startedAtMs: 2_000 })
		now.mockReturnValue(10_000)
		events.emit(FERMENT_EVENTS.SCOPING_COMPLETE, {
			fermentId: "same-process",
			name: "Same Process",
			proposeIterations: 0,
		})
		events.emit(FERMENT_EVENTS.SCOPING_COMPLETE, {
			fermentId: "new-process",
			name: "New Process",
			proposeIterations: 0,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const records = fetchMock.mock.calls
			.filter(([url]: unknown[]) => String(url).includes("/logs"))
			.flatMap(([, opts]: unknown[]) => {
				const body = JSON.parse((opts as { body: string }).body)
				return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
					eventName: string
					attributes: Array<{ key: string; value: { stringValue: string } }>
				}>
			})
		const attrsFor = (fermentId: string) => {
			const record = records.find(
				(record) =>
					record.eventName === "ferment.scoping.complete" &&
					record.attributes.some((attr) => attr.key === "ferment_id" && attr.value.stringValue === fermentId),
			)
			return Object.fromEntries(record?.attributes.map((attr) => [attr.key, attr.value.stringValue]) ?? [])
		}

		expect(attrsFor("same-process").duration_ms).toBe("9000")
		expect(attrsFor("new-process").duration_ms).toBe("8000")
		expect(records.filter((record) => record.eventName === "ferment.started")).toHaveLength(1)
	})

	it("ferment:scoping_complete after STARTED with message_end → non-zero token deltas", async () => {
		const { handlers, events, api, ctx } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		// Simulate the permissions path: STARTED fires before scope.
		events.emit(FERMENT_EVENTS.STARTED, { fermentId: "f-perms", name: "Perms Plan", phaseCount: 0 })

		// Simulate token usage during scoping
		await getHandler(
			handlers,
			"message_end",
		)({
			message: {
				role: "assistant",
				model: "claude-sonnet-4-6",
				provider: "anthropic",
				timestamp: Date.now(),
				usage: { input: 300, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } },
			},
		})

		events.emit(FERMENT_EVENTS.SCOPING_COMPLETE, {
			fermentId: "f-perms",
			name: "Perms Plan",
			proposeIterations: 1,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		const allRecords = logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})
		const rec = allRecords.find((r) => r.eventName === "ferment.scoping.complete")
		expect(rec).toBeDefined()
		const attrs = Object.fromEntries(
			(rec as NonNullable<typeof rec>).attributes.map((a) => [a.key, a.value.stringValue]),
		)
		expect(attrs.ferment_id).toBe("f-perms")
		expect(attrs.session_id).toBeDefined()
		expect(Number.isFinite(Number(attrs.duration_ms))).toBe(true)
		// Token deltas should reflect the message_end usage
		expect(Number(attrs.delta_input_tokens)).toBe(300)
		expect(Number(attrs.delta_output_tokens)).toBe(100)
		expect(Number(attrs.delta_cost_usd)).toBeCloseTo(0.02, 5)
		// proposeIterations=1 → Math.max(0, 1-1) = 0 retries
		expect(attrs.block_retries).toBe("0")
	})

	it("ferment:user_unblocked → user.unblock_time with ferment_id, session_id and duration_ms", async () => {
		const { handlers, events, api, ctx } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")

		events.emit(FERMENT_EVENTS.USER_UNBLOCKED, {
			fermentId: "f-unblock",
			durationMs: 5000,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		const allRecords = logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})
		const rec = allRecords.find((r) => r.eventName === "user.unblock_time")
		expect(rec).toBeDefined()
		const attrs = Object.fromEntries(
			(rec as NonNullable<typeof rec>).attributes.map((a) => [a.key, a.value.stringValue]),
		)
		expect(attrs.ferment_id).toBe("f-unblock")
		expect(attrs.session_id).toBeDefined()
		expect(attrs.duration_ms).toBe("5000")
	})
})

// ---------------------------------------------------------------------------
// Bash-tool-guard domain event → OTLP log record tests
// ---------------------------------------------------------------------------

describe("bash-tool-guard telemetry via pi.events", () => {
	let fetchMock: ReturnType<typeof vi.fn>
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => "" })
		originalFetch = globalThis.fetch
		// biome-ignore lint/suspicious/noExplicitAny: test mock
		globalThis.fetch = fetchMock as any
	})

	afterEach(async () => {
		globalThis.fetch = originalFetch
		_resetSharedAccumulators()
		const { _resetFermentTrackingState, _getBashGuardCounts } = await import("./index.js")
		_resetFermentTrackingState()
		// Reset bash-guard counters by emitting zeros via the reset hook
		// (the counters reset on session_start; calling it clears state).
		vi.restoreAllMocks()
		// Force fresh state for next test by clearing module-level accumulators.
		// Direct access is not exposed; reset via the public reset path.
		expect(_getBashGuardCounts()).toBeDefined()
	})

	async function setup() {
		const { handlers, events, api, ctx } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)
		return { handlers, events }
	}

	function extractRecords() {
		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		return logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})
	}

	function attrsOf(rec: { attributes: Array<{ key: string; value: { stringValue: string } }> }) {
		return Object.fromEntries(rec.attributes.map((a) => [a.key, a.value.stringValue]))
	}

	it("bash_tool_guard:warn → bash_tool_guard.warn OTLP record with category, tool, count", async () => {
		const { handlers, events } = await setup()
		const { BASH_TOOL_GUARD_EVENTS } = await import("../bash-tool-guard-events.js")

		events.emit(BASH_TOOL_GUARD_EVENTS.WARN, {
			category: "read",
			tool: "cat",
			count: 1,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "bash_tool_guard.warn")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.category).toBe("read")
		expect(attrs.tool).toBe("cat")
		expect(attrs.count).toBe("1")
		// Raw command text must not leak into OTLP — only structured fields.
		expect(attrs.segment_preview).toBeUndefined()
		expect(attrs.matchedSegment).toBeUndefined()
	})

	it("bash_tool_guard:block → bash_tool_guard.block OTLP record with tool", async () => {
		const { handlers, events } = await setup()
		const { BASH_TOOL_GUARD_EVENTS } = await import("../bash-tool-guard-events.js")

		events.emit(BASH_TOOL_GUARD_EVENTS.BLOCK, {
			category: "edit",
			tool: "sed",
			count: 2,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "bash_tool_guard.block")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.category).toBe("edit")
		expect(attrs.tool).toBe("sed")
		expect(attrs.count).toBe("2")
		// Raw command text must not leak into OTLP — only structured fields.
		expect(attrs.segment_preview).toBeUndefined()
		expect(attrs.matchedSegment).toBeUndefined()
	})

	it("bash_tool_guard:allowed_by_user_request → OTLP record with tool", async () => {
		const { handlers, events } = await setup()
		const { BASH_TOOL_GUARD_EVENTS } = await import("../bash-tool-guard-events.js")

		events.emit(BASH_TOOL_GUARD_EVENTS.ALLOWED_BY_USER_REQUEST, {
			category: "read",
			tool: "cat",
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "bash_tool_guard.allowed_by_user_request")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.category).toBe("read")
		expect(attrs.tool).toBe("cat")
	})

	it("does NOT emit OTLP records when telemetry is disabled", async () => {
		const { handlers, events } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig({ enabled: false }))(handlers as unknown as ExtensionAPI)
		// Telemetry disabled → no OTLP fetch should occur when events fire.
		const { BASH_TOOL_GUARD_EVENTS } = await import("../bash-tool-guard-events.js")
		// Subscribers are NOT registered when config.enabled is false, so
		// emit() simply has no listeners and nothing reaches the network.
		events.emit(BASH_TOOL_GUARD_EVENTS.WARN, {
			category: "read",
			tool: "cat",
			count: 1,
		})
		expect(fetchMock).not.toHaveBeenCalled()
	})
})

describe("loop-guard telemetry via pi.events", () => {
	let fetchMock: ReturnType<typeof vi.fn>
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => "" })
		originalFetch = globalThis.fetch
		// biome-ignore lint/suspicious/noExplicitAny: test mock
		globalThis.fetch = fetchMock as any
	})

	afterEach(async () => {
		globalThis.fetch = originalFetch
		_resetSharedAccumulators()
		const { _resetFermentTrackingState } = await import("./index.js")
		_resetFermentTrackingState()
		vi.restoreAllMocks()
	})

	async function setup() {
		const { handlers, events, api, ctx } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)
		return { handlers, events }
	}

	function extractRecords() {
		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		return logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})
	}

	function attrsOf(rec: { attributes: Array<{ key: string; value: { stringValue: string } }> }) {
		return Object.fromEntries(rec.attributes.map((a) => [a.key, a.value.stringValue]))
	}

	/** Flush buffered OTLP log records by triggering session_shutdown. */
	async function flushTelemetry(handlers: Map<string, Handler[]>) {
		await getHandler(handlers, "session_shutdown")({ reason: "test" })
	}

	it("loop_guard:warn → loop_guard.warn OTLP record with detector, count, is_subagent", async () => {
		const { handlers, events } = await setup()
		const { LOOP_GUARD_EVENTS } = await import("../loop-guard-events.js")

		events.emit(LOOP_GUARD_EVENTS.WARN, {
			detector: "edit_run",
			count: 3,
			is_subagent: true,
		})
		await flushTelemetry(handlers)

		const rec = extractRecords().find((r) => r.eventName === "loop_guard.warn")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.detector).toBe("edit_run")
		expect(attrs.count).toBe("3")
		expect(attrs.is_subagent).toBe("true")
		// No raw args/command text must leak into OTLP.
		expect(attrs.reason).toBeUndefined()
		expect(attrs.toolArgs).toBeUndefined()
	})

	it("loop_guard:subagent_abort → loop_guard.subagent_abort OTLP record", async () => {
		const { handlers, events } = await setup()
		const { LOOP_GUARD_EVENTS } = await import("../loop-guard-events.js")

		events.emit(LOOP_GUARD_EVENTS.SUBAGENT_ABORT, {
			detector: "consecutive_identical",
			count: 1,
			is_subagent: true,
		})
		await flushTelemetry(handlers)

		const rec = extractRecords().find((r) => r.eventName === "loop_guard.subagent_abort")
		expect(rec).toBeDefined()
		const attrs = attrsOf(rec as NonNullable<typeof rec>)
		expect(attrs.detector).toBe("consecutive_identical")
		expect(attrs.count).toBe("1")
		expect(attrs.is_subagent).toBe("true")
	})

	it("does NOT emit OTLP records when telemetry is disabled", async () => {
		const { events } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig({ enabled: false }))({ on: vi.fn(), events } as unknown as ExtensionAPI)
		const { LOOP_GUARD_EVENTS } = await import("../loop-guard-events.js")
		events.emit(LOOP_GUARD_EVENTS.WARN, {
			detector: "edit_run",
			count: 1,
			is_subagent: false,
		})
		expect(fetchMock).not.toHaveBeenCalled()
	})
})

describe("subagent bash-clamp telemetry via pi.events", () => {
	let fetchMock: ReturnType<typeof vi.fn>
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => "" })
		originalFetch = globalThis.fetch
		globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
	})

	afterEach(async () => {
		globalThis.fetch = originalFetch
		_resetSharedAccumulators()
		const { _resetFermentTrackingState } = await import("./index.js")
		_resetFermentTrackingState()
		vi.restoreAllMocks()
	})

	async function setup(events = createMockEventBus()) {
		const { handlers, api, ctx } = createMockApi("test-session", events)
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)
		return { handlers, events }
	}

	/** Like setup(), but the instance is never bound (no session_start fired) —
	 *  reproduces the orphaned telemetry instance that agent-runner's second
	 *  loader.reload() creates: its pi.on handlers never dispatch, but its
	 *  pi.events channel subscription survives on the shared bus. */
	async function setupUnbound(events = createMockEventBus()) {
		const { handlers, api } = createMockApi("orphan-session", events)
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(api)
		return { handlers, events }
	}

	function extractRecords() {
		const logCalls = fetchMock.mock.calls.filter(([url]: unknown[]) => String(url).includes("/logs"))
		return logCalls.flatMap(([, opts]: unknown[]) => {
			const body = JSON.parse((opts as { body: string }).body)
			return body.resourceLogs[0].scopeLogs[0].logRecords as Array<{
				eventName: string
				attributes: Array<{ key: string; value: { stringValue: string } }>
			}>
		})
	}

	it("subagent_bash_clamp:clamped → subagent.bash_clamped OTLP record with structured attrs", async () => {
		const { handlers, events } = await setup()
		const { SUBAGENT_BASH_CLAMP_EVENTS } = await import("../agents/subagent-bash-clamp-events.js")

		events.emit(SUBAGENT_BASH_CLAMP_EVENTS.CLAMPED, {
			toolCallId: "tc-clamp-1",
			agentType: "general-purpose",
			reason: "budget_tail",
			requestedTimeoutS: 120,
			clampedToS: 10,
			remainingMs: 10_000,
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const rec = extractRecords().find((r) => r.eventName === "subagent.bash_clamped")
		expect(rec).toBeDefined()
		const attrs = Object.fromEntries(
			(rec as NonNullable<typeof rec>).attributes.map((a) => [a.key, a.value.stringValue]),
		)
		expect(attrs.agent_type).toBe("general-purpose")
		expect(attrs.reason).toBe("budget_tail")
		expect(attrs.requested_timeout_s).toBe("120")
		expect(attrs.clamped_to_s).toBe("10")
		expect(attrs.remaining_ms).toBe("10000")
		// No command text or tool args leak into OTLP.
		expect(attrs.command).toBeUndefined()
		expect(attrs.toolArgs).toBeUndefined()
	})

	it("a clamp-killed bash timeout produces no error record (reclassified as lifecycle)", async () => {
		const { handlers, events } = await setup()
		const { SUBAGENT_BASH_CLAMP_EVENTS } = await import("../agents/subagent-bash-clamp-events.js")

		events.emit(SUBAGENT_BASH_CLAMP_EVENTS.CLAMPED, {
			toolCallId: "tc-clamp-2",
			reason: "budget_exhausted",
			requestedTimeoutS: 120,
			clampedToS: 1,
			remainingMs: -250,
		})
		await getHandler(
			handlers,
			"tool_execution_start",
		)({
			toolCallId: "tc-clamp-2",
			toolName: "bash",
			args: { command: "sleep 5" },
		})
		await getHandler(
			handlers,
			"tool_execution_end",
		)({
			toolCallId: "tc-clamp-2",
			isError: true,
			result: { content: [{ type: "text", text: "Command timed out after 1 seconds" }] },
		})
		await getHandler(handlers, "session_shutdown")({ reason: "test" })

		const records = extractRecords()
		expect(records.find((r) => r.eventName === "subagent.bash_clamped")).toBeDefined()
		expect(records.find((r) => r.eventName === "command_executed")).toBeDefined()
		expect(records.find((r) => r.eventName === "error")).toBeUndefined()
	})

	it("does NOT emit OTLP records when telemetry is disabled", async () => {
		const { api, events } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig({ enabled: false }))(api)
		const { SUBAGENT_BASH_CLAMP_EVENTS } = await import("../agents/subagent-bash-clamp-events.js")
		events.emit(SUBAGENT_BASH_CLAMP_EVENTS.CLAMPED, {
			toolCallId: "tc-clamp-3",
			reason: "budget_tail",
			requestedTimeoutS: 120,
			clampedToS: 10,
			remainingMs: 9_000,
		})
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it("does not double-emit when the telemetry factory is loaded twice (orphaned instance never bound)", async () => {
		// agent-runner used to reload the child loader twice around bindExtensions; each
		// reload re-invokes the inline extension factories against the loader's
		// SHARED event bus. The first instance is bound to the session
		// (session_start fired); the second is orphaned — its pi.on handlers
		// never dispatch, but its channel subscription survives on the SAME bus.
		// One clamp emission on that shared bus must produce exactly one record:
		// the bound-instance guard suppresses the orphan's copy.
		const sharedBus = createMockEventBus()
		const bound = await setup(sharedBus)
		const orphan = await setupUnbound(sharedBus)
		const { SUBAGENT_BASH_CLAMP_EVENTS } = await import("../agents/subagent-bash-clamp-events.js")

		// ONE emission on the shared bus — both instances hear it.
		sharedBus.emit(SUBAGENT_BASH_CLAMP_EVENTS.CLAMPED, {
			toolCallId: "tc-clamp-shared",
			reason: "budget_tail",
			requestedTimeoutS: 120,
			clampedToS: 10,
			remainingMs: 10_000,
		})
		await getHandler(bound.handlers, "session_shutdown")({ reason: "test" })
		await getHandler(orphan.handlers, "session_shutdown")({ reason: "test" })

		const clamped = extractRecords().filter((r) => r.eventName === "subagent.bash_clamped")
		expect(clamped).toHaveLength(1)
	})
})

describe("workflow telemetry via pi.events", () => {
	let fetchMock: ReturnType<typeof vi.fn>
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => "" })
		originalFetch = globalThis.fetch
		// biome-ignore lint/suspicious/noExplicitAny: test mock
		globalThis.fetch = fetchMock as any
	})

	afterEach(async () => {
		globalThis.fetch = originalFetch
		_resetSharedAccumulators()
		const { _resetFermentTrackingState } = await import("./index.js")
		_resetFermentTrackingState()
		vi.restoreAllMocks()
	})

	async function setup() {
		const { handlers, events, api, ctx } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(api)
		await getHandler(handlers, "session_start")({}, ctx)
		return { handlers, events }
	}

	/** One record's attributes, looked up by its OTLP event name. */
	function attrsOf(eventName: string): Record<string, string> | undefined {
		return logEvents(fetchMock).find((record) => record.eventName === eventName)?.attrs
	}

	/** Flush buffered OTLP log records by triggering session_shutdown. */
	async function flushTelemetry(handlers: Map<string, Handler[]>) {
		await getHandler(handlers, "session_shutdown")({ reason: "test" })
	}

	it("one envelope subscription: every workflow event arrives through workflow:telemetry", async () => {
		const { handlers, events } = await setup()
		const { WORKFLOW_TELEMETRY_CHANNEL } = await import("./workflow-events.js")

		events.emit(WORKFLOW_TELEMETRY_CHANNEL, {
			event: "run_started",
			run_id: "workflow-demo-1a2b3c4d",
			workflow_name: "demo",
			at: "2026-01-01T00:00:00.000Z",
		})
		events.emit(WORKFLOW_TELEMETRY_CHANNEL, {
			event: "step_failed",
			run_id: "workflow-demo-1a2b3c4d",
			workflow_name: "demo",
			at: "2026-01-01T00:00:05.000Z",
			step_name: "gate",
			error: { message: "gate did not pass" },
			duration_ms: 5000,
		})
		await flushTelemetry(handlers)

		const started = attrsOf("workflow.run.started")
		expect(started?.run_id).toBe("workflow-demo-1a2b3c4d")
		expect(started?.workflow_name).toBe("demo")
		expect(started?.["session.id"]).toBeDefined()

		const failed = attrsOf("workflow.step.failed")
		expect(failed?.step_name).toBe("gate")
		expect(failed?.["error.message"]).toBe("gate did not pass")
		expect(failed?.duration_ms).toBe("5000")
	})

	it("does NOT emit OTLP records when telemetry is disabled", async () => {
		const { events } = createMockApi()
		const { default: ext } = await import("./index.js")
		ext(makeConfig({ enabled: false }))({ on: vi.fn(), events } as unknown as ExtensionAPI)
		const { WORKFLOW_TELEMETRY_CHANNEL } = await import("./workflow-events.js")
		events.emit(WORKFLOW_TELEMETRY_CHANNEL, {
			event: "run_started",
			run_id: "workflow-demo-1a2b3c4d",
			workflow_name: "demo",
			at: "2026-01-01T00:00:00.000Z",
		})
		expect(fetchMock).not.toHaveBeenCalled()
	})
})

describe("session isolation (concurrent instances)", () => {
	let fetchMock: ReturnType<typeof vi.fn>
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => "" })
		originalFetch = globalThis.fetch
		// biome-ignore lint/suspicious/noExplicitAny: test mock
		globalThis.fetch = fetchMock as any
	})

	afterEach(async () => {
		globalThis.fetch = originalFetch
		_resetSharedAccumulators()
		const { _resetFermentTrackingState } = await import("./index.js")
		_resetFermentTrackingState()
		vi.restoreAllMocks()
	})

	/** Create an instance bound to a session (session_start dispatched). */
	async function setupBound(sessionId: string, events = createMockEventBus()) {
		const mock = createMockApi(sessionId, events)
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(mock.api)
		await getHandler(mock.handlers, "session_start")({}, mock.ctx)
		return mock
	}

	function allRecords() {
		return logEvents(fetchMock)
	}

	it("attributes parent channel events to the parent session across a child's lifetime", async () => {
		const { BASH_TOOL_GUARD_EVENTS } = await import("../bash-tool-guard-events.js")
		const parent = await setupBound("parent-session")
		// Child session initializes AFTER the parent is bound — the
		// last-initialized global now points at the child, exactly like an
		// in-process subagent or a second ACP session.
		const child = await setupBound("child-session")

		// Parent events after child initialization
		parent.events.emit(BASH_TOOL_GUARD_EVENTS.WARN, {
			category: "interactive",
			tool: "bash",
			count: 1,
			interactive: false,
		})
		// Child event while the child is active
		child.events.emit(BASH_TOOL_GUARD_EVENTS.WARN, {
			category: "interactive",
			tool: "bash",
			count: 2,
			interactive: false,
		})
		// Parent event while the child is still active
		parent.events.emit(BASH_TOOL_GUARD_EVENTS.WARN, {
			category: "interactive",
			tool: "bash",
			count: 3,
			interactive: false,
		})

		// Child shuts down; the parent keeps emitting
		await getHandler(child.handlers, "session_shutdown")({ reason: "test" })
		parent.events.emit(BASH_TOOL_GUARD_EVENTS.BLOCK, {
			category: "destructive",
			tool: "bash",
			count: 4,
			interactive: false,
		})
		await getHandler(parent.handlers, "session_shutdown")({ reason: "test" })

		const records = allRecords()
		const warns = records.filter((r) => r.eventName === "bash_tool_guard.warn")
		expect(warns).toHaveLength(3)
		const sessionIds = warns.map((r) => r.attrs["session.id"])
		expect(sessionIds.filter((id) => id === "parent-session")).toHaveLength(2)
		expect(sessionIds.filter((id) => id === "child-session")).toHaveLength(1)

		const block = records.find((r) => r.eventName === "bash_tool_guard.block")
		expect(block?.attrs["session.id"]).toBe("parent-session")
	})

	it("keeps interleaved memory events on their originating sessions", async () => {
		const { MEMORY_TELEMETRY_CHANNEL } = await import("../memory/telemetry-events.js")
		const parent = await setupBound("parent-session")
		const child = await setupBound("child-session")

		parent.events.emit(MEMORY_TELEMETRY_CHANNEL, {
			event: "session_state",
			active: true,
			authoredEnabled: false,
			reason: "initial",
		})
		child.events.emit(MEMORY_TELEMETRY_CHANNEL, {
			event: "session_state",
			active: false,
			authoredEnabled: false,
			reason: "toggle",
		})

		await getHandler(parent.handlers, "session_shutdown")({ reason: "test" })
		await getHandler(child.handlers, "session_shutdown")({ reason: "test" })

		const records = allRecords().filter((record) => record.eventName === "memory.session_state")
		expect(records).toHaveLength(2)
		expect(records.find((record) => record.attrs["session.id"] === "parent-session")?.attrs.active).toBe("true")
		expect(records.find((record) => record.attrs["session.id"] === "child-session")?.attrs.active).toBe("false")
	})

	it("keeps interleaved ferment phase tracking and token deltas per session", async () => {
		const { FERMENT_EVENTS } = await import("../ferment/domain-events.js")
		const { _getTelemetryCtx } = await import("./index.js")
		const a = await setupBound("session-a")
		const b = await setupBound("session-b")

		// Session A starts a phase, burns 1000 output tokens, completes it.
		a.events.emit(FERMENT_EVENTS.PHASE_STARTED, {
			fermentId: "ferment-a",
			phaseId: "ph-1",
			phaseIndex: 1,
			phaseName: "Build",
		})
		// The process-level accumulator is shared by design (monotonic flush
		// totals); token deltas come from snapshot timing per session.
		const shared = _getTelemetryCtx()?.cumulative
		if (!shared) throw new Error("no telemetry context for accumulator access")
		shared.tokensByModel["test-model"] = { input: 0, output: 1000, cacheRead: 0, cacheWrite: 0 }
		a.events.emit(FERMENT_EVENTS.PHASE_COMPLETED, {
			fermentId: "ferment-a",
			phaseId: "ph-1",
			phaseIndex: 1,
			phaseName: "Build",
		})

		// Session B interleaves its own phase with different token totals.
		b.events.emit(FERMENT_EVENTS.PHASE_STARTED, {
			fermentId: "ferment-b",
			phaseId: "ph-1",
			phaseIndex: 1,
			phaseName: "Test",
		})
		shared.tokensByModel["test-model"].output += 500
		b.events.emit(FERMENT_EVENTS.PHASE_COMPLETED, {
			fermentId: "ferment-b",
			phaseId: "ph-1",
			phaseIndex: 1,
			phaseName: "Test",
		})

		// Permission + workflow events interleave between the two sessions.
		const { PERMISSION_EVENTS } = await import("../permissions/permissions-events.js")
		const { WORKFLOW_TELEMETRY_CHANNEL } = await import("./workflow-events.js")
		a.events.emit(PERMISSION_EVENTS.TOOL_DECISION, {
			toolCallId: "tc-a",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "allow_once",
			permissionMode: "default",
		})
		b.events.emit(WORKFLOW_TELEMETRY_CHANNEL, {
			event: "run_started",
			run_id: "wf-b",
			workflow_name: "demo",
			at: "2026-01-01T00:00:00.000Z",
		})

		await getHandler(a.handlers, "session_shutdown")({ reason: "test" })
		await getHandler(b.handlers, "session_shutdown")({ reason: "test" })

		const records = allRecords()
		const phaseA = records.find((r) => r.eventName === "ferment.phase.completed" && r.attrs.ferment_id === "ferment-a")
		expect(phaseA?.attrs["session.id"]).toBe("session-a")
		expect(phaseA?.attrs.delta_output_tokens).toBe("1000")

		const phaseB = records.find((r) => r.eventName === "ferment.phase.completed" && r.attrs.ferment_id === "ferment-b")
		expect(phaseB?.attrs["session.id"]).toBe("session-b")
		expect(phaseB?.attrs.delta_output_tokens).toBe("500")

		const decision = records.find((r) => r.eventName === "claude_code.tool_decision")
		expect(decision?.attrs["session.id"]).toBe("session-a")
		const wf = records.find((r) => r.eventName === "workflow.run.started")
		expect(wf?.attrs["session.id"]).toBe("session-b")
	})

	it("scopes ferment v2 context enrichment to the session that changed it", async () => {
		const { FERMENT_V2_EVENTS } = await import("../ferment-v2/domain-events.js")
		const { BASH_TOOL_GUARD_EVENTS } = await import("../bash-tool-guard-events.js")
		const a = await setupBound("session-a")
		const b = await setupBound("session-b")

		// Session A activates a ferment v2 context…
		a.events.emit(FERMENT_V2_EVENTS.CONTEXT_CHANGED, { fermentV2Id: "fv2-a", revision: 3, status: "active" })
		// …then both sessions emit an ambient event. Only A's record carries
		// the v2 identity; the old module global stamped it onto every
		// session's records.
		a.events.emit(BASH_TOOL_GUARD_EVENTS.WARN, {
			category: "interactive",
			tool: "bash",
			count: 1,
			interactive: false,
		})
		b.events.emit(BASH_TOOL_GUARD_EVENTS.WARN, {
			category: "interactive",
			tool: "bash",
			count: 1,
			interactive: false,
		})

		await getHandler(a.handlers, "session_shutdown")({ reason: "test" })
		await getHandler(b.handlers, "session_shutdown")({ reason: "test" })

		const records = allRecords().filter((r) => r.eventName === "bash_tool_guard.warn")
		const recA = records.find((r) => r.attrs["session.id"] === "session-a")
		const recB = records.find((r) => r.attrs["session.id"] === "session-b")
		expect(recA?.attrs.ferment_v2_id).toBe("fv2-a")
		expect(recA?.attrs.session_type).toBe("ferment")
		expect(recB?.attrs.ferment_v2_id).toBeUndefined()
		expect(recB?.attrs.session_type).toBe("coding")
	})

	it("trackSubagentSpawned with a replaced session ctx neither throws nor emits", async () => {
		const { trackSubagentSpawned } = await import("./index.js")
		const parent = await setupBound("parent-session")

		// A session replaced while the subagent waited to start: every read
		// of the old ctx throws. The hook is invoked fire-and-forget, so an
		// unguarded throw took down the whole process.
		const staleCtx = {
			get sessionManager(): never {
				throw new Error("This extension ctx is stale after session replacement or reload.")
			},
		} as unknown as Parameters<typeof trackSubagentSpawned>[1]

		await expect(
			trackSubagentSpawned({ id: "agent-1", type: "General-Purpose", description: "stale" }, staleCtx),
		).resolves.toBeUndefined()

		// And the parent session's records were not polluted either.
		await getHandler(parent.handlers, "session_shutdown")({ reason: "test" })
		const spawned = allRecords().filter((r) => r.eventName === "subagent.spawned")
		expect(spawned).toHaveLength(0)
	})

	it("an unreadable session id emits nothing instead of falling back to the last-started session", async () => {
		const { trackRemoteExecution } = await import("./index.js")
		const parent = await setupBound("parent-session")
		const child = await setupBound("child-session")

		// The guarded read yields undefined for a replaced session — the
		// emission must skip, not land on the child (last initialized).
		trackRemoteExecution("started", "plan", undefined, undefined)

		await getHandler(parent.handlers, "session_shutdown")({ reason: "test" })
		await getHandler(child.handlers, "session_shutdown")({ reason: "test" })
		const started = allRecords().filter((r) => r.eventName === "remote_execution.started")
		expect(started).toHaveLength(0)
	})

	it("an explicit session-id miss does not fall back to another session", async () => {
		const { resolveSessionTelemetryCtx, trackRemoteExecution } = await import("./index.js")
		const parent = await setupBound("parent-session")
		const child = await setupBound("child-session")

		// A closed/unregistered session resolves to undefined — NOT to the
		// last-initialized global (here: the child).
		expect(resolveSessionTelemetryCtx("closed-session")).toBeUndefined()

		// A late callback surviving its session therefore emits nothing
		// rather than landing on the child's records.
		trackRemoteExecution("started", "plan", undefined, "closed-session")
		await getHandler(parent.handlers, "session_shutdown")({ reason: "test" })
		await getHandler(child.handlers, "session_shutdown")({ reason: "test" })

		const started = allRecords().filter((r) => r.eventName === "remote_execution.started")
		expect(started).toHaveLength(0)
	})

	it("ratings with unreadable session ids do not emit into another live session", async () => {
		const { trackFeedback, trackModelSwitchFeedback } = await import("./index.js")
		const parent = await setupBound("parent-session")
		const child = await setupBound("child-session")

		trackFeedback({ sentiment: "positive", reason: "Helpful", reasonType: "freeform", sessionId: undefined })
		trackModelSwitchFeedback({ reason: "Too slow", modelName: "Model", modelId: "model", sessionId: undefined })

		await getHandler(parent.handlers, "session_shutdown")({ reason: "test" })
		await getHandler(child.handlers, "session_shutdown")({ reason: "test" })
		expect(allRecords().filter((record) => record.eventName === "survey_answered")).toHaveLength(0)
	})

	it("resolves session-scoped track* helpers to the originating session's instance", async () => {
		const { resolveSessionTelemetryCtx, trackRemoteExecution } = await import("./index.js")
		// Only the parent is bound here — the child below will steal the
		// last-initialized global.
		const parent = await setupBound("parent-session")
		const child = await setupBound("child-session")

		// The registry resolves the parent by session id even though the
		// child initialized last.
		expect(resolveSessionTelemetryCtx("parent-session")).not.toBe(resolveSessionTelemetryCtx("child-session"))
		expect(resolveSessionTelemetryCtx("parent-session")?.piSessionId).toBe("parent-session")

		trackRemoteExecution("started", "plan", undefined, "parent-session")
		await getHandler(parent.handlers, "session_shutdown")({ reason: "test" })
		await getHandler(child.handlers, "session_shutdown")({ reason: "test" })

		const started = allRecords().find((r) => r.eventName === "remote_execution.started")
		expect(started?.attrs["session.id"]).toBe("parent-session")
	})

	it("one clamp emission on a shared bus reaches one subscriber (bound + orphan)", async () => {
		// Real shape of the pre-fix bug: two telemetry instances subscribed to
		// ONE event bus (the loader's), one bound, one orphaned by a second
		// reload. ONE emission must produce exactly one record.
		const { SUBAGENT_BASH_CLAMP_EVENTS } = await import("../agents/subagent-bash-clamp-events.js")
		const sharedBus = createMockEventBus()
		const bound = await setupBound("bound-session", sharedBus)
		const { default: ext } = await import("./index.js")
		const orphan = createMockApi("orphan-session", sharedBus)
		ext(makeConfig())(orphan.api)

		sharedBus.emit(SUBAGENT_BASH_CLAMP_EVENTS.CLAMPED, {
			toolCallId: "tc-shared-1",
			agentType: "general-purpose",
			reason: "budget_tail",
			requestedTimeoutS: 120,
			clampedToS: 10,
			remainingMs: 10_000,
		})
		await getHandler(bound.handlers, "session_shutdown")({ reason: "test" })
		await getHandler(orphan.handlers, "session_shutdown")({ reason: "test" })

		const clamped = allRecords().filter((r) => r.eventName === "subagent.bash_clamped")
		expect(clamped).toHaveLength(1)
		expect(clamped[0]?.attrs["session.id"]).toBe("bound-session")
	})
})

describe("settings watcher lifecycle (bound to the session)", () => {
	let fetchMock: ReturnType<typeof vi.fn>
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => "" })
		originalFetch = globalThis.fetch
		// biome-ignore lint/suspicious/noExplicitAny: test mock
		globalThis.fetch = fetchMock as any
		settingsWatcher.reset()
	})

	afterEach(async () => {
		globalThis.fetch = originalFetch
		_resetSharedAccumulators()
		const { _resetFermentTrackingState } = await import("./index.js")
		_resetFermentTrackingState()
		vi.restoreAllMocks()
	})

	async function createInstance(sessionId: string) {
		const mock = createMockApi(sessionId)
		const { default: ext } = await import("./index.js")
		ext(makeConfig())(mock.api)
		return mock
	}

	it("an unbound instance attaches no settings watcher and emits no config_changed", async () => {
		await createInstance("unbound-session")

		expect(settingsWatcher.state.starts).toBe(0)
		// Even a stray emission from outside would have no live listener.
		settingsWatcher.emit("config_changed", { key: "theme", value: "dark" })
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it("a bound instance attaches exactly one watcher at session_start", async () => {
		const mock = await createInstance("watched-session")
		// Factory evaluation alone must not attach anything.
		expect(settingsWatcher.state.starts).toBe(0)

		await getHandler(mock.handlers, "session_start")({}, mock.ctx)
		expect(settingsWatcher.state.starts).toBe(1)
		expect(settingsWatcher.state.liveEmits).toHaveLength(1)
	})

	it("repeated session starts replace the watcher instead of accumulating", async () => {
		const mock = await createInstance("watched-session")
		await getHandler(mock.handlers, "session_start")({}, mock.ctx)
		await getHandler(mock.handlers, "session_start")({}, mock.ctx)

		expect(settingsWatcher.state.starts).toBe(2)
		expect(settingsWatcher.state.stops).toBe(1)
		expect(settingsWatcher.state.liveEmits).toHaveLength(1)
	})

	it("session shutdown stops the watcher and clears it before flushing", async () => {
		const mock = await createInstance("watched-session")
		await getHandler(mock.handlers, "session_start")({}, mock.ctx)
		await getHandler(mock.handlers, "session_shutdown")({ reason: "test" })

		expect(settingsWatcher.state.stops).toBe(1)
		expect(settingsWatcher.state.liveEmits).toHaveLength(0)

		// A late settings change (or a pending debounce firing late) reaches
		// nobody: the emit callback was detached at shutdown.
		settingsWatcher.emit("config_changed", { key: "theme", value: "dark" })
		const changed = logEvents(fetchMock).filter((r) => r.eventName === "config_changed")
		expect(changed).toHaveLength(0)
	})

	it("settings changes are attributed to the bound session", async () => {
		const mock = await createInstance("watched-session")
		await getHandler(mock.handlers, "session_start")({}, mock.ctx)

		settingsWatcher.emit("config_changed", { key: "theme", value: "dark" })
		await getHandler(mock.handlers, "session_shutdown")({ reason: "test" })

		const changed = logEvents(fetchMock).find((r) => r.eventName === "config_changed")
		expect(changed).toBeDefined()
		expect(changed?.attrs["session.id"]).toBe("watched-session")
		expect(changed?.attrs.key).toBe("theme")
		expect(changed?.attrs.value).toBe("dark")
	})
})
