import { execFileSync } from "node:child_process"

export const ISSUE_LABEL = "pi-upgrade"
export const ISSUE_AUTHOR = "github-actions[bot]"

export interface IssueSnapshot {
	number: number
	state: "open" | "closed"
	title: string
	body: string
	author: string
}

export type GhRunner = (args: string[], input?: string) => string

/** The only process boundary used for GitHub. Tests supply a fake runner. */
export const gh: GhRunner = (args, input) =>
	execFileSync("gh", args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] })

interface ListedIssue {
	number: number
	state: string
	title: string
	body: string
	author: { login?: string; is_bot?: boolean } | null
}

function isGithubActionsAuthor(author: ListedIssue["author"]): boolean {
	if (!author) return false
	// Some real gh responses omit the app slug. Trust that form only with GitHub's bot metadata.
	if (author.is_bot === true && author.login === "app/") return true
	return author.login?.replace(/^app\//, "").replace(/\[bot\]$/, "") === "github-actions"
}

export function parseIssueList(stdout: string): IssueSnapshot | null {
	const issues = JSON.parse(stdout) as ListedIssue[]
	const issue = issues.find((candidate) => isGithubActionsAuthor(candidate.author))
	if (!issue) return null
	return {
		number: issue.number,
		state: issue.state.toLowerCase() === "open" ? "open" : "closed",
		title: issue.title,
		body: issue.body,
		author: ISSUE_AUTHOR,
	}
}

/** Latest open or closed rolling issue, excluding anyone else's issues even if gh filters change. */
export function findIssue(run: GhRunner = gh): IssueSnapshot | null {
	const output = run([
		"issue",
		"list",
		"--label",
		ISSUE_LABEL,
		"--author",
		ISSUE_AUTHOR,
		"--state",
		"all",
		"--limit",
		"1",
		"--json",
		"number,state,title,body,author",
	])
	return parseIssueList(output)
}
