import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { saveReport } from "./save-report.js"
import { buildUserReport } from "./user-report.js"

vi.mock("node:crypto", () => ({ randomBytes: () => ({ toString: () => "abcd" }) }))

const directories: string[] = []

function directory(): string {
	const created = mkdtempSync(join(tmpdir(), "save-conversation-"))
	directories.push(created)
	return created
}

function report(logText?: string) {
	const text = '{"type":"session","version":3,"id":"s","timestamp":"2026-01-08T00:00:00.000Z","cwd":""}\n'
	return buildUserReport({
		at: "2026-01-08T00:00:00.000Z",
		source: "command",
		message: "reviewed",
		diagnostics: [],
		conversation: {
			text,
			bytes: Buffer.byteLength(text),
			entries: 0,
			leftOut: 0,
			tooOld: 0,
			redactions: 0,
			hasSystemPrompt: false,
			subagentTranscripts: 0,
		},
		...(logText === undefined
			? {}
			: { log: { text: logText, bytes: Buffer.byteLength(logText), lines: 2, leftOut: 0, redactions: 0 } }),
	})
}

afterEach(() => {
	for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("saveReport with a conversation", () => {
	it("writes the exact conversation beside the report with private modes", () => {
		const dir = directory()
		const subject = report()
		const path = saveReport(dir, subject)
		const conversationPath = path.replace(/\.txt$/, ".jsonl")
		expect(readFileSync(conversationPath, "utf8")).toBe(subject.conversation?.text)
		expect(statSync(path).mode & 0o777).toBe(0o600)
		expect(statSync(conversationPath).mode & 0o777).toBe(0o600)
		expect(readdirSync(dir).sort()).toEqual([
			"kimchi-report-20260108-000000-abcd.jsonl",
			"kimchi-report-20260108-000000-abcd.txt",
		])
	})

	it("writes the exact log beside the report with private modes", () => {
		const dir = directory()
		const subject = report("first log line\nsecond log line\n")
		const path = saveReport(dir, subject)
		const logPath = path.replace(/\.txt$/, ".log")
		expect(readFileSync(logPath, "utf8")).toBe(subject.log?.text)
		expect(statSync(path).mode & 0o777).toBe(0o600)
		expect(statSync(logPath).mode & 0o777).toBe(0o600)
		expect(readdirSync(dir).sort()).toEqual([
			"kimchi-report-20260108-000000-abcd.jsonl",
			"kimchi-report-20260108-000000-abcd.log",
			"kimchi-report-20260108-000000-abcd.txt",
		])
	})

	it("removes the report when the conversation cannot be written", () => {
		const dir = directory()
		mkdirSync(join(dir, "kimchi-report-20260108-000000-abcd.jsonl"))
		expect(() => saveReport(dir, report())).toThrow()
		expect(readdirSync(dir)).toEqual(["kimchi-report-20260108-000000-abcd.jsonl"])
	})
})
