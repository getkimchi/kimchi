import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { saveReport } from "./save-report.js"
import { scrubSecrets } from "./scrub.js"
import { scrubFeedback, toFeedback } from "./sentry.js"
import { buildUserReport, formatUserReport, MAX_NOTE_CHARS, prepareNote, type UserReport } from "./user-report.js"

const SESSION_ID = "00000000-0000-4000-8000-000000000001"
const PREVIOUS_SESSION_ID = "00000000-0000-4000-8000-000000000002"
const directories: string[] = []

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "reporting-user-report-"))
	directories.push(directory)
	return directory
}

function report(message = "The /model command doesn't switch") {
	return buildUserReport({
		at: "2026-01-08T00:00:00.000Z",
		sessionId: SESSION_ID,
		previousSessionId: PREVIOUS_SESSION_ID,
		source: "command",
		trigger: "model_failure",
		message,
		diagnostics: [
			{ key: "version", label: "Kimchi version", value: "1.2.3" },
			{ key: "contextPercent", label: "Context used", value: 42 },
			{ key: "kittyKeyboard", label: "Extended keyboard", value: false },
		],
	})
}

function reportContext(): Pick<UserReport, "organizationId" | "system" | "session" | "trail"> {
	const at = Date.parse("2026-01-08T00:00:00.000Z")
	return {
		organizationId: "org_report_test",
		system: {
			osRelease: "25.6.0",
			cpuCount: 8,
			memoryGb: 16,
			runtime: "node",
			runtimeVersion: "22.14.0",
			uptimeSeconds: 3600,
			rssMb: 512,
			heapUsedMb: 128,
			terminalColumns: 120,
			terminalRows: 40,
		},
		session: {
			model: "kimi-k3.1-pro",
			thirdPartyProvider: false,
			thinkingLevel: "high",
			subagent: false,
			turnCount: 3,
			toolCount: 4,
			toolFailures: 1,
			compactions: 1,
			contextPercent: 42,
		},
		trail: [
			{ at: new Date(at).toISOString(), kind: "turn_started", values: {} },
			{ at: new Date(at + 1000).toISOString(), kind: "run_settled", values: { aborted: true } },
			{
				at: new Date(at + 2000).toISOString(),
				kind: "tool",
				values: { name: "bash", ok: true, durationMs: 12 },
			},
			{ at: new Date(at + 3000).toISOString(), kind: "model_response", values: { status: 400 } },
			{ at: new Date(at + 4000).toISOString(), kind: "model_changed", values: {} },
			{
				at: new Date(at + 5000).toISOString(),
				kind: "compaction",
				values: { reason: "threshold", willRetry: true },
			},
			{ at: new Date(at + 6000).toISOString(), kind: "compaction_failed", values: {} },
			{
				at: new Date(at + 7000).toISOString(),
				kind: "report",
				values: { scope: "model_request", errorCode: "bad_request" },
			},
		],
	}
}

function fullReport(): UserReport {
	return buildUserReport({ ...report(), ...reportContext() })
}

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("prepareNote", () => {
	it("returns the note and whether the 4,000-character cap cut it", async () => {
		await expect(prepareNote(`  ${"a".repeat(MAX_NOTE_CHARS + 100)}  `, async (text) => text)).resolves.toEqual({
			message: "a".repeat(MAX_NOTE_CHARS),
			truncated: true,
		})
		await expect(prepareNote("  short note  ", async (text) => text)).resolves.toEqual({
			message: "short note",
			truncated: false,
		})
	})

	it("trims and caps the note before redaction", async () => {
		const redactor = async (text: string) => {
			expect(text).toHaveLength(MAX_NOTE_CHARS)
			return text
		}
		const { message } = await prepareNote(`  ${"a".repeat(MAX_NOTE_CHARS + 100)}  `, redactor)
		expect(message).toHaveLength(MAX_NOTE_CHARS)
	})

	it("applies strict redaction and then secret-only scrubbing", async () => {
		const { message } = await prepareNote("mail alice@example.com and password=hunter2", async (text) =>
			text.replace("alice@example.com", "[REDACTED-EMAIL_ADDRESS]"),
		)
		expect(message).toBe("mail <email> and password=<secret>")
	})

	it("removes a complete multi-line private key before redaction", async () => {
		const key = "-----BEGIN PRIVATE KEY-----\nfirst line of key\nsecond line of key\nx\n-----END PRIVATE KEY-----"
		const { message } = await prepareNote(key, async (text) => text)
		expect(message).toBe("<secret>")
		expect(message).not.toContain("second line")
	})

	it.each([
		{ name: "sensitive assignments", text: "token=a ".repeat(500) },
		{ name: "expanding email replacements", text: "a@b.co ".repeat(571) },
		{ name: "emoji at the cap", text: "🙂".repeat(MAX_NOTE_CHARS) },
	])("returns a settled $name note that the sender accepts without rewriting it", async ({ text }) => {
		const { message } = await prepareNote(text, async (value) => value)
		expect(message.length).toBeLessThanOrEqual(MAX_NOTE_CHARS)
		expect(message.endsWith("\uD83D")).toBe(false)
		expect(scrubSecrets(message)).toBe(message)
		expect(scrubFeedback(toFeedback(report(message)))).not.toBeNull()
	})

	it("gives up when the redactor has not settled after 30 seconds", async () => {
		vi.useFakeTimers()
		try {
			let failed = false
			const checking = prepareNote("private note", () => new Promise<string>(() => {}))
			void checking.catch(() => {
				failed = true
			})
			await vi.advanceTimersByTimeAsync(30_000)
			expect(failed).toBe(true)
		} finally {
			vi.useRealTimers()
		}
	})

	it("removes home, short user names, and host names after redaction", async () => {
		const { message } = await prepareNote(
			"joe joey /users/joe/acme \\/Users\\/joe %2fusers%2fjoe buildserver",
			async (text) => text,
			{ homeDir: "/Users/joe", userName: "joe", hostName: "buildserver" },
		)
		expect(message).not.toMatch(/\bjoe\b/i)
		expect(message).toContain("joey")
		expect(message).not.toContain("buildserver")
		expect(message).toContain("<host>")
	})

	it("redacts a git author full name and words, case-insensitively and on whole words", async () => {
		const { message } = await prepareNote(
			"Commit Author; commit; AUTHOR; Committer; Authoritative; admin",
			async (text) => text,
			{ homeDir: "", userName: "", hostName: "", gitUserName: "Commit Author" },
		)
		expect(message).not.toMatch(/\b(?:Commit Author|commit|author)\b/i)
		expect(message).toContain("Committer")
		expect(message).toContain("Authoritative")
		expect(message).toContain("admin")
		expect(message).toContain("<user>")
	})

	it("rejects when the strict redactor fails", async () => {
		await expect(
			prepareNote("private note", async () => {
				throw new Error("redactor unavailable")
			}),
		).rejects.toThrow("redactor unavailable")
	})
})

describe("user reports", () => {
	it("cleans session ids and deeply freezes the report and diagnostics", () => {
		const subject = report()
		expect(subject.at).toBe("2026-01-08T00:00:00.000Z")
		expect(Object.isFrozen(subject)).toBe(true)
		expect(Object.isFrozen(subject.diagnostics)).toBe(true)
		expect(subject.diagnostics.every((line) => Object.isFrozen(line))).toBe(true)
		expect(
			buildUserReport({ sessionId: "not-a-session", source: "card", message: "note", diagnostics: [] }).sessionId,
		).toBe(undefined)
	})

	it("keeps valid context values, freezes them, and drops each invalid value", () => {
		const context = reportContext()
		const subject = buildUserReport({ ...report(), ...context })
		expect(subject.organizationId).toBe(context.organizationId)
		expect(subject.system).toEqual(context.system)
		expect(subject.session).toEqual(context.session)
		expect(subject.trail).toEqual(context.trail)
		expect(Object.isFrozen(subject.system)).toBe(true)
		expect(Object.isFrozen(subject.session)).toBe(true)
		expect(Object.isFrozen(subject.trail)).toBe(true)
		expect(subject.trail?.every((step) => Object.isFrozen(step) && Object.isFrozen(step.values))).toBe(true)

		expect(buildUserReport({ ...report(), organizationId: "org with space" }).organizationId).toBeUndefined()
		expect(buildUserReport({ ...report(), system: { cpuCount: 0 } }).system).toBeUndefined()
		expect(
			buildUserReport({
				...report(),
				session: { thinkingLevel: "extreme" } as unknown as NonNullable<UserReport["session"]>,
			}).session,
		).toBeUndefined()
		const unknownStep = [{ at: "2026-01-08T00:00:00.000Z", kind: "unknown", values: {} }] as unknown as NonNullable<
			UserReport["trail"]
		>
		expect(buildUserReport({ ...report(), trail: unknownStep }).trail).toBeUndefined()
		expect(buildUserReport({ ...report(), trail: [] }).trail).toBeUndefined()
	})

	it("formats every system, session, and trail fact in order", () => {
		expect(formatUserReport(fullReport())).toEqual([
			"Reported at: 2026-01-08T00:00:00.000Z",
			`Session: ${SESSION_ID}`,
			"Organization: org_report_test",
			`Previous session: ${PREVIOUS_SESSION_ID}`,
			"Source: command",
			"Trigger: model_failure",
			"",
			"Note:",
			"The /model command doesn't switch",
			"",
			"Diagnostics:",
			"Kimchi version: 1.2.3",
			"Context used: 42",
			"Extended keyboard: false",
			"",
			"System:",
			"Kernel release: 25.6.0",
			"Processors: 8",
			"Memory: 16 GB",
			"Runtime: node 22.14.0",
			"Uptime: 3600 s",
			"Memory in use: 512 MB",
			"Heap in use: 128 MB",
			"Terminal: 120 x 40",
			"",
			"Session so far:",
			"Model: kimi-k3.1-pro",
			"Other provider: no",
			"Thinking level: high",
			"Subagent: no",
			"Turns: 3",
			"Tool runs: 4",
			"Tool failures: 1",
			"Compactions: 1",
			"Context used: 42%",
			"",
			"Recent steps (oldest first):",
			"00:00:00 turn started",
			"00:00:01 run settled, aborted",
			"00:00:02 tool bash ok, 12 ms",
			"00:00:03 provider answered 400",
			"00:00:04 model changed",
			"00:00:05 compaction (threshold), will retry",
			"00:00:06 compaction failed",
			"00:00:07 report model_request: bad_request",
			"",
			"Conversation: not included",
			"Log: not included",
		])
	})

	it("shows no context blocks without the four additions", () => {
		const lines = formatUserReport(report())
		expect(lines).not.toContain("Organization: org_report_test")
		expect(lines).not.toContain("System:")
		expect(lines).not.toContain("Session so far:")
		expect(lines).not.toContain("Recent steps (oldest first):")
	})

	it("formats a failed tool step without a name", () => {
		const subject = buildUserReport({
			...report(),
			trail: [{ at: "2026-01-08T00:00:00.000Z", kind: "tool", values: { ok: false } }],
		})
		expect(formatUserReport(subject).slice(-4)).toEqual([
			"00:00:00 tool failed",
			"",
			"Conversation: not included",
			"Log: not included",
		])
	})

	it("formats every field for both the review screen and saved file", () => {
		const lines = formatUserReport(report("first line\nsecond line"))
		expect(lines).toEqual([
			"Reported at: 2026-01-08T00:00:00.000Z",
			`Session: ${SESSION_ID}`,
			`Previous session: ${PREVIOUS_SESSION_ID}`,
			"Source: command",
			"Trigger: model_failure",
			"",
			"Note:",
			"first line",
			"second line",
			"",
			"Diagnostics:",
			"Kimchi version: 1.2.3",
			"Context used: 42",
			"Extended keyboard: false",
			"",
			"Conversation: not included",
			"Log: not included",
		])
	})

	it("formats and freezes an included conversation with singular, plural, and size details", () => {
		const text = "{}\n"
		const subject = buildUserReport({
			source: "command",
			message: "note",
			diagnostics: [],
			conversation: {
				text,
				bytes: 1024 * 1024,
				entries: 1,
				leftOut: 1,
				tooOld: 2,
				redactions: 1,
				hasSystemPrompt: true,
				subagentTranscripts: 4,
			},
		})
		expect(Object.isFrozen(subject.conversation)).toBe(true)
		expect(formatUserReport(subject).slice(-5)).toEqual([
			"",
			"Conversation: included, 1 entry, 1.0 MB, 1 value redacted",
			"Also included: the system prompt, 4 subagent transcripts",
			"Left out: 1 internal record, 2 oldest entries over the size limit",
			"Log: not included",
		])
	})

	it.each([
		{ hasSystemPrompt: true, subagentTranscripts: 0, expected: "Also included: the system prompt" },
		{ hasSystemPrompt: false, subagentTranscripts: 1, expected: "Also included: 1 subagent transcript" },
		{
			hasSystemPrompt: true,
			subagentTranscripts: 3,
			expected: "Also included: the system prompt, 3 subagent transcripts",
		},
	])("shows the additional included content as $expected", ({ hasSystemPrompt, subagentTranscripts, expected }) => {
		const subject = buildUserReport({
			...report(),
			conversation: {
				text: "{}\n",
				bytes: 3,
				entries: 0,
				leftOut: 0,
				tooOld: 0,
				redactions: 0,
				hasSystemPrompt,
				subagentTranscripts,
			},
		})
		expect(formatUserReport(subject)).toContain(expected)
	})

	it("omits the additional-content line when neither a system prompt nor a transcript is attached", () => {
		const subject = buildUserReport({
			...report(),
			conversation: {
				text: "{}\n",
				bytes: 3,
				entries: 0,
				leftOut: 0,
				tooOld: 0,
				redactions: 0,
				hasSystemPrompt: false,
				subagentTranscripts: 0,
			},
		})
		expect(formatUserReport(subject).some((line) => line.startsWith("Also included:"))).toBe(false)
	})

	it("formats and freezes an included log with singular, plural, and left-out details", () => {
		const singular = buildUserReport({
			source: "command",
			message: "note",
			diagnostics: [],
			log: { text: "one\n", bytes: 4, lines: 1, leftOut: 0, redactions: 1 },
		})
		expect(Object.isFrozen(singular.log)).toBe(true)
		expect(formatUserReport(singular).slice(-2)).toEqual([
			"Conversation: not included",
			"Log: included, 1 line, 0 KB, 1 value redacted",
		])
		const plural = buildUserReport({
			source: "command",
			message: "note",
			diagnostics: [],
			log: { text: "one\ntwo\n", bytes: 1024 * 1024, lines: 2, leftOut: 2, redactions: 2 },
		})
		expect(formatUserReport(plural).slice(-3)).toEqual([
			"Conversation: not included",
			"Log: included, 2 lines, 1.0 MB, 2 values redacted",
			"Left out: 2 earlier lines over the size limit",
		])
		const oneLeftOut = buildUserReport({
			...report(),
			log: { text: "one\ntwo\n", bytes: 8, lines: 2, leftOut: 1, redactions: 0 },
		})
		expect(formatUserReport(oneLeftOut).at(-1)).toBe("Left out: 1 earlier line over the size limit")
	})

	it("saves the formatted report with private file and directory permissions", () => {
		const directory = join(temporaryDirectory(), "reports")
		const subject = report()
		const path = saveReport(directory, subject)
		expect(path).toMatch(/kimchi-report-20260108-000000-[0-9a-f]{4}\.txt$/)
		expect(readdirSync(directory)).toEqual([path.slice(directory.length + 1)])
		expect(readFileSync(path, "utf8")).toBe(formatUserReport(subject).join("\n"))
		expect(statSync(path).mode & 0o777).toBe(0o600)
		expect(statSync(directory).mode & 0o777).toBe(0o700)
	})

	it("writes only the warning and note for an unchecked save", () => {
		const directory = join(temporaryDirectory(), "reports")
		const path = saveReport(
			directory,
			report("first unchecked line\nsecond unchecked line"),
			["Not checked for secrets. Read it before sharing."],
			true,
		)
		expect(readFileSync(path, "utf8")).toBe(
			"Not checked for secrets. Read it before sharing.\nfirst unchecked line\nsecond unchecked line",
		)
	})

	it("puts an unchecked-note warning before the formatted report when requested", () => {
		const directory = join(temporaryDirectory(), "reports")
		const path = saveReport(directory, report(), ["Not checked for secrets. Read it before sharing."])
		expect(readFileSync(path, "utf8").split("\n")[0]).toBe("Not checked for secrets. Read it before sharing.")
	})
})
