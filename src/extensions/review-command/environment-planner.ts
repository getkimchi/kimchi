import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve } from "node:path"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { runAgent } from "../agents/manager/agent-runner.js"
import { writeReviewJson } from "../review-panel/output.js"
import {
	createReviewExecutionController,
	createReviewWorktreePool,
	DEFAULT_REVIEW_ENVIRONMENT_PLANNING,
	detectReviewNetworkBoundary,
	locateReviewEnvironmentPath,
	planReviewEnvironment,
	REVIEW_ENVIRONMENT_PLAN_VERSION,
	type ReviewEnvironmentDetectionRequest,
	type ReviewEnvironmentGap,
	type ReviewEnvironmentPlannedCandidate,
	type ReviewEnvironmentPlanningDependencies,
	type ReviewEnvironmentPlanningSettings,
	type ReviewEnvironmentPlanReceipt,
	type ReviewEnvironmentSettings,
	type ReviewExecutionPolicyOptions,
	type ReviewNetworkBoundary,
	type ReviewWorktreePool,
	resolveReviewEnvironmentExecutable,
} from "../review-runner/index.js"
import type { ReviewWorktree } from "../review-runner/types.js"
import { gitText, repositoryRoot } from "../review-targets/git.js"
import type { ResolvedReviewTarget } from "../review-targets/types.js"
import type { ReviewEnvironmentApprovalManager } from "./environment-approval.js"
import { persistReviewEnvironmentApproval } from "./environment-approval.js"

export interface ReviewEnvironmentPlannerRequest {
	ctx: ExtensionContext
	pi: ExtensionAPI
	target: ResolvedReviewTarget
	outputDir: string
	environment?: ReviewEnvironmentSettings
	environmentValidationGaps?: readonly ReviewEnvironmentGap[]
	environmentPlanning?: ReviewEnvironmentPlanningSettings
	executionPolicy?: ReviewExecutionPolicyOptions
	rootDir?: string
	signal?: AbortSignal
}

export type ReviewEnvironmentPlanner = (
	request: ReviewEnvironmentPlannerRequest,
) => Promise<{ environment: ReviewEnvironmentSettings; gaps: ReviewEnvironmentGap[] }>

const emptySettings = (): ReviewEnvironmentSettings => ({ caches: [], toolchains: [], profiles: { repositories: {} } })
const PLANNING_UNAVAILABLE_HINT =
	"Run /review interactively once with a local sandbox-exec or bwrap boundary to approve missing caches, or configure review.environment in user-global settings."

function detectionPrompt(request: ReviewEnvironmentDetectionRequest, phase: "evidence" | "candidates"): string {
	if (phase === "evidence") {
		return `Select up to 12 repository files that can identify reusable dependency caches for offline code-review worktrees. Use only the merge-base file list below; no head/reviewed-branch file names or contents are available. You may not run commands or modify files. Do not use a fixed ecosystem registry; choose only files actually present at the merge base.
Return ONLY JSON {"schema_version":"review-environment-evidence/v2","files":[repository-relative paths]}. Paths must be from the supplied list and name no more than 12 files. Do not propose locators, cache paths, or any other fields.
Merge-base revision: ${request.baseSha}
Merge-base file list: ${JSON.stringify(request.files)}`
	}
	return `Propose reusable dependency caches for offline code-review worktrees using only the supplied merge-base file list and base evidence contents. This is data extraction, not authorization; do not run commands or modify files. No head/reviewed-branch information is available.
For each candidate, provide a tool argv that prints exactly one absolute cache/store directory path; never supply the path yourself and never guess a default. Use only evidence files named below. Kimchi runs argv without a shell in a pristine merge-base checkout with real HOME/config readable and no network or repository writes. Candidates must use uppercase env names and substitution-only values, with no toolchainDir. Optional probes must be offline/read-only and at most 30000 ms.
Return ONLY one JSON object with schema_version "review-environment-detection/v2" and candidates having id, purpose, evidence {file,reason}, locateCommand, env, and optional probe {id,argv,cwd,timeoutMs,required}. Substitutions may be only \${cache:auto-<id>}, \${worktree}, or \${scratch} with an optional plain path suffix. Omit probe when no useful proof is possible.
Merge-base revision: ${request.baseSha}
Merge-base file list: ${JSON.stringify(request.files)}
Selected merge-base evidence (content may be omitted for oversized files, but digests still cover all bytes): ${JSON.stringify(request.sources)}`
}

async function detectWithAgent(
	request: ReviewEnvironmentDetectionRequest,
	options: {
		ctx: ExtensionContext
		pi: ExtensionAPI
		outputDir: string
		planning: ReviewEnvironmentPlanningSettings
		phase: "evidence" | "candidates"
	},
): Promise<unknown> {
	const root = join(options.outputDir, "state", "environment-detection")
	const path = join(root, "work")
	for (const directory of [path, join(root, "scratch"), join(root, "build"), join(root, "cache"), join(root, "home")]) {
		await mkdir(directory, { recursive: true, mode: 0o700 })
	}
	const worktree: ReviewWorktree = {
		id: `environment-detection-${options.phase}`,
		kind: "reviewer",
		revision: "base",
		path,
		pinnedSha: request.baseSha,
		transportDir: join(root, "coordinator-env"),
		scratchDir: join(root, "scratch"),
		buildDir: join(root, "build"),
		cacheDir: join(root, "cache"),
		homeDir: join(root, "home"),
		env: {
			HOME: join(root, "home"),
			TMPDIR: join(root, "scratch"),
			TMP: join(root, "scratch"),
			TEMP: join(root, "scratch"),
		},
	}
	const execution = createReviewExecutionController({
		mode: "local",
		worktree,
		executionGroup: resolve(options.outputDir),
		commandAuthorizer: async () => ({
			block: true,
			reason:
				"Environment detection consumes merge-base snapshots only; shell and locator commands run only through Kimchi's dedicated boundary.",
		}),
	})
	const selectionPhase = options.phase === "evidence"
	const selectionTurns = Math.max(1, Math.floor(options.planning.detectionMaxTurns / 2))
	const selectionTokens = Math.max(1024, Math.floor(options.planning.detectionTokenBudget / 3))
	const result = await runAgent(options.ctx, "Explore", detectionPrompt(request, options.phase), {
		pi: options.pi,
		cwd: worktree.path,
		signal: request.signal,
		isolated: true,
		inheritContext: false,
		isolateProjectConfiguration: true,
		reviewExecution: execution,
		maxTurns: selectionPhase ? selectionTurns : Math.max(1, options.planning.detectionMaxTurns - selectionTurns),
		hardTurnLimit: true,
		maxDuration: Math.max(1, Math.ceil(options.planning.detectionTimeoutMs / 1000)),
		tokenBudget: selectionPhase
			? selectionTokens
			: Math.max(1024, options.planning.detectionTokenBudget - selectionTokens),
		description: `Detect review dependency cache ${options.phase} (merge-base read-only)`,
	})
	if (result.aborted) throw new Error(`Detection agent exhausted its ${result.abortReason ?? "execution"} budget.`)
	return JSON.parse(result.responseText)
}

async function readBaseFile(
	repository: string,
	baseSha: string,
	path: string,
	signal: AbortSignal | undefined,
): Promise<{ digest: string; size: number; contents?: string }> {
	return new Promise((resolveResult, rejectResult) => {
		const hash = createHash("sha256")
		const contents: Buffer[] = []
		let size = 0
		const child = spawn("git", ["-C", repository, "show", `${baseSha}:${path}`], {
			env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
			stdio: ["ignore", "pipe", "pipe"],
		})
		const onAbort = () => child.kill("SIGKILL")
		if (signal?.aborted) onAbort()
		else signal?.addEventListener("abort", onAbort, { once: true })
		child.stdout.on("data", (chunk: Buffer) => {
			hash.update(chunk)
			size += chunk.length
			if (size <= 256 * 1024) contents.push(chunk)
		})
		child.stderr.resume()
		child.once("error", rejectResult)
		child.once("close", (code) => {
			signal?.removeEventListener("abort", onAbort)
			if (code !== 0) {
				rejectResult(new Error("Base evidence is missing from the merge-base tree."))
				return
			}
			resolveResult({
				digest: hash.digest("hex"),
				size,
				...(size <= 256 * 1024 ? { contents: Buffer.concat(contents).toString("utf8") } : {}),
			})
		})
	})
}

function formatSize(bytes: number | undefined): string {
	if (bytes === undefined) return "size unknown (bounded measurement timed out or was unavailable)"
	if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KiB`
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`
}

function persistedEnvironment(candidate: ReviewEnvironmentPlannedCandidate): Record<string, string> {
	return Object.fromEntries(
		Object.entries(candidate.env).map(([name, value]) => [
			name,
			value.replaceAll(`\${cache:${candidate.id}}`, `\${cache:auto-${candidate.id}}`),
		]),
	)
}

function homeRelative(candidate: ReviewEnvironmentPlannedCandidate): boolean {
	const remainder = relative(homedir(), candidate.canonicalPath)
	return remainder !== "" && !remainder.startsWith("..") && !isAbsolute(remainder)
}

function approvalQuestion(candidates: readonly ReviewEnvironmentPlannedCandidate[]): string {
	return [
		"Allow these dependency caches read-only in reviewer sandboxes? The repository only suggested them; no network access or persistent cache writes are granted.",
		...candidates.map((candidate) => {
			const probe = candidate.probe
				? `probe ${JSON.stringify(candidate.probe.argv)}: ${candidate.probeStatus}${candidate.probeExitCode === undefined ? "" : ` (exit ${candidate.probeExitCode})`}`
				: "no probe declared (validation only)"
			const homeWarning = homeRelative(candidate)
				? ` Everything under ${candidate.canonicalPath} becomes recursively readable to reviewers because it is under HOME; paths outside this cache are not exposed.`
				: ""
			return `- ${candidate.id}: locate ${JSON.stringify(candidate.locateCommand)} -> ${candidate.canonicalPath} (executable ${candidate.resolvedExecutable?.path ?? "unavailable"}); ${formatSize(candidate.sizeBytes)}; purpose ${candidate.purpose}; evidence ${candidate.evidence.file}: ${candidate.evidence.reason}; env ${JSON.stringify(persistedEnvironment(candidate))}; ${probe}.${homeWarning}`
		}),
	].join("\n")
}

async function askWithTimeout(
	ctx: ExtensionContext,
	candidates: readonly ReviewEnvironmentPlannedCandidate[],
	timeoutMs: number,
	signal?: AbortSignal,
): ReturnType<ReviewEnvironmentPlanningDependencies["ask"]> {
	const timeout = new AbortController()
	const timer = setTimeout(() => timeout.abort(new Error("Environment cache approval timed out.")), timeoutMs)
	timer.unref()
	try {
		const choice = await ctx.ui.select(
			approvalQuestion(candidates),
			[
				"Allow all and save to user settings",
				"Use all for this review only",
				"Decline all and remember for this repository",
			],
			{ signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal },
		)
		if (choice?.startsWith("Allow all")) return "allow"
		if (choice?.startsWith("Use all")) return "once"
		if (choice?.startsWith("Decline all")) return "decline"
		return undefined
	} finally {
		clearTimeout(timer)
	}
}

export function createReviewEnvironmentPlanner(
	manager: ReviewEnvironmentApprovalManager,
	agentDir: string,
	overrides: Partial<ReviewEnvironmentPlanningDependencies> = {},
): ReviewEnvironmentPlanner {
	return async (request) => {
		const repository = await repositoryRoot(request.target.scope.checkoutPath, request.signal)
		const gitDirText = await gitText(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
			signal: request.signal,
		})
		const gitDir = await realpath(isAbsolute(gitDirText) ? gitDirText : join(repository, gitDirText))
		const planning = request.environmentPlanning
		const protectedPaths = [
			repository,
			request.target.scope.checkoutPath,
			request.target.scope.contextDir,
			request.outputDir,
			gitDir,
			...(request.rootDir ? [resolve(request.rootDir)] : []),
		]
		let planningBoundary: ReviewNetworkBoundary | undefined
		let unavailable: string | undefined
		if (planning?.autoPlan !== false) {
			if (request.executionPolicy?.mode === "headless") {
				unavailable = "The outer headless sandbox cannot attest the no-write/no-network locate boundary."
			} else {
				planningBoundary =
					request.executionPolicy?.networkBoundary !== undefined
						? (request.executionPolicy.networkBoundary ?? undefined)
						: await detectReviewNetworkBoundary()
				if (!planningBoundary?.wrapArgv || planningBoundary.kind === "unshare-net") {
					unavailable = `The ${planningBoundary?.kind ?? "unavailable"} boundary cannot guarantee the locate filesystem and network restrictions.`
				}
			}
			if (unavailable) {
				const gap: ReviewEnvironmentGap = {
					kind: "environment_planning_unavailable",
					name: "environment-planning",
					note: `${unavailable} ${PLANNING_UNAVAILABLE_HINT}`,
				}
				const receipt: ReviewEnvironmentPlanReceipt = {
					schema_version: REVIEW_ENVIRONMENT_PLAN_VERSION,
					repository,
					detectionCache: "unavailable",
					candidates: [],
					gaps: [gap],
				}
				await writeReviewJson(join(request.outputDir, "state", "environment-plan.json"), receipt)
				return {
					environment: request.environment ?? emptySettings(),
					gaps: [...(request.environmentValidationGaps ?? []), gap],
				}
			}
		}

		let locatePool: ReviewWorktreePool | undefined
		let locateBase: Promise<ReviewWorktree> | undefined
		const locateWorktree = async (): Promise<ReviewWorktree> => {
			if (!planningBoundary) throw new Error("No local locate boundary is available.")
			locatePool ??= await createReviewWorktreePool({
				target: { ...request.target, cleanup: async () => {} },
				outputDir: request.outputDir,
				rootDir: request.rootDir,
				environment: emptySettings(),
				executionPolicy: { mode: "local", networkBoundary: planningBoundary },
				signal: request.signal,
			})
			locateBase ??= locatePool.getWorktree("environment-locate", { revision: "base" })
			return locateBase
		}
		const dependencies: ReviewEnvironmentPlanningDependencies = {
			git: (args, signal) => gitText(repository, args, { signal }),
			selectFiles: (detection) =>
				detectWithAgent(detection, {
					ctx: request.ctx,
					pi: request.pi,
					outputDir: request.outputDir,
					planning: planning ?? DEFAULT_REVIEW_ENVIRONMENT_PLANNING,
					phase: "evidence",
				}),
			detect: (detection) =>
				detectWithAgent(detection, {
					ctx: request.ctx,
					pi: request.pi,
					outputDir: request.outputDir,
					planning: planning ?? DEFAULT_REVIEW_ENVIRONMENT_PLANNING,
					phase: "candidates",
				}),
			readBaseFile: (path, signal) => readBaseFile(repository, request.target.scope.pinned.baseSha, path, signal),
			identify: (argv0, settings) =>
				resolveReviewEnvironmentExecutable(
					argv0,
					settings,
					repository,
					request.target.scope.checkoutPath,
					protectedPaths,
				),
			locate: async (argv, settings, signal) =>
				locateReviewEnvironmentPath({
					argv,
					baseWorktree: await locateWorktree(),
					repository,
					protectedPaths,
					settings,
					boundary: planningBoundary,
					signal,
				}),
			trial: async (candidate, environment, signal) => {
				const pool = await createReviewWorktreePool({
					target: { ...request.target, cleanup: async () => {} },
					outputDir: request.outputDir,
					rootDir: request.rootDir,
					environment,
					executionPolicy: request.executionPolicy,
					signal,
				})
				try {
					const worktree = await pool.getWorktree(`environment-trial-${candidate.id}`)
					const probe = worktree.environment?.probes.find((entry) => entry.id === candidate.probe?.id)
					if (!candidate.probe) {
						return {
							passed: worktree.environment?.readiness === "ready",
							note: "No probe declared; cache validation and sandbox preparation only.",
						}
					}
					return {
						passed:
							probe?.status === "passed" &&
							worktree.environment?.resolvedCaches.some((cache) => cache.path === candidate.canonicalPath) === true,
						note: probe ? `Trial probe ${probe.status}.` : "Trial receipt has no matching probe record.",
						...(probe?.exitCode === undefined || probe.exitCode === null ? {} : { exitCode: probe.exitCode }),
					}
				} finally {
					await pool.cleanup()
				}
			},
			ask: (candidates, timeoutMs, signal) => askWithTimeout(request.ctx, candidates, timeoutMs, signal),
			persist: (decision) => persistReviewEnvironmentApproval(manager, decision, join(agentDir, "settings.json")),
			cachePath: (root) =>
				join(agentDir, "review", "environment-detection", `${createHash("sha256").update(root).digest("hex")}.json`),
			now: Date.now,
			...overrides,
		}
		try {
			const result = await planReviewEnvironment(
				{
					repository,
					baseSha: request.target.scope.pinned.baseSha,
					headSha: request.target.scope.pinned.headSha,
					contextDir: request.target.scope.contextDir,
					outputDir: request.outputDir,
					checkoutPath: request.target.scope.checkoutPath,
					gitDir,
					...(request.rootDir ? { worktreeRoot: resolve(request.rootDir) } : {}),
					interactive: request.ctx.hasUI && request.executionPolicy?.mode !== "headless",
					settings: request.environment ?? emptySettings(),
					...(planning ? { planning } : {}),
					...(request.signal ? { signal: request.signal } : {}),
				},
				dependencies,
			)
			return { environment: result.settings, gaps: [...(request.environmentValidationGaps ?? []), ...result.gaps] }
		} finally {
			if (locatePool) await locatePool.cleanup()
		}
	}
}

/** Narrow test projection; production uses createReviewEnvironmentPlanner above. */
export const REVIEW_ENVIRONMENT_PLANNER_TESTING = { approvalQuestion, formatSize, detectWithAgent, readBaseFile }
