import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../../__mocks__/context.js"
import { createExtensionApi } from "../../__mocks__/extension-api.js"
import { attrsOf, fakeLaneDeps, perfTestConfig } from "../../__mocks__/perf-lane.js"
import { runAsAgentWorker } from "../../agent-worker-context.js"
import telemetryExtension from "../index.js"
import type { LogRecord } from "../transport.js"
import { perfExtension } from "./extension.js"
import { _resetPerfLaneForTests, getPerfLane, type LaneDeps, ownsCliMainSession, startPerfLane } from "./lane.js"

const RUN_TOKEN_RE = /^run:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

interface Setup {
	sent: LogRecord[]
	send: ReturnType<typeof vi.fn>
	emit(event: string, payload: unknown, sessionId?: string): Promise<unknown[]>
	/** Closes one interval window and returns its perf.idle, or undefined if no window was sent. */
	nextWindowIdle(): string | undefined
	exitWindows(): number
}

function setup(opts: { acpHost?: boolean; startLane?: boolean; send?: LaneDeps["send"] } = {}): Setup {
	const sent: LogRecord[] = []
	const send = vi.fn(
		opts.send ??
			(async (records: LogRecord[]) => {
				sent.push(...records)
			}),
	)
	if (opts.startLane !== false) {
		startPerfLane(perfTestConfig(), fakeLaneDeps({ send, isAcpSessionHost: () => opts.acpHost === true }).deps)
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
		const s = setup({ acpHost: true })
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

describe("perfExtension in a subprocess child", () => {
	it("an ACP child gets a startup load and an exit window on quit", async () => {
		vi.stubEnv("KIMCHI_SUBAGENT", "1")
		vi.stubEnv("KIMCHI_PARENT_SOURCE", "acp")
		const s = setup()
		expect(ownsCliMainSession(getPerfLane())).toBe(true)
		await s.emit("session_start", { reason: "startup" }, "s1")
		await s.emit("session_shutdown", { reason: "quit" }, "s1")
		expect(s.exitWindows()).toBe(1)
	})

	it("a run in a subprocess child carries no session.parent_id", async () => {
		vi.stubEnv("KIMCHI_SUBAGENT", "1")
		vi.stubEnv("KIMCHI_PARENT_SESSION_ID", "p1")
		const s = setup()
		await s.emit("agent_start", {}, "s1")
		await s.emit("agent_settled", { aborted: false }, "s1")
		const run = s.sent.find((r) => attrsOf(r)["perf.run_index"] !== undefined)
		expect(run).toBeDefined()
		expect("session.parent_id" in attrsOf(run as LogRecord)).toBe(false)
		s.nextWindowIdle()
		const win = s.sent.find((r) => attrsOf(r)["perf.reason"] === "interval")
		expect(attrsOf(win as LogRecord)["session.parent_id"]).toBe("p1")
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
		// The startup load is sent at session_start. Only the exit send is counted below.
		const sendsBeforeQuit = s.send.mock.calls.length

		let done = false
		void harness.emit("session_shutdown", { reason: "quit" }, ctx).then(() => {
			done = true
		})
		await vi.advanceTimersByTimeAsync(0)
		expect(s.send).toHaveBeenCalledTimes(sendsBeforeQuit + 1)

		await vi.advanceTimersByTimeAsync(5_100)
		expect(done).toBe(true)
	})

	it.each([
		["a main quit", "cli", "quit", false, 1],
		["a worker quit", "cli", "quit", true, 0],
		["a non-quit shutdown", "cli", "new", false, 0],
		["a quit in an ACP process", "acp", "quit", false, 0],
	] as const)("the telemetry handler alone sends the exit window only for a main quit (%s)", async (_name, host, reason, inWorker, want) => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: true, text: async () => "" })),
		)
		const s = setup({ acpHost: host === "acp" })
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

const eventsOf = (sent: LogRecord[], name: string) => sent.filter((r) => r.eventName === name)
const seqOf = (r: LogRecord) => Number(attrsOf(r)["perf.seq"])

describe("perfExtension perf.run", () => {
	it("a main-session run sends perf.run with session.id and no parent id", async () => {
		const s = setup()
		await s.emit("agent_start", {})
		await s.emit("agent_end", {})
		await s.emit("agent_settled", { aborted: false })
		const runs = eventsOf(s.sent, "perf.run")
		expect(runs).toHaveLength(1)
		const a = attrsOf(runs[0])
		expect(a["session.id"]).toBe("s1")
		expect(a["perf.agent_loops"]).toBe("1")
		expect(a["perf.aborted"]).toBe("false")
		expect(a["session.parent_id"]).toBeUndefined()
	})

	it("a second agent_start in one run does not open another", async () => {
		const s = setup()
		await s.emit("agent_start", {})
		await s.emit("agent_start", {})
		await s.emit("agent_settled", { aborted: false })
		const runs = eventsOf(s.sent, "perf.run")
		expect(runs).toHaveLength(1)
		expect(attrsOf(runs[0])["perf.run_index"]).toBe("1")
	})

	it("two agent_end events count 2", async () => {
		const s = setup()
		await s.emit("agent_start", {})
		await s.emit("agent_end", {})
		await s.emit("agent_end", {})
		await s.emit("agent_settled", { aborted: false })
		expect(attrsOf(eventsOf(s.sent, "perf.run")[0])["perf.agent_loops"]).toBe("2")
	})

	it("an aborted agent_settled reports aborted true", async () => {
		const s = setup()
		await s.emit("agent_start", {})
		await s.emit("agent_settled", { aborted: true })
		expect(attrsOf(eventsOf(s.sent, "perf.run")[0])["perf.aborted"]).toBe("true")
	})

	it("agent_settled with no open run sends nothing", async () => {
		const s = setup()
		await s.emit("agent_settled", { aborted: false })
		expect(eventsOf(s.sent, "perf.run")).toHaveLength(0)
	})

	it("an in-process worker run carries session.parent_id", async () => {
		const s = setup()
		await runAsAgentWorker(
			async () => {
				await s.emit("agent_start", {}, "w1")
				await s.emit("agent_settled", { aborted: false }, "w1")
			},
			{ parentSessionId: "p1" },
		)
		const a = attrsOf(eventsOf(s.sent, "perf.run")[0])
		expect(a["session.id"]).toBe("w1")
		expect(a["session.parent_id"]).toBe("p1")
	})

	it("an ACP-host lane still reports runs", async () => {
		const s = setup({ acpHost: true })
		await s.emit("agent_start", {})
		await s.emit("agent_settled", { aborted: false })
		expect(eventsOf(s.sent, "perf.run")).toHaveLength(1)
	})

	it("a run aborted by /new is sent for the old session before the new load", async () => {
		const s = setup()
		await s.emit("agent_start", {}, "s1")
		await s.emit("session_before_switch", { reason: "new" }, "s1")
		await s.emit("agent_settled", { aborted: true }, "s1")
		await s.emit("session_shutdown", { reason: "new" }, "s1")
		await s.emit("session_start", { reason: "new" }, "s2")
		const run = attrsOf(eventsOf(s.sent, "perf.run")[0])
		expect(run["session.id"]).toBe("s1")
		expect(run["perf.aborted"]).toBe("true")
		expect(run["perf.overlapped"]).toBe("true")
		const load = eventsOf(s.sent, "perf.load")[0]
		expect(attrsOf(load)["perf.overlapped"]).toBe("true")
		expect(seqOf(load)).toBeGreaterThan(seqOf(eventsOf(s.sent, "perf.run")[0]))
	})

	it("session_shutdown drops an open run, and a later agent_settled sends nothing", async () => {
		const s = setup()
		await s.emit("session_start", { reason: "startup" })
		s.nextWindowIdle()
		await s.emit("agent_start", {})
		await s.emit("session_shutdown", { reason: "new" })
		await s.emit("agent_settled", { aborted: false })
		expect(eventsOf(s.sent, "perf.run")).toHaveLength(0)
		expect(s.nextWindowIdle()).toBe("false") // the run was open when this window began
		expect(s.nextWindowIdle()).toBe("true")
	})

	it("a later session_start on the same instance re-arms runs", async () => {
		const s = setup()
		await s.emit("agent_start", {})
		await s.emit("session_shutdown", { reason: "new" })
		await s.emit("session_start", { reason: "new" }, "s2")
		await s.emit("agent_start", {}, "s2")
		await s.emit("agent_settled", { aborted: false }, "s2")
		const runs = eventsOf(s.sent, "perf.run")
		expect(runs).toHaveLength(1)
		expect(attrsOf(runs[0])["session.id"]).toBe("s2")
	})
})

describe("perfExtension perf.load", () => {
	it("the first main-session session_start sends the startup load and later ones do not", async () => {
		const s = setup()
		await s.emit("session_start", { reason: "startup" })
		const loads = eventsOf(s.sent, "perf.load")
		expect(loads).toHaveLength(1)
		expect(attrsOf(loads[0])["perf.reason"]).toBe("startup")
		await s.emit("session_start", { reason: "startup" })
		expect(eventsOf(s.sent, "perf.load")).toHaveLength(1)
	})

	it("sends no startup load in a worker or in an ACP-host lane", async () => {
		const w = setup()
		await runAsAgentWorker(async () => {
			await w.emit("session_start", { reason: "startup" }, "w1")
		})
		expect(eventsOf(w.sent, "perf.load")).toHaveLength(0)
		_resetPerfLaneForTests()
		const a = setup({ acpHost: true })
		await a.emit("session_start", { reason: "startup" })
		expect(eventsOf(a.sent, "perf.load")).toHaveLength(0)
	})

	it.each([
		["new", "session_before_switch"],
		["resume", "session_before_switch"],
		["fork", "session_before_fork"],
	])("/%s sends one load with that reason", async (reason, before) => {
		const s = setup()
		await s.emit("session_start", { reason: "startup" }, "s1")
		const startupLoads = eventsOf(s.sent, "perf.load").length
		await s.emit(before, { reason }, "s1")
		await s.emit("session_shutdown", { reason }, "s1")
		await s.emit("session_start", { reason }, "s2")
		const loads = eventsOf(s.sent, "perf.load")
		expect(loads).toHaveLength(startupLoads + 1)
		const a = attrsOf(loads[loads.length - 1])
		expect(a["perf.reason"]).toBe(reason)
		expect(a["session.id"]).toBe("s2")
	})

	it("reload sends no load and run_index continues", async () => {
		const s = setup()
		await s.emit("session_start", { reason: "startup" })
		const startupLoads = eventsOf(s.sent, "perf.load").length
		await s.emit("agent_start", {})
		await s.emit("agent_settled", { aborted: false })
		await s.emit("session_start", { reason: "reload" })
		await s.emit("agent_start", {})
		await s.emit("agent_settled", { aborted: false })
		expect(eventsOf(s.sent, "perf.load")).toHaveLength(startupLoads)
		expect(eventsOf(s.sent, "perf.run").map((r) => attrsOf(r)["perf.run_index"])).toEqual(["1", "2"])
	})

	it("a pending mark dropped by input, by quit or by the cap sends no load", async () => {
		const s = setup()
		await s.emit("session_start", { reason: "startup" })
		const startupLoads = eventsOf(s.sent, "perf.load").length
		await s.emit("session_before_switch", { reason: "new" }, "s1")
		await s.emit("input", { source: "interactive", text: "x" }, "s1")
		await s.emit("session_start", { reason: "new" }, "s2")
		await s.emit("session_before_switch", { reason: "new" }, "s2")
		// Quit also stops the lane, so check the live registry, not only that no load follows.
		const registry = getPerfLane().registry
		expect(registry.getPending()).toBeDefined()
		await s.emit("session_shutdown", { reason: "quit" }, "s2")
		expect(registry.getPending()).toBeUndefined()
		await s.emit("session_start", { reason: "new" }, "s3")
		expect(eventsOf(s.sent, "perf.load")).toHaveLength(startupLoads)
	})

	it("the cap drops a pending mark so no load is sent", async () => {
		const s = setup()
		await s.emit("session_start", { reason: "startup" })
		const startupLoads = eventsOf(s.sent, "perf.load").length
		await s.emit("session_before_switch", { reason: "new" }, "s1")
		vi.advanceTimersByTime(630_000) // a window tick past the cap expires the mark
		await s.emit("session_start", { reason: "new" }, "s2")
		expect(eventsOf(s.sent, "perf.load")).toHaveLength(startupLoads)
	})

	it("an in-process subagent's quit shutdown does not drop the pending mark", async () => {
		const s = setup()
		await s.emit("session_start", { reason: "startup" })
		const startupLoads = eventsOf(s.sent, "perf.load").length
		await s.emit("session_before_switch", { reason: "new" }, "s1")
		await runAsAgentWorker(async () => {
			await s.emit("session_shutdown", { reason: "quit" }, "w1")
		})
		await s.emit("session_start", { reason: "new" }, "s2")
		expect(eventsOf(s.sent, "perf.load")).toHaveLength(startupLoads + 1)
	})

	describe("run_index state release", () => {
		const runIndexes = (sent: LogRecord[]) => eventsOf(sent, "perf.run").map((r) => attrsOf(r)["perf.run_index"])
		const run = async (s: Setup, id: string) => {
			await s.emit("agent_start", {}, id)
			await s.emit("agent_settled", { aborted: false }, id)
		}

		it("a closed session's state is forgotten, so a later instance of the id starts at 1", async () => {
			const s = setup({ acpHost: true })
			await s.emit("session_start", { reason: "startup" }, "s1")
			await run(s, "s1")
			await run(s, "s1")
			await s.emit("session_shutdown", { reason: "quit" }, "s1")
			await s.emit("session_start", { reason: "startup" }, "s1")
			await run(s, "s1")
			expect(runIndexes(s.sent)).toEqual(["1", "2", "1"])
		})

		it("an in-process worker that never saw session_start releases its state at quit", async () => {
			const s = setup()
			await runAsAgentWorker(async () => {
				await run(s, "w1")
				await s.emit("session_shutdown", { reason: "quit" }, "w1")
				await run(s, "w1")
			})
			expect(runIndexes(s.sent)).toEqual(["1", "1"])
		})

		it("a resumed in-process worker releases its state at the resume's quit", async () => {
			const s = setup()
			await runAsAgentWorker(async () => {
				await run(s, "w1")
				await s.emit("session_shutdown", { reason: "quit" }, "w1")
				await s.emit("session_start", { reason: "resume" }, "w1")
				await run(s, "w1")
				await s.emit("session_shutdown", { reason: "quit" }, "w1")
				await s.emit("session_start", { reason: "resume" }, "w1")
				await run(s, "w1")
			})
			expect(runIndexes(s.sent)).toEqual(["1", "1", "1"])
		})

		it.each([
			["after its own session_start", true],
			["without a session_start", false],
		])("a duplicate instance of a live id that quits %s keeps the live count", async (_label, started) => {
			const live = setup({ acpHost: true })
			const duplicate = setup({ startLane: false })
			await live.emit("session_start", { reason: "startup" }, "s1")
			await run(live, "s1")
			if (started) await duplicate.emit("session_start", { reason: "startup" }, "s1")
			await duplicate.emit("session_shutdown", { reason: "quit" }, "s1")
			await run(live, "s1")
			expect(runIndexes(live.sent)).toEqual(["1", "2"])
		})

		it("a reload shutdown keeps the count for the reloaded instance", async () => {
			const s = setup()
			await s.emit("session_start", { reason: "startup" }, "s1")
			await run(s, "s1")
			await s.emit("session_shutdown", { reason: "reload" }, "s1")
			await s.emit("session_start", { reason: "reload" }, "s1")
			await run(s, "s1")
			expect(runIndexes(s.sent)).toEqual(["1", "2"])
		})

		it("a second session_shutdown on the same instance releases nothing more", async () => {
			const live = setup({ acpHost: true })
			const other = setup({ startLane: false })
			await live.emit("session_start", { reason: "startup" }, "s1")
			await other.emit("session_start", { reason: "startup" }, "s1")
			await run(live, "s1")
			await other.emit("session_shutdown", { reason: "quit" }, "s1")
			await other.emit("session_shutdown", { reason: "quit" }, "s1")
			await run(live, "s1")
			expect(runIndexes(live.sent)).toEqual(["1", "2"])
		})

		it("a throwing session id read at session_start does not escape and releases nothing", async () => {
			startPerfLane(perfTestConfig(), fakeLaneDeps({ isAcpSessionHost: () => true }).deps)
			const lane = getPerfLane()
			const release = vi.spyOn(lane, "releaseRunIndex")
			const harness = createExtensionApi()
			perfExtension(harness.api)
			const ctx = createContext({
				sessionManager: {
					getSessionId: () => {
						throw new Error("boom")
					},
				},
			})
			await expect(harness.emit("session_start", { reason: "startup" }, ctx)).resolves.toBeDefined()
			await harness.emit("session_shutdown", { reason: "quit" }, ctx)
			expect(release).not.toHaveBeenCalled()
		})

		it("a throwing session id read at agent_start does not escape and a later run is recorded", async () => {
			const sent: LogRecord[] = []
			startPerfLane(
				perfTestConfig(),
				fakeLaneDeps({
					isAcpSessionHost: () => true,
					send: async (records) => {
						sent.push(...records)
					},
				}).deps,
			)
			const harness = createExtensionApi()
			perfExtension(harness.api)
			let shouldThrow = true
			const ctx = createContext({
				sessionManager: {
					getSessionId: () => {
						if (shouldThrow) throw new Error("boom")
						return "s1"
					},
				},
			})

			await expect(harness.emit("agent_start", {}, ctx)).resolves.toBeDefined()
			await harness.emit("agent_settled", { aborted: false }, ctx)
			expect(eventsOf(sent, "perf.run")).toHaveLength(0)

			shouldThrow = false
			await harness.emit("agent_start", {}, ctx)
			await harness.emit("agent_settled", { aborted: false }, ctx)
			expect(eventsOf(sent, "perf.run")).toHaveLength(1)
		})

		it("an inactive lane is never asked to retain or release", async () => {
			const s = setup({ startLane: false })
			const lane = getPerfLane()
			const retain = vi.spyOn(lane, "retainRunIndex")
			const release = vi.spyOn(lane, "releaseRunIndex")
			await s.emit("session_start", { reason: "startup" }, "s1")
			await run(s, "s1")
			await s.emit("session_shutdown", { reason: "quit" }, "s1")
			expect(retain).not.toHaveBeenCalled()
			expect(release).not.toHaveBeenCalled()
		})
	})

	it("run_index restarts at 1 after /new", async () => {
		const s = setup()
		await s.emit("session_start", { reason: "startup" }, "s1")
		await s.emit("agent_start", {}, "s1")
		await s.emit("agent_settled", { aborted: false }, "s1")
		await s.emit("session_before_switch", { reason: "new" }, "s1")
		await s.emit("session_shutdown", { reason: "new" }, "s1")
		await s.emit("session_start", { reason: "new" }, "s2")
		await s.emit("agent_start", {}, "s2")
		await s.emit("agent_settled", { aborted: false }, "s2")
		const runs = eventsOf(s.sent, "perf.run")
		expect(attrsOf(runs[runs.length - 1])["perf.run_index"]).toBe("1")
	})
})
