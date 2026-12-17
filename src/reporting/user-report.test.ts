import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { saveReport } from "./save-report.js"
import { scrubSecrets } from "./scrub.js"
import { scrubFeedback, toFeedback } from "./sentry.js"
import { buildUserReport, formatUserReport, MAX_NOTE_CHARS, prepareNote } from "./user-report.js"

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

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("prepareNote", () => {
	it("trims and caps the note before redaction", async () => {
		const redactor = async (text: string) => {
			expect(text).toHaveLength(MAX_NOTE_CHARS)
			return text
		}
		const note = await prepareNote(`  ${"a".repeat(MAX_NOTE_CHARS + 100)}  `, redactor)
		expect(note).toHaveLength(MAX_NOTE_CHARS)
	})

	it("applies strict redaction and then secret-only scrubbing", async () => {
		const note = await prepareNote("mail alice@example.com and password=hunter2", async (text) =>
			text.replace("alice@example.com", "[REDACTED-EMAIL_ADDRESS]"),
		)
		expect(note).toBe("mail <email> and password=<secret>")
	})

	it("removes a complete multi-line private key before redaction", async () => {
		const key = "-----BEGIN PRIVATE KEY-----\nfirst line of key\nsecond line of key\nx\n-----END PRIVATE KEY-----"
		const note = await prepareNote(key, async (text) => text)
		expect(note).toBe("<secret>")
		expect(note).not.toContain("second line")
	})

	it.each([
		{ name: "sensitive assignments", text: "token=a ".repeat(500) },
		{ name: "expanding email replacements", text: "a@b.co ".repeat(571) },
		{ name: "emoji at the cap", text: "🙂".repeat(MAX_NOTE_CHARS) },
	])("returns a settled $name note that the sender accepts without rewriting it", async ({ text }) => {
		const note = await prepareNote(text, async (value) => value)
		expect(note.length).toBeLessThanOrEqual(MAX_NOTE_CHARS)
		expect(note.endsWith("\uD83D")).toBe(false)
		expect(scrubSecrets(note)).toBe(note)
		expect(scrubFeedback(toFeedback(report(note)))).not.toBeNull()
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
		])
	})

	it("formats and freezes an included conversation with singular, plural, and size details", () => {
		const text = "{}\n"
		const subject = buildUserReport({
			source: "command",
			message: "note",
			diagnostics: [],
			conversation: { text, bytes: 1024 * 1024, entries: 1, leftOut: 1, tooOld: 2, redactions: 1 },
		})
		expect(Object.isFrozen(subject.conversation)).toBe(true)
		expect(formatUserReport(subject).slice(-3)).toEqual([
			"",
			"Conversation: included, 1 entry, 1.0 MB, 1 value redacted",
			"Left out: 1 internal record, 2 oldest entries over the size limit",
		])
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

	it("puts an unchecked-note warning before the formatted report when requested", () => {
		const directory = join(temporaryDirectory(), "reports")
		const path = saveReport(directory, report(), ["Not checked for secrets. Read it before sharing."])
		expect(readFileSync(path, "utf8").split("\n")[0]).toBe("Not checked for secrets. Read it before sharing.")
	})
})
