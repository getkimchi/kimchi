import { randomUUID } from "node:crypto"
import { statSync } from "node:fs"
import type { TelemetryConfig } from "../../../config.js"
import { isAcpSessionHost } from "../../../modes/acp/state.js"
import { onOrgPolicyChange } from "../../../org-policy.js"
import { ensureDeviceId } from "../../../posthog-device.js"
import { captureTelemetryPolicyGate, readEffectiveTelemetryConfig } from "../../../telemetry-policy.js"
import { getOsMetadata } from "../../../utils/os-metadata.js"
import { getDetectedVersion } from "../../../utils.js"
import { getAgentWorkerParentSessionId, isInProcessAgentWorker } from "../../agent-worker-context.js"
import { getCachedUserAccountUuid, hasTelemetryAuth } from "../pre-session.js"
import { buildLogRecord, type LogRecord, sendLogBatch } from "../transport.js"
import { formatInt } from "./format.js"
import type { RunMark, StartMark, SubmitMark } from "./marks.js"
import { hasMessages, readProcSelfStat, sessionBytes } from "./marks.js"
import { ActivityRegistry, PENDING_KEY, STARTUP_KEY } from "./registry.js"
import { defaultMeterDeps, type EldMonitor, type MeterDeps, WindowMeter } from "./window-meter.js"

const WINDOW_MS = 30_000
const RSS_SAMPLE_MS = 5_000
// Same value as TELEMETRY_DRAIN_TIMEOUT_MS. Importing it would pull session-context and its large import graph into the lane.
const EXIT_FLUSH_MS = 5_000

export type LoadReason = "startup" | "new" | "resume" | "fork" | "load"

export interface LoadEnd {
	sessionId: string
	sessionFile: string | undefined
	entries: ReadonlyArray<{ type: string }>
}

/** Read once, inside the lane's guard, so a throwing read never reaches the caller. */
export type LoadEndSource = () => LoadEnd

export interface RunEnd {
	agentLoops: number
	aborted: boolean
}

export interface PerfLane {
	readonly active: boolean
	/** Process kind: this process hosts ACP sessions. Drives behavior. */
	readonly acpHost: boolean
	/** Report-only value of the `source` attribute. */
	readonly source: "cli" | "acp"
	/** A no-op instance when the lane is inactive or stopped. */
	readonly registry: ActivityRegistry
	/** Non-ACP: first call sends the startup load (unless skipped) and removes STARTUP_KEY. Later calls do nothing. */
	mainSessionStarted(end: LoadEndSource): void
	/** Sync: clears timers, disables ELD, closes the exit window, marks stopped, starts its send. Idempotent. */
	beginExit(): void
	/** beginExit() if needed, then awaits in-flight perf sends until the deadline set by beginExit. */
	exitAndFlush(): Promise<void>
	/** Adds a run key and takes the start marks. Undefined when the lane is inactive, stopped or a required read throws. */
	openRun(sessionId: string, parentId: string | undefined): RunMark | undefined
	/** Sends perf.run unless the lane is stopped or a required value is rejected, then always removes the run key last. Overlap is read before removal. */
	closeRun(mark: RunMark | undefined, end: RunEnd): void
	/** Removes the run key and sends nothing. */
	dropRun(mark: RunMark | undefined): void
	/** Takes the session's submit mark: an input entered pi's input hooks, before every other handler. Replaces any previous mark; nothing is taken when a run of the session is open (the input joins it). */
	noteSubmit(sessionId: string): void
	/** Confirms the session's newest submit mark and records end-of-input readings: nothing earlier handled the input. */
	confirmSubmit(sessionId: string): void
	/** Discards the session's submit mark (session_shutdown). */
	discardSubmitMark(sessionId: string): void
	/** Counts one live owner of the session's run_index state. Call once per extension instance. */
	retainRunIndex(sessionId: string): void
	/** Forgets the session's run_index state when its last owner releases it. A reload keeps the state, because a reload is not a load. */
	releaseRunIndex(sessionId: string, reload: boolean): void
	/** Adds the key and takes the start marks. Undefined when the lane is inactive or stopped, or a read throws. */
	startLoad(key: string): StartMark | undefined
	/** Resets run_index, then sends perf.load. Does not remove the key. Sends nothing when `end` throws. */
	finishLoad(mark: StartMark | undefined, reason: LoadReason, end: LoadEndSource): void
	/** Removes the load key. */
	endLoad(mark: StartMark | undefined): void
	/** startLoad(key), then runs fn with the mark and calls endLoad when it settles. */
	trackLoad<T>(key: string, fn: (mark: StartMark | undefined) => Promise<T>): Promise<T>
	/** Takes a start mark for a session switch that has not happened yet. */
	setPendingLoad(oldSessionId: string): void
	/** Sends the load for the pending mark, if any, then clears it. */
	finishPendingLoad(reason: "new" | "resume" | "fork", end: LoadEndSource): void
}

export interface LaneDeps extends MeterDeps {
	eldMonitor: EldMonitor
	send(records: LogRecord[]): Promise<void>
	setInterval(fn: () => void, ms: number): NodeJS.Timeout
	clearInterval(timer: NodeJS.Timeout): void
	isAcpSessionHost(): boolean
	getDeviceId(): string
	readProcStat(): { cutime: number; cstime: number } | undefined
	statSize(path: string): number
	getCachedUserAccountUuid(): string | undefined
}

type MeterDepKey = keyof MeterDeps | "eldMonitor"
const METER_DEP_KEYS: MeterDepKey[] = ["nowMs", "cpuUsage", "rss", "maxRssKb", "readProcIo", "eld", "eldMonitor"]

const OPTIONAL_METER_KEYS = [
	"perf.read_bytes",
	"perf.write_bytes",
	"perf.el_p50_ms",
	"perf.el_p95_ms",
	"perf.el_p99_ms",
	"perf.el_max_ms",
] as const

class InertRegistry extends ActivityRegistry {
	constructor() {
		super(() => 0)
	}
	override add(): void {}
	override remove(): void {}
	override takeWasBusy(): boolean {
		return false
	}
	override isOverlapped(): boolean {
		return false
	}
	override setPending(): void {}
	override getPending(): undefined {
		return undefined
	}
	override clearPending(): void {}
	override expirePending(): void {}
}

const INERT_REGISTRY = new InertRegistry()

const INACTIVE_LANE: PerfLane = {
	active: false,
	acpHost: false,
	source: "cli",
	registry: INERT_REGISTRY,
	mainSessionStarted() {},
	startLoad: () => undefined,
	finishLoad() {},
	endLoad() {},
	trackLoad: (_key, fn) => fn(undefined),
	setPendingLoad() {},
	finishPendingLoad() {},
	beginExit() {},
	exitAndFlush: () => Promise.resolve(),
	openRun: () => undefined,
	closeRun() {},
	dropRun() {},
	noteSubmit() {},
	confirmSubmit() {},
	discardSubmitMark() {},
	retainRunIndex() {},
	releaseRunIndex() {},
}

let lane: PerfLane = INACTIVE_LANE
let startCalled = false
let stopPolicyWatcher: (() => void) | undefined

function attempt<T>(fn: () => T): T | undefined {
	try {
		return fn()
	} catch {
		return undefined
	}
}

function nonEmpty(v: unknown): string | undefined {
	return typeof v === "string" && v !== "" ? v : undefined
}

export function shouldStartPerfLane(config: TelemetryConfig, env: NodeJS.ProcessEnv, deviceId: () => string): boolean {
	if (!config.enabled) return false
	if (!config.endpoint) return false
	if (!hasTelemetryAuth(config)) return false
	const flag = env.KIMCHI_PERF_TELEMETRY
	if (flag === "0" || flag === "false") return false
	return nonEmpty(attempt(deviceId)) !== undefined
}

interface Fixed {
	processId: string
	deviceId: string
	acpHost: boolean
	source: "cli" | "acp"
	os: string | undefined
	arch: string | undefined
	isWsl: string | undefined
	version: string | undefined
	parentId: string | undefined
}

/** run_index state of one session id, shared by every live extension instance of that id. */
interface RunCount {
	runs: number
	openedAt: number
	owners: number
}

class ActiveLane implements PerfLane {
	readonly active = true
	private readonly reg: ActivityRegistry
	private readonly timers: NodeJS.Timeout[] = []
	private readonly inFlight = new Set<Promise<void>>()
	private stopped = false
	private deadline: Promise<void> | undefined
	private seq = 0
	private windowIndex = 0
	private readonly runCounts = new Map<string, RunCount>()
	/** Newest submit mark per session, taken by the early input observer and consumed at agent_start. */
	private readonly submitMarks = new Map<string, SubmitMark>()
	/** Live runs per session id: an input arriving while a run is open joins it and takes no mark. */
	private readonly openRuns = new Map<string, number>()
	private startupDone = false
	// Period from process start: performance.now() counts from timeOrigin and cpuUsage() is the total.
	private readonly startupMark: StartMark = { key: STARTUP_KEY, t: 0, cpu: { user: 0, system: 0 } }

	constructor(
		private readonly deps: LaneDeps,
		private readonly meter: WindowMeter,
		private readonly fixed: Fixed,
		private readonly opts: { skipStartupLoad?: boolean },
	) {
		this.reg = new ActivityRegistry(() => deps.nowMs())
		if (!fixed.acpHost) this.reg.add(STARTUP_KEY)
		this.addTimer(() => this.emitWindow("interval"), WINDOW_MS)
		this.addTimer(() => attempt(() => this.meter.sampleRss()), RSS_SAMPLE_MS)
	}

	get acpHost(): boolean {
		return this.fixed.acpHost
	}

	get source(): "cli" | "acp" {
		return this.fixed.source
	}

	get registry(): ActivityRegistry {
		return this.stopped ? INERT_REGISTRY : this.reg
	}

	mainSessionStarted(end: LoadEndSource): void {
		if (this.stopped || this.startupDone) return
		this.startupDone = true
		try {
			if (this.opts.skipStartupLoad) {
				const e = end()
				this.resetRunIndex(e.sessionId, this.startupMark)
			} else {
				this.finishLoad(this.startupMark, "startup", end)
			}
		} catch {
			// A failed startup load must not affect the session.
		} finally {
			attempt(() => this.reg.remove(STARTUP_KEY))
		}
	}

	startLoad(key: string): StartMark | undefined {
		if (this.stopped) return undefined
		try {
			const mark = this.takeMark(key)
			this.reg.add(key)
			return mark
		} catch {
			return undefined
		}
	}

	finishLoad(mark: StartMark | undefined, reason: LoadReason, end: LoadEndSource): void {
		if (!mark || this.stopped) return
		try {
			const e = end()
			this.resetRunIndex(e.sessionId, mark)
			const record = this.buildLoad(mark, reason, e)
			if (record) this.send(record)
		} catch {
			// A failed load event must not affect the session.
		}
	}

	endLoad(mark: StartMark | undefined): void {
		if (!mark) return
		attempt(() => this.reg.remove(mark.key))
	}

	async trackLoad<T>(key: string, fn: (mark: StartMark | undefined) => Promise<T>): Promise<T> {
		const mark = this.startLoad(key)
		try {
			return await fn(mark)
		} finally {
			this.endLoad(mark)
		}
	}

	setPendingLoad(oldSessionId: string): void {
		if (this.stopped) return
		attempt(() => this.reg.setPending(oldSessionId, this.takeMark(PENDING_KEY)))
	}

	finishPendingLoad(reason: "new" | "resume" | "fork", end: LoadEndSource): void {
		if (this.stopped) return
		try {
			const pending = this.reg.getPending()
			if (!pending) return
			this.finishLoad(pending.mark, reason, end)
			this.reg.clearPending()
		} catch {
			// The pending mark is dropped by its own cap if clearing failed.
		}
	}

	beginExit(): void {
		if (this.stopped) return
		for (const t of this.timers) attempt(() => this.deps.clearInterval(t))
		this.timers.length = 0
		attempt(() => this.deps.eldMonitor.disable())
		this.emitWindow("exit")
		this.stopped = true
		this.deadline = new Promise((resolve) => {
			setTimeout(resolve, EXIT_FLUSH_MS).unref()
		})
	}

	openRun(sessionId: string, parentId: string | undefined): RunMark | undefined {
		if (this.stopped) return undefined
		try {
			const now = this.deps.nowMs()
			const nowCpu = this.deps.cpuUsage()
			// A confirmed submit mark moves the measured start to the prompt's submit point; the run itself opens now.
			const submit = this.submitMarks.get(sessionId)
			const confirmed = submit?.confirmed
			const start = confirmed ? submit : undefined
			if (start) this.submitMarks.delete(sessionId)
			const cpu = start ? start.cpu : nowCpu
			const t = start ? start.t : now
			const preRun =
				start && confirmed
					? {
							inputMs: confirmed.t - start.t,
							inputCpuUs: confirmed.cpu.user + confirmed.cpu.system - start.cpu.user - start.cpu.system,
							prepareMs: now - confirmed.t,
							prepareCpuUs: nowCpu.user + nowCpu.system - confirmed.cpu.user - confirmed.cpu.system,
						}
					: undefined
			const io = attempt(() => this.deps.readProcIo())
			const stat = attempt(() => this.deps.readProcStat())
			const count = this.runCountOf(sessionId)
			const runIndex = count.runs + 1
			const key = `run:${randomUUID()}`
			count.runs = runIndex
			count.openedAt = now
			this.reg.add(key)
			this.openRuns.set(sessionId, (this.openRuns.get(sessionId) ?? 0) + 1)
			return {
				key,
				t,
				cpu,
				sessionId,
				parentId: nonEmpty(parentId),
				runIndex,
				io,
				childTicks: stat ? stat.cutime + stat.cstime : undefined,
				preRun,
			}
		} catch {
			return undefined
		}
	}

	closeRun(mark: RunMark | undefined, end: RunEnd): void {
		if (!mark) return
		this.endOpenRun(mark.sessionId)
		try {
			if (this.stopped) return
			const record = this.buildRun(mark, end)
			if (record) this.send(record)
		} catch {
			// A failed run event must not affect the session.
		} finally {
			attempt(() => this.reg.remove(mark.key))
		}
	}

	dropRun(mark: RunMark | undefined): void {
		if (!mark) return
		this.endOpenRun(mark.sessionId)
		attempt(() => this.reg.remove(mark.key))
	}

	noteSubmit(sessionId: string): void {
		if (this.stopped) return
		if ((this.openRuns.get(sessionId) ?? 0) > 0) {
			// The input joins the open run; it must not start another one.
			this.submitMarks.delete(sessionId)
			return
		}
		this.submitMarks.set(sessionId, { t: this.deps.nowMs(), cpu: this.deps.cpuUsage(), confirmed: undefined })
	}

	confirmSubmit(sessionId: string): void {
		const mark = this.submitMarks.get(sessionId)
		if (mark === undefined) return
		try {
			mark.confirmed = { t: this.deps.nowMs(), cpu: this.deps.cpuUsage() }
		} catch {
			// A failed reading leaves the mark unconfirmed without interrupting the input pipeline.
		}
	}

	discardSubmitMark(sessionId: string): void {
		this.submitMarks.delete(sessionId)
	}

	retainRunIndex(sessionId: string): void {
		if (!this.stopped) this.runCountOf(sessionId).owners += 1
	}

	releaseRunIndex(sessionId: string, reload: boolean): void {
		const count = this.runCounts.get(sessionId)
		if (!count) return
		count.owners -= 1
		// ACP can tear down a failed duplicate attach while the winner with the same id stays live.
		if (count.owners <= 0 && !reload) this.runCounts.delete(sessionId)
	}

	async exitAndFlush(): Promise<void> {
		this.beginExit()
		if (this.inFlight.size === 0) return
		await Promise.race([Promise.all(this.inFlight), this.deadline])
	}

	private addTimer(fn: () => void, ms: number): void {
		const timer = attempt(() =>
			this.deps.setInterval(() => {
				if (!this.stopped) fn()
			}, ms),
		)
		if (!timer) return
		attempt(() => timer.unref())
		this.timers.push(timer)
	}

	private emitWindow(reason: "interval" | "exit"): void {
		const record = this.buildWindow(reason)
		if (record) this.send(record)
	}

	private buildWindow(reason: "interval" | "exit"): LogRecord | undefined {
		try {
			this.windowIndex += 1
			this.reg.expirePending()
			const measured = this.meter.close()
			const idle = !this.reg.takeWasBusy()
			const optional: Record<string, string | undefined> = { "session.parent_id": this.fixed.parentId }
			for (const key of OPTIONAL_METER_KEYS) optional[key] = measured[key]
			return this.buildRecord(
				"perf.window",
				this.fixed.deviceId,
				{
					"perf.duration_ms": measured["perf.duration_ms"],
					"perf.cpu_ms": measured["perf.cpu_ms"],
					"perf.reason": reason,
					"perf.window_index": String(this.windowIndex),
					"perf.idle": String(idle),
					"perf.rss_max_bytes": measured["perf.rss_max_bytes"],
				},
				optional,
			)
		} catch {
			return undefined
		}
	}

	private takeMark(key: string): StartMark {
		return { key, t: this.deps.nowMs(), cpu: this.deps.cpuUsage() }
	}

	/**
	 * Skips the reset when a run of this session opened during the load: that run already took a run_index.
	 * Equal timestamps also skip it because event order is ambiguous and uniqueness takes priority.
	 */
	private resetRunIndex(sessionId: string, mark: StartMark): void {
		const count = this.runCounts.get(sessionId)
		if (count && count.openedAt < mark.t) count.runs = 0
	}

	private runCountOf(sessionId: string): RunCount {
		let count = this.runCounts.get(sessionId)
		if (!count) {
			count = { runs: 0, openedAt: Number.NEGATIVE_INFINITY, owners: 0 }
			this.runCounts.set(sessionId, count)
		}
		return count
	}

	private endOpenRun(sessionId: string): void {
		const open = this.openRuns.get(sessionId)
		if (open === undefined) return
		if (open <= 1) this.openRuns.delete(sessionId)
		else this.openRuns.set(sessionId, open - 1)
	}

	private buildLoad(mark: StartMark, reason: LoadReason, end: LoadEnd): LogRecord | undefined {
		const bytes = sessionBytes(end.sessionFile, this.deps.statSize)
		if (bytes === undefined) return undefined
		const elapsed = this.elapsedSince(mark)
		return this.buildRecord(
			"perf.load",
			end.sessionId,
			{
				"perf.reason": reason,
				"perf.resumed": String(hasMessages(end.entries)),
				"perf.session_bytes": formatInt(bytes),
				"perf.overlapped": String(this.reg.isOverlapped(mark.key)),
				...elapsed,
			},
			{},
		)
	}

	private buildRun(mark: RunMark, end: RunEnd): LogRecord | undefined {
		const elapsed = this.elapsedSince(mark)
		const io = attempt(() => this.deps.readProcIo())
		const stat = attempt(() => this.deps.readProcStat())
		const overlapped = this.reg.isOverlapped(mark.key)
		const optional: Record<string, string | undefined> = { "session.parent_id": mark.parentId }
		if (mark.preRun) {
			optional["perf.input_ms"] = formatInt(mark.preRun.inputMs)
			optional["perf.input_cpu_ms"] = formatInt(mark.preRun.inputCpuUs / 1000)
			optional["perf.prepare_ms"] = formatInt(mark.preRun.prepareMs)
			optional["perf.prepare_cpu_ms"] = formatInt(mark.preRun.prepareCpuUs / 1000)
		}
		if (mark.io && io) {
			optional["perf.read_bytes"] = formatInt(io.rchar - mark.io.rchar)
			optional["perf.write_bytes"] = formatInt(io.wchar - mark.io.wchar)
		}
		if (mark.childTicks !== undefined && stat) {
			// Linux child times are clock ticks. This assumes the common CLK_TCK value of 100.
			optional["perf.child_cpu_ms"] = formatInt((stat.cutime + stat.cstime - mark.childTicks) * 10)
		}
		return this.buildRecord(
			"perf.run",
			mark.sessionId,
			{
				...elapsed,
				"perf.run_index": String(mark.runIndex),
				"perf.agent_loops": formatInt(end.agentLoops),
				"perf.aborted": String(end.aborted),
				"perf.overlapped": String(overlapped),
			},
			optional,
		)
	}

	private elapsedSince(mark: StartMark): Record<string, string | undefined> {
		const t = this.deps.nowMs()
		const cpu = this.deps.cpuUsage()
		return {
			"perf.duration_ms": formatInt(t - mark.t),
			"perf.cpu_ms": formatInt((cpu.user + cpu.system - mark.cpu.user - mark.cpu.system) / 1000),
			"perf.rss_end_bytes": formatInt(this.deps.rss()),
		}
	}

	/** Adds the common attributes. Returns undefined when a required value is missing. Takes `perf.seq` last. */
	private buildRecord(
		eventName: "perf.window" | "perf.run" | "perf.load",
		sessionId: string,
		required: Record<string, string | undefined>,
		optional: Record<string, string | undefined>,
	): LogRecord | undefined {
		const f = this.fixed
		const all: Record<string, string | undefined> = {
			"perf.process_id": f.processId,
			"perf.device_id": f.deviceId,
			source: f.source,
			"telemetry.os": f.os,
			"telemetry.arch": f.arch,
			"telemetry.is_wsl": f.isWsl,
			"telemetry.cli_version": f.version,
			...required,
		}
		const attrs: Record<string, string> = {}
		for (const [key, value] of Object.entries(all)) {
			if (value === undefined || value === "") return undefined
			attrs[key] = value
		}
		const account = nonEmpty(attempt(() => this.deps.getCachedUserAccountUuid()))
		if (account !== undefined) attrs["user.account_uuid"] = account
		for (const [key, value] of Object.entries(optional)) {
			if (value !== undefined && value !== "") attrs[key] = value
		}
		this.seq += 1
		attrs["perf.seq"] = String(this.seq)
		return buildLogRecord(sessionId, eventName, attrs)
	}

	private send(record: LogRecord): void {
		let pending: Promise<void>
		try {
			pending = Promise.resolve(this.deps.send([record])).catch(() => {})
		} catch {
			return
		}
		this.inFlight.add(pending)
		void pending.finally(() => this.inFlight.delete(pending))
	}
}

function cheapDefaults(config: TelemetryConfig, canSend: () => boolean): Omit<LaneDeps, MeterDepKey> {
	return {
		send: (records) => sendLogBatch(config, records, undefined, canSend),
		setInterval: (fn, ms) => setInterval(fn, ms),
		clearInterval: (timer) => clearInterval(timer),
		isAcpSessionHost,
		getDeviceId: ensureDeviceId,
		getCachedUserAccountUuid: () => getCachedUserAccountUuid(config),
		readProcStat: readProcSelfStat,
		statSize: (path) => statSync(path).size,
	}
}

/** A subprocess child of an ACP host reports acp too, but keeps CLI behavior. Read once at lane start. */
export function reportedSource(acpHost: boolean, env: NodeJS.ProcessEnv): "cli" | "acp" {
	if (acpHost) return "acp"
	return env.KIMCHI_SUBAGENT === "1" && env.KIMCHI_PARENT_SOURCE === "acp" ? "acp" : "cli"
}

/** True when this lane reports for the CLI main session, not for ACP or an in-process subagent. */
export function ownsCliMainSession(lane: PerfLane): boolean {
	return !lane.acpHost && !isInProcessAgentWorker()
}

export function startPerfLane(
	config: TelemetryConfig,
	deps: Partial<LaneDeps> = {},
	opts: { skipStartupLoad?: boolean } = {},
): void {
	if (startCalled) return
	startCalled = true
	const canSend = captureTelemetryPolicyGate()
	stopPolicyWatcher?.()
	stopPolicyWatcher = onOrgPolicyChange(() => {
		const next = readEffectiveTelemetryConfig()
		if (canSend() && config.enabled === next.enabled) return
		lane.beginExit()
		lane = INACTIVE_LANE
		startCalled = false
		startPerfLane(next, deps, { skipStartupLoad: true })
	})
	try {
		const base = { ...cheapDefaults(config, canSend), ...deps }
		let deviceId = ""
		const getDeviceId = () => {
			deviceId = base.getDeviceId()
			return deviceId
		}
		if (!shouldStartPerfLane(config, process.env, getDeviceId)) return

		// Defaults that allocate the histogram are created only after the gate passes.
		const needsMeter = METER_DEP_KEYS.some((k) => deps[k] === undefined)
		const full: LaneDeps = { ...(needsMeter ? defaultMeterDeps() : undefined), ...base } as LaneDeps

		const os = attempt(getOsMetadata)
		const acpHost = attempt(() => full.isAcpSessionHost()) === true
		const fixed: Fixed = {
			processId: randomUUID(),
			deviceId,
			acpHost,
			source: reportedSource(acpHost, process.env),
			os: nonEmpty(os?.["telemetry.os"]),
			arch: nonEmpty(os?.["telemetry.arch"]),
			isWsl: typeof os?.["telemetry.is_wsl"] === "boolean" ? String(os["telemetry.is_wsl"]) : undefined,
			version: nonEmpty(attempt(getDetectedVersion)),
			parentId: nonEmpty(getAgentWorkerParentSessionId()),
		}

		attempt(() => full.eldMonitor.enable())
		let meter: WindowMeter
		try {
			meter = new WindowMeter(full)
		} catch {
			attempt(() => full.eldMonitor.disable())
			return
		}
		lane = new ActiveLane(full, meter, fixed, opts)
	} catch {
		lane = INACTIVE_LANE
	}
}

export function getPerfLane(): PerfLane {
	return lane
}

export function _resetPerfLaneForTests(): void {
	stopPolicyWatcher?.()
	stopPolicyWatcher = undefined
	lane.beginExit()
	lane = INACTIVE_LANE
	startCalled = false
}
