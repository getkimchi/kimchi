import { readFileSync } from "node:fs"
import { join } from "node:path"
import { findIssue, type GhRunner, gh, ISSUE_LABEL, type IssueSnapshot } from "./github.ts"
import type { ReportFile } from "./report.ts"
import { contentHash, parseIssueState, renderIssueBody } from "./state.ts"

export interface PublishInput {
	report: ReportFile
	markdown: string
	issue: IssueSnapshot | null
}

export type PublishAction =
	| { kind: "noop"; reason: string }
	| { kind: "create"; title: string; body: string }
	| { kind: "update" | "reopen"; number: number; title: string; body: string; comment?: string }
	| { kind: "close"; number: number; body: string }

const title = (report: ReportFile) => `Pi upgrade: ${report.baseline} → ${report.target ?? "none"}`

/** Pure rolling-issue state machine; all I/O lives in `runPublish` and `executePublish`. */
export function planPublish(input: PublishInput): PublishAction {
	if (!input.report.publishable) return { kind: "noop", reason: "explicit-target report is job-summary only" }
	const { report, issue } = input
	const previous = parseIssueState(issue?.body)
	const hash = contentHash(input.markdown)

	if (!report.target) {
		if (report.behind.versions > 0) return { kind: "noop", reason: "newer Pi release is still settling" }
		if (issue?.state !== "open") return { kind: "noop", reason: "up to date and no open rolling issue" }
		return {
			kind: "close",
			number: issue.number,
			body: renderIssueBody(input.markdown, { target: previous?.target ?? null, contentHash: hash, closedByJob: true }),
		}
	}

	const bodyFor = (closedByJob: boolean) =>
		renderIssueBody(input.markdown, { target: report.target, contentHash: hash, closedByJob })
	const moved =
		previous?.target && previous.target !== report.target
			? `Target moved ${previous.target} → ${report.target}.`
			: undefined
	const fields = { title: title(report), body: bodyFor(false), ...(moved ? { comment: moved } : {}) }

	if (!issue) return { kind: "create", title: fields.title, body: fields.body }

	if (issue.state === "closed") {
		// Unknown state must repair the existing body, never create a second issue. Stay closed because
		// the unreadable marker could represent a person's decision to skip this target.
		if (!previous) return { kind: "update", number: issue.number, title: fields.title, body: fields.body }
		if (!previous.closedByJob && previous.target === report.target)
			return { kind: "noop", reason: `target ${report.target} was closed by a person` }
		return { kind: "reopen", number: issue.number, ...fields }
	}

	if (previous?.target === report.target && previous.contentHash === hash && !previous.closedByJob)
		return { kind: "noop", reason: "rolling issue is current" }
	return { kind: "update", number: issue.number, ...fields }
}

/** Thin `gh` execution layer; pure decisions and fake-run tests cover every mutation shape. */
export function executePublish(action: Exclude<PublishAction, { kind: "noop" }>, run: GhRunner = gh): string {
	// Keep the old marker until prior steps succeed so every failure remains retryable. If GitHub
	// accepted a comment but `gh` reported failure, the retry may repeat that comment once.
	switch (action.kind) {
		case "create": {
			run(["label", "create", ISSUE_LABEL, "--description", "Pi upgrade readiness", "--color", "5319e7", "--force"])
			const url = run(
				["issue", "create", "--title", action.title, "--label", ISSUE_LABEL, "--body-file", "-"],
				action.body,
			).trim()
			return `created ${url}`
		}
		case "update":
			if (action.comment) run(["issue", "comment", String(action.number), "--body-file", "-"], action.comment)
			run(["issue", "edit", String(action.number), "--title", action.title, "--body-file", "-"], action.body)
			return `updated #${action.number}`
		case "reopen":
			if (action.comment) run(["issue", "comment", String(action.number), "--body-file", "-"], action.comment)
			run(["issue", "reopen", String(action.number)])
			run(["issue", "edit", String(action.number), "--title", action.title, "--body-file", "-"], action.body)
			return `reopened #${action.number}`
		case "close":
			run(["issue", "edit", String(action.number), "--body-file", "-"], action.body)
			run(["issue", "close", String(action.number)])
			return `closed #${action.number}`
	}
}

export function runPublish(opts: {
	outDir: string
	apply: boolean
	find?: () => IssueSnapshot | null
	execute?: (action: Exclude<PublishAction, { kind: "noop" }>) => string
}): { action: PublishAction; result: string } {
	const report = JSON.parse(readFileSync(join(opts.outDir, "report.json"), "utf8")) as ReportFile
	const markdown = readFileSync(join(opts.outDir, "report.md"), "utf8").trimEnd()
	const action = planPublish({ report, markdown, issue: (opts.find ?? findIssue)() })
	if (action.kind === "noop") return { action, result: `no issue change (${action.reason})` }
	if (!opts.apply) return { action, result: `dry run: would ${action.kind}` }
	return { action, result: (opts.execute ?? executePublish)(action) }
}
