import { describe, expect, it, type vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { CUSTOM_BRANCH_ITEM, CUSTOM_BRANCH_PROMPT } from "./git-workflow.js"
import { buildRemotePlanPrompt, buildRemotePlanPromptWithIntent, buildRemoteSteerPrompt } from "./prompt-builder.js"

describe("buildRemotePlanPrompt", () => {
	const samplePlan = "## Goal\nBuild a feature\n\n## Chunks\n### Chunk 1\nDo something"

	it("includes the ordinary approved-plan execution instruction", () => {
		const prompt = buildRemotePlanPrompt(samplePlan)
		expect(prompt).toContain("The user approved the following plan. Execute it now")
	})

	it("includes the remote environment handoff", () => {
		const prompt = buildRemotePlanPrompt(samplePlan)
		expect(prompt).toContain("[Remote execution] You are running on a remote Linux sandbox.")
		expect(prompt).toContain("The repository was cloned from the local machine's git origin")
		expect(prompt).toContain("uncommitted changes were synced to the sandbox")
		expect(prompt).toContain("command -v <tool>")
		expect(prompt).toContain("devkit skill")
	})

	it("places the plan text after the separator", () => {
		const prompt = buildRemotePlanPrompt(samplePlan)
		expect(prompt).toContain("---")
		expect(prompt.indexOf(samplePlan)).toBeGreaterThan(prompt.indexOf("---"))
	})

	describe("git workflow section", () => {
		const gitWorkflow = { branch: "kimchi/add-feature", baseBranch: "main" }

		it("names the branch and provenance when gitWorkflow is set", () => {
			const prompt = buildRemotePlanPrompt(samplePlan, { gitWorkflow })
			expect(prompt).toContain("[Git workflow — PR-first execution]")
			expect(prompt).toContain("`kimchi/add-feature`")
			expect(prompt).toContain("(created from `main` at provisioning)")
		})

		it("instructs the agent to never push and to commit only its own changes", () => {
			const prompt = buildRemotePlanPrompt(samplePlan, { gitWorkflow })
			expect(prompt).toContain("Never push — the harness pushes after user review.")
			expect(prompt).toContain("Commit only files you changed for this task")
			expect(prompt).toContain("user's pre-existing uncommitted files; never add those.")
		})

		it("includes branch fallback and clean-worktree discipline", () => {
			const prompt = buildRemotePlanPrompt(samplePlan, { gitWorkflow })
			expect(prompt).toContain("git branch --show-current")
			expect(prompt).toContain("create and switch to `kimchi/add-feature` from the current HEAD")
			expect(prompt).toContain("Leave the worktree clean when done")
			expect(prompt).toContain("short summary of the commits you made")
		})

		it("omits the created-from clause when baseBranch is undefined", () => {
			const prompt = buildRemotePlanPrompt(samplePlan, {
				gitWorkflow: { branch: "kimchi/add-feature", baseBranch: undefined },
			})
			expect(prompt).toContain("You are on branch `kimchi/add-feature`, already checked out")
			expect(prompt).not.toContain("created from")
			expect(prompt).toContain("git branch --show-current")
		})

		it("places the section before the plan separator", () => {
			const prompt = buildRemotePlanPrompt(samplePlan, { gitWorkflow })
			expect(prompt.indexOf("[Git workflow")).toBeLessThan(prompt.indexOf("---"))
			expect(prompt.indexOf("---")).toBeLessThan(prompt.indexOf(samplePlan))
		})

		it("matches the plain prompt when gitWorkflow is explicitly undefined", () => {
			expect(buildRemotePlanPrompt(samplePlan)).toBe(buildRemotePlanPrompt(samplePlan))
		})
	})
})

describe("buildRemotePlanPromptWithIntent", () => {
	const samplePlan = "## Goal\nBuild a feature\n\n## Chunks\n### Chunk 1\nDo something"

	it("captures a branch and embeds the git workflow section", async () => {
		const ctx = createContext()
		;(ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue(CUSTOM_BRANCH_ITEM)
		;(ctx.ui.input as ReturnType<typeof vi.fn>).mockResolvedValue("kimchi/my-branch")
		const { prompt, gitWorkflow } = await buildRemotePlanPromptWithIntent(ctx, samplePlan)
		expect(ctx.ui.input).toHaveBeenCalledWith(CUSTOM_BRANCH_PROMPT, "kimchi-build-a-feature")
		expect(gitWorkflow?.branch).toBe("kimchi/my-branch")
		expect(gitWorkflow?.baseBranch).toBeUndefined()
		expect(prompt).toContain("[Git workflow — PR-first execution]")
		expect(prompt).toContain("`kimchi/my-branch`")
	})

	it("suggests the slug derived from the plan Goal as the first menu item", async () => {
		const ctx = createContext()
		;(ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
		await buildRemotePlanPromptWithIntent(ctx, samplePlan)
		expect(ctx.ui.select).toHaveBeenCalledWith(expect.any(String), ["kimchi-build-a-feature", CUSTOM_BRANCH_ITEM])
		expect(ctx.ui.input).not.toHaveBeenCalled()
	})

	it("returns a plain prompt with no intent on Escape", async () => {
		const ctx = createContext()
		;(ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
		const { prompt, gitWorkflow } = await buildRemotePlanPromptWithIntent(ctx, samplePlan)
		expect(gitWorkflow).toBeUndefined()
		expect(prompt).toBe(buildRemotePlanPrompt(samplePlan))
	})

	it("defaults to plain run in headless mode without prompting", async () => {
		const ctx = createContext({ mode: "print" })
		const { prompt, gitWorkflow } = await buildRemotePlanPromptWithIntent(ctx, samplePlan)
		expect(gitWorkflow).toBeUndefined()
		expect(ctx.ui.select).not.toHaveBeenCalled()
		expect(ctx.ui.input).not.toHaveBeenCalled()
		expect(prompt).toBe(buildRemotePlanPrompt(samplePlan))
	})
})

describe("buildRemoteSteerPrompt", () => {
	it("wraps feedback with branch and no-push discipline", () => {
		const prompt = buildRemoteSteerPrompt({
			feedback: "Rename the button to Save",
			gitWorkflow: { branch: "kimchi/fix-login", baseBranch: "main" },
		})
		expect(prompt).toContain("Rename the button to Save")
		expect(prompt).toContain("`kimchi/fix-login`")
		expect(prompt).toContain("git branch --show-current")
		expect(prompt).toContain("Do NOT push")
		expect(prompt).toContain("Commit every change")
		expect(prompt.startsWith("The user reviewed the diff")).toBe(true)
	})

	it("falls back to a generic commit note without git intent", () => {
		expect(buildRemoteSteerPrompt({ feedback: "Keep going" })).toContain("Commit your work")
	})
})
