import type { Run } from "./client.js"
import { statusLabel } from "./results.js"

/** The prompt of the search field. It also names the key that opens it. */
export const searchPrompt = "/  "

/** What the search matches, shown while the field is empty. */
export const searchPlaceholder = "task, flow, stage or status"

/** The searchable text of a run: every column the table shows, plus its title. */
export function runSearchText(run: Run): string {
	return [run.task, run.title, run.flow, run.stage, run.status, statusLabel(run.status)].filter(Boolean).join(" ")
}

/** The words of a query, in lower case. A blank query has none. */
function queryWords(query: string): string[] {
	return query.toLowerCase().split(/\s+/).filter(Boolean)
}

/**
 * Whether a run matches the query: every word of the query appears somewhere in
 * the run, in any field and in any order. An empty query matches every run.
 */
export function matchesQuery(run: Run, query: string): boolean {
	const text = runSearchText(run).toLowerCase()
	return queryWords(query).every((word) => text.includes(word))
}

/** Keep the runs that match the query, in list order. An empty query keeps every run. */
export function filterRuns(runs: Run[], query: string): Run[] {
	if (!query.trim()) return runs
	return runs.filter((run) => matchesQuery(run, query))
}
