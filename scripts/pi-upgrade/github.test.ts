import { describe, expect, it } from "vitest"
import { findIssue, ISSUE_AUTHOR, ISSUE_LABEL, parseIssueList } from "./github.ts"

describe("findIssue", () => {
	it("queries only the latest bot-authored pi-upgrade issue and includes its body", () => {
		let args: string[] = []
		const issue = findIssue((argv) => {
			args = argv
			return JSON.stringify([
				{ number: 9, state: "OPEN", title: "Pi", body: "body", author: { login: "github-actions[bot]" } },
			])
		})

		expect(args).toContain(ISSUE_LABEL)
		expect(args).toContain(ISSUE_AUTHOR)
		expect(args).toContain("number,state,title,body,author")
		expect(issue).toEqual({ number: 9, state: "open", title: "Pi", body: "body", author: ISSUE_AUTHOR })
	})

	it("rejects an issue snapshot not authored by the expected bot", () => {
		expect(
			parseIssueList(
				JSON.stringify([{ number: 9, state: "OPEN", title: "Pi", body: "body", author: { login: "someone" } }]),
			),
		).toBeNull()
	})
})

describe("parseIssueList failures", () => {
	it("returns null when there is no rolling issue", () => {
		expect(parseIssueList("[]")).toBeNull()
	})
})
