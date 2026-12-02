import { mkdtempSync, rmSync } from "node:fs"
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

const WARNING =
	"Could not refresh base refs/remotes/origin/main; using the local ref from 2026-11-27T12:34:56Z, which may be stale."
const temporaryDirectories: string[] = []

afterEach(() => {
	for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true })
	vi.restoreAllMocks()
	populateCliArgs([])
})

function target(checkoutPath: string): ResolvedReviewTarget {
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
			contextDir: join(checkoutPath, ".kimchi", "review-context"),
			commentableLinesPath: join(checkoutPath, ".kimchi", "review-context", "commentable-lines.json"),
			limitations: [],
		},
		cleanup: vi.fn(async () => {}),
	}
}

function dependencies(root: string): Partial<ReviewCommandDependencies> {
	return {
		cleanSnapshots: vi.fn(async () => []),
		recoverWorktrees: vi.fn(async () => []),
		resolvePanel: resolveReviewPanel,
		resolveTarget: vi.fn(async (_request, options) => {
			options.onWarning?.(WARNING)
			return target(root)
		}),
		runPanel: vi.fn(async () => {
			throw new Error("Stop after refreshing the base")
		}) as ReviewCommandDependencies["runPanel"],
	}
}

function commandContext() {
	const root = mkdtempSync(join(tmpdir(), "review-base-warning-"))
	temporaryDirectories.push(root)
	const ctx = createCommandContext()
	ctx.cwd = root
	return ctx
}

describe("stale-base warning surfaces", () => {
	it("uses warning severity on TUI and ACP", async () => {
		for (const mode of ["tui", "rpc"] as const) {
			const ctx = commandContext()
			ctx.mode = mode
			const { api } = createExtensionApi()

			await runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: dependencies(ctx.cwd) })

			expect(ctx.ui.notify).toHaveBeenCalledWith(WARNING, "warning")
		}
	})

	it("writes warnings and selected-base notices to stderr in JSON print mode", async () => {
		const ctx = commandContext()
		ctx.hasUI = false
		ctx.mode = "json"
		const { api } = createExtensionApi()
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const previousExitCode = process.exitCode
		const deps = dependencies(ctx.cwd)
		deps.resolveTarget = vi.fn(async (_request, options) => {
			options.onBaseSelected?.({ ref: "refs/remotes/origin/main", source: "remote-default" })
			options.onWarning?.(WARNING)
			return target(ctx.cwd)
		})
		populateCliArgs(["--mode", "json"])
		try {
			await withPrintGate({ print: true }, () =>
				runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
			)
			expect(error).toHaveBeenCalledWith("Using base origin/main.")
			expect(error).toHaveBeenCalledWith(WARNING)
			expect(ctx.ui.notify).not.toHaveBeenCalled()
		} finally {
			process.exitCode = previousExitCode
		}
	})

	it("writes the warning to stderr in print mode", async () => {
		const ctx = commandContext()
		ctx.hasUI = false
		ctx.mode = "print"
		const { api } = createExtensionApi()
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const previousExitCode = process.exitCode
		try {
			await withPrintGate({ print: true }, () =>
				runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: dependencies(ctx.cwd) }),
			)
			expect(error).toHaveBeenCalledWith(WARNING)
		} finally {
			process.exitCode = previousExitCode
		}
	})
})
