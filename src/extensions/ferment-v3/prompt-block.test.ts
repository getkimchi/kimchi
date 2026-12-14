import { beforeEach, describe, expect, it } from "vitest"
import { renderFermentPromptBlock } from "./prompt-block.js"
import { clearFermentRun, type FermentRun, setCurrentFermentRun } from "./state.js"

const run: FermentRun = {
	id: "run-1",
	objective: "Implement V3",
	trigger: "command",
	startedAt: "2026-12-09T10:00:00.000Z",
	startHead: "abc",
	switchedToAuto: true,
}

describe("Ferment V3 prompt block", () => {
	beforeEach(() => clearFermentRun("test-session"))

	it("renders the research gate, scope statement, branch and direct open-pr guidance while active", () => {
		setCurrentFermentRun("test-session", run)
		const block = renderFermentPromptBlock("test-session", true)

		expect(block).toContain("## /ferment run")
		expect(block).toContain("The task is done only when its pull request is open")
		expect(block).toContain("Research gate")
		expect(block).toContain("ticket, issue or document")
		expect(block).toContain("Doing X, not Y, done when Z")
		expect(block).toContain("feature branch")
		expect(block).toContain("use the `open-pr` skill")
		expect(block).toContain("already authorizes committing, pushing this feature branch and opening the PR")
		expect(block).toContain("End with the PR URL")
		expect(block).not.toContain("PR Watch isn't available")
	})

	it("asks the model to resolve publishing limitations with the user", () => {
		setCurrentFermentRun("test-session", { ...run, startHead: null })

		expect(renderFermentPromptBlock("test-session", true)).toContain(
			"If you can't open a PR (not a git repository, no remote, no access)",
		)
	})

	it("adds rule 6 only when PR Watch is unavailable", () => {
		setCurrentFermentRun("test-session", run)

		expect(renderFermentPromptBlock("test-session", false)).toContain("6. PR Watch isn't available in this client")
	})

	it("does not render without an active run or after an outcome", () => {
		expect(renderFermentPromptBlock("test-session", true)).toBeUndefined()
		setCurrentFermentRun("test-session", { ...run, outcome: "stopped" })
		expect(renderFermentPromptBlock("test-session", true)).toBeUndefined()
	})
})
