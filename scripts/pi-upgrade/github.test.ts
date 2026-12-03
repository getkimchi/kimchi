import { describe, expect, it } from "vitest"
import { findIssue, ISSUE_AUTHOR, ISSUE_LABEL, parseIssueList } from "./github.ts"

describe("findIssue", () => {
	it("queries only the latest bot-authored pi-upgrade issue and includes its body", () => {
		let args: string[] = []
		const issue = findIssue((argv) => {
			args = argv
			return JSON.stringify([
				{
					number: 9,
					state: "OPEN",
					title: "Pi",
					body: "body",
					author: { login: "app/github-actions", is_bot: true },
				},
			])
		})

		expect(args).toContain(ISSUE_LABEL)
		expect(args).toContain(ISSUE_AUTHOR)
		expect(args).toContain("number,state,title,body,author")
		expect(issue).toEqual({ number: 9, state: "open", title: "Pi", body: "body", author: ISSUE_AUTHOR })
	})

	it("accepts gh's bot-marked empty app slug from real CLI output", () => {
		const issue = parseIssueList(
			JSON.stringify([
				{ number: 71503, state: "CLOSED", title: "Rename Cask", body: "body", author: { is_bot: true, login: "app/" } },
			]),
		)

		expect(issue).toMatchObject({ number: 71503, state: "closed", author: ISSUE_AUTHOR })
	})

	it("rejects an issue snapshot not authored by the expected bot", () => {
		expect(
			parseIssueList(
				JSON.stringify([{ number: 9, state: "OPEN", title: "Pi", body: "body", author: { login: "someone" } }]),
			),
		).toBeNull()
	})

	it("rejects an empty app slug without bot confirmation", () => {
		expect(
			parseIssueList(
				JSON.stringify([
					{ number: 9, state: "OPEN", title: "Pi", body: "body", author: { is_bot: false, login: "app/" } },
				]),
			),
		).toBeNull()
	})
})

describe("parseIssueList failures", () => {
	it("returns null when there is no rolling issue", () => {
		expect(parseIssueList("[]")).toBeNull()
	})

	it("ignores an issue whose author is missing", () => {
		expect(
			parseIssueList(JSON.stringify([{ number: 9, state: "OPEN", title: "Pi", body: "body", author: null }])),
		).toBeNull()
	})

	it("ignores an issue whose author login is missing", () => {
		expect(
			parseIssueList(JSON.stringify([{ number: 9, state: "OPEN", title: "Pi", body: "body", author: {} }])),
		).toBeNull()
	})
})
