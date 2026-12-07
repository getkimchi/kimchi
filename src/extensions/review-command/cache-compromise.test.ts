import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { withPrintGate } from "../print-mode.js"
import { resolveReviewPanel } from "../review-panel/lenses.js"
import type { ResolvedReviewTarget } from "../review-targets/types.js"
import { ReviewTargetError } from "../review-targets/types.js"
import type { ReviewCommandDependencies } from "./command.js"
import { runReviewCommand } from "./command.js"

vi.mock("./active-runs.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./active-runs.js")>()),
	cancelActiveReview: vi.fn(async () => {
		throw new Error("release failed")
	}),
}))

const temporaryDirectories: string[] = []

afterEach(() => {
	vi.restoreAllMocks()
	for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe("cache-compromise cancellation failure", () => {
	it("handles a rejected cancellation promise without terminating the process", async () => {
		const root = mkdtempSync(join(tmpdir(), "review-cache-compromise-"))
		temporaryDirectories.push(root)
		const ctx = createCommandContext()
		ctx.cwd = root
		const { api } = createExtensionApi()
		const target: ResolvedReviewTarget = {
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
				checkoutPath: root,
				contextDir: "/private/review/context",
				commentableLinesPath: "/private/review/context/commentable-lines.json",
				limitations: [],
			},
			cleanup: vi.fn(async () => {}),
		}
		const dependencies: Partial<ReviewCommandDependencies> = {
			resolvePanel: resolveReviewPanel,
			cleanSnapshots: vi.fn(async () => []),
			recoverWorktrees: vi.fn(async () => []),
			resolveTarget: vi.fn(async (_request, options) => {
				let rejectResolution!: (reason: unknown) => void
				const pending = new Promise<ResolvedReviewTarget>((_resolve, reject) => {
					rejectResolution = reject
					options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true })
					queueMicrotask(() => {
						options.onCacheCompromised?.(new ReviewTargetError("repository_cache_compromised", "cache error"))
						rejectResolution(new Error("Review stopped after the injected cancellation failure."))
					})
				})
				await expect(pending).rejects.toThrow("Review stopped after the injected cancellation failure.")
				return target
			}),
		}
		const unhandled = vi.fn()
		process.on("unhandledRejection", unhandled)
		try {
			await withPrintGate({ print: false }, () => runReviewCommand("working-tree", ctx, api, { dependencies }))
			expect(ctx.ui.notify).toHaveBeenCalledWith("Review cancellation failed: release failed", "error")
			expect(unhandled).not.toHaveBeenCalled()
		} finally {
			process.off("unhandledRejection", unhandled)
		}
	})
})
