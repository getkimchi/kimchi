import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { recordReview, reviewStatus } from "./review.ts"
import type { SourceStamp } from "./source.ts"

const stamp = (over: Partial<SourceStamp> = {}): SourceStamp => ({
	commit: "c".repeat(40),
	tree: "t".repeat(40),
	base: "b".repeat(40),
	...over,
})

describe("recordReview", () => {
	it("records the reviewed commit and the full source stamp", () => {
		const outDir = mkdtempSync(join(tmpdir(), "pi-review-"))
		const source = stamp()
		expect(recordReview(outDir, source.commit, source)).toEqual({ reviewedCommit: source.commit, source })
		expect(JSON.parse(readFileSync(join(outDir, "review.json"), "utf8"))).toEqual({
			reviewedCommit: source.commit,
			source,
		})
	})

	it("refuses to record a review for a commit other than the stamped HEAD", () => {
		const outDir = mkdtempSync(join(tmpdir(), "pi-review-"))
		expect(() => recordReview(outDir, "d".repeat(40), stamp())).toThrow("does not match current HEAD")
	})
})

describe("reviewStatus", () => {
	it("reports a review of the current commit and unchanged content as fresh", () => {
		expect(reviewStatus({ reviewedCommit: stamp().commit, source: stamp() }, stamp(), () => [])).toEqual({
			state: "reviewed",
			detail: `reviewed at ${"c".repeat(40)}`,
			pass: true,
		})
	})

	it("reports a missing review", () => {
		expect(reviewStatus(null, stamp(), () => [])).toEqual({
			state: "not-reviewed",
			detail: "not reviewed",
			pass: false,
		})
	})

	it("marks a later HEAD commit stale", () => {
		const old = stamp({ commit: "a".repeat(40) })
		expect(reviewStatus({ reviewedCommit: old.commit, source: old }, stamp(), () => [])).toEqual({
			state: "stale",
			detail: `stale: reviewed at ${"a".repeat(9)}, HEAD is ${"c".repeat(9)}`,
			pass: false,
		})
	})

	it("marks content edited after the review stale", () => {
		expect(reviewStatus({ reviewedCommit: stamp().commit, source: stamp() }, stamp(), () => ["src/a.ts"])).toEqual({
			state: "stale",
			detail: `stale: reviewed at ${"c".repeat(9)}; 1 file(s) changed since (src/a.ts)`,
			pass: false,
		})
	})

	it("marks a review from another master base stale", () => {
		const old = stamp({ base: "a".repeat(40) })
		expect(reviewStatus({ reviewedCommit: old.commit, source: old }, stamp(), () => [])).toEqual({
			state: "stale",
			detail: `stale: reviewed on master base ${"a".repeat(9)}, the branch is now on ${"b".repeat(9)}`,
			pass: false,
		})
	})
})
