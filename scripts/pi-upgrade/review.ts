import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { SourceStamp } from "./source.ts"

export interface ReviewRecord {
	reviewedCommit: string
	source: SourceStamp
}

export interface ReviewStatus {
	state: "reviewed" | "not-reviewed" | "stale"
	detail: string
	pass: boolean
}

export function recordReview(outDir: string, reviewedCommit: string, source: SourceStamp): ReviewRecord {
	if (!/^[0-9a-f]{40}$/i.test(reviewedCommit)) throw new Error("--commit must be a full 40-character commit SHA")
	if (reviewedCommit !== source.commit) {
		throw new Error(`--commit ${reviewedCommit} does not match current HEAD ${source.commit}`)
	}
	const review = { reviewedCommit, source }
	mkdirSync(outDir, { recursive: true })
	writeFileSync(join(outDir, "review.json"), `${JSON.stringify(review, null, 2)}\n`)
	return review
}

const short = (sha: string) => sha.slice(0, 9)

export function reviewStatus(
	review: ReviewRecord | null,
	current: SourceStamp,
	changed: (tested: SourceStamp) => string[],
): ReviewStatus {
	if (!review) return { state: "not-reviewed", detail: "not reviewed", pass: false }
	if (review.reviewedCommit !== current.commit) {
		return {
			state: "stale",
			detail: `stale: reviewed at ${short(review.reviewedCommit)}, HEAD is ${short(current.commit)}`,
			pass: false,
		}
	}
	const files = changed(review.source)
	if (files.length > 0) {
		return {
			state: "stale",
			detail: `stale: reviewed at ${short(review.reviewedCommit)}; ${files.length} file(s) changed since (${files[0]}${files.length > 1 ? ", …" : ""})`,
			pass: false,
		}
	}
	if (review.source.base !== current.base) {
		return {
			state: "stale",
			detail: `stale: reviewed on master base ${short(review.source.base)}, the branch is now on ${short(current.base)}`,
			pass: false,
		}
	}
	return { state: "reviewed", detail: `reviewed at ${review.reviewedCommit}`, pass: true }
}
