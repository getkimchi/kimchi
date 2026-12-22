import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { populateCliArgs } from "../../cli-args.js"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { createCommandContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { seedOrgPolicy } from "../__mocks__/org-policy.js"
import { customReviewLensConfigFixture, customReviewLensFixture } from "../__mocks__/review-lenses.js"
import { reviewSummaryFixture } from "../__mocks__/review-summary.js"
import { clearPermissionModeEnv, setPermissionMode } from "../permissions/mode-controller.js"
import { unregisterSessionPermissionFlagController } from "../permissions/mode-controller-registry.js"
import { withPrintGate } from "../print-mode.js"
import type { CustomReviewLensConfigError, CustomReviewLensDefinition } from "../review-panel/custom-lenses.js"
import {
	type ReviewOrchestrationProgress,
	type ReviewPanelResult,
	type RunReviewPanelOptions,
	resolveReviewPanel,
	type WrapUpReviewPanelOptions,
} from "../review-panel/index.js"
import { coverageFor, createInitialPanelState, progressFor } from "../review-panel/state.js"
import { type ResolvedReviewTarget, ReviewTargetError } from "../review-targets/types.js"
import { type ReviewCommandDependencies, runReviewCommand } from "./command.js"
import type { ReviewManifest } from "./manifest.js"
import type { ReviewProgressEvent } from "./progress-events.js"

vi.mock("../../api/org-settings.js", () => ({ fetchOrgPolicy: vi.fn() }))

const temporaryDirectories: string[] = []
const previousExitCode = process.exitCode

afterEach(() => {
	populateCliArgs([])
	clearPermissionModeEnv("test-session")
	unregisterSessionPermissionFlagController("test-session")
	resetOrgPolicyForTests()
	vi.restoreAllMocks()
	process.exitCode = previousExitCode
	for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true })
})

function sandbox(): string {
	const root = mkdtempSync(join(tmpdir(), "review-local-print-"))
	temporaryDirectories.push(root)
	return root
}

function manifestTarget(manifest: ReviewManifest): ResolvedReviewTarget {
	return {
		scope: {
			kind: "branch",
			refs: {
				branch: manifest.head_sha,
				base: manifest.base_sha,
				resolvedBase: manifest.base_sha,
				head: manifest.head_sha,
			},
			includeWorkingTree: false,
			baseSource: "explicit",
			pinned: { baseSha: manifest.base_sha, headSha: manifest.head_sha, tipSha: manifest.head_sha },
			headKind: "commit",
			dirty: false,
			files: { changed: 0, anchorable: 0, unanchorable: 0 },
			anchorSource: "local",
			checkoutPath: manifest.checkout_path,
			contextDir: manifest.context_dir,
			commentableLinesPath: join(manifest.context_dir, "commentable-lines.json"),
			limitations: [],
		},
		cleanup: async () => {},
	}
}

function dependencies(
	root: string,
	summaryPath: string,
	runPanel = vi.fn(async () => ({
		progress: { coverage: { status: "complete", unfinished_lenses: [] } },
		findings: [],
		summaryPath,
		summary: reviewSummaryFixture(
			"Coverage: complete.\nOutside stated scope: Legacy exporter — src/legacy.ts:1 — P1 bug, deferred by the PR: Documented non-goal.",
		),
	})),
): Partial<ReviewCommandDependencies> {
	return {
		cleanSnapshots: async () => [],
		recoverWorktrees: async () => [],
		resolveTarget: vi.fn(async () => ({
			scope: {
				kind: "working-tree",
				refs: { head: "working-tree", resolvedBase: "HEAD" },
				checkoutPath: root,
				files: { changed: 1 },
				pinned: { baseSha: "a", headSha: "b" },
			},
			cleanup: async () => {},
		})) as never,
		resolvePanel: () => ({ lenses: [], slotCount: 1 }) as never,
		runPanel: runPanel as never,
		loadConfig: vi.fn(() => ({
			review: customReviewLensConfigFixture(),
		})) as unknown as ReviewCommandDependencies["loadConfig"],
	}
}

describe("local review print mode", () => {
	it("prints a local failure and sets a failing exit code", async () => {
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		const { api } = createExtensionApi()
		mkdirSync(join(root, ".kimchi", "review-output"), { recursive: true })
		writeFileSync(join(root, ".kimchi", "review-output", "active-review.json"), "{}")
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const summaryPath = join(root, "report.json")
		const deps = dependencies(root, summaryPath)

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(process.exitCode).toBe(1)
		expect(error).toHaveBeenCalledWith(expect.stringContaining("Review error [review_lock_invalid]:"))
		expect(deps.runPanel).not.toHaveBeenCalled()
	})

	it("loads named custom lenses through the local command config tier", async () => {
		const invokingCwd = sandbox()
		const reviewCheckout = sandbox()
		const custom = customReviewLensFixture("local-lens", "Local Lens", "Check the local command path.")
		const ctx = createCommandContext()
		ctx.cwd = invokingCwd
		ctx.hasUI = false
		ctx.isProjectTrusted = vi.fn(() => false)
		const { api } = createExtensionApi()
		vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
		const deps = dependencies(reviewCheckout, join(reviewCheckout, "report.json"))
		deps.resolvePanel = resolveReviewPanel
		deps.loadConfig = vi.fn(() => ({
			review: customReviewLensConfigFixture([custom]),
		})) as unknown as ReviewCommandDependencies["loadConfig"]

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens local-lens", ctx, api, { dependencies: deps }),
		)

		expect(deps.loadConfig).toHaveBeenCalledWith({ cwd: invokingCwd, includeProject: true })
		expect(deps.resolveTarget).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ root: invokingCwd }))
		expect(deps.runPanel).toHaveBeenCalledWith(
			expect.objectContaining({
				customLenses: [custom],
				target: expect.objectContaining({
					scope: expect.objectContaining({ checkoutPath: reviewCheckout }),
				}),
			}),
		)
	})

	it("prints custom display names instead of IDs for unfinished reviewers", async () => {
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		ctx.isProjectTrusted = vi.fn(() => true)
		const { api } = createExtensionApi()
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
		const summaryPath = join(root, "report.json")
		const deps = dependencies(root, summaryPath)
		deps.resolvePanel = resolveReviewPanel
		const custom = customReviewLensFixture("local-lens", "Local Lens", "Check local behavior.")
		deps.loadConfig = vi.fn(() => ({
			review: customReviewLensConfigFixture([custom]),
		})) as unknown as ReviewCommandDependencies["loadConfig"]
		deps.runPanel = vi.fn(async () => ({
			progress: {
				lenses: [
					{
						id: "local-lens",
						name: "Local Lens",
						source: "global",
						writer: "local-lens",
						status: "failed",
						reasons: ["Selected with --lens."],
						candidateCount: 0,
					},
				],
				coverage: { status: "partial", unfinished_lenses: ["local-lens"] },
			},
			findings: [],
			summaryPath,
			summary: reviewSummaryFixture("Coverage: partial."),
		})) as never

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens local-lens", ctx, api, { dependencies: deps }),
		)

		const output = log.mock.calls.map(([line]) => line).join("\n")
		expect(output).toContain("unfinished reviewers: Local Lens.")
		expect(output).not.toContain("local-lens")
	})

	it("sanitizes raw terminal controls at the shared review error boundary", async () => {
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		const { api } = createExtensionApi()
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const deps = dependencies(root, join(root, "report.json"))
		deps.parseTarget = () => {
			throw new ReviewTargetError(
				"invalid_arguments",
				"--lens: before \u001b[31mred\u001b[0m \u001b]52;c;ZWNobw==\u0007 after",
			)
		}

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens unknown", ctx, api, { dependencies: deps }),
		)

		expect(error).toHaveBeenCalledExactlyOnceWith("Review error [invalid_arguments]: --lens: before red after")
		expect(deps.resolveTarget).not.toHaveBeenCalled()
		expect(deps.runPanel).not.toHaveBeenCalled()
	})

	it("finalizes and cleans up a local print review on SIGINT", async () => {
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		ctx.isProjectTrusted = vi.fn(() => true)
		const { api } = createExtensionApi()
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
		const summaryPath = join(root, "report.json")
		const deps = dependencies(root, summaryPath)
		const targetCleanup = vi.fn(async () => {})
		deps.resolveTarget = vi.fn(async () => ({
			scope: {
				kind: "working-tree",
				refs: { head: "working-tree", resolvedBase: "HEAD" },
				checkoutPath: root,
				files: { changed: 1 },
				pinned: { baseSha: "a", headSha: "b" },
			},
			cleanup: targetCleanup,
		})) as never
		const previousListeners = process.rawListeners("SIGINT") as NodeJS.SignalsListener[]
		deps.runPanel = vi.fn(async (options: { signal: AbortSignal }) => {
			const terminate = (process.rawListeners("SIGINT") as NodeJS.SignalsListener[]).find(
				(listener) => !previousListeners.includes(listener),
			)
			if (!terminate) throw new Error("Missing scoped SIGINT listener")
			terminate("SIGINT")
			expect(options.signal.aborted).toBe(true)
			return {
				progress: { lenses: [], coverage: { status: "partial", unfinished_lenses: ["spec"] } },
				findings: [],
				summaryPath,
				summary: reviewSummaryFixture("Coverage: partial."),
			}
		}) as never

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(process.exitCode).toBe(130)
		expect(targetCleanup).toHaveBeenCalledTimes(1)
		expect(log).toHaveBeenCalledWith(expect.stringContaining(`Report: ${summaryPath}`))
	})

	it("keeps a plain headless review static and does not read removed settings", async () => {
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		const { api } = createExtensionApi()
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const summaryPath = join(root, "report.json")
		const deps = dependencies(root, summaryPath)
		api.getSettings = vi.fn(() => {
			throw new Error("removed review settings must not be read")
		})
		ctx.isProjectTrusted = vi.fn(() => false)

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(process.exitCode).not.toBe(1)
		expect(log).toHaveBeenCalledWith(
			`Review complete: 0 final findings.\nStatic review: no repository code was run.\nComplete reviewer coverage.\nOutside stated scope: Legacy exporter — src/legacy.ts:1 — P1 bug, deferred by the PR: Documented non-goal.\nReport: ${summaryPath}`,
		)
		expect(error).toHaveBeenCalledExactlyOnceWith(
			"Static review: the project is not trusted, so no repository code will be run. Pass --trust-change to allow builds and tests.",
		)
		expect(log).toHaveBeenCalledTimes(1)
		expect(ctx.ui.setWidget).not.toHaveBeenCalled()
		expect(ctx.ui.setWorkingIndicator).not.toHaveBeenCalled()
		expect(ctx.ui.setWorkingMessage).not.toHaveBeenCalled()
		expect(existsSync(join(root, ".kimchi", "review-output", "active-review.json"))).toBe(false)
		expect(deps.runPanel).toHaveBeenCalledWith(expect.objectContaining({ execute: false, allowInstall: false }))
		expect(ctx.ui.select).not.toHaveBeenCalled()
		const [run] = readdirSync(join(root, ".kimchi", "review-output", "runs"))
		const trust = JSON.parse(
			readFileSync(join(root, ".kimchi", "review-output", "runs", run ?? "", "state", "trust.json"), "utf8"),
		)
		expect(trust).toMatchObject({
			invocation: "plain-headless",
			basis: "project-untrusted",
			execution: "static",
			installAllowed: false,
		})
	})

	it("prints the existing non-blocking verdict when findings are deferred", async () => {
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		ctx.isProjectTrusted = vi.fn(() => true)
		const { api } = createExtensionApi()
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
		const summaryPath = join(root, "report.json")
		const deps = dependencies(root, summaryPath)
		deps.runPanel = vi.fn(async () => ({
			progress: { coverage: { status: "complete", unfinished_lenses: [] } },
			findings: [
				{
					schema_version: "review-finding/v1",
					id: "final-1",
					writer: "final",
					seq: 1,
					created_at: "2026-12-04T12:00:00Z",
					path: "src/value.ts",
					line: 2,
					title: "The new export lacks a behavior guard",
					description: "The new export changes behavior without a guard.",
					explanation: "Deferred by the PR: The guard is follow-up work.",
					suggestion: "Guard the changed behavior.",
					priority: "P1",
					type: "security",
					deferred: true,
				},
			],
			summaryPath,
			summary: reviewSummaryFixture("Verdict: Only deferred issues found (1 deferred)\nCoverage: complete."),
		})) as never

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(log).toHaveBeenCalledWith(
			`Review complete: 1 final finding.\nComplete reviewer coverage.\nVerdict: Only deferred issues found (1 deferred)\nReport: ${summaryPath}`,
		)
	})

	it.each([
		{
			name: "summary-only deferrals",
			verdict: "Verdict: Only deferred issues found (1 deferred)",
			outsideScope:
				"Outside stated scope: Legacy exporter — src/legacy.ts:1 — P2 bug, deferred by the PR: Documented non-goal.",
		},
		{
			name: "pre-existing exclusions",
			verdict: "Verdict: No issues introduced by this change (1 pre-existing)",
		},
	])("prints the verdict for $name without public deferred findings", async ({ verdict, outsideScope }) => {
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		ctx.isProjectTrusted = vi.fn(() => true)
		const { api } = createExtensionApi()
		const log = vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
		const summaryPath = join(root, "report.json")
		const deps = dependencies(root, summaryPath)
		deps.runPanel = vi.fn(async () => ({
			progress: { coverage: { status: "complete", unfinished_lenses: [] } },
			findings: [],
			summaryPath,
			summary: reviewSummaryFixture(
				[verdict, "Coverage: complete.", ...(outsideScope ? [outsideScope] : [])].join("\n"),
			),
		})) as never

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(log).toHaveBeenCalledWith(
			[
				"Review complete: 0 final findings.",
				"Complete reviewer coverage.",
				verdict,
				...(outsideScope ? [outsideScope] : []),
				`Report: ${summaryPath}`,
			].join("\n"),
		)
	})

	it("reads --context inputs before target resolution resets their directory", async () => {
		const root = sandbox()
		const contextDir = join(root, ".kimchi", "review-context")
		const input = join(contextDir, "intent.md")
		mkdirSync(contextDir, { recursive: true })
		writeFileSync(input, "Done when the original selected input survives cleanup.")
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		const { api } = createExtensionApi()
		vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
		const deps = dependencies(root, join(root, "report.json"))
		deps.resolveTarget = vi.fn(async () => {
			rmSync(input)
			return {
				scope: {
					kind: "working-tree",
					refs: { head: "working-tree", resolvedBase: "HEAD" },
					checkoutPath: root,
					contextDir,
					files: { changed: 1 },
					pinned: { baseSha: "a", headSha: "b" },
				},
				cleanup: async () => {},
			} as never
		})

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --context .kimchi/review-context/intent.md --lens spec", ctx, api, {
				dependencies: deps,
			}),
		)

		expect(deps.runPanel).toHaveBeenCalledOnce()
		expect(readFileSync(input, "utf8")).toContain("Done when the original selected input survives cleanup.")
	})

	it("executes a trusted plain-headless local review in scoped auto mode without install consent", async () => {
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		ctx.isProjectTrusted = vi.fn(() => true)
		const { api } = createExtensionApi()
		vi.spyOn(console, "log").mockImplementation(() => {})
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const deps = dependencies(root, join(root, "report.json"))

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(error).toHaveBeenCalledExactlyOnceWith(
			'Review runs in "auto" mode (no mode was set; execution was granted for this change).',
		)
		expect(deps.runPanel).toHaveBeenCalledWith(
			expect.objectContaining({ execute: true, permissionMode: "auto", allowInstall: false }),
		)
		const [run] = readdirSync(join(root, ".kimchi", "review-output", "runs"))
		const trust = JSON.parse(
			readFileSync(join(root, ".kimchi", "review-output", "runs", run ?? "", "state", "trust.json"), "utf8"),
		)
		expect(trust).toMatchObject({ basis: "trusted-local", execution: "execute", installAllowed: false })
	})

	it.each([
		"auto",
		"default",
	] as const)("does not grant dependency installation for an explicitly chosen %s mode without --allow-install", async (mode) => {
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		ctx.isProjectTrusted = vi.fn(() => true)
		setPermissionMode(ctx.sessionManager.getSessionId(), { mode, initiatedBy: "user", source: "runtime" }, true)
		const { api } = createExtensionApi()
		vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
		const deps = dependencies(root, join(root, "report.json"))

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(deps.runPanel).toHaveBeenCalledWith(expect.objectContaining({ execute: true, allowInstall: false }))
		const [run] = readdirSync(join(root, ".kimchi", "review-output", "runs"))
		const trust = JSON.parse(
			readFileSync(join(root, ".kimchi", "review-output", "runs", run ?? "", "state", "trust.json"), "utf8"),
		)
		expect(trust).toMatchObject({ execution: "execute", installAllowed: false })
	})

	it("grants dependency installation for an explicitly chosen yolo mode without --allow-install", async () => {
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		ctx.isProjectTrusted = vi.fn(() => true)
		setPermissionMode(ctx.sessionManager.getSessionId(), { mode: "yolo", initiatedBy: "user", source: "runtime" }, true)
		const { api } = createExtensionApi()
		vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
		const deps = dependencies(root, join(root, "report.json"))

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(deps.runPanel).toHaveBeenCalledWith(expect.objectContaining({ execute: true, allowInstall: true }))
		const [run] = readdirSync(join(root, ".kimchi", "review-output", "runs"))
		const trust = JSON.parse(
			readFileSync(join(root, ".kimchi", "review-output", "runs", run ?? "", "state", "trust.json"), "utf8"),
		)
		expect(trust).toMatchObject({ execution: "execute", installAllowed: true })
	})

	it("grants dependency installation with --allow-install when execution is already granted", async () => {
		populateCliArgs(["--allow-install"])
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		ctx.isProjectTrusted = vi.fn(() => true)
		const { api } = createExtensionApi()
		vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
		const deps = dependencies(root, join(root, "report.json"))

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(deps.runPanel).toHaveBeenCalledWith(expect.objectContaining({ execute: true, allowInstall: true }))
		const [run] = readdirSync(join(root, ".kimchi", "review-output", "runs"))
		const trust = JSON.parse(
			readFileSync(join(root, ".kimchi", "review-output", "runs", run ?? "", "state", "trust.json"), "utf8"),
		)
		expect(trust).toMatchObject({ execution: "execute", installAllowed: true })
	})

	it("announces that --allow-install has no effect on a static decision", async () => {
		populateCliArgs(["--allow-install"])
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		ctx.isProjectTrusted = vi.fn(() => false)
		const { api } = createExtensionApi()
		vi.spyOn(console, "log").mockImplementation(() => {})
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const deps = dependencies(root, join(root, "report.json"))

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(error).toHaveBeenCalledWith("--allow-install was ignored because this is a static review.")
		expect(deps.runPanel).toHaveBeenCalledWith(expect.objectContaining({ execute: false, allowInstall: false }))
	})

	it("executes a plain headless review with --trust-change", async () => {
		populateCliArgs(["--trust-change"])
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		ctx.isProjectTrusted = vi.fn(() => false)
		const { api } = createExtensionApi()
		vi.spyOn(console, "log").mockImplementation(() => {})
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const deps = dependencies(root, join(root, "report.json"))

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(deps.runPanel).toHaveBeenCalledWith(
			expect.objectContaining({ execute: true, permissionMode: "auto", allowInstall: false }),
		)
		expect(error).toHaveBeenCalledExactlyOnceWith(
			'Review runs in "auto" mode (no mode was set; execution was granted for this change).',
		)
		const [run] = readdirSync(join(root, ".kimchi", "review-output", "runs"))
		const trust = JSON.parse(
			readFileSync(join(root, ".kimchi", "review-output", "runs", run ?? "", "state", "trust.json"), "utf8"),
		)
		expect(trust).toMatchObject({ invocation: "plain-headless", basis: "trust-change", execution: "execute" })
	})

	it("fails before reviewers start when only yolo can execute implicitly", async () => {
		await seedOrgPolicy({ plan: false, default: false, auto: false, yolo: true })
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		ctx.isProjectTrusted = vi.fn(() => true)
		const { api } = createExtensionApi()
		vi.spyOn(console, "log").mockImplementation(() => {})
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const deps = dependencies(root, join(root, "report.json"))

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(process.exitCode).toBe(1)
		expect(error).toHaveBeenCalledWith(expect.stringContaining("Review error [permission_mode_required]:"))
		expect(error).toHaveBeenCalledWith(expect.stringContaining("Pass --yolo explicitly"))
		expect(deps.runPanel).not.toHaveBeenCalled()
	})

	it("falls back to a static review when policy allows no executing mode", async () => {
		await seedOrgPolicy({ plan: true, default: false, auto: false, yolo: false })
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		ctx.isProjectTrusted = vi.fn(() => true)
		const { api } = createExtensionApi()
		vi.spyOn(console, "log").mockImplementation(() => {})
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const deps = dependencies(root, join(root, "report.json"))

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(error).toHaveBeenCalledExactlyOnceWith(
			"Static review: organization policy allows no executing permission mode, so no repository code will be run.",
		)
		expect(deps.runPanel).toHaveBeenCalledWith(expect.objectContaining({ execute: false, allowInstall: false }))
	})

	it("rejects local targets when local reviews are disabled", async () => {
		const root = sandbox()
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		const { api } = createExtensionApi()
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const deps = dependencies(root, join(root, "report.json"))

		await withPrintGate({ print: true }, () =>
			runReviewCommand("working-tree", ctx, api, { allowLocal: false, dependencies: deps }),
		)

		expect(process.exitCode).toBe(1)
		expect(error).toHaveBeenCalledWith(
			"Review error [invalid_arguments]: Local /review targets require experimental mode or --review print mode; use --manifest or wrap-up.",
		)
		expect(deps.resolveTarget).not.toHaveBeenCalled()
		expect(deps.runPanel).not.toHaveBeenCalled()
	})
})

describe("manifest review print mode", () => {
	async function runManifestReview(
		options: {
			allowInstall?: boolean
			plan?: boolean
			wrapUp?: boolean
			restoredAllowInstall?: boolean
			persistedPhase?: "setup" | "verify" | "report"
			customLenses?: CustomReviewLensDefinition[]
			projectCustomLenses?: CustomReviewLensDefinition[]
			invalidCustomLenses?: CustomReviewLensConfigError[]
			lensSelection?: string
		} = {},
	) {
		const root = sandbox()
		const contextDir = join(root, "context")
		const outputDir = join(root, "output")
		const hasCustomConfig =
			options.customLenses !== undefined ||
			options.projectCustomLenses !== undefined ||
			options.invalidCustomLenses !== undefined
		const checkoutPath = options.customLenses === undefined ? root : join(root, "review-checkout")
		for (const directory of [contextDir, outputDir, checkoutPath]) mkdirSync(directory, { recursive: true })
		const manifest: ReviewManifest = {
			schema_version: "review-manifest/v1",
			base_sha: "a".repeat(40),
			head_sha: "b".repeat(40),
			checkout_path: checkoutPath,
			context_dir: contextDir,
			output_dir: outputDir,
			deadline: new Date(Date.now() + 60_000).toISOString(),
		}
		const manifestPath = join(contextDir, "manifest.json")
		writeFileSync(manifestPath, JSON.stringify(manifest))
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		ctx.mode = "print"
		if (options.projectCustomLenses) ctx.isProjectTrusted = vi.fn(() => true)
		Object.assign(ctx.sessionManager, { appendMessage: vi.fn() })
		if (options.plan) {
			setPermissionMode(
				ctx.sessionManager.getSessionId(),
				{ mode: "plan", initiatedBy: "user", source: "runtime" },
				true,
			)
		}
		const { api } = createExtensionApi()
		for (const name of ["submit_finding", "submit_summary", "submit_reply"]) {
			api.registerTool({
				name,
				label: name,
				description: name,
				parameters: { type: "object", properties: {}, additionalProperties: false },
				execute: async () => ({ content: [], details: {} }),
			})
		}
		const output: string[] = []
		vi.spyOn(process.stdout, "write").mockImplementation(((
			chunk: string | Uint8Array,
			encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
			callback?: (error?: Error | null) => void,
		) => {
			output.push(String(chunk))
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback
			done?.()
			return true
		}) as typeof process.stdout.write)
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const summaryPath = join(outputDir, "summary", "final.json")
		const customLenses = options.customLenses ?? []
		const stateLensIds = customLenses.length ? customLenses.map((lens) => lens.id) : ["spec"]
		const selection = resolveReviewPanel({ lenses: stateLensIds, customLenses })
		const state = createInitialPanelState(
			manifestTarget(manifest),
			selection,
			{ lenses: stateLensIds, all: false, customLenses },
			outputDir,
		)
		state.allowInstall = options.restoredAllowInstall === true
		for (const lens of state.lenses) {
			lens.status = "submitted"
			if (options.persistedPhase && options.persistedPhase !== "setup") lens.candidateIds = ["spec-1", "spec-2"]
		}
		state.coverage = coverageFor(state, [])
		const result: ReviewPanelResult = {
			state,
			progress: progressFor(state, "complete"),
			findings: [],
			findingsPath: join(outputDir, "findings", "final.jsonl"),
			summaryPath,
			summary: reviewSummaryFixture(),
		}
		const runPanel = vi.fn(async (_options: RunReviewPanelOptions) => result)
		const wrapUp = vi.fn(async (wrapOptions: WrapUpReviewPanelOptions) => {
			if (options.persistedPhase) {
				const orchestration: ReviewOrchestrationProgress = {
					phase:
						options.persistedPhase === "report"
							? "finalizing"
							: options.persistedPhase === "verify"
								? "reconciling"
								: "setup",
					fallback: false,
					followUps:
						options.persistedPhase === "setup"
							? []
							: [
									{ id: "follow-up-1", status: "submitted", candidateCount: 2 },
									{ id: "follow-up-2", status: "cancelled", candidateCount: 0 },
								],
				}
				wrapOptions.onRestore?.({
					progress: progressFor(state, options.persistedPhase === "setup" ? "setup" : "reconciling"),
					orchestration,
				})
				if (options.persistedPhase === "verify") {
					wrapOptions.onOrchestrationProgress?.({ ...orchestration, phase: "finalizing" })
				}
			}
			return result
		})
		const deps = dependencies(root, summaryPath)
		if (hasCustomConfig) {
			deps.resolvePanel = resolveReviewPanel
			deps.loadConfig = vi.fn((loadOptions?: { includeProject?: boolean }) => ({
				review: customReviewLensConfigFixture(
					[...customLenses, ...(loadOptions?.includeProject === false ? [] : (options.projectCustomLenses ?? []))],
					options.invalidCustomLenses,
				),
			})) as unknown as ReviewCommandDependencies["loadConfig"]
		}
		deps.runPanel = runPanel
		deps.wrapUp = wrapUp
		deps.prepareManifest = vi.fn(async (input: ReviewManifest) => ({
			manifest: input,
			target: manifestTarget(input),
			deadlineMs: Date.parse(input.deadline),
		}))
		populateCliArgs([
			"--review",
			"--mode",
			"json",
			"--review-context-dir",
			contextDir,
			"--review-output-dir",
			outputDir,
			...(options.allowInstall ? ["--allow-install"] : []),
		])

		const configuredIds =
			options.lensSelection ??
			[...customLenses.map((lens) => lens.id), ...(options.invalidCustomLenses ?? []).map((lens) => lens.id)].join(",")
		const command = options.wrapUp
			? "wrap-up"
			: `--manifest ${manifestPath}${configuredIds ? ` --lens ${configuredIds}` : ""}`
		await withPrintGate({ print: true }, () =>
			runReviewCommand(command, ctx, api, {
				dependencies: deps,
				resumed: options.wrapUp === true,
			}),
		)

		const trustPath = join(outputDir, "state", "trust.json")
		const trust = !options.wrapUp && existsSync(trustPath) ? JSON.parse(readFileSync(trustPath, "utf8")) : undefined
		const events = output
			.join("")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { type: string })
		const progress = events.filter((event): event is ReviewProgressEvent => event.type === "review_progress")
		return { runPanel, wrapUp, result, trust, error, events, progress, loadConfig: deps.loadConfig }
	}

	function expectMonotonicProgress(progress: ReviewProgressEvent[]): void {
		const phases = ["setup", "review", "verify", "report", "done"]
		for (const [index, event] of progress.entries()) {
			const previous = progress[index - 1]
			if (!previous) continue
			expect(phases.indexOf(event.phase)).toBeGreaterThanOrEqual(phases.indexOf(previous.phase))
			expect(event.verify.done).toBeGreaterThanOrEqual(previous.verify.done)
			for (const [lensIndex, lens] of event.lenses.entries()) {
				expect(lens.candidates).toBeGreaterThanOrEqual(previous.lenses[lensIndex]?.candidates ?? 0)
			}
		}
	}

	it.each([
		"verify",
		"report",
	] as const)("starts wrap-up on persisted $persistedPhase progress without resetting", async (persistedPhase) => {
		const { progress } = await runManifestReview({ wrapUp: true, persistedPhase })

		expect(progress[0]).toMatchObject({
			phase: persistedPhase,
			lenses: [{ id: "spec", status: "submitted", candidates: 2 }],
			verify: { queued: 0, running: 0, done: 2 },
		})
		expect(progress.some((event) => event.phase === "setup")).toBe(false)
		expect(progress.at(-1)?.phase).toBe("done")
		expectMonotonicProgress(progress)
	})

	it("starts wrap-up at setup when no persisted progress can be restored", async () => {
		const { progress } = await runManifestReview({ wrapUp: true })

		expect(progress[0]?.phase).toBe("setup")
		expectMonotonicProgress(progress)
	})

	it("keeps a fresh manifest review on the ordinary setup-first lifecycle", async () => {
		const { progress } = await runManifestReview()

		expect(progress[0]?.phase).toBe("setup")
		expect(progress.at(-1)?.phase).toBe("done")
		expectMonotonicProgress(progress)
	})

	it("loads named global custom lenses through the manifest command", async () => {
		const custom = customReviewLensFixture("manifest-lens", "Manifest Lens", "Check the manifest command path.")
		const { runPanel, loadConfig } = await runManifestReview({ customLenses: [custom] })

		expect(loadConfig).toHaveBeenCalledWith(expect.objectContaining({ includeProject: false }))
		expect(runPanel).toHaveBeenCalledWith(expect.objectContaining({ customLenses: [custom] }))
		const panelInput = runPanel.mock.calls[0]?.[0]
		if (!panelInput) throw new Error("Expected the manifest command to invoke the panel")
		expect(panelInput.target.scope.checkoutPath).toContain("review-checkout")
	})

	it("rejects an invalid configured lens through the manifest command", async () => {
		const invalid = {
			id: "broken",
			source: "global" as const,
			error: 'review.lenses["broken"] focus must contain 1-1000 characters after trimming.',
		}
		const { runPanel, error } = await runManifestReview({ invalidCustomLenses: [invalid] })

		expect(process.exitCode).toBe(1)
		expect(error).toHaveBeenCalledWith(`Review error [invalid_arguments]: ${invalid.error} Source: global config.`)
		expect(runPanel).not.toHaveBeenCalled()
	})

	it("reports a selected overlong config key instead of calling it unknown", async () => {
		const id = "a".repeat(33)
		const invalid = {
			id,
			source: "global" as const,
			error: `review.lenses[${JSON.stringify(id)}] key must start with a lowercase letter and contain only lowercase letters, digits, and "-", with 1-32 characters.`,
		}
		const { runPanel, error } = await runManifestReview({ invalidCustomLenses: [invalid] })

		expect(process.exitCode).toBe(1)
		expect(error).toHaveBeenCalledExactlyOnceWith(
			`Review error [invalid_arguments]: ${invalid.error} Source: global config.`,
		)
		expect(error).not.toHaveBeenCalledWith(expect.stringContaining("Unknown review lens"))
		expect(runPanel).not.toHaveBeenCalled()
	})

	it("runs a built-in and warns once when a config entry reuses its ID", async () => {
		const invalid = {
			id: "spec",
			source: "global" as const,
			error: 'review.lenses["spec"] uses a reserved built-in review lens ID.',
		}
		const { runPanel, error, events } = await runManifestReview({
			invalidCustomLenses: [invalid],
			lensSelection: "spec",
		})

		expect(runPanel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ lenses: ["spec"] }))
		expect(error).toHaveBeenCalledExactlyOnceWith(`Invalid review lens config: ${invalid.error} Source: global config.`)
		expect(events.length).toBeGreaterThan(0)
		expect(events.every((event) => typeof event.type === "string")).toBe(true)
	})

	it("warns once for an invalid entry that was not selected and keeps JSON output valid", async () => {
		const invalid = {
			id: "broken",
			source: "global" as const,
			error: 'review.lenses["broken"] has unknown field "extra".',
		}
		const { runPanel, error, events } = await runManifestReview({
			invalidCustomLenses: [invalid],
			lensSelection: "spec",
		})

		expect(runPanel).toHaveBeenCalledOnce()
		expect(error).toHaveBeenCalledExactlyOnceWith(`Invalid review lens config: ${invalid.error} Source: global config.`)
		expect(events.length).toBeGreaterThan(0)
		expect(events.every((event) => typeof event.type === "string")).toBe(true)
	})

	it("keeps the unknown-lens error unchanged for a truly unknown ID", async () => {
		const { runPanel, error } = await runManifestReview({ customLenses: [], lensSelection: "missing" })

		expect(process.exitCode).toBe(1)
		expect(error).toHaveBeenCalledExactlyOnceWith(
			'Review error [invalid_arguments]: Unknown review lens "missing". Available lenses: spec, standards, operational, adversarial, security. Use --all to run every built-in lens.',
		)
		expect(runPanel).not.toHaveBeenCalled()
	})

	it("ignores project-config lenses in manifest mode even when trusted", async () => {
		const project = customReviewLensFixture(
			"project-only",
			"Project Only",
			"Project instructions must not reach the reviewer.",
			"project",
		)
		const { runPanel, error, loadConfig } = await runManifestReview({
			projectCustomLenses: [project],
			lensSelection: project.id,
		})

		expect(loadConfig).toHaveBeenCalledWith(expect.objectContaining({ includeProject: false }))
		expect(error).toHaveBeenCalledWith(expect.stringContaining(`Unknown review lens "${project.id}"`))
		expect(runPanel).not.toHaveBeenCalled()
	})

	it("resumes persisted custom definitions without rereading changed config", async () => {
		const stored = customReviewLensFixture(
			"stored-lens",
			"Stored Lens",
			"The originally validated focus remains authoritative.",
			"project",
		)
		const { wrapUp, loadConfig, result } = await runManifestReview({ wrapUp: true, customLenses: [stored] })

		expect(wrapUp).toHaveBeenCalledOnce()
		expect(loadConfig).not.toHaveBeenCalled()
		expect(result.state.panel.customLenses).toEqual([stored])
		expect(result.state.lenses[0]).toMatchObject({ id: stored.id, name: stored.name, source: "project" })
	})

	it.each([
		{ allowInstall: true, expected: true },
		{ allowInstall: false, expected: false },
	])("forwards install consent to an executing manifest review: $allowInstall", async ({ allowInstall, expected }) => {
		const { runPanel, trust } = await runManifestReview({ allowInstall })

		expect(runPanel).toHaveBeenCalledWith(expect.objectContaining({ execute: true, allowInstall: expected }))
		expect(trust).toMatchObject({ invocation: "manifest", execution: "execute", installAllowed: expected })
	})

	it("ignores --allow-install for a manifest review in plan mode", async () => {
		const { runPanel, trust, error } = await runManifestReview({ allowInstall: true, plan: true })

		expect(runPanel).toHaveBeenCalledWith(expect.objectContaining({ execute: false, allowInstall: false }))
		expect(trust).toMatchObject({ invocation: "manifest", execution: "static", basis: "plan", installAllowed: false })
		expect(error).toHaveBeenCalledWith("--allow-install was ignored because this is a static review.")
	})

	const wrapUpInstallNotice = "--allow-install was ignored: install consent is fixed when the review panel starts."

	it.each([
		{ plan: false, restored: "executing" },
		{ plan: true, restored: "static" },
	])("keeps restored $restored install consent false and explains an ignored wrap-up flag", async ({ plan }) => {
		const { wrapUp, result, error } = await runManifestReview({
			allowInstall: true,
			plan,
			wrapUp: true,
			restoredAllowInstall: false,
		})

		expect(wrapUp).toHaveBeenCalledWith(expect.objectContaining({ execute: !plan }))
		expect(wrapUp.mock.calls[0]?.[0]).not.toHaveProperty("allowInstall")
		expect(result.state.allowInstall).toBe(false)
		expect(error).toHaveBeenCalledExactlyOnceWith(wrapUpInstallNotice)
	})

	it("keeps restored install consent true without a wrap-up notice", async () => {
		const { wrapUp, result, error } = await runManifestReview({
			allowInstall: true,
			wrapUp: true,
			restoredAllowInstall: true,
		})

		expect(wrapUp).toHaveBeenCalledWith(expect.objectContaining({ execute: true }))
		expect(wrapUp.mock.calls[0]?.[0]).not.toHaveProperty("allowInstall")
		expect(result.state.allowInstall).toBe(true)
		expect(error).not.toHaveBeenCalledWith(wrapUpInstallNotice)
	})

	it("emits no wrap-up install-consent notice without the flag", async () => {
		const { wrapUp, result, error } = await runManifestReview({ wrapUp: true, restoredAllowInstall: false })

		expect(wrapUp).toHaveBeenCalledWith(expect.objectContaining({ execute: true }))
		expect(wrapUp.mock.calls[0]?.[0]).not.toHaveProperty("allowInstall")
		expect(result.state.allowInstall).toBe(false)
		expect(error).not.toHaveBeenCalledWith(wrapUpInstallNotice)
	})

	it("rejects mismatched manifest directories before preparation can write", async () => {
		const root = sandbox()
		const cliContext = join(root, "cli-context")
		const manifestContext = join(root, "manifest-context")
		const output = join(root, "output")
		for (const directory of [cliContext, manifestContext, output]) mkdirSync(directory, { recursive: true })
		const manifest: ReviewManifest = {
			schema_version: "review-manifest/v1",
			base_sha: "a".repeat(40),
			head_sha: "b".repeat(40),
			checkout_path: root,
			context_dir: manifestContext,
			output_dir: output,
			deadline: new Date(Date.now() + 60_000).toISOString(),
		}
		const manifestPath = join(cliContext, "manifest.json")
		writeFileSync(manifestPath, JSON.stringify(manifest))
		const ctx = createCommandContext()
		ctx.cwd = root
		ctx.hasUI = false
		Object.assign(ctx.sessionManager, { appendMessage: vi.fn() })
		const { api } = createExtensionApi()
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		populateCliArgs(["--review", "--mode", "json", "--review-context-dir", cliContext, "--review-output-dir", output])
		const prepareManifest = vi.fn(async (input: ReviewManifest) => {
			writeFileSync(join(manifestContext, "diff.patch"), "unexpected write")
			return {
				manifest: input,
				target: manifestTarget(input),
				deadlineMs: Date.parse(input.deadline),
			}
		})

		await withPrintGate({ print: true }, () =>
			runReviewCommand(`--manifest ${manifestPath}`, ctx, api, { dependencies: { prepareManifest } }),
		)

		expect(error).toHaveBeenCalledWith(expect.stringContaining("Review error [manifest_directory_mismatch]:"))
		expect(prepareManifest).not.toHaveBeenCalled()
		expect(existsSync(join(manifestContext, "diff.patch"))).toBe(false)
	})
})

describe("local review command trust notices", () => {
	it("emits the plan notice before the panel and labels the result static", async () => {
		const root = sandbox()
		const summaryPath = join(root, "report.json")
		const ctx = createCommandContext()
		ctx.cwd = root
		const { api, sendMessage } = createExtensionApi()
		setPermissionMode(ctx.sessionManager.getSessionId(), { mode: "plan", initiatedBy: "user", source: "runtime" }, true)
		const events: string[] = []
		const message =
			"Plan mode is on, so this is a static review: reviewers read the code but won't run builds, tests or reproductions. Leave plan mode to run them."
		vi.mocked(ctx.ui.notify).mockImplementation((notice) => {
			if (notice === message) events.push("notice")
		})
		const runPanel = vi.fn(async () => {
			events.push("panel")
			return {
				progress: { coverage: { status: "complete", unfinished_lenses: [] } },
				findings: [],
				summaryPath,
				summary: reviewSummaryFixture(),
			}
		})
		const deps = dependencies(root, summaryPath, runPanel)

		await withPrintGate({ print: false }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(events).toEqual(["notice", "panel"])
		expect(ctx.ui.notify).toHaveBeenCalledWith(message, "warning")
		expect(deps.runPanel).toHaveBeenCalledWith(expect.objectContaining({ execute: false }))
		expect(String(sendMessage.mock.calls.at(-1)?.[0].content)).toContain("Static review: no repository code was run.")
	})

	it("announces when execution and install flags are ignored for an explicit plan", async () => {
		populateCliArgs(["--trust-change", "--allow-install"])
		const root = sandbox()
		const summaryPath = join(root, "report.json")
		const ctx = createCommandContext()
		ctx.cwd = root
		const { api } = createExtensionApi()
		setPermissionMode(ctx.sessionManager.getSessionId(), { mode: "plan", initiatedBy: "user", source: "runtime" }, true)
		const deps = dependencies(root, summaryPath)

		await withPrintGate({ print: false }, () =>
			runReviewCommand("working-tree --lens spec", ctx, api, { dependencies: deps }),
		)

		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"--trust-change was ignored because plan mode was explicitly requested.",
			"info",
		)
		expect(ctx.ui.notify).toHaveBeenCalledWith("--allow-install was ignored because this is a static review.", "info")
		expect(deps.runPanel).toHaveBeenCalledWith(expect.objectContaining({ execute: false, allowInstall: false }))
	})
})
