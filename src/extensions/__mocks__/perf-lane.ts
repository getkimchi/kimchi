import { vi } from "vitest"

import type { TelemetryConfig } from "../../config.js"
import type { LaneDeps } from "../telemetry/perf/lane.js"
import type { LogRecord } from "../telemetry/transport.js"

export const PERF_TEST_DEVICE_ID = "11111111-2222-4333-8444-555555555555"

/** Flattens a log record's string attributes into a plain object. */
export function attrsOf(record: LogRecord): Record<string, string> {
	const out: Record<string, string> = {}
	for (const a of record.attributes) out[a.key] = String((a.value as { stringValue: string }).stringValue)
	return out
}

/** The perf.window records among the sent records. */
export function windowsOf(sent: LogRecord[]): LogRecord[] {
	return sent.filter((r) => r.eventName === "perf.window")
}

export function runsOf(sent: LogRecord[]): LogRecord[] {
	return sent.filter((r) => r.eventName === "perf.run")
}

export function loadsOf(sent: LogRecord[]): LogRecord[] {
	return sent.filter((r) => r.eventName === "perf.load")
}

/** A telemetry config that passes the perf lane gate. */
export function perfTestConfig(over: Partial<TelemetryConfig> = {}): TelemetryConfig {
	return {
		enabled: true,
		endpoint: "https://example.test/logs",
		metricsEndpoint: "",
		headers: { Authorization: "Bearer k" },
		apiKey: "k",
		...over,
	}
}

/**
 * Fake perf lane deps with fixed meter readings. Records passed to the
 * default `send` are pushed into `sent`.
 */
export function fakeLaneDeps(over: Partial<LaneDeps> = {}): { deps: LaneDeps; sent: LogRecord[] } {
	const sent: LogRecord[] = []
	const deps: LaneDeps = {
		nowMs: () => Date.now(),
		cpuUsage: () => ({ user: 0, system: 0 }),
		rss: () => 1000,
		maxRssKb: () => 1,
		readProcIo: () => undefined,
		readProcStat: () => undefined,
		statSize: () => {
			throw Object.assign(new Error("x"), { code: "ENOENT" })
		},
		eld: { percentile: () => 0, max: 0, count: 0, reset: vi.fn() },
		eldMonitor: { enable: vi.fn(), disable: vi.fn() },
		send: vi.fn(async (records: LogRecord[]) => {
			sent.push(...records)
		}),
		setInterval: vi.fn((fn: () => void, ms: number) => setInterval(fn, ms)),
		clearInterval: vi.fn((t: NodeJS.Timeout) => clearInterval(t)),
		isAcpSessionHost: () => false,
		getDeviceId: () => PERF_TEST_DEVICE_ID,
		getCachedUserAccountUuid: () => undefined,
		...over,
	}
	return { deps, sent }
}
