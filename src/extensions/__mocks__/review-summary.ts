import type { ReviewSummaryRecord } from "../review-submit/store.js"

export function reviewSummaryFixture(body = "Coverage: complete."): ReviewSummaryRecord {
	return {
		schema_version: "review-summary/v1",
		writer: "final",
		created_at: "2026-01-01T00:00:00.000Z",
		body,
		environment_gaps: [],
	}
}
