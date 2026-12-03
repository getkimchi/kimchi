import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"
import type { IssueSnapshot } from "./github.ts"
import { executePublish, planPublish, runPublish } from "./publish.ts"
import type { ReportFile } from "./report.ts"
import { contentHash, parseIssueState, renderIssueBody } from "./state.ts"

const REPORT: ReportFile = {
	v: 1,
	generatedAt: "2026-12-02T00:00:00.000Z",
	baseline: "1.0.0",
	target: "1.1.0",
	chain: ["1.1.0"],
	behind: { versions: 1, days: 3, lines: 1, latest: "1.1.0" },
	publishable: true,
}
const MARKDOWN = "## Report"

function issue(state: "open" | "closed", target = "1.1.0", markdown = MARKDOWN): IssueSnapshot {
	return {
		number: 7,
		state,
		title: "Pi upgrade: 1.0.0 → 1.1.0",
		author: "github-actions[bot]",
		body: renderIssueBody(markdown, { target, contentHash: contentHash(markdown), closedByJob: false }),
	}
}

function jobClosed(): IssueSnapshot {
	return {
		...issue("closed"),
		body: renderIssueBody("No release", { target: "1.1.0", contentHash: contentHash("No release"), closedByJob: true }),
	}
}

describe("planPublish", () => {
	it("creates a labelled rolling issue when none exists", () => {
		const action = planPublish({ report: REPORT, markdown: MARKDOWN, issue: null })
		expect(action).toMatchObject({ kind: "create", title: "Pi upgrade: 1.0.0 → 1.1.0" })
		if (action.kind !== "create") throw new Error(action.kind)
		expect(action.body).toContain(MARKDOWN)
		expect(parseIssueState(action.body)).toEqual({
			target: "1.1.0",
			contentHash: contentHash(MARKDOWN),
			closedByJob: false,
		})
	})

	it("does nothing when target and content are unchanged", () => {
		expect(planPublish({ report: REPORT, markdown: MARKDOWN, issue: issue("open") }).kind).toBe("noop")
	})

	it("edits changed content without a target-moved comment", () => {
		const action = planPublish({ report: REPORT, markdown: "NEW", issue: issue("open") })
		expect(action).toMatchObject({ kind: "update", number: 7 })
		expect(action).not.toHaveProperty("comment")
	})

	it("edits and adds one comment when the target moved", () => {
		const action = planPublish({ report: REPORT, markdown: "NEW", issue: issue("open", "1.0.1") })
		expect(action).toMatchObject({ kind: "update", number: 7, comment: "Target moved 1.0.1 → 1.1.0." })
	})

	it("skips a target whose issue was closed by a person", () => {
		expect(planPublish({ report: REPORT, markdown: "NEW", issue: issue("closed") }).kind).toBe("noop")
	})

	it("reopens a person-closed issue and comments when a later target settles", () => {
		const action = planPublish({
			report: { ...REPORT, target: "1.2.0" },
			markdown: "NEW",
			issue: issue("closed", "1.1.0"),
		})
		expect(action).toMatchObject({ kind: "reopen", number: 7, comment: "Target moved 1.1.0 → 1.2.0." })
	})

	it("reuses a job-closed rolling issue for the next target", () => {
		const action = planPublish({ report: { ...REPORT, target: "1.2.0" }, markdown: "NEW", issue: jobClosed() })
		expect(action).toMatchObject({ kind: "reopen", number: 7, comment: "Target moved 1.1.0 → 1.2.0." })
	})

	it("rewrites an unreadable marker on an open issue instead of creating another issue", () => {
		const action = planPublish({
			report: REPORT,
			markdown: MARKDOWN,
			issue: { ...issue("open"), body: "broken <!-- pi-upgrade-daily: nope -->" },
		})
		expect(action).toMatchObject({ kind: "update", number: 7 })
		if (action.kind !== "update") throw new Error(action.kind)
		expect(parseIssueState(action.body)).toMatchObject({ target: "1.1.0" })
	})

	it("rewrites unreadable state on a closed issue without overriding a possible human close", () => {
		const action = planPublish({
			report: REPORT,
			markdown: MARKDOWN,
			issue: { ...issue("closed"), body: "broken" },
		})
		expect(action).toMatchObject({ kind: "update", number: 7 })
	})

	it("closes an open issue when the pin is up to date and retains its target in state", () => {
		const report: ReportFile = {
			...REPORT,
			target: null,
			chain: [],
			behind: { versions: 0, days: 0, lines: 0, latest: "1.0.0" },
		}
		const action = planPublish({ report, markdown: "UP TO DATE", issue: issue("open") })
		expect(action).toMatchObject({ kind: "close", number: 7 })
		if (action.kind !== "close") throw new Error(action.kind)
		expect(parseIssueState(action.body)).toEqual({
			target: "1.1.0",
			contentHash: contentHash("UP TO DATE"),
			closedByJob: true,
		})
	})

	it("leaves an open issue alone while a newer release still settles", () => {
		expect(
			planPublish({ report: { ...REPORT, target: null, chain: [] }, markdown: "SETTLING", issue: issue("open") }).kind,
		).toBe("noop")
	})

	it("closes an issue for the adopted baseline while a newer release still settles", () => {
		const action = planPublish({
			report: { ...REPORT, target: null, chain: [] },
			markdown: "ADOPTED",
			issue: issue("open", "1.0.0"),
		})

		expect(action).toMatchObject({ kind: "close", number: 7 })
		if (action.kind !== "close") throw new Error(action.kind)
		expect(parseIssueState(action.body)).toEqual({
			target: "1.0.0",
			contentHash: contentHash("ADOPTED"),
			closedByJob: true,
		})
	})

	it("reports why a person-closed baseline issue stays closed during settling", () => {
		expect(
			planPublish({
				report: { ...REPORT, target: null, chain: [] },
				markdown: "SETTLING",
				issue: issue("closed", "1.0.0"),
			}),
		).toEqual({
			kind: "noop",
			reason: "issue for the pinned baseline is already closed; a newer release is still settling",
		})
	})

	it("never publishes an explicit-target summary report", () => {
		expect(planPublish({ report: { ...REPORT, publishable: false }, markdown: MARKDOWN, issue: null }).kind).toBe(
			"noop",
		)
	})
})

describe("executePublish", () => {
	it("updates the body and posts exactly one comment for a moved target", () => {
		const action = planPublish({ report: REPORT, markdown: "NEW", issue: issue("open", "1.0.1") })
		if (action.kind === "noop" || action.kind === "create" || action.kind === "close") throw new Error(action.kind)
		const calls: Array<{ args: string[]; input?: string }> = []
		executePublish(action, (args, input) => {
			calls.push({ args, input })
			return ""
		})

		expect(calls.map((call) => call.args.slice(0, 2))).toEqual([
			["issue", "comment"],
			["issue", "edit"],
		])
		expect(calls[0]?.input).toBe("Target moved 1.0.1 → 1.1.0.")
		expect(calls[1]?.input).toBe(action.body)
	})

	it("reopens a job-closed issue before writing recovered state", () => {
		const action = planPublish({ report: REPORT, markdown: "NEW", issue: jobClosed() })
		if (action.kind !== "reopen") throw new Error(action.kind)
		const commands: string[] = []
		executePublish(action, (args) => {
			commands.push(args.slice(0, 2).join(" "))
			return ""
		})
		expect(commands).toEqual(["issue reopen", "issue edit"])
	})

	it("persists closedByJob state before closing the issue", () => {
		const report = { ...REPORT, target: null, behind: { ...REPORT.behind, versions: 0 } }
		const action = planPublish({ report, markdown: "CURRENT", issue: issue("open") })
		if (action.kind !== "close") throw new Error(action.kind)
		const commands: string[] = []
		executePublish(action, (args) => {
			commands.push(args.slice(0, 2).join(" "))
			return ""
		})
		expect(commands).toEqual(["issue edit", "issue close"])
	})
})

type ExecutableAction = Exclude<ReturnType<typeof planPublish>, { kind: "noop" }>

function runFakeGh(action: ExecutableAction, initialIssue: IssueSnapshot | null, failCall = 0) {
	let current = initialIssue ? { ...initialIssue } : null
	const comments: string[] = []
	let calls = 0
	try {
		executePublish(action, (args, input) => {
			calls++
			if (calls === failCall) throw new Error(`injected gh failure ${failCall}`)
			const [scope, operation] = args
			if (scope !== "issue") return ""
			switch (operation) {
				case "create":
					current = {
						number: 7,
						state: "open",
						title: action.kind === "create" ? action.title : "",
						author: "github-actions[bot]",
						body: input ?? "",
					}
					return "https://example.test/issues/7"
				case "edit":
					if (!current) throw new Error("cannot edit a missing issue")
					current.body = input ?? ""
					if ("title" in action) current.title = action.title
					break
				case "reopen":
				case "close":
					if (!current) throw new Error(`cannot ${operation} a missing issue`)
					current.state = operation === "close" ? "closed" : "open"
					break
				case "comment":
					if (input !== undefined) comments.push(input)
					break
			}
			return ""
		})
	} catch (error) {
		const expectedFailure =
			failCall > 0 && error instanceof Error && error.message === `injected gh failure ${failCall}`
		if (!expectedFailure) throw error
	}
	return { issue: current, comments }
}

function expectRecoveryAfterFailedCall(opts: {
	report: ReportFile
	markdown: string
	initialIssue: IssueSnapshot | null
	failCall: number
	comment?: string
}) {
	const first = planPublish({ report: opts.report, markdown: opts.markdown, issue: opts.initialIssue })
	if (first.kind === "noop") throw new Error("failure matrix requires an executable first action")
	const failed = runFakeGh(first, opts.initialIssue, opts.failCall)
	const retry = planPublish({ report: opts.report, markdown: opts.markdown, issue: failed.issue })

	expect(retry.kind, `retry after gh call ${opts.failCall} failed`).not.toBe("noop")
	if (retry.kind === "noop") throw new Error(retry.reason)
	const recovered = runFakeGh(retry, failed.issue)
	if (!recovered.issue) throw new Error("recovery did not leave an issue")
	const finalIssue: IssueSnapshot = recovered.issue
	const comments = [...failed.comments, ...recovered.comments]
	if (opts.comment) expect(comments).toContain(opts.comment)

	const expectedState = {
		target: opts.report.target ?? parseIssueState(opts.initialIssue?.body)?.target ?? null,
		contentHash: contentHash(opts.markdown),
		closedByJob: opts.report.target === null,
	}
	expect(parseIssueState(finalIssue.body)).toEqual(expectedState)
	expect(finalIssue.state).toBe(opts.report.target === null ? "closed" : "open")
	expect(planPublish({ report: opts.report, markdown: opts.markdown, issue: finalIssue }).kind).toBe("noop")
}

describe("publish failure recovery", () => {
	const upToDate: ReportFile = {
		...REPORT,
		target: null,
		chain: [],
		behind: { versions: 0, days: 0, lines: 0, latest: "1.0.0" },
	}
	const movedComment = "Target moved 1.0.1 → 1.1.0."

	it.each([1, 2])("retries create after gh call %i fails", (failCall) => {
		expectRecoveryAfterFailedCall({ report: REPORT, markdown: "NEW", initialIssue: null, failCall })
	})

	it.each([1, 2])("retries a target-moving update after gh call %i fails", (failCall) => {
		expectRecoveryAfterFailedCall({
			report: REPORT,
			markdown: "NEW",
			initialIssue: issue("open", "1.0.1"),
			failCall,
			comment: movedComment,
		})
	})

	it("retries an ordinary update after its body edit fails", () => {
		expectRecoveryAfterFailedCall({ report: REPORT, markdown: "NEW", initialIssue: issue("open"), failCall: 1 })
	})

	it.each([1, 2, 3])("retries a person-closed target move after gh call %i fails", (failCall) => {
		expectRecoveryAfterFailedCall({
			report: REPORT,
			markdown: "NEW",
			initialIssue: issue("closed", "1.0.1"),
			failCall,
			comment: movedComment,
		})
	})

	it.each([1, 2, 3])("retries reopening a job-closed issue after gh call %i fails", (failCall) => {
		expectRecoveryAfterFailedCall({
			report: { ...REPORT, target: "1.2.0" },
			markdown: "NEW",
			initialIssue: jobClosed(),
			failCall,
			comment: "Target moved 1.1.0 → 1.2.0.",
		})
	})

	it.each([1, 2])("retries close after gh call %i fails", (failCall) => {
		expectRecoveryAfterFailedCall({ report: upToDate, markdown: "CURRENT", initialIssue: issue("open"), failCall })
	})
})

function publishFixture(report: unknown): string {
	const outDir = mkdtempSync(join(tmpdir(), "pi-upgrade-publish-dry-run-"))
	onTestFinished(() => rmSync(outDir, { recursive: true, force: true }))
	writeFileSync(join(outDir, "report.json"), JSON.stringify(report))
	writeFileSync(join(outDir, "report.md"), MARKDOWN)
	return outDir
}

describe("runPublish dry-run", () => {
	it("prints the planned action without invoking the execution layer", () => {
		const outDir = publishFixture(REPORT)
		let executions = 0
		const result = runPublish({
			outDir,
			apply: false,
			find: () => null,
			execute: () => {
				executions++
				return "unexpected"
			},
		})

		expect(result.action.kind).toBe("create")
		expect(result.result).toBe("dry run: would create")
		expect(executions).toBe(0)
	})
})

describe("runPublish failures", () => {
	it("rejects an unsupported report schema before querying GitHub", () => {
		const outDir = publishFixture({ ...REPORT, v: 2 })
		let finds = 0

		expect(() =>
			runPublish({
				outDir,
				apply: false,
				find: () => {
					finds++
					return null
				},
			}),
		).toThrow("report.json is not a valid v1 readiness report")
		expect(finds).toBe(0)
	})

	it("rejects a report missing required publication fields before querying GitHub", () => {
		const { baseline: _, ...withoutBaseline } = REPORT
		const outDir = publishFixture(withoutBaseline)
		let finds = 0

		expect(() =>
			runPublish({
				outDir,
				apply: false,
				find: () => {
					finds++
					return null
				},
			}),
		).toThrow("report.json is not a valid v1 readiness report")
		expect(finds).toBe(0)
	})
})
