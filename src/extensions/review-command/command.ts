import { join } from "node:path"
import type { ExtensionAPI, ExtensionCommandContext, SessionManager } from "@earendil-works/pi-coding-agent"
import { truncateToWidth } from "@earendil-works/pi-tui"
import { parse as parseShell } from "shell-quote"
import { getParsedCliArgs } from "../../cli-args.js"
import { loadConfig } from "../../config.js"
import { withCleanupError } from "../../shared/cleanup-error.js"
import { logTuiNotice } from "../../tui-console.js"
import { isPrintModeEnabled } from "../print-mode.js"
import { customReviewLensConfigErrorMessage, customReviewLensSourceLabel } from "../review-panel/custom-lenses.js"
import {
	isBuiltInReviewLensId,
	type ResolvedReviewPanel,
	type ReviewOrchestrationProgress,
	type ReviewPanelProgress,
	type ReviewPanelRestoredProgress,
	type ReviewPanelResult,
	resolveReviewPanel,
	runReviewPanel,
	withConfiguredReviewLenses,
	wrapUpReviewPanel,
} from "../review-panel/index.js"
import { reviewLensDisplayName } from "../review-panel/lenses.js"
import { writeReviewJson } from "../review-panel/output.js"
import { recoverReviewWorktrees } from "../review-runner/index.js"
import { resolveReviewDirectories, reviewOwnedDirectories } from "../review-submit/paths.js"
import { materializeLocalIntentContext, readLocalIntentContext } from "../review-targets/change-context.js"
import {
	type BareReviewRequest,
	cleanupStaleReviewSnapshots,
	type ExplicitReviewRequest,
	getReviewTargetChoices,
	type ParsedReviewRequest,
	parseReviewTargetArgs,
	type ResolvedReviewTarget,
	type ReviewBaseSuggestion,
	type ReviewBranchRevisionChoice,
	type ReviewTargetInteractions,
	resolveReviewTarget,
} from "../review-targets/index.js"
import { friendlyRef, sanitizeReviewDisplayText } from "../review-targets/provider-url.js"
import { ReviewTargetError } from "../review-targets/types.js"
import {
	acquireReviewOperation,
	cancelActiveReview,
	type ReviewOperation,
	registerPendingReview,
} from "./active-runs.js"
import { headlessEnvironmentGaps } from "./environment-gaps.js"
import {
	loadPreparedReviewManifest,
	prepareReviewManifestTarget,
	REVIEW_MANIFEST_FILENAME,
	type ReviewManifest,
	readReviewManifest,
} from "./manifest.js"
import { reviewPermissionModeRequest, selectExecutingReviewPermissionMode } from "./permission-mode.js"
import type { ReviewProgressModel } from "./progress-events.js"
import {
	mountReviewProgressComponent,
	showReviewStartupIndicator,
	stopReviewProgressAnimation,
	withReviewStartupHidden,
} from "./progress-widget.js"
import {
	REVIEW_RESULT_CUSTOM_TYPE,
	type ReviewResultInput,
	renderReviewResult,
	reviewResultDetails,
} from "./result-message.js"
import { createLocalReviewRunDirectory } from "./run-directory.js"
import {
	configureReviewPrintStream,
	emitReviewAgentSettled,
	emitReviewChildUsage,
	emitReviewSystemMessage,
	flushReviewPrintEvents,
	type ReviewPrintTermination,
	startReviewPrintTermination,
	updateReviewPrintProgress,
} from "./stream.js"
import {
	announceReviewNotice,
	announceReviewTrust,
	isPlanReview,
	type ResolvedReviewTrust,
	resolveReviewTrust,
} from "./trust.js"

const STALE_REVIEW_AGE_MS = 24 * 60 * 60 * 1000

export interface ReviewCommandDependencies {
	parseTarget: typeof parseReviewTargetArgs
	resolveTarget: typeof resolveReviewTarget
	choices: typeof getReviewTargetChoices
	resolvePanel: typeof resolveReviewPanel
	runPanel: typeof runReviewPanel
	wrapUp: typeof wrapUpReviewPanel
	cleanSnapshots: typeof cleanupStaleReviewSnapshots
	recoverWorktrees: typeof recoverReviewWorktrees
	readManifest: typeof readReviewManifest
	prepareManifest: typeof prepareReviewManifestTarget
	loadConfig: typeof loadConfig
}

const dependencies: ReviewCommandDependencies = {
	parseTarget: parseReviewTargetArgs,
	resolveTarget: resolveReviewTarget,
	choices: getReviewTargetChoices,
	resolvePanel: resolveReviewPanel,
	runPanel: runReviewPanel,
	wrapUp: wrapUpReviewPanel,
	cleanSnapshots: cleanupStaleReviewSnapshots,
	recoverWorktrees: recoverReviewWorktrees,
	readManifest: readReviewManifest,
	prepareManifest: prepareReviewManifestTarget,
	loadConfig,
}

function invalid(message: string): ReviewTargetError {
	return new ReviewTargetError("invalid_arguments", message)
}

function hydrateConfiguredLenses<T extends ParsedReviewRequest>(
	request: T,
	ctx: ExtensionCommandContext,
	deps: ReviewCommandDependencies,
	includeProject: boolean,
): T {
	const config = deps.loadConfig({ cwd: ctx.cwd, includeProject })
	const selected = new Set(request.panel?.lenses ?? [])
	for (const [id, entry] of Object.entries(config.review?.lenses ?? {})) {
		if (entry.ok || (selected.has(id) && !isBuiltInReviewLensId(id))) continue
		surfaceNotice(ctx, `Invalid review lens config: ${customReviewLensConfigErrorMessage(entry)}`, true)
	}
	if (!request.panel?.lenses.some((id) => !isBuiltInReviewLensId(id))) return request
	return { ...request, panel: withConfiguredReviewLenses(request.panel, config.review) }
}

function reviewerSelectionDescription(lens: ResolvedReviewPanel["lenses"][number]): string {
	return [...lens.reasons, ...(lens.source === undefined ? [] : [customReviewLensSourceLabel(lens.source)])].join("; ")
}

function tokenize(args: string): string[] {
	try {
		const parsed = parseShell(args, {})
		if (!parsed.every((token) => typeof token === "string")) {
			throw invalid("Review operators and substitutions are not supported; quote literal ref and path arguments.")
		}
		return parsed as string[]
	} catch (error) {
		if (error instanceof ReviewTargetError) throw error
		throw invalid(`Could not parse /review arguments: ${error instanceof Error ? error.message : String(error)}`)
	}
}

function printReviewError(error: unknown): void {
	const code =
		error instanceof ReviewTargetError
			? error.code
			: typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
				? error.code
				: "review_error"
	const message = sanitizeReviewDisplayText(
		(error instanceof Error ? error.message : String(error)).replace(/\r?\n/g, " "),
	)
	console.error(`Review error [${code}]: ${message}`)
}

function reviewCliEnabled(): boolean {
	return getParsedCliArgs().options.review === true
}

function jsonPrintEnabled(): boolean {
	return isPrintModeEnabled() && getParsedCliArgs().options.mode === "json"
}

function cliDirectories(ctx: ExtensionCommandContext) {
	const options = getParsedCliArgs().options
	return resolveReviewDirectories(ctx.cwd, {
		...(typeof options["review-context-dir"] === "string" ? { contextDir: options["review-context-dir"] } : {}),
		...(typeof options["review-output-dir"] === "string" ? { outputDir: options["review-output-dir"] } : {}),
	})
}

interface Reporter {
	scope: (target: ResolvedReviewTarget, runDirectory?: string, restored?: ReviewPanelRestoredProgress) => void
	selection: (selection: ResolvedReviewPanel) => void
	progress: (progress: ReviewPanelProgress) => void
	orchestration: (progress: ReviewOrchestrationProgress) => void
	result: (result: ReviewResultInput) => void
	error: (error: unknown) => void
}

function notify(ctx: ExtensionCommandContext, message: string, severity: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(message, severity)
}

const REVIEW_WIDGET_OPTIONS = { placement: "aboveEditor" } as const

function clearReviewWidget(ctx: ExtensionCommandContext): void {
	stopReviewProgressAnimation(ctx)
	if (ctx.hasUI && ctx.mode === "tui") ctx.ui.setWidget("review-panel", undefined, REVIEW_WIDGET_OPTIONS)
}

// Preserve the existing ACP string-array widget and notification sequence.
function nonTuiWidgetLine(value: string): string {
	return truncateToWidth(value, 52, "…")
}

function reviewResultSummary(
	result: Pick<ReviewPanelResult, "progress" | "findings" | "summaryPath" | "summary">,
	execution: ResolvedReviewTrust["execution"] = "execute",
): string[] {
	const coverage = result.progress.coverage
	const summaryLines = result.summary.body.split(/\r?\n/)
	const unfinished = coverage.unfinished_lenses.map((id) => {
		const lens = result.progress.lenses.find((candidate) => candidate.id === id)
		return lens ? reviewLensDisplayName(lens, result.progress.lenses) : id
	})
	return [
		`Review ${coverage.status}: ${result.findings.length} final finding${result.findings.length === 1 ? "" : "s"}.`,
		...(execution === "static" ? ["Static review: no repository code was run."] : []),
		unfinished.length
			? `Reviewer coverage deferred; unfinished reviewers: ${unfinished.join(", ")}.`
			: "Complete reviewer coverage.",
		...summaryLines.filter((line) => line.startsWith("Verdict: ")),
		...summaryLines.filter((line) => line.startsWith("Outside stated scope: ")),
	]
}

interface ReviewProgressTracker {
	model(): ReviewProgressModel | undefined
	scope(target: ResolvedReviewTarget, restored?: ReviewPanelRestoredProgress): void
	selection(selection: ResolvedReviewPanel): void
	progress(progress: ReviewPanelProgress): void
	orchestration(progress: ReviewOrchestrationProgress): void
	complete(result: ReviewResultInput): void
}

function reviewProgressTracker(): ReviewProgressTracker {
	let model: ReviewProgressModel | undefined
	const changed = () => {
		if (model) updateReviewPrintProgress(model)
	}
	const update = (change: Partial<ReviewProgressModel>) => {
		if (!model) return
		model = { ...model, ...change }
		changed()
	}
	return {
		model: () => model,
		scope(target, restored) {
			model = { target, ...restored }
			changed()
		},
		selection(selection) {
			update({ selection })
		},
		progress(progress) {
			update({ progress })
		},
		orchestration(orchestration) {
			update({ orchestration })
		},
		complete(result) {
			if (!model) return
			model = {
				...model,
				progress: result.progress,
				orchestration: {
					phase: "complete",
					followUps: model.orchestration?.followUps ?? [],
					fallback: model.orchestration?.fallback ?? false,
				},
			}
			changed()
		},
	}
}

function nonTuiReporter(
	ctx: ExtensionCommandContext,
	visible: boolean,
	execution: ResolvedReviewTrust["execution"] = "execute",
	tracker: ReviewProgressTracker,
): Reporter {
	let scopeLines: string[] = []
	let selectionLines: string[] = []
	let progressLines: string[] = []
	const paint = (resultLines: string[] = []) => {
		if (!visible) return
		ctx.ui.setWidget(
			"review-panel",
			[...scopeLines, ...selectionLines, ...progressLines, ...resultLines].map(nonTuiWidgetLine),
			REVIEW_WIDGET_OPTIONS,
		)
	}
	return {
		scope(target, runDirectory, restored) {
			tracker.scope(target, restored)
			if (!visible) return
			const scope = target.scope
			scopeLines = [`Review ${scope.kind}; ${scope.files.changed} changed files`]
			notify(
				ctx,
				[
					"Review scope pinned:",
					`${scope.pinned.baseSha}..${scope.pinned.headSha}`,
					`Checkout: ${scope.checkoutPath}`,
					...(runDirectory ? [`Run directory: ${runDirectory}`] : []),
				].join("\n"),
			)
			paint()
		},
		selection(selection) {
			tracker.selection(selection)
			if (!visible) return
			selectionLines = [`Reviewers: ${selection.lenses.length}; concurrency ${selection.slotCount}`]
			notify(
				ctx,
				[
					"Reviewers:",
					...selection.lenses.map(
						(lens) => `${reviewLensDisplayName(lens, selection.lenses)} (${reviewerSelectionDescription(lens)})`,
					),
					`Effective concurrency: ${selection.slotCount}`,
				].join("\n"),
			)
			paint()
		},
		progress(progress) {
			tracker.progress(progress)
			progressLines = [
				`Review ${progress.phase}; ${progress.counts.candidates} candidates; recon ${progress.reconciliation.status}`,
				...progress.lenses.map(
					(lens) =>
						`${lens.status === "running" ? "▶" : lens.status === "submitted" ? "✓" : lens.status === "queued" ? "○" : "×"} ${reviewLensDisplayName(lens, progress.lenses)}: ${lens.status} (${lens.candidateCount})`,
				),
			]
			paint()
		},
		orchestration(progress) {
			tracker.orchestration(progress)
		},
		result(result) {
			tracker.complete(result)
			if (!visible) return
			const findings = result.findings.length
				? result.findings.map(
						(finding) =>
							`${finding.priority} ${finding.path}:${finding.line} ${finding.title}${finding.deferred ? " [deferred]" : ""}`,
					)
				: ["No findings."]
			const summary = reviewResultSummary(result, execution)
			scopeLines = []
			selectionLines = []
			progressLines = []
			paint(summary)
			notify(ctx, [...summary, ...findings, `Report: ${result.summaryPath}`].join("\n"))
		},
		error(error) {
			if (!visible) return
			const message = `Review failed: ${error instanceof Error ? error.message : String(error)}`
			progressLines = [message]
			paint()
			notify(ctx, message, "error")
		},
	}
}

function tuiReporter(
	ctx: ExtensionCommandContext,
	visible: boolean,
	pi: ExtensionAPI,
	execution: ResolvedReviewTrust["execution"],
	tracker: ReviewProgressTracker,
): Reporter {
	const showWidget = visible && ctx.hasUI
	const paint = () => {
		const model = tracker.model()
		if (!showWidget || !model) return
		ctx.ui.setWidget(
			"review-panel",
			(tui, theme) => mountReviewProgressComponent(ctx, tui, theme, () => model),
			REVIEW_WIDGET_OPTIONS,
		)
	}
	return {
		scope(nextTarget, _runDirectory, restored) {
			tracker.scope(nextTarget, restored)
			if (!visible) return
			paint()
		},
		selection(selection) {
			tracker.selection(selection)
			if (!visible) return
			paint()
		},
		progress(progress) {
			tracker.progress(progress)
			if (!visible) return
			paint()
		},
		orchestration(progress) {
			tracker.orchestration(progress)
			if (!visible) return
			paint()
		},
		result(result) {
			tracker.complete(result)
			if (!visible) return
			clearReviewWidget(ctx)
			const target = tracker.model()?.target
			if (!target) return
			const details = reviewResultDetails(target.scope, result, target.baseDisplayRef, execution, ctx.cwd)
			pi.sendMessage({
				customType: REVIEW_RESULT_CUSTOM_TYPE,
				content: renderReviewResult(details),
				display: true,
				details,
			})
		},
		error(error) {
			if (!visible) return
			notify(ctx, `Review failed: ${error instanceof Error ? error.message : String(error)}`, "error")
		},
	}
}

export function reporter(
	ctx: ExtensionCommandContext,
	visible: boolean,
	pi: ExtensionAPI,
	execution: ResolvedReviewTrust["execution"] = "execute",
): Reporter {
	const tracker = reviewProgressTracker()
	return ctx.mode === "tui"
		? tuiReporter(ctx, visible, pi, execution, tracker)
		: nonTuiReporter(ctx, visible, execution, tracker)
}

async function chooseDivergedBranch(
	ctx: ExtensionCommandContext,
	choice: ReviewBranchRevisionChoice,
	signal: AbortSignal,
): Promise<"local" | "remote" | undefined> {
	const counts = `${choice.local.ahead} ahead, ${choice.local.behind} behind`
	const local = `Review local ${choice.branch} (${counts}; ${choice.local.sha.slice(0, 7)})`
	const remote = `Review ${choice.remote}/${choice.branch} (${choice.remoteRevision.sha.slice(0, 7)})`
	const picked = await ctx.ui.select(`Review local ${choice.branch} (${counts})?`, [local, remote], { signal })
	signal.throwIfAborted()
	return picked === local ? "local" : picked === remote ? "remote" : undefined
}

async function chooseReviewBase(
	ctx: ExtensionCommandContext,
	choice: { branch: string; candidates: ReviewBaseSuggestion[] },
	signal: AbortSignal,
): Promise<string | undefined> {
	const chooseAnother = "Choose another base"
	if (choice.candidates.length === 1) {
		const candidate = choice.candidates[0]
		const yes = `Yes, use ${friendlyRef(candidate.ref)}`
		const picked = await ctx.ui.select(
			`Review ${choice.branch} against ${friendlyRef(candidate.resolvedRef ?? candidate.ref)}?`,
			[yes, chooseAnother],
			{ signal },
		)
		signal.throwIfAborted()
		if (picked === yes) return candidate.ref
		if (picked !== chooseAnother) return undefined
	}
	const enterBase = "Enter another base"
	const labels = [...choice.candidates.map((candidate) => friendlyRef(candidate.ref)), enterBase]
	const picked = await ctx.ui.select(`Base for ${choice.branch}`, labels, { signal })
	signal.throwIfAborted()
	if (!picked) return undefined
	if (picked !== enterBase) {
		return choice.candidates.find((candidate) => friendlyRef(candidate.ref) === picked)?.ref
	}
	const enteredBase = await ctx.ui.input("Base ref", "main or origin/main", { signal })
	signal.throwIfAborted()
	return enteredBase?.trim() || undefined
}

export function reviewTargetInteractions(
	ctx: ExtensionCommandContext,
	signal: AbortSignal,
): ReviewTargetInteractions | undefined {
	if (!ctx.hasUI || ctx.mode !== "tui" || isPrintModeEnabled()) return undefined
	return {
		chooseBranchRevision: (choice) => withReviewStartupHidden(ctx, () => chooseDivergedBranch(ctx, choice, signal)),
		chooseBase: (choice) => withReviewStartupHidden(ctx, () => chooseReviewBase(ctx, choice, signal)),
	}
}

function surfaceNotice(ctx: ExtensionCommandContext, message: string, warning = false): void {
	if (isPrintModeEnabled()) console.error(message)
	else notify(ctx, message, warning ? "warning" : "info")
}

async function staleSweep(root: string, deps: ReviewCommandDependencies, signal?: AbortSignal): Promise<void> {
	await Promise.all([
		deps.cleanSnapshots({ root, olderThanMs: STALE_REVIEW_AGE_MS, signal }),
		deps.recoverWorktrees({ olderThanMs: STALE_REVIEW_AGE_MS, signal }),
	])
}

interface BareTargetSelection {
	request?: ExplicitReviewRequest
	message?: string
	automaticBranch?: true
	remoteAlreadyFetched?: true
}

export async function selectBareTarget(
	request: BareReviewRequest,
	ctx: ExtensionCommandContext,
	deps: Pick<ReviewCommandDependencies, "choices">,
	signal?: AbortSignal,
): Promise<BareTargetSelection> {
	const choices = await deps.choices(request, {
		root: ctx.cwd,
		excludedDirectories: reviewOwnedDirectories(cliDirectories(ctx)),
		signal,
	})
	const branch = choices.choices[1]
	if (branch?.kind !== "branch") {
		throw new ReviewTargetError(
			"invalid_target_choices",
			"Review target discovery did not provide the required branch choice.",
		)
	}
	const workingTree = choices.choices[0]
	const currentBranch = branch.currentBranch
	if (branch.baseSuggestion && currentBranch) {
		const dirty = choices.workingTreeStatus !== "clean"
		const canReviewWorkingTree =
			workingTree?.kind === "working-tree" && workingTree.available && choices.flaggedPathCount === 0
		if (currentBranch.hasCommitsAheadOfBase && (!dirty || canReviewWorkingTree)) {
			const base = branch.baseSuggestion.ref
			const displayBase = friendlyRef(branch.baseSuggestion.resolvedRef ?? base)
			surfaceNotice(
				ctx,
				`Reviewing branch ${friendlyRef(currentBranch.ref)} against ${displayBase}${dirty ? " (including uncommitted changes)" : ""}.`,
			)
			return {
				automaticBranch: true,
				remoteAlreadyFetched: request.fetch || undefined,
				request: {
					kind: "branch",
					branch: currentBranch.ref,
					base,
					includeWorkingTree: dirty,
					fetch: request.fetch,
					contextFiles: request.contextFiles,
					panel: request.panel,
				},
			}
		}
		if (!currentBranch.hasCommitsAheadOfBase && dirty && canReviewWorkingTree) {
			surfaceNotice(ctx, "Reviewing working tree changes.")
			return {
				remoteAlreadyFetched: request.fetch || undefined,
				request: {
					kind: "working-tree",
					fetch: request.fetch,
					contextFiles: request.contextFiles,
					panel: request.panel,
				},
			}
		}
	}
	// When no default can be selected, ACP intentionally uses explicit syntax
	// rather than a picker. Every other headless frontend gets the same fallback.
	if (!ctx.hasUI || getParsedCliArgs().options.mode !== undefined) {
		return {
			message:
				"Choose an explicit review target:\n" +
				choices.syntax.join("\n") +
				(branch.baseSuggestion
					? `\nSuggested branch base: ${branch.baseSuggestion.ref}`
					: "\nNo unique base was resolved; --base is required for a branch review."),
		}
	}
	return withReviewStartupHidden(ctx, async () => {
		const ordered = [...choices.choices].sort((left, right) => Number(right.preselected) - Number(left.preselected))
		const labels = ordered.map(
			(choice) =>
				`${choice.kind === "working-tree" ? "Working tree" : "Branch"}${choice.preselected ? " (default)" : ""}`,
		)
		const picked = await ctx.ui.select("Review target", labels, { signal })
		signal?.throwIfAborted()
		if (!picked) return {}
		const selected = ordered[labels.indexOf(picked)]
		if (selected?.kind === "working-tree") {
			return {
				request: {
					kind: "working-tree",
					fetch: request.fetch,
					contextFiles: request.contextFiles,
					panel: request.panel,
				},
			}
		}
		const branchRef = await ctx.ui.input("Branch ref to review", "feature or origin/feature", { signal })
		signal?.throwIfAborted()
		if (!branchRef?.trim()) return {}
		const baseRef = await ctx.ui.input("Base ref", branch.baseSuggestion?.ref ?? "--base is required", { signal })
		signal?.throwIfAborted()
		if (baseRef === undefined) return {}
		if (!baseRef.trim() && !branch.baseSuggestion?.ref) return {}
		return {
			request: {
				kind: "branch",
				branch: branchRef.trim(),
				base: baseRef?.trim() || branch.baseSuggestion?.ref,
				includeWorkingTree: false,
				fetch: request.fetch,
				contextFiles: request.contextFiles,
				panel: request.panel,
			},
		}
	})
}

function manifestSyntax(args: string[]): { path: string; panelArgs: string[] } | undefined {
	if (args[0] !== "--manifest" && !args[0]?.startsWith("--manifest=")) return undefined
	let path: string
	let rest: string[]
	if (args[0] === "--manifest") {
		if (!args[1]) throw invalid("--manifest requires an absolute path.")
		path = args[1]
		rest = args.slice(2)
	} else {
		path = args[0].slice("--manifest=".length)
		rest = args.slice(1)
	}
	if (!path) throw invalid("--manifest requires an absolute path.")
	return { path, panelArgs: rest }
}

function assertHeadlessProtocol(): void {
	if (!reviewCliEnabled() || !jsonPrintEnabled()) {
		throw invalid("Manifest and wrap-up review commands require --review and print JSON mode.")
	}
	if ((getParsedCliArgs().options["review-writer"] ?? "final") !== "final") {
		throw invalid("Panel entry points require --review-writer final.")
	}
}

function matchDirectories(manifest: ReviewManifest, directories: ReturnType<typeof resolveReviewDirectories>): void {
	if (directories.contextDir !== manifest.context_dir || directories.outputDir !== manifest.output_dir) {
		throw new ReviewTargetError(
			"manifest_directory_mismatch",
			"Manifest context_dir and output_dir must exactly match --review-context-dir and --review-output-dir.",
		)
	}
}

async function writeTrustArtifact(
	outputDir: string,
	target: ResolvedReviewTarget,
	trust: ResolvedReviewTrust,
): Promise<void> {
	await writeReviewJson(join(outputDir, "state", "trust.json"), {
		schema_version: "review-trust/v1",
		execution: trust.execution,
		basis: trust.basis,
		invocation: trust.invocation,
		projectTrusted: trust.projectTrusted,
		installAllowed: trust.installAllowed,
		targetKind: trust.target.kind,
		repositoryRelation: trust.target.kind === "provider" ? trust.target.repositoryRelation : "same",
		pinned: structuredClone(target.scope.pinned),
	})
}

function manifestPathForLog(args: string[]): string {
	return args[0] === "--manifest" ? (args[1] ?? "<required>") : args[0]?.slice("--manifest=".length) || "<required>"
}

async function runHeadless(
	args: string[],
	ctx: ExtensionCommandContext,
	pi: ExtensionAPI,
	deps: ReviewCommandDependencies,
	resumed: boolean,
): Promise<void> {
	emitReviewSystemMessage(ctx, pi)
	assertHeadlessProtocol()
	const wrapUp = args[0] === "wrap-up"
	if (wrapUp && args.slice(1).some((arg) => arg === "--context" || arg.startsWith("--context="))) {
		throw invalid("--context cannot be used with /review wrap-up; the resumed host context is unchanged.")
	}
	if (wrapUp && (args.length !== 1 || !resumed)) {
		throw invalid("/review wrap-up requires a resumed review session and takes no arguments.")
	}
	const parsedManifest = wrapUp ? undefined : manifestSyntax(args)
	if (!wrapUp && !parsedManifest) throw invalid("Print review panels require /review --manifest <path>.")
	// Persist the protocol input at a message boundary without starting a model
	// turn or adding it to the JSON stream. SessionManager requires a user or
	// assistant message before it can create a resumable root session file.
	const sessionManager = ctx.sessionManager as unknown as Pick<SessionManager, "appendMessage">
	sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: wrapUp ? "/review wrap-up" : `/review --manifest ${manifestPathForLog(args)}` }],
		timestamp: Date.now(),
	})
	const dirs = cliDirectories(ctx)
	const manifestPath = parsedManifest?.path ?? join(dirs.contextDir, REVIEW_MANIFEST_FILENAME)
	const manifest = await deps.readManifest(manifestPath)
	const termination = startReviewPrintTermination({ deadlineMs: Date.parse(manifest.deadline), abort: () => {} })
	const report = reporter(ctx, false, pi)
	try {
		matchDirectories(manifest, dirs)
		const prepared = await deps.prepareManifest(manifest, termination.signal)
		const tools = new Set(pi.getAllTools().map((tool) => tool.name))
		for (const required of ["submit_finding", "submit_summary", "submit_reply"]) {
			if (!tools.has(required))
				throw new ReviewTargetError("missing_submit_tool", `Review startup is missing ${required}.`)
		}
		const execute = !isPlanReview(ctx)
		if (!wrapUp) report.scope(prepared.target)
		if (wrapUp) {
			let restored = false
			let result: ReviewPanelResult
			try {
				result = await deps.wrapUp({
					ctx,
					pi,
					outputDir: prepared.manifest.output_dir,
					expected: {
						baseSha: prepared.manifest.base_sha,
						headSha: prepared.manifest.head_sha,
						checkoutPath: prepared.manifest.checkout_path,
						contextDir: prepared.manifest.context_dir,
						outputDir: prepared.manifest.output_dir,
					},
					execute,
					environmentGaps: headlessEnvironmentGaps(),
					deadline: prepared.deadlineMs,
					signal: termination.signal,
					onProgress: report.progress,
					onOrchestrationProgress: report.orchestration,
					onRestore: (persisted) => {
						restored = true
						report.scope(prepared.target, undefined, persisted)
					},
					onChildUsage: (usage) => emitReviewChildUsage(usage),
				})
			} finally {
				// A missing or unreadable persisted panel never advanced beyond setup.
				if (!restored) report.scope(prepared.target)
			}
			if (getParsedCliArgs().options["allow-install"] === true && result.state.allowInstall !== true) {
				announceReviewNotice(
					ctx,
					"--allow-install was ignored: install consent is fixed when the review panel starts.",
					true,
				)
			}
			report.result(result)
			return
		}
		const targetRequest = hydrateConfiguredLenses(deps.parseTarget(parsedManifest?.panelArgs ?? []), ctx, deps, false)
		if (targetRequest.contextFiles?.length) {
			throw invalid("--context cannot be combined with --manifest; the host owns intent.md in manifest mode.")
		}
		if (targetRequest.kind !== "bare") throw invalid("--manifest composes only with lens and concurrency options.")
		const selection = deps.resolvePanel(targetRequest.panel)
		report.selection(selection)
		const allowInstall = getParsedCliArgs().options["allow-install"] === true
		const trust = await resolveReviewTrust(
			ctx,
			{
				invocation: "manifest",
				target: { kind: "local" },
				projectTrusted: ctx.isProjectTrusted(),
				planMode: !execute,
				allowInstall,
			},
			`${prepared.manifest.base_sha}..${prepared.manifest.head_sha}`,
		)
		announceReviewTrust(ctx, trust, true)
		if (allowInstall && trust.execution === "static") {
			announceReviewNotice(ctx, "--allow-install was ignored because this is a static review.", true)
		}
		await writeTrustArtifact(prepared.manifest.output_dir, prepared.target, trust)
		await staleSweep(prepared.manifest.checkout_path, deps, termination.signal)
		const result = await deps.runPanel({
			ctx,
			pi,
			target: prepared.target,
			outputDir: prepared.manifest.output_dir,
			...targetRequest.panel,
			execute: trust.execution === "execute",
			allowInstall: trust.installAllowed,
			environmentGaps: headlessEnvironmentGaps(),
			deadline: prepared.deadlineMs,
			signal: termination.signal,
			onProgress: report.progress,
			onOrchestrationProgress: report.orchestration,
			onChildUsage: (usage) => emitReviewChildUsage(usage),
		})
		report.result(result)
	} catch (error) {
		report.error(error)
		printReviewError(error)
		process.exitCode = termination.signal.aborted ? 143 : 1
	} finally {
		await termination.finish()
	}
}

async function runLocal(
	args: string[],
	ctx: ExtensionCommandContext,
	pi: ExtensionAPI,
	deps: ReviewCommandDependencies,
): Promise<void> {
	const targetRequest = deps.parseTarget(args)
	const pending = registerPendingReview(ctx)
	if (targetRequest.kind !== "bare") pending.captureInput()
	try {
		const parsed = hydrateConfiguredLenses(targetRequest, ctx, deps, true)
		if (parsed.kind !== "bare" && args.some((arg) => arg === "--manifest" || arg.startsWith("--manifest="))) {
			throw invalid("--manifest is available only in a --review print JSON session.")
		}
		// Validate all IDs and the custom-worktree budget before target preparation.
		const selection = deps.resolvePanel(parsed.panel)
		let deferredSweep = parsed.kind === "pull-request"
		try {
			await staleSweep(ctx.cwd, deps, pending.signal)
			deferredSweep = false
		} catch (error) {
			if (!deferredSweep || !(error instanceof ReviewTargetError) || error.code !== "not_a_worktree") throw error
		}
		const intentContext = await readLocalIntentContext(ctx.cwd, parsed.contextFiles ?? [])
		let request: ExplicitReviewRequest
		let automaticBranch = false
		let remoteAlreadyFetched = false
		if (parsed.kind === "bare") {
			showReviewStartupIndicator(ctx, "Resolving target…")
			const selected = await selectBareTarget(parsed, ctx, deps, pending.signal)
			if (selected.message) {
				if (isPrintModeEnabled()) throw invalid(selected.message)
				notify(ctx, selected.message)
				return
			}
			if (!selected.request) return
			request = selected.request
			automaticBranch = selected.automaticBranch === true
			remoteAlreadyFetched = selected.remoteAlreadyFetched === true
		} else {
			request = parsed
		}
		// Bare pickers own Esc themselves; begin review cancellation once the
		// picker is gone and before target snapshots or lock acquisition.
		if (parsed.kind === "bare") pending.captureInput()
		const directories = cliDirectories(ctx)
		showReviewStartupIndicator(
			ctx,
			request.kind === "pull-request"
				? `Fetching ${request.provider === "github" ? "PR" : "MR"}…`
				: "Resolving target…",
		)
		const target = await deps.resolveTarget(request, {
			root: ctx.cwd,
			contextDir: directories.contextDir,
			excludedDirectories: reviewOwnedDirectories(directories),
			remoteAlreadyFetched,
			interactions: reviewTargetInteractions(ctx, pending.signal),
			signal: pending.signal,
			beforeProviderResolution: () => showReviewStartupIndicator(ctx, "Resolving target…"),
			beforeSnapshotCommit: () => showReviewStartupIndicator(ctx, "Pinning changes…"),
			onCacheCompromised: (error) => {
				void cancelActiveReview(ctx.sessionManager.getSessionId(), error.message).catch((cancelError: unknown) => {
					notify(
						ctx,
						`Review cancellation failed: ${cancelError instanceof Error ? cancelError.message : String(cancelError)}`,
						"error",
					)
				})
			},
			onBaseSelected: (suggestion) => surfaceNotice(ctx, `Using base ${friendlyRef(suggestion.ref)}.`),
			onWarning: (message) => surfaceNotice(ctx, message, true),
		})
		if (automaticBranch && request.kind === "branch" && target.scope.files.changed === 0) {
			await target.cleanup()
			surfaceNotice(
				ctx,
				`Nothing to review: ${friendlyRef(request.branch)} has no changes against ${friendlyRef(target.baseDisplayRef ?? target.scope.refs.resolvedBase)}.`,
			)
			return
		}
		try {
			await materializeLocalIntentContext(target.scope, intentContext)
		} catch (error) {
			await target.cleanup().catch(() => {})
			throw error
		}
		deferredSweep ||= request.kind === "pull-request" && target.repositoryRelation === "unknown"
		const invocation = isPrintModeEnabled() ? "plain-headless" : "interactive"
		const cliOptions = getParsedCliArgs().options
		const trustChange = cliOptions["trust-change"] === true
		const allowInstall = cliOptions["allow-install"] === true
		const modeRequest = reviewPermissionModeRequest(ctx)
		const explicitPlan = modeRequest.explicit && modeRequest.current.mode === "plan"
		// The selector owns Escape/Ctrl+C. Keep pending cancellation active for
		// target resolution, then transfer input back after the trust decision.
		pending.releaseInput()
		let trust = await withReviewStartupHidden(
			ctx,
			() =>
				resolveReviewTrust(
					ctx,
					{
						invocation,
						target:
							request.kind === "pull-request"
								? { kind: "provider", repositoryRelation: target.repositoryRelation ?? "unknown" }
								: { kind: "local" },
						projectTrusted: ctx.isProjectTrusted(),
						planMode: explicitPlan,
						trustChange,
						allowInstall,
					},
					target.scope.pullRequest
						? `${target.scope.pullRequest.url} ${target.scope.pinned.headSha}`
						: `${target.scope.kind} ${target.scope.pinned.baseSha}..${target.scope.pinned.headSha}`,
					pending.signal,
				),
			(result) => result.execution !== "cancelled",
		)
		let reviewPermissionMode: "auto" | "default" | undefined
		let reviewModeNotice: string | undefined
		if (trust.execution === "execute") {
			const mode = selectExecutingReviewPermissionMode(modeRequest)
			if (mode.kind === "error") {
				await target.cleanup().catch(() => {})
				throw new ReviewTargetError("permission_mode_required", mode.message)
			}
			if (mode.kind === "static") {
				trust = { ...trust, execution: "static", basis: mode.basis, installAllowed: false }
			} else if (mode.kind === "override") {
				reviewPermissionMode = mode.mode
				reviewModeNotice = mode.notice
			} else if (mode.kind === "inherit" && modeRequest.current.mode === "yolo") {
				// Explicit yolo already bypasses per-command approval for reviewer workers.
				trust = { ...trust, installAllowed: true }
			}
		}
		pending.captureInput()
		announceReviewTrust(ctx, trust, isPrintModeEnabled())
		if (trustChange && explicitPlan) {
			announceReviewNotice(
				ctx,
				"--trust-change was ignored because plan mode was explicitly requested.",
				isPrintModeEnabled(),
			)
		}
		if (allowInstall && trust.execution === "static") {
			announceReviewNotice(ctx, "--allow-install was ignored because this is a static review.", isPrintModeEnabled())
		}
		if (reviewModeNotice) announceReviewNotice(ctx, reviewModeNotice, isPrintModeEnabled())
		if (trust.execution === "cancelled") {
			await target.cleanup().catch(() => {})
			return
		}
		showReviewStartupIndicator(ctx, "Preparing review…")
		const report = reporter(ctx, !isPrintModeEnabled(), pi, trust.execution)
		let operation: ReviewOperation | undefined
		let hasFailure = false
		let failure: unknown
		try {
			pending.signal.throwIfAborted()
			const run = await createLocalReviewRunDirectory(directories.outputDir)
			await writeTrustArtifact(run.runDir, target, trust)
			operation = await acquireReviewOperation(ctx, target.scope.checkoutPath, run, undefined, pending.signal)
			// Transfer terminal ownership. Otherwise the pending listener consumes
			// the key and the panel's distinct active controller never aborts.
			pending.releaseInput()
			operation.signal.throwIfAborted()
			if (deferredSweep) {
				try {
					await staleSweep(target.scope.checkoutPath, deps, operation.signal)
				} catch (error) {
					logTuiNotice(
						`repository maintenance failed; continuing review: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			}
			report.scope(target, run.runDir)
			report.selection(selection)
			let resultPublished = false
			const publishResult = (result: ReviewPanelResult) => {
				if (resultPublished) return
				resultPublished = true
				report.result(result)
			}
			const result = await deps.runPanel({
				ctx,
				pi,
				target,
				outputDir: run.runDir,
				...request.panel,
				execute: trust.execution === "execute",
				...(reviewPermissionMode ? { permissionMode: reviewPermissionMode } : {}),
				allowInstall: trust.installAllowed,
				signal: operation.signal,
				submitGraceMs: 1_000,
				onProgress: report.progress,
				onOrchestrationProgress: report.orchestration,
				...(ctx.mode === "tui" && !isPrintModeEnabled() ? { onResultReady: publishResult } : {}),
			})
			publishResult(result)
			if (isPrintModeEnabled()) {
				console.log([...reviewResultSummary(result, trust.execution), `Report: ${result.summaryPath}`].join("\n"))
			}
		} catch (error) {
			hasFailure = true
			failure = error
		}
		await target.cleanup().catch((cleanupError) => {
			if (hasFailure) failure = withCleanupError(failure, cleanupError)
		})
		try {
			await operation?.finish()
		} catch (error) {
			if (!hasFailure) throw error
			failure = withCleanupError(failure, error)
		}
		if (hasFailure) {
			if (isPrintModeEnabled()) throw failure
			report.error(failure)
		}
	} finally {
		pending.finish()
	}
}

export async function runReviewCommand(
	rawArgs: string,
	ctx: ExtensionCommandContext,
	pi: ExtensionAPI,
	options: { resumed?: boolean; allowLocal?: boolean; dependencies?: Partial<ReviewCommandDependencies> } = {},
): Promise<void> {
	// Stream setup and TUI startup must remain synchronous with command dispatch.
	configureReviewPrintStream(reviewCliEnabled() && jsonPrintEnabled())
	const deps = { ...dependencies, ...options.dependencies }
	let localPrintTermination: ReviewPrintTermination | undefined
	if (ctx.hasUI && ctx.mode === "tui" && !isPrintModeEnabled()) {
		showReviewStartupIndicator(ctx, "Starting review…")
	}
	try {
		const args = tokenize(rawArgs)
		const headless = ["wrap-up", "--manifest"].includes(args[0] ?? "") || Boolean(args[0]?.startsWith("--manifest="))
		if (headless) await runHeadless(args, ctx, pi, deps, options.resumed === true)
		else if (options.allowLocal === false) {
			throw invalid(
				"Local /review targets require experimental mode or --review print mode; use --manifest or wrap-up.",
			)
		} else {
			if (isPrintModeEnabled()) {
				localPrintTermination = startReviewPrintTermination({
					deadlineMs: Number.POSITIVE_INFINITY,
					abort: (reason) => {
						void cancelActiveReview(
							ctx.sessionManager.getSessionId(),
							reason instanceof Error ? reason.message : String(reason),
						)
					},
				})
			}
			await runLocal(args, ctx, pi, deps)
		}
	} catch (error) {
		if (isPrintModeEnabled() || !ctx.hasUI || ctx.mode === "print" || ctx.mode === "json") {
			printReviewError(error)
			if (reviewCliEnabled() && jsonPrintEnabled()) {
				emitReviewAgentSettled()
				await flushReviewPrintEvents()
			}
			process.exitCode = 1
		} else {
			reporter(ctx, true, pi).error(error)
		}
	} finally {
		clearReviewWidget(ctx)
		await localPrintTermination?.finish()
		await flushReviewPrintEvents()
	}
}

/** Test seam for manifest-preparation dispatch without loading the extension. */
export { loadPreparedReviewManifest }
