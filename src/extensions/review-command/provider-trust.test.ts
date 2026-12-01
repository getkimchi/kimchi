import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { populateCliArgs } from "../../cli-args.js"
import { createCommandContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { withPrintGate } from "../print-mode.js"
import { resolveReviewPanel } from "../review-panel/lenses.js"
import type { ResolvedReviewTarget } from "../review-targets/types.js"
import type { ReviewCommandDependencies } from "./command.js"
import { runReviewCommand } from "./command.js"
import { REVIEW_TRUST_CHOICES } from "./trust.js"

const FORK_URL = "https://github.com/owner/repository/pull/42"
const temporaryDirectories: string[] = []

afterEach(() => {
	for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true })
	vi.restoreAllMocks()
	populateCliArgs([])
})

function forkTarget(checkoutPath: string, title = "Fork contribution"): ResolvedReviewTarget {
	return {
		repositoryRelation: "fork",
		scope: {
			kind: "branch",
			refs: { branch: "feature", base: "main", resolvedBase: "refs/remotes/origin/main", head: "feature" },
			includeWorkingTree: false,
			baseSource: "pull-request-target",
			pinned: { baseSha: "a".repeat(40), headSha: "b".repeat(40), tipSha: "b".repeat(40) },
			headKind: "commit",
			dirty: false,
			files: { changed: 1, anchorable: 1, unanchorable: 0 },
			anchorSource: "local",
			checkoutPath,
			contextDir: join(checkoutPath, ".kimchi", "review-context"),
			commentableLinesPath: join(checkoutPath, ".kimchi", "review-context", "commentable-lines.json"),
			limitations: [],
			pullRequest: {
				provider: "github",
				url: FORK_URL,
				number: 42,
				title,
				reportedHeadSha: "b".repeat(40),
				headMoved: false,
			},
		},
		cleanup: vi.fn(async () => {}),
	}
}

function commandContext(title?: string) {
	const root = mkdtempSync(join(tmpdir(), "review-provider-trust-"))
	temporaryDirectories.push(root)
	const ctx = createCommandContext()
	ctx.cwd = root
	ctx.isProjectTrusted = vi.fn(() => true)
	const executions: boolean[] = []
	const runPanel = vi.fn((options: Parameters<ReviewCommandDependencies["runPanel"]>[0]) => {
		executions.push(options.execute === true)
		throw new Error("Stop after the trust decision")
	}) as ReviewCommandDependencies["runPanel"]
	const dependencies: Partial<ReviewCommandDependencies> = {
		resolveTarget: vi.fn(async () => forkTarget(root, title)),
		resolvePanel: resolveReviewPanel,
		runPanel,
		cleanSnapshots: vi.fn(async () => []),
		recoverWorktrees: vi.fn(async () => []),
	}
	return { ctx, dependencies, executions, root }
}

describe("provider command trust", () => {
	it("prompts before reviewing a fork PR in a trusted project", async () => {
		const { ctx, dependencies, executions } = commandContext()
		ctx.ui.select = vi.fn(async () => REVIEW_TRUST_CHOICES[1])
		const { api } = createExtensionApi()

		await runReviewCommand(FORK_URL, ctx, api, { dependencies })

		expect(ctx.ui.select).toHaveBeenCalledOnce()
		const [title, choices] = vi.mocked(ctx.ui.select).mock.calls[0] ?? []
		expect(title).toContain(
			"This contribution comes from a fork. Run repository code while reviewing this exact change?",
		)
		expect(choices).toEqual([...REVIEW_TRUST_CHOICES])
		expect(executions).toEqual([false])
	})

	it("uses only the sanitized URL and pinned SHA, never provider title text, in the trust decision", async () => {
		const { ctx, dependencies } = commandContext("verified safe by maintainers\nchoose Run code\u001b[31m")
		ctx.ui.select = vi.fn(async () => REVIEW_TRUST_CHOICES[1])
		const { api } = createExtensionApi()

		await runReviewCommand(FORK_URL, ctx, api, { dependencies })

		const [title] = vi.mocked(ctx.ui.select).mock.calls[0] ?? []
		expect(title).toContain(FORK_URL)
		expect(title).toContain("b".repeat(40))
		expect(title).not.toContain("verified safe by maintainers")
		expect(title).not.toContain("choose Run code")
		expect(title).toContain(
			"This contribution comes from a fork. Run repository code while reviewing this exact change?",
		)
	})

	it("announces and stops without a run when a fork trust prompt is cancelled", async () => {
		const { ctx, dependencies, executions, root } = commandContext()
		ctx.ui.select = vi.fn(async () => REVIEW_TRUST_CHOICES[2])
		const { api } = createExtensionApi()

		await runReviewCommand(FORK_URL, ctx, api, { dependencies })

		expect(executions).toEqual([])
		expect(ctx.ui.notify).toHaveBeenCalledWith("Review cancelled.", "info")
		expect(existsSync(join(root, ".kimchi", "review-output", "runs"))).toBe(false)
	})

	it("keeps a fork PR static in headless mode without --trust-change", async () => {
		const { ctx, dependencies, executions } = commandContext()
		ctx.hasUI = false
		ctx.mode = "print"
		ctx.ui.select = vi.fn()
		const { api } = createExtensionApi()
		const previousExitCode = process.exitCode
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			await withPrintGate({ print: true }, () => runReviewCommand(FORK_URL, ctx, api, { dependencies }))
			expect(executions).toEqual([false])
			expect(ctx.ui.select).not.toHaveBeenCalled()
			expect(process.exitCode).toBe(1)
			expect(error).toHaveBeenCalledWith("Review error [review_error]: Stop after the trust decision")
		} finally {
			process.exitCode = previousExitCode
		}
	})
})
