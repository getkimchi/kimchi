import { expect, it, onTestFinished, vi } from "vitest"
import { shortTime, type VisitResult, visitLines } from "./results.js"

it("shows typed facts, including measured zeroes and attempt summaries, without opening item text", () => {
	const visit: VisitResult = {
		stage: "team-Check",
		state: "done",
		attempt: 2,
		tries: 3,
		start_time: "09:00",
		end_time: "09:05",
		summary: "exit code 2: lint failed",
		items: [
			{
				name: "Proposal",
				kind: "document",
				can_open: true,
				id: "proposal",
				document: { steps: 0 },
			},
			{
				name: "Patch",
				can_open: false,
				id: "closed-patch",
				kind: "commit",
				commit: { start_sha: "aaa", head_sha: "bbb", changed_files: 0, paths_truncated: true },
			},
			{ name: "Checks", kind: "checks", checks: { exit_code: 0, complete: false } },
			{ name: "Review", kind: "review", review: { verdict: "accept", findings: 0 } },
			{
				name: "Gate",
				kind: "decision",
				decision: { decision: "approve", answered_by: "reviewer", answer_time: "2030-01-02T09:04:59.124Z" },
			},
			{ name: "Publication", kind: "link", link: { request_number: 4, merge_status: "merged" } },
			{ name: "Visit", kind: "unspecified", stage_state: "future-state", uri: "https://example.test/trace" },
		],
	}
	const lines = visitLines(visit)
	for (const text of [
		"Summary  exit code 2: lint failed",
		"Content ID  proposal",
		"Steps  0",
		"Previous commit  aaa",
		"Commit  bbb",
		"Changed files  0",
		"Only some changed paths were recorded.",
		"Exit code  0",
		"Visit  2 of 3",
		"Verdict  accept",
		"Findings  0",
		"Decision  approve",
		"Answered by  reviewer",
		`Answered at  ${shortTime("2030-01-02T09:04:59.124Z")}`,
		"Request number  4",
		"Merge status  merged",
		"Stage state  future-state",
		"Link  https://example.test/trace",
	])
		expect(lines).toContain(text)
	expect(lines.filter((line) => line.startsWith("Content ID"))).toEqual(["Content ID  proposal"])
	expect(lines.join("\n")).not.toContain("closed-patch")
	expect(lines.join("\n")).not.toContain("false")
})

it("shows an anonymous decision without creating a person or a time", () => {
	const lines = visitLines({
		stage: "gate",
		state: "done",
		attempt: 1,
		tries: 1,
		items: [],
		answer: { decision: "approve" },
	})
	expect(lines).toContain("Decision  approve")
	expect(lines.join("\n")).not.toContain("Answered")
})

it("shortens identifiers and dates in visit evidence", () => {
	vi.useFakeTimers()
	vi.setSystemTime(new Date("2031-02-01T10:00:00Z"))
	onTestFinished(() => {
		vi.useRealTimers()
	})
	const when = "2030-01-02T09:04:59.123456789Z"
	const visit = visitLines({
		stage: "Create",
		attempt: 1,
		state: "done",
		tries: 1,
		start_time: when,
		items: [{ name: "Commit", kind: "commit", commit: { head_sha: "aabbccdd00112233" } }],
	})
	expect(visit).toContain("Commit  aabbccdd")
	expect(visit).toContain(`Started  ${shortTime(when)}`)
	expect(visit.join(" ")).not.toContain("123456789")
})

it("shows a pending decision without an unspecified verdict", () => {
	const lines = visitLines({
		stage: "sign-off",
		state: "waiting-for-approval",
		attempt: 1,
		tries: 1,
		items: [{ kind: "decision", name: "Decision" }],
	})
	expect(lines).toContain("No decision recorded.")
	expect(lines).not.toContain("Decision")
})
