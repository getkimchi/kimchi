import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { attrsOf, fakeLaneDeps, PERF_TEST_DEVICE_ID, perfTestConfig } from "../../__mocks__/perf-lane.js"
import type { LogRecord } from "../transport.js"
import { _resetPerfLaneForTests, getPerfLane, type LaneDeps, shouldStartPerfLane, startPerfLane } from "./lane.js"
import { STARTUP_KEY } from "./registry.js"

const histograms = vi.hoisted(
	() => [] as Array<{ enable: ReturnType<typeof vi.fn>; disable: ReturnType<typeof vi.fn> }>,
)

vi.mock("node:perf_hooks", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:perf_hooks")>()
	return {
		...actual,
		monitorEventLoopDelay: (options?: Parameters<typeof actual.monitorEventLoopDelay>[0]) => {
			const h = actual.monitorEventLoopDelay(options)
			const realEnable = h.enable.bind(h)
			const realDisable = h.disable.bind(h)
			const enable = vi.fn(() => realEnable())
			const disable = vi.fn(() => realDisable())
			histograms.push({ enable, disable })
			return Object.assign(h, { enable, disable })
		},
	}
})

const DEVICE = PERF_TEST_DEVICE_ID
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const config = perfTestConfig

interface Harness {
	deps: LaneDeps
	sent: LogRecord[]
	s: { now: number; cpuUs: number }
}

function harness(over: Partial<LaneDeps> = {}): Harness {
	const s = { now: 0, cpuUs: 0 }
	const { deps, sent } = fakeLaneDeps({
		nowMs: () => s.now,
		cpuUsage: () => ({ user: s.cpuUs, system: 0 }),
		...over,
	})
	return { deps, sent, s }
}

beforeEach(() => {
	histograms.length = 0
	vi.useFakeTimers()
	vi.stubEnv("KIMCHI_SUBAGENT", "")
	vi.stubEnv("KIMCHI_PARENT_SESSION_ID", "")
	vi.stubEnv("KIMCHI_PERF_TELEMETRY", undefined)
})

afterEach(() => {
	_resetPerfLaneForTests()
	vi.useRealTimers()
	vi.unstubAllEnvs()
})

describe("shouldStartPerfLane", () => {
	it("is true for the full valid case", () => {
		expect(shouldStartPerfLane(config(), {}, () => DEVICE)).toBe(true)
	})

	it.each([
		["telemetry disabled", config({ enabled: false }), {}, DEVICE],
		["empty endpoint", config({ endpoint: "" }), {}, DEVICE],
		["no authorization header", config({ headers: { "x-api-key": "k" } }), {}, DEVICE],
		["KIMCHI_PERF_TELEMETRY=0", config(), { KIMCHI_PERF_TELEMETRY: "0" }, DEVICE],
		["empty device id", config(), {}, ""],
	])("is false when %s", (_name, cfg, env, device) => {
		expect(shouldStartPerfLane(cfg, env, () => device)).toBe(false)
	})

	it("accepts a lowercase authorization header", () => {
		expect(shouldStartPerfLane(config({ headers: { authorization: "Bearer k" } }), {}, () => DEVICE)).toBe(true)
	})

	it.each([
		["0", false],
		["false", false],
		["1", true],
		[undefined, true],
	])("KIMCHI_PERF_TELEMETRY=%s gives %s", (value, want) => {
		expect(shouldStartPerfLane(config(), { KIMCHI_PERF_TELEMETRY: value }, () => DEVICE)).toBe(want)
	})

	it.each([
		["telemetry disabled", config({ enabled: false }), {}],
		["empty endpoint", config({ endpoint: "" }), {}],
		["no authorization header", config({ headers: {} }), {}],
		["KIMCHI_PERF_TELEMETRY=false", config(), { KIMCHI_PERF_TELEMETRY: "false" }],
	])("does not read the device id when %s", (_name, cfg, env) => {
		const device = vi.fn(() => DEVICE)
		shouldStartPerfLane(cfg, env, device)
		expect(device).not.toHaveBeenCalled()
	})

	it("is false when the device id getter throws", () => {
		expect(
			shouldStartPerfLane(config(), {}, () => {
				throw new Error("disk")
			}),
		).toBe(false)
	})
})

describe("inactive lane", () => {
	it("does no work when telemetry is disabled", async () => {
		const nowMs = vi.fn(() => 0)
		const { deps, sent } = harness({ nowMs })
		startPerfLane(config({ enabled: false }), deps)
		const lane = getPerfLane()
		expect(lane.active).toBe(false)
		expect(deps.setInterval).not.toHaveBeenCalled()
		expect(deps.eldMonitor.enable).not.toHaveBeenCalled()
		expect(nowMs).not.toHaveBeenCalled()

		lane.registry.add("run:x")
		expect(lane.registry.takeWasBusy()).toBe(false)
		lane.mainSessionStarted()
		lane.beginExit()
		await lane.exitAndFlush()
		await vi.advanceTimersByTimeAsync(60_000)
		expect(sent).toHaveLength(0)
		expect(deps.send).not.toHaveBeenCalled()
	})

	it("does no work when KIMCHI_PERF_TELEMETRY=0", async () => {
		vi.stubEnv("KIMCHI_PERF_TELEMETRY", "0")
		const { deps } = harness()
		startPerfLane(config(), deps)
		expect(getPerfLane().active).toBe(false)
		expect(deps.setInterval).not.toHaveBeenCalled()
		expect(deps.eldMonitor.enable).not.toHaveBeenCalled()
	})

	it("getPerfLane before start is an inactive no-op lane", () => {
		expect(getPerfLane().active).toBe(false)
	})
})

describe("active lane windows", () => {
	it("starts the 30 s window and 5 s RSS timers, unref'ed, and enables the ELD monitor", () => {
		const unrefs: Array<ReturnType<typeof vi.fn>> = []
		const { deps } = harness({
			setInterval: vi.fn((fn: () => void, ms: number) => {
				const t = setInterval(fn, ms)
				const spy = vi.spyOn(t, "unref")
				unrefs.push(spy)
				return t
			}),
		})
		startPerfLane(config(), deps)
		expect(getPerfLane().active).toBe(true)
		const periods = vi.mocked(deps.setInterval).mock.calls.map((c) => c[1])
		expect(periods.sort()).toEqual([30_000, 5_000].sort())
		expect(unrefs).toHaveLength(2)
		for (const u of unrefs) expect(u).toHaveBeenCalled()
		expect(deps.eldMonitor.enable).toHaveBeenCalledTimes(1)
	})

	it("sends one perf.window after 30 s with exactly the contract keys", async () => {
		const { deps, sent, s } = harness()
		startPerfLane(config(), deps)
		s.now = 30_000
		s.cpuUs = 812_000
		await vi.advanceTimersByTimeAsync(30_000)

		expect(sent).toHaveLength(1)
		expect(sent[0].eventName).toBe("perf.window")
		const a = attrsOf(sent[0])
		expect(Object.keys(a).sort()).toEqual(
			[
				"session.id",
				"client",
				"perf.seq",
				"perf.process_id",
				"perf.device_id",
				"source",
				"telemetry.os",
				"telemetry.arch",
				"telemetry.is_wsl",
				"telemetry.cli_version",
				"perf.duration_ms",
				"perf.cpu_ms",
				"perf.rss_max_bytes",
				"perf.reason",
				"perf.window_index",
				"perf.idle",
			].sort(),
		)
		expect(a["telemetry.host_os"]).toBeUndefined()
		expect(a.userEmail).toBeUndefined()
		expect(a["perf.reason"]).toBe("interval")
		expect(a["perf.window_index"]).toBe("1")
		expect(a["perf.seq"]).toBe("1")
		expect(a["session.id"]).toBe(DEVICE)
		expect(a["perf.device_id"]).toBe(DEVICE)
		expect(a.source).toBe("cli")
		expect(a["perf.process_id"]).toMatch(UUID_RE)
		expect(a["telemetry.is_wsl"]).toMatch(/^(true|false)$/)
		expect(a["perf.duration_ms"]).toBe("30000")
		expect(a["perf.cpu_ms"]).toBe("812")
		expect(a["perf.rss_max_bytes"]).toBe("1000")
	})

	it("numbers the second window 2 with seq 2 and keeps the process id", async () => {
		const { deps, sent } = harness()
		startPerfLane(config(), deps)
		await vi.advanceTimersByTimeAsync(60_000)
		expect(sent).toHaveLength(2)
		const [a1, a2] = sent.map(attrsOf)
		expect(a2["perf.window_index"]).toBe("2")
		expect(a2["perf.seq"]).toBe("2")
		expect(a2["perf.process_id"]).toBe(a1["perf.process_id"])
	})

	it("adds user.account_uuid only when the cached getter has a value", async () => {
		let uuid: string | undefined
		const { deps, sent } = harness({ getCachedUserAccountUuid: () => uuid })
		startPerfLane(config(), deps)
		await vi.advanceTimersByTimeAsync(30_000)
		uuid = "acc-1"
		await vi.advanceTimersByTimeAsync(30_000)
		expect(attrsOf(sent[0])["user.account_uuid"]).toBeUndefined()
		expect(attrsOf(sent[1])["user.account_uuid"]).toBe("acc-1")
	})

	it("non-ACP: first window is busy from startup, then idle after mainSessionStarted", async () => {
		const { deps, sent } = harness()
		startPerfLane(config(), deps)
		await vi.advanceTimersByTimeAsync(30_000)
		getPerfLane().mainSessionStarted()
		await vi.advanceTimersByTimeAsync(30_000)
		expect(attrsOf(sent[0])["perf.idle"]).toBe("false")
		// startup key was present during part of window 2
		expect(attrsOf(sent[1])["perf.idle"]).toBe("false")
		await vi.advanceTimersByTimeAsync(30_000)
		expect(attrsOf(sent[2])["perf.idle"]).toBe("true")
	})

	it("mainSessionStarted removes the startup key so the next full window is idle", async () => {
		const { deps, sent } = harness()
		startPerfLane(config(), deps)
		getPerfLane().mainSessionStarted()
		getPerfLane().mainSessionStarted()
		await vi.advanceTimersByTimeAsync(30_000)
		// busy at start (startup key existed), so window 1 is not idle
		expect(attrsOf(sent[0])["perf.idle"]).toBe("false")
		await vi.advanceTimersByTimeAsync(30_000)
		expect(attrsOf(sent[1])["perf.idle"]).toBe("true")
	})

	it("ACP: source is acp and the first window is idle", async () => {
		const { deps, sent } = harness({ isAcpSessionHost: () => true })
		startPerfLane(config(), deps)
		expect(getPerfLane().source).toBe("acp")
		await vi.advanceTimersByTimeAsync(30_000)
		const a = attrsOf(sent[0])
		expect(a.source).toBe("acp")
		expect(a["perf.idle"]).toBe("true")
	})

	it("reads source once at start", async () => {
		let acp = true
		const { deps, sent } = harness({ isAcpSessionHost: () => acp })
		startPerfLane(config(), deps)
		acp = false
		await vi.advanceTimersByTimeAsync(30_000)
		expect(attrsOf(sent[0]).source).toBe("acp")
	})

	it("registry activity marks the window busy", async () => {
		const { deps, sent } = harness({ isAcpSessionHost: () => true })
		startPerfLane(config(), deps)
		const lane = getPerfLane()
		lane.registry.add("run:a")
		lane.registry.remove("run:a")
		await vi.advanceTimersByTimeAsync(30_000)
		expect(attrsOf(sent[0])["perf.idle"]).toBe("false")
	})

	it("skips a window with a missing required key without burning a seq, but keeps its window_index", async () => {
		const { deps, sent, s } = harness()
		startPerfLane(config(), deps)
		// a negative CPU delta makes the meter omit perf.cpu_ms, a required key
		s.cpuUs = -1000
		await vi.advanceTimersByTimeAsync(30_000)
		expect(sent).toHaveLength(0)
		s.cpuUs = 0
		await vi.advanceTimersByTimeAsync(30_000)
		expect(sent).toHaveLength(1)
		expect(attrsOf(sent[0])["perf.seq"]).toBe("1")
		expect(attrsOf(sent[0])["perf.window_index"]).toBe("2")
	})

	it("sends session.parent_id for a subagent process with a parent id", async () => {
		vi.stubEnv("KIMCHI_SUBAGENT", "1")
		vi.stubEnv("KIMCHI_PARENT_SESSION_ID", "p1")
		const { deps, sent } = harness()
		startPerfLane(config(), deps)
		await vi.advanceTimersByTimeAsync(30_000)
		expect(attrsOf(sent[0])["session.parent_id"]).toBe("p1")
	})

	it("omits session.parent_id when the parent id is empty", async () => {
		vi.stubEnv("KIMCHI_SUBAGENT", "1")
		vi.stubEnv("KIMCHI_PARENT_SESSION_ID", "")
		const { deps, sent } = harness()
		startPerfLane(config(), deps)
		await vi.advanceTimersByTimeAsync(30_000)
		expect("session.parent_id" in attrsOf(sent[0])).toBe(false)
	})

	it("omits session.parent_id outside a subagent process", async () => {
		vi.stubEnv("KIMCHI_PARENT_SESSION_ID", "p1")
		const { deps, sent } = harness()
		startPerfLane(config(), deps)
		await vi.advanceTimersByTimeAsync(30_000)
		expect("session.parent_id" in attrsOf(sent[0])).toBe(false)
	})

	it("a second startPerfLane call is a no-op", () => {
		const { deps } = harness()
		startPerfLane(config(), deps)
		const lane = getPerfLane()
		const other = harness()
		startPerfLane(config(), other.deps)
		expect(getPerfLane()).toBe(lane)
		expect(other.deps.setInterval).not.toHaveBeenCalled()
		expect(deps.setInterval).toHaveBeenCalledTimes(2)
	})

	it("non-ACP start adds the startup key until it is removed", () => {
		const { deps } = harness()
		startPerfLane(config(), deps)
		const lane = getPerfLane()
		lane.registry.takeWasBusy()
		lane.registry.remove(STARTUP_KEY)
		expect(lane.registry.takeWasBusy()).toBe(true)
		expect(lane.registry.takeWasBusy()).toBe(false)
	})
})

describe("exit", () => {
	it("beginExit sends exactly one exit window and stops interval windows", async () => {
		const { deps, sent } = harness()
		startPerfLane(config(), deps)
		const lane = getPerfLane()
		lane.beginExit()
		expect(deps.send).toHaveBeenCalledTimes(1)
		lane.beginExit()
		await vi.advanceTimersByTimeAsync(60_000)
		expect(deps.send).toHaveBeenCalledTimes(1)
		expect(sent).toHaveLength(1)
		const a = attrsOf(sent[0])
		expect(a["perf.reason"]).toBe("exit")
		expect(a["perf.window_index"]).toBe("1")
		expect(a["perf.seq"]).toBe("1")
		expect(deps.eldMonitor.disable).toHaveBeenCalledTimes(1)
		expect(deps.clearInterval).toHaveBeenCalledTimes(2)
	})

	it("exit window follows interval windows in seq and index", async () => {
		const { deps, sent } = harness()
		startPerfLane(config(), deps)
		await vi.advanceTimersByTimeAsync(30_000)
		getPerfLane().beginExit()
		await vi.advanceTimersByTimeAsync(0)
		expect(attrsOf(sent[1])["perf.reason"]).toBe("exit")
		expect(attrsOf(sent[1])["perf.window_index"]).toBe("2")
		expect(attrsOf(sent[1])["perf.seq"]).toBe("2")
	})

	it("after stop, lane methods are no-ops and the registry is inert", async () => {
		const { deps } = harness()
		startPerfLane(config(), deps)
		const lane = getPerfLane()
		lane.beginExit()
		lane.mainSessionStarted()
		lane.registry.add("run:late")
		expect(lane.registry.takeWasBusy()).toBe(false)
		await lane.exitAndFlush()
		expect(deps.send).toHaveBeenCalledTimes(1)
	})

	it("exitAndFlush awaits the exit send", async () => {
		let resolveSend: () => void = () => {}
		const { deps } = harness({
			send: vi.fn(
				() =>
					new Promise<void>((r) => {
						resolveSend = r
					}),
			),
		})
		startPerfLane(config(), deps)
		let done = false
		void getPerfLane()
			.exitAndFlush()
			.then(() => {
				done = true
			})
		await vi.advanceTimersByTimeAsync(1_000)
		expect(done).toBe(false)
		resolveSend()
		await vi.advanceTimersByTimeAsync(0)
		expect(done).toBe(true)
	})

	it("exitAndFlush with a send that never resolves returns after 5 s, not later", async () => {
		const { deps } = harness({ send: vi.fn(() => new Promise<void>(() => {})) })
		startPerfLane(config(), deps)
		let done = false
		void getPerfLane()
			.exitAndFlush()
			.then(() => {
				done = true
			})
		await vi.advanceTimersByTimeAsync(4_999)
		expect(done).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		expect(done).toBe(true)
	})

	it("uses the absolute deadline set by beginExit", async () => {
		const { deps } = harness({ send: vi.fn(() => new Promise<void>(() => {})) })
		startPerfLane(config(), deps)
		const lane = getPerfLane()
		lane.beginExit()
		await vi.advanceTimersByTimeAsync(3_000)
		let done = false
		void lane.exitAndFlush().then(() => {
			done = true
		})
		await vi.advanceTimersByTimeAsync(1_999)
		expect(done).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		expect(done).toBe(true)
	})

	it("exitAndFlush also waits for an interval send still in flight", async () => {
		let resolveFirst: () => void = () => {}
		const send = vi
			.fn<(records: LogRecord[]) => Promise<void>>()
			.mockImplementationOnce(
				() =>
					new Promise<void>((r) => {
						resolveFirst = r
					}),
			)
			.mockImplementation(async () => {})
		const { deps } = harness({ send })
		startPerfLane(config(), deps)
		await vi.advanceTimersByTimeAsync(30_000)
		let done = false
		void getPerfLane()
			.exitAndFlush()
			.then(() => {
				done = true
			})
		await vi.advanceTimersByTimeAsync(100)
		expect(done).toBe(false)
		resolveFirst()
		await vi.advanceTimersByTimeAsync(0)
		expect(done).toBe(true)
	})
})

describe("error containment", () => {
	it("a rejecting send does not escape any lane method", async () => {
		const { deps } = harness({ send: vi.fn(async () => Promise.reject(new Error("net"))) })
		startPerfLane(config(), deps)
		await vi.advanceTimersByTimeAsync(30_000)
		const lane = getPerfLane()
		expect(() => lane.beginExit()).not.toThrow()
		await expect(lane.exitAndFlush()).resolves.toBeUndefined()
	})

	it("a send that throws synchronously does not escape", async () => {
		const { deps } = harness({
			send: vi.fn(() => {
				throw new Error("sync")
			}),
		})
		startPerfLane(config(), deps)
		await vi.advanceTimersByTimeAsync(30_000)
		const lane = getPerfLane()
		expect(() => lane.beginExit()).not.toThrow()
		await expect(lane.exitAndFlush()).resolves.toBeUndefined()
	})

	it("a meter dep that throws at construction leaves an inactive lane", async () => {
		const { deps } = harness({
			cpuUsage: () => {
				throw new Error("cpu")
			},
		})
		expect(() => startPerfLane(config(), deps)).not.toThrow()
		const lane = getPerfLane()
		expect(lane.active).toBe(false)
		expect(deps.setInterval).not.toHaveBeenCalled()
		expect(deps.eldMonitor.disable).toHaveBeenCalled()
		expect(() => lane.mainSessionStarted()).not.toThrow()
		expect(() => lane.beginExit()).not.toThrow()
		await expect(lane.exitAndFlush()).resolves.toBeUndefined()
	})

	it("a meter dep that throws at window close skips that window only", async () => {
		const { deps, sent } = harness()
		let fail = false
		deps.rss = () => {
			if (fail) throw new Error("rss")
			return 1000
		}
		startPerfLane(config(), deps)
		fail = true
		await vi.advanceTimersByTimeAsync(30_000)
		expect(sent).toHaveLength(0)
		fail = false
		await vi.advanceTimersByTimeAsync(30_000)
		expect(sent).toHaveLength(1)
		expect(attrsOf(sent[0])["perf.seq"]).toBe("1")
		const lane = getPerfLane()
		fail = true
		expect(() => lane.beginExit()).not.toThrow()
		await expect(lane.exitAndFlush()).resolves.toBeUndefined()
	})

	it("throwing ELD monitor and timer deps do not escape", async () => {
		const { deps } = harness({
			eldMonitor: {
				enable: () => {
					throw new Error("enable")
				},
				disable: () => {
					throw new Error("disable")
				},
			},
			clearInterval: () => {
				throw new Error("clear")
			},
			getCachedUserAccountUuid: () => {
				throw new Error("uuid")
			},
		})
		expect(() => startPerfLane(config(), deps)).not.toThrow()
		await vi.advanceTimersByTimeAsync(30_000)
		const lane = getPerfLane()
		expect(() => lane.beginExit()).not.toThrow()
		await expect(lane.exitAndFlush()).resolves.toBeUndefined()
	})
})

describe("default meter deps", () => {
	function laneOnlyDeps(): Partial<LaneDeps> {
		const { deps } = harness()
		return {
			send: deps.send,
			setInterval: deps.setInterval,
			clearInterval: deps.clearInterval,
			isAcpSessionHost: deps.isAcpSessionHost,
			getDeviceId: deps.getDeviceId,
			getCachedUserAccountUuid: deps.getCachedUserAccountUuid,
		}
	}

	it("creates no histogram when the gate is off", () => {
		startPerfLane(config({ enabled: false }), laneOnlyDeps())
		expect(histograms).toHaveLength(0)
	})

	it("uses one histogram, enabled while active and disabled at exit", () => {
		startPerfLane(config(), laneOnlyDeps())
		expect(getPerfLane().active).toBe(true)
		expect(histograms).toHaveLength(1)
		expect(histograms[0].enable).toHaveBeenCalled()
		expect(histograms[0].disable).not.toHaveBeenCalled()
		getPerfLane().beginExit()
		expect(histograms[0].disable).toHaveBeenCalledTimes(1)
	})
})
