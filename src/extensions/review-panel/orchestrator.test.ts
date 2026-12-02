import { describe, expect, it } from "vitest"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import type { ResolvedReviewTarget } from "../review-targets/types.js"
import {
	buildReviewOrchestratorPrompt,
	createReviewOrchestratorExtension,
	WAIT_FOR_LENSES_TOOL,
} from "./orchestrator.js"
import { reviewSetupCutoff } from "./panel.js"

describe("review orchestrator tools", () => {
	it("uses the maximum wait by default to avoid spending turns polling", async () => {
		const { api, getRegisteredTool } = createExtensionApi()
		let timeout: number | undefined
		createReviewOrchestratorExtension({
			startLenses: async () => ({}),
			waitForLenses: async (timeoutSeconds) => {
				timeout = timeoutSeconds
				return {}
			},
			startFollowUp: async () => ({}),
		})(api)

		await getRegisteredTool(WAIT_FOR_LENSES_TOOL).execute("wait-1", {}, undefined, undefined, {} as never)

		expect(timeout).toBe(300)
	})

	it("states the wait timeout behavior in the orchestrator prompt", () => {
		const target = {
			scope: {
				pinned: { baseSha: "base", headSha: "head" },
				contextDir: "review-context",
				diff: { path: "review-context/diff.patch", byteSize: 123, lineCount: 45 },
			},
		} as ResolvedReviewTarget
		const prompt = buildReviewOrchestratorPrompt({ target, execute: true, worktrees: [] })

		expect(prompt).toContain("wait_for_lenses waits up to 300 seconds by default")
		expect(prompt).toContain("returns immediately with a start_lenses hint when no lens has started")
	})

	it.each([true, false])("mentions the readable pinned diff and static gap rules when execute=%s", (execute) => {
		const target = {
			scope: {
				pinned: { baseSha: "base", headSha: "head" },
				contextDir: "review-context",
				diff: { path: "review-context/diff.patch", byteSize: 123, lineCount: 45 },
			},
		} as ResolvedReviewTarget
		const prompt = buildReviewOrchestratorPrompt({ target, execute, worktrees: [] })

		expect(prompt).toContain("review-context/diff.patch (123 bytes, 45 lines)")
		expect(prompt).toContain("git diff --function-context base..head")
		expect(prompt).toContain("offset and limit")
		if (execute) expect(prompt).not.toContain("Execution is unavailable by design")
		else {
			expect(prompt).toContain("Execution is unavailable by design")
			expect(prompt).toContain("no per-lens execution gaps are expected")
			expect(prompt).toContain("read, grep, or find failures are reportable environment gaps")
		}
	})

	it("describes reduced or unavailable diff context without throwing", () => {
		const target = {
			scope: {
				pinned: { baseSha: "base", headSha: "head" },
				contextDir: "review-context",
				diff: { path: "review-context/diff.patch", byteSize: 123, lineCount: 45, format: "default" },
			},
		} as ResolvedReviewTarget
		expect(buildReviewOrchestratorPrompt({ target, execute: false, worktrees: [] })).toContain(
			"Pinned complete git diff base..head with default context",
		)

		target.scope.diff = undefined
		expect(buildReviewOrchestratorPrompt({ target, execute: false, worktrees: [], resume: true })).toContain(
			"Pinned diff context is unavailable after a recovery error",
		)
	})
})

describe("review setup cutoff", () => {
	const headroom = 5_000
	const reserve = 120_000

	it("uses no local cutoff", () => {
		expect(reviewSetupCutoff(1000, undefined, headroom, reserve)).toBeUndefined()
	})

	it("reserves half the remaining review when that is larger", () => {
		const deadline = 1_000_000
		// B = 994000; F = max(497000, 180000) = 497000.
		expect(reviewSetupCutoff(1000, deadline, headroom, reserve)).toBe(498_000)
	})

	it("uses the reconciliation-plus-sixty-seconds floor for shorter reviews", () => {
		const deadline = 301_000
		// B = 295000; F = max(147500, 180000) = 180000.
		expect(reviewSetupCutoff(1000, deadline, headroom, reserve)).toBe(116_000)
	})

	it("returns an already-elapsed cutoff when no setup budget exists", () => {
		const startedAt = 1000
		const deadline = 102_000
		expect(reviewSetupCutoff(startedAt, deadline, 1000, reserve)).toBeLessThan(startedAt)
	})
})
