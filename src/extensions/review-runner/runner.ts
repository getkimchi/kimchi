import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import type { Api, Model } from "@earendil-works/pi-ai"
import {
	createBashToolDefinition,
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent"
import {
	type RunOptions,
	type RunResult,
	resumeAgent,
	runAgent,
	type ToolActivity,
} from "../agents/manager/agent-runner.js"
import { prepareAgentSessionFile } from "../agents/manager/session-file.js"
import { addUsage, type LifetimeUsage, type ModelUsage } from "../agents/manager/usage.js"
import type { SubagentType, ThinkingLevel } from "../agents/personas/types.js"
import { createBackgroundBashToolDefinition } from "../bash-background/bash-background-tool.js"
import bashControlExtension from "../bash-background/bash-control-extension.js"
import { createBashControlToolDefinition } from "../bash-background/bash-control-tool.js"
import { bashBackgroundExtension, createBashBackgroundSessionState } from "../bash-background/index.js"
import { writeReviewAgentMetric } from "../review-panel/output.js"
import { STATIC_REVIEW_EXECUTION_GAP_PROMPT } from "../review-panel/prompts.js"
import {
	createReconciliationSubmissionExtension,
	REVIEW_RECONCILIATION_TOOL,
} from "../review-panel/reconciliation-tool.js"
import type { SemanticReconciliation } from "../review-panel/types.js"
import { createReviewSubmitExtension } from "../review-submit/index.js"
import { DEFAULT_WRITER_LIMIT } from "../review-submit/store.js"
import type { ResolvedReviewTarget } from "../review-targets/types.js"
import {
	createReviewAgentMetric,
	isReviewAgentSubmission,
	type ReviewAgentRole,
	type ReviewAgentRunMetric,
} from "./agent-metrics.js"
import {
	createReviewCommandOperations,
	hasUnsupportedReviewSetupRedirect,
	normalizeReviewSetupCwd,
	type ReviewExecutedCommand,
	type ReviewSetupCommand,
	resolveReviewSetupCwd,
} from "./setup.js"
import type { ReviewRevision, ReviewWorktree, ReviewWorktreePool } from "./types.js"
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
	/** Per-agent environment capability; omission retains the review-wide trust decision. */
	execute?: boolean
	type?: SubagentType
	description?: string
	signal?: AbortSignal
	agent?: ReviewAgentOptions
	additionalToolNames?: string[]
	extensionFactories?: RunOptions["extensionFactories"]
	validateReconciliation?: (value: SemanticReconciliation) => Promise<void>
	onSessionPrepared?: (identity: {
		sessionId?: string
		sessionFile?: string
		sessionDir?: string
	}) => void | Promise<void>
}

export interface ReviewAgentResult extends RunResult {
	writer: string
	worktree: ReviewWorktree
	/** Structured output when the orchestrator uses submit_reconciliation. */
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
	/** Review-only implicit executing mode. Explicit modes remain live-inherited. */
	permissionMode?: "auto" | "default"
	/** Review-scoped user consent; enforced semantically by the ordinary classifier. */
	allowInstall?: boolean
	signal?: AbortSignal
	/** Test/integration seam; production uses the real agent runner. */
	spawnAgent?: ReviewAgentSpawner
	/** @internal Deterministic wrap-up seam alongside spawnAgent. */
	resumeAgent?: typeof resumeAgent
}

function combinedSignal(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
	const present = signals.filter((signal): signal is AbortSignal => signal !== undefined)
	return present.length ? AbortSignal.any(present) : undefined
}

const REVIEW_LENS_MAX_TURNS = 80
const REVIEW_FOLLOW_UP_MAX_TURNS = 80
const REVIEW_ORCHESTRATOR_MAX_TURNS = 120
const REVIEW_WRAP_UP_MAX_TURNS = 5
const REVIEW_SUBMISSION_TOOL_NAMES = ["submit_finding", "submit_summary", "submit_reply"] as const
const REVIEW_WRAP_UP_TOOL_NAMES = ["submit_finding", "submit_summary"] as const
const STATIC_REVIEW_TOOL_NAMES = ["read", "grep", "find"] as const

function reviewWrapUpPrompt(execute: boolean): string {
	return `You reached your review turn limit before final submission. Submit verified findings now: call submit_finding once for each verified finding not already submitted in this session, without further investigation. Then call submit_summary as your final action, ${execute ? "including any environment gaps." : `including only genuine static-review environment gaps. ${STATIC_REVIEW_EXECUTION_GAP_PROMPT}`} If there are no unsubmitted verified findings, submit only the summary. Do not read files, run commands, edit files, or perform more review work.`
}

const defaultSpawner: ReviewAgentSpawner = ({ ctx, type, prompt, options }) => runAgent(ctx, type, prompt, options)

function mergeReviewRunResults(initial: RunResult, wrapUp: RunResult): RunResult {
	const models = new Map<string, ModelUsage>()
	for (const entry of [...(initial.modelUsage ?? []), ...(wrapUp.modelUsage ?? [])]) {
		const key = `${entry.provider}\0${entry.model}`
		const existing = models.get(key)
		if (existing) addUsage(existing.usage, entry.usage)
		else models.set(key, { ...entry, usage: { ...entry.usage } })
	}
	const turnsUsed =
		initial.turnsUsed === undefined
			? wrapUp.turnsUsed
			: wrapUp.turnsUsed === undefined
				? initial.turnsUsed
				: initial.turnsUsed + wrapUp.turnsUsed
	const abortReason = wrapUp.abortReason ?? initial.abortReason
	return {
		...initial,
		...wrapUp,
		responseText: wrapUp.responseText || initial.responseText,
		...(turnsUsed === undefined ? {} : { turnsUsed }),
		maxTurns: initial.maxTurns ?? wrapUp.maxTurns,
		...(abortReason === undefined ? {} : { abortReason }),
		wrappedUp: true,
		steered: initial.steered || wrapUp.steered,
		...(initial.modelUsage || wrapUp.modelUsage ? { modelUsage: [...models.values()] } : {}),
	}
}

/** Standard Bash with generic descendant lifecycle ownership, scoped to this
 * reviewer worktree. No review-specific environment or permission wrapper. */
function createReviewBashExtension(cwd: string): (pi: ExtensionAPI) => void {
	return (pi) => {
		pi.registerTool(createBashToolDefinition(cwd, { operations: lifecycleOperations() }))
	}
}

function lifecycleOperations(
	onExecuted?: (execution: { command: string; cwd: string; exitCode: number | null }) => void,
) {
	return createReviewCommandOperations(onExecuted)
}

export interface ReviewOrchestratorRecipeRejection {
	command: ReviewSetupCommand
	reason: "unobserved" | "unsupported_redirect"
}

export class ReviewRunner {
	private readonly runId = randomUUID()
	private metricSequence = 0
	private readonly orchestratorCommands: ReviewExecutedCommand[] = []
	private orchestratorWorktree?: ReviewWorktree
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

	orchestratorRecipeRejections(commands: readonly ReviewSetupCommand[]): ReviewOrchestratorRecipeRejection[] {
		const worktree = this.orchestratorWorktree
		if (!worktree) return commands.map((command) => ({ command, reason: "unobserved" }))
		const rejections: ReviewOrchestratorRecipeRejection[] = []
		for (const command of commands) {
			if (hasUnsupportedReviewSetupRedirect(command.command, worktree, command.cwd)) {
				rejections.push({ command, reason: "unsupported_redirect" })
				continue
			}
			const observed = this.orchestratorCommands.some(
				(executed) =>
					executed.command === command.command &&
					executed.cwd === normalizeReviewSetupCwd(command.cwd) &&
					executed.exitCode === 0,
			)
			if (!observed) rejections.push({ command, reason: "unobserved" })
		}
		return rejections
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

	/** Code owns checkout timing; setup itself stays with the orchestrator. */
	async prepareOrchestration(lensWriters: readonly string[]) {
		const [orchestrator, ...lenses] = await Promise.all([
			this.worktrees.getWorktree("orchestrator", { kind: "orchestrator", revision: "head" }),
			...lensWriters.map((writer) => this.worktrees.getWorktree(writer, { kind: "reviewer", revision: "head" })),
		])
		return { orchestrator, lenses }
	}

	spawnReviewer = (options: SpawnReviewerOptions): Promise<ReviewAgentResult> => {
		return this.spawnLeased({ ...options, agent: { ...options.agent, maxTurns: REVIEW_LENS_MAX_TURNS } })
	}

	spawnOrchestrator = (options: SpawnReviewerOptions): Promise<ReviewAgentResult> => {
		return this.spawnUnleased(
			{ ...options, id: "orchestrator", agent: { ...options.agent, maxTurns: REVIEW_ORCHESTRATOR_MAX_TURNS } },
			"orchestrator",
			"head",
		)
	}

	spawnFollowUp = (options: SpawnReviewerOptions & { revision: ReviewRevision }): Promise<ReviewAgentResult> => {
		return this.spawnUnleased(
			{ ...options, agent: { ...options.agent, maxTurns: REVIEW_FOLLOW_UP_MAX_TURNS } },
			"follow-up",
			options.revision,
		)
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
			const run = this.spawnInWorktree(options, lease.worktree, signal, "lens")
			this.activeRuns.set(options.id, run)
			return await run
		} finally {
			this.active.delete(options.id)
			this.activeRuns.delete(options.id)
			lease.release()
		}
	}

	private async spawnUnleased(
		options: SpawnReviewerOptions,
		role: "orchestrator" | "follow-up",
		revision: ReviewRevision,
	): Promise<ReviewAgentResult> {
		if (this.cleaned) throw new Error("The review runner has been cleaned up.")
		this.assertAvailable(options.id)
		const controller = new AbortController()
		this.active.set(options.id, controller)
		const signal = combinedSignal(this.options.signal, options.signal, controller.signal)
		try {
			const worktree = await this.worktrees.getWorktree(options.id, { kind: role, revision })
			const run = this.spawnInWorktree(options, worktree, signal, role)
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
		role: ReviewAgentRole,
	): Promise<ReviewAgentResult> {
		const reconciliationBridge: { value?: SemanticReconciliation } = {}
		const startedAt = Date.now()
		const runtimeCleanups = new Set<() => void>()
		const onRuntimeCleanupRegistered = (cleanup: () => void) => runtimeCleanups.add(cleanup)
		let firstSubmittedAt: number | undefined
		let acceptedSummary = false
		let sessionId: string | undefined
		let sessionFile = options.agent?.sessionFile
		let sessionDir = options.agent?.sessionDir
		try {
			const parentSessionDir = this.options.ctx.sessionManager.getSessionDir()
			const parentSessionFile = this.options.ctx.sessionManager.getSessionFile()
			const parentSession =
				parentSessionDir && parentSessionFile && existsSync(parentSessionFile)
					? { dir: parentSessionDir, file: parentSessionFile }
					: undefined
			if (!sessionFile && parentSession) {
				sessionDir ??= parentSession.dir
				const prepared = prepareAgentSessionFile(
					parentSession.dir,
					parentSession.file,
					this.options.ctx.cwd,
					`review:${options.id}`,
				)
				sessionId = prepared?.sessionId
				sessionFile = prepared?.sessionFile
			} else if (!sessionFile) {
				const detachedDir = join(resolve(this.options.outputDir), "state", "sessions")
				mkdirSync(detachedDir, { recursive: true })
				const prepared = prepareAgentSessionFile(
					detachedDir,
					undefined,
					this.options.ctx.cwd,
					`review:${options.id}`,
					undefined,
					undefined,
					{ allowDetached: true },
				)
				sessionId = prepared?.sessionId
				sessionFile = prepared?.sessionFile
				sessionDir = detachedDir
			}
			if (sessionFile) sessionDir ??= parentSession?.dir ?? dirname(sessionFile)
		} catch (error) {
			console.warn(
				`[review-runner] Could not prepare a child session file: ${error instanceof Error ? error.message : String(error)}. Continuing without a persisted transcript.`,
			)
		}
		await options.onSessionPrepared?.({ sessionId, sessionFile, sessionDir })
		const execute = options.execute ?? this.options.execute === true
		const permissionMode: RunOptions["permissionMode"] =
			execute && this.options.permissionMode
				? { mode: this.options.permissionMode, source: "runtime", initiatedBy: "system" }
				: undefined
		const userApprovals =
			execute && this.options.allowInstall === true
				? [
						`The user explicitly approved dependency installation for this review when the command runs from the assigned review worktree at ${worktree.path} or a subdirectory. Ordinary cache and toolchain writes required by that installation are covered; unrelated operations and independent risks are not approved.`,
					]
				: undefined
		const writerContext = {
			writer: options.id,
			writerLimit: options.id === "final" ? DEFAULT_WRITER_LIMIT : (this.options.writerLimit ?? DEFAULT_WRITER_LIMIT),
			contextDir: this.options.target.scope.contextDir,
			outputDir: resolve(this.options.outputDir),
		}
		const orchestrator = role === "orchestrator"
		if (orchestrator) this.orchestratorWorktree = worktree
		const commandOperations = lifecycleOperations(
			orchestrator
				? (execution) => {
						const cwd = relative(realpathSync(worktree.path), realpathSync(execution.cwd))
						if (cwd.startsWith("..") || isAbsolute(cwd)) return
						this.orchestratorCommands.push({
							command: execution.command,
							cwd: normalizeReviewSetupCwd(cwd),
							exitCode: execution.exitCode,
						})
					}
				: undefined,
		)
		const background =
			orchestrator && execute
				? { state: createBashBackgroundSessionState(worktree.path), operations: commandOperations }
				: undefined
		const spawnOptions: RunOptions = {
			...options.agent,
			onRuntimeCleanupRegistered,
			onToolActivity: (activity) => {
				if (firstSubmittedAt === undefined && isReviewAgentSubmission(activity)) firstSubmittedAt = Date.now()
				if (activity.toolName === "submit_summary" && isReviewAgentSubmission(activity)) acceptedSummary = true
				options.agent?.onToolActivity?.(activity)
			},
			...(sessionFile ? { sessionFile, sessionDir } : {}),
			pi: this.options.pi,
			cwd: worktree.path,
			workspaceRoots: { checkoutRoot: worktree.path, outputRoots: [worktree.scratchDir] },
			...(permissionMode ? { permissionMode } : {}),
			...(userApprovals ? { userApprovals } : {}),
			signal,
			isolated: true,
			inheritContext: false,
			isolateProjectConfiguration: true,
			additionalToolNames: orchestrator
				? [REVIEW_RECONCILIATION_TOOL, ...(execute ? ["bash_control"] : []), ...(options.additionalToolNames ?? [])]
				: [...REVIEW_SUBMISSION_TOOL_NAMES, ...(options.additionalToolNames ?? [])],
			...(execute ? {} : { toolNames: STATIC_REVIEW_TOOL_NAMES }),
			...(background
				? {
						customTools: [
							defineTool(
								createBackgroundBashToolDefinition(worktree.path, {
									state: background.state,
									operations: background.operations,
									resolveCwd: (cwd) => resolveReviewSetupCwd(worktree, cwd),
								}),
							),
							defineTool(createBashControlToolDefinition(() => background.state)),
						],
					}
				: {}),
			...(orchestrator
				? {
						shouldTerminateAfterTool: (toolName: string) =>
							toolName === REVIEW_RECONCILIATION_TOOL && !!reconciliationBridge.value,
					}
				: {}),
			description: options.description ?? `Review writer ${options.id}`,
			extensionFactories: [
				...(orchestrator
					? [
							createReconciliationSubmissionExtension(reconciliationBridge, {
								...(options.validateReconciliation ? { validate: options.validateReconciliation } : {}),
							}),
						]
					: [createReviewSubmitExtension(writerContext)]),
				...(execute
					? orchestrator
						? [
								(pi: ExtensionAPI) => {
									if (!background) throw new Error("Orchestrator background Bash state is unavailable.")
									bashBackgroundExtension(pi, { state: background.state, operations: background.operations })
								},
								bashControlExtension,
							]
						: [createReviewBashExtension(worktree.path)]
					: []),
				...(options.extensionFactories ?? []),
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
			if (
				role !== "orchestrator" &&
				result.aborted &&
				result.abortReason === "max_turns" &&
				!signal?.aborted &&
				!acceptedSummary
			) {
				const wrapUp = await (this.options.resumeAgent ?? resumeAgent)(result.session, reviewWrapUpPrompt(execute), {
					signal,
					activeToolNames: REVIEW_WRAP_UP_TOOL_NAMES,
					maxTurns: REVIEW_WRAP_UP_MAX_TURNS,
					maxDuration: options.agent?.maxDuration,
					tokenBudget: options.agent?.tokenBudget,
					inactivityTimeout: options.agent?.inactivityTimeout,
					onToolActivity: spawnOptions.onToolActivity,
					onTurnEnd: options.agent?.onTurnEnd,
					onAssistantUsage: options.agent?.onAssistantUsage,
					onCompaction: options.agent?.onCompaction,
					hardTurnLimit: true,
					onRuntimeCleanupRegistered,
				})
				result = mergeReviewRunResults(result, wrapUp)
			}
		} catch (error) {
			await this.persistMetricBestEffort(
				createReviewAgentMetric({
					runId: this.runId,
					sequence: ++this.metricSequence,
					writer: options.id,
					role,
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
		} finally {
			for (const cleanup of runtimeCleanups) {
				try {
					cleanup()
				} catch (error) {
					console.warn(
						`[review-runner] Runtime cleanup for ${options.id} failed: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			}
		}
		sessionId ??= result.session.sessionId
		const metric = createReviewAgentMetric({
			runId: this.runId,
			sequence: ++this.metricSequence,
			writer: options.id,
			role,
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
