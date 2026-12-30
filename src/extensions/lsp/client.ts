// extensions/lsp/client.ts
import { execFile } from "node:child_process"
import { debuglog } from "node:util"
import {
	EFFECTIVE_IDLE_EVICT_MS,
	LSP_EVICT_GRACE_MS,
	LSP_REAPER_SWEEP_MS,
	MAX_CHAINS,
	OPEN_DOCS_MAX,
} from "./lifecycle-constants.js"
import { resolveTsserverPath } from "./servers.js"
import {
	assertCanAcquireServer,
	assertCanAcquireServerAtRoot,
	isWorkspaceTypeScript,
	type LspExecutionScope,
	TypeScriptProjectTrustError,
	TypeScriptRevocationError,
} from "./trust-policy.js"
import type {
	BunProcess,
	Diagnostic,
	DiagnosticWaiter,
	LspClient,
	LspJsonRpcNotification,
	LspJsonRpcRequest,
	LspJsonRpcResponse,
	PublishDiagnosticsParams,
	ServerConfig,
} from "./types.js"
import { detectLanguageId, fileToUri, normalizeFileUri } from "./utils.js"

// =============================================================================
// Client State
// =============================================================================

const clients = new Map<string, LspClient>()
const clientLocks = new Map<string, Promise<LspClient>>()
const fileOperationLocks = new Map<string, Promise<void>>()

/** Diagnostic log for reader anomalies — silent unless NODE_DEBUG=kimchi:lsp.
 *  Raw console writes corrupt the interactive TUI (see lsp.ts). */
const debug = debuglog("kimchi:lsp")

// =============================================================================
// Client Capabilities
// =============================================================================

const CLIENT_CAPABILITIES = {
	textDocument: {
		synchronization: { didSave: true, dynamicRegistration: false },
		hover: { contentFormat: ["markdown", "plaintext"], dynamicRegistration: false },
		definition: { dynamicRegistration: false, linkSupport: true },
		typeDefinition: { dynamicRegistration: false, linkSupport: true },
		implementation: { dynamicRegistration: false, linkSupport: true },
		references: { dynamicRegistration: false },
		rename: { dynamicRegistration: false, prepareSupport: true },
		publishDiagnostics: { relatedInformation: true, versionSupport: true },
	},
	window: { workDoneProgress: true },
	workspace: {
		applyEdit: false,
		configuration: false,
	},
}

// =============================================================================
// Message Protocol
// =============================================================================

function findHeaderEnd(buf: Buffer): number {
	for (let i = 0; i < buf.length - 3; i++) {
		if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i
	}
	return -1
}

function parseMessage(
	buf: Buffer,
):
	| { message: LspJsonRpcResponse | LspJsonRpcNotification; remaining: Buffer }
	| { skipped: true; remaining: Buffer }
	| null {
	const headerEnd = findHeaderEnd(buf)
	if (headerEnd === -1) return null

	const headerText = buf.slice(0, headerEnd).toString()
	const lenMatch = headerText.match(/Content-Length: (\d+)/i)
	if (!lenMatch) return null

	const contentLen = Number.parseInt(lenMatch[1], 10)
	const start = headerEnd + 4
	const end = start + contentLen
	if (buf.length < end) return null

	const content = buf.slice(start, end).toString()
	let message: unknown
	try {
		message = JSON.parse(content)
	} catch {
		// Corrupted JSON body — skip the frame entirely rather than crashing
		// the reader (which would reject all pending requests and leave a
		// zombie client). Log the raw content for production debugging.
		debug(`LSP: skipping unparseable frame (${contentLen} bytes):`, content.slice(0, 200))
		return { skipped: true, remaining: buf.subarray(end) }
	}

	if (typeof message !== "object" || message === null) {
		// Valid JSON but not an object (e.g. bare `null`, a number, a string).
		// The `in` operator used below throws on primitives, so skip these.
		debug(`LSP: skipping non-object frame (${contentLen} bytes):`, content.slice(0, 200))
		return { skipped: true, remaining: buf.subarray(end) }
	}

	return {
		message: message as LspJsonRpcResponse | LspJsonRpcNotification,
		remaining: buf.subarray(end),
	}
}

async function writeMessage(
	proc: BunProcess,
	msg: LspJsonRpcRequest | LspJsonRpcNotification | LspJsonRpcResponse,
): Promise<void> {
	const content = JSON.stringify(msg)
	const header = `Content-Length: ${Buffer.byteLength(content, "utf-8")}\r\n\r\n`
	try {
		proc.stdin.write(header + content)
		if (proc.stdin.flush) await proc.stdin.flush()
	} catch (err) {
		// Bun throws EPIPE synchronously once the server process is gone
		// (crash report, v1.21.0: this raw rejection escaped the tool-result
		// path and Bun treated it as fatal). Label it so callers, logs, and
		// the status bar show a dead server instead of a bare syscall error.
		const reason = err instanceof Error ? err.message : String(err)
		// `cause` keeps the original transport error (code/errno/syscall, stack)
		// reachable for upstream classifiers and diagnostics.
		throw new Error(`LSP server pipe closed (write failed: ${reason})`, { cause: err })
	}
}

/** Split decoded stderr text into complete lines, keeping the trailing
 *  partial line buffered for the next chunk. `reader.read()` returns
 *  arbitrary byte chunks, not lines: without this, a multi-line crash
 *  dump would be logged as one entry with embedded newlines and long
 *  lines would split mid-text across entries. */
export function splitStderrLines(text: string): { lines: string[]; rest: string } {
	const parts = text.split("\n")
	const rest = parts.pop() ?? ""
	return { lines: parts, rest }
}

/** Shared teardown for a chain whose transport is gone — the reader crashed
 *  or a write failed because the server process died. Identity-checked
 *  registry removal (a same-key respawn may already own the slot), reject
 *  pending requests, and kill the process in case it's still alive, so the
 *  next getOrCreateClient respawns a fresh server instead of handing out a
 *  corpse. Both death paths must behave identically (crash report v1.21.0:
 *  a dead server's EPIPE stayed unhandled and crashed the harness). */
function closeDeadClient(client: LspClient, cause: unknown): void {
	const closed = new Error(`LSP connection closed: ${cause instanceof Error ? cause.message : String(cause)}`, {
		cause,
	})
	for (const pending of client.pendingRequests.values()) {
		pending.reject(closed)
	}
	client.pendingRequests.clear()
	removeClientFromRegistries(client)
	// Fail creators parked on projectLoaded fast — shutdownAll rejects for
	// exactly this reason ("awaiting creators must throw, not resolve with a
	// dead chain"). Without this, a creator parked in the ≤15s init window
	// stays on a dead, unregistered chain and later resolves with a corpse.
	// No-op when creation already settled.
	client.settleProjectLoaded(closed)
	// kill() throwing must not escape teardown — in sendRequest's write-catch
	// the timeout is already cleared, so an escaping throw would leave the
	// caller's promise unsettled forever and surface as an unhandled
	// rejection (fatal in Bun). kill() never throws in real Bun today
	// (verified 2026-11-04: not on an exited process, not on double-kill);
	// this is insurance against runtime/platform drift.
	try {
		client.proc.kill()
	} catch (err) {
		debug(`LSP kill failed during teardown [${client.name}]: ${err instanceof Error ? err.message : String(err)}`)
	}
}

// =============================================================================
// Message Reader
// =============================================================================

async function startMessageReader(client: LspClient): Promise<void> {
	if (client.isReading) return
	client.isReading = true

	const reader = client.proc.stdout.getReader()
	try {
		while (true) {
			const { done, value } = await reader.read()
			if (done) break

			client.messageBuffer = Buffer.concat([client.messageBuffer, value])
			let parsed = parseMessage(client.messageBuffer)
			while (parsed) {
				if ("skipped" in parsed) {
					client.messageBuffer = parsed.remaining
					parsed = parseMessage(client.messageBuffer)
					continue
				}
				const { message, remaining } = parsed
				client.messageBuffer = remaining

				if ("id" in message && message.id !== undefined) {
					const pending = client.pendingRequests.get(message.id as number)
					if (pending) {
						client.pendingRequests.delete(message.id as number)
						if ("error" in message && message.error) {
							pending.reject(new Error(`LSP error: ${message.error.message}`))
						} else {
							pending.resolve(message.result)
						}
					}
					// Reply null to server-initiated requests so servers don't block waiting for a response.
					// (e.g. window/workDoneProgress/create, workspace/configuration)
					if ("method" in message) {
						const response: LspJsonRpcResponse = { jsonrpc: "2.0", id: message.id as number, result: null }
						writeMessage(client.proc, response).catch((err) => {
							// Third write site (after sendRequest/sendNotification): a broken pipe
							// on the reply means the server is gone — same teardown, so the corpse
							// can't be handed out until stdout EOF happens to fire. Swallow after
							// teardown: nothing awaits a reply the server will never read.
							closeDeadClient(client, err)
						})
					}
				} else if ("method" in message) {
					if (message.method === "textDocument/publishDiagnostics" && message.params) {
						const params = message.params as PublishDiagnosticsParams
						const diagUri = normalizeFileUri(params.uri)
						client.diagnostics.set(diagUri, {
							diagnostics: params.diagnostics,
							version: params.version ?? null,
						})
						client.diagnosticsVersion++
						// Resolve any waiters waiting for diagnostics on this URI.
						// Single-shot: once resolved, the waiter is removed; a subsequent
						// publishDiagnostics for the same URI won't re-resolve it.
						const waiters = client.diagnosticWaiters.get(diagUri)
						if (waiters) {
							client.diagnosticWaiters.delete(diagUri)
							client.pendingDiagBaseline.delete(diagUri)
							for (const waiter of waiters) {
								waiter.resolve()
							}
						}
					} else if (message.method === "$/progress" && message.params) {
						const params = message.params as { token: string | number; value?: { kind?: string } }
						if (params.value?.kind === "begin") {
							client.activeProgressTokens.add(params.token)
						} else if (params.value?.kind === "end") {
							client.activeProgressTokens.delete(params.token)
							if (client.activeProgressTokens.size === 0) client.settleProjectLoaded()
						}
					}
				}

				parsed = parseMessage(client.messageBuffer)
			}
		}
	} catch (err) {
		// Remove the zombie client so the next getOrCreateClient spawns a
		// fresh server instead of returning a dead client whose reader has
		// stopped.
		closeDeadClient(client, err)
	} finally {
		reader.releaseLock()
		client.isReading = false
	}
}

// =============================================================================
// Client Lifecycle
// =============================================================================

const PROJECT_LOAD_TIMEOUT_MS = 15_000
const DEFAULT_TIMEOUT_MS = 30_000

/** Number of live sessions sharing this process's client registry. The TUI
 *  runs one session per process; the ACP server hosts concurrent sessions,
 *  and one session's shutdown must never kill chains another session is
 *  still using. shutdownAll only runs when the LAST session ends. Session
 *  hooks call noteSessionStart/noteSessionEnd; a crashed session can leak a
 *  reference and delay shutdown, which the idle reaper backstops. */
let liveSessions = 0

export function noteSessionStart(): void {
	liveSessions++
}

export function noteSessionEnd(): void {
	liveSessions--
	if (liveSessions <= 0) {
		liveSessions = 0
		shutdownAll()
	}
}

/** Mark a client as doing lifecycle work that registers no JSON-RPC request
 *  (file reads, didOpen/didChange writes, timed diagnostics waits). Without
 *  this, the evictable filter and the reaper see such a chain as "idle" and
 *  can SIGTERM it mid-span. Returns the end function — call exactly once. */
export function beginClientWork(client: LspClient): () => void {
	client.inFlightWork++
	let done = false
	return () => {
		if (done) return
		done = true
		client.inFlightWork--
	}
}

/** A chain is busy when it has in-flight requests, diagnostic waiters, or
 *  non-request lifecycle work (file reads, timed waits). The single source
 *  for the evictable filter — MAX_CHAINS eviction and the reaper both use
 *  it, so a busy-chain check added anywhere can't drift between the two. */
function isChainBusy(client: LspClient): boolean {
	return client.pendingRequests.size > 0 || client.diagnosticWaiters.size > 0 || client.inFlightWork > 0
}

/** Era-safe delete: drop the entry only if it is still `ref`'s. Keys are
 *  reused across eras (shutdownAll clears, respawns re-register); a by-key
 *  delete from a dying era would drop the new era's entry under the same
 *  key. */
function deleteIfOwned<T>(map: Map<string, T>, key: string, ref: T): void {
	if (map.get(key) === ref) map.delete(key)
}

/** Remove a client from the registries only if it is still the registered
 *  entry for its key. Keys are reused by respawns during the eviction grace
 *  window; deleting by key alone can drop a healthy replacement chain that a
 *  dying chain's exited/reader handlers know nothing about. The clientLocks
 *  delete inside is covered by the same guard: a respawn registers clients
 *  and clientLocks in one synchronous tick, so if a respawn owned the slot
 *  the identity check would already have failed — the lock entry can only be
 *  this creator's own, never a replacement's. */
function removeClientFromRegistries(client: LspClient): void {
	if (clients.get(client.name) === client) {
		clients.delete(client.name)
		clientLocks.delete(client.name)
	}
}

const PROCESS_TREE_TIMEOUT_MS = 5000

function hasErrnoCode(err: unknown, code: string): boolean {
	return typeof err === "object" && err !== null && "code" in err && err.code === code
}

async function withTerminationTimeout(work: Promise<void>, client: LspClient): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`Cannot terminate TypeScript LSP process tree for ${client.name}: timed out`)),
					PROCESS_TREE_TIMEOUT_MS,
				)
			}),
		])
	} finally {
		if (timer) clearTimeout(timer)
	}
}

const goneProcessGroups = new WeakSet<LspClient>()

async function terminateProcessTree(client: LspClient): Promise<void> {
	const pid = client.proc.pid
	if (pid === undefined) throw new Error(`Cannot terminate TypeScript LSP process tree for ${client.name}: missing PID`)

	if (process.platform === "win32") {
		const taskkill = new Promise<void>((resolve, reject) => {
			execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, (err) => {
				if (err) reject(new Error(`Cannot terminate TypeScript LSP process tree for ${client.name}`, { cause: err }))
				else resolve()
			})
		})
		await withTerminationTimeout(
			taskkill.then(() => client.proc.exited),
			client,
		)
		return
	}

	const terminateGroup = async (): Promise<void> => {
		// Once the group is confirmed gone, its id can be reused by an
		// unrelated group. A retry must only wait for the exit, never signal.
		if (goneProcessGroups.has(client)) {
			await client.proc.exited
			return
		}
		try {
			process.kill(-pid, "SIGKILL")
		} catch (err) {
			if (!hasErrnoCode(err, "ESRCH")) {
				throw new Error(`Cannot terminate TypeScript LSP process tree for ${client.name}`, { cause: err })
			}
		}
		const deadline = Date.now() + PROCESS_TREE_TIMEOUT_MS
		while (true) {
			try {
				process.kill(-pid, 0)
			} catch (err) {
				if (hasErrnoCode(err, "ESRCH")) {
					goneProcessGroups.add(client)
					break
				}
				throw new Error(`Cannot verify TypeScript LSP process-tree termination for ${client.name}`, { cause: err })
			}
			if (Date.now() >= deadline) throw new Error(`TypeScript LSP process tree survived revocation for ${client.name}`)
			await new Promise((resolve) => setTimeout(resolve, 20))
		}
		await client.proc.exited
	}
	await withTerminationTimeout(terminateGroup(), client)
}

/** Identity-based teardown state is independent of acquisition registries.
 *  Failed and in-flight trees stay retryable; a healthy same-key replacement
 *  is a different object and cannot overwrite this state. */
const revokedTypeScriptClients = new Set<LspClient>()
const revocationTeardowns = new Map<LspClient, Promise<void>>()
/** Every workspace TypeScript chain whose process tree has not exited.
 *  Eviction and dead-client teardown drop a chain from `clients` before its
 *  process tree is gone, so revocation cannot rely on the registry alone. */
const liveTypeScriptClients = new Set<LspClient>()
const PROCESS_GROUP_POLL_MS = 250

/** Fake test processes never exit, so their chains would leak into later
 *  revocation tests. Production chains leave the set when their tree exits. */
export function resetLiveTypeScriptClientsForTests(): void {
	liveTypeScriptClients.clear()
}

function processGroupAlive(client: LspClient): boolean {
	const pid = client.proc.pid
	if (process.platform === "win32" || pid === undefined || goneProcessGroups.has(client)) return false
	try {
		process.kill(-pid, 0)
		return true
	} catch (err) {
		// EPERM still proves the group exists.
		return !hasErrnoCode(err, "ESRCH")
	}
}

/** A leader can exit while a same-group descendant keeps running, so keep the
 *  chain revocable until its POSIX group is empty. Stop polling as soon as
 *  the group is gone: after that its id can belong to an unrelated group. */
function untrackWhenProcessTreeExits(client: LspClient): void {
	if (!processGroupAlive(client)) {
		liveTypeScriptClients.delete(client)
		return
	}
	const timer = setInterval(() => {
		if (liveTypeScriptClients.has(client) && processGroupAlive(client)) return
		clearInterval(timer)
		liveTypeScriptClients.delete(client)
	}, PROCESS_GROUP_POLL_MS)
	timer.unref?.()
}

function detachTypeScriptClient(client: LspClient): void {
	client.revoked = true
	revokedTypeScriptClients.add(client)
	removeClientFromRegistries(client)
	for (const key of fileOperationLocks.keys()) {
		if (key.startsWith(`${client.name}:`)) fileOperationLocks.delete(key)
	}
	const err = new TypeScriptRevocationError()
	for (const pending of client.pendingRequests.values()) pending.reject(err)
	client.pendingRequests.clear()
	client.settleProjectLoaded(err)
}

function sharedTeardown(client: LspClient): Promise<void> {
	const existing = revocationTeardowns.get(client)
	if (existing) return existing
	const teardown = terminateProcessTree(client)
	revocationTeardowns.set(client, teardown)
	teardown.then(
		() => {
			revocationTeardowns.delete(client)
			revokedTypeScriptClients.delete(client)
		},
		// The client stays in the revoked set so a later denial retries the
		// actual process tree.
		() => revocationTeardowns.delete(client),
	)
	return teardown
}

/** Revoke every workspace TypeScript chain conservatively. POSIX clients own
 *  a process group, so waiting for the group to disappear proves classic
 *  wrapper and tsserver descendants are gone rather than only the wrapper. */
export async function terminateWorkspaceTypeScriptClients(): Promise<void> {
	for (const client of [...liveTypeScriptClients]) detachTypeScriptClient(client)

	const outcomes = await Promise.allSettled([...revokedTypeScriptClients].map(sharedTeardown))
	const failure = outcomes.find((outcome) => outcome.status === "rejected")
	if (failure) throw failure.reason
}

export async function getOrCreateClient(
	config: ServerConfig,
	clientRoot: string,
	scope: LspExecutionScope,
): Promise<LspClient> {
	assertCanAcquireServerAtRoot(config, clientRoot, scope)
	const key = `${config.command}:${clientRoot}`

	const existing = clients.get(key)
	if (existing) {
		existing.lastActivity = Date.now()
		return existing
	}

	assertCanAcquireServer(config, scope)
	const existingLock = clientLocks.get(key)
	if (existingLock) {
		const client = await existingLock
		assertCanAcquireServer(config, scope)
		return client
	}

	// Keep denial before eviction and in the same synchronous segment as spawn.
	assertCanAcquireServer(config, scope)

	// Cap concurrent chains. A real server plus its spawned children (two
	// tsserver processes + typings installer) is a GB-class allocation — the
	// verified cross-root multiplier. Before spawning chain #MAX_CHAINS+1,
	// evict the least-recently-active idle chain. Busy chains are never
	// evicted; if every chain is busy we exceed the cap temporarily rather
	// than breaking active work.
	if (clients.size >= MAX_CHAINS) {
		const evictable = [...clients.values()]
			.filter((c) => !isChainBusy(c))
			.sort((a, b) => a.lastActivity - b.lastActivity)[0]
		if (evictable) evictClient(evictable)
	}

	// Hoisted so the creator's finally can identity-check the lock against
	// this exact promise (a post-shutdown respawn may own the slot by then).
	// The IIFE body reads it before the assignment lands (deferred execution).
	let clientPromise!: Promise<LspClient>
	clientPromise = (async () => {
		// Bun global available at runtime but not typed — use globalThis cast
		// biome-ignore lint/suspicious/noExplicitAny: Bun not typed without @types/bun
		const Bun = (globalThis as any).Bun
		assertCanAcquireServer(config, scope)
		const proc = Bun.spawn([config.command, ...(config.args ?? [])], {
			cwd: clientRoot,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			// POSIX revocation signals this client's complete process group.
			detached: process.platform !== "win32" && isWorkspaceTypeScript(config),
		}) as BunProcess

		let settleProjectLoaded!: (err?: Error) => void
		const projectLoaded = new Promise<void>((resolve, reject) => {
			settleProjectLoaded = (err) => {
				clearTimeout(timeout)
				if (err) reject(err)
				else resolve()
			}
		})
		const timeout = setTimeout(() => settleProjectLoaded(), PROJECT_LOAD_TIMEOUT_MS)
		// Shutdown rejects projectLoaded for chains whose creator has already
		// returned (skipProjectLoadWait) or is gone — mark a handled branch so the
		// rejection surfaces only to real awaiters.
		projectLoaded.catch(() => {})

		const client: LspClient = {
			name: key,
			cwd: clientRoot,
			workspaceTypeScript: isWorkspaceTypeScript(config),
			revoked: false,
			proc,
			requestId: 0,
			diagnostics: new Map(),
			diagnosticsVersion: 0,
			pendingDiagBaseline: new Map(),
			diagnosticWaiters: new Map(),
			openFiles: new Map(),
			pendingRequests: new Map(),
			messageBuffer: Buffer.alloc(0),
			isReading: false,
			lastActivity: Date.now(),
			activeProgressTokens: new Set(),
			inFlightWork: 0,
			projectLoaded,
			settleProjectLoaded,
		}
		clients.set(key, client)
		if (client.workspaceTypeScript) liveTypeScriptClients.add(client)
		ensureReaperRunning()

		// biome-ignore lint/suspicious/noExplicitAny: Bun not typed without @types/bun
		;(proc as any).exited.then(() => {
			if (client.workspaceTypeScript) untrackWhenProcessTreeExits(client)
			// This handler runs when the process dies — possibly during/after
			// an eviction grace window in which a same-key respawn A' already
			// took the registry slot. Deleting by key would drop A' from every
			// registry while its process stays alive (leaked). Remove by identity.
			removeClientFromRegistries(client)
			// biome-ignore lint/suspicious/noExplicitAny: Bun not typed without @types/bun
			const err = new Error(`LSP server exited (code ${(proc as any).exitCode})`)
			// A creator parked on projectLoaded must throw, not resolve with a
			// dead chain — same invariant shutdownAll enforces. Small writes to
			// dead pipes are silently swallowed in real Bun, so exit can be the
			// only death signal mid-init. No-op when creation already settled
			// (e.g. a normal shutdown after a successful session start).
			client.settleProjectLoaded(err)
			for (const pending of client.pendingRequests.values()) pending.reject(err)
			client.pendingRequests.clear()
		})

		startMessageReader(client)
		// Drain stderr to prevent pipe buffer filling and blocking gopls stdout.
		// Surface the output under NODE_DEBUG=kimchi:lsp — a server that dies
		// mid-session (the v1.21.0 crash incident) used to leave no evidence
		// of why. debug() only, never console: raw writes corrupt the TUI.
		;(async () => {
			const reader = client.proc.stderr.getReader()
			const decoder = new TextDecoder()
			let pending = ""
			try {
				while (true) {
					const { done, value } = await reader.read()
					if (done) break
					pending += decoder.decode(value, { stream: true })
					const { lines, rest } = splitStderrLines(pending)
					pending = rest
					for (const line of lines) {
						const trimmed = line.trimEnd()
						if (trimmed) debug(`LSP stderr [${client.name}]: ${trimmed}`)
					}
				}
				// Flush any trailing partial line the server wrote without a newline
				// (decoder.decode() with no args also flushes pending UTF-8 state).
				const tail = (pending + decoder.decode()).trimEnd()
				if (tail) debug(`LSP stderr [${client.name}]: ${tail}`)
			} finally {
				reader.releaseLock()
			}
		})().catch((err) => {
			// The stderr stream can error when closeDeadClient's kill races an
			// in-flight read. Swallow via debug(): an escaping rejection would be
			// fatal in Bun — the exact crash class this module guards against.
			debug(`LSP stderr drain failed [${client.name}]: ${err instanceof Error ? err.message : String(err)}`)
		})

		// Init is a lifecycle span: after the `initialize` response resolves,
		// nothing registers a pendingRequest until projectLoaded resolves (up to
		// PROJECT_LOAD_TIMEOUT_MS). Without the span, the evictable filter and the
		// reaper see a mid-startup chain as idle; evictClient would then SIGTERM
		// it mid-startup and the creating caller would get the death as an error
		// instead of a working client.
		const endInitWork = beginClientWork(client)

		try {
			const initOpts = { ...(config.initOptions ?? {}) }
			if (config.command === "typescript-language-server") {
				const tsserverPath = resolveTsserverPath(clientRoot)
				if (tsserverPath) {
					const existing = typeof initOpts.tsserver === "object" && initOpts.tsserver !== null ? initOpts.tsserver : {}
					initOpts.tsserver = { ...existing, path: tsserverPath }
				}
			}
			await sendRequest(client, "initialize", {
				processId: process.pid,
				rootUri: fileToUri(clientRoot),
				rootPath: clientRoot,
				capabilities: CLIENT_CAPABILITIES,
				initializationOptions: initOpts,
				workspaceFolders: [{ uri: fileToUri(clientRoot), name: clientRoot.split("/").pop() ?? "workspace" }],
			})
			await sendNotification(client, "initialized", {})
			// Servers that never emit $/progress cycles (e.g. the TypeScript 7
			// native server) never satisfy projectLoaded's token tracking, so
			// the wait would stall on the fixed timeout at every startup.
			if (!config.skipProjectLoadWait) await client.projectLoaded
			return client
		} catch (err) {
			// Identity-checked like every registry removal: by the time this
			// runs, a post-shutdown or post-crash respawn may own the slot.
			removeClientFromRegistries(client)
			proc.kill()
			throw err
		} finally {
			deleteIfOwned(clientLocks, key, clientPromise)
			endInitWork()
		}
	})()

	clientLocks.set(key, clientPromise)
	clientPromise.catch((err) => {
		if (err instanceof TypeScriptProjectTrustError) deleteIfOwned(clientLocks, key, clientPromise)
	})
	return clientPromise
}

export function shutdownAll(): void {
	if (reaperTimer) {
		clearInterval(reaperTimer)
		reaperTimer = undefined
	}
	const all = Array.from(clients.values())
	clients.clear()
	// Era teardown: every lock belongs to a chain that is being killed. A
	// post-shutdown getOrCreateClient must lazily spawn a fresh chain — same
	// invariant as the reader-crash zombie cleanup — not await a dying
	// creator that will return a dead client.
	clientLocks.clear()
	fileOperationLocks.clear()
	const err = new Error("LSP shutdown")
	for (const client of all) {
		for (const pending of client.pendingRequests.values()) pending.reject(err)
		client.pendingRequests.clear()
		// Awaiting creators must throw, not resolve with a dead chain.
		client.settleProjectLoaded(err)
		sendRequest(client, "shutdown", null).catch(() => {})
		client.proc.kill()
	}
}

/**
 * Evict a single client: drop it from the registry, reject its pending
 * requests, ask the server politely to shut down, then SIGTERM after a
 * grace period. Backstopped by the server's stdio-EOF self-termination
 * (verified 2026-10-09: a SIGKILLed harness's chain dies within ~10s even
 * when nothing sends shutdown).
 */
// =============================================================================
// Idle Reaper
// =============================================================================

let reaperTimer: ReturnType<typeof setInterval> | undefined

/**
 * Reap every chain idle for at least `idleMs`, using `evict` (defaults to
 * evictClient). Returns the number of reaped chains. Exported for tests —
 * the time source and threshold are parameters so the sweep logic is
 * exercised without wall-clock waits.
 *
 * Busy chains (in-flight requests, diagnostic waiters, or lifecycle work)
 * are never reaped: killing mid-span breaks an active operation to save
 * memory that an active chain would immediately re-allocate.
 */
export function reapIdleClients(now: number, idleMs: number, evict: (client: LspClient) => void = evictClient): number {
	let reaped = 0
	for (const client of [...clients.values()]) {
		if (isChainBusy(client)) continue
		if (now - client.lastActivity < idleMs) continue
		evict(client)
		reaped++
	}
	return reaped
}

/**
 * Start the sweep on first client creation. unref'd: the reaper must never
 * keep a host process (ACP server, headless run) alive to manage children.
 * Cleared by shutdownAll so a new session starts with no stale interval.
 */
function ensureReaperRunning(): void {
	if (reaperTimer) return
	reaperTimer = setInterval(() => reapIdleClients(Date.now(), EFFECTIVE_IDLE_EVICT_MS), LSP_REAPER_SWEEP_MS)
	reaperTimer.unref?.()
}

export function evictClient(client: LspClient, graceMs = LSP_EVICT_GRACE_MS): void {
	// Identity-checked like every registry removal — evictClient is called
	// only for registered clients, but the same guard keeps it robust if a
	// respawn ever holds the slot at call time.
	removeClientFromRegistries(client)
	const err = new Error("LSP client evicted")
	for (const pending of client.pendingRequests.values()) pending.reject(err)
	client.pendingRequests.clear()
	sendRequest(client, "shutdown", null).catch(() => {})
	const timer = setTimeout(() => client.proc.kill(), graceMs)
	// The kill timer must never keep a host process (ACP server, headless
	// run) alive just to terminate a child.
	timer.unref?.()
}

// =============================================================================
// Protocol
// =============================================================================

export async function sendRequest(client: LspClient, method: string, params: unknown): Promise<unknown> {
	// The process is gone, so a write would only wait for the request timeout.
	if (client.revoked) throw new TypeScriptRevocationError()
	const id = ++client.requestId
	const request: LspJsonRpcRequest = { jsonrpc: "2.0", id, method, params }
	client.lastActivity = Date.now()

	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			client.pendingRequests.delete(id)
			reject(new Error(`LSP ${method} timed out after ${DEFAULT_TIMEOUT_MS}ms`))
		}, DEFAULT_TIMEOUT_MS)

		client.pendingRequests.set(id, {
			resolve: (v) => {
				clearTimeout(timer)
				resolve(v)
			},
			reject: (e) => {
				clearTimeout(timer)
				reject(e)
			},
			method,
		})

		writeMessage(client.proc, request).catch((err) => {
			clearTimeout(timer)
			client.pendingRequests.delete(id)
			// A failed write means the server is gone — evict the corpse so the
			// next operation respawns a fresh chain instead of writing into the
			// dead pipe again.
			closeDeadClient(client, err)
			reject(client.revoked ? new TypeScriptRevocationError() : err)
		})
	})
}

export async function sendNotification(client: LspClient, method: string, params: unknown): Promise<void> {
	// A revoked chain was killed on purpose. A plain write error here would be
	// recorded as a server failure and block a later re-grant.
	if (client.revoked) throw new TypeScriptRevocationError()
	const notification: LspJsonRpcNotification = { jsonrpc: "2.0", method, params }
	client.lastActivity = Date.now()
	try {
		await writeMessage(client.proc, notification)
	} catch (err) {
		if (client.revoked) throw new TypeScriptRevocationError()
		// The server is gone. Evict the corpse so the next getOrCreateClient
		// respawns a fresh chain, then rethrow: callers (e.g. the tool-result
		// file sync) rely on the rejection to mark the server failed.
		closeDeadClient(client, err)
		throw err
	}
}

/**
 * Fetch diagnostics via the LSP 3.17 pull model (textDocument/diagnostic)
 * for servers without publishDiagnostics push support (e.g. the TypeScript 7
 * native server). Stores the result in client.diagnostics exactly like a
 * push notification would, so downstream readers don't care which model
 * served it.
 */
export async function pullDiagnostics(client: LspClient, uri: string): Promise<Diagnostic[]> {
	const result = await sendRequest(client, "textDocument/diagnostic", {
		textDocument: { uri },
	})
	const items = (result as { items?: Diagnostic[] } | null)?.items
	const diagnostics = Array.isArray(items) ? items : []
	client.diagnostics.set(uri, { diagnostics, version: client.openFiles.get(uri)?.version ?? null })
	client.diagnosticsVersion++
	return diagnostics
}

// =============================================================================
// File Sync
// =============================================================================

export async function ensureFileOpen(client: LspClient, filePath: string): Promise<void> {
	const endWork = beginClientWork(client)
	try {
		await ensureFileOpenInner(client, filePath)
	} finally {
		endWork()
	}
}

async function ensureFileOpenInner(client: LspClient, filePath: string): Promise<void> {
	const uri = fileToUri(filePath)
	if (client.openFiles.has(uri)) return

	const lockKey = `${client.name}:${uri}`
	const existingLock = fileOperationLocks.get(lockKey)
	if (existingLock) {
		await existingLock
		return
	}

	const openPromise = (async () => {
		if (client.openFiles.has(uri)) return
		let content: string
		try {
			// biome-ignore lint/suspicious/noExplicitAny: Bun not typed without @types/bun
			const Bun = (globalThis as any).Bun
			content = await Bun.file(filePath).text()
		} catch {
			return // file doesn't exist
		}
		const languageId = detectLanguageId(filePath)
		await sendNotification(client, "textDocument/didOpen", {
			textDocument: { uri, languageId, version: 1, text: content },
		})
		client.openFiles.set(uri, { version: 1, languageId })
		evictLRUOpenDocuments(client)
		client.lastActivity = Date.now()
	})()

	fileOperationLocks.set(lockKey, openPromise)
	// Era-safe: a lock freed early (shutdownAll) may have been replaced by a new chain's lock under the same key.
	try {
		await openPromise
	} finally {
		deleteIfOwned(fileOperationLocks, lockKey, openPromise)
	}
}

export async function refreshFile(client: LspClient, filePath: string): Promise<void> {
	const endWork = beginClientWork(client)
	try {
		await refreshFileInner(client, filePath)
	} finally {
		endWork()
	}
}

async function refreshFileInner(client: LspClient, filePath: string): Promise<void> {
	const uri = fileToUri(filePath)
	const lockKey = `${client.name}:${uri}`

	const existingLock = fileOperationLocks.get(lockKey)
	if (existingLock) await existingLock

	const refreshPromise = (async () => {
		// Capture the diagnosticsVersion baseline BEFORE deleting so a
		// waitForDiagnostics call after this returns can detect the next
		// publishDiagnostics even if it races with the call.
		client.pendingDiagBaseline.set(uri, client.diagnosticsVersion)
		client.diagnostics.delete(uri)
		const info = client.openFiles.get(uri)
		// Bump recency: open-and-refresh both re-insert at the Map tail, so the
		// first key is always the least-recently-used document.
		if (info) {
			client.openFiles.delete(uri)
			client.openFiles.set(uri, info)
		}

		if (!info) {
			await ensureFileOpen(client, filePath)
			// Send didSave after didOpen so servers like gopls publish diagnostics
			const uri = fileToUri(filePath)
			await sendNotification(client, "textDocument/didSave", { textDocument: { uri } })
			return
		}

		let content: string
		try {
			// biome-ignore lint/suspicious/noExplicitAny: Bun not typed without @types/bun
			const Bun = (globalThis as any).Bun
			content = await Bun.file(filePath).text()
		} catch {
			return
		}

		const version = ++info.version
		await sendNotification(client, "textDocument/didChange", {
			textDocument: { uri, version },
			contentChanges: [{ text: content }],
		})
		await sendNotification(client, "textDocument/didSave", {
			textDocument: { uri },
			text: content,
		})
		client.lastActivity = Date.now()
	})()

	fileOperationLocks.set(lockKey, refreshPromise)
	// Era-safe: a lock freed early (shutdownAll) may have been replaced by a new chain's lock under the same key.
	try {
		await refreshPromise
	} finally {
		deleteIfOwned(fileOperationLocks, lockKey, refreshPromise)
	}
}

export function getAllClients(): LspClient[] {
	return Array.from(clients.values())
}

/**
 * Bound the per-client open-document set. Documents were historically never
 * closed (didClose was never sent), so every synced file stayed pinned in
 * the server for the session's life. Map insertion order doubles as recency
 * — ensuresFileOpen and refreshFile both (re-)insert at the tail, so the
 * first key is the least-recently-used document. Eviction beyond
 * OPEN_DOCS_MAX drops the oldest entry plus its cached diagnostics and
 * notifies the server with didClose so it can release the file.
 */
function evictLRUOpenDocuments(client: LspClient): void {
	while (client.openFiles.size > OPEN_DOCS_MAX) {
		const oldest = client.openFiles.keys().next().value
		if (oldest === undefined) return
		client.openFiles.delete(oldest)
		client.diagnostics.delete(oldest)
		client.pendingDiagBaseline.delete(oldest)
		sendNotification(client, "textDocument/didClose", { textDocument: { uri: oldest } }).catch(() => {})
	}
}

// =============================================================================
// Diagnostic Notification Wait
// =============================================================================

/**
 * Wait for the LSP server's `textDocument/publishDiagnostics` notification for
 * the given URI, returning as soon as fresh diagnostics arrive. Resolves with
 * `false` on timeout or abort; resolves with `true` once a notification arrives
 * that updates `client.diagnosticsVersion` past the captured baseline.
 *
 * The baseline is taken from `client.pendingDiagBaseline` when present (set by
 * `refreshFile` before it deletes the URI's diagnostics), otherwise from the
 * current `client.diagnosticsVersion`. If `publishDiagnostics` already arrived
 * between `refreshFile()` and this call (so `diagnosticsVersion > baseline`
 * and the URI has a fresh entry), we resolve immediately without registering
 * a waiter or starting a timer. The baseline is cleared on every exit path
 * (success, timeout, abort) so a stale entry can't make a later call look
 * fresh.
 */
export function waitForDiagnostics(
	client: LspClient,
	uri: string,
	options: { signal?: AbortSignal; timeoutMs: number },
): Promise<boolean> {
	const { signal, timeoutMs } = options
	const hasRefreshBaseline = client.pendingDiagBaseline.has(uri)
	const baseline = hasRefreshBaseline ? (client.pendingDiagBaseline.get(uri) as number) : client.diagnosticsVersion

	const clearBaseline = () => {
		if (hasRefreshBaseline) client.pendingDiagBaseline.delete(uri)
	}

	// publishDiagnostics may have arrived after refreshFile() resolved but
	// before this waiter was registered. Use the already-observed fresh
	// diagnostics instead of waiting for another notification or the deadline.
	if (hasRefreshBaseline && client.diagnosticsVersion > baseline && client.diagnostics.has(uri)) {
		clearBaseline()
		return Promise.resolve(true)
	}

	return new Promise<boolean>((resolve) => {
		let settled = false
		const waiter: DiagnosticWaiter = {
			snapshot: baseline,
			resolve: () => finish(true),
		}
		const onAbort = () => finish(false)
		const onTimeout = () => finish(false)

		const finish = (result: boolean) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			signal?.removeEventListener("abort", onAbort)
			clearBaseline()
			const waiters = client.diagnosticWaiters.get(uri)
			if (waiters) {
				waiters.delete(waiter)
				if (waiters.size === 0) client.diagnosticWaiters.delete(uri)
			}
			resolve(result)
		}

		const timer = setTimeout(onTimeout, timeoutMs)

		if (signal?.aborted) return finish(false)
		signal?.addEventListener("abort", onAbort, { once: true })

		let waiters = client.diagnosticWaiters.get(uri)
		if (!waiters) {
			waiters = new Set()
			client.diagnosticWaiters.set(uri, waiters)
		}
		waiters.add(waiter)
	})
}
