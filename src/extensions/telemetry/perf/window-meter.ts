import { readFileSync } from "node:fs"
import { type IntervalHistogram, monitorEventLoopDelay } from "node:perf_hooks"
import { formatFloat, formatInt } from "./format.js"

export interface MeterDeps {
	nowMs: () => number
	cpuUsage: () => { user: number; system: number }
	rss: () => number
	maxRssKb: () => number
	readProcIo: () => { rchar: number; wchar: number } | undefined
	eld: Pick<IntervalHistogram, "percentile" | "max" | "count" | "reset">
}

/** Lifecycle of the event-loop delay histogram behind `MeterDeps.eld`. */
export type EldMonitor = Pick<IntervalHistogram, "enable" | "disable">

interface Baseline {
	t: number
	cpu: { user: number; system: number }
	maxRssKb: number
	io: { rchar: number; wchar: number } | undefined
}

export class WindowMeter {
	private start: Baseline
	private sampledMax = 0

	constructor(private readonly deps: MeterDeps) {
		this.start = this.snapshot()
	}

	sampleRss(): void {
		this.sampledMax = Math.max(this.sampledMax, this.deps.rss())
	}

	close(): Record<string, string> {
		this.sampleRss()
		const end = this.snapshot()
		const out: Record<string, string> = {}
		const put = (key: string, value: string | undefined) => {
			if (value !== undefined) out[key] = value
		}

		put("perf.duration_ms", formatInt(end.t - this.start.t))
		put("perf.cpu_ms", formatInt((end.cpu.user + end.cpu.system - this.start.cpu.user - this.start.cpu.system) / 1000))
		const rssMax = end.maxRssKb > this.start.maxRssKb ? Math.max(this.sampledMax, end.maxRssKb * 1024) : this.sampledMax
		put("perf.rss_max_bytes", formatInt(rssMax))

		if (this.start.io && end.io) {
			put("perf.read_bytes", formatInt(end.io.rchar - this.start.io.rchar))
			put("perf.write_bytes", formatInt(end.io.wchar - this.start.io.wchar))
		}

		const { eld } = this.deps
		if (eld.count > 0) {
			const p50 = formatFloat(eld.percentile(50) / 1e6)
			const p95 = formatFloat(eld.percentile(95) / 1e6)
			const p99 = formatFloat(eld.percentile(99) / 1e6)
			const max = formatFloat(eld.max / 1e6)
			if (p50 !== undefined && p95 !== undefined && p99 !== undefined && max !== undefined) {
				out["perf.el_p50_ms"] = p50
				out["perf.el_p95_ms"] = p95
				out["perf.el_p99_ms"] = p99
				out["perf.el_max_ms"] = max
			}
		}
		eld.reset()

		this.start = end
		this.sampledMax = 0
		return out
	}

	private snapshot(): Baseline {
		return {
			t: this.deps.nowMs(),
			cpu: this.deps.cpuUsage(),
			maxRssKb: this.deps.maxRssKb(),
			io: this.deps.readProcIo(),
		}
	}
}

function readProcSelfIo(): { rchar: number; wchar: number } | undefined {
	if (process.platform !== "linux") return undefined
	try {
		const text = readFileSync("/proc/self/io", "utf8")
		const rchar = /^rchar:\s*(\d+)\s*$/m.exec(text)
		const wchar = /^wchar:\s*(\d+)\s*$/m.exec(text)
		if (!rchar || !wchar) return undefined
		return { rchar: Number(rchar[1]), wchar: Number(wchar[1]) }
	} catch {
		return undefined
	}
}

/** The histogram starts disabled; the lane enables it once the gate passes. */
export function defaultMeterDeps(): MeterDeps & { eldMonitor: EldMonitor } {
	const histogram = monitorEventLoopDelay({ resolution: 20 })
	return {
		nowMs: () => performance.now(),
		cpuUsage: () => process.cpuUsage(),
		rss: () => process.memoryUsage.rss(),
		maxRssKb: () => process.resourceUsage().maxRSS,
		readProcIo: readProcSelfIo,
		eld: histogram,
		eldMonitor: histogram,
	}
}
