import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
	cleanReportLogLines,
	isRenderedLogText,
	type RememberedConsoleLine,
	renderConsoleLines,
	setLogTextsForTests,
} from "./log-texts.js"
import type { ProblemRecord } from "./record.js"
import { scrubEvent, toEvent } from "./sentry.js"

const BASE = Date.parse("2026-01-08T00:00:00.000Z")
const MEMORY = ["[memory] ", " timed out after ", "ms"] as const

function line(index: number, text: string, level: RememberedConsoleLine["level"] = "warn"): RememberedConsoleLine {
	return { at: BASE + index, level, text }
}

function record(logLines: ProblemRecord["logLines"], unmatchedLogLines: number): ProblemRecord {
	return {
		v: 1,
		at: new Date(BASE + 5_000).toISOString(),
		site: "model_request",
		reason: "bad_request",
		class: "issue",
		values: {},
		logLines,
		unmatchedLogLines,
	}
}

beforeEach(() => {
	setLogTextsForTests([
		MEMORY,
		["result: ", " ready"],
		["worker ", " failed"],
		["background worker ", " failed"],
		["item ", " finished"],
		["copy ", " to ", " complete"],
		["value ", " observed"],
	])
})

afterEach(() => {
	setLogTextsForTests(undefined)
})

describe("own-source log rendering", () => {
	it("redacts a path and retains a plain millisecond number", () => {
		const result = renderConsoleLines([line(0, "[memory] /Users/x/secret-project timed out after 3000ms")])
		expect(result).toEqual({
			logLines: [
				{
					at: new Date(BASE).toISOString(),
					level: "warn",
					text: "[memory] <…> timed out after 3000ms",
				},
			],
			unmatchedLogLines: 0,
		})
	})

	it("redacts ten digits, letters, and an empty value while retaining true", () => {
		const values = ["1234567890", "12ms", "", "true"]
		const result = renderConsoleLines(values.map((value, index) => line(index, `result: ${value} ready`)))
		expect(result.logLines).toEqual([
			{
				at: new Date(BASE + 2).toISOString(),
				level: "warn",
				text: "result: <…> ready",
				count: 3,
			},
			{ at: new Date(BASE + 3).toISOString(), level: "warn", text: "result: true ready" },
		])
	})

	it("reports unmatched lines only as a number", () => {
		const planted = ["unmatched", "privateLogSentenceSeed"].join(" ")
		const rendered = renderConsoleLines([line(0, "[memory] secret-name timed out after 25ms"), line(1, planted)])
		expect(rendered.unmatchedLogLines).toBe(1)
		const raw = JSON.stringify(scrubEvent(toEvent(record(rendered.logLines, rendered.unmatchedLogLines))))
		expect(raw).not.toContain(planted)
		expect(raw).not.toContain("secret-name")
		expect(raw).toContain('"unmatched_log_lines":1')
	})

	it("uses the matching text with the most fixed characters", () => {
		const result = renderConsoleLines([line(0, "background worker cache failed")])
		expect(result.logLines[0]?.text).toBe("background worker <…> failed")
	})

	it("folds 140 identical lines and keeps the newest 30 distinct renderings", () => {
		const repeated = renderConsoleLines(
			Array.from({ length: 140 }, (_, index) => line(index, "[memory] cache timed out after 10ms")),
		)
		expect(repeated.logLines).toEqual([
			{
				at: new Date(BASE + 139).toISOString(),
				level: "warn",
				text: "[memory] <…> timed out after 10ms",
				count: 140,
			},
		])

		const distinct = renderConsoleLines(Array.from({ length: 40 }, (_, index) => line(index, `item ${index} finished`)))
		expect(distinct.logLines).toHaveLength(30)
		expect(distinct.logLines[0]?.text).toBe("item 10 finished")
		expect(distinct.logLines[29]?.text).toBe("item 39 finished")
	})

	it("sends no lines from an empty build-time list but still counts other lines", () => {
		setLogTextsForTests([])
		expect(renderConsoleLines([line(0, "item 1 finished"), line(1, "unknown")])).toEqual({
			logLines: [],
			unmatchedLogLines: 2,
		})
	})

	it("matches empty and boundary variable parts and earlier repeated fixed parts", () => {
		setLogTextsForTests([
			["", " start"],
			["end ", ""],
			["a", "b", "c", "d"],
		])
		expect(renderConsoleLines([line(0, "value start"), line(1, "end "), line(2, "ababcabd")]).logLines).toEqual([
			{ at: new Date(BASE).toISOString(), level: "warn", text: "<…> start" },
			{ at: new Date(BASE + 1).toISOString(), level: "warn", text: "end <…>" },
			{ at: new Date(BASE + 2).toISOString(), level: "warn", text: "a<…>b<…>c<…>d" },
		])
	})

	it("matches pathological non-matching lines in linear time", () => {
		setLogTextsForTests([["start", " a", " b", " c", " d", " end"]])
		const input = "start".padEnd(4_000, " a b c d")
		const started = performance.now()
		const result = renderConsoleLines(Array.from({ length: 100 }, (_, index) => line(index, input)))
		const elapsed = performance.now() - started
		expect(elapsed).toBeLessThan(10_000)
		expect(result).toEqual({ logLines: [], unmatchedLogLines: 100 })
	}, 10_000)

	it("does not send a rendering over 600 characters and keeps one of 450", () => {
		const longRendering = `${"x".repeat(400)}<…>${"y".repeat(200)}`
		const shortRendering = `${"z".repeat(445)}<…>!!`
		setLogTextsForTests([
			["x".repeat(400), "y".repeat(200)],
			["z".repeat(445), "!!"],
		])
		const result = renderConsoleLines([
			line(0, `${"x".repeat(400)}private${"y".repeat(200)}`),
			line(1, `${"z".repeat(445)}private!!`),
		])
		expect(longRendering).toHaveLength(603)
		expect(shortRendering).toHaveLength(450)
		expect(isRenderedLogText(longRendering)).toBe(false)
		expect(isRenderedLogText(shortRendering)).toBe(true)
		expect(result).toEqual({
			logLines: [{ at: new Date(BASE + 1).toISOString(), level: "warn", text: shortRendering }],
			unmatchedLogLines: 1,
		})
	})
})

describe("log line second checks", () => {
	it("keeps no planted value through the final event scrub", () => {
		const path = ["/Users", "privateLogPathSeed", "secret-project"].join("/")
		const token = ["sk", "privateLogTokenSeed"].join("-")
		const sentence = ["private", "LogSentenceSeed", "written", "by", "someone"].join(" ")
		const lines: RememberedConsoleLine[] = []
		for (const [index, planted] of [path, token, sentence].entries()) {
			lines.push(
				line(index * 4, `[memory] ${planted} timed out after ${planted}`),
				line(index * 4 + 1, `copy ${planted} to ${planted} complete`),
				line(index * 4 + 2, `value ${planted} observed`),
				line(index * 4 + 3, planted),
			)
		}
		const rendered = renderConsoleLines(lines)
		const event = scrubEvent(toEvent(record(rendered.logLines, rendered.unmatchedLogLines)))
		const raw = JSON.stringify(event)
		for (const planted of [path, token, sentence]) expect(raw).not.toContain(planted)
		expect(raw).toContain("<…>")
	})

	it("drops free text and a word in a variable position from events and stored records", () => {
		const valid = {
			at: new Date(BASE).toISOString(),
			level: "warn" as const,
			text: "[memory] <…> timed out after 30ms",
		}
		const invalid = { ...valid, text: "[memory] privateWord timed out after 30ms" }
		const event = scrubEvent({
			breadcrumbs: [
				{ timestamp: BASE / 1000, category: "log", level: "warning", message: "free private text" },
				{ timestamp: BASE / 1000, category: "log", level: "warning", message: invalid.text },
				{ timestamp: BASE / 1000, category: "log", level: "warning", message: valid.text },
			],
		})
		expect(event?.breadcrumbs).toEqual([
			{ timestamp: BASE / 1000, category: "log", type: "default", level: "warning", message: valid.text },
		])
		expect(cleanReportLogLines([valid, invalid])).toEqual([valid])
	})
})
