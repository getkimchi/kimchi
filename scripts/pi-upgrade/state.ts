import { createHash } from "node:crypto"
import { sanitizeUpstreamText } from "./report.ts"

/** GitHub's issue-body limit in JavaScript string characters. */
export const GITHUB_ISSUE_BODY_LIMIT = 65_536

/** The rolling issue is the job's only persistent storage. */
export interface IssueState {
	/** Last target announced by the issue; retained when the job closes it as up to date. */
	target: string | null
	/** Hash of the unmarked, untrimmed report markdown. */
	contentHash: string
	closedByJob: boolean
}

const MARKER = /<!-- pi-upgrade-daily: ([\s\S]*?) -->/

export function contentHash(markdown: string): string {
	return createHash("sha256").update(markdown).digest("hex")
}

export function serializeIssueState(state: IssueState): string {
	// An HTML comment cannot contain `--`; escaping it also keeps the marker itself well formed.
	const json = JSON.stringify(state).replaceAll("--", "-\\u002d")
	return `<!-- pi-upgrade-daily: ${json} -->`
}

export function parseIssueState(body: string | undefined): IssueState | null {
	const match = body ? MARKER.exec(body) : null
	if (!match?.[1]) return null
	try {
		const state = JSON.parse(match[1]) as Partial<IssueState>
		if (
			typeof state.contentHash !== "string" ||
			typeof state.closedByJob !== "boolean" ||
			!(state.target === null || typeof state.target === "string")
		)
			return null
		return { target: state.target, contentHash: state.contentHash, closedByJob: state.closedByJob }
	} catch {
		return null
	}
}

function tableDataRows(lines: string[]): number[] {
	const indexes: number[] = []
	const tableRow = (line: string | undefined) => line?.startsWith("|") && line.endsWith("|")
	const separator = (line: string | undefined) => Boolean(line && /^\|(?:\s*:?-{3,}:?\s*\|)+$/.test(line))
	for (let i = 0; i < lines.length - 1; i++) {
		if (!tableRow(lines[i]) || !separator(lines[i + 1])) continue
		let row = i + 2
		while (tableRow(lines[row])) indexes.push(row++)
		i = row - 1
	}
	return indexes
}

/**
 * Fits the issue without cutting prose, table cells, or the state marker. Only complete table data
 * rows are omitted, latest rows first, and the exact omission count remains visible in the body.
 */
export function renderIssueBody(markdown: string, state: IssueState, limit = GITHUB_ISSUE_BODY_LIMIT): string {
	const marker = serializeIssueState(state)
	const build = (text: string, omitted: number) =>
		`${text}\n\n${omitted > 0 ? `_${omitted} report row(s) omitted to fit the issue-body limit._\n\n` : ""}${marker}`
	const lines = sanitizeUpstreamText(markdown).trimEnd().split("\n")
	const rows = tableDataRows(lines)
	let omitted = 0
	while (true) {
		const body = build(lines.join("\n"), omitted)
		if (body.length <= limit) return body
		const row = rows.at(-1)
		if (row === undefined)
			throw new Error(`cannot fit the report and state marker in the ${limit}-character issue body`)
		rows.pop()
		// Removal is bottom-up, so rows before the removed one keep their original indexes.
		lines.splice(row, 1)
		omitted++
	}
}
