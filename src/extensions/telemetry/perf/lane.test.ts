import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getMe } from "../../../api/me.js"
import { resetOrgPolicyForTests } from "../../../org-policy.js"
import { setOrgPolicyForTests } from "../../../org-policy.test-utils.js"
import { readEffectiveTelemetryConfig } from "../../../telemetry-policy.js"
import {
	attrsOf,
	fakeLaneDeps,
	loadsOf,
	PERF_TEST_DEVICE_ID,
	perfTestConfig,
	runsOf,
	windowsOf,
} from "../../__mocks__/perf-lane.js"
import { _resetUserCache, drain, sendPreSessionEvent } from "../pre-session.js"
import type { LogRecord } from "../transport.js"
import {
	_resetPerfLaneForTests,
	getPerfLane,
	type LaneDeps,
	type PerfLane,
	reportedSource,
	shouldStartPerfLane,
	startPerfLane,
} from "./lane.js"
import { STARTUP_KEY } from "./registry.js"

vi.mock("../../../api/me.js", { spy: true })
vi.mock("../../../telemetry-policy.js", { spy: true })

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

const END = () => ({ sessionId: "s1", sessionFile: undefined, entries: [] })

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
		lane.mainSessionStarted(END)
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

	it("omits the previous account UUID after a live perf lane restart", async () => {
		const oldConfig = config()
		const nextConfig = config({ apiKey: "next-key", headers: { Authorization: "Bearer next-key" } })
		vi.mocked(getMe).mockResolvedValue({ id: "previous-user" })
		vi.mocked(readEffectiveTelemetryConfig).mockReturnValue(nextConfig)
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 204 })),
		)
		try {
			sendPreSessionEvent(oldConfig, "app_started")
			await drain()
			const {
				deps: { getCachedUserAccountUuid: _getCachedUserAccountUuid, ...deps },
				sent,
			} = harness()
			startPerfLane(oldConfig, deps)
			await vi.advanceTimersByTimeAsync(30_000)
			const original = attrsOf(windowsOf(sent)[0])
			expect(original["user.account_uuid"]).toBe("previous-user")

			await setOrgPolicyForTests({ usageReporting: "FORCE_ON" })
			await vi.advanceTimersByTimeAsync(30_000)
			const records = windowsOf(sent)
			const restarted = attrsOf(records[records.length - 1])
			expect(restarted["perf.process_id"]).not.toBe(original["perf.process_id"])
			expect(restarted["user.account_uuid"]).toBeUndefined()
			expect(getMe).toHaveBeenCalledOnce()
		} finally {
			_resetPerfLaneForTests()
			_resetUserCache()
			resetOrgPolicyForTests()
			vi.mocked(getMe).mockReset()
			vi.mocked(readEffectiveTelemetryConfig).mockReset()
			vi.unstubAllGlobals()
		}
	})

	it("non-ACP: first window is busy from startup, then idle after mainSessionStarted", async () => {
		const { deps, sent } = harness()
		startPerfLane(config(), deps)
		await vi.advanceTimersByTimeAsync(30_000)
		getPerfLane().mainSessionStarted(END)
		await vi.advanceTimersByTimeAsync(30_000)
		const windows = windowsOf(sent)
		expect(attrsOf(windows[0])["perf.idle"]).toBe("false")
		// startup key was present during part of window 2
		expect(attrsOf(windows[1])["perf.idle"]).toBe("false")
		await vi.advanceTimersByTimeAsync(30_000)
		expect(attrsOf(windowsOf(sent)[2])["perf.idle"]).toBe("true")
	})

	it("mainSessionStarted removes the startup key so the next full window is idle", async () => {
		const { deps, sent } = harness()
		startPerfLane(config(), deps)
		getPerfLane().mainSessionStarted(END)
		getPerfLane().mainSessionStarted(END)
		await vi.advanceTimersByTimeAsync(30_000)
		// busy at start (startup key existed), so window 1 is not idle
		expect(attrsOf(windowsOf(sent)[0])["perf.idle"]).toBe("false")
		await vi.advanceTimersByTimeAsync(30_000)
		expect(attrsOf(windowsOf(sent)[1])["perf.idle"]).toBe("true")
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
		lane.mainSessionStarted(END)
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
		expect(() => lane.mainSessionStarted(END)).not.toThrow()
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

describe("perf.run", () => {
	interface RunHarness extends Harness {
		r: {
			sys: number
			rss: number
			io: { rchar: number; wchar: number } | undefined
			stat: { cutime: number; cstime: number } | undefined
		}
	}

	function runHarness(): RunHarness {
		const r: RunHarness["r"] = { sys: 0, rss: 1000, io: undefined, stat: undefined }
		const h = harness({
			cpuUsage: () => ({ user: h.s.cpuUs, system: r.sys }),
			rss: () => r.rss,
			readProcIo: () => r.io,
			readProcStat: () => r.stat,
		})
		return { ...h, r }
	}

	function started(h: RunHarness) {
		startPerfLane(config(), h.deps, { skipStartupLoad: true })
		const lane = getPerfLane()
		lane.mainSessionStarted(END)
		return lane
	}

	it("openRun/closeRun sends one perf.run with the contract keys", () => {
		const h = runHarness()
		const lane = started(h)
		const mark = lane.openRun("s1", undefined)
		h.s.now += 1500.7
		h.s.cpuUs += 2_000_000
		h.r.sys += 500_000
		h.r.rss = 4096
		lane.closeRun(mark, { agentLoops: 1, aborted: false })

		const runs = runsOf(h.sent)
		expect(runs).toHaveLength(1)
		const attrs = attrsOf(runs[0])
		expect(Object.keys(attrs).sort()).toEqual(
			[
				"client",
				"session.id",
				"perf.process_id",
				"perf.device_id",
				"source",
				"telemetry.os",
				"telemetry.arch",
				"telemetry.is_wsl",
				"telemetry.cli_version",
				"perf.duration_ms",
				"perf.cpu_ms",
				"perf.run_index",
				"perf.agent_loops",
				"perf.aborted",
				"perf.overlapped",
				"perf.rss_end_bytes",
				"perf.seq",
			].sort(),
		)
		expect(attrs["perf.duration_ms"]).toBe("1500")
		expect(attrs["perf.cpu_ms"]).toBe("2500")
		expect(attrs["perf.run_index"]).toBe("1")
		expect(attrs["perf.agent_loops"]).toBe("1")
		expect(attrs["perf.aborted"]).toBe("false")
		expect(attrs["perf.overlapped"]).toBe("false")
		expect(attrs["perf.rss_end_bytes"]).toBe("4096")
		expect(attrs["perf.device_id"]).toBe(DEVICE)
		expect(attrs["perf.seq"]).toBe("1")
		expect(attrs["perf.reason"]).toBeUndefined()
		expect(attrs["session.parent_id"]).toBeUndefined()
		expect(attrs["perf.read_bytes"]).toBeUndefined()
		expect(attrs["perf.write_bytes"]).toBeUndefined()
		expect(attrs["perf.child_cpu_ms"]).toBeUndefined()
		expect(attrs["session.id"]).toBe("s1")
	})

	it("a throwing optional reader at open does not lose the mark or the event", () => {
		const h = runHarness()
		const lane = started(h)
		for (const key of ["io", "stat"] as const) {
			Object.defineProperty(h.r, key, {
				get() {
					throw new Error(key)
				},
			})
		}
		const mark = lane.openRun("s1", undefined)
		expect(mark).toBeDefined()
		lane.closeRun(mark, { agentLoops: 1, aborted: false })

		const runs = runsOf(h.sent)
		expect(runs).toHaveLength(1)
		expect(attrsOf(runs[0])["perf.run_index"]).toBe("1")
	})

	it("a throwing optional reader at end omits only its own fields", () => {
		const h = runHarness()
		h.r.io = { rchar: 10, wchar: 20 }
		h.r.stat = { cutime: 1, cstime: 1 }
		const lane = started(h)
		const mark = lane.openRun("s1", "p1")
		h.r.io = undefined
		Object.defineProperty(h.r, "io", {
			get() {
				throw new Error("io")
			},
		})
		h.r.stat = { cutime: 3, cstime: 2 }
		h.s.now += 100
		lane.closeRun(mark, { agentLoops: 1, aborted: false })

		const attrs = attrsOf(runsOf(h.sent)[0])
		expect(attrs["perf.read_bytes"]).toBeUndefined()
		expect(attrs["perf.write_bytes"]).toBeUndefined()
		expect(attrs["perf.child_cpu_ms"]).toBe("30")
		expect(attrs["perf.duration_ms"]).toBe("100")
		expect(attrs["session.parent_id"]).toBe("p1")
	})

	it("a throwing stat reader at end omits only child_cpu_ms", () => {
		const h = runHarness()
		h.r.io = { rchar: 10, wchar: 20 }
		h.r.stat = { cutime: 1, cstime: 1 }
		const lane = started(h)
		const mark = lane.openRun("s1", undefined)
		Object.defineProperty(h.r, "stat", {
			get() {
				throw new Error("stat")
			},
		})
		h.r.io = { rchar: 15, wchar: 26 }
		lane.closeRun(mark, { agentLoops: 1, aborted: false })

		const attrs = attrsOf(runsOf(h.sent)[0])
		expect(attrs["perf.child_cpu_ms"]).toBeUndefined()
		expect(attrs["perf.read_bytes"]).toBe("5")
		expect(attrs["perf.write_bytes"]).toBe("6")
	})

	it("run_index counts per session", () => {
		const h = runHarness()
		const lane = started(h)
		for (const id of ["s1", "s1", "s2", "s1"]) {
			h.s.now += 10
			lane.closeRun(lane.openRun(id, undefined), { agentLoops: 1, aborted: false })
		}
		expect(runsOf(h.sent).map((r) => attrsOf(r)["perf.run_index"])).toEqual(["1", "2", "1", "3"])
	})

	describe("run_index state lifetime", () => {
		const run = (lane: PerfLane, id = "s1") =>
			lane.closeRun(lane.openRun(id, undefined), { agentLoops: 1, aborted: false })
		const indexes = (h: RunHarness) => runsOf(h.sent).map((r) => attrsOf(r)["perf.run_index"])

		it("the last owner's release forgets the state", () => {
			const h = runHarness()
			const lane = started(h)
			lane.retainRunIndex("s1")
			run(lane)
			run(lane)
			lane.releaseRunIndex("s1", false)
			run(lane)
			expect(indexes(h)).toEqual(["1", "2", "1"])
		})

		it("a release keeps the state while another owner of the same id is live", () => {
			const h = runHarness()
			const lane = started(h)
			lane.retainRunIndex("s1")
			run(lane)
			lane.retainRunIndex("s1")
			lane.releaseRunIndex("s1", false)
			run(lane)
			expect(indexes(h)).toEqual(["1", "2"])
		})

		it("a reload release keeps the state for the next owner", () => {
			const h = runHarness()
			const lane = started(h)
			lane.retainRunIndex("s1")
			run(lane)
			lane.releaseRunIndex("s1", true)
			lane.retainRunIndex("s1")
			run(lane)
			expect(indexes(h)).toEqual(["1", "2"])
		})

		it("a later release forgets state kept by a reload", () => {
			const h = runHarness()
			const lane = started(h)
			lane.retainRunIndex("s1")
			run(lane)
			lane.releaseRunIndex("s1", true)
			lane.retainRunIndex("s1")
			lane.releaseRunIndex("s1", false)
			run(lane)
			expect(indexes(h)).toEqual(["1", "1"])
		})

		it("releasing an unknown id, or one already forgotten, does nothing", () => {
			const h = runHarness()
			const lane = started(h)
			expect(() => lane.releaseRunIndex("nope", false)).not.toThrow()
			lane.retainRunIndex("s1")
			lane.releaseRunIndex("s1", false)
			lane.releaseRunIndex("s1", false)
			lane.retainRunIndex("s1")
			run(lane)
			lane.retainRunIndex("s1")
			lane.releaseRunIndex("s1", false)
			run(lane)
			expect(indexes(h)).toEqual(["1", "2"])
		})

		it("only a retained id is released, other sessions keep counting", () => {
			const h = runHarness()
			const lane = started(h)
			lane.retainRunIndex("s1")
			lane.retainRunIndex("s2")
			run(lane, "s1")
			run(lane, "s2")
			lane.releaseRunIndex("s1", false)
			run(lane, "s2")
			expect(indexes(h)).toEqual(["1", "1", "2"])
		})

		it("a load reset still applies to a retained session", () => {
			const h = runHarness()
			const lane = started(h)
			lane.retainRunIndex("s1")
			run(lane)
			h.s.now += 10
			const mark = lane.startLoad("load:x")
			h.s.now += 10
			lane.finishLoad(mark, "load", END)
			lane.endLoad(mark)
			run(lane)
			expect(indexes(h)).toEqual(["1", "1"])
		})

		it("retain after beginExit and release after it do not throw", () => {
			const h = runHarness()
			const lane = started(h)
			lane.retainRunIndex("s1")
			lane.beginExit()
			expect(() => lane.retainRunIndex("s2")).not.toThrow()
			expect(() => lane.releaseRunIndex("s1", false)).not.toThrow()
			expect(() => lane.releaseRunIndex("s2", false)).not.toThrow()
		})
	})

	it.each([
		[0, false],
		[3, true],
	])("agent_loops %i and aborted %s are sent as given", (agentLoops, aborted) => {
		const h = runHarness()
		const lane = started(h)
		lane.closeRun(lane.openRun("s1", undefined), { agentLoops, aborted })
		const attrs = attrsOf(runsOf(h.sent)[0])
		expect(attrs["perf.agent_loops"]).toBe(String(agentLoops))
		expect(attrs["perf.aborted"]).toBe(String(aborted))
	})

	it("Linux fields are deltas", () => {
		const h = runHarness()
		const lane = started(h)
		h.r.io = { rchar: 100, wchar: 10 }
		h.r.stat = { cutime: 5, cstime: 2 }
		const mark = lane.openRun("s1", undefined)
		h.s.now += 10
		h.r.io = { rchar: 350, wchar: 40 }
		h.r.stat = { cutime: 9, cstime: 4 }
		lane.closeRun(mark, { agentLoops: 1, aborted: false })
		const attrs = attrsOf(runsOf(h.sent)[0])
		expect(attrs["perf.read_bytes"]).toBe("250")
		expect(attrs["perf.write_bytes"]).toBe("30")
		expect(attrs["perf.child_cpu_ms"]).toBe("60")
	})

	it("a missing end io or stat omits only those fields", () => {
		const h = runHarness()
		const lane = started(h)
		h.r.io = { rchar: 100, wchar: 10 }
		h.r.stat = { cutime: 5, cstime: 2 }
		const mark = lane.openRun("s1", undefined)
		h.s.now += 10
		h.r.io = undefined
		lane.closeRun(mark, { agentLoops: 1, aborted: false })
		let attrs = attrsOf(runsOf(h.sent)[0])
		expect(attrs["perf.read_bytes"]).toBeUndefined()
		expect(attrs["perf.write_bytes"]).toBeUndefined()
		expect(attrs["perf.child_cpu_ms"]).toBe("0")

		h.r.io = { rchar: 1, wchar: 1 }
		h.r.stat = { cutime: 5, cstime: 2 }
		const mark2 = lane.openRun("s1", undefined)
		h.r.stat = undefined
		lane.closeRun(mark2, { agentLoops: 1, aborted: false })
		attrs = attrsOf(runsOf(h.sent)[1])
		expect(attrs["perf.child_cpu_ms"]).toBeUndefined()
		expect(attrs["perf.read_bytes"]).toBe("0")
	})

	it("session.parent_id is sent only when passed", () => {
		const h = runHarness()
		const lane = started(h)
		lane.closeRun(lane.openRun("s1", "p1"), { agentLoops: 1, aborted: false })
		lane.closeRun(lane.openRun("s1", ""), { agentLoops: 1, aborted: false })
		const [a, b] = runsOf(h.sent).map(attrsOf)
		expect(a["session.parent_id"]).toBe("p1")
		expect(b["session.parent_id"]).toBeUndefined()
	})

	it("overlapped is true when another key was present during the run", () => {
		const h = runHarness()
		const lane = started(h)
		lane.registry.add("x")
		const mark = lane.openRun("s1", undefined)
		lane.registry.remove("x")
		lane.closeRun(mark, { agentLoops: 1, aborted: false })
		expect(attrsOf(runsOf(h.sent)[0])["perf.overlapped"]).toBe("true")
	})

	it("a negative duration skips the event without using a seq", async () => {
		const h = runHarness()
		const lane = started(h)
		h.s.now = 1000
		const mark = lane.openRun("s1", undefined)
		h.s.now = 500
		lane.closeRun(mark, { agentLoops: 1, aborted: false })
		expect(runsOf(h.sent)).toHaveLength(0)

		h.s.now = 30_000
		await vi.advanceTimersByTimeAsync(30_000)
		const windows = windowsOf(h.sent)
		expect(windows).toHaveLength(1)
		expect(attrsOf(windows[0])["perf.seq"]).toBe("1")
	})

	it("closeRun removes the run key even when the event is skipped", async () => {
		const h = runHarness()
		const lane = started(h)
		h.s.now = 1000
		const mark = lane.openRun("s1", undefined)
		h.s.now = 500
		lane.closeRun(mark, { agentLoops: 1, aborted: false })

		h.s.now = 30_000
		await vi.advanceTimersByTimeAsync(30_000)
		h.s.now = 60_000
		await vi.advanceTimersByTimeAsync(30_000)
		const idle = windowsOf(h.sent).map((r) => attrsOf(r)["perf.idle"])
		expect(idle).toEqual(["false", "true"])
	})

	it("cpu_ms floors the sum, not each part", () => {
		const h = runHarness()
		const lane = started(h)
		const mark = lane.openRun("s1", undefined)
		h.s.now += 10
		h.s.cpuUs += 1_500
		h.r.sys += 700
		lane.closeRun(mark, { agentLoops: 1, aborted: false })
		expect(attrsOf(runsOf(h.sent)[0])["perf.cpu_ms"]).toBe("2")
	})

	it("dropRun removes the key and sends nothing", async () => {
		const h = runHarness()
		const lane = started(h)
		const mark = lane.openRun("s1", undefined)
		lane.dropRun(mark)
		expect(runsOf(h.sent)).toHaveLength(0)

		h.s.now = 30_000
		await vi.advanceTimersByTimeAsync(30_000)
		h.s.now = 60_000
		await vi.advanceTimersByTimeAsync(30_000)
		expect(windowsOf(h.sent).map((r) => attrsOf(r)["perf.idle"])).toEqual(["false", "true"])
	})

	it("closeRun after beginExit sends nothing and does not throw", () => {
		const h = runHarness()
		const lane = started(h)
		const mark = lane.openRun("s1", undefined)
		lane.beginExit()
		const before = h.sent.length
		expect(() => lane.closeRun(mark, { agentLoops: 1, aborted: false })).not.toThrow()
		expect(() => lane.dropRun(mark)).not.toThrow()
		expect(h.sent).toHaveLength(before)
		expect(h.sent.at(-1)?.eventName).toBe("perf.window")
	})

	it("openRun after beginExit returns undefined", () => {
		const h = runHarness()
		const lane = started(h)
		lane.beginExit()
		expect(lane.openRun("s1", undefined)).toBeUndefined()
	})

	it("inactive lane: openRun returns undefined, closeRun(undefined) and dropRun(undefined) are no-ops, readProcStat is never called", () => {
		vi.stubEnv("KIMCHI_PERF_TELEMETRY", "0")
		const readProcStat = vi.fn(() => undefined)
		const h = harness({ readProcStat })
		startPerfLane(config(), h.deps)
		const lane = getPerfLane()
		expect(lane.openRun("s1", undefined)).toBeUndefined()
		expect(() => lane.closeRun(undefined, { agentLoops: 1, aborted: false })).not.toThrow()
		expect(() => lane.dropRun(undefined)).not.toThrow()
		expect(() => lane.retainRunIndex("s1")).not.toThrow()
		expect(() => lane.releaseRunIndex("s1", false)).not.toThrow()
		expect(readProcStat).not.toHaveBeenCalled()
		expect(h.sent).toHaveLength(0)
	})

	it("closeRun and dropRun with undefined on an active lane are no-ops", () => {
		const h = runHarness()
		const lane = started(h)
		lane.closeRun(undefined, { agentLoops: 1, aborted: false })
		lane.dropRun(undefined)
		expect(h.sent).toHaveLength(0)
	})

	it("a throwing dep in openRun returns undefined and leaves no key", async () => {
		const h = runHarness()
		let boom = false
		h.deps.cpuUsage = () => {
			if (boom) throw new Error("cpu")
			return { user: 0, system: 0 }
		}
		const lane = started(h)
		boom = true
		expect(lane.openRun("s1", undefined)).toBeUndefined()
		boom = false
		h.s.now = 30_000
		await vi.advanceTimersByTimeAsync(30_000)
		h.s.now = 60_000
		await vi.advanceTimersByTimeAsync(30_000)
		expect(attrsOf(windowsOf(h.sent)[1])["perf.idle"]).toBe("true")
	})
})

describe("perf.load", () => {
	interface LoadHarness extends Harness {
		r: { rss: number; sys: number; fail: string | undefined }
		stat: ReturnType<typeof vi.fn>
		procStat: ReturnType<typeof vi.fn>
	}

	function loadHarness(over: Partial<LaneDeps> = {}): LoadHarness {
		const r: LoadHarness["r"] = { rss: 1000, sys: 0, fail: undefined }
		const boom = (what: string) => {
			if (r.fail === what) throw new Error(what)
		}
		const stat = vi.fn((_path: string): number => {
			throw Object.assign(new Error("x"), { code: "ENOENT" })
		})
		const sent: LogRecord[] = []
		const procStat = vi.fn(() => undefined)
		const h = harness({
			cpuUsage: () => {
				boom("cpuUsage")
				return { user: h.s.cpuUs, system: r.sys }
			},
			rss: () => {
				boom("rss")
				return r.rss
			},
			send: vi.fn((records: LogRecord[]) => {
				boom("send")
				sent.push(...records)
				return Promise.resolve()
			}),
			statSize: stat,
			readProcStat: procStat,
			...over,
		})
		const full = { ...h, sent, r, stat, procStat }
		clock = full
		return full
	}

	function started(h: LoadHarness, opts: { skipStartupLoad?: boolean } = { skipStartupLoad: true }) {
		startPerfLane(config(), h.deps, opts)
		const lane = getPerfLane()
		if (opts.skipStartupLoad) lane.mainSessionStarted(END)
		return lane
	}

	const endOf =
		(sessionId: string, sessionFile: string | undefined = undefined, entries: Array<{ type: string }> = []) =>
		() => ({ sessionId, sessionFile, entries })
	let clock: LoadHarness | undefined
	// Time moves forward around each run, so a load that starts later is strictly after earlier runs.
	const runOnce = (lane: ReturnType<typeof getPerfLane>, id: string) => {
		if (clock) clock.s.now += 10
		lane.closeRun(lane.openRun(id, undefined), { agentLoops: 1, aborted: false })
		if (clock) clock.s.now += 10
	}
	const runIndexes = (sent: LogRecord[]) => runsOf(sent).map((r) => attrsOf(r)["perf.run_index"])

	it("startLoad/finishLoad sends one perf.load with exactly the contract keys", () => {
		const h = loadHarness({ readProcIo: () => ({ rchar: 1, wchar: 2 }) })
		h.procStat.mockReturnValue({ cutime: 1, cstime: 1 })
		h.stat.mockReturnValue(2048)
		const lane = started(h)
		h.procStat.mockClear()
		h.s.now = 100
		const mark = lane.startLoad("load:x")
		h.s.now += 250.6
		h.s.cpuUs += 3_000_000
		h.r.rss = 4096
		lane.finishLoad(mark, "load", endOf("s1", "/f.jsonl", [{ type: "message" }]))

		const loads = loadsOf(h.sent)
		expect(loads).toHaveLength(1)
		expect(loads[0].eventName).toBe("perf.load")
		const attrs = attrsOf(loads[0])
		expect(Object.keys(attrs).sort()).toEqual(
			[
				"client",
				"session.id",
				"perf.process_id",
				"perf.device_id",
				"source",
				"telemetry.os",
				"telemetry.arch",
				"telemetry.is_wsl",
				"telemetry.cli_version",
				"perf.reason",
				"perf.resumed",
				"perf.session_bytes",
				"perf.rss_end_bytes",
				"perf.overlapped",
				"perf.duration_ms",
				"perf.cpu_ms",
				"perf.seq",
			].sort(),
		)
		expect(attrs["perf.reason"]).toBe("load")
		expect(attrs["perf.resumed"]).toBe("true")
		expect(attrs["perf.session_bytes"]).toBe("2048")
		expect(attrs["perf.rss_end_bytes"]).toBe("4096")
		expect(attrs["perf.overlapped"]).toBe("false")
		expect(attrs["perf.duration_ms"]).toBe("250")
		expect(attrs["perf.cpu_ms"]).toBe("3000")
		expect(attrs["session.id"]).toBe("s1")
		expect(h.stat).toHaveBeenCalledWith("/f.jsonl")
		expect(h.procStat).not.toHaveBeenCalled()
	})

	it("never sends session.parent_id, even when the lane has a window parent id", () => {
		vi.stubEnv("KIMCHI_SUBAGENT", "1")
		vi.stubEnv("KIMCHI_PARENT_SESSION_ID", "p1")
		const h = loadHarness()
		const lane = started(h)
		lane.finishLoad(lane.startLoad("load:x"), "new", endOf("s1"))
		expect("session.parent_id" in attrsOf(loadsOf(h.sent)[0])).toBe(false)
	})

	it("an end getter that throws sends nothing, does not reset and does not throw", () => {
		const h = loadHarness()
		const lane = started(h)
		runOnce(lane, "s1")
		runOnce(lane, "s1")
		const mark = lane.startLoad("load:x")
		expect(() =>
			lane.finishLoad(mark, "load", () => {
				throw new Error("end")
			}),
		).not.toThrow()
		expect(loadsOf(h.sent)).toHaveLength(0)
		lane.endLoad(mark)
		runOnce(lane, "s1")
		expect(runIndexes(h.sent)).toEqual(["1", "2", "3"])
	})

	it.each([
		"rss",
		"statSize",
		"send",
		"cpuUsage",
	] as const)("a dep that throws inside finishLoad (%s) does not escape", (failing) => {
		const h = loadHarness()
		h.stat.mockReturnValue(1)
		const lane = started(h)
		const mark = lane.startLoad("load:x")
		if (failing === "statSize") {
			h.stat.mockImplementation(() => {
				throw new Error("io")
			})
		} else {
			h.r.fail = failing
		}
		expect(() => lane.finishLoad(mark, "load", endOf("s1", "/f"))).not.toThrow()
		expect(() => lane.endLoad(mark)).not.toThrow()
		expect(loadsOf(h.sent)).toHaveLength(0)
	})

	it("new session: resumed false, session_bytes 0", () => {
		const h = loadHarness()
		const lane = started(h)
		lane.finishLoad(lane.startLoad("load:x"), "new", endOf("s2", undefined, [{ type: "model_change" }]))
		const attrs = attrsOf(loadsOf(h.sent)[0])
		expect(attrs["perf.reason"]).toBe("new")
		expect(attrs["perf.resumed"]).toBe("false")
		expect(attrs["perf.session_bytes"]).toBe("0")
		expect(h.stat).not.toHaveBeenCalled()
	})

	it("finishLoad resets run_index for that session only", () => {
		const h = loadHarness()
		const lane = started(h)
		runOnce(lane, "s1")
		runOnce(lane, "s1")
		runOnce(lane, "s2")
		const mark = lane.startLoad("load:x")
		lane.finishLoad(mark, "load", endOf("s1"))
		lane.endLoad(mark)
		runOnce(lane, "s1")
		runOnce(lane, "s2")
		expect(runsOf(h.sent).map((r) => `${attrsOf(r)["session.id"]}:${attrsOf(r)["perf.run_index"]}`)).toEqual([
			"s1:1",
			"s1:2",
			"s2:1",
			"s1:1",
			"s2:2",
		])
	})

	it("a stat error skips the event, uses no seq, and still resets run_index", async () => {
		const h = loadHarness()
		h.stat.mockImplementation(() => {
			throw Object.assign(new Error("denied"), { code: "EACCES" })
		})
		const lane = started(h)
		runOnce(lane, "s1")
		const mark = lane.startLoad("load:x")
		lane.finishLoad(mark, "load", endOf("s1", "/f"))
		lane.endLoad(mark)
		expect(loadsOf(h.sent)).toHaveLength(0)
		runOnce(lane, "s1")
		expect(runIndexes(h.sent)).toEqual(["1", "1"])
		expect(runsOf(h.sent).map((r) => attrsOf(r)["perf.seq"])).toEqual(["1", "2"])
	})

	it("a negative duration skips the load without a seq", () => {
		const h = loadHarness()
		const lane = started(h)
		h.s.now = 1000
		const mark = lane.startLoad("load:x")
		h.s.now = 500
		lane.finishLoad(mark, "load", endOf("s1"))
		expect(loadsOf(h.sent)).toHaveLength(0)
		h.s.now = 2000
		lane.finishLoad(lane.startLoad("load:y"), "load", endOf("s1"))
		expect(attrsOf(loadsOf(h.sent)[0])["perf.seq"]).toBe("1")
	})

	it("finishLoad does not remove the key; endLoad does", async () => {
		const h = loadHarness()
		const lane = started(h)
		const mark = lane.startLoad("load:x")
		lane.finishLoad(mark, "load", endOf("s1"))
		h.s.now = 30_000
		await vi.advanceTimersByTimeAsync(30_000)
		lane.registry.takeWasBusy()
		// key still present: still busy
		expect(lane.registry.takeWasBusy()).toBe(true)
		lane.endLoad(mark)
		lane.registry.takeWasBusy()
		expect(lane.registry.takeWasBusy()).toBe(false)
	})

	it("trackLoad passes the mark, holds the key while fn runs and returns its value", async () => {
		const h = loadHarness()
		const lane = started(h)
		lane.registry.takeWasBusy()
		const result = await lane.trackLoad("load:x", async (mark) => {
			expect(mark?.key).toBe("load:x")
			lane.registry.takeWasBusy()
			expect(lane.registry.takeWasBusy()).toBe(true)
			return 42
		})
		expect(result).toBe(42)
		lane.registry.takeWasBusy()
		expect(lane.registry.takeWasBusy()).toBe(false)
	})

	it("trackLoad removes the key and rethrows when fn rejects", async () => {
		const h = loadHarness()
		const lane = started(h)
		await expect(
			lane.trackLoad("load:x", async () => {
				throw new Error("boom")
			}),
		).rejects.toThrow("boom")
		lane.registry.takeWasBusy()
		expect(lane.registry.takeWasBusy()).toBe(false)
	})

	it("trackLoad after beginExit runs fn with an undefined mark", async () => {
		const h = loadHarness()
		const lane = started(h)
		lane.beginExit()
		const fn = vi.fn(async (mark: unknown) => mark)
		await expect(lane.trackLoad("load:x", fn)).resolves.toBeUndefined()
		expect(fn).toHaveBeenCalledTimes(1)
	})

	it("two loads at once are both overlapped", () => {
		const h = loadHarness()
		const lane = started(h)
		const a = lane.startLoad("load:a")
		const b = lane.startLoad("load:b")
		lane.finishLoad(a, "load", endOf("s1"))
		lane.finishLoad(b, "load", endOf("s2"))
		expect(loadsOf(h.sent).map((r) => attrsOf(r)["perf.overlapped"])).toEqual(["true", "true"])
	})

	it("a run opened during a new load keeps run_index unique", () => {
		const h = loadHarness()
		const lane = started(h)
		h.s.now = 10
		const mark = lane.startLoad("load:x")
		h.s.now = 20
		const run = lane.openRun("s2", undefined)
		h.s.now = 30
		lane.finishLoad(mark, "new", endOf("s2"))
		lane.endLoad(mark)
		lane.closeRun(run, { agentLoops: 1, aborted: false })
		runOnce(lane, "s2")
		expect(runIndexes(h.sent)).toEqual(["1", "2"])
		expect(attrsOf(loadsOf(h.sent)[0])["perf.overlapped"]).toBe("true")
		expect(attrsOf(runsOf(h.sent)[0])["perf.overlapped"]).toBe("true")
	})

	it("a run opened during a reload of a session with history continues the count", () => {
		const h = loadHarness()
		const lane = started(h)
		runOnce(lane, "s1")
		h.s.now = 10
		const mark = lane.startLoad("load:x")
		h.s.now = 20
		const run = lane.openRun("s1", undefined)
		h.s.now = 30
		lane.finishLoad(mark, "load", endOf("s1"))
		lane.endLoad(mark)
		lane.closeRun(run, { agentLoops: 1, aborted: false })
		runOnce(lane, "s1")
		expect(runIndexes(h.sent)).toEqual(["1", "2", "3"])
	})

	it("a run of another session during the load does not stop the reset", () => {
		const h = loadHarness()
		const lane = started(h)
		runOnce(lane, "s1")
		runOnce(lane, "s1")
		h.s.now += 10
		const mark = lane.startLoad("load:x")
		h.s.now += 10
		runOnce(lane, "s9")
		h.s.now += 10
		lane.finishLoad(mark, "load", endOf("s1"))
		lane.endLoad(mark)
		runOnce(lane, "s1")
		expect(runIndexes(h.sent)).toEqual(["1", "2", "1", "1"])
	})

	it("a run of that session that opened before the load started does not stop the reset", () => {
		const h = loadHarness()
		const lane = started(h)
		h.s.now = 5
		const run = lane.openRun("s1", undefined)
		h.s.now = 10
		const mark = lane.startLoad("load:x")
		h.s.now = 20
		lane.finishLoad(mark, "load", endOf("s1"))
		lane.endLoad(mark)
		lane.closeRun(run, { agentLoops: 1, aborted: false })
		runOnce(lane, "s1")
		expect(runIndexes(h.sent)).toEqual(["1", "1"])
	})

	it("a run opened at the load start timestamp keeps run_index unique", () => {
		const h = loadHarness()
		const lane = started(h)
		h.s.now = 10
		const mark = lane.startLoad("load:x")
		const run = lane.openRun("s1", undefined)
		lane.finishLoad(mark, "load", endOf("s1"))
		lane.endLoad(mark)
		h.s.now = 20
		lane.closeRun(run, { agentLoops: 1, aborted: false })
		h.s.now = 30
		lane.closeRun(lane.openRun("s1", undefined), { agentLoops: 1, aborted: false })
		expect(runIndexes(h.sent)).toEqual(["1", "2"])
	})

	it("an earlier run at the load start timestamp also suppresses the reset", () => {
		const h = loadHarness()
		const lane = started(h)
		h.s.now = 10
		lane.closeRun(lane.openRun("s1", undefined), { agentLoops: 1, aborted: false })
		const mark = lane.startLoad("load:x")
		lane.finishLoad(mark, "load", endOf("s1"))
		lane.endLoad(mark)
		h.s.now = 20
		lane.closeRun(lane.openRun("s1", undefined), { agentLoops: 1, aborted: false })
		expect(runIndexes(h.sent)).toEqual(["1", "2"])
	})

	it("startup load: period from process start", () => {
		const h = loadHarness()
		h.s.now = 812.4
		h.deps.cpuUsage = () => ({ user: 300_000, system: 100_000 })
		startPerfLane(config(), h.deps)
		getPerfLane().mainSessionStarted(endOf("s1", undefined, [{ type: "message" }]))
		const loads = loadsOf(h.sent)
		expect(loads).toHaveLength(1)
		const attrs = attrsOf(loads[0])
		expect(attrs["perf.reason"]).toBe("startup")
		expect(attrs["perf.duration_ms"]).toBe("812")
		expect(attrs["perf.cpu_ms"]).toBe("400")
		expect(attrs["perf.resumed"]).toBe("true")
	})

	it("startup load is sent once", () => {
		const h = loadHarness()
		startPerfLane(config(), h.deps)
		getPerfLane().mainSessionStarted(END)
		getPerfLane().mainSessionStarted(END)
		expect(loadsOf(h.sent)).toHaveLength(1)
	})

	it("an end getter that throws at startup sends nothing and still removes the key", async () => {
		const h = loadHarness()
		startPerfLane(config(), h.deps)
		const lane = getPerfLane()
		expect(() =>
			lane.mainSessionStarted(() => {
				throw new Error("end")
			}),
		).not.toThrow()
		expect(loadsOf(h.sent)).toHaveLength(0)
		lane.registry.takeWasBusy()
		expect(lane.registry.takeWasBusy()).toBe(false)
		lane.mainSessionStarted(END)
		expect(loadsOf(h.sent)).toHaveLength(0)
	})

	it("skipStartupLoad: no startup event, key removed, run_index reset", () => {
		const h = loadHarness()
		startPerfLane(config(), h.deps, { skipStartupLoad: true })
		const lane = getPerfLane()
		lane.mainSessionStarted(endOf("s1"))
		expect(loadsOf(h.sent)).toHaveLength(0)
		runOnce(lane, "s1")
		expect(runIndexes(h.sent)).toEqual(["1"])
		lane.registry.takeWasBusy()
		expect(lane.registry.takeWasBusy()).toBe(false)
	})

	it("skipStartupLoad does not reset when a run of that session opened during startup", () => {
		const h = loadHarness()
		startPerfLane(config(), h.deps, { skipStartupLoad: true })
		const lane = getPerfLane()
		h.s.now = 50
		const run = lane.openRun("s1", undefined)
		lane.mainSessionStarted(endOf("s1"))
		lane.closeRun(run, { agentLoops: 1, aborted: false })
		runOnce(lane, "s1")
		expect(runIndexes(h.sent)).toEqual(["1", "2"])
	})

	it.each([
		[true, {}, "acp"],
		[false, { KIMCHI_SUBAGENT: "1", KIMCHI_PARENT_SOURCE: "acp" }, "acp"],
		[false, { KIMCHI_SUBAGENT: "1" }, "cli"],
		[false, { KIMCHI_PARENT_SOURCE: "acp" }, "cli"],
		[false, { KIMCHI_SUBAGENT: "1", KIMCHI_PARENT_SOURCE: "ACP" }, "cli"],
	] as const)("reportedSource(%s, %j) is %s", (acpHost, env, want) => {
		expect(reportedSource(acpHost, env)).toBe(want)
	})

	it("an ACP child reports source acp but keeps CLI behavior", async () => {
		vi.stubEnv("KIMCHI_SUBAGENT", "1")
		vi.stubEnv("KIMCHI_PARENT_SOURCE", "acp")
		const h = loadHarness({ isAcpSessionHost: () => false })
		startPerfLane(config(), h.deps)
		const lane = getPerfLane()
		expect(lane.source).toBe("acp")
		expect(lane.acpHost).toBe(false)
		lane.mainSessionStarted(endOf("s1"))
		const loads = loadsOf(h.sent)
		expect(loads).toHaveLength(1)
		expect(attrsOf(loads[0])["perf.reason"]).toBe("startup")
		expect(attrsOf(loads[0]).source).toBe("acp")
		expect("session.parent_id" in attrsOf(loads[0])).toBe(false)
		await vi.advanceTimersByTimeAsync(30_000)
		const w = windowsOf(h.sent)
		expect(w.length).toBeGreaterThan(0)
		expect(attrsOf(w[0]).source).toBe("acp")
	})

	it("ACP host lane: no startup key exists and no startup load is sent", () => {
		const h = loadHarness({ isAcpSessionHost: () => true })
		startPerfLane(config(), h.deps)
		const lane = getPerfLane()
		expect(lane.source).toBe("acp")
		lane.registry.takeWasBusy()
		expect(lane.registry.takeWasBusy()).toBe(false)
	})

	it("pending load: setPendingLoad then finishPendingLoad sends reason new with the period from the mark", () => {
		const h = loadHarness()
		const lane = started(h)
		h.s.now = 1000
		h.s.cpuUs = 1_000_000
		lane.setPendingLoad("old")
		expect(lane.registry.getPending()?.oldSessionId).toBe("old")
		expect(lane.registry.getPending()?.mark).toMatchObject({ t: 1000, cpu: { user: 1_000_000, system: 0 } })
		h.s.now = 1400
		h.s.cpuUs = 1_200_000
		lane.finishPendingLoad("new", endOf("s2"))
		const loads = loadsOf(h.sent)
		expect(loads).toHaveLength(1)
		const attrs = attrsOf(loads[0])
		expect(attrs["perf.reason"]).toBe("new")
		expect(attrs["perf.duration_ms"]).toBe("400")
		expect(attrs["perf.cpu_ms"]).toBe("200")
		expect(attrs["perf.overlapped"]).toBe("false")
		expect(lane.registry.getPending()).toBeUndefined()
		lane.registry.takeWasBusy()
		expect(lane.registry.takeWasBusy()).toBe(false)
	})

	it("finishPendingLoad without a pending mark sends nothing", () => {
		const h = loadHarness()
		const lane = started(h)
		lane.finishPendingLoad("resume", endOf("s2"))
		expect(loadsOf(h.sent)).toHaveLength(0)
	})

	it("finishPendingLoad clears the pending mark even when the end getter throws", () => {
		const h = loadHarness()
		const lane = started(h)
		lane.setPendingLoad("old")
		expect(() =>
			lane.finishPendingLoad("fork", () => {
				throw new Error("end")
			}),
		).not.toThrow()
		expect(loadsOf(h.sent)).toHaveLength(0)
		expect(lane.registry.getPending()).toBeUndefined()
	})

	it("the 10 min cap drops the pending mark without an event", async () => {
		const h = loadHarness()
		const lane = started(h)
		lane.setPendingLoad("old")
		h.s.now = 600_001
		await vi.advanceTimersByTimeAsync(30_000)
		expect(lane.registry.getPending()).toBeUndefined()
		lane.finishPendingLoad("new", endOf("s2"))
		expect(loadsOf(h.sent)).toHaveLength(0)
	})

	it("inactive lane: load methods are no-ops and nothing is read", async () => {
		vi.stubEnv("KIMCHI_PERF_TELEMETRY", "0")
		const h = loadHarness()
		startPerfLane(config(), h.deps)
		const lane = getPerfLane()
		const end = vi.fn(END)
		expect(lane.startLoad("load:x")).toBeUndefined()
		expect(() => lane.finishLoad(undefined, "load", end)).not.toThrow()
		expect(() => lane.endLoad(undefined)).not.toThrow()
		await expect(lane.trackLoad("load:x", async (mark) => mark)).resolves.toBeUndefined()
		expect(() => lane.setPendingLoad("s1")).not.toThrow()
		expect(() => lane.finishPendingLoad("new", end)).not.toThrow()
		expect(() => lane.mainSessionStarted(end)).not.toThrow()
		expect(end).not.toHaveBeenCalled()
		expect(h.procStat).not.toHaveBeenCalled()
		expect(h.sent).toHaveLength(0)
	})

	it("stopped lane: load methods are no-ops", () => {
		const h = loadHarness()
		const lane = started(h)
		const mark = lane.startLoad("load:x")
		lane.beginExit()
		const before = h.sent.length
		const nowCalls = vi.fn(h.deps.nowMs)
		h.deps.nowMs = nowCalls
		const end = vi.fn(END)
		expect(lane.startLoad("load:y")).toBeUndefined()
		expect(() => lane.finishLoad(mark, "load", end)).not.toThrow()
		expect(() => lane.endLoad(mark)).not.toThrow()
		expect(() => lane.setPendingLoad("s1")).not.toThrow()
		expect(() => lane.finishPendingLoad("new", end)).not.toThrow()
		expect(end).not.toHaveBeenCalled()
		expect(h.sent).toHaveLength(before)
		expect(h.procStat).not.toHaveBeenCalled()
	})

	it("finishLoad with an undefined mark is a no-op on an active lane", () => {
		const h = loadHarness()
		const lane = started(h)
		const end = vi.fn(END)
		lane.finishLoad(undefined, "load", end)
		expect(end).not.toHaveBeenCalled()
		expect(h.sent).toHaveLength(0)
	})
})
