import { lstatSync, realpathSync } from "node:fs"
import { mkdir, open } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path"
import type { BashOperations } from "@earendil-works/pi-coding-agent"
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent"
import { createCommandProcessLifecycleOperations } from "../../shared/command-process-lifecycle.js"
import { DEFAULT_BASH_PROCESS_LIMIT_SECONDS } from "../bash-background/process-registry.js"
import {
	isDeviceSinkRedirectTarget,
	isOutputRedirectOperator,
	isStaticRedirectWord,
	parseCommandSegments,
} from "../permissions/taxonomy.js"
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

const REVIEW_SETUP_SHELLS = ["sh", "bash", "dash", "zsh", "ksh"] as const
const MAX_REVIEW_SETUP_EVAL_DEPTH = 3

function isWithinReviewSetupRoot(root: string, candidate: string): boolean {
	const remainder = relative(root, candidate)
	return remainder === "" || (!isAbsolute(remainder) && remainder !== ".." && !remainder.startsWith(`..${sep}`))
}

/** Resolve missing path components through the nearest existing ancestor,
 * rejecting dangling symlinks and filesystem errors instead of guessing. */
function canonicalizeReviewSetupDestination(target: string): string | undefined {
	let ancestor = target
	const missing: string[] = []
	while (true) {
		try {
			lstatSync(ancestor)
		} catch (error) {
			if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") return undefined
			const parent = dirname(ancestor)
			if (parent === ancestor) return undefined
			missing.unshift(basename(ancestor))
			ancestor = parent
			continue
		}
		try {
			return resolve(realpathSync(ancestor), ...missing)
		} catch {
			return undefined
		}
	}
}

function isReviewSetupShell(executable: string): boolean {
	return REVIEW_SETUP_SHELLS.some((shell) => {
		if (!executable.startsWith(shell)) return false
		const version = executable.slice(shell.length)
		return version === "" || /^\d+(?:\.\d+)*$/.test(version)
	})
}

/** Return simple nested shell command text, or null for an unclassified shell
 * invocation. Wrapper tokens such as /usr/bin/env are deliberately covered. */
function nestedReviewSetupShellCommands(tokens: readonly string[]): string[] | null {
	if (tokens[0] === "eval") return tokens.length > 1 ? [tokens.slice(1).join(" ")] : []
	// command/builtin/env can hide eval away from the leading token.
	if (tokens.slice(1).includes("eval")) return null
	const nested: string[] = []
	for (const [index, token] of tokens.entries()) {
		const executable = basename(token).toLowerCase()
		if (
			REVIEW_SETUP_SHELLS.some((shell) => executable.startsWith(shell) && /^\d/.test(executable[shell.length] ?? ""))
		) {
			if (!isReviewSetupShell(executable)) return null
		}
		const args = tokens.slice(index + 1)
		// env -S/--split-string can hide an entire nested shell command.
		if (executable === "env" && args.some((arg) => arg.startsWith("-"))) return null
		if (!isReviewSetupShell(executable)) continue
		if (args.length === 0) continue
		if (args.length === 2 && args[0] === "-c") {
			nested.push(args[1] ?? "")
			continue
		}
		// A shell script without flags does not inline another command string.
		if (!args[0]?.startsWith("-")) continue
		return null
	}
	return nested
}

function hasUnsupportedReviewSetupRedirectAt(
	command: string,
	worktreeRoot: string,
	executionCwd: string,
	depth: number,
): boolean {
	if (depth >= MAX_REVIEW_SETUP_EVAL_DEPTH) return true
	const segments = parseCommandSegments(command)
	// A failed or compound parse can hide an inner redirect from Segment.ops.
	// Keep valid redirect-free setup commands while failing closed on ambiguity.
	if (
		command.includes(">") &&
		segments.some((segment) => segment.tokens.length === 0 && segment.ops.some((op) => op.op === "("))
	) {
		return true
	}
	if (command.includes(">") && segments.some((segment) => ["cd", "pushd", "popd"].includes(segment.tokens[0] ?? ""))) {
		return true
	}
	for (const segment of segments) {
		for (const op of segment.ops) {
			if (!isOutputRedirectOperator(op.op)) continue
			if (!op.target) return true
			if (op.op === ">&" && (op.target === "-" || /^\d+$/.test(op.target))) continue
			if (!op.targetWord || !isStaticRedirectWord(op.targetWord) || op.target.startsWith("~")) return true
			if (isDeviceSinkRedirectTarget(op.target)) continue
			const target = canonicalizeReviewSetupDestination(resolve(executionCwd, op.target))
			if (target === undefined || !isWithinReviewSetupRoot(worktreeRoot, target)) return true
		}
		const nested = nestedReviewSetupShellCommands(segment.tokens)
		if (nested === null) return true
		for (const nestedCommand of nested) {
			if (hasUnsupportedReviewSetupRedirectAt(nestedCommand, worktreeRoot, executionCwd, depth + 1)) return true
		}
	}
	return false
}

/** Every captured or replayed output file must resolve inside the destination
 * worktree. Exact device sinks name process streams, not worker output files. */
export function hasUnsupportedReviewSetupRedirect(
	command: string,
	worktree: Pick<ReviewWorktree, "path">,
	cwd = ".",
): boolean {
	try {
		const worktreeRoot = realpathSync(resolve(worktree.path))
		const executionCwd = resolveReviewSetupCwd(worktree, cwd)
		return hasUnsupportedReviewSetupRedirectAt(command, worktreeRoot, executionCwd, 0)
	} catch {
		return true
	}
}

function unsupportedReviewSetupRedirectReason(index: number): string {
	return `Command ${index + 1} has an unsupported output redirect; every file target must resolve inside the assigned worktree, except an allowed device sink.`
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
					const executionCwd = resolveReviewSetupCwd(worktree, command.cwd)
					// Revalidate every attempt: an earlier recipe step may have replaced
					// a destination ancestor with an escaping symlink.
					if (hasUnsupportedReviewSetupRedirect(command.command, worktree, command.cwd)) {
						failure = unsupportedReviewSetupRedirectReason(index)
					} else {
						result = await operations.exec(command.command, executionCwd, {
							onData: (data) => {
								void log.write(data)
							},
							signal,
						})
						// Queue behind streamed output and surface any captured write failure.
						await log.write(new Uint8Array())
					}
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
