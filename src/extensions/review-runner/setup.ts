import { realpathSync } from "node:fs"
import { mkdir, open } from "node:fs/promises"
import { isAbsolute, join, normalize, relative, resolve } from "node:path"
import type { BashOperations } from "@earendil-works/pi-coding-agent"
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent"
import { createCommandProcessLifecycleOperations } from "../../shared/command-process-lifecycle.js"
import { DEFAULT_BASH_PROCESS_LIMIT_SECONDS } from "../bash-background/process-registry.js"
import { isDeviceSinkRedirectTarget, parseCommandSegments } from "../permissions/taxonomy.js"
import type { ReviewWorktree } from "./types.js"

export const DEFAULT_REVIEW_SETUP_COMMAND_TIMEOUT_MS = DEFAULT_BASH_PROCESS_LIMIT_SECONDS * 1000

export interface ReviewSetupCommand {
	command: string
	/** Working directory relative to the assigned worktree root. */
	cwd: string
}

export type ReviewSetupDeclaration =
	| { kind: "recipe"; commands: ReviewSetupCommand[] }
	| { kind: "not_needed"; reason: string }
	| { kind: "unavailable"; reason: string }

export interface ReviewExecutedCommand extends ReviewSetupCommand {
	exitCode: number | null
}

export interface ReviewSetupReplayResult {
	status: "prepared" | "failed"
	reason: string
	logPath: string
}

interface ReviewSetupLog {
	write(data: string | Uint8Array): Promise<unknown>
	close(): Promise<void>
}

/** Observe the real Bash boundary, including commands which later background or throw. */
export function createReviewCommandOperations(
	onExecuted?: (execution: { command: string; cwd: string; exitCode: number | null }) => void,
): BashOperations {
	const operations = createCommandProcessLifecycleOperations(createLocalBashOperations(), { processGroup: "owned" })
	return {
		async exec(command, cwd, options) {
			try {
				const result = await operations.exec(command, cwd, options)
				onExecuted?.({ command, cwd, exitCode: result.exitCode })
				return result
			} catch (error) {
				onExecuted?.({ command, cwd, exitCode: null })
				throw error
			}
		},
	}
}

export function normalizeReviewSetupCwd(cwd: string | undefined): string {
	return normalize(cwd || ".").replace(/[\\/]+$/, "") || "."
}

/** Recipes are replayed in several worktrees, so an absolute output path from
 * the orchestrator must never be reused in a different worker. Exact device
 * sinks name process-level streams rather than a worker-owned output file. */
export function hasUnsupportedReviewSetupRedirect(command: string): boolean {
	return parseCommandSegments(command).some((segment) =>
		segment.ops.some((op) => {
			if (![">", ">>", ">|", ">&", "&>", "&>>"].includes(op.op) || !op.target) return false
			if (op.op === ">&" && /^\d+$/.test(op.target)) return false
			return isAbsolute(op.target) && !isDeviceSinkRedirectTarget(op.target)
		}),
	)
}

/** Validate the normalized, worktree-relative cwd persisted by the verified write path. */
export function isNormalizedReviewSetupCwd(cwd: unknown): cwd is string {
	return (
		typeof cwd === "string" &&
		cwd.length > 0 &&
		cwd.length <= 4096 &&
		!isAbsolute(cwd) &&
		normalizeReviewSetupCwd(cwd) === cwd &&
		!cwd.split(/[\\/]/).includes("..")
	)
}

export function resolveReviewSetupCwd(worktree: Pick<ReviewWorktree, "path">, cwd = "."): string {
	if (isAbsolute(cwd)) throw new Error("A setup recipe cwd is absolute; make it relative to the assigned worktree.")
	const root = realpathSync(resolve(worktree.path))
	const resolved = realpathSync(resolve(root, cwd))
	const remainder = relative(root, resolved)
	if (remainder.startsWith("..") || isAbsolute(remainder)) {
		throw new Error("A setup recipe cwd escapes its assigned worktree; run setup inside that worktree.")
	}
	return resolved
}

export function reviewSetupCommandTimeoutMs(
	deadline: number | undefined,
	headroomMs: number,
	now = Date.now(),
): number {
	const remaining = deadline === undefined ? Number.POSITIVE_INFINITY : Math.max(1, deadline - headroomMs - now)
	return Math.max(1, Math.min(DEFAULT_REVIEW_SETUP_COMMAND_TIMEOUT_MS, remaining))
}

function reviewSetupDeadlineReached(deadline: number | undefined, headroomMs: number, now: number): boolean {
	return deadline !== undefined && deadline - headroomMs <= now
}

export function reviewSetupLogPath(worktree: Pick<ReviewWorktree, "scratchDir">): string {
	return join(worktree.scratchDir, "setup.log")
}

async function openReviewSetupLog(logPath: string): Promise<ReviewSetupLog> {
	const handle = await open(logPath, "a", 0o600)
	let failure: unknown
	let tail = Promise.resolve()
	return {
		write(data) {
			if (failure) return Promise.reject(failure)
			const next = tail.then(async () => {
				if (typeof data === "string") await handle.write(data)
				else await handle.write(data)
			})
			// Attach the rejection handler immediately, including unawaited onData writes.
			tail = next.catch((error: unknown) => {
				failure ??= error
			})
			return next
		},
		async close() {
			await tail
			await handle.close()
		},
	}
}

function shortReason(value: unknown): string {
	const text = value instanceof Error ? value.message : String(value)
	return text.replace(/\s+/g, " ").trim().slice(0, 300) || "Unknown setup error."
}

function commandFailure(options: {
	index: number
	timeoutMs: number
	reviewSignal?: AbortSignal
	timeoutSignal: AbortSignal
	error?: unknown
	exitCode?: number | null
}): string {
	if (options.reviewSignal?.aborted) return "Review setup was aborted."
	if (options.timeoutSignal.aborted) return `Command ${options.index + 1} timed out after ${options.timeoutMs} ms.`
	if (options.error !== undefined) return `Command ${options.index + 1} could not run: ${shortReason(options.error)}`
	return `Command ${options.index + 1} exited with status ${options.exitCode ?? "unknown"}.`
}

/** Run a verified recipe without an agent. Each worktree is prepared sequentially;
 * the caller owns cross-worktree pipelining and the total attempt count. */
export async function replayReviewSetupRecipe(
	worktree: ReviewWorktree,
	commands: readonly ReviewSetupCommand[],
	options: {
		deadline?: number
		headroomMs: number
		signal?: AbortSignal
		operations?: BashOperations
		now?: () => number
		/** @internal Deterministic backend/logging seams for unit tests. */
		createOperations?: () => BashOperations
		createLog?: (logPath: string) => Promise<ReviewSetupLog>
	},
): Promise<ReviewSetupReplayResult> {
	const logPath = reviewSetupLogPath(worktree)
	const unsupportedRedirectIndex = commands.findIndex((command) => hasUnsupportedReviewSetupRedirect(command.command))
	if (unsupportedRedirectIndex >= 0) {
		return {
			status: "failed",
			reason: `Command ${unsupportedRedirectIndex + 1} has an unsupported absolute redirect; use a relative path confined to each worktree or an allowed device sink.`,
			logPath,
		}
	}
	await mkdir(worktree.scratchDir, { recursive: true, mode: 0o700 })
	const log = await (options.createLog ?? openReviewSetupLog)(logPath)
	const operations = options.operations ?? options.createOperations?.() ?? createReviewCommandOperations()
	let done = false
	try {
		const now = options.now ?? Date.now
		for (let attempt = 1; attempt <= 2; attempt++) {
			let failure: string | undefined
			for (const [index, command] of commands.entries()) {
				await log.write(
					`\n[attempt ${attempt}; command ${index + 1}/${commands.length}; cwd ${command.cwd}]\n$ ${command.command}\n`,
				)
				if (options.signal?.aborted) {
					failure = "Review setup was aborted before the recipe finished."
					break
				}
				const nowMs = now()
				if (reviewSetupDeadlineReached(options.deadline, options.headroomMs, nowMs)) {
					failure = `Command ${index + 1} timed out before starting because the replay deadline was reached.`
					break
				}
				const timeoutMs = reviewSetupCommandTimeoutMs(options.deadline, options.headroomMs, nowMs)
				const timeout = new AbortController()
				const timer = setTimeout(() => timeout.abort(new Error("Review setup command timed out.")), timeoutMs)
				const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal
				let result: { exitCode: number | null } = { exitCode: null }
				try {
					result = await operations.exec(command.command, resolveReviewSetupCwd(worktree, command.cwd), {
						onData: (data) => {
							void log.write(data)
						},
						signal,
					})
					// Queue behind streamed output and surface any captured write failure.
					await log.write(new Uint8Array())
				} catch (error) {
					failure = commandFailure({
						index,
						timeoutMs,
						reviewSignal: options.signal,
						timeoutSignal: timeout.signal,
						error,
					})
				} finally {
					clearTimeout(timer)
				}
				if (failure) break
				if (result.exitCode !== 0) {
					failure = commandFailure({
						index,
						timeoutMs,
						reviewSignal: options.signal,
						timeoutSignal: timeout.signal,
						exitCode: result.exitCode,
					})
					break
				}
			}
			if (!failure) {
				done = true
				return {
					status: "prepared",
					reason: `Coordinator replay succeeded on attempt ${attempt}.`,
					logPath,
				}
			}
			await log.write(`\n[attempt ${attempt} failed: ${failure}]\n`)
			if (options.signal?.aborted) {
				return { status: "failed", reason: failure, logPath }
			}
			if (attempt === 2) return { status: "failed", reason: `${failure} Retry also failed.`, logPath }
			if (reviewSetupDeadlineReached(options.deadline, options.headroomMs, now())) {
				return {
					status: "failed",
					reason: `${failure} Retry was not started because the replay deadline was reached.`,
					logPath,
				}
			}
			await log.write(`\n[retrying recipe once]\n`)
		}
		throw new Error("Unreachable review setup replay state.")
	} catch (error) {
		return { status: "failed", reason: `Coordinator setup replay failed: ${shortReason(error)}`, logPath }
	} finally {
		if (!done) await log.write("\n[review setup did not complete successfully]\n").catch(() => {})
		await log.close().catch(() => {})
	}
}
