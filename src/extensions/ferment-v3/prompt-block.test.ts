import { beforeEach, describe, expect, it } from "vitest"
import { renderFermentPromptBlock } from "./prompt-block.js"
import { clearFermentRun, type FermentRun, setCurrentFermentRun } from "./state.js"

const run: FermentRun = {
	id: "run-1",
	objective: "Implement V3",
	trigger: "command",
	startedAt: "2026-12-09T10:00:00.000Z",
	baseline: { head: "abc", branch: "feat/ferment-v3", root: "/repo" },
	phase: "working",
	switchedToAuto: true,
}

describe("Ferment V3 prompt block", () => {
	beforeEach(() => clearFermentRun("test-session"))

	it("renders the research gate, scope statement, branch guidance, and handoff while working", () => {
		setCurrentFermentRun("test-session", run)
		const block = renderFermentPromptBlock("test-session")

		expect(block).toContain("## /ferment run")
		expect(block).toContain("Research gate")
		expect(block).toContain("Doing X, not Y, done when Z")
		expect(block).toContain("feature branch")
		expect(block).toContain("Kimchi will ask you to open the PR")
	})

	it("tells the agent to stop without a summary or notification because the PR turn follows", () => {
		setCurrentFermentRun("test-session", run)
		const handoff = renderFermentPromptBlock("test-session")?.split("\n").at(-1)

		expect(handoff).toBe(
			"4. When the work is done, stop: write no final summary or wrap-up, and send no Inbox message or other notification. Kimchi will ask you to open the PR next, and that reply carries the PR URL.",
		)
	})

	it.each(["opening_pr", "ended"] as const)("does not render while %s", (phase) => {
		setCurrentFermentRun("test-session", { ...run, phase })
		expect(renderFermentPromptBlock("test-session")).toBeUndefined()
	})

	it("does not render without a run", () => {
		expect(renderFermentPromptBlock("test-session")).toBeUndefined()
	})
})

describe("Ferment V3 prompt block without a baseline", () => {
	beforeEach(() => clearFermentRun("test-session"))

	it("asks the model to sort out a missing repository with the user, keeping the other rules", () => {
		setCurrentFermentRun("test-session", { ...run, baseline: null })
		const block = renderFermentPromptBlock("test-session")

		expect(block).toContain("isn't a git repository, or the repository can't be used")
		expect(block).toContain("questionnaire tool")
		expect(block).toContain("initialize a repository here, switch to the right directory, or carry on without a PR")
		expect(block).toContain("Research gate")
		expect(block).toContain("\n4. If this folder isn't a git repository")
		expect(block?.split("\n").at(-1)).toMatch(/^5\. When the work is done/)
	})

	it("leaves the block unchanged when the run has a baseline", () => {
		setCurrentFermentRun("test-session", run)

		expect(renderFermentPromptBlock("test-session")).not.toContain("isn't a git repository")
	})
})
