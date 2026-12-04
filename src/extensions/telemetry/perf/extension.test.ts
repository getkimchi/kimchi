import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../../__mocks__/context.js"
import { createExtensionApi } from "../../__mocks__/extension-api.js"
import { attrsOf, fakeLaneDeps, perfTestConfig } from "../../__mocks__/perf-lane.js"
import { runAsAgentWorker } from "../../agent-worker-context.js"
import telemetryExtension from "../index.js"
import type { LogRecord } from "../transport.js"
import { perfExtension } from "./extension.js"
import { _resetPerfLaneForTests, getPerfLane, type LaneDeps, startPerfLane } from "./lane.js"

const RUN_TOKEN_RE = /^run:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

interface Setup {
	sent: LogRecord[]
	send: ReturnType<typeof vi.fn>
	emit(event: string, payload: unknown, sessionId?: string): Promise<unknown[]>
	/** Closes one interval window and returns its perf.idle, or undefined if no window was sent. */
	nextWindowIdle(): string | undefined
	exitWindows(): number
}

function setup(opts: { source?: "cli" | "acp"; startLane?: boolean; send?: LaneDeps["send"] } = {}): Setup {
	const sent: LogRecord[] = []
	const send = vi.fn(
		opts.send ??
			(async (records: LogRecord[]) => {
				sent.push(...records)
			}),
	)
	if (opts.startLane !== false) {
		startPerfLane(perfTestConfig(), fakeLaneDeps({ send, isAcpSessionHost: () => opts.source === "acp" }).deps)
	}
	const harness = createExtensionApi()
	perfExtension(harness.api)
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
		send,
		emit: (event, payload, sessionId = "s1") => harness.emit(event, payload, ctxFor(sessionId)),
		nextWindowIdle: () => {
			const before = sent.length
			vi.advanceTimersByTime(30_000)
			if (sent.length === before) return undefined
			return attrsOf(sent[sent.length - 1])["perf.idle"]
		},
		exitWindows: () => sent.filter((r) => attrsOf(r)["perf.reason"] === "exit").length,
	}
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

describe("perfExtension runs", () => {
	it("opens one run per agent run and closes it at agent_settled", async () => {
		const s = setup()
		await s.emit("session_start", { reason: "startup" })
		s.nextWindowIdle() // close the window that held the startup entry
		const registry = getPerfLane().registry
		const add = vi.spyOn(registry, "add")
		const remove = vi.spyOn(registry, "remove")

		await s.emit("agent_start", {})
		await s.emit("agent_start", {})
		expect(add).toHaveBeenCalledTimes(1)
		const token = add.mock.calls[0][0]
		expect(token).toMatch(RUN_TOKEN_RE)

		await s.emit("agent_settled", { aborted: false })
		expect(remove).toHaveBeenCalledWith(token)
		expect(s.nextWindowIdle()).toBe("false")
		expect(s.nextWindowIdle()).toBe("true")
	})

	it("uses a new token for each run", async () => {
		const s = setup()
		const add = vi.spyOn(getPerfLane().registry, "add")
		await s.emit("agent_start", {})
		await s.emit("agent_settled", { aborted: false })
		await s.emit("agent_start", {})
		expect(add).toHaveBeenCalledTimes(2)
		expect(add.mock.calls[0][0]).not.toBe(add.mock.calls[1][0])
	})

	it("ignores agent_settled without an open run", async () => {
		const s = setup()
		const remove = vi.spyOn(getPerfLane().registry, "remove")
		await expect(s.emit("agent_settled", { aborted: false })).resolves.toBeDefined()
		expect(remove).not.toHaveBeenCalled()
	})

	it("drops an open run at session_shutdown and tracks again after a later session_start", async () => {
		const s = setup()
		const registry = getPerfLane().registry
		const add = vi.spyOn(registry, "add")
		const remove = vi.spyOn(registry, "remove")

		await s.emit("agent_start", {})
		const first = add.mock.calls[0][0]
		await s.emit("session_shutdown", { reason: "new" })
		expect(remove).toHaveBeenCalledWith(first)

		remove.mockClear()
		await s.emit("agent_settled", { aborted: false })
		expect(remove).not.toHaveBeenCalled()

		await s.emit("session_start", { reason: "new" })
		await s.emit("agent_start", {})
		expect(add).toHaveBeenCalledTimes(2)
		const second = add.mock.calls[1][0]
		expect(second).toMatch(RUN_TOKEN_RE)
		await s.emit("agent_settled", { aborted: false })
		expect(remove).toHaveBeenCalledWith(second)
	})

	it("tracks runs inside an in-process worker", async () => {
		const s = setup()
		const add = vi.spyOn(getPerfLane().registry, "add")
		await runAsAgentWorker(async () => {
			await s.emit("agent_start", {})
		})
		expect(add).toHaveBeenCalledTimes(1)
	})
})

describe("perfExtension startup entry", () => {
	it("removes the startup entry at the main session_start", async () => {
		const s = setup()
		await s.emit("session_start", { reason: "startup" })
		expect(s.nextWindowIdle()).toBe("false")
		expect(s.nextWindowIdle()).toBe("true")
	})

	it("keeps the startup entry for a session_start inside an in-process worker", async () => {
		const s = setup()
		await runAsAgentWorker(async () => {
			await s.emit("session_start", { reason: "startup" })
		})
		expect(s.nextWindowIdle()).toBe("false")
		expect(s.nextWindowIdle()).toBe("false")
	})
})

describe("perfExtension pending load mark", () => {
	it.each([
		"session_before_switch",
		"session_before_fork",
	])("%s sets the mark with the old session id", async (event) => {
		const s = setup()
		await expect(s.emit(event, { reason: "new" }, "s1")).resolves.toEqual([undefined])
		expect(getPerfLane().registry.getPending()?.oldSessionId).toBe("s1")
	})

	it("replaces an existing mark", async () => {
		const s = setup()
		await s.emit("session_before_switch", { reason: "new" }, "s1")
		await s.emit("session_before_switch", { reason: "resume" }, "s2")
		expect(getPerfLane().registry.getPending()?.oldSessionId).toBe("s2")
	})

	it("keeps the mark through the old session's shutdown and consumes it at the new session_start", async () => {
		const s = setup()
		await s.emit("session_before_switch", { reason: "new" }, "s1")
		await s.emit("session_shutdown", { reason: "new" }, "s1")
		expect(getPerfLane().registry.getPending()?.oldSessionId).toBe("s1")
		await s.emit("session_start", { reason: "new" }, "s2")
		expect(getPerfLane().registry.getPending()).toBeUndefined()
	})

	it.each(["new", "resume", "fork"])("session_start %s consumes the mark", async (reason) => {
		const s = setup()
		await s.emit("session_before_switch", { reason: "new" }, "s1")
		expect(getPerfLane().registry.getPending()?.oldSessionId).toBe("s1")
		await s.emit("session_start", { reason }, "s2")
		expect(getPerfLane().registry.getPending()).toBeUndefined()
	})

	it.each(["startup", "reload"])("session_start %s keeps the mark", async (reason) => {
		const s = setup()
		await s.emit("session_before_switch", { reason: "new" }, "s1")
		await s.emit("session_start", { reason }, "s1")
		expect(getPerfLane().registry.getPending()?.oldSessionId).toBe("s1")
	})

	it("does not set a mark inside an in-process worker", async () => {
		const s = setup()
		await runAsAgentWorker(async () => {
			await s.emit("session_before_switch", { reason: "new" }, "w1")
			await s.emit("session_before_fork", {}, "w1")
		})
		expect(getPerfLane().registry.getPending()).toBeUndefined()
	})

	it("keeps the mark, the lane and the exit window through a worker's quit and run", async () => {
		const s = setup()
		await s.emit("session_before_switch", { reason: "new" }, "s1")
		await runAsAgentWorker(async () => {
			await s.emit("session_shutdown", { reason: "quit" }, "w1")
			await s.emit("agent_start", {}, "w1")
			await s.emit("session_start", { reason: "resume" }, "w1")
			await s.emit("input", { source: "interactive", text: "hi" }, "s1")
		})
		expect(getPerfLane().registry.getPending()?.oldSessionId).toBe("s1")
		expect(s.exitWindows()).toBe(0)
		expect(s.nextWindowIdle()).toBe("false")
	})

	it("is dropped only by non-extension input of the old session", async () => {
		const s = setup()
		await s.emit("session_before_switch", { reason: "new" }, "s1")

		await s.emit("agent_start", {}, "s1")
		expect(getPerfLane().registry.getPending()?.oldSessionId).toBe("s1")

		await expect(s.emit("input", { source: "extension", text: "x" }, "s1")).resolves.toEqual([undefined])
		expect(getPerfLane().registry.getPending()?.oldSessionId).toBe("s1")

		await s.emit("input", { source: "interactive", text: "x" }, "s2")
		expect(getPerfLane().registry.getPending()?.oldSessionId).toBe("s1")

		await expect(s.emit("input", { source: "interactive", text: "x" }, "s1")).resolves.toEqual([undefined])
		expect(getPerfLane().registry.getPending()).toBeUndefined()
	})

	it("is dropped by rpc input of the old session", async () => {
		const s = setup()
		await s.emit("session_before_switch", { reason: "new" }, "s1")
		expect(getPerfLane().registry.getPending()?.oldSessionId).toBe("s1")
		await s.emit("input", { source: "rpc", text: "x" }, "s1")
		expect(getPerfLane().registry.getPending()).toBeUndefined()
	})

	it("uses clearPending to drop the mark so its activity entry goes too", async () => {
		const s = setup()
		await s.emit("session_start", { reason: "startup" })
		await s.emit("session_before_switch", { reason: "new" }, "s1")
		s.nextWindowIdle()
		await s.emit("input", { source: "interactive", text: "x" }, "s1")
		expect(s.nextWindowIdle()).toBe("false") // the mark was held when this window began
		expect(s.nextWindowIdle()).toBe("true")
	})
})

describe("perfExtension in an ACP process", () => {
	it("sets no mark, ignores session_start and does not end the lane at quit", async () => {
		const s = setup({ source: "acp" })
		const lane = getPerfLane()
		const mainSessionStarted = vi.spyOn(lane, "mainSessionStarted")
		const clearPending = vi.spyOn(lane.registry, "clearPending")

		await s.emit("session_before_switch", { reason: "new" }, "s1")
		await s.emit("session_before_fork", {}, "s1")
		expect(lane.registry.getPending()).toBeUndefined()

		await s.emit("session_start", { reason: "startup" }, "s1")
		expect(mainSessionStarted).not.toHaveBeenCalled()
		expect(clearPending).not.toHaveBeenCalled()

		await s.emit("session_shutdown", { reason: "quit" }, "s1")
		expect(s.exitWindows()).toBe(0)
		expect(s.nextWindowIdle()).toBeDefined()
	})
})

describe("perfExtension main quit", () => {
	it("sends exactly one exit window and stops the lane", async () => {
		const s = setup()
		await s.emit("session_before_switch", { reason: "new" }, "s1")
		await s.emit("session_shutdown", { reason: "quit" }, "s1")
		expect(s.exitWindows()).toBe(1)
		expect(s.nextWindowIdle()).toBeUndefined()
		await s.emit("session_shutdown", { reason: "quit" }, "s1")
		expect(s.exitWindows()).toBe(1)
	})

	it("clears the pending mark before the exit window is built", async () => {
		const s = setup()
		await s.emit("session_start", { reason: "startup" })
		s.nextWindowIdle()
		await s.emit("session_before_switch", { reason: "new" }, "s1")
		const clearPending = vi.spyOn(getPerfLane().registry, "clearPending")
		await s.emit("session_shutdown", { reason: "quit" }, "s1")
		expect(clearPending).toHaveBeenCalledTimes(1)
		expect(s.exitWindows()).toBe(1)
	})

	it("starts the exit send in the telemetry handler so both drains share one 5 s deadline", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise(() => {})),
		)
		const s = setup({ send: () => new Promise(() => {}) })
		const harness = createExtensionApi()
		telemetryExtension(perfTestConfig())(harness.api)
		perfExtension(harness.api)
		const ctx = createContext({ sessionManager: { getSessionId: () => "s1" } })
		await harness.emit("session_start", { reason: "startup" }, ctx)

		let done = false
		void harness.emit("session_shutdown", { reason: "quit" }, ctx).then(() => {
			done = true
		})
		await vi.advanceTimersByTimeAsync(0)
		expect(s.send).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(5_100)
		expect(done).toBe(true)
	})

	it.each([
		["a main quit", "cli", "quit", false, 1],
		["a worker quit", "cli", "quit", true, 0],
		["a non-quit shutdown", "cli", "new", false, 0],
		["a quit in an ACP process", "acp", "quit", false, 0],
	] as const)("the telemetry handler alone sends the exit window only for a main quit (%s)", async (_name, source, reason, inWorker, want) => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: true, text: async () => "" })),
		)
		const s = setup({ source })
		const harness = createExtensionApi()
		telemetryExtension(perfTestConfig())(harness.api)
		const ctx = createContext({ sessionManager: { getSessionId: () => "s1" } })
		const shutdown = () => harness.emit("session_shutdown", { reason }, ctx)
		if (inWorker) await runAsAgentWorker(shutdown)
		else await shutdown()
		expect(s.exitWindows()).toBe(want)
	})
})

describe("perfExtension with an inactive lane", () => {
	it("never touches the registry", async () => {
		const s = setup({ startLane: false })
		const lane = getPerfLane()
		expect(lane.active).toBe(false)
		const registry = lane.registry
		const spies = [
			vi.spyOn(registry, "add"),
			vi.spyOn(registry, "remove"),
			vi.spyOn(registry, "setPending"),
			vi.spyOn(registry, "getPending"),
			vi.spyOn(registry, "clearPending"),
		]
		await s.emit("agent_start", {})
		await s.emit("agent_settled", { aborted: false })
		await s.emit("session_before_switch", { reason: "new" })
		await s.emit("session_before_fork", {})
		await s.emit("session_start", { reason: "new" })
		await s.emit("input", { source: "interactive", text: "x" })
		await s.emit("session_shutdown", { reason: "quit" })
		for (const spy of spies) expect(spy).not.toHaveBeenCalled()
	})
})
