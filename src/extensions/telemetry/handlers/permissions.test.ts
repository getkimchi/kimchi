import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TelemetryConfig } from "../../../config.js"
import type { ClassifierFailureCode } from "../../permissions/types.js"
import { logEvents } from "./../otlp-test-utils.js"
import { TelemetryContext } from "./../session-context.js"
import {
	CLASSIFIER_CALL_COMPLETED_EVENT,
	handleClassifierCallCompleted,
	handleToolDecision,
	TOOL_DECISION_EVENT,
} from "./permissions.js"

function makeConfig(): TelemetryConfig {
	return {
		enabled: true,
		endpoint: "http://localhost:4318/v1/logs",
		metricsEndpoint: "http://localhost:4318/v1/metrics",
		headers: {},
		apiKey: "",
	}
}

describe("handleToolDecision", () => {
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		originalFetch = globalThis.fetch
		globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 })
	})

	afterEach(() => {
		globalThis.fetch = originalFetch
	})

	it("emits claude_code.tool_decision with decision attrs, preserving origin source", async () => {
		const ctx = new TelemetryContext(makeConfig())
		handleToolDecision(ctx, {
			toolCallId: "tc-1",
			toolName: "bash",
			decision: "reject",
			sourceDetail: "deny",
			permissionMode: "default",
		})

		ctx.flushLogBuffer()

		let event: ReturnType<typeof logEvents>[number] | undefined
		await vi.waitFor(() => {
			event = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).find((e) => e.eventName === TOOL_DECISION_EVENT)
			expect(event).toBeDefined()
		})
		expect(event?.attrs.tool_name).toBe("bash")
		expect(event?.attrs.tool_use_id).toBe("tc-1")
		expect(event?.attrs.decision).toBe("reject")
		expect(event?.attrs.decision_source).toBe("user_reject")
		expect(event?.attrs.source_detail).toBe("deny")
		expect(event?.attrs.permission_mode).toBe("default")
		// Common origin attr must stay "cli" — the decision origin moved to
		// decision_source because emit() spreads origin source after event attrs.
		expect(event?.attrs.source).toBe("cli")
	})

	it("maps every source detail onto the official decision_source vocabulary", async () => {
		const ctx = new TelemetryContext(makeConfig())
		const cases = [
			["yolo_bypass", "config"],
			["yolo_hard_block", "config"],
			["no_ui", "config"],
			["bundled_skill_cli", "config"],
			["bundled_skill_dir_deny", "config"],
			["bridge_bundle_dir_deny", "config"],
			["mcp_gateway_readonly", "config"],
			["mcp_readonly_annotation", "config"],
			["classifier", "hook"],
			["allow_once", "user_temporary"],
			["allow_remember_wildcard", "user_permanent"],
			["deny_with_feedback", "user_reject"],
			["abort", "user_abort"],
		] as const
		for (const [sourceDetail] of cases) {
			handleToolDecision(ctx, {
				toolCallId: `tc-${sourceDetail}`,
				toolName: "bash",
				decision: "accept",
				sourceDetail,
				permissionMode: "auto",
			})
		}

		ctx.flushLogBuffer()

		await vi.waitFor(() => {
			const events = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
				(e) => e.eventName === TOOL_DECISION_EVENT,
			)
			expect(events).toHaveLength(cases.length)
		})
		const events = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
			(e) => e.eventName === TOOL_DECISION_EVENT,
		)
		for (const [sourceDetail, decisionSource] of cases) {
			const event = events.find((e) => e.attrs.source_detail === sourceDetail)
			expect(event?.attrs.decision_source).toBe(decisionSource)
		}
	})

	it("exports both MCP source details with config decision_source", async () => {
		const ctx = new TelemetryContext(makeConfig())
		for (const sourceDetail of ["mcp_gateway_readonly", "mcp_readonly_annotation"] as const) {
			handleToolDecision(ctx, {
				toolCallId: `tc-${sourceDetail}`,
				toolName: "mcp",
				decision: "accept",
				sourceDetail,
				permissionMode: "auto",
			})
		}

		ctx.flushLogBuffer()

		await vi.waitFor(() => {
			const events = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
				(e) => e.eventName === TOOL_DECISION_EVENT,
			)
			expect(events).toHaveLength(2)
		})
		const events = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
			(e) => e.eventName === TOOL_DECISION_EVENT,
		)
		for (const sourceDetail of ["mcp_gateway_readonly", "mcp_readonly_annotation"]) {
			expect(events.find((event) => event.attrs.source_detail === sourceDetail)?.attrs).toMatchObject({
				source_detail: sourceDetail,
				decision_source: "config",
				decision: "accept",
				permission_mode: "auto",
			})
		}
	})

	it("reports the requested virtual id for a routed-virtual session", async () => {
		// Under backend routing the assistant message keeps the requested virtual
		// id in `message.model` (the concrete pick lives in `responseModel`), so
		// `currentModel` IS the user's selection — `auto` or `auto-beta` — and the
		// accept-rate record reports it verbatim.
		const ctx = new TelemetryContext(makeConfig())
		ctx.currentModel = "auto-beta"
		handleToolDecision(ctx, {
			toolCallId: "tc-routed",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "allow_once",
			permissionMode: "default",
		})

		ctx.flushLogBuffer()

		let event: ReturnType<typeof logEvents>[number] | undefined
		await vi.waitFor(() => {
			event = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).find((e) => e.eventName === TOOL_DECISION_EVENT)
			expect(event).toBeDefined()
		})
		expect(event?.attrs.model).toBe("auto-beta")
	})

	it("reports the concrete model for manual selections", async () => {
		const ctx = new TelemetryContext(makeConfig())
		ctx.currentModel = "kimi-k2.6"
		handleToolDecision(ctx, {
			toolCallId: "tc-manual",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "allow_once",
			permissionMode: "default",
		})

		ctx.flushLogBuffer()

		let event: ReturnType<typeof logEvents>[number] | undefined
		await vi.waitFor(() => {
			event = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).find((e) => e.eventName === TOOL_DECISION_EVENT)
			expect(event).toBeDefined()
		})
		expect(event?.attrs.model).toBe("kimi-k2.6")
	})

	it("forwards mode-flap diagnostics: repeated-source count and a validated, sorted, deduplicated source set", async () => {
		const ctx = new TelemetryContext(makeConfig())
		handleToolDecision(ctx, {
			toolCallId: "tc-flap",
			toolName: "bash",
			decision: "reject",
			sourceDetail: "mode_flap",
			permissionMode: "default",
			modeFlap: {
				// Repeated sources are counted per dismissal (4) but exported as a
				// sorted, deduplicated set bounded by the enum size.
				modeChangeCount: 4,
				modeChangeSources: ["controller", "user_shift_tab", "controller", "questionnaire_promotion"],
			},
		})

		ctx.flushLogBuffer()

		let event: ReturnType<typeof logEvents>[number] | undefined
		await vi.waitFor(() => {
			event = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).find((e) => e.eventName === TOOL_DECISION_EVENT)
			expect(event).toBeDefined()
		})
		expect(event?.attrs.source_detail).toBe("mode_flap")
		expect(event?.attrs.mode_change_count).toBe("4")
		expect(event?.attrs.mode_change_sources).toBe("controller,questionnaire_promotion,user_shift_tab")
	})

	it("drops out-of-contract mode-change sources instead of exporting them", async () => {
		const ctx = new TelemetryContext(makeConfig())
		handleToolDecision(ctx, {
			toolCallId: "tc-flap-bad",
			toolName: "bash",
			decision: "reject",
			sourceDetail: "mode_flap",
			permissionMode: "default",
			modeFlap: {
				modeChangeCount: 2,
				modeChangeSources: ["controller", "not-a-real-reason"],
			},
		})
		// modeFlap diagnostics on non-mode-flap decisions are not forwarded.
		handleToolDecision(ctx, {
			toolCallId: "tc-flap-other",
			toolName: "bash",
			decision: "reject",
			sourceDetail: "plan_gate",
			permissionMode: "plan",
			modeFlap: { modeChangeCount: 9, modeChangeSources: ["controller"] },
		})

		ctx.flushLogBuffer()

		await vi.waitFor(() => {
			const events = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
				(e) => e.eventName === TOOL_DECISION_EVENT,
			)
			expect(events).toHaveLength(2)
		})
		const events = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
			(e) => e.eventName === TOOL_DECISION_EVENT,
		)
		const flap = events.find((e) => e.attrs.tool_use_id === "tc-flap-bad")
		expect(flap?.attrs.mode_change_sources).toBe("controller")
		expect(flap?.attrs.mode_change_count).toBe("2")
		const other = events.find((e) => e.attrs.tool_use_id === "tc-flap-other")
		expect(other?.attrs.mode_change_count).toBeUndefined()
		expect(other?.attrs.mode_change_sources).toBeUndefined()
	})

	it("forwards the classifier's verdict and risk score on classifier decisions", async () => {
		const ctx = new TelemetryContext(makeConfig())
		handleToolDecision(ctx, {
			toolCallId: "tc-safe",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "classifier",
			permissionMode: "auto",
			classifier: { verdict: "safe", riskScore: "low" },
		})
		handleToolDecision(ctx, {
			toolCallId: "tc-low",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "classifier",
			permissionMode: "auto",
			classifier: { verdict: "requires-confirmation", riskScore: "low" },
		})
		handleToolDecision(ctx, {
			toolCallId: "tc-blocked",
			toolName: "bash",
			decision: "reject",
			sourceDetail: "classifier_no_ui",
			permissionMode: "auto",
			classifier: { verdict: "requires-confirmation" },
		})

		ctx.flushLogBuffer()

		await vi.waitFor(() => {
			const events = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
				(e) => e.eventName === TOOL_DECISION_EVENT,
			)
			expect(events).toHaveLength(3)
		})
		const events = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
			(e) => e.eventName === TOOL_DECISION_EVENT,
		)
		const safe = events.find((e) => e.attrs.tool_use_id === "tc-safe")
		expect(safe?.attrs.source_detail).toBe("classifier")
		expect(safe?.attrs.classifier_verdict).toBe("safe")
		expect(safe?.attrs.classifier_risk_score).toBe("low")
		const low = events.find((e) => e.attrs.tool_use_id === "tc-low")
		expect(low?.attrs.source_detail).toBe("classifier")
		expect(low?.attrs.classifier_verdict).toBe("requires-confirmation")
		expect(low?.attrs.classifier_risk_score).toBe("low")
		const blocked = events.find((e) => e.attrs.tool_use_id === "tc-blocked")
		expect(blocked?.attrs.source_detail).toBe("classifier_no_ui")
		expect(blocked?.attrs.classifier_verdict).toBe("requires-confirmation")
		expect(blocked?.attrs.classifier_risk_score).toBeUndefined()
	})

	it("keeps the classifier facts on prompted medium-risk outcomes", async () => {
		const ctx = new TelemetryContext(makeConfig())
		const facts = { verdict: "requires-confirmation", riskScore: "medium" }
		handleToolDecision(ctx, {
			toolCallId: "tc-allow-once",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "allow_once",
			permissionMode: "auto",
			classifier: facts,
		})
		handleToolDecision(ctx, {
			toolCallId: "tc-allow-remember",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "allow_remember",
			permissionMode: "auto",
			classifier: facts,
		})
		handleToolDecision(ctx, {
			toolCallId: "tc-allow-wildcard",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "allow_remember_wildcard",
			permissionMode: "auto",
			classifier: facts,
		})
		handleToolDecision(ctx, {
			toolCallId: "tc-deny",
			toolName: "bash",
			decision: "reject",
			sourceDetail: "deny",
			permissionMode: "auto",
			classifier: facts,
		})
		handleToolDecision(ctx, {
			toolCallId: "tc-deny-feedback",
			toolName: "bash",
			decision: "reject",
			sourceDetail: "deny_with_feedback",
			permissionMode: "auto",
			classifier: facts,
		})
		handleToolDecision(ctx, {
			toolCallId: "tc-denied-client",
			toolName: "bash",
			decision: "reject",
			sourceDetail: "denied_by_client",
			permissionMode: "auto",
			classifier: facts,
		})
		handleToolDecision(ctx, {
			toolCallId: "tc-abort",
			toolName: "bash",
			decision: "reject",
			sourceDetail: "abort",
			permissionMode: "auto",
			classifier: facts,
		})
		handleToolDecision(ctx, {
			toolCallId: "tc-elsewhere",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "another_session",
			permissionMode: "auto",
			classifier: facts,
		})
		// A prompted outcome with an invalid score keeps the verdict and drops
		// the score, exactly like the automatic classifier decisions.
		handleToolDecision(ctx, {
			toolCallId: "tc-bad-score",
			toolName: "bash",
			decision: "reject",
			sourceDetail: "deny",
			permissionMode: "auto",
			classifier: { verdict: "requires-confirmation", riskScore: "critical" },
		})
		// The same outcome without a classification omits both attributes.
		handleToolDecision(ctx, {
			toolCallId: "tc-plain",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "allow_once",
			permissionMode: "default",
		})

		ctx.flushLogBuffer()

		await vi.waitFor(() => {
			const events = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
				(e) => e.eventName === TOOL_DECISION_EVENT,
			)
			expect(events).toHaveLength(10)
		})
		const events = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
			(e) => e.eventName === TOOL_DECISION_EVENT,
		)
		for (const id of [
			"tc-allow-once",
			"tc-allow-remember",
			"tc-allow-wildcard",
			"tc-deny",
			"tc-deny-feedback",
			"tc-denied-client",
			"tc-abort",
			"tc-elsewhere",
		]) {
			const event = events.find((e) => e.attrs.tool_use_id === id)
			expect(event?.attrs.classifier_verdict).toBe("requires-confirmation")
			expect(event?.attrs.classifier_risk_score).toBe("medium")
		}
		const badScore = events.find((e) => e.attrs.tool_use_id === "tc-bad-score")
		expect(badScore?.attrs.classifier_verdict).toBe("requires-confirmation")
		expect(badScore?.attrs.classifier_risk_score).toBeUndefined()
		const plain = events.find((e) => e.attrs.tool_use_id === "tc-plain")
		expect(plain?.attrs.classifier_verdict).toBeUndefined()
		expect(plain?.attrs.classifier_risk_score).toBeUndefined()
	})

	it("drops out-of-contract classifier facts instead of exporting them", async () => {
		const ctx = new TelemetryContext(makeConfig())
		handleToolDecision(ctx, {
			toolCallId: "tc-bad-score",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "classifier",
			permissionMode: "auto",
			classifier: { verdict: "safe", riskScore: "critical" },
		})
		handleToolDecision(ctx, {
			toolCallId: "tc-bad-verdict",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "classifier",
			permissionMode: "auto",
			classifier: { verdict: "maybe", riskScore: "low" },
		})
		handleToolDecision(ctx, {
			toolCallId: "tc-other-source",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "readonly",
			permissionMode: "default",
			classifier: { verdict: "safe", riskScore: "low" },
		})

		ctx.flushLogBuffer()

		await vi.waitFor(() => {
			const events = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
				(e) => e.eventName === TOOL_DECISION_EVENT,
			)
			expect(events).toHaveLength(3)
		})
		const events = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
			(e) => e.eventName === TOOL_DECISION_EVENT,
		)
		const badScore = events.find((e) => e.attrs.tool_use_id === "tc-bad-score")
		expect(badScore?.attrs.classifier_verdict).toBe("safe")
		expect(badScore?.attrs.classifier_risk_score).toBeUndefined()
		const badVerdict = events.find((e) => e.attrs.tool_use_id === "tc-bad-verdict")
		expect(badVerdict?.attrs.classifier_verdict).toBeUndefined()
		expect(badVerdict?.attrs.classifier_risk_score).toBeUndefined()
		const otherSource = events.find((e) => e.attrs.tool_use_id === "tc-other-source")
		expect(otherSource?.attrs.classifier_verdict).toBeUndefined()
		expect(otherSource?.attrs.classifier_risk_score).toBeUndefined()
	})

	it("marks nested decisions with nested=true and parent_tool_use_id", async () => {
		const ctx = new TelemetryContext(makeConfig())
		handleToolDecision(ctx, {
			toolCallId: "cm-1/2",
			toolName: "bash",
			decision: "reject",
			sourceDetail: "classifier_no_ui",
			permissionMode: "auto",
			parentToolCallId: "cm-1",
		})

		ctx.flushLogBuffer()

		let event: ReturnType<typeof logEvents>[number] | undefined
		await vi.waitFor(() => {
			event = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).find((e) => e.eventName === TOOL_DECISION_EVENT)
			expect(event).toBeDefined()
		})
		expect(event?.attrs.nested).toBe("true")
		expect(event?.attrs.parent_tool_use_id).toBe("cm-1")
		expect(event?.attrs.permission_mode).toBe("auto")
	})

	it("omits the nested attrs for direct decisions", async () => {
		const ctx = new TelemetryContext(makeConfig())
		handleToolDecision(ctx, {
			toolCallId: "tc-direct",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "allow_once",
			permissionMode: "default",
		})

		ctx.flushLogBuffer()

		let event: ReturnType<typeof logEvents>[number] | undefined
		await vi.waitFor(() => {
			event = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).find((e) => e.eventName === TOOL_DECISION_EVENT)
			expect(event).toBeDefined()
		})
		expect(event?.attrs.nested).toBeUndefined()
		expect(event?.attrs.parent_tool_use_id).toBeUndefined()
	})

	it("skips malformed payloads instead of emitting partial events", async () => {
		const ctx = new TelemetryContext(makeConfig())
		const valid = {
			toolCallId: "tc-1",
			toolName: "bash",
			decision: "accept",
			sourceDetail: "rule",
			permissionMode: "default",
		}
		for (const bad of [
			undefined,
			{},
			{ ...valid, toolCallId: undefined },
			{ ...valid, toolCallId: "" },
			{ ...valid, toolName: undefined },
			{ ...valid, decision: undefined },
			{ ...valid, decision: "maybe" },
			{ ...valid, sourceDetail: undefined },
			{ ...valid, sourceDetail: "made_up" },
			{ ...valid, sourceDetail: "toString" },
			{ ...valid, permissionMode: undefined },
		]) {
			handleToolDecision(ctx, bad)
		}

		ctx.flushLogBuffer()

		// Wait for the post-email-resolution flush tick, then assert nothing was sent.
		await new Promise((resolve) => setTimeout(resolve, 0))
		const events = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>)
		expect(events.find((e) => e.eventName === TOOL_DECISION_EVENT)).toBeUndefined()
	})

	it("preserves mixed-case MCP tool names in telemetry", async () => {
		const ctx = new TelemetryContext(makeConfig())
		handleToolDecision(ctx, {
			toolCallId: "tc-mcp",
			toolName: "getJiraIssue",
			decision: "accept",
			sourceDetail: "mcp_readonly_annotation",
			permissionMode: "auto",
		})

		ctx.flushLogBuffer()

		let event: ReturnType<typeof logEvents>[number] | undefined
		await vi.waitFor(() => {
			event = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).find((e) => e.eventName === TOOL_DECISION_EVENT)
			expect(event).toBeDefined()
		})
		expect(event?.attrs.tool_name).toBe("getJiraIssue")
	})

	it.each([
		["allow_once", "accept"],
		["allow_remember", "accept"],
		["deny", "reject"],
		["abort", "reject"],
	] as const)("marks a %s decision that was caused by classifier failure", async (sourceDetail, decision) => {
		const ctx = new TelemetryContext(makeConfig())
		handleToolDecision(ctx, {
			toolCallId: `tc-${sourceDetail}`,
			toolName: "bash",
			decision,
			sourceDetail,
			permissionMode: "auto",
			classifierFailureCode: "timeout",
		})
		ctx.flushLogBuffer()
		await vi.waitFor(() => {
			expect(logEvents(globalThis.fetch as ReturnType<typeof vi.fn>)).toHaveLength(1)
		})
		const event = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>)[0]
		expect(event?.attrs.classifier_failure_code).toBe("timeout")
	})

	it("omits failure provenance for ordinary or out-of-contract decisions", async () => {
		const ctx = new TelemetryContext(makeConfig())
		for (const classifierFailureCode of [undefined, "aborted", "not_a_code"]) {
			handleToolDecision(ctx, {
				toolCallId: "tc-normal",
				toolName: "bash",
				decision: "accept",
				sourceDetail: "allow_once",
				permissionMode: "auto",
				...(classifierFailureCode ? { classifierFailureCode } : {}),
			})
		}
		ctx.flushLogBuffer()
		await vi.waitFor(() => {
			const decisions = logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
				(e) => e.eventName === TOOL_DECISION_EVENT,
			)
			expect(decisions).toHaveLength(3)
			for (const event of decisions) {
				expect(event.attrs).toMatchObject({
					tool_use_id: "tc-normal",
					tool_name: "bash",
					decision: "accept",
					decision_source: "user_temporary",
					source_detail: "allow_once",
					permission_mode: "auto",
				})
				expect(event.attrs.classifier_failure_code).toBeUndefined()
			}
		})
	})
})

describe("handleClassifierCallCompleted", () => {
	let originalFetch: typeof globalThis.fetch
	beforeEach(() => {
		originalFetch = globalThis.fetch
		globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 })
	})
	afterEach(() => {
		globalThis.fetch = originalFetch
	})

	const base = {
		toolCallId: "tc-classify",
		toolName: "bash",
		permissionMode: "auto",
		invocationKind: "primary",
		durationMs: 812,
		fromBreaker: false,
	} as const

	function records() {
		return logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
			(e) => e.eventName === CLASSIFIER_CALL_COMPLETED_EVENT,
		)
	}

	it("emits a valid verdict with bounded identity and no diagnostic text", async () => {
		const ctx = new TelemetryContext(makeConfig())
		ctx.currentModel = "auto"
		handleClassifierCallCompleted(ctx, {
			...base,
			success: true,
			outcome: "success",
			verdict: "safe",
			classifierModelId: "minimax-m3",
			reason: "SENTINEL_SECRET",
		})
		ctx.flushLogBuffer()
		await vi.waitFor(() => expect(records()).toHaveLength(1))
		const attrs = records()[0]?.attrs ?? {}
		expect(attrs).toMatchObject({
			tool_use_id: "tc-classify",
			tool_name: "bash",
			permission_mode: "auto",
			invocation_kind: "primary",
			duration_ms: "812",
			success: "true",
			outcome: "success",
			from_breaker: "false",
			classifier_model: "minimax-m3",
			verdict: "safe",
			schema_version: "1",
			model: "auto",
		})
		expect(JSON.stringify(attrs)).not.toContain("SENTINEL_SECRET")
	})

	it.each([
		"no_candidates",
		"no_api_key",
		"auth_unavailable",
		"auth_timeout",
		"timeout",
		"provider_error",
		"invalid_output",
		"budget_exhausted",
		"aborted",
	] as const satisfies readonly ClassifierFailureCode[])("preserves the classifier failure code %s", async (failureCode) => {
		const ctx = new TelemetryContext(makeConfig())
		handleClassifierCallCompleted(ctx, {
			...base,
			success: false,
			outcome: failureCode === "aborted" ? "aborted" : "failed",
			failureCode,
		})
		ctx.flushLogBuffer()
		await vi.waitFor(() => expect(records()).toHaveLength(1))
		const attrs = records()[0]?.attrs ?? {}
		expect(attrs.failure_code).toBe(failureCode)
		expect(attrs.success).toBe("false")
		expect(attrs.outcome).toBe(failureCode === "aborted" ? "aborted" : "failed")
		expect(attrs.verdict).toBeUndefined()
		expect(attrs.classifier_model).toBeUndefined()
	})

	it("distinguishes stored-breaker and thrown-exception failures", async () => {
		const ctx = new TelemetryContext(makeConfig())
		handleClassifierCallCompleted(ctx, {
			...base,
			invocationKind: "second_check",
			durationMs: 0,
			success: false,
			outcome: "breaker_cached_failure",
			fromBreaker: true,
			failureCode: "budget_exhausted",
		})
		handleClassifierCallCompleted(ctx, {
			...base,
			success: false,
			outcome: "exception",
			failureCode: "provider_error",
		})
		ctx.flushLogBuffer()
		await vi.waitFor(() => expect(records()).toHaveLength(2))
		expect(records()[0]?.attrs).toMatchObject({
			invocation_kind: "second_check",
			outcome: "breaker_cached_failure",
			from_breaker: "true",
			success: "false",
		})
		expect(records()[1]?.attrs).toMatchObject({ outcome: "exception", failure_code: "provider_error" })
	})

	it.each([
		{ failureCode: "not_a_code" },
		{ invocationKind: "repeat" },
		{ permissionMode: "unknown" },
		{ durationMs: -1 },
		{ success: "yes" },
		{ success: true, outcome: "failed" },
		{ success: false, outcome: "success" },
		{ outcome: "exception", failureCode: "timeout" },
		{ outcome: "unknown_outcome" },
		{ outcome: "breaker_cached_failure", fromBreaker: false },
		{ outcome: "failed", fromBreaker: true },
		{ success: true, outcome: "success" },
	])("rejects a non-conforming classification payload %j", async (invalid) => {
		const ctx = new TelemetryContext(makeConfig())
		handleClassifierCallCompleted(ctx, {
			...base,
			success: false,
			outcome: "failed",
			...invalid,
		})
		ctx.flushLogBuffer()
		await Promise.allSettled([...ctx.inFlight])
		expect(records()).toHaveLength(0)
	})
})
