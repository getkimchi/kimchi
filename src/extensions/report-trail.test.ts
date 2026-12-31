import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { afterEach, describe, expect, it, vi } from "vitest"
import { resetSessionTrailForTests, sessionSnapshot } from "../reporting/session-trail.js"
import { createContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { createReportTrailExtension } from "./report-trail.js"

const SESSION_ID = "00000000-0000-4000-8000-000000000001"

type Tools = ReturnType<ExtensionAPI["getAllTools"]>

function harness(options: { subagent?: boolean; model?: ExtensionContext["model"] } = {}) {
	const api = createExtensionApi()
	const ctx = createContext({
		sessionManager: { getSessionId: () => SESSION_ID },
		model: options.model ?? { id: "kimi-k3.1-pro", provider: "kimchi-dev" },
		getContextUsage: () => ({ percent: 41.6 }),
	})
	createReportTrailExtension({ subagent: options.subagent ?? false })(api.api)

	async function emit<E>(event: string, payload: E, context: ExtensionContext = ctx) {
		return api.getHandler(event)(payload, context)
	}

	function setTools(tools: Tools) {
		vi.mocked(api.api.getAllTools).mockReturnValue(tools)
	}

	return { api, ctx, emit, setTools }
}

function tool(name: string, path: string, namespace?: string): Tools[number] {
	return {
		name,
		namespace,
		sourceInfo: { path, source: "test", scope: "temporary", origin: "top-level" },
	} as Tools[number]
}

afterEach(() => {
	resetSessionTrailForTests()
	vi.restoreAllMocks()
})

describe("report trail extension", () => {
	it("records every declared lifecycle event and its counters", async () => {
		const subject = harness()
		subject.setTools([tool("bash", "builtin:bash")])

		await subject.emit("turn_start", { turnIndex: 0 })
		await subject.emit("tool_execution_end", { toolName: "bash", isError: true, durationMs: 12.6 })
		await subject.emit("after_provider_response", { status: 503 })
		await subject.emit("model_select", {
			model: { id: "kimi-k3.1-pro", provider: "kimchi-dev" },
		})
		await subject.emit("thinking_level_select", { level: "high" })
		await subject.emit("session_compact", { reason: "threshold", willRetry: true })
		await subject.emit("session_compact_failed", {})
		await subject.emit("agent_settled", { aborted: false })

		const snapshot = sessionSnapshot(SESSION_ID)
		expect(snapshot.session).toEqual({
			model: "kimi-k3.1-pro",
			thirdPartyProvider: false,
			thinkingLevel: "high",
			subagent: false,
			turnCount: 1,
			toolCount: 1,
			toolFailures: 1,
			compactions: 1,
			contextPercent: 42,
		})
		expect(snapshot.trail).toEqual([
			{ at: expect.any(String), kind: "turn_started", values: {} },
			{ at: expect.any(String), kind: "tool", values: { name: "bash", ok: false, durationMs: 13 } },
			{ at: expect.any(String), kind: "model_response", values: { status: 503 } },
			{ at: expect.any(String), kind: "model_changed", values: {} },
			{ at: expect.any(String), kind: "compaction", values: { reason: "threshold", willRetry: true } },
			{ at: expect.any(String), kind: "compaction_failed", values: {} },
			{ at: expect.any(String), kind: "run_settled", values: { aborted: false } },
		])
	})

	it("records only the numeric status from a failed response when the response callback is unavailable", async () => {
		const subject = harness()
		const seed = ["private", "failed", "response", "seed"].join("-")
		await subject.emit("message_end", {
			message: { role: "assistant", stopReason: "error", errorMessage: `400 Bad Request ${seed}` },
		})

		const snapshot = sessionSnapshot(SESSION_ID)
		expect(snapshot.trail).toEqual([{ at: expect.any(String), kind: "model_response", values: { status: 400 } }])
		expect(JSON.stringify(snapshot)).not.toContain(seed)
	})

	it("reduces tool identity to an own name, mcp, or third_party", async () => {
		const subject = harness()
		subject.setTools([
			tool("bash", "<inline:report-trail-test"),
			tool("Agent", "<inline:report-trail-test"),
			tool("docs_search", "builtin:mcp", "docs"),
			tool("mcp__docs__search", "builtin:mcp"),
		])

		for (const toolName of ["bash", "Agent", "docs_search", "mcp__docs__search", "not_registered"]) {
			await subject.emit("tool_execution_end", { toolName, isError: false })
		}

		expect(sessionSnapshot(SESSION_ID).trail?.map((step) => step.values.name)).toEqual([
			"bash",
			"Agent",
			"mcp",
			"mcp",
			"third_party",
		])
	})

	it("records an unlisted inline tool as other without its name", async () => {
		const subject = harness()
		const seed = ["create", "issue", "seed"].join("_")
		subject.setTools([tool(seed, "<inline:report-trail-test")])

		await subject.emit("tool_execution_end", { toolName: seed, isError: false })

		const snapshot = sessionSnapshot(SESSION_ID)
		expect(snapshot.trail?.map((step) => step.values.name)).toEqual(["other"])
		expect(JSON.stringify(snapshot)).not.toContain(seed)
	})

	it("records a file-based tool with an own tool name as third_party", async () => {
		const subject = harness()
		subject.setTools([tool("bash", ["/tmp", "external.ts"].join("/"))])

		await subject.emit("tool_execution_end", { toolName: "bash", isError: false })

		expect(sessionSnapshot(SESSION_ID).trail?.map((step) => step.values.name)).toEqual(["third_party"])
	})

	it("keeps only own catalogue model ids and marks other providers", async () => {
		const subject = harness()
		await subject.emit("turn_start", {})
		expect(sessionSnapshot(SESSION_ID).session).toMatchObject({
			model: "kimi-k3.1-pro",
			thirdPartyProvider: false,
		})

		const modelSeed = ["private", "external", "model", "seed"].join("-")
		await subject.emit("model_select", {
			model: { id: modelSeed, provider: ["third", "party"].join("-") },
		})
		const snapshot = sessionSnapshot(SESSION_ID)
		expect(snapshot.session?.thirdPartyProvider).toBe(true)
		expect(snapshot.session?.model).toBeUndefined()
		expect(JSON.stringify(snapshot)).not.toContain(modelSeed)
	})

	it("forgets the session on shutdown", async () => {
		const subject = harness()
		await subject.emit("turn_start", {})
		expect(sessionSnapshot(SESSION_ID)).not.toEqual({})
		await subject.emit("session_shutdown", {})
		expect(sessionSnapshot(SESSION_ID)).toEqual({})
	})

	it("contains malformed events and tool discovery failures", async () => {
		const subject = harness()
		vi.mocked(subject.api.api.getAllTools).mockImplementation(() => {
			throw new Error("unavailable")
		})
		for (const event of [
			"turn_start",
			"tool_execution_end",
			"after_provider_response",
			"model_select",
			"thinking_level_select",
			"session_compact",
			"session_compact_failed",
			"agent_settled",
		]) {
			await expect(subject.emit(event, {})).resolves.toBeUndefined()
		}
		expect(sessionSnapshot(SESSION_ID).trail?.find((step) => step.kind === "tool")?.values.name).toBe("third_party")
		await expect(subject.emit("session_shutdown", {})).resolves.toBeUndefined()
	})
})
