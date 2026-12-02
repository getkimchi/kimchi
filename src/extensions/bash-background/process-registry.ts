/**
 * Process registry for background bash execution.
 *
 * Spawns a command via an injected `BashOperations` (upstream
 * `createLocalBashOperations` in production) and keeps it running
 * independently of the agent loop. The bash tool's `execute` resolves at
 * the command's one-time initial handoff with an incremental output
 * snapshot plus the handle; the process stays tracked and its exit is
 * delivered automatically (see `./review-coordinator.ts` for the bounded
 * waits of explicit `bash_control` calls).
 *
 * Design notes:
 *  - The registry does NOT resolve on process exit. `ops.exec` is started
 *    without an upstream `timeout` (the registry owns one absolute
 *    harness safety limit), and its promise is captured per entry so
 *    callers can race a handoff/review timer against natural exit via
 *    `whenExited`.
 *  - Killing is delegated to upstream: aborting the entry's
 *    `AbortController` triggers `killProcessTree` inside `exec` (see
 *    `createLocalBashOperations`), so detached grandchildren are reaped
 *    consistently with the synchronous bash path.
 *  - Output is held in a bounded ring buffer (last `maxBufferBytes`),
 *    so long-running commands cannot grow memory unbounded. Incremental
 *    snapshots (`snapshotSince`) return only output not yet delivered to
 *    the model, accounting for bytes evicted from the ring.
 *  - Each entry has an absolute wall-clock safety deadline
 *    (`limitSeconds` after spawn). When it passes, the registry
 *    auto-kills the process (reason `"safety-limit"`) so a forgotten
 *    process is deterministically bounded. The limit is configured by
 *    the human/operator (`--bash-process-limit`), never by the model.
 *
 * This module is intentionally free of any `ExtensionAPI` dependency so it
 * can be unit-tested with a fake `BashOperations`. The owning extension
 * (see `./index.ts`) instantiates one registry per session and wires
 * `session_shutdown` → `shutdown()`.
 */

import { randomBytes, randomUUID } from "node:crypto"
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type BashOperations, type TruncationResult, truncateTail } from "@earendil-works/pi-coding-agent"

/** Default ring-buffer capacity (bytes) kept per running process. */
export const DEFAULT_MAX_BUFFER_BYTES = 65_536

/** Default tail-window size (bytes) returned for running snapshots. */
export const DEFAULT_TAIL_BYTES = 8192

/**
 * Universal absolute safety limit (seconds) applied to every background
 * process when the operator did not pass `--bash-process-limit`. This is
 * a product policy (one hour), not a per-command runtime prediction.
 */
export const DEFAULT_BASH_PROCESS_LIMIT_SECONDS = 3600

/** Kill reason for a stop that bash_control asked for. The default reason. */
export const STOP_REASON = "stop"

/** Kill reason when the tool call that waits on a command is aborted. */
export const ABORTED_REASON = "aborted"

/** Kill reason when a foreground command passes its timeout. */
export const TIMEOUT_REASON = "timeout"

/** Reason recorded when the harness safety limit kills a process. */
export const SAFETY_LIMIT_REASON = "safety-limit"

/** Kill reason for a stop the user asked for. Its exit must not wake the model. */
export const USER_STOP_REASON = "user-stop"

/** Why the registry killed a process. */
export type KillReason =
	| typeof STOP_REASON
	| typeof ABORTED_REASON
	| typeof TIMEOUT_REASON
	| typeof SAFETY_LIMIT_REASON
	| typeof USER_STOP_REASON

/** Reason reported for a handle the registry does not know. */
export const UNKNOWN_REASON = "unknown"

/**
 * Inline output budget for terminal results. Output beyond either limit is
 * cut to its tail inline, and the complete output is kept in the process
 * log file (created as soon as output exceeds the budget, or at handoff).
 * Sized from trace data: the 99th-percentile bash result is ~6 KB, so the
 * budget leaves nearly every result untouched while making unfiltered
 * output safe to request (no need to pipe through head/tail).
 */
export const INLINE_OUTPUT_MAX_BYTES = 8 * 1024

/** Inline line budget for terminal results (see INLINE_OUTPUT_MAX_BYTES). */
export const INLINE_OUTPUT_MAX_LINES = 200

/** Bounded display history for completed commands. */
export const MAX_COMPLETED_PROCESSES = 100

export type ProcessState = "running" | "stopped" | "exited"

export interface SpawnOptions {
	toolCallId?: string
	description?: string
	/** Absolute safety limit in seconds; the process is killed when it is still running this long after spawn. */
	limitSeconds: number
	/** Max bytes retained in the output ring buffer. */
	maxBufferBytes?: number
}

/**
 * Collapse a command into a single-line, whitespace-normalized, bounded
 * summary safe to repeat in status lines and review messages. Never
 * re-sends an entire heredoc or environment payload to the model.
 */
export function summarizeCommand(command: string, maxLength = 96): string {
	const collapsed = command.replace(/\s+/g, " ").trim()
	if (collapsed.length <= maxLength) return collapsed
	return `${collapsed.slice(0, Math.max(0, maxLength - 1))}…`
}

export interface TailSnapshot {
	/** UTF-8 decode of the last `bytes` of output. */
	text: string
	/** Raw bytes retained after skipping leading UTF-8 fragments, including an incomplete trailing character. */
	bytes: number
	state: ProcessState
	exitCode: number | null
	/** Why the process stopped: a KillReason, or UNKNOWN_REASON for an unknown
	 *  handle. A failed exec stores its error message, so this stays a string. */
	reason: string | null
}

/**
 * Incremental output snapshot: only bytes appended to the stream since
 * the cursor last delivered to the model, plus eviction accounting.
 */
export interface IncrementalSnapshot {
	/** UTF-8 decode of the retained unseen output (empty when nothing new). */
	text: string
	/** Cursor to pass to the next snapshot once this one is delivered. */
	nextCursor: number
	/** Total stream bytes appended since the delivered cursor (including evicted). */
	newBytes: number
	/**
	 * Unseen bytes NOT included in `text` (contained in `newBytes`): bytes
	 * the ring buffer already evicted, plus older unseen bytes skipped
	 * because the retained unseen range exceeds the snapshot cap. The
	 * cursor advances past them on delivery, so they only reappear via the
	 * final truncation/spill path.
	 */
	omittedBytes: number
	/** Total stream bytes appended since spawn. */
	totalBytes: number
	/** Path of the complete output log, once one exists (see `persistOutput`). */
	logPath?: string
	state: ProcessState
	exitCode: number | null
	reason: string | null
}

/** Detached, immutable display data. Reading it never changes process ownership. */
export interface ProcessDisplaySnapshot {
	readonly handle: string
	readonly command: string
	readonly cwd: string
	readonly toolCallId?: string
	readonly description?: string
	readonly startedAt: number
	readonly observedAt: number
	readonly finishedAt?: number
	readonly lastOutputAt?: number
	readonly deadlineMs: number
	readonly state: ProcessState
	readonly exitCode: number | null
	readonly reason: string | null
	readonly output: string
	/** Raw tail bytes; includes an incomplete trailing character awaiting more output. */
	readonly outputBytes: number
	/** Source bytes before the retained tail, including skipped leading UTF-8 fragments. */
	readonly omittedBytes: number
}

/** Full output snapshot for final results (mirrors upstream OutputSnapshot). */
export interface FinalSnapshot {
	/** Full output text (truncated to upstream limits). */
	content: string
	/** Truncation info (matches upstream TruncationResult). */
	truncation?: TruncationResult
	/** Path to the complete spilled output; await remove() or shutdown() before reading it. */
	fullOutputPath?: string
	state: ProcessState
	exitCode: number | null
	reason: string | null
}

interface CompletedProcessSnapshot {
	final: FinalSnapshot
	display: ProcessDisplaySnapshot
	deadlineSeconds: number
}

interface OutputSnapshot {
	content: string
	truncation: TruncationResult
	fullOutputPath?: string
}

function defaultTempFilePath(prefix: string): string {
	return join(tmpdir(), `${prefix}-${randomBytes(8).toString("hex")}.log`)
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf-8")
}

/**
 * Index where the last `maxLines` lines of `text` begin (0 when it already
 * fits). A trailing newline terminates the last line; it does not start one.
 */
export function tailLinesStart(text: string, maxLines: number): number {
	let newlines = 0
	const end = text.endsWith("\n") ? text.length - 1 : text.length
	for (let i = end - 1; i >= 0; i--) {
		if (text[i] === "\n" && ++newlines === maxLines) return i + 1
	}
	return 0
}

/**
 * Drop the first `byteCount` bytes of `text`, advancing past any split
 * UTF-8 continuation bytes so the result never starts mid-character.
 */
function sliceBufferText(text: string, byteCount: number): string {
	const buffer = Buffer.from(text, "utf-8")
	if (byteCount >= buffer.length) return ""
	let start = Math.max(0, byteCount)
	while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++
	return buffer.subarray(start).toString("utf-8")
}

class OutputAccumulator {
	private readonly maxLines: number
	private readonly maxBytes: number
	private readonly maxRollingBytes: number
	private readonly tempFilePrefix: string
	private readonly decoder = new TextDecoder()
	private rawChunks: Buffer[] = []
	private tailText = ""
	private tailBytes = 0
	private tailStartsAtLineBoundary = true
	private totalRawBytes = 0
	private totalDecodedBytes = 0
	private completedLines = 0
	private totalLines = 0
	private hasOpenLine = false
	private finished = false
	private tempFilePath: string | undefined
	private tempFileStream: WriteStream | undefined
	private tempFileError: Error | undefined

	constructor(options: { maxLines?: number; maxBytes?: number; tempFilePrefix?: string } = {}) {
		this.maxLines = options.maxLines ?? 2000
		this.maxBytes = options.maxBytes ?? 50 * 1024
		this.maxRollingBytes = Math.max(this.maxBytes * 2, 1)
		this.tempFilePrefix = options.tempFilePrefix ?? "pi-output"
	}

	append(data: Buffer): void {
		if (this.finished) throw new Error("Cannot append to a finished output accumulator")
		this.totalRawBytes += data.length
		this.appendDecodedText(this.decoder.decode(data, { stream: true }))
		if (this.tempFileStream || this.shouldUseTempFile()) {
			this.ensureTempFile()
			this.writeTempFile(data)
			return
		}
		if (data.length > 0) this.rawChunks.push(data)
	}

	finish(): void {
		if (this.finished) return
		this.finished = true
		this.appendDecodedText(this.decoder.decode())
		if (this.shouldUseTempFile()) this.ensureTempFile()
	}

	snapshot(options: { persistIfTruncated?: boolean } = {}): OutputSnapshot {
		const tailTruncation = truncateTail(this.getSnapshotText(), {
			maxLines: this.maxLines,
			maxBytes: this.maxBytes,
		})
		const truncated = this.totalLines > this.maxLines || this.totalDecodedBytes > this.maxBytes
		const truncatedBy = truncated
			? (tailTruncation.truncatedBy ?? (this.totalDecodedBytes > this.maxBytes ? "bytes" : "lines"))
			: null
		const truncation = {
			...tailTruncation,
			truncated,
			truncatedBy,
			totalLines: this.totalLines,
			totalBytes: this.totalDecodedBytes,
			maxLines: this.maxLines,
			maxBytes: this.maxBytes,
		}
		if (options.persistIfTruncated && truncation.truncated) this.ensureTempFile()
		return { content: truncation.content, truncation, fullOutputPath: this.tempFilePath }
	}

	/** Path of the complete output log, or undefined while output is still memory-only. */
	get path(): string | undefined {
		return this.tempFilePath
	}

	/**
	 * Start the complete output log now (idempotent): buffered chunks are
	 * written first, so the log holds every byte from the start.
	 */
	persist(): string {
		return this.ensureTempFile()
	}

	async closeTempFile(): Promise<void> {
		if (!this.tempFileStream) {
			if (this.tempFileError) throw this.tempFileError
			return
		}
		const stream = this.tempFileStream
		this.tempFileStream = undefined
		if (this.tempFileError) {
			stream.destroy()
			throw this.tempFileError
		}
		await new Promise<void>((resolve, reject) => {
			const onError = (error: Error) => {
				stream.off("finish", onFinish)
				reject(error)
			}
			const onFinish = () => {
				stream.off("error", onError)
				resolve()
			}
			stream.once("error", onError)
			stream.once("finish", onFinish)
			stream.end()
		})
		if (this.tempFileError) throw this.tempFileError
	}

	private appendDecodedText(text: string): void {
		if (text.length === 0) return
		const bytes = byteLength(text)
		this.totalDecodedBytes += bytes
		this.tailText += text
		this.tailBytes += bytes
		if (this.tailBytes > this.maxRollingBytes * 2) this.trimTail()

		let newlines = 0
		let lastNewline = -1
		for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
			newlines++
			lastNewline = i
		}
		if (newlines === 0) {
			this.hasOpenLine = true
		} else {
			this.completedLines += newlines
			const tail = text.slice(lastNewline + 1)
			this.hasOpenLine = tail.length > 0
		}
		this.totalLines = this.completedLines + (this.hasOpenLine ? 1 : 0)
	}

	private trimTail(): void {
		const buffer = Buffer.from(this.tailText, "utf-8")
		if (buffer.length <= this.maxRollingBytes) {
			this.tailBytes = buffer.length
			return
		}
		let start = buffer.length - this.maxRollingBytes
		while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++
		this.tailStartsAtLineBoundary = start === 0 ? this.tailStartsAtLineBoundary : buffer[start - 1] === 0x0a
		this.tailText = buffer.subarray(start).toString("utf-8")
		this.tailBytes = byteLength(this.tailText)
	}

	private getSnapshotText(): string {
		if (this.tailStartsAtLineBoundary) return this.tailText
		const firstNewline = this.tailText.indexOf("\n")
		return firstNewline === -1 ? this.tailText : this.tailText.slice(firstNewline + 1)
	}

	private shouldUseTempFile(): boolean {
		return (
			this.totalRawBytes > this.maxBytes || this.totalDecodedBytes > this.maxBytes || this.totalLines > this.maxLines
		)
	}

	private ensureTempFile(): string {
		if (this.tempFilePath) return this.tempFilePath
		const path = defaultTempFilePath(this.tempFilePrefix)
		this.tempFilePath = path
		mkdirSync(tmpdir(), { recursive: true })
		this.tempFileStream = createWriteStream(path)
		this.tempFileStream.on("error", (error) => {
			this.tempFileError ??= error
		})
		for (const chunk of this.rawChunks) this.writeTempFile(chunk)
		this.rawChunks = []
		return path
	}

	private writeTempFile(data: Buffer): void {
		if (!this.tempFileError) this.tempFileStream?.write(data)
	}
}

export interface ProcessEntry {
	readonly command: string
	readonly toolCallId?: string
	readonly description?: string
	finishedAt?: number
	readonly handle: string
	/** Wall-clock ms (Date.now()) when the process was spawned. Used to report elapsed time. */
	readonly spawnedAtMs: number
	state: ProcessState
	exitCode: number | null
	reason: string | null
	/** Single-line, bounded command summary shown in status/review text. */
	readonly commandSummary: string
	/** Working directory the process was spawned in. */
	readonly cwd: string
	/** Absolute wall-clock ms when the safety limit kills the process. */
	deadlineMs: number
	/** Total seconds granted to the process (the configured safety limit). */
	deadlineSeconds: number
	/** Wall-clock ms of the most recent output byte, or undefined when silent. */
	lastOutputAtMs: number | undefined
	/** Absolute stream offset (bytes) last delivered to the model. */
	deliveredCursor: number
	readonly buffer: OutputRingBuffer
	readonly accumulator: OutputAccumulator
	readonly controller: AbortController
	/** True while some collector has atomically claimed this entry's terminal result. */
	terminalClaimed: boolean
	execPromise: Promise<{ exitCode: number | null }>
	deadlineTimer: NodeJS.Timeout | undefined
}

/**
 * Bounded byte ring buffer. Keeps at most `capacity` bytes, dropping whole
 * leading chunks when over capacity (and truncating the head of a single
 * over-sized chunk). `snapshot(maxBytes)` returns the last `maxBytes`
 * bytes as a UTF-8 string.
 *
 * Snapshot boundaries exclude partial UTF-8 characters, including a trailing
 * sequence whose remaining bytes have not arrived yet.
 */
export class OutputRingBuffer {
	private chunks: Buffer[] = []
	private totalBytes = 0
	readonly capacity: number
	/** Absolute count of bytes ever appended (never decreases on eviction). */
	private appended = 0

	constructor(capacity: number = DEFAULT_MAX_BUFFER_BYTES) {
		this.capacity = Math.max(0, Math.floor(capacity))
	}

	append(data: Buffer): void {
		if (data.length === 0 || this.capacity === 0) return
		this.chunks.push(data)
		this.totalBytes += data.length
		this.appended += data.length
		this.evict()
	}

	/** Total bytes ever appended to the stream (absolute cursor end). */
	get appendedBytes(): number {
		return this.appended
	}

	/** Absolute stream offset of the first retained byte (bytes evicted). */
	get retainedStartOffset(): number {
		return this.appended - this.totalBytes
	}

	private evict(): void {
		// Drop whole leading chunks until at or under capacity (keep at least
		// the most recent chunk so a single huge write still yields a tail).
		while (this.totalBytes > this.capacity && this.chunks.length > 1) {
			const head = this.chunks[0] as Buffer
			this.chunks.shift()
			this.totalBytes -= head.length
		}
		// If the sole remaining chunk still exceeds capacity, keep its tail.
		if (this.totalBytes > this.capacity && this.chunks.length === 1) {
			const excess = this.totalBytes - this.capacity
			const only = this.chunks[0] as Buffer
			this.chunks[0] = only.subarray(excess)
			this.totalBytes = this.capacity
		}
	}

	snapshot(maxBytes: number = DEFAULT_TAIL_BYTES): { text: string; bytes: number } {
		const limit = Math.min(maxBytes, this.totalBytes)
		if (limit <= 0) return { text: "", bytes: 0 }
		const result = Buffer.alloc(limit)
		let remaining = limit
		for (let i = this.chunks.length - 1; i >= 0 && remaining > 0; i--) {
			const chunk = this.chunks[i] as Buffer
			const take = Math.min(chunk.length, remaining)
			chunk.copy(result, remaining - take, chunk.length - take, chunk.length)
			remaining -= take
		}
		let start = 0
		while (start < result.length && (result[start] & 0xc0) === 0x80) start++
		const text = new TextDecoder().decode(result.subarray(start), { stream: true })
		return { text, bytes: result.length - start }
	}

	/**
	 * Snapshot up to `maxBytes` of retained output starting AT absolute
	 * stream offset `startOffset` (clamped to the retained range). Unlike
	 * `snapshot` — which always returns the NEWEST bytes — this walks
	 * forward from a specific offset so incremental snapshots can begin
	 * exactly at the unseen cursor rather than at the ring's tail.
	 */
	snapshotRange(startOffset: number, maxBytes: number): { text: string; bytes: number } {
		const start = Math.max(0, Math.max(Math.floor(startOffset), this.retainedStartOffset))
		const limit = Math.min(Math.max(0, Math.floor(maxBytes)), this.appended - start)
		if (limit <= 0) return { text: "", bytes: 0 }
		const result = Buffer.alloc(limit)
		let chunkStart = this.retainedStartOffset
		let written = 0
		for (const chunk of this.chunks) {
			const chunkEnd = chunkStart + chunk.length
			const copyFrom = Math.max(chunkStart, start)
			const copyTo = Math.min(chunkEnd, start + limit)
			if (copyFrom < copyTo) {
				chunk.copy(result, written, copyFrom - chunkStart, copyTo - chunkStart)
				written += copyTo - copyFrom
			}
			chunkStart = chunkEnd
		}
		let leading = 0
		while (leading < written && (result[leading] & 0xc0) === 0x80) leading++
		return {
			text: new TextDecoder().decode(result.subarray(leading, written), { stream: true }),
			bytes: written - leading,
		}
	}

	clear(): void {
		this.chunks = []
		this.totalBytes = 0
	}

	get length(): number {
		return this.totalBytes
	}
}

export interface ProcessRegistry {
	/** Spawn a command in the background; returns the handle synchronously. */
	spawn(
		ops: BashOperations,
		command: string,
		cwd: string,
		env: NodeJS.ProcessEnv | undefined,
		opts: SpawnOptions,
	): string
	/** Tail-window snapshot of accumulated output + current state. */
	snapshotTail(handle: string, maxBytes?: number): TailSnapshot
	/**
	 * Incremental snapshot of unseen output since the entry's delivered
	 * cursor, capped at `maxBytes` of retained text and its last `maxLines`
	 * lines (both default to the inline output budget). Pure: does NOT advance
	 * the cursor — call `markDelivered` once the snapshot is part of an
	 * authoritative result or message.
	 */
	snapshotSince(handle: string, maxBytes?: number, maxLines?: number): IncrementalSnapshot
	/** Advance the entry's delivered cursor after an authoritative delivery. */
	markDelivered(handle: string, cursor: number): void
	displaySnapshot(handle: string, maxBytes?: number): ProcessDisplaySnapshot | undefined
	listDisplaySnapshots(maxBytes?: number): readonly ProcessDisplaySnapshot[]
	/** Initial + settled terminal snapshots; removal/shutdown detach observers. */
	observeDisplay(handle: string, listener: (snapshot: ProcessDisplaySnapshot) => void, maxBytes?: number): () => void
	/**
	 * Start the process's complete output log now (idempotent) and return
	 * its path. Called at handoff so every backgrounded command has a
	 * greppable log from the moment the model receives its handle.
	 */
	persistOutput(handle: string): string | undefined
	/** Full output snapshot (truncated + temp-file spill, like upstream). */
	finalSnapshot(handle: string, fullOutput?: boolean): FinalSnapshot | undefined
	/** Final result for a recently removed command, until eviction or session shutdown. */
	completedSnapshot(handle: string): CompletedProcessSnapshot | undefined
	/** Kill a running process and await abort settlement. `reason` defaults to STOP_REASON. */
	kill(handle: string, reason?: KillReason): Promise<void>
	/** Promise that resolves with the exit code when the process ends. */
	whenExited(handle: string): Promise<{ exitCode: number | null }>
	/** Read-only entry state, or undefined if unknown. */
	getEntry(handle: string): Readonly<ProcessEntry> | undefined
	/** Every tracked handle (running or terminal-not-yet-removed). */
	handles(): readonly string[]
	/**
	 * Atomically claim the right to collect `handle`'s terminal result
	 * (first collector wins). Returns false when the entry is gone or
	 * another collector already claimed it — every terminal path (control
	 * call stops/sweeps, unattended-exit notifications, backstops) MUST
	 * claim BEFORE awaiting anything, so parallel collectors cannot both
	 * deliver the same result. The claim clears when the entry is removed;
	 * `releaseTerminal` returns it for a claiming path that backed out.
	 */
	claimTerminal(handle: string): boolean
	/** Release a terminal-collection claim without removing the entry. */
	releaseTerminal(handle: string): void
	/** Remove an entry, keeping any reported spill file readable until shutdown. */
	remove(handle: string): Promise<void>
	/** Number of tracked processes still running. */
	runningCount(): number
	/**
	 * Observe the running-process count: `listener` fires with the new count
	 * whenever a spawn, kill, or exit changes it. Returns an unsubscribe.
	 */
	onRunningCountChange(listener: (count: number) => void): () => void
	/** Kill every still-running entry and clear the registry. */
	shutdown(): Promise<void>
	/** Number of entries currently tracked. */
	readonly size: number
}

/**
 * How far back (bytes) `snapshotSince` looks for the last line boundary
 * when adding the small already-delivered overlap that keeps mid-line
 * snapshots readable.
 */
const SNAPSHOT_OVERLAP_WINDOW_BYTES = 256

/**
 * Elapsed whole seconds since `spawnedAtMs`, floored at zero so a clock
 * skew can never produce a negative duration. Reads Date.now() directly so
 * tests can control it with fake system time.
 */
export function elapsedSecondsSince(spawnedAtMs: number): number {
	return Math.max(0, Math.floor((Date.now() - spawnedAtMs) / 1000))
}

export function createProcessRegistry(): ProcessRegistry {
	const entries = new Map<string, ProcessEntry>()
	const completed = new Map<string, CompletedProcessSnapshot>()
	const spillPaths = new Set<string>()
	const displayObservers = new Map<string, Set<() => void>>()

	function clearDeadlineTimer(entry: ProcessEntry): void {
		if (entry.deadlineTimer) {
			clearTimeout(entry.deadlineTimer)
			entry.deadlineTimer = undefined
		}
	}

	const runningCountListeners = new Set<(count: number) => void>()
	let lastRunningCount = 0

	function runningCount(): number {
		let count = 0
		for (const entry of entries.values()) if (entry.state === "running") count++
		return count
	}

	function notifyRunningCount(): void {
		const count = runningCount()
		if (count === lastRunningCount) return
		lastRunningCount = count
		for (const listener of [...runningCountListeners]) {
			try {
				listener(count)
			} catch {
				// A broken observer must never affect process lifecycle.
			}
		}
	}

	function onRunningCountChange(listener: (count: number) => void): () => void {
		runningCountListeners.add(listener)
		return () => runningCountListeners.delete(listener)
	}

	function killInternal(entry: ProcessEntry, reason: KillReason): void {
		if (entry.state !== "running") return
		entry.state = "stopped"
		entry.reason = reason
		clearDeadlineTimer(entry)
		notifyRunningCount()
		// Aborting triggers upstream `killProcessTree` inside `exec`.
		try {
			entry.controller.abort()
		} catch {
			// Controller already aborted — nothing to do.
		}
	}

	function armDeadline(entry: ProcessEntry): void {
		clearDeadlineTimer(entry)
		const delay = entry.deadlineMs - Date.now()
		if (delay <= 0) {
			killInternal(entry, SAFETY_LIMIT_REASON)
			return
		}
		entry.deadlineTimer = setTimeout(() => {
			killInternal(entry, SAFETY_LIMIT_REASON)
		}, delay)
		// Keep the event loop responsive: an unref'd timer won't keep Node
		// alive on its own, but a pending background process (held by the
		// child handle) will — and when the process is the only thing left,
		// it should exit, not be kept alive by this timer.
		entry.deadlineTimer.unref?.()
	}

	function spawn(
		ops: BashOperations,
		command: string,
		cwd: string,
		env: NodeJS.ProcessEnv | undefined,
		opts: SpawnOptions,
	): string {
		const handle = randomUUID()
		const controller = new AbortController()
		const buffer = new OutputRingBuffer(opts.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES)
		const accumulator = new OutputAccumulator({
			maxLines: INLINE_OUTPUT_MAX_LINES,
			maxBytes: INLINE_OUTPUT_MAX_BYTES,
			tempFilePrefix: "kimchi-bash",
		})

		// Declared before the exec callbacks so the onData/settlement closures
		// can mutate entry state; assigned immediately below, before any
		// callback can run (process data/settlement are always asynchronous).
		let entry: ProcessEntry
		const rawExec = ops.exec(command, cwd, {
			onData: (data: Buffer) => {
				entry.lastOutputAtMs = Date.now()
				buffer.append(data)
				accumulator.append(data)
				notifyDisplay(handle)
			},
			signal: controller.signal,
			// No upstream timeout: the registry owns the absolute safety limit.
			timeout: undefined,
			env,
		})
		const execPromise = rawExec
			.then((result) => {
				if (entry.state === "running") {
					entry.state = "exited"
					entry.exitCode = result.exitCode
				}
				return result
			})
			.catch((err: unknown) => {
				if (entry.state === "running") {
					const msg = err instanceof Error ? err.message : String(err)
					entry.state = msg === "aborted" ? "stopped" : "exited"
					entry.exitCode = null
					if (!entry.reason) entry.reason = msg
				}
				return { exitCode: null }
			})
			.finally(() => {
				clearDeadlineTimer(entry)
				accumulator.finish()
				entry.finishedAt = Date.now()
				notifyDisplay(handle)
				notifyRunningCount()
			})

		entry = {
			handle,
			command,
			toolCallId: opts.toolCallId,
			description: opts.description,
			spawnedAtMs: Date.now(),
			state: "running",
			exitCode: null,
			reason: null,
			commandSummary: summarizeCommand(command),
			cwd,
			deadlineMs: Date.now() + Math.max(0, opts.limitSeconds) * 1000,
			deadlineSeconds: Math.max(0, Math.round(opts.limitSeconds)),
			lastOutputAtMs: undefined,
			deliveredCursor: 0,
			buffer,
			accumulator,
			controller,
			terminalClaimed: false,
			execPromise,
			deadlineTimer: undefined,
		}
		entries.set(handle, entry)
		armDeadline(entry)
		notifyRunningCount()
		return handle
	}

	function snapshotTail(handle: string, maxBytes: number = DEFAULT_TAIL_BYTES): TailSnapshot {
		const entry = entries.get(handle)
		if (!entry) {
			return { text: "", bytes: 0, state: "stopped", exitCode: null, reason: UNKNOWN_REASON }
		}
		const { text, bytes } = entry.buffer.snapshot(maxBytes)
		return { text, bytes, state: entry.state, exitCode: entry.exitCode, reason: entry.reason }
	}

	function displaySnapshot(handle: string, maxBytes = DEFAULT_TAIL_BYTES): ProcessDisplaySnapshot | undefined {
		const entry = entries.get(handle)
		if (!entry) return undefined
		const { text, bytes } = entry.buffer.snapshot(maxBytes)
		return Object.freeze({
			handle,
			command: entry.command,
			cwd: entry.cwd,
			toolCallId: entry.toolCallId,
			description: entry.description,
			startedAt: entry.spawnedAtMs,
			observedAt: Date.now(),
			finishedAt: entry.finishedAt,
			lastOutputAt: entry.lastOutputAtMs,
			deadlineMs: entry.deadlineMs,
			state: entry.state,
			exitCode: entry.exitCode,
			reason: entry.reason,
			output: text,
			outputBytes: bytes,
			omittedBytes: Math.max(0, entry.buffer.appendedBytes - bytes),
		})
	}

	function listDisplaySnapshots(maxBytes = DEFAULT_TAIL_BYTES): readonly ProcessDisplaySnapshot[] {
		return Object.freeze(
			[...entries.keys()].flatMap((handle) => {
				const snapshot = displaySnapshot(handle, maxBytes)
				return snapshot ? [snapshot] : []
			}),
		)
	}

	function notifyDisplay(handle: string): void {
		for (const notify of displayObservers.get(handle) ?? []) {
			try {
				notify()
			} catch {
				// A disposed/broken view must never change process settlement or removal.
				displayObservers.get(handle)?.delete(notify)
			}
		}
	}

	function observeDisplay(
		handle: string,
		listener: (snapshot: ProcessDisplaySnapshot) => void,
		maxBytes = DEFAULT_TAIL_BYTES,
	): () => void {
		const notify = () => {
			const snapshot = displaySnapshot(handle, maxBytes)
			if (snapshot) listener(snapshot)
		}
		if (!entries.has(handle)) return () => {}
		let listeners = displayObservers.get(handle)
		if (!listeners) {
			listeners = new Set()
			displayObservers.set(handle, listeners)
		}
		listeners.add(notify)
		notify()
		return () => {
			listeners.delete(notify)
			if (listeners.size === 0) displayObservers.delete(handle)
		}
	}

	function snapshotSince(
		handle: string,
		maxBytes: number = DEFAULT_TAIL_BYTES,
		maxLines: number = INLINE_OUTPUT_MAX_LINES,
	): IncrementalSnapshot {
		const entry = entries.get(handle)
		if (!entry) {
			return {
				text: "",
				nextCursor: 0,
				newBytes: 0,
				omittedBytes: 0,
				totalBytes: 0,
				state: "stopped",
				exitCode: null,
				reason: UNKNOWN_REASON,
			}
		}
		const cursor = Math.min(entry.deliveredCursor, entry.buffer.appendedBytes)
		const appendedTotal = entry.buffer.appendedBytes
		const retainedStart = entry.buffer.retainedStartOffset
		const newBytes = appendedTotal - cursor
		if (newBytes <= 0) {
			return {
				text: "",
				nextCursor: appendedTotal,
				newBytes,
				omittedBytes: 0,
				totalBytes: appendedTotal,
				logPath: entry.accumulator.path,
				state: entry.state,
				exitCode: entry.exitCode,
				reason: entry.reason,
			}
		}
		const evictedUnseen = Math.max(0, Math.min(retainedStart, appendedTotal) - cursor)
		const unseenStart = Math.max(cursor, retainedStart)
		const retainedUnseen = appendedTotal - unseenStart
		const shownBytes = Math.min(Math.max(0, retainedUnseen), maxBytes)
		// The snapshot shows the NEWEST `shownBytes` of the unseen range. When
		// the cap skips older unseen bytes, they count as omitted so the model
		// is told a gap exists instead of silently losing output.
		let textStart = appendedTotal - shownBytes
		let textByteLength = shownBytes
		if (textByteLength > 0 && textStart === cursor && cursor > retainedStart) {
			// The full unseen range fits and begins exactly at the delivered
			// cursor: prepend the current line's already-delivered head (small
			// overlap) so mid-line snapshots keep enough context to be readable.
			const overlapFloor = Math.max(retainedStart, cursor - SNAPSHOT_OVERLAP_WINDOW_BYTES)
			const probe = entry.buffer.snapshotRange(overlapFloor, cursor - overlapFloor)
			const lastNewline = probe.text.lastIndexOf("\n")
			if (lastNewline !== -1 && lastNewline < probe.text.length - 1) {
				const overlapBytes = byteLength(probe.text.slice(lastNewline + 1))
				textStart = cursor - overlapBytes
				textByteLength += overlapBytes
			}
		} else if (textByteLength > 0 && textStart > unseenStart) {
			// Older unseen bytes were skipped by the cap: drop a leading partial
			// line so the shown tail starts at a line boundary.
			const raw = entry.buffer.snapshotRange(textStart, textByteLength)
			const firstNewline = raw.text.indexOf("\n")
			if (firstNewline !== -1 && firstNewline < raw.text.length - 1) {
				const dropped = byteLength(raw.text.slice(0, firstNewline + 1))
				textStart += dropped
				textByteLength -= dropped
			}
		}
		let { text } = entry.buffer.snapshotRange(textStart, textByteLength)
		// Apply the inline line budget too: thousands of short lines fit the
		// byte cap but not the documented 200-line budget. Dropped leading
		// lines count as omitted, so the model is pointed at the log.
		const keepFrom = tailLinesStart(text, maxLines)
		if (keepFrom > 0) {
			textStart += byteLength(text.slice(0, keepFrom))
			text = text.slice(keepFrom)
		}
		const skippedUnseen = Math.max(0, textStart - unseenStart)
		return {
			text,
			nextCursor: appendedTotal,
			newBytes,
			omittedBytes: evictedUnseen + skippedUnseen,
			totalBytes: appendedTotal,
			logPath: entry.accumulator.path,
			state: entry.state,
			exitCode: entry.exitCode,
			reason: entry.reason,
		}
	}

	function markDelivered(handle: string, cursor: number): void {
		const entry = entries.get(handle)
		if (!entry) return
		if (cursor > entry.deliveredCursor) entry.deliveredCursor = cursor
	}

	async function kill(handle: string, reason: KillReason = STOP_REASON): Promise<void> {
		const entry = entries.get(handle)
		if (!entry) return
		killInternal(entry, reason)
		// Await abort settlement so callers observe the final exitCode/reason.
		await entry.execPromise.catch(() => {})
	}

	function whenExited(handle: string): Promise<{ exitCode: number | null }> {
		const entry = entries.get(handle)
		if (!entry) return Promise.resolve({ exitCode: null })
		return entry.execPromise
	}

	function claimTerminal(handle: string): boolean {
		const entry = entries.get(handle)
		if (!entry || entry.terminalClaimed) return false
		entry.terminalClaimed = true
		return true
	}

	function releaseTerminal(handle: string): void {
		const entry = entries.get(handle)
		if (entry) entry.terminalClaimed = false
	}

	function getEntry(handle: string): Readonly<ProcessEntry> | undefined {
		return entries.get(handle)
	}

	function finalSnapshot(handle: string, fullOutput = false): FinalSnapshot | undefined {
		const entry = entries.get(handle)
		if (!entry) return undefined
		const snap = entry.accumulator.snapshot({ persistIfTruncated: true })
		// De-duplicate output the model already received in earlier
		// results: the retained tail window may overlap the delivered stream
		// range, so drop the already-delivered prefix instead of re-sending it.
		const retainedStart = snap.truncation.totalBytes - byteLength(snap.content)
		const deliveredOverlap = entry.deliveredCursor - retainedStart
		const content = !fullOutput && deliveredOverlap > 0 ? sliceBufferText(snap.content, deliveredOverlap) : snap.content
		return {
			content,
			truncation: snap.truncation,
			fullOutputPath: snap.fullOutputPath,
			state: entry.state,
			exitCode: entry.exitCode,
			reason: entry.reason,
		}
	}

	function persistOutput(handle: string): string | undefined {
		return entries.get(handle)?.accumulator.persist()
	}

	async function closeOutput(entry: ProcessEntry): Promise<void> {
		await entry.accumulator.closeTempFile().catch(() => {})
		const path = entry.accumulator.snapshot().fullOutputPath
		if (path) spillPaths.add(path)
	}

	async function remove(handle: string): Promise<void> {
		const entry = entries.get(handle)
		if (!entry) return
		await kill(handle)
		const final = finalSnapshot(handle, true)
		const display = displaySnapshot(handle)
		await closeOutput(entry)
		if (final && display) {
			completed.set(handle, { final, display, deadlineSeconds: entry.deadlineSeconds })
			if (completed.size > MAX_COMPLETED_PROCESSES) {
				const oldest = completed.keys().next().value
				if (oldest !== undefined) completed.delete(oldest)
			}
		}
		notifyDisplay(handle)
		displayObservers.delete(handle)
		entries.delete(handle)
	}

	async function shutdown(): Promise<void> {
		const activeEntries = [...entries.values()]
		await Promise.all(activeEntries.map((entry) => kill(entry.handle)))
		await Promise.all(activeEntries.map(closeOutput))
		for (const entry of activeEntries) notifyDisplay(entry.handle)
		displayObservers.clear()
		entries.clear()
		completed.clear()
		notifyRunningCount()
		runningCountListeners.clear()
		await Promise.allSettled([...spillPaths].map((p) => rm(p, { force: true })))
		spillPaths.clear()
	}

	return {
		spawn,
		displaySnapshot,
		listDisplaySnapshots,
		observeDisplay,
		snapshotTail,
		snapshotSince,
		markDelivered,
		persistOutput,
		finalSnapshot,
		completedSnapshot: (handle) => completed.get(handle),
		kill,
		whenExited,
		claimTerminal,
		releaseTerminal,
		getEntry,
		handles: () => [...entries.keys()],
		remove,
		runningCount,
		onRunningCountChange,
		shutdown,
		get size() {
			return entries.size
		},
	}
}
