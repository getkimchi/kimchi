import { describe, expect, it } from "vitest"
import { stubFolder } from "./__mocks__/folder.js"
import { MOCK_GIT_ORIGIN } from "./remote-workspace-prototype-folder.js"
import {
	offersStartModeChoice,
	remoteSetupDescription,
	remoteSetupQuestions,
	repoDetectedLabel,
	START_FROM_SCRATCH,
	START_IN_FOLDER,
	startModeQuestion,
} from "./remote-start-questionnaire.js"

describe("repo detected copy", () => {
	it("formats HTTPS and SSH origins as owner/repo", () => {
		expect(repoDetectedLabel("https://github.com/acme/shop.git")).toBe("acme/shop")
		expect(repoDetectedLabel("https://github.com/acme/shop")).toBe("acme/shop")
		expect(repoDetectedLabel("git@github.com:acme/shop.git")).toBe("acme/shop")
		expect(repoDetectedLabel(MOCK_GIT_ORIGIN)).toBe("acme/shop")
	})

	it("falls back to the folder name when the URL has no owner", () => {
		expect(repoDetectedLabel("https://example.com/shop.git")).toBe("shop")
	})
})

describe("remoteSetupDescription", () => {
	it("names the detected repo when the folder is a git project with an origin", () => {
		const restore = stubFolder("git")
		try {
			expect(remoteSetupDescription("/repo/project")).toContain("Repo detected: acme/shop")
			expect(remoteSetupDescription("/repo/project")).toContain("cloned on the workspace")
		} finally {
			restore()
		}
	})

	it("keeps the short copy when there is no repo to clone", () => {
		const restore = stubFolder("not-git")
		try {
			expect(remoteSetupDescription("/repo/notes")).toBe("Nothing is copied from your computer.")
		} finally {
			restore()
		}
	})
})

describe("remoteSetupQuestions branch prompt", () => {
	it("names the repo in the branch question", () => {
		const restore = stubFolder("git")
		try {
			const { questions } = remoteSetupQuestions("/repo/project", {
				workspaceName: "storefront-redesign",
				templateName: "default",
			})
			expect(questions.find((q) => q.id === "branch")?.prompt).toBe("Which branch of acme/shop?")
		} finally {
			restore()
		}
	})
})

describe("lightweight branch and worktree controls", () => {
	it("defaults to the current branch and no worktree, without asking for either", () => {
		const restore = stubFolder("git")
		try {
			const { questions, finish } = remoteSetupQuestions(
				"/repo/project",
				{ workspaceName: "storefront-redesign", templateName: "default" },
				true,
			)
			expect(questions.map((q) => q.id)).not.toContain("branch")
			expect(questions.map((q) => q.id)).not.toContain("worktree")
			expect(finish(new Map())).toMatchObject({ branch: "main", repoFolder: "shop" })
			expect(finish(new Map())).not.toHaveProperty("worktree")
		} finally {
			restore()
		}
	})

	it("keeps the optional customization explicit", () => {
		const restore = stubFolder("git")
		try {
			const { questions, finish } = remoteSetupQuestions("/repo/project", {
				workspaceName: "storefront-redesign",
				templateName: "default",
			})
			expect(questions.map((q) => q.id)).toEqual(["branch", "worktree"])
			expect(questions.some((q) => q.required)).toBe(false)
			expect(finish(new Map([["branch", "feature/checkout"], ["worktree", "yes"]]))).toMatchObject({
				branch: "feature/checkout",
				worktree: true,
			})
		} finally {
			restore()
		}
	})
})

describe("start mode (current folder vs from scratch)", () => {
	it("offers the choice when the folder can be cloned", () => {
		const restore = stubFolder("git")
		try {
			expect(offersStartModeChoice("/repo/project")).toBe(true)
			const question = startModeQuestion("/repo/project")
			expect(question?.required).toBe(false)
			expect(question?.options.map((option) => option.id)).toEqual([START_IN_FOLDER, START_FROM_SCRATCH])
			expect(question?.options[0].description).toContain("Repo detected: acme/shop")
			expect(question?.options[1].description).toContain("~/sandbox")
		} finally {
			restore()
		}
	})

	it("skips the choice when there is no repo to clone", () => {
		const restore = stubFolder("not-git")
		try {
			expect(offersStartModeChoice("/repo/notes")).toBe(false)
			expect(startModeQuestion("/repo/notes")).toBeUndefined()
		} finally {
			restore()
		}
	})
})
