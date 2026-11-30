import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import type { BashOperations } from "@earendil-works/pi-coding-agent"

const execFileAsync = promisify(execFile)
const COMMAND_OWNER_ENV = "KIMCHI_COMMAND_OWNER"
const DEFAULT_POLL_MS = 75
const DEFAULT_SETTLE_MS = 50
const DEFAULT_SCAN_TIMEOUT_MS = 1_000
const DEFAULT_CLEANUP_TIMEOUT_MS = 4_000

/** Documented limit of evidence available through PGID, parentage and env. */
export const COMMAND_PROCESS_LIFECYCLE_LIMITATION =
	"A descendant that leaves the command process group and hides its inherited environment cannot be attributed; clean and killed observations cover attributable processes only."

export type CommandProcessGroup = "owned" | "inherited" | "unknown"

export interface CommandCleanupObservation {
	status: "clean" | "killed" | "uncertain"
	reason?: "unsupported" | "enumeration-failed" | "identity-unverified" | "processes-survived" | "cleanup-timeout"
}

export interface CommandProcessEntry {
	pid: number
	ppid: number
	pgid: number
	startTime: string
	/** Linux field 22: process start time in clock ticks since boot. */
	startTicks?: string
	/** Wall-clock age and observation time give Darwin elapsed-time consistency checks. */
	elapsedSeconds?: number
	observedAtMs?: number
	state: string
}

export interface CommandProcessSnapshot {
	entries: CommandProcessEntry[]
	markedIds: ReadonlySet<number>
	complete: boolean
}

export type CommandIdentityValidation = "same" | "changed" | "unknown"

export interface CommandProcessLifecycleOptions {
	onCleanup?: (observation: CommandCleanupObservation) => void
	/** "owned" requires the backend to spawn the root detached with its own PGID. */
	processGroup?: CommandProcessGroup
	/** Internal deterministic seams for process-discovery and timing tests. */
	platform?: NodeJS.Platform
	snapshot?: (owner: string) => Promise<CommandProcessSnapshot>
	revalidate?: (entry: CommandProcessEntry) => Promise<CommandIdentityValidation>
	pollMs?: number
	settleMs?: number
	scanTimeoutMs?: number
	cleanupTimeoutMs?: number
}

const delay = async (ms: number): Promise<void> => {
	if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms))
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`
}

const timedOut = Symbol("timedOut")
async function within<T>(operation: Promise<T>, remainingMs: number): Promise<T | typeof timedOut> {
	if (remainingMs <= 0) return timedOut
	let timer: NodeJS.Timeout | undefined
	try {
		return await Promise.race([
			operation,
			new Promise<typeof timedOut>((resolve) => {
				timer = setTimeout(() => resolve(timedOut), remainingMs)
			}),
		])
	} finally {
		if (timer) clearTimeout(timer)
	}
}

function validEntry(entry: CommandProcessEntry): boolean {
	return (
		Number.isSafeInteger(entry.pid) &&
		entry.pid > 0 &&
		Number.isSafeInteger(entry.ppid) &&
		entry.ppid >= 0 &&
		Number.isSafeInteger(entry.pgid) &&
		entry.pgid > 0 &&
		entry.startTime.length > 0
	)
}

function elapsedSeconds(value: string): number {
	const [clock, days = "0"] = value.includes("-") ? value.split("-").reverse() : [value, "0"]
	const fields = clock.split(":").map(Number)
	const seconds = fields.length === 3 ? fields[0] * 3_600 + fields[1] * 60 + fields[2] : fields[0] * 60 + fields[1]
	return Number(days) * 86_400 + seconds
}

function darwinEntry(pid: number, ppid: number, pgid: number, state: string, startTime: string, elapsed: string) {
	return {
		pid,
		ppid,
		pgid,
		startTime,
		elapsedSeconds: elapsedSeconds(elapsed),
		observedAtMs: Date.now(),
		state,
	}
}

async function darwinProcessEntries(
	all: boolean,
	pid?: number,
	scanTimeoutMs = DEFAULT_SCAN_TIMEOUT_MS,
): Promise<CommandProcessEntry[]> {
	const args = all
		? ["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart=,etime="]
		: ["-p", String(pid), "-o", "pid=,ppid=,pgid=,stat=,lstart=,etime="]
	const { stdout } = await execFileAsync("ps", args, {
		encoding: "utf8",
		timeout: scanTimeoutMs,
		killSignal: "SIGKILL",
		windowsHide: true,
		maxBuffer: 16 * 1024 * 1024,
	})
	const entries: CommandProcessEntry[] = []
	for (const line of stdout.split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s+((?:\d+-)?(?:\d+:)?\d+:\d+)\s*$/.exec(line)
		if (!match) continue
		const entry = darwinEntry(Number(match[1]), Number(match[2]), Number(match[3]), match[4], match[5], match[6])
		if (validEntry(entry)) entries.push(entry)
	}
	return entries
}

function linuxProcessEntry(stat: string, observedAtMs: number): CommandProcessEntry | undefined {
	const pid = Number(stat.slice(0, stat.indexOf(" ")))
	const fields = stat
		.slice(stat.lastIndexOf(")") + 2)
		.trim()
		.split(/\s+/)
	const entry: CommandProcessEntry = {
		pid,
		ppid: Number(fields[1]),
		pgid: Number(fields[2]),
		startTime: `ticks:${fields[19]}`,
		startTicks: fields[19],
		observedAtMs,
		state: fields[0],
	}
	return validEntry(entry) && entry.startTicks ? entry : undefined
}

async function readLinuxProcessEntry(pid: number): Promise<CommandProcessEntry | undefined> {
	return linuxProcessEntry(await readFile(`/proc/${pid}/stat`, "utf8"), Date.now())
}

async function linuxProcessEntries(): Promise<CommandProcessEntry[]> {
	const names = await readdir("/proc")
	const observedAtMs = Date.now()
	const entries = await Promise.all(
		names
			.filter((entry) => /^[1-9][0-9]*$/.test(entry))
			.map(async (entry): Promise<CommandProcessEntry | undefined> => {
				try {
					return linuxProcessEntry(await readFile(`/proc/${entry}/stat`, "utf8"), observedAtMs)
				} catch {
					// Processes can vanish between the directory read and stat read.
					return undefined
				}
			}),
	)
	return entries.filter((entry): entry is CommandProcessEntry => entry !== undefined)
}

async function currentProcessEntry(
	pid: number,
	platform: NodeJS.Platform,
	scanTimeoutMs: number,
): Promise<CommandProcessEntry | undefined> {
	if (platform === "linux") return readLinuxProcessEntry(pid)
	const entries = await darwinProcessEntries(false, pid, scanTimeoutMs)
	return entries[0]
}

/** The default eww listing exposes inherited environments on macOS. Output is
 * held only in memory and never included in command output or observations. */
async function darwinMarkedProcessIds(owner: string, scanTimeoutMs: number): Promise<Set<number>> {
	const { stdout } = await execFileAsync("ps", ["eww", "-A"], {
		encoding: "utf8",
		timeout: scanTimeoutMs,
		killSignal: "SIGKILL",
		windowsHide: true,
		maxBuffer: 16 * 1024 * 1024,
	})
	const marker = `${COMMAND_OWNER_ENV}=${owner}`
	const result = new Set<number>()
	for (const line of stdout.split("\n")) {
		if (!line.includes(marker)) continue
		const pid = Number(/^\s*(\d+)\s/.exec(line)?.[1])
		if (Number.isSafeInteger(pid) && pid > 0) result.add(pid)
	}
	return result
}

async function linuxMarkedProcessIds(owner: string): Promise<Set<number>> {
	const names = await readdir("/proc")
	const marker = `${COMMAND_OWNER_ENV}=${owner}`
	const owners = await Promise.all(
		names
			.filter((entry) => /^[1-9][0-9]*$/.test(entry))
			.map(async (entry): Promise<number | undefined> => {
				try {
					const environment = await readFile(`/proc/${entry}/environ`, "utf8")
					if (environment.split("\0").includes(marker)) return Number(entry)
				} catch {
					// Vanished or unreadable entries are not ownership evidence.
				}
				return undefined
			}),
	)
	return new Set(owners.filter((pid): pid is number => pid !== undefined))
}

async function scanProcesses(
	owner: string,
	platform: NodeJS.Platform,
	scanTimeoutMs: number,
): Promise<CommandProcessSnapshot> {
	if (platform === "linux") {
		const [table, marked] = await Promise.allSettled([linuxProcessEntries(), linuxMarkedProcessIds(owner)])
		return {
			entries: table.status === "fulfilled" ? table.value : [],
			markedIds: marked.status === "fulfilled" ? marked.value : new Set<number>(),
			complete: table.status === "fulfilled" && marked.status === "fulfilled",
		}
	}
	const [table, marked] = await Promise.allSettled([
		darwinProcessEntries(true, undefined, scanTimeoutMs),
		darwinMarkedProcessIds(owner, scanTimeoutMs),
	])
	return {
		entries: table.status === "fulfilled" ? table.value : [],
		markedIds: marked.status === "fulfilled" ? marked.value : new Set<number>(),
		complete: table.status === "fulfilled" && marked.status === "fulfilled",
	}
}

function sameIdentity(previous: CommandProcessEntry, current: CommandProcessEntry): boolean {
	if (previous.startTicks !== undefined || current.startTicks !== undefined) {
		if (previous.startTicks === undefined || current.startTicks !== previous.startTicks) return false
	} else if (current.startTime !== previous.startTime) return false
	if (
		previous.elapsedSeconds !== undefined &&
		current.elapsedSeconds !== undefined &&
		previous.observedAtMs !== undefined &&
		current.observedAtMs !== undefined
	) {
		const elapsedDelta = current.elapsedSeconds - previous.elapsedSeconds
		const wallDelta = (current.observedAtMs - previous.observedAtMs) / 1_000
		if (elapsedDelta < -1 || Math.abs(elapsedDelta - wallDelta) > 2) return false
	}
	return true
}

function liveEntries(snapshot: CommandProcessSnapshot): Map<number, CommandProcessEntry> {
	const result = new Map<number, CommandProcessEntry>()
	for (const entry of snapshot.entries) {
		if (validEntry(entry) && entry.pid > 1 && entry.pid !== process.pid && !entry.state.startsWith("Z")) {
			result.set(entry.pid, entry)
		}
	}
	return result
}

/** Combine live descendants, an owned root PGID and inherited markers. Once
 * owned, a PID/start generation can be followed after reparenting. */
function ownedEntries(
	snapshot: CommandProcessSnapshot,
	rootPid: number | undefined,
	known: Map<number, CommandProcessEntry>,
	rootGroupOwned = false,
): Map<number, CommandProcessEntry> {
	const live = liveEntries(snapshot)
	const owned = new Map<number, CommandProcessEntry>()
	const remember = (entry: CommandProcessEntry): boolean => {
		const previous = known.get(entry.pid)
		if (previous && !sameIdentity(previous, entry)) return false
		known.set(entry.pid, entry)
		owned.set(entry.pid, entry)
		return true
	}
	for (const [pid, previous] of known) {
		const entry = live.get(pid)
		if (entry && sameIdentity(previous, entry)) {
			known.set(pid, entry)
			owned.set(pid, entry)
		}
	}
	if (rootPid !== undefined && rootGroupOwned) {
		for (const entry of live.values()) {
			if (entry.pgid === rootPid) remember(entry)
		}
	}
	for (const pid of snapshot.markedIds) {
		const entry = live.get(pid)
		if (entry) remember(entry)
	}
	if (rootPid !== undefined) {
		const root = live.get(rootPid)
		if (root && remember(root)) {
			const children = new Map<number, CommandProcessEntry[]>()
			for (const entry of live.values()) {
				children.set(entry.ppid, [...(children.get(entry.ppid) ?? []), entry])
			}
			const pending = [rootPid]
			const visited = new Set(pending)
			for (let index = 0; index < pending.length; index++) {
				for (const child of children.get(pending[index]) ?? []) {
					if (visited.has(child.pid)) continue
					if (!remember(child)) continue
					visited.add(child.pid)
					pending.push(child.pid)
				}
			}
		}
	}
	return owned
}

async function signalEntries(
	entries: Iterable<CommandProcessEntry>,
	signal: NodeJS.Signals,
	revalidate: (entry: CommandProcessEntry) => Promise<CommandIdentityValidation>,
	onUnverified: (pid: number) => void,
): Promise<boolean> {
	let signalled = false
	for (const entry of entries) {
		const validation = await revalidate(entry)
		if (validation === "unknown") onUnverified(entry.pid)
		if (validation !== "same") continue
		try {
			process.kill(entry.pid, signal)
			signalled = true
		} catch {
			// Exit and permission races are settled by the verification scan.
		}
	}
	return signalled
}

/** Add ownership and bounded descendant cleanup to any command backend. The
 * backend retains its shell, output, timeout and exit-result semantics. */
export function createCommandProcessLifecycleOperations(
	operations: BashOperations,
	options: CommandProcessLifecycleOptions = {},
): BashOperations {
	const platform = options.platform ?? process.platform
	const supported = platform === "darwin" || platform === "linux"
	const pollMs = options.pollMs ?? DEFAULT_POLL_MS
	const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS
	const cleanupTimeoutMs = options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS
	const scanTimeoutMs = options.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS
	return {
		async exec(command, cwd, execOptions) {
			if (!supported) {
				try {
					return await operations.exec(command, cwd, execOptions)
				} finally {
					options.onCleanup?.({ status: "uncertain", reason: "unsupported" })
				}
			}
			const owner = randomUUID()
			const known = new Map<number, CommandProcessEntry>()
			const executionAbort = new AbortController()
			let temporaryDirectory: string | undefined
			let pidFile: string | undefined
			let rootPid: number | undefined
			let observing = true
			let enumerationFailed = false
			const identityUnverified = new Set<number>()
			let cleanupTimedOut = false
			let signalled = false
			let requestCleanup: (() => void) | undefined
			let wakeObservation: (() => void) | undefined
			const observationDelay = (): Promise<void> =>
				new Promise((resolve) => {
					let timer: NodeJS.Timeout
					const complete = () => {
						clearTimeout(timer)
						wakeObservation = undefined
						resolve()
					}
					timer = setTimeout(complete, pollMs)
					wakeObservation = complete
				})
			const defaultSnapshot = async (): Promise<CommandProcessSnapshot> => {
				const result = await within(scanProcesses(owner, platform, scanTimeoutMs), scanTimeoutMs)
				return result === timedOut ? { entries: [], markedIds: new Set<number>(), complete: false } : result
			}
			const snapshot = async (): Promise<Map<number, CommandProcessEntry>> => {
				if (rootPid === undefined && pidFile !== undefined) {
					try {
						const value = Number((await readFile(pidFile, "utf8")).trim())
						if (Number.isSafeInteger(value) && value > 1) rootPid = value
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") enumerationFailed = true
					}
				}
				const current = await (options.snapshot ?? defaultSnapshot)(owner)
				if (!current.complete) enumerationFailed = true
				const owned = ownedEntries(current, rootPid, known, options.processGroup === "owned")
				if (rootPid !== undefined && current.complete && !liveEntries(current).has(rootPid)) requestCleanup?.()
				return owned
			}
			const revalidate = async (entry: CommandProcessEntry): Promise<CommandIdentityValidation> => {
				if (options.revalidate) return options.revalidate(entry)
				try {
					const current = await within(currentProcessEntry(entry.pid, platform, scanTimeoutMs), scanTimeoutMs)
					if (current === timedOut) return "unknown"
					if (!current) return "changed"
					return sameIdentity(entry, current) ? "same" : "changed"
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code
					return code === "ENOENT" || code === "ESRCH" ? "changed" : "unknown"
				}
			}
			const observationLoop = (async () => {
				while (observing) {
					try {
						await snapshot()
					} catch {
						enumerationFailed = true
					}
					if (observing) await observationDelay()
				}
			})()
			let cleanupPromise: Promise<CommandCleanupObservation> | undefined
			const terminate = (): Promise<CommandCleanupObservation> => {
				cleanupPromise ??= (async (): Promise<CommandCleanupObservation> => {
					const deadline = Date.now() + cleanupTimeoutMs
					const remaining = () => Math.max(0, deadline - Date.now())
					observing = false
					wakeObservation?.()
					const capture = async (): Promise<Map<number, CommandProcessEntry> | undefined> => {
						const result = await within(snapshot(), remaining())
						if (result === timedOut) {
							cleanupTimedOut = true
							return undefined
						}
						return result
					}
					const signal = async (entries: Iterable<CommandProcessEntry>, kind: NodeJS.Signals): Promise<void> => {
						const validated = (entry: CommandProcessEntry): Promise<CommandIdentityValidation> =>
							within(revalidate(entry), remaining()).then((result) => (result === timedOut ? "unknown" : result))
						signalled =
							(await signalEntries(entries, kind, validated, (pid) => {
								identityUnverified.add(pid)
							})) || signalled
					}
					try {
						if ((await within(observationLoop, remaining())) === timedOut) cleanupTimedOut = true
						const before = await capture()
						if (before) {
							await signal(before.values(), "SIGTERM")
							await delay(Math.min(settleMs, remaining()))
						}
						const during = await capture()
						if (during) {
							await signal(
								[...during.values()].filter((entry) => !before?.has(entry.pid)),
								"SIGTERM",
							)
							await signal(during.values(), "SIGKILL")
							await delay(Math.min(settleMs, remaining()))
						}
						let after = await capture()
						if (after?.size) {
							await signal(after.values(), "SIGKILL")
							await delay(Math.min(settleMs, remaining()))
							after = await capture()
						}
						if (cleanupTimedOut) return { status: "uncertain", reason: "cleanup-timeout" }
						if (after) {
							for (const pid of identityUnverified) {
								if (!after.has(pid)) identityUnverified.delete(pid)
							}
						}
						if (identityUnverified.size > 0) return { status: "uncertain", reason: "identity-unverified" }
						if (after?.size) return { status: "uncertain", reason: "processes-survived" }
						if (enumerationFailed) return { status: "uncertain", reason: "enumeration-failed" }
						return { status: signalled ? "killed" : "clean" }
					} catch {
						return { status: "uncertain", reason: "enumeration-failed" }
					}
				})()
				return cleanupPromise
			}
			requestCleanup = () => {
				void terminate()
			}
			const onAbort = () => {
				executionAbort.abort(execOptions.signal?.reason)
				void terminate()
			}
			if (execOptions.signal?.aborted) onAbort()
			else execOptions.signal?.addEventListener("abort", onAbort, { once: true })
			let cleanupObservation: CommandCleanupObservation | undefined
			try {
				try {
					temporaryDirectory = await mkdtemp(join(tmpdir(), "kimchi-command-"))
					pidFile = join(temporaryDirectory, "root.pid")
				} catch {
					enumerationFailed = true
				}
				const ownedCommand = pidFile ? `printf '%s\\n' "$$" > ${shellQuote(pidFile)}\n${command}` : command
				try {
					return await operations.exec(ownedCommand, cwd, {
						...execOptions,
						signal: executionAbort.signal,
						env: { ...(execOptions.env ?? process.env), [COMMAND_OWNER_ENV]: owner },
					})
				} finally {
					cleanupObservation = await terminate()
				}
			} finally {
				execOptions.signal?.removeEventListener("abort", onAbort)
				if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {})
				if (cleanupObservation) options.onCleanup?.(cleanupObservation)
			}
		},
	}
}

export const COMMAND_PROCESS_LIFECYCLE_TESTING = {
	ownedEntries,
	sameIdentity,
	linuxProcessEntry,
	darwinProcessEntries,
}
