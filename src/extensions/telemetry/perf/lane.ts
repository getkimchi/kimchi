import { randomUUID } from "node:crypto"
import type { TelemetryConfig } from "../../../config.js"
import { isAcpSessionHost } from "../../../modes/acp/state.js"
import { ensureDeviceId } from "../../../posthog-device.js"
import { getOsMetadata } from "../../../utils/os-metadata.js"
import { getDetectedVersion } from "../../../utils.js"
import { getAgentWorkerParentSessionId, isInProcessAgentWorker } from "../../agent-worker-context.js"
import { getCachedUserAccountUuid, hasTelemetryAuth } from "../pre-session.js"
import { buildLogRecord, type LogRecord, sendLogBatch } from "../transport.js"
import { ActivityRegistry, STARTUP_KEY } from "./registry.js"
import { defaultMeterDeps, type EldMonitor, type MeterDeps, WindowMeter } from "./window-meter.js"

const WINDOW_MS = 30_000
const RSS_SAMPLE_MS = 5_000
// Same value as TELEMETRY_DRAIN_TIMEOUT_MS. Importing it would pull session-context and its large import graph into the lane.
const EXIT_FLUSH_MS = 5_000

export interface PerfLane {
	readonly active: boolean
	readonly source: "cli" | "acp"
	/** A no-op instance when the lane is inactive or stopped. */
	readonly registry: ActivityRegistry
	/** Non-ACP: removes STARTUP_KEY. Idempotent. */
	mainSessionStarted(): void
	/** Sync: clears timers, disables ELD, closes the exit window, marks stopped, starts its send. Idempotent. */
	beginExit(): void
	/** beginExit() if needed, then awaits in-flight perf sends until the deadline set by beginExit. */
	exitAndFlush(): Promise<void>
}

export interface LaneDeps extends MeterDeps {
	eldMonitor: EldMonitor
	send(records: LogRecord[]): Promise<void>
	setInterval(fn: () => void, ms: number): NodeJS.Timeout
	clearInterval(timer: NodeJS.Timeout): void
	isAcpSessionHost(): boolean
	getDeviceId(): string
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
	source: "cli",
	registry: INERT_REGISTRY,
	mainSessionStarted() {},
	beginExit() {},
	exitAndFlush: () => Promise.resolve(),
}

let lane: PerfLane = INACTIVE_LANE
let startCalled = false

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
	source: "cli" | "acp"
	os: string | undefined
	arch: string | undefined
	isWsl: string | undefined
	version: string | undefined
	parentId: string | undefined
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

	constructor(
		private readonly deps: LaneDeps,
		private readonly meter: WindowMeter,
		private readonly fixed: Fixed,
	) {
		this.reg = new ActivityRegistry(() => deps.nowMs())
		if (fixed.source === "cli") this.reg.add(STARTUP_KEY)
		this.addTimer(() => this.emitWindow("interval"), WINDOW_MS)
		this.addTimer(() => attempt(() => this.meter.sampleRss()), RSS_SAMPLE_MS)
	}

	get source(): "cli" | "acp" {
		return this.fixed.source
	}

	get registry(): ActivityRegistry {
		return this.stopped ? INERT_REGISTRY : this.reg
	}

	mainSessionStarted(): void {
		if (this.stopped) return
		this.reg.remove(STARTUP_KEY)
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
			const f = this.fixed
			const required: Record<string, string | undefined> = {
				"perf.process_id": f.processId,
				"perf.device_id": f.deviceId,
				source: f.source,
				"telemetry.os": f.os,
				"telemetry.arch": f.arch,
				"telemetry.is_wsl": f.isWsl,
				"telemetry.cli_version": f.version,
				"perf.duration_ms": measured["perf.duration_ms"],
				"perf.cpu_ms": measured["perf.cpu_ms"],
				"perf.reason": reason,
				"perf.window_index": String(this.windowIndex),
				"perf.idle": String(idle),
				"perf.rss_max_bytes": measured["perf.rss_max_bytes"],
			}
			const attrs: Record<string, string> = {}
			for (const [key, value] of Object.entries(required)) {
				if (value === undefined || value === "") return undefined
				attrs[key] = value
			}
			if (f.parentId !== undefined) attrs["session.parent_id"] = f.parentId
			const account = nonEmpty(attempt(() => this.deps.getCachedUserAccountUuid()))
			if (account !== undefined) attrs["user.account_uuid"] = account
			for (const key of OPTIONAL_METER_KEYS) {
				const value = measured[key]
				if (value !== undefined) attrs[key] = value
			}
			this.seq += 1
			attrs["perf.seq"] = String(this.seq)
			return buildLogRecord(f.deviceId, "perf.window", attrs)
		} catch {
			return undefined
		}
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

function cheapDefaults(config: TelemetryConfig): Omit<LaneDeps, MeterDepKey> {
	return {
		send: (records) => sendLogBatch(config, records),
		setInterval: (fn, ms) => setInterval(fn, ms),
		clearInterval: (timer) => clearInterval(timer),
		isAcpSessionHost,
		getDeviceId: ensureDeviceId,
		getCachedUserAccountUuid,
	}
}

/** True when this lane reports for the CLI main session, not for ACP or an in-process subagent. */
export function ownsCliMainSession(lane: PerfLane): boolean {
	return lane.source === "cli" && !isInProcessAgentWorker()
}

export function startPerfLane(config: TelemetryConfig, deps: Partial<LaneDeps> = {}): void {
	if (startCalled) return
	startCalled = true
	try {
		const base = { ...cheapDefaults(config), ...deps }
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
		const fixed: Fixed = {
			processId: randomUUID(),
			deviceId,
			source: attempt(() => full.isAcpSessionHost()) ? "acp" : "cli",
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
		lane = new ActiveLane(full, meter, fixed)
	} catch {
		lane = INACTIVE_LANE
	}
}

export function getPerfLane(): PerfLane {
	return lane
}

export function _resetPerfLaneForTests(): void {
	lane.beginExit()
	lane = INACTIVE_LANE
	startCalled = false
}
