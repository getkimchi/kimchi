import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import type { Api, Model } from "@earendil-works/pi-ai"
import {
	createBashToolDefinition,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent"
import { createCommandProcessLifecycleOperations } from "../../shared/command-process-lifecycle.js"
import { type RunOptions, type RunResult, runAgent, type ToolActivity } from "../agents/manager/agent-runner.js"
import { prepareAgentSessionFile } from "../agents/manager/session-file.js"
import type { LifetimeUsage } from "../agents/manager/usage.js"
import type { SubagentType, ThinkingLevel } from "../agents/personas/types.js"
import { writeReviewAgentMetric } from "../review-panel/output.js"
import {
	createReconciliationSubmissionExtension,
	REVIEW_RECONCILIATION_TOOL,
} from "../review-panel/reconciliation-tool.js"
import type { SemanticReconciliation } from "../review-panel/types.js"
import { createReviewSubmitExtension } from "../review-submit/index.js"
import { DEFAULT_WRITER_LIMIT } from "../review-submit/store.js"
import type { ResolvedReviewTarget } from "../review-targets/types.js"
import { createReviewAgentMetric, isReviewAgentSubmission, type ReviewAgentRunMetric } from "./agent-metrics.js"
import type { ReviewWorktree, ReviewWorktreePool } from "./types.js"
import { createReviewWorktreePool } from "./worktrees.js"

export interface ReviewAgentOptions {
	model?: Model<Api>
	maxTurns?: number
	thinkingLevel?: ThinkingLevel
	inactivityTimeout?: number
	maxDuration?: number
	tokenBudget?: number
	sessionFile?: string
	sessionDir?: string
	onToolActivity?: (activity: ToolActivity) => void
	onTextDelta?: (delta: string, fullText: string) => void
	onSessionCreated?: RunOptions["onSessionCreated"]
	onTurnEnd?: (turnCount: number) => void
	onAssistantUsage?: (usage: LifetimeUsage) => void
	onCompaction?: RunOptions["onCompaction"]
}

export interface SpawnReviewerOptions {
	id: string
	prompt: string
	type?: SubagentType
	description?: string
	signal?: AbortSignal
	agent?: ReviewAgentOptions
}

export interface ReviewAgentResult extends RunResult {
	writer: string
	worktree: ReviewWorktree
	/** Structured output when a verifier uses submit_reconciliation. */
	reconciliation?: SemanticReconciliation
	sessionId?: string
	sessionFile?: string
	metric: ReviewAgentRunMetric
}

export type ReviewAgentSpawner = (request: {
	ctx: ExtensionContext
	type: SubagentType
	prompt: string
	options: RunOptions
}) => Promise<RunResult>

export interface ReviewRunnerOptions {
	ctx: ExtensionContext
	pi: ExtensionAPI
	target: ResolvedReviewTarget
	outputDir: string
	concurrency?: number
	writerLimit?: number
	rootDir?: string
	/** Change-level trust has already been resolved by the command coordinator.
	 * Static is the safe default for direct library callers. */
	execute?: boolean
	signal?: AbortSignal
	/** Test/integration seam; production uses the real agent runner. */
	spawnAgent?: ReviewAgentSpawner
}

function combinedSignal(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
	const present = signals.filter((signal): signal is AbortSignal => signal !== undefined)
	return present.length ? AbortSignal.any(present) : undefined
}

const REVIEW_SUBMISSION_TOOL_NAMES = ["submit_finding", "submit_summary", "submit_reply"] as const
const STATIC_REVIEW_TOOL_NAMES = ["read", "grep", "find"] as const

const defaultSpawner: ReviewAgentSpawner = ({ ctx, type, prompt, options }) => runAgent(ctx, type, prompt, options)

/** Standard Bash with generic descendant lifecycle ownership, scoped to this
 * reviewer worktree. No review-specific environment or permission wrapper. */
function createReviewBashExtension(cwd: string): (pi: ExtensionAPI) => void {
	return (pi) => {
		const operations = createCommandProcessLifecycleOperations(createLocalBashOperations())
		pi.registerTool(createBashToolDefinition(cwd, { operations }))
	}
}

export class ReviewRunner {
	private readonly runId = randomUUID()
	private metricSequence = 0
	private readonly active = new Map<string, AbortController>()
	private readonly activeRuns = new Map<string, Promise<ReviewAgentResult>>()
	private cleanupPromise?: Promise<void>
	private cleaned = false

	private constructor(
		private readonly options: ReviewRunnerOptions,
		readonly worktrees: ReviewWorktreePool,
	) {}

	static async create(options: ReviewRunnerOptions): Promise<ReviewRunner> {
		let worktrees: ReviewWorktreePool | undefined
		let poolCreationStarted = false
		try {
			const writerLimit = options.writerLimit ?? DEFAULT_WRITER_LIMIT
			if (!Number.isSafeInteger(writerLimit) || writerLimit < 1 || writerLimit > 1000) {
				throw new Error("Review writer limit must be a decimal integer from 1 to 1000.")
			}
			poolCreationStarted = true
			worktrees = await createReviewWorktreePool({
				target: options.target,
				rootDir: options.rootDir,
				outputDir: options.outputDir,
				concurrency: options.concurrency,
				signal: options.signal,
			})
			return new ReviewRunner(options, worktrees)
		} catch (error) {
			if (worktrees) await worktrees.cleanup().catch(() => {})
			else if (!poolCreationStarted) await options.target.cleanup().catch(() => {})
			throw error
		}
	}

	get activeReviewers(): readonly string[] {
		return [...this.active.keys()]
	}

	cancelReviewer(id: string, reason?: unknown): boolean {
		const controller = this.active.get(id)
		if (!controller) return false
		controller.abort(reason)
		return true
	}

	cancelActiveReviewers(reason?: unknown): void {
		for (const controller of this.active.values()) controller.abort(reason)
	}

	spawnReviewer = (options: SpawnReviewerOptions): Promise<ReviewAgentResult> => {
		return this.spawnLeased(options)
	}

	spawnVerifier = (options: SpawnReviewerOptions): Promise<ReviewAgentResult> => {
		return this.spawnUnleased({ ...options, id: options.id || "verifier" }, "verifier")
	}

	private async spawnLeased(options: SpawnReviewerOptions): Promise<ReviewAgentResult> {
		if (this.cleaned) throw new Error("The review runner has been cleaned up.")
		this.assertAvailable(options.id)
		const controller = new AbortController()
		this.active.set(options.id, controller)
		const signal = combinedSignal(this.options.signal, options.signal, controller.signal)
		let lease: Awaited<ReturnType<ReviewWorktreePool["leaseReviewer"]>>
		try {
			lease = await this.worktrees.leaseReviewer(options.id, { signal })
		} catch (error) {
			this.active.delete(options.id)
			throw error
		}
		try {
			const run = this.spawnInWorktree(options, lease.worktree, signal)
			this.activeRuns.set(options.id, run)
			return await run
		} finally {
			this.active.delete(options.id)
			this.activeRuns.delete(options.id)
			lease.release()
		}
	}

	private async spawnUnleased(options: SpawnReviewerOptions, kind: "verifier"): Promise<ReviewAgentResult> {
		if (this.cleaned) throw new Error("The review runner has been cleaned up.")
		this.assertAvailable(options.id)
		const controller = new AbortController()
		this.active.set(options.id, controller)
		const signal = combinedSignal(this.options.signal, options.signal, controller.signal)
		try {
			const worktree = await this.worktrees.getWorktree(options.id, { kind, revision: "head" })
			const run = this.spawnInWorktree(options, worktree, signal, "verifier")
			this.activeRuns.set(options.id, run)
			return await run
		} finally {
			this.active.delete(options.id)
			this.activeRuns.delete(options.id)
		}
	}

	private assertAvailable(id: string): void {
		if (!/^[A-Za-z0-9_-]+$/.test(id))
			throw new Error("Reviewer writer IDs may contain only letters, digits, underscores, or hyphens.")
		if (this.active.has(id)) throw new Error(`Reviewer "${id}" is already active.`)
	}

	private async spawnInWorktree(
		options: SpawnReviewerOptions,
		worktree: ReviewWorktree,
		signal: AbortSignal | undefined,
		kind?: "verifier",
	): Promise<ReviewAgentResult> {
		const reconciliationBridge: { value?: SemanticReconciliation } = {}
		const startedAt = Date.now()
		let firstSubmittedAt: number | undefined
		let sessionId: string | undefined
		let sessionFile: string | undefined
		let sessionDir: string | undefined
		try {
			const parentSessionDir = this.options.ctx.sessionManager.getSessionDir()
			const parentSessionFile = this.options.ctx.sessionManager.getSessionFile()
			if (parentSessionDir && parentSessionFile && existsSync(parentSessionFile)) {
				const role = kind === "verifier" ? "review:reconciliation" : `review:${options.id}`
				const prepared = prepareAgentSessionFile(parentSessionDir, parentSessionFile, this.options.ctx.cwd, role)
				sessionId = prepared?.sessionId
				sessionFile = prepared?.sessionFile
				sessionDir = parentSessionDir
			}
		} catch (error) {
			console.warn(
				`[review-runner] Could not prepare a child session file: ${error instanceof Error ? error.message : String(error)}. Continuing without a persisted transcript.`,
			)
		}
		const execute = this.options.execute === true
		const writerContext = {
			writer: options.id,
			writerLimit: options.id === "final" ? DEFAULT_WRITER_LIMIT : (this.options.writerLimit ?? DEFAULT_WRITER_LIMIT),
			contextDir: this.options.target.scope.contextDir,
			outputDir: resolve(this.options.outputDir),
		}
		const spawnOptions: RunOptions = {
			...options.agent,
			onToolActivity: (activity) => {
				if (firstSubmittedAt === undefined && isReviewAgentSubmission(activity)) firstSubmittedAt = Date.now()
				options.agent?.onToolActivity?.(activity)
			},
			...(sessionFile ? { sessionFile, sessionDir } : {}),
			pi: this.options.pi,
			cwd: worktree.path,
			signal,
			isolated: true,
			inheritContext: false,
			isolateProjectConfiguration: true,
			additionalToolNames:
				kind === "verifier"
					? [...REVIEW_SUBMISSION_TOOL_NAMES, REVIEW_RECONCILIATION_TOOL]
					: REVIEW_SUBMISSION_TOOL_NAMES,
			...(execute ? {} : { toolNames: STATIC_REVIEW_TOOL_NAMES }),
			description: options.description ?? `Review writer ${options.id}`,
			extensionFactories: [
				createReviewSubmitExtension(writerContext),
				...(execute ? [createReviewBashExtension(worktree.path)] : []),
				...(kind === "verifier" ? [createReconciliationSubmissionExtension(reconciliationBridge)] : []),
			],
		}
		let result: RunResult
		try {
			result = await (this.options.spawnAgent ?? defaultSpawner)({
				ctx: this.options.ctx,
				type: options.type ?? "General-Purpose",
				prompt: options.prompt,
				options: spawnOptions,
			})
		} catch (error) {
			await this.persistMetricBestEffort(
				createReviewAgentMetric({
					runId: this.runId,
					sequence: ++this.metricSequence,
					writer: options.id,
					...(kind ? { kind } : {}),
					worktree,
					...(sessionId ? { sessionId } : {}),
					...(sessionFile ? { sessionFile } : {}),
					startedAt,
					endedAt: Date.now(),
					...(firstSubmittedAt === undefined ? {} : { firstSubmittedAt }),
					error,
				}),
			)
			throw error
		}
		const metric = createReviewAgentMetric({
			runId: this.runId,
			sequence: ++this.metricSequence,
			writer: options.id,
			...(kind ? { kind } : {}),
			worktree,
			...(sessionId ? { sessionId } : {}),
			...(sessionFile ? { sessionFile } : {}),
			startedAt,
			endedAt: Date.now(),
			...(firstSubmittedAt === undefined ? {} : { firstSubmittedAt }),
			result,
		})
		await this.persistMetricBestEffort(metric)
		return {
			...result,
			writer: options.id,
			worktree,
			...(sessionId ? { sessionId } : {}),
			...(sessionFile ? { sessionFile } : {}),
			metric,
			...(reconciliationBridge.value === undefined ? {} : { reconciliation: reconciliationBridge.value }),
		}
	}

	private async persistMetricBestEffort(metric: ReviewAgentRunMetric): Promise<void> {
		try {
			await writeReviewAgentMetric(this.options.outputDir, metric)
		} catch (error) {
			const code =
				typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
					? ` (${error.code.slice(0, 32)})`
					: ""
			console.warn(
				`[review-runner] Could not save metrics for ${metric.writer.slice(0, 80)} attempt ${metric.sequence}${code}; continuing without this metric.`,
			)
		}
	}

	cleanup = (): Promise<void> => {
		if (this.cleanupPromise) return this.cleanupPromise
		this.cleaned = true
		const operation = (async () => {
			this.cancelActiveReviewers(new Error("Review runner cleanup requested"))
			await Promise.allSettled([...this.activeRuns.values()])
			await this.worktrees.cleanup()
		})()
		this.cleanupPromise = operation.catch((error) => {
			this.cleanupPromise = undefined
			throw error
		})
		return this.cleanupPromise
	}
}
