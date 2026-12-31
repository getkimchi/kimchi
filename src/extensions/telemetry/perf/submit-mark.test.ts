import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { composeAcpExtensionFactories } from "../../../modes/acp/session-resource-loader.js"
import { createContext } from "../../__mocks__/context.js"
import { createExtensionApi } from "../../__mocks__/extension-api.js"
import { attrsOf, fakeLaneDeps, perfTestConfig } from "../../__mocks__/perf-lane.js"
import type { LogRecord } from "../transport.js"
import { perfExtension } from "./extension.js"
import { _resetPerfLaneForTests, startPerfLane } from "./lane.js"
import { perfSubmitConfirmer, perfSubmitObserver } from "./submit-mark.js"

/** Drives the input pipeline the way pi does: handlers run in registration order and the first `handled` result stops the chain, so the final confirmer never sees an input an earlier extension handled. */
interface Setup {
	sent: LogRecord[]
	emit(event: string, payload: unknown, sessionId?: string): Promise<unknown[]>
	submitInput(source: "interactive" | "rpc" | "extension", sessionId?: string): Promise<void>
	/** The fake clock (ms) / cpuUsage user time (µs) the lane measures with. */
	clock: { now: number; cpuUs: number }
}

function setup(
	opts: {
		between?: (api: ExtensionAPI, clock: { now: number; cpuUs: number }) => void
		afterMcp?: (api: ExtensionAPI, clock: { now: number; cpuUs: number }) => void
		acp?: boolean
	} = {},
): Setup {
	const clock = { now: 0, cpuUs: 0 }
	const { deps, sent } = fakeLaneDeps({
		nowMs: () => clock.now,
		cpuUsage: () => ({ user: clock.cpuUs, system: 0 }),
	})
	startPerfLane(perfTestConfig(), deps)
	const harness = createExtensionApi()
	const mcpExtension = (api: ExtensionAPI) => opts.between?.(api, clock)
	const subagentExtension = (api: ExtensionAPI) => opts.afterMcp?.(api, clock)
	const factories = opts.acp
		? composeAcpExtensionFactories([perfSubmitObserver, perfExtension], mcpExtension, subagentExtension)
		: [perfSubmitObserver, mcpExtension, perfExtension, perfSubmitConfirmer]
	for (const extension of factories) {
		if (typeof extension === "function") extension(harness.api)
		else extension.factory(harness.api)
	}
	const contexts = new Map<string, ExtensionContext>()
	const ctxFor = (id: string): ExtensionContext => {
		let ctx = contexts.get(id)
		if (!ctx) {
			ctx = createContext({ sessionManager: { getSessionId: () => id } })
			contexts.set(id, ctx)
		}
		return ctx
	}
	return {
		sent,
		clock,
		emit: (event, payload, sessionId = "s1") => harness.emit(event, payload, ctxFor(sessionId)),
		submitInput: async (source, sessionId = "s1") => {
			const event = { type: "input", text: "hi", source }
			for (const handler of harness.getHandlers("input")) {
				const result = (await handler(event, ctxFor(sessionId))) as { action?: string } | undefined
				if (result?.action === "handled") return
			}
		},
	}
}

const runs = (s: Setup): LogRecord[] => s.sent.filter((r) => r.eventName === "perf.run")
const attrs = (s: Setup): Record<string, string> => attrsOf(runs(s)[0])
const PRE_RUN_ATTRS = [
	"perf.pre_run_input_ms",
	"perf.pre_run_input_cpu_ms",
	"perf.pre_run_setup_ms",
	"perf.pre_run_setup_cpu_ms",
] as const

function expectNoPreRunPhases(a: Record<string, string>): void {
	for (const key of PRE_RUN_ATTRS) expect(a[key]).toBeUndefined()
}

beforeEach(() => {
	vi.useFakeTimers()
	vi.stubEnv("KIMCHI_SUBAGENT", "")
	vi.stubEnv("KIMCHI_PARENT_SESSION_ID", "")
	vi.stubEnv("KIMCHI_PERF_TELEMETRY", undefined)
})

afterEach(() => {
	_resetPerfLaneForTests()
	vi.restoreAllMocks()
	vi.useRealTimers()
	vi.unstubAllEnvs()
	vi.unstubAllGlobals()
})

describe("perfSubmitObserver", () => {
	it("reports pre-run input and setup phases without changing run timing", async () => {
		const s = setup({
			// A slow input handler between the early observer and the perf extension.
			between: (api, clock) => {
				api.on("input", () => {
					clock.now += 2_000
					clock.cpuUs += 1_500_000
				})
			},
		})
		await s.submitInput("interactive")
		// Pre-prompt compaction and before_agent_start handlers happen next.
		s.clock.now += 3_000
		s.clock.cpuUs += 500_000
		await s.emit("before_agent_start", { messageType: "user" })
		await s.emit("agent_start", {})
		s.clock.now += 10_000
		s.clock.cpuUs += 2_000_000
		await s.emit("agent_settled", { aborted: false })
		expect(runs(s)).toHaveLength(1)
		expect(attrs(s)["perf.duration_ms"]).toBe("10000")
		expect(attrs(s)["perf.cpu_ms"]).toBe("2000")
		expect(attrs(s)["perf.pre_run_input_ms"]).toBe("2000")
		expect(attrs(s)["perf.pre_run_input_cpu_ms"]).toBe("1500")
		expect(attrs(s)["perf.pre_run_setup_ms"]).toBe("3000")
		expect(attrs(s)["perf.pre_run_setup_cpu_ms"]).toBe("500")
	})

	it("keeps the observer first and one confirmer last in ACP factory composition", () => {
		const mcpExtension = () => {}
		const subagentExtension = () => {}
		const factories = composeAcpExtensionFactories([perfSubmitObserver, perfExtension], mcpExtension, subagentExtension)

		expect(factories.map((extension) => (typeof extension === "function" ? undefined : extension.name))).toEqual([
			"perf-submit-observer",
			"perf",
			"mcp-adapter",
			"acp-subagents",
			"perf-submit-confirmer",
		])
		expect(
			factories.filter((extension) => typeof extension !== "function" && extension.name === "perf-submit-confirmer"),
		).toHaveLength(1)
	})

	it("counts awaited work after the ACP MCP position as input, not setup", async () => {
		const s = setup({
			acp: true,
			afterMcp: (api, clock) => {
				api.on("input", async () => {
					await Promise.resolve()
					clock.now += 2_000
					clock.cpuUs += 1_500_000
				})
			},
		})
		await s.submitInput("rpc")
		s.clock.now += 3_000
		s.clock.cpuUs += 500_000
		await s.emit("agent_start", {})
		s.clock.now += 10_000
		s.clock.cpuUs += 2_000_000
		await s.emit("agent_settled", { aborted: false })

		expect(attrs(s)["perf.pre_run_input_ms"]).toBe("2000")
		expect(attrs(s)["perf.pre_run_input_cpu_ms"]).toBe("1500")
		expect(attrs(s)["perf.pre_run_setup_ms"]).toBe("3000")
		expect(attrs(s)["perf.pre_run_setup_cpu_ms"]).toBe("500")
		expect(attrs(s)["perf.duration_ms"]).toBe("10000")
		expect(attrs(s)["perf.cpu_ms"]).toBe("2000")
	})

	it("a custom wake discards an abandoned prompt's submit mark", async () => {
		const s = setup()
		s.clock.now = 1_000
		s.clock.cpuUs = 100_000
		await s.submitInput("interactive") // Confirmed, but its run never reaches agent_start.
		s.clock.now = 10_000
		s.clock.cpuUs = 4_000_000
		await s.emit("before_agent_start", { messageType: "custom" })
		s.clock.now = 12_000
		s.clock.cpuUs = 4_500_000
		await s.emit("agent_start", {})
		s.clock.now += 5_000
		s.clock.cpuUs += 2_000_000
		await s.emit("agent_settled", { aborted: false })
		// The abandoned prompt contributes no pre-run attributes to the custom wake.
		expect(attrs(s)["perf.duration_ms"]).toBe("5000")
		expect(attrs(s)["perf.cpu_ms"]).toBe("2000")
		expectNoPreRunPhases(attrs(s))
	})

	it("an extension-sourced user input discards an abandoned prompt's submit mark", async () => {
		const s = setup()
		s.clock.now = 1_000
		s.clock.cpuUs = 100_000
		await s.submitInput("interactive") // Confirmed, but its run never reaches agent_start.
		s.clock.now = 8_000
		s.clock.cpuUs = 3_000_000
		await s.submitInput("extension")
		s.clock.now = 10_000
		s.clock.cpuUs = 3_500_000
		await s.emit("before_agent_start", { messageType: "user" })
		await s.emit("agent_start", {})
		s.clock.now += 4_000
		s.clock.cpuUs += 1_500_000
		await s.emit("agent_settled", { aborted: false })
		// The abandoned prompt contributes no pre-run attributes to this run.
		expect(attrs(s)["perf.duration_ms"]).toBe("4000")
		expect(attrs(s)["perf.cpu_ms"]).toBe("1500")
		expectNoPreRunPhases(attrs(s))
	})

	it("an rpc input takes a mark too", async () => {
		const s = setup()
		s.clock.now = 1_000
		await s.submitInput("rpc")
		s.clock.now = 4_000
		await s.emit("agent_start", {})
		s.clock.now = 5_000
		await s.emit("agent_settled", { aborted: false })
		expect(attrs(s)["perf.duration_ms"]).toBe("1000")
		expect(attrs(s)["perf.pre_run_input_ms"]).toBe("0")
		expect(attrs(s)["perf.pre_run_input_cpu_ms"]).toBe("0")
		expect(attrs(s)["perf.pre_run_setup_ms"]).toBe("3000")
		expect(attrs(s)["perf.pre_run_setup_cpu_ms"]).toBe("0")
	})

	it("an input an earlier handler returns as handled leaves no pre-run attributes", async () => {
		const s = setup({
			between: (api) => {
				api.on("input", () => ({ action: "handled" as const }))
			},
		})
		s.clock.now = 5_000
		await s.submitInput("interactive")
		s.clock.now = 20_000
		await s.emit("agent_start", {})
		s.clock.now = 25_000
		await s.emit("agent_settled", { aborted: false })
		expect(attrs(s)["perf.duration_ms"]).toBe("5000")
		expectNoPreRunPhases(attrs(s))
	})

	it("an extension-sourced input takes no mark", async () => {
		const s = setup()
		s.clock.now = 5_000
		await s.submitInput("extension")
		s.clock.now = 20_000
		await s.emit("agent_start", {})
		s.clock.now = 25_000
		await s.emit("agent_settled", { aborted: false })
		expect(attrs(s)["perf.duration_ms"]).toBe("5000")
		expectNoPreRunPhases(attrs(s))
	})

	it("a new input replaces the session's previous, unconfirmed mark", async () => {
		let handled = true
		const s = setup({
			between: (api) => {
				api.on("input", () => (handled ? { action: "handled" as const } : undefined))
			},
		})
		s.clock.now = 0
		await s.submitInput("interactive") // handled: its mark is never confirmed
		s.clock.now = 100
		handled = false
		await s.submitInput("interactive") // reaches the perf handler, replaces the mark
		s.clock.now = 300
		await s.emit("agent_start", {})
		s.clock.now = 600
		await s.emit("agent_settled", { aborted: false })
		// Only the second input contributes pre-run phases; the first was handled.
		expect(attrs(s)["perf.duration_ms"]).toBe("300")
		expect(attrs(s)["perf.pre_run_input_ms"]).toBe("0")
		expect(attrs(s)["perf.pre_run_setup_ms"]).toBe("200")
	})

	it("an input while a run is open changes neither that run's pre-run attributes nor the next run's", async () => {
		const s = setup()
		await s.submitInput("interactive") // clock 0: mark confirmed
		s.clock.now = 4_000
		await s.emit("agent_start", {}) // run opens, consumes the mark
		s.clock.now = 6_000
		await s.submitInput("interactive") // steer: joins the open run, takes no mark
		s.clock.now = 8_000
		await s.emit("agent_settled", { aborted: false })
		s.clock.now = 9_000
		await s.emit("agent_start", {}) // wake run: no prompt in between
		s.clock.now = 12_000
		await s.emit("agent_settled", { aborted: false })
		const all = runs(s).map((r) => attrsOf(r))
		expect(all).toHaveLength(2)
		// The steer does not change the first run's pre-run phases or seed the second run.
		expect(all[0]["perf.duration_ms"]).toBe("4000")
		expect(all[0]["perf.pre_run_input_ms"]).toBe("0")
		expect(all[0]["perf.pre_run_setup_ms"]).toBe("4000")
		// The second run starts at its own agent_start (9_000), not at the steer (6_000).
		expect(all[1]["perf.duration_ms"]).toBe("3000")
		expectNoPreRunPhases(all[1])
	})

	it("an input joining an unmarked open run adds no pre-run attributes", async () => {
		const s = setup()
		s.clock.now = 1_000
		await s.emit("agent_start", {})
		s.clock.now = 2_000
		await s.submitInput("interactive")
		s.clock.now = 3_000
		await s.emit("agent_settled", { aborted: false })
		expect(attrs(s)["perf.duration_ms"]).toBe("2000")
		expectNoPreRunPhases(attrs(s))
	})

	it("a run with no prompt (wake) is unchanged", async () => {
		const s = setup()
		s.clock.now = 2_000
		await s.emit("agent_start", {})
		s.clock.now += 7_000
		s.clock.cpuUs += 3_000_000
		await s.emit("agent_settled", { aborted: false })
		expect(attrs(s)["perf.duration_ms"]).toBe("7000")
		expect(attrs(s)["perf.cpu_ms"]).toBe("3000")
		expectNoPreRunPhases(attrs(s))
	})

	it("discards the session's submit mark at session_shutdown", async () => {
		const s = setup()
		await s.emit("session_start", { reason: "startup" })
		await s.submitInput("interactive") // clock 0: mark confirmed
		await s.emit("session_shutdown", { reason: "new" })
		s.clock.now = 5_000
		await s.emit("agent_start", {})
		s.clock.now = 6_000
		await s.emit("agent_settled", { aborted: false })
		expect(attrs(s)["perf.duration_ms"]).toBe("1000")
		expectNoPreRunPhases(attrs(s))
	})
})
