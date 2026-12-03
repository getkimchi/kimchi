import { describe, expect, it } from "vitest"
import { sanitizeUpstreamText } from "./sanitize.ts"
import {
	GITHUB_ISSUE_BODY_LIMIT,
	type IssueState,
	parseIssueState,
	renderIssueBody,
	serializeIssueState,
} from "./state.ts"

const state: IssueState = { target: "1.1.0", contentHash: "abc123", closedByJob: false }

describe("issue state marker", () => {
	it("round-trips the complete state in one hidden JSON marker", () => {
		const body = renderIssueBody("## Report", state)
		expect(body.match(/<!-- pi-upgrade-daily:/g)).toHaveLength(1)
		expect(parseIssueState(body)).toEqual(state)
	})

	it.each([
		undefined,
		"ordinary text",
		"<!-- pi-upgrade-daily: {broken -->",
	])("treats unreadable or missing state as unknown: %s", (body) => {
		expect(parseIssueState(body)).toBeNull()
	})

	it("invalidates markers whose fields have the wrong shape", () => {
		expect(parseIssueState('<!-- pi-upgrade-daily: {"target":1,"contentHash":"x","closedByJob":false} -->')).toBeNull()
	})
})

describe("serializeIssueState failures", () => {
	it("never compresses or splits state across comments", () => {
		const marker = serializeIssueState(state)
		expect(marker.startsWith("<!-- pi-upgrade-daily: ")).toBe(true)
		expect(marker).toContain('"contentHash":"abc123"')
		expect(marker).not.toContain("gzip")
	})
})

describe("upstream text sanitization", () => {
	it.each([
		["<!-- pi-upgrade-daily: forged -->", /<!-- pi-upgrade-daily: forged -->/],
		["thanks @maintainer", /@maintainer/],
		["thanks @org/team-name", /@org\/team-name/],
		["thanks @org/team_name", /@org\/team_name/],
		["see #123", /#123/],
		["see #46;", /#46;/],
		["see #58;", /#58;/],
		["see #91;", /#91;/],
		["see #92;", /#92;/],
		["see #93;", /#93;/],
		["see #124;", /#124;/],
		["see owner/repo#456", /owner\/repo#456/],
		["see GH-789", /GH-789/],
		["see owner/repo@deadbeef", /owner\/repo@deadbeef/],
		["see 0123456789abcdef0123456789abcdef01234567", /0123456789abcdef0123456789abcdef01234567/],
		["https://github.com/owner/repo/issues/789", /github\.com\/owner\/repo\/issues\/789/],
	])("neutralises GitHub control syntax in %s", (input, forbidden) => {
		const sanitized = sanitizeUpstreamText(input)
		expect(sanitized).not.toMatch(forbidden)
		expect(sanitized.replaceAll("\u200b", "")).toBe(input)
	})

	it("preserves complete decimal character references emitted by table cells", () => {
		const input = "prefix &#46; &#58; &#91; &#92; &#93; &#124; suffix"

		expect(sanitizeUpstreamText(input)).toBe(input)
	})

	it("preserves long decimal numbers without hexadecimal letters", () => {
		expect(sanitizeUpstreamText("downloaded 1234567 times")).toBe("downloaded 1234567 times")
	})
})

describe("renderIssueBody", () => {
	it("keeps the complete report under the normal GitHub limit", () => {
		const body = renderIssueBody("## Report\n\n| A |\n| --- |\n| one |", state)
		expect(body).toContain("| one |")
		expect(body.length).toBeLessThan(GITHUB_ISSUE_BODY_LIMIT)
		expect(parseIssueState(body)).toEqual(state)
	})

	it("drops whole table rows and reports how many were omitted", () => {
		const rows = Array.from({ length: 200 }, (_, i) => `| row ${i} ${"x".repeat(40)} |`).join("\n")
		const body = renderIssueBody(`## Report\n\n| Data |\n| --- |\n${rows}`, state, 5_000)
		const omitted = /_(\d+) report row\(s\) omitted/.exec(body)?.[1]

		expect(body.length).toBeLessThanOrEqual(5_000)
		expect(Number(omitted)).toBeGreaterThan(0)
		expect(body).not.toContain("row 199")
		expect(body).toContain("| Data |")
		expect(parseIssueState(body)).toEqual(state)
	})
})

describe("renderIssueBody failures", () => {
	it("fails instead of cutting prose or the state marker when rows cannot make enough room", () => {
		expect(() => renderIssueBody("x".repeat(100), state, 20)).toThrow("cannot fit")
	})
})
