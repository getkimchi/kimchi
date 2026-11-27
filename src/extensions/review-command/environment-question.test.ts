import { homedir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { ReviewEnvironmentPlannedCandidate } from "../review-runner/index.js"
import { REVIEW_ENVIRONMENT_PLANNER_TESTING } from "./environment-planner.js"

describe("review environment approval question", () => {
	it("shows locators, persisted env, probe argv/result, and HOME recursive-read exposure", () => {
		const path = join(homedir(), "Library", "Caches", "fixture-cache")
		const candidate: ReviewEnvironmentPlannedCandidate = {
			id: "store",
			purpose: "Fixture reusable artifacts.",
			evidence: { file: "ecosystem.config", reason: "The merge-base declares these artifacts." },
			locateCommand: ["fixture-tool", "print-cache"],
			resolvedExecutable: { path: "/trusted/tool", mtimeMs: 1, size: 1 },
			env: { DEPENDENCY_STORE: "${cache:store}" },
			canonicalPath: path,
			probe: {
				id: "artifact-check",
				argv: ["fixture-tool", "check", "--offline"],
				cwd: ".",
				timeoutMs: 1000,
				required: true,
			},
			probeStatus: "passed",
			probeExitCode: 0,
			status: "detected",
		}
		const question = REVIEW_ENVIRONMENT_PLANNER_TESTING.approvalQuestion([candidate])
		expect(question).toContain(JSON.stringify(["fixture-tool", "print-cache"]))
		expect(question).toContain(path)
		expect(question).toContain(JSON.stringify({ DEPENDENCY_STORE: "${cache:auto-store}" }))
		expect(question).toContain(JSON.stringify(["fixture-tool", "check", "--offline"]))
		expect(question).toContain("passed (exit 0)")
		expect(question).toContain(`Everything under ${path} becomes recursively readable to reviewers`)
	})
})
