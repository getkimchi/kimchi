import { wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { ConversationReader } from "./conversation-reader.js"

vi.mock("@earendil-works/pi-tui", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-tui")>()
	return { ...actual, wrapTextWithAnsi: vi.fn(actual.wrapTextWithAnsi) }
})

beforeEach(() => {
	vi.mocked(wrapTextWithAnsi).mockClear()
})

function sessionText(entries: unknown[]): string {
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`
}

describe("ConversationReader", () => {
	it("renders JSON newlines, preserves escaped backslashes, and neutralizes terminal controls", () => {
		const reader = new ConversationReader(
			sessionText([
				{ type: "session", version: 3 },
				{ type: "message", message: { role: "toolResult", content: `first\nsecond\\nliteral\u0085\u202e` } },
			]),
		)
		reader.setWidth(120)
		const text = reader.visibleRows(100).rows.join("\n")
		expect(text).toContain("first\nsecond")
		expect(text).toContain("\\\\n")
		expect(text).toContain("\\u0085")
		expect(text).toContain("\\u202E")
		expect(text).not.toContain("\u0085")
		expect(text).not.toContain("\u202e")
	})

	it.each([20, 80, 120])("shows every long-conversation entry while paging at width %i", (width) => {
		const entries = [
			{ type: "session", version: 3 },
			...Array.from({ length: 300 }, (_, index) => ({
				type: "message",
				id: String(index + 1).padStart(8, "0"),
				message: { role: "user", content: `unique-entry-${index}-${"x".repeat(index % 37)}` },
			})),
		]
		const reader = new ConversationReader(sessionText(entries))
		reader.setWidth(width)
		const shown: string[] = []
		for (let page = 0; page < 1000; page++) {
			const visible = reader.visibleRows(12)
			shown.push(...visible.rows)
			if (!visible.after) break
			reader.movePages(12)
		}
		const text = shown.join("\n")
		for (let index = 0; index < 300; index++) expect(text).toContain(`unique-entry-${index}-`)
		reader.home()
		expect(reader.entry).toBe(0)
		reader.end()
		expect(reader.entry).toBeGreaterThan(0)
		expect(reader.visibleRows(12).rows).toHaveLength(12)
		expect(reader.visibleRows(12).after).toBe(false)
	})

	it("keeps the last page full after End, PageDown, line movement, and resize", () => {
		const reader = new ConversationReader(
			sessionText([
				{ type: "session", version: 3 },
				...Array.from({ length: 8 }, (_, index) => ({
					type: "message",
					id: String(index + 1).padStart(8, "0"),
					message: { role: "user", content: `entry-${index}-${"x".repeat(150)}` },
				})),
			]),
		)
		reader.setWidth(40)
		reader.end()
		const endPage = reader.visibleRows(12)
		expect(endPage.rows).toHaveLength(12)
		expect(endPage.after).toBe(false)
		reader.home()
		for (let page = 0; page < 100; page++) reader.movePages(12)
		expect(reader.visibleRows(12).rows).toEqual(endPage.rows)
		reader.home()
		for (let line = 0; line < 1000; line++) reader.moveLines(1)
		expect(reader.visibleRows(12).rows).toEqual(endPage.rows)
		reader.setWidth(80)
		expect(reader.visibleRows(12).rows).toHaveLength(12)
		expect(reader.visibleRows(12).after).toBe(false)
	})

	it("renders remaining invisible characters as explicit Unicode escapes", () => {
		const reader = new ConversationReader(
			sessionText([
				{ type: "session", version: 3 },
				{ type: "message", message: { role: "user", content: "a\u200bb\u2060c\ufeffd\u00ade\u{E0001}f" } },
			]),
		)
		reader.setWidth(120)
		const text = reader.visibleRows(100).rows.join("\n")
		for (const unicodeEscape of ["\\u{200B}", "\\u{2060}", "\\u{FEFF}", "\\u{AD}", "\\u{E0001}"]) {
			expect(text).toContain(unicodeEscape)
		}
	})

	it("shows plain lines as written with escaped terminal controls and normal paging", () => {
		const reader = new ConversationReader(
			'not json\\nstill literal\u0085\u202e\n{"one":1,  "two"  :2}\u200b\nlast plain line\n',
			{ plain: true },
		)
		reader.setWidth(120)
		expect(reader.entryCount).toBe(3)
		const first = reader.visibleRows(10).rows.join("\n")
		expect(first).toContain("not json\\nstill literal\\u0085\\u202E")
		expect(first).not.toContain("\u0085")
		expect(first).not.toContain("\u202e")
		expect(first).toContain('{"one":1,  "two"  :2}\\u{200B}')
		reader.end()
		expect(reader.entry).toBe(2)
		expect(reader.visibleRows(2).after).toBe(false)
		reader.home()
		expect(reader.entry).toBe(0)
		reader.movePages(3)
		expect(reader.entry).toBe(2)
		reader.movePages(-3)
		expect(reader.entry).toBe(0)
	})

	it("opens, reaches End, and pages a long line by wrapping only page-sized pieces", () => {
		const reader = new ConversationReader(
			sessionText([
				{ type: "session", version: 3 },
				{ type: "message", id: "00000001", message: { role: "user", content: "🚀".repeat(100_000) } },
			]),
		)
		reader.setWidth(80)
		reader.visibleRows(20)
		expect(vi.mocked(wrapTextWithAnsi).mock.calls.length).toBeLessThanOrEqual(40)
		vi.mocked(wrapTextWithAnsi).mockClear()
		reader.end()
		const endPage = reader.visibleRows(20)
		expect(vi.mocked(wrapTextWithAnsi).mock.calls.length).toBeLessThanOrEqual(40)
		expect(endPage.rows).toHaveLength(20)
		expect(endPage.after).toBe(false)
		vi.mocked(wrapTextWithAnsi).mockClear()
		reader.movePages(-20)
		reader.visibleRows(20)
		expect(vi.mocked(wrapTextWithAnsi).mock.calls.length).toBeLessThanOrEqual(40)
	})
})
