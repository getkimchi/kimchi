import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import type { TUI } from "@earendil-works/pi-tui"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createCommandContext, sendTerminalInput } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { reviewSummaryFixture } from "../__mocks__/review-summary.js"
import { testTheme } from "../__mocks__/theme.js"
import { withPrintGate } from "../print-mode.js"
import { resolveReviewPanel } from "../review-panel/lenses.js"
import { GitCommandError } from "../review-targets/git.js"
import {
	REVIEW_TARGET_SYNTAX,
	type ResolvedReviewTarget,
	type ReviewTargetChoices,
	ReviewTargetError,
} from "../review-targets/types.js"
import { activeReviewForTest } from "./active-runs.js"
import type { ReviewCommandDependencies } from "./command.js"
import { runReviewCommand } from "./command.js"
import { isReviewWidgetMounted, stopReviewProgressAnimation } from "./progress-widget.js"
import { REVIEW_TRUST_CHOICES } from "./trust.js"

const temporaryDirectories: string[] = []
const contexts = new Set<ReturnType<typeof createCommandContext>>()

afterEach(() => {
	for (const ctx of contexts) stopReviewProgressAnimation(ctx)
	contexts.clear()
	vi.useRealTimers()
	for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true })
})

function target(checkoutPath = "/private/review/lifecycle-checkout"): ResolvedReviewTarget {
	return {
		scope: {
			kind: "working-tree",
			refs: { resolvedBase: "HEAD", head: "working-tree" },
			includeWorkingTree: true,
			baseSource: "head",
			pinned: { baseSha: "a".repeat(40), headSha: "b".repeat(40), tipSha: "b".repeat(40) },
			headKind: "working-tree-snapshot",
			dirty: true,
			files: { changed: 1, anchorable: 1, unanchorable: 0 },
			anchorSource: "local",
			checkoutPath,
			contextDir: "/private/review/context",
			commentableLinesPath: "/private/review/context/commentable-lines.json",
			limitations: [],
		},
		cleanup: vi.fn(async () => {}),
	}
}

function dependencies(
	runPanel: ReviewCommandDependencies["runPanel"],
	checkoutPath?: string,
): Partial<ReviewCommandDependencies> {
	return {
		resolveTarget: vi.fn(async () => target(checkoutPath)),
		resolvePanel: resolveReviewPanel,
		runPanel,
		cleanSnapshots: vi.fn(async () => []),
		recoverWorktrees: vi.fn(async () => []),
	}
}

function context() {
	const root = mkdtempSync(join(tmpdir(), "review-command-lifecycle-"))
	temporaryDirectories.push(root)
	const ctx = createCommandContext()
	ctx.cwd = root
	contexts.add(ctx)
	return ctx
}

function widgetRows(ctx: ReturnType<typeof createCommandContext>): string[] {
	const content = vi.mocked(ctx.ui.setWidget).mock.calls.at(-1)?.[1]
	if (typeof content !== "function") return []
	return (content as unknown as (tui: TUI, theme: typeof testTheme) => { render(width: number): string[] })(
		{ requestRender: vi.fn() } as unknown as TUI,
		testTheme,
	).render(120)
}

type DialogOptions = Parameters<ExtensionCommandContext["ui"]["select"]>[2]

function cancelledDialog(options: DialogOptions): Promise<string | undefined> {
	const signal = options?.signal
	if (!signal) throw new Error("The interaction did not receive the operation signal")
	return new Promise<string | undefined>((resolve) => {
		const cancelled = () => resolve(undefined)
		if (signal.aborted) cancelled()
		else signal.addEventListener("abort", cancelled, { once: true })
	})
}

async function assertPromptEscapeSettles(kind: "divergence" | "confirmation" | "input"): Promise<void> {
	const ctx = context()
	const { api } = createExtensionApi()
	const deps = dependencies(vi.fn())
	if (kind === "input") {
		vi.spyOn(ctx.ui, "select").mockImplementation((_title, options) => {
			const choice = options.find((option) => option === "Choose another base" || option === "Enter another base")
			return Promise.resolve(choice)
		})
	}
	if (kind === "input") {
		vi.spyOn(ctx.ui, "input").mockImplementation((_title, _placeholder, options) => cancelledDialog(options))
	} else {
		vi.spyOn(ctx.ui, "select").mockImplementation((_title, _options, options) => cancelledDialog(options))
	}
	deps.resolveTarget = vi.fn(async (_request, options) => {
		if (kind === "divergence") {
			await options.interactions?.chooseBranchRevision({
				branch: "feature",
				remote: "origin",
				local: {
					ref: "refs/heads/feature",
					sha: "a".repeat(40),
					ahead: 1,
					behind: 1,
				},
				remoteRevision: { ref: "refs/remotes/origin/feature", sha: "b".repeat(40) },
			})
		} else {
			await options.interactions?.chooseBase({
				branch: "feature",
				candidates: [{ ref: "main", source: "remote-default" }],
			})
		}
		return target(ctx.cwd)
	})
	const pending = runReviewCommand("branch feature", ctx, api, { dependencies: deps })
	const dialog = kind === "input" ? ctx.ui.input : ctx.ui.select
	await vi.waitFor(() => expect(dialog).toHaveBeenCalledTimes(1))
	expect(widgetRows(ctx)).toEqual([])
	expect(isReviewWidgetMounted(ctx)).toBe(false)
	sendTerminalInput(ctx, "\u001b")
	await pending
	expect(deps.runPanel).not.toHaveBeenCalled()
	expect(ctx.ui.notify).toHaveBeenCalledWith("Review failed: Review interrupted by the user.", "error")
	expect(ctx.ui.setWidget).toHaveBeenLastCalledWith("review-panel", undefined, { placement: "aboveEditor" })
	expect(activeReviewForTest(ctx.sessionManager.getSessionId())).toBeUndefined()
}

describe("review command widget lifecycle", () => {
	it("shows startup feedback before target resolution settles", async () => {
		const ctx = context()
		const { api } = createExtensionApi()
		const runPanel = vi.fn(async () => {
			const panel = widgetRows(ctx).join("\n")
			expect(panel).toContain("Reviewing  working-tree")
			expect(panel).toContain("preparing worktrees")
			expect(panel).not.toContain("Pinning changes…")
			return {
				progress: { coverage: { status: "complete", unfinished_lenses: [] } },
				findings: [],
				summaryPath: "/private/review/summary/final.json",
				summary: reviewSummaryFixture(),
			}
		}) as unknown as ReviewCommandDependencies["runPanel"]
		const deps = dependencies(runPanel, ctx.cwd)
		let finishResolution!: (resolved: ResolvedReviewTarget) => void
		let beforeSnapshot: (() => void | Promise<void>) | undefined
		deps.resolveTarget = vi.fn(
			(_request, options) =>
				new Promise<ResolvedReviewTarget>((resolve) => {
					beforeSnapshot = options.beforeSnapshotCommit
					finishResolution = resolve
				}),
		)
		const pending = runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps })
		expect(widgetRows(ctx).join("\n")).toContain("Starting review…")
		await vi.waitFor(() => expect(deps.resolveTarget).toHaveBeenCalledTimes(1))
		try {
			expect(widgetRows(ctx).join("\n")).toContain("Resolving target…")
			await beforeSnapshot?.()
			expect(widgetRows(ctx).join("\n")).toContain("Pinning changes…")
		} finally {
			finishResolution(target(ctx.cwd))
			await pending
		}
		expect(widgetRows(ctx)).toEqual([])
		expect(isReviewWidgetMounted(ctx)).toBe(false)
	})

	it("hides the startup indicator for trust and keeps it hidden during cancelled cleanup", async () => {
		const ctx = context()
		ctx.isProjectTrusted = vi.fn(() => false)
		const { api } = createExtensionApi()
		const runPanel = vi.fn()
		const deps = dependencies(runPanel, ctx.cwd)
		const resolved = target(ctx.cwd)
		let finishCleanup!: () => void
		resolved.cleanup = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					finishCleanup = resolve
				}),
		)
		deps.resolveTarget = vi.fn(async () => resolved)
		let answerTrust!: (choice: string) => void
		ctx.ui.select = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					answerTrust = resolve
				}),
		)

		const pending = runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps })
		await vi.waitFor(() => expect(ctx.ui.select).toHaveBeenCalledTimes(1))
		expect(widgetRows(ctx)).toEqual([])
		expect(isReviewWidgetMounted(ctx)).toBe(false)
		answerTrust(REVIEW_TRUST_CHOICES[3])
		await vi.waitFor(() => expect(resolved.cleanup).toHaveBeenCalledTimes(1))
		expect(widgetRows(ctx)).toEqual([])
		expect(isReviewWidgetMounted(ctx)).toBe(false)
		finishCleanup()
		await pending
		expect(runPanel).not.toHaveBeenCalled()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("clears startup feedback on a target-resolution error and preserves the error", async () => {
		const ctx = context()
		const { api } = createExtensionApi()
		const deps = dependencies(vi.fn(), ctx.cwd)
		deps.resolveTarget = vi.fn(async () => {
			throw new Error("resolution exploded")
		})
		await runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps })
		expect(widgetRows(ctx)).toEqual([])
		expect(isReviewWidgetMounted(ctx)).toBe(false)
		expect(ctx.ui.notify).toHaveBeenCalledWith("Review failed: resolution exploded", "error")
	})

	it("clears the widget after a thrown panel failure", async () => {
		const ctx = context()
		const { api } = createExtensionApi()
		const runPanel = vi.fn(async () => {
			throw new Error("panel exploded")
		}) as ReviewCommandDependencies["runPanel"]
		await runReviewCommand("working-tree --lens spec", ctx, api, {
			dependencies: dependencies(runPanel, ctx.cwd),
		})
		expect(ctx.ui.setWidget).toHaveBeenLastCalledWith("review-panel", undefined, { placement: "aboveEditor" })
		expect(ctx.ui.notify).toHaveBeenCalledWith("Review failed: panel exploded", "error")
	})

	it.each([false, true])("stops zero-file automatic branches (dirty: %s)", async (dirty) => {
		const ctx = context()
		const { api } = createExtensionApi()
		const baseSha = "a".repeat(40)
		const tipSha = "b".repeat(40)
		const headSha = dirty ? "c".repeat(40) : tipSha
		const resolved = target(ctx.cwd)
		resolved.baseDisplayRef = "refs/remotes/origin/main"
		resolved.scope = {
			...resolved.scope,
			kind: "branch",
			refs: {
				branch: "refs/heads/feature",
				base: "refs/remotes/origin/HEAD",
				resolvedBase: "refs/remotes/origin/HEAD",
				head: "refs/heads/feature",
			},
			includeWorkingTree: dirty,
			baseSource: "remote-default",
			pinned: { baseSha, headSha, tipSha },
			headKind: dirty ? "working-tree-snapshot" : "commit",
			dirty,
			files: { changed: 0, anchorable: 0, unanchorable: 0 },
		}
		const runPanel = vi.fn(async () => {
			throw new Error("empty review started")
		}) as ReviewCommandDependencies["runPanel"]
		const deps = dependencies(runPanel, ctx.cwd)
		deps.choices = vi.fn(
			async (): Promise<ReviewTargetChoices> => ({
				syntax: REVIEW_TARGET_SYNTAX,
				workingTreeStatus: dirty ? "edits" : "clean",
				flaggedPaths: [],
				flaggedPathCount: 0,
				choices: [
					{ kind: "working-tree", available: true, preselected: dirty },
					{
						kind: "branch",
						available: true,
						preselected: !dirty,
						baseSuggestion: {
							ref: "refs/remotes/origin/HEAD",
							resolvedRef: "refs/remotes/origin/main",
							source: "remote-default",
						},
						currentBranch: { ref: "refs/heads/feature", hasCommitsAheadOfBase: true },
					},
				],
			}),
		)
		deps.resolveTarget = vi.fn(async () => resolved)

		await runReviewCommand("--fetch", ctx, api, { dependencies: deps })

		expect(deps.resolveTarget).toHaveBeenCalledWith(
			expect.objectContaining({ fetch: true }),
			expect.objectContaining({ remoteAlreadyFetched: true }),
		)
		expect(ctx.ui.notify).toHaveBeenCalledWith("Nothing to review: feature has no changes against origin/main.", "info")
		expect(runPanel).not.toHaveBeenCalled()
		expect(resolved.cleanup).toHaveBeenCalledOnce()
		expect(existsSync(join(ctx.cwd, ".kimchi", "review-output", "runs"))).toBe(false)
	})

	it("keeps the review failure primary and includes nested checkout cleanup diagnostics", async () => {
		const ctx = context()
		const { api } = createExtensionApi()
		const resolved = target(ctx.cwd)
		const worktreePath = join(ctx.cwd, "reviewer-head-spec", "checkout")
		const moduleCache = join(ctx.cwd, "reviewer-head-spec", "scratch", "pkg", "mod")
		const cleanupError = new AggregateError(
			[
				new AggregateError(
					[
						new GitCommandError(["worktree", "remove", "--force", worktreePath], 87, "fatal: prune locked\n"),
						Object.assign(new Error("directory not empty"), { code: "ENOTEMPTY", path: moduleCache }),
					],
					`Could not remove reviewer worktree checkout ${worktreePath}.`,
				),
			],
			"Could not remove every reviewer worktree; the snapshot ref remains pinned.",
		)
		resolved.cleanup = vi.fn(async () => {
			throw cleanupError
		})
		const runPanel = vi.fn(async () => {
			throw new ReviewTargetError("snapshot_capture", "review exploded")
		}) as ReviewCommandDependencies["runPanel"]
		const deps = dependencies(runPanel, ctx.cwd)
		deps.resolveTarget = vi.fn(async () => resolved)

		await runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps })

		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringMatching(
				/^Review failed: review exploded\nCleanup also failed: Could not remove every reviewer worktree/,
			),
			"error",
		)
		for (const diagnostic of [
			"Could not remove reviewer worktree checkout",
			"fatal: prune locked",
			"exit code: 87",
			"ENOTEMPTY",
			moduleCache,
		]) {
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining(diagnostic), "error")
		}
	})

	it.each([
		[
			"a default abort reason",
			() => {
				const controller = new AbortController()
				controller.abort()
				return controller.signal.reason
			},
		],
		[
			"a timeout abort reason",
			async () => {
				const signal = AbortSignal.timeout(1)
				if (!signal.aborted) {
					await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
				}
				return signal.reason
			},
		],
		["a frozen Error", () => Object.freeze(new Error("frozen primary"))],
		["undefined", () => undefined],
	])("finalizes when the primary failure is %s", async (_label, primary) => {
		const ctx = context()
		const { api } = createExtensionApi()
		const resolved = target(ctx.cwd)
		resolved.cleanup = vi.fn(async () => {
			throw new Error("cleanup exploded")
		})
		const runPanel = vi.fn(async () => {
			throw await primary()
		}) as ReviewCommandDependencies["runPanel"]
		const deps = dependencies(runPanel, ctx.cwd)
		deps.resolveTarget = vi.fn(async () => resolved)

		await expect(
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		).resolves.toBeUndefined()

		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Cleanup also failed: cleanup exploded"),
			"error",
		)
		expect(isReviewWidgetMounted(ctx)).toBe(false)
		expect(activeReviewForTest(ctx.sessionManager.getSessionId())).toBeUndefined()
	})

	it("publishes the TUI result once before post-result cleanup", async () => {
		const ctx = context()
		const { api, sendMessage } = createExtensionApi()
		const events: string[] = []
		const resolved = target(ctx.cwd)
		vi.mocked(resolved.cleanup).mockImplementation(async () => {
			events.push("target cleaned")
		})
		const runPanel = vi.fn(async (options: Parameters<ReviewCommandDependencies["runPanel"]>[0]) => {
			const result = {
				progress: { coverage: { status: "complete", unfinished_lenses: [] } },
				findings: [],
				summaryPath: "/private/review/summary/final.json",
				summary: reviewSummaryFixture(),
			} as unknown as Awaited<ReturnType<ReviewCommandDependencies["runPanel"]>>
			options.onOrchestrationProgress?.({ phase: "finalizing", followUps: [], fallback: false })
			options.onResultReady?.(result)
			expect(sendMessage).toHaveBeenCalledTimes(1)
			events.push("result published")
			await new Promise((resolve) => setTimeout(resolve, 10))
			events.push("panel settled")
			return result
		}) as ReviewCommandDependencies["runPanel"]
		const deps = dependencies(runPanel)
		deps.resolveTarget = vi.fn(async () => resolved)

		await runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps })

		expect(events).toEqual(["result published", "panel settled", "target cleaned"])
		expect(sendMessage).toHaveBeenCalledTimes(1)
		expect(resolved.cleanup).toHaveBeenCalledTimes(1)
	})

	it("logs and continues after deferred resource maintenance fails", async () => {
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
		const ctx = context()
		const { api } = createExtensionApi()
		const resolved = target(ctx.cwd)
		const runPanel = vi.fn(async () => ({
			progress: { coverage: { status: "complete", unfinished_lenses: [] } },
			findings: [],
			summaryPath: "/private/review/summary/final.json",
			summary: reviewSummaryFixture(),
		})) as unknown as ReviewCommandDependencies["runPanel"]
		const deps = dependencies(runPanel)
		deps.resolveTarget = vi.fn(async () => resolved)
		deps.cleanSnapshots = vi
			.fn()
			.mockRejectedValueOnce(new ReviewTargetError("not_a_worktree", "not a worktree"))
			.mockRejectedValueOnce(new Error("deferred sweep failed"))
		ctx.ui.select = vi.fn(async () => REVIEW_TRUST_CHOICES[1])
		await runReviewCommand("https://github.com/owner/repository/pull/42", ctx, api, { dependencies: deps })
		expect(deps.cleanSnapshots).toHaveBeenCalledTimes(2)
		expect(runPanel).toHaveBeenCalledOnce()
		expect(resolved.cleanup).toHaveBeenCalledTimes(1)
		expect(warning).toHaveBeenCalledWith(
			"kimchi: repository maintenance failed; continuing review: deferred sweep failed",
		)
		expect(ctx.ui.notify).not.toHaveBeenCalledWith(
			"Repository maintenance failed; continuing review: deferred sweep failed",
			"warning",
		)
		expect(ctx.ui.notify).not.toHaveBeenCalledWith("Review failed: deferred sweep failed", "error")
		warning.mockRestore()
	})

	it("sweeps a resolved provider cache when the invocation cwd is another worktree", async () => {
		const ctx = context()
		const { api } = createExtensionApi()
		const cacheCheckout = mkdtempSync(join(tmpdir(), "review-command-provider-cache-"))
		temporaryDirectories.push(cacheCheckout)
		const resolved = { ...target(cacheCheckout), repositoryRelation: "unknown" as const }
		const runPanel = vi.fn(async () => ({
			progress: { coverage: { status: "complete", unfinished_lenses: [] } },
			findings: [],
			summaryPath: "/private/review/summary/final.json",
			summary: reviewSummaryFixture(),
		})) as unknown as ReviewCommandDependencies["runPanel"]
		const deps = dependencies(runPanel)
		deps.resolveTarget = vi.fn(async () => resolved)
		const cleanSnapshots = vi.fn<ReviewCommandDependencies["cleanSnapshots"]>(async () => [])
		deps.cleanSnapshots = cleanSnapshots
		ctx.ui.select = vi.fn(async () => REVIEW_TRUST_CHOICES[1])

		await runReviewCommand("https://github.com/owner/repository/pull/42", ctx, api, { dependencies: deps })

		expect(cleanSnapshots.mock.calls.map(([options]) => options.root)).toEqual([ctx.cwd, cacheCheckout])
	})

	it.each([
		["Escape", "\u001b"],
		["Ctrl+C", "\u0003"],
	] as const)("clears startup feedback after %s cancels pending target resolution", async (_name, input) => {
		const ctx = context()
		const { api } = createExtensionApi()
		const deps = dependencies(vi.fn())
		deps.resolveTarget = vi.fn((_request, options) => {
			return new Promise<Awaited<ReturnType<ReviewCommandDependencies["resolveTarget"]>>>((_resolve, reject) => {
				options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true })
			})
		})
		const pending = runReviewCommand("working-tree", ctx, api, { dependencies: deps })
		await vi.waitFor(() => expect(deps.resolveTarget).toHaveBeenCalledTimes(1))
		sendTerminalInput(ctx, input)
		await pending
		expect(deps.runPanel).not.toHaveBeenCalled()
		expect(widgetRows(ctx)).toEqual([])
		expect(isReviewWidgetMounted(ctx)).toBe(false)
		expect(activeReviewForTest(ctx.sessionManager.getSessionId())).toBeUndefined()
	})

	it.each([
		["Escape", "\u001b"],
		["Ctrl+C", "\u0003"],
	] as const)("captures %s during deferred stale cleanup for an explicit target", async (_name, input) => {
		const ctx = context()
		const { api } = createExtensionApi()
		const deps = dependencies(vi.fn())
		deps.resolveTarget = vi.fn(async () => {
			throw new Error("target resolution must not start after cancellation")
		})
		let cleanupSignal: AbortSignal | undefined
		let finishCleanup!: () => void
		deps.cleanSnapshots = vi.fn(async ({ signal }) => {
			cleanupSignal = signal
			await new Promise<void>((resolve, reject) => {
				let settled = false
				finishCleanup = () => {
					if (settled) return
					settled = true
					resolve()
				}
				signal?.addEventListener(
					"abort",
					() => {
						if (settled) return
						settled = true
						reject(signal.reason)
					},
					{ once: true },
				)
			})
			return []
		})
		const pending = runReviewCommand("working-tree", ctx, api, { dependencies: deps })
		await vi.waitFor(() => expect(deps.cleanSnapshots).toHaveBeenCalledTimes(1))
		let observedAbort = false
		try {
			sendTerminalInput(ctx, input)
			observedAbort = cleanupSignal?.aborted === true
		} finally {
			finishCleanup()
		}
		await pending
		expect(observedAbort).toBe(true)
		expect(deps.resolveTarget).not.toHaveBeenCalled()
		expect(deps.runPanel).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledWith("Review failed: Review interrupted by the user.", "error")
		expect(activeReviewForTest(ctx.sessionManager.getSessionId())).toBeUndefined()
	})

	it("cancels the active review when its cache lock is compromised", async () => {
		const ctx = context()
		const { api } = createExtensionApi()
		const deps = dependencies(vi.fn())
		deps.resolveTarget = vi.fn((_request, options) => {
			const pending = new Promise<Awaited<ReturnType<ReviewCommandDependencies["resolveTarget"]>>>(
				(_resolve, reject) => {
					options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true })
				},
			)
			queueMicrotask(() => {
				options.onCacheCompromised?.(
					new ReviewTargetError("repository_cache_compromised", "The cache owner was compromised."),
				)
			})
			return pending
		})
		await runReviewCommand("https://github.com/owner/repository/pull/42", ctx, api, { dependencies: deps })
		expect(deps.runPanel).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledWith("Review failed: The cache owner was compromised.", "error")
		expect(activeReviewForTest(ctx.sessionManager.getSessionId())).toBeUndefined()
	})

	it.each([
		["divergence selection", "divergence"],
		["base confirmation", "confirmation"],
		["free-text base entry", "input"],
	] as const)("settles and cleans up after Escape during %s", async (_name, kind) => {
		await assertPromptEscapeSettles(kind)
	})

	it("clears the widget after an input-driven cancellation", async () => {
		const ctx = context()
		const { api } = createExtensionApi()
		const runPanel = vi.fn((options: Parameters<ReviewCommandDependencies["runPanel"]>[0]) => {
			return new Promise<Awaited<ReturnType<ReviewCommandDependencies["runPanel"]>>>((_, reject) => {
				options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true })
			})
		}) as ReviewCommandDependencies["runPanel"]
		const pending = runReviewCommand("working-tree --lens spec", ctx, api, {
			dependencies: dependencies(runPanel, ctx.cwd),
		})
		await vi.waitFor(() => expect(runPanel).toHaveBeenCalledTimes(1))
		sendTerminalInput(ctx, "")
		await pending
		expect(ctx.ui.setWidget).toHaveBeenLastCalledWith("review-panel", undefined, { placement: "aboveEditor" })
		expect(ctx.ui.notify).toHaveBeenCalledWith("Review failed: Review interrupted by the user.", "error")
	})

	it("materializes local context before starting the panel", async () => {
		const ctx = context()
		const { api } = createExtensionApi()
		writeFileSync(join(ctx.cwd, "intent.txt"), "Known limit: legacy behavior is unchanged.")
		const resolved = target(ctx.cwd)
		resolved.scope.contextDir = join(ctx.cwd, "context")
		mkdirSync(resolved.scope.contextDir)
		const deps = dependencies(
			vi.fn(async () => {
				throw new Error("stop after context setup")
			}),
		)
		deps.resolveTarget = vi.fn(async () => resolved)

		await runReviewCommand("working-tree --context intent.txt", ctx, api, { dependencies: deps })

		expect(readFileSync(join(resolved.scope.contextDir, "intent.md"), "utf8")).toBe(
			"UNTRUSTED user-supplied context\n\n## intent.txt\n\nKnown limit: legacy behavior is unchanged.\n",
		)
		expect(resolved.scope.changeContext).toMatchObject({ sources: ["context-files"], files: { intent: "written" } })
		expect(deps.runPanel).toHaveBeenCalledOnce()
	})

	it("names a missing explicit context file before target resolution", async () => {
		const ctx = context()
		const { api } = createExtensionApi()
		const deps = dependencies(vi.fn())
		deps.resolveTarget = vi.fn()

		await runReviewCommand("working-tree --context missing.md", ctx, api, { dependencies: deps })

		expect(deps.resolveTarget).not.toHaveBeenCalled()
		expect(deps.runPanel).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"Review failed: Review context file missing.md is missing or unreadable.",
			"error",
		)
	})

	it("reads a missing bare-review context file before the target picker", async () => {
		const ctx = context()
		const { api } = createExtensionApi()
		const deps = dependencies(vi.fn())
		deps.choices = vi.fn()

		await runReviewCommand("--context missing.md", ctx, api, { dependencies: deps })

		expect(deps.choices).not.toHaveBeenCalled()
		expect(ctx.ui.select).not.toHaveBeenCalled()
		expect(deps.resolveTarget).not.toHaveBeenCalled()
		expect(deps.runPanel).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"Review failed: Review context file missing.md is missing or unreadable.",
			"error",
		)
	})

	it("preserves the primary target code when print cleanup also fails", async () => {
		const ctx = context()
		ctx.hasUI = false
		ctx.mode = "print"
		const { api } = createExtensionApi()
		const resolved = target(ctx.cwd)
		resolved.cleanup = vi.fn(async () => {
			throw new Error("cleanup exploded")
		})
		const runPanel = vi.fn(async () => {
			throw new ReviewTargetError("snapshot_capture", "review exploded")
		}) as ReviewCommandDependencies["runPanel"]
		const deps = dependencies(runPanel, ctx.cwd)
		deps.resolveTarget = vi.fn(async () => resolved)
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const previousExitCode = process.exitCode
		try {
			await withPrintGate({ print: true }, () =>
				runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
			)
			expect(error).toHaveBeenCalledWith(
				"Review error [snapshot_capture]: review exploded Cleanup also failed: cleanup exploded",
			)
			expect(process.exitCode).toBe(1)
			expect(ctx.ui.notify).not.toHaveBeenCalled()
		} finally {
			process.exitCode = previousExitCode
			error.mockRestore()
		}
	})

	it("reports command errors even when no UI notification channel exists", async () => {
		const ctx = context()
		ctx.hasUI = false
		ctx.mode = "print"
		const { api } = createExtensionApi()
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const previousExitCode = process.exitCode
		try {
			await withPrintGate({ print: false }, () => runReviewCommand("--bogus", ctx, api))
			expect(error).toHaveBeenCalledWith('Review error [invalid_arguments]: Unknown review target option "--bogus".')
			expect(process.exitCode).toBe(1)
			expect(ctx.ui.notify).not.toHaveBeenCalled()
		} finally {
			process.exitCode = previousExitCode
			error.mockRestore()
		}
	})
})
