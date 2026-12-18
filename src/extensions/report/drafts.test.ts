import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MAX_NOTE_CHARS } from "../../reporting/user-report.js"
import {
	deleteReportDraft,
	findReportDraft,
	listReportDrafts,
	prepareReportDraft,
	reportDraftText,
	writeReportDraft,
} from "./drafts.js"

let dir: string

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "kimchi-report-drafts-"))
})

afterEach(() => {
	rmSync(dir, { recursive: true, force: true })
})

async function prepared(sessionId = "session") {
	const draft = await prepareReportDraft({ kind: "bad_rating", sessionId }, sessionId, async (text) => text)
	if (!draft) throw new Error("draft preparation failed")
	return draft
}

describe("report draft text and preparation", () => {
	it("builds only the fixed text for each offer", () => {
		expect(reportDraftText({ kind: "tool_failures", sessionId: "s", tool: "read", count: 3 })).toBe(
			"The read tool failed 3 times in a row.",
		)
		expect(reportDraftText({ kind: "model_failure", sessionId: "s", reason: "bad_request", httpStatusCode: 400 })).toBe(
			"A model call failed and Kimchi gave up (bad_request, HTTP 400).",
		)
		expect(reportDraftText({ kind: "model_failure", sessionId: "s", reason: "bad_request" })).toBe(
			"A model call failed and Kimchi gave up (bad_request).",
		)
		expect(reportDraftText({ kind: "bad_rating", sessionId: "s" })).toBe("I rated an answer as bad.")
		expect(reportDraftText({ kind: "bad_rating", sessionId: "s", reason: "Wrong" })).toBe(
			"I rated an answer as bad: Wrong",
		)
		expect(reportDraftText({ kind: "crash", errorType: "TypeError", previousSessionId: "old" })).toBe(
			"Kimchi crashed in the previous session (TypeError).",
		)
	})

	it("prepares the exact message that is stored and returns nothing on failure", async () => {
		const prepare = vi.fn(async (text: string) => `checked: ${text}`)
		const draft = await prepareReportDraft({ kind: "bad_rating", sessionId: "s" }, "s", prepare)
		expect(draft).toEqual({ sessionId: "s", kind: "bad_rating", message: "checked: I rated an answer as bad." })
		expect(
			await prepareReportDraft({ kind: "bad_rating", sessionId: "s" }, "s", async () => {
				throw new Error("redactor unavailable")
			}),
		).toBeUndefined()
	})
})

describe("report draft storage", () => {
	it("finds the latest draft for its session and deletes it", async () => {
		writeReportDraft(dir, await prepared("other"))
		const draft = writeReportDraft(dir, await prepared("mine"))
		expect(findReportDraft(dir, "mine")).toEqual(draft)
		expect(findReportDraft(dir, "missing")).toBeUndefined()
		deleteReportDraft(dir, draft?.id ?? "")
		expect(findReportDraft(dir, "mine")).toBeUndefined()
	})

	it("keeps at most ten drafts, oldest removed first", async () => {
		for (let index = 0; index < 11; index++) writeReportDraft(dir, await prepared(`session-${index}`))
		expect(listReportDrafts(dir)).toHaveLength(10)
		expect(readdirSync(dir)).toHaveLength(10)
	})

	it("deletes expired, invalid, and oversized files on read", async () => {
		const draft = writeReportDraft(dir, await prepared())
		const [name] = readdirSync(dir)
		const path = join(dir, name)
		const stored = JSON.parse(readFileSync(path, "utf8")) as { at: string }
		stored.at = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString()
		writeFileSync(path, JSON.stringify(stored))
		writeFileSync(join(dir, "invalid.json"), "not json")
		writeFileSync(join(dir, "large.json"), `{"message":"${"x".repeat(65 * 1024)}"}`)
		expect(listReportDrafts(dir)).toEqual([])
		expect(readdirSync(dir)).toEqual([])
		expect(draft).toBeDefined()
	})

	it("removes a draft whose message exceeds the note limit", async () => {
		const draft = await prepared()
		draft.message = "x".repeat(MAX_NOTE_CHARS + 1)
		writeReportDraft(dir, draft)
		expect(listReportDrafts(dir)).toEqual([])
		expect(readdirSync(dir)).toEqual([])
	})

	it("never throws when the folder is unavailable", () => {
		const missing = join(dir, "missing", "nested")
		expect(listReportDrafts(missing)).toEqual([])
		expect(() => deleteReportDraft(missing, "id")).not.toThrow()
	})
})
