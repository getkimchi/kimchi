import { describe, expect, it, vi } from "vitest"
import { defaultMeterDeps, type MeterDeps, WindowMeter } from "./window-meter.js"

interface Fake {
	deps: MeterDeps
	s: {
		now: number
		cpu: { user: number; system: number }
		rss: number
		maxRssKb: number
		io: { rchar: number; wchar: number } | undefined
		eld: { count: number; max: number; p: Record<number, number> }
	}
	reset: ReturnType<typeof vi.fn>
}

function fake(): Fake {
	const s: Fake["s"] = {
		now: 0,
		cpu: { user: 0, system: 0 },
		rss: 0,
		maxRssKb: 0,
		io: undefined,
		eld: { count: 0, max: 0, p: {} },
	}
	const reset = vi.fn()
	const deps: MeterDeps = {
		nowMs: () => s.now,
		cpuUsage: () => s.cpu,
		rss: () => s.rss,
		maxRssKb: () => s.maxRssKb,
		readProcIo: () => s.io,
		eld: {
			percentile: (p) => s.eld.p[p] ?? 0,
			get max() {
				return s.eld.max
			},
			get count() {
				return s.eld.count
			},
			reset,
		},
	}
	return { deps, s, reset }
}

describe("WindowMeter", () => {
	it("floors duration and sums cpu user+system microseconds into whole ms", () => {
		const { deps, s } = fake()
		const m = new WindowMeter(deps)
		s.now = 30012.537
		s.cpu = { user: 700_000, system: 112_999 }
		const out = m.close()
		expect(out["perf.duration_ms"]).toBe("30012")
		expect(out["perf.cpu_ms"]).toBe("812")
	})

	it("uses the max of RSS samples and the end sample", () => {
		const { deps, s } = fake()
		const m = new WindowMeter(deps)
		for (const r of [100, 300, 200]) {
			s.rss = r
			m.sampleRss()
		}
		s.rss = 150
		expect(m.close()["perf.rss_max_bytes"]).toBe("300")
	})

	it("prefers maxRSS (KB x 1024) when it grew during the window", () => {
		const { deps, s } = fake()
		s.maxRssKb = 500
		const m = new WindowMeter(deps)
		s.rss = 300
		m.sampleRss()
		s.maxRssKb = 1000
		expect(m.close()["perf.rss_max_bytes"]).toBe("1024000")
	})

	it("uses the sampled max when maxRSS did not grow, and resets the max per window", () => {
		const { deps, s } = fake()
		s.maxRssKb = 1000
		const m = new WindowMeter(deps)
		s.rss = 5_000_000
		m.sampleRss()
		expect(m.close()["perf.rss_max_bytes"]).toBe("5000000")
		s.rss = 10
		expect(m.close()["perf.rss_max_bytes"]).toBe("10")
	})

	it("omits el_* when the histogram is empty", () => {
		const { deps } = fake()
		const out = new WindowMeter(deps).close()
		expect(Object.keys(out).filter((k) => k.startsWith("perf.el_"))).toEqual([])
	})

	it("reports all four el_* in ms with 3 decimals, then resets the histogram", () => {
		const { deps, s, reset } = fake()
		s.eld = { count: 5, max: 41_500_000, p: { 50: 1_012_345, 95: 1_204_000, 99: 3_900_000 } }
		const out = new WindowMeter(deps).close()
		expect(out["perf.el_p50_ms"]).toBe("1.012")
		expect(out["perf.el_p95_ms"]).toBe("1.204")
		expect(out["perf.el_p99_ms"]).toBe("3.9")
		expect(out["perf.el_max_ms"]).toBe("41.5")
		expect(reset).toHaveBeenCalledTimes(1)
	})

	it("omits io keys when /proc/self/io is unavailable", () => {
		const { deps } = fake()
		const out = new WindowMeter(deps).close()
		expect(out).not.toHaveProperty("perf.read_bytes")
		expect(out).not.toHaveProperty("perf.write_bytes")
	})

	it("reports rchar/wchar deltas", () => {
		const { deps, s } = fake()
		s.io = { rchar: 1000, wchar: 10 }
		const m = new WindowMeter(deps)
		s.io = { rchar: 6000, wchar: 40 }
		const out = m.close()
		expect(out["perf.read_bytes"]).toBe("5000")
		expect(out["perf.write_bytes"]).toBe("30")
	})

	it("omits io keys when the counter went backwards or io becomes unreadable", () => {
		const { deps, s } = fake()
		s.io = { rchar: 1000, wchar: 1000 }
		const m = new WindowMeter(deps)
		s.io = { rchar: 500, wchar: 2000 }
		const out = m.close()
		expect(out).not.toHaveProperty("perf.read_bytes")
		expect(out["perf.write_bytes"]).toBe("1000")
		s.io = undefined
		expect(m.close()).not.toHaveProperty("perf.read_bytes")
	})

	it("omits io keys when the window started without a reading", () => {
		const { deps, s } = fake()
		const m = new WindowMeter(deps)
		s.io = { rchar: 10, wchar: 10 }
		expect(m.close()).not.toHaveProperty("perf.read_bytes")
	})

	it("emits only plain digit strings for integer keys with fractional inputs", () => {
		const { deps, s } = fake()
		s.io = { rchar: 0.5, wchar: 0.5 }
		const m = new WindowMeter(deps)
		let t = 0
		for (let i = 0; i < 50; i++) {
			t += Math.random() * 100000
			s.now = t
			s.cpu = { user: s.cpu.user + Math.random() * 1e6, system: s.cpu.system + Math.random() * 1e6 }
			s.rss = Math.random() * 1e9
			s.maxRssKb += Math.random() * 1000
			s.io = { rchar: s.io.rchar + Math.random() * 1e6, wchar: s.io.wchar + Math.random() * 1e6 }
			m.sampleRss()
			const out = m.close()
			for (const k of [
				"perf.duration_ms",
				"perf.cpu_ms",
				"perf.rss_max_bytes",
				"perf.read_bytes",
				"perf.write_bytes",
			]) {
				expect(out[k]).toMatch(/^[0-9]+$/)
			}
		}
	})

	it("never throws and omits the key when a dep returns garbage", () => {
		const { deps, s } = fake()
		const m = new WindowMeter(deps)
		s.now = Number.NaN
		const out = m.close()
		expect(out).not.toHaveProperty("perf.duration_ms")
		expect(out).toHaveProperty("perf.cpu_ms")
	})
})

describe("defaultMeterDeps", () => {
	it.skipIf(process.platform === "linux")("readProcIo is undefined off Linux", () => {
		expect(defaultMeterDeps().readProcIo()).toBeUndefined()
	})

	it.skipIf(process.platform !== "linux")("readProcIo parses /proc/self/io on Linux", () => {
		const io = defaultMeterDeps().readProcIo()
		expect(io?.rchar).toBeGreaterThan(0)
		expect(io?.wchar).toBeGreaterThanOrEqual(0)
	})

	it("returns live numeric readings", () => {
		const d = defaultMeterDeps()
		expect(d.nowMs()).toBeGreaterThan(0)
		expect(d.rss()).toBeGreaterThan(0)
		expect(d.maxRssKb()).toBeGreaterThan(0)
		expect(d.cpuUsage().user).toBeGreaterThanOrEqual(0)
		expect(d.eld.count).toBeGreaterThanOrEqual(0)
	})
})
