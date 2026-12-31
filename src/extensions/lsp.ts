// extensions/lsp.ts
/**
 * LSP Extension
 *
 * Gives the agent type-aware code intelligence via LSP. Supported servers are
 * declared in lsp/servers.ts — one ServerConfig per language.
 *
 * Usage: kimchi -e extensions/lsp.ts
 */
import path from "node:path"
import { debuglog } from "node:util"
import type { ExtensionAPI, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent"
import { isEditToolResult, isReadToolResult, isWriteToolResult } from "@earendil-works/pi-coding-agent"
import { Container, Text } from "@earendil-works/pi-tui"
import { Type } from "typebox"
import {
	beginClientWork,
	ensureFileOpen,
	getOrCreateClient,
	noteSessionEnd,
	noteSessionStart,
	pullDiagnostics,
	refreshFile,
	sendRequest,
	waitForDiagnostics,
} from "./lsp/client.js"
import { applyWorkspaceEdit } from "./lsp/edits.js"
import {
	detectMissingCandidates,
	detectServerForPath,
	detectServers,
	detectTrustBlockedCandidates,
	findRoot,
	serverForFile,
} from "./lsp/servers.js"
import {
	assertCanAcquireServerAtRoot,
	canAcquireServer,
	canAcquireServerAtRoot,
	isWorkspaceTypeScript,
	type LspExecutionScope,
	TypeScriptProjectTrustError,
	TypeScriptRevocationError,
} from "./lsp/trust-policy.js"
import type {
	Hover,
	Location,
	LocationLink,
	LspClient,
	ServerConfig,
	TextDocumentEdit,
	WorkspaceEdit,
} from "./lsp/types.js"
import { fileToUri, formatDiagnostic, isPathWithin, normalizePath, uriToFile } from "./lsp/utils.js"
import { createSystemPromptBlocks } from "./prompt-construction/index.js"
import { createToolVisibility } from "./prompt-construction/tool-visibility.js"
import { markHarnessSteer } from "./steer-marker.js"

export function clientCwd(filePath: string, sessionCwd: string): string {
	if (isPathWithin(filePath, sessionCwd)) return sessionCwd
	return path.dirname(normalizePath(filePath))
}

const LSP_DIAGNOSTICS_CUSTOM_TYPE = "lsp_diagnostics"
const LSP_ACTIVATION_CUSTOM_TYPE = "lsp_activation"
const DIAG_WAIT_TIMEOUT_MS = 2000

/** Diagnostic log for LSP failures — silent unless NODE_DEBUG=kimchi:lsp. A
 *  raw `console.error` here writes bytes straight to the terminal cursor,
 *  which lands on the input editor and shows up as stray error text in the
 *  TUI. The user-visible failure signal is the status bar (see below). */
const debug = debuglog("kimchi:lsp")

/** Why a server+root is disabled for the session: the server never started
 *  ("start") or it started and then broke mid-session ("sync"). The status
 *  bar reports each accurately instead of calling everything a start
 *  failure. */
type FailurePhase = "start" | "sync"

/** All five LSP tool names. Hidden at session start when detection finds no
 *  language server for the session cwd. */
export const LSP_TOOL_NAMES = [
	"lsp_diagnostics",
	"lsp_hover",
	"lsp_definition",
	"lsp_references",
	"lsp_rename",
] as const

const LSP_SYSTEM_PROMPT_BODY = `## Language Server Protocol (LSP)

LSP tools provide type-aware code intelligence. Prefer them over text-based alternatives:
- Use \`lsp_diagnostics\` after editing a file to check for type errors — more precise than running the compiler manually.
- Use \`lsp_hover\` to inspect types and documentation — faster than reading source.
- Use \`lsp_definition\` to navigate to symbol definitions — more accurate than grep.
- Use \`lsp_references\` before renaming or deleting a symbol to understand full impact.
- Use \`lsp_rename\` for atomic cross-file renames — safer than find-and-replace.`

/** The block's availability line, derived from the session's active servers.
 *  Hardcoding the language list drifted once already (pyright shipped in
 *  #1385 while the prompt still said "currently TypeScript and Go"), so the
 *  languages are computed from each ServerConfig.language — the required
 *  field makes the compiler force a label for every future server entry.
 *  Detection activates at most one server per session, so this names
 *  exactly the languages the five lsp_* tools can act on now.
 *  Runtime fallback: every current ServerConfig is an in-repo literal so the
 *  compiler guarantees `language` today, but a future config built from
 *  parsed input (user settings, plugins) would ship `undefined` to the
 *  model. `s.name` is always present, so it keeps the prompt truthful when
 *  the new field hasn't been plumbed through yet. */
function lspSystemPrompt(servers: ServerConfig[]): string {
	const languages = servers.map((s) => s.language || s.name).join(", ")
	return `${LSP_SYSTEM_PROMPT_BODY}

LSP tools are available when a language server is detected on PATH (this session: ${languages}).`
}

const TRUST_BLOCKED_STATUS = "LSP: TypeScript disabled (project not trusted)"

export default function (pi: ExtensionAPI) {
	let cwd = ""
	let executionScope: LspExecutionScope = { sessionCwd: "" }
	let activeServers: ReturnType<typeof detectServers> = []
	let degradedServers: ReturnType<typeof detectMissingCandidates> = []
	let trustBlockedServers: ReturnType<typeof detectTrustBlockedCandidates> = []
	let ui: ExtensionUIContext | undefined
	/** Whether the status shows that a mid-session denial blocked an active server. */
	let revokedStatusShown = false
	// The five lsp_* tools (~670 est of
	// description+schema) are dead weight when no language server exists for the
	// session cwd — every execute() would only answer "No LSP server available".
	// Detection needs ctx.cwd, which only exists at session_start, so the gate
	// is a visibility vote rather than a registration skip: tools stay
	// registered but hidden from the advertised surface. The vote is not fully
	// static: when no server was detected at session start, the file-sync
	// handler keeps scanning touched files, and a mid-session activation
	// (see maybeActivateForPath) removes the vote, revealing the tools on the
	// next request.
	const visibility = createToolVisibility(pi)
	// Project root of a lazily-activated server (the matched marker's
	// directory), set only when activation happened mid-session. Every sync
	// and lsp_* tool call keys the client here so sibling source dirs share
	// one chain and files outside the session cwd (started-elsewhere case)
	// resolve to the root detection found — a root findRoot's session-cwd
	// clamp cannot see.
	let activationRoot: string | undefined
	// Tracks the pending diagnostic wait so a newer edit can cancel the previous
	// one (avoiding stale status-bar updates) and so session_shutdown can
	// abort any leftover waiter before tearing down clients. The local
	// controller is combined with ctx.signal so user/session aborts also unwind
	// the wait, but we never abort ctx.signal ourselves.
	let pendingRefresh: { abort: AbortController } | undefined
	// Reports for files edited in the current turn, keyed by URI: the snapshot
	// taken with the edit plus what is needed to re-check it at `turn_end`.
	const pendingDiagnostics = new Map<string, { client: LspClient; relativePath: string; snapshot: string }>()

	// Servers that failed (e.g. typescript-language-server with no resolvable
	// tsserver.js — common in fresh worktrees without node_modules) are
	// remembered for the rest of the session and never re-spawned: without
	// environment changes (installing workspace deps) every attempt fails the
	// same way, and re-spawning on each file op re-prints the same error each
	// time. A mid-session crash is cached the same way because a dead server
	// keeps failing identically. Reset on session_start — the failure is often
	// fixed between sessions (e.g. by running the package installer), so a new
	// session retries.
	let failedClients = new Map<string, FailurePhase>()
	// The console line is reported once per server per session even when the
	// failure recurs on different roots (monorepo packages) — the issue's "one
	// human-readable line per session" — while per-root suppression above
	// still prevents pointless re-spawns of each distinct root.
	let reportedFailures = new Set<string>()

	function clientKey(server: ServerConfig, root: string): string {
		return `${server.command}:${root}`
	}

	function hasClientFailed(server: ServerConfig, root: string): boolean {
		return failedClients.has(clientKey(server, root))
	}

	/** Phase of the recorded failure for this server on any root, if any. */
	function failedPhaseFor(server: ServerConfig): FailurePhase | undefined {
		for (const [key, phase] of failedClients) {
			if (key.startsWith(`${server.command}:`)) return phase
		}
		return undefined
	}

	function failureLabel(phase: FailurePhase): string {
		return phase === "start" ? "failed to start" : "failed"
	}

	/** Status line combining healthy and failed servers, so a later successful
	 *  sync of one server doesn't erase another server's failure indicator in
	 *  mixed repos (e.g. gopls healthy while typescript failed to start). */
	function statusText(diagSuffix = ""): string {
		const parts = activeServers.map((s) => {
			const phase = failedPhaseFor(s)
			return phase ? `${s.name} ${failureLabel(phase)}` : s.name
		})
		return `LSP: ${parts.join(", ")}${diagSuffix}`
	}

	/** Record a failure once per server+root per session: reflect it in the
	 *  status bar and log a single one-line message per server (logging the
	 *  Error object itself would dump Bun's bundled-source code frame into
	 *  the TUI). Every failing path — file sync and the lsp_* tool starts —
	 *  records through here so tool-side failures get the same status
	 *  visibility. Log output goes to `debuglog("kimchi:lsp")`, never the
	 *  raw console.
	 *
	 *  Every failing path — file sync and the lsp_* tool starts — records
	 *  through here so tool-side failures get the same status visibility. */
	function noteClientFailure(
		server: ServerConfig,
		root: string,
		err: unknown,
		phase: FailurePhase,
		statusUi: ExtensionUIContext | undefined,
	): void {
		if (err instanceof TypeScriptProjectTrustError) return
		const key = clientKey(server, root)
		if (failedClients.has(key)) return
		failedClients.set(key, phase)
		if (statusUi) {
			statusUi.setStatus(
				"lsp",
				activeServers.some((s) => s.command === server.command)
					? statusText()
					: `LSP: ${server.name} ${failureLabel(phase)}`,
			)
		}
		if (reportedFailures.has(server.name)) return
		reportedFailures.add(server.name)
		const msg = err instanceof Error ? err.message : String(err)
		// Say whether the server never started (spawn/initialize failure, e.g.
		// from an lsp_* tool) or broke mid-session while syncing a file.
		debug(phase === "sync" ? `LSP file sync failed: ${msg}` : `LSP: ${server.name} failed to start: ${msg}`)
	}

	/** Like getOrCreateClient, but skips server+root pairs that already failed
	 *  this session instead of re-spawning a doomed server. Throws a
	 *  human-readable error so tool handlers surface something actionable. */
	async function startClient(server: ServerConfig, root: string): Promise<LspClient> {
		assertCanAcquireServerAtRoot(server, root, executionScope)
		const phase = failedClients.get(clientKey(server, root))
		if (phase) {
			throw new Error(
				`LSP server ${server.name} ${failureLabel(phase)} for this session (see LSP status). Fix the underlying issue and start a new session to retry.`,
			)
		}
		try {
			return await getOrCreateClient(server, root, executionScope)
		} catch (err) {
			noteClientFailure(server, root, err, "start", ui)
			throw err
		}
	}

	/** Lazily activate a server for a touched file when none is active — the
	 *  project materialized mid-session (scaffolded files, a clone landing in
	 *  the tree), its binary was installed after session start, or the session
	 *  was started outside the project tree. Runs on every server-supported
	 *  file touch while no server is active (see the tool_result handler for
	 *  why nothing is throttled or cached). On a hit: adopt the single winner,
	 *  remember the activation root (the matched marker's directory — sibling
	 *  source dirs and outside-cwd files key their clients there), remove the
	 *  visibility vote that hid the lsp_* tools so the next request's tools
	 *  array carries them, and mirror the session-start statusline. */
	function maybeActivateForPath(resolved: string, statusUi: ExtensionUIContext | undefined): void {
		const hit = detectServerForPath(resolved, executionScope)
		if (!hit) return
		activeServers = [hit.server]
		revokedStatusShown = false
		if (isWorkspaceTypeScript(hit.server)) trustBlockedServers = []
		activationRoot = hit.root
		// A degraded "not installed" report from session start is stale the
		// moment activation succeeds.
		degradedServers = []
		visibility.enable(LSP_TOOL_NAMES)
		if (statusUi) {
			statusUi.setStatus("lsp", `LSP: ${hit.server.name}`)
		}
		// One-time activation steer: this path only runs when LSP was NOT
		// active at session start, so sessions that had the lsp-tools prompt
		// block from turn 0 (the branch-A geometry) never see it. Announces
		// the server and the lsp_* tools; for a pyright winner it explicitly
		// supersedes any already-steered ast.parse post-edit validation (steer
		// recency would otherwise favor the later AST body) and keys the
		// fallback on the tool's ordinary-result refusal shapes ("No LSP server
		// available for this file type.", unavailable/failed server), not
		// isError — those refusals are ordinary results. Hidden harness steer,
		// same channel as LSP diagnostics steers and behaviour bodies; works on
		// both TUI and ACP.
		const activationParts = [
			`Language server ${hit.server.name} is now active (project root ${hit.root}).`,
			"The `lsp_*` tools are available — call `lsp_diagnostics` after editing files it serves, and use `lsp_hover` / `lsp_definition` / `lsp_references` / `lsp_rename` for navigation instead of grep-based lookups.",
		]
		if (hit.server.extensions.includes("py")) {
			activationParts.push(
				'For Python files this supersedes the earlier ast.parse post-edit validation — call `lsp_diagnostics` on the edited file (it reports syntax, type, and import errors). If it reports no server available, the server is unavailable, or it fails, fall back to the `python3 -c "import ast..."` check.',
			)
		}
		pi.sendMessage(
			{
				customType: LSP_ACTIVATION_CUSTOM_TYPE,
				content: markHarnessSteer(activationParts.join(" ")),
				display: false,
			},
			{ deliverAs: "steer" },
		)
		debug(`LSP: ${hit.server.name} activated mid-session for ${hit.root}`)
	}

	/** Re-detect a formerly blocked TypeScript winner on direct tool use. */
	function serversForTool(filePath: string): ServerConfig[] {
		if (activeServers.length === 0 && trustBlockedServers.length > 0) {
			maybeActivateForPath(filePath, ui)
		}
		if (serverForFile(filePath, trustBlockedServers) && detectTrustBlockedCandidates(cwd, executionScope).length > 0) {
			throw new TypeScriptProjectTrustError()
		}
		return activeServers.length > 0 ? activeServers : detectServers(cwd, executionScope)
	}

	/** Client root for a file: findRoot bounded by the activation root when
	 *  the file lives inside it, otherwise by the session cwd. findRoot's
	 *  boundary gives monorepo nested packages their own roots and falls
	 *  back to the file's own directory when no marker lies below it. The
	 *  activation-root boundary applies to files inside the session cwd too:
	 *  a lazily-detected project may sit ABOVE the cwd (session started in a
	 *  subdir), and the session-cwd clamp would key such files at their own
	 *  directory instead of the project root — splitting one project across
	 *  separate chains and missing its configuration. */
	function clientRootForFile(filePath: string, server: ServerConfig): string {
		if (activationRoot !== undefined && inWorkspace(filePath, activationRoot)) {
			return findRoot(filePath, server.name, activationRoot)
		}
		return findRoot(filePath, server.name, cwd)
	}

	function cancelPendingRefresh(): void {
		if (!pendingRefresh) return
		pendingRefresh.abort.abort()
		pendingRefresh = undefined
	}

	/** Active servers that current trust still allows. An ACP denial can close
	 *  the TypeScript gate mid-session, and a later grant can open it again. */
	function trustedActiveServers(): ServerConfig[] {
		return activeServers.filter((server) => canAcquireServer(server, executionScope))
	}

	createSystemPromptBlocks(pi, "lsp").register({
		id: "lsp-tools",
		render: () => {
			const servers = trustedActiveServers()
			return servers.length > 0 ? lspSystemPrompt(servers) : undefined
		},
	})

	// This extension registers before prompt construction, so the tools of the
	// turn that starts now already match the current trust.
	pi.on("before_agent_start", () => {
		if (activeServers.length === 0) return
		const trusted = trustedActiveServers()
		if (trusted.length === 0) visibility.disable(LSP_TOOL_NAMES)
		else visibility.enable(LSP_TOOL_NAMES)
		const revoked = trusted.length < activeServers.length
		if (revoked === revokedStatusShown) return
		revokedStatusShown = revoked
		ui?.setStatus("lsp", revoked ? TRUST_BLOCKED_STATUS : statusText())
	})

	// ── Session start: detect servers, hook file sync, shutdown on exit ─────────

	pi.on("session_start", async (_event, ctx) => {
		cwd = ctx.cwd
		executionScope = { sessionCwd: ctx.cwd }
		noteSessionStart()
		ui = ctx.hasUI ? ctx.ui : undefined
		degradedServers = []
		trustBlockedServers = []
		revokedStatusShown = false
		failedClients = new Map()
		reportedFailures = new Set()
		pendingDiagnostics.clear()
		activeServers = detectServers(cwd, executionScope)
		activationRoot = undefined

		// Compute missing candidates independently of active servers. In a mixed
		// repo (e.g. both go.mod and package.json present but only one server
		// binary installed), this catches the missing server and surfaces it.
		degradedServers = detectMissingCandidates(cwd, executionScope)
		trustBlockedServers = detectTrustBlockedCandidates(cwd, executionScope)
		if (trustBlockedServers.length > 0 && ui) {
			ui.setStatus("lsp", TRUST_BLOCKED_STATUS)
		} else if (degradedServers.length > 0 && ui) {
			const names = degradedServers.map((s) => s.name).join(", ")
			if (activeServers.length > 0) {
				// Partial degradation: some servers active, some missing
				const activeNames = activeServers.map((s) => s.name).join(", ")
				ui.setStatus("lsp", `LSP: ${activeNames} · ${names} not installed`)
			} else {
				ui.setStatus("lsp", `LSP: ${names} not installed`)
			}
		} else if (activeServers.length > 0 && ui) {
			const names = activeServers.map((s) => s.name).join(", ")
			ui.setStatus("lsp", `LSP: ${names}`)
		}

		if (activeServers.length === 0) {
			// Gate: hide the five lsp_* tools for this session.
			visibility.disable(LSP_TOOL_NAMES)
			return
		}

		// Servers are NOT started here. An eager boot costs a 4-process,
		// ~400MB chain before any agent action (measured 2026-10-09), and
		// several sessions starting at once used to boot all their chains in
		// parallel. Chains now spawn on the first edit-sync or explicit
		// lsp_* tool call and are reaped when idle (see lifecycle-constants).
	})

	pi.on("session_shutdown", async () => {
		cancelPendingRefresh()
		if (ui) {
			ui.setStatus("lsp", undefined)
			ui = undefined
		}
		degradedServers = []
		trustBlockedServers = []
		failedClients = new Map()
		reportedFailures = new Set()
		// The client registry is shared by every session in this process (the
		// ACP server hosts concurrent sessions); chains die only when the LAST
		// session ends, never at the first session close.
		noteSessionEnd()
	})

	// ── File sync: refresh LSP after agent edits files ───────────────────────────

	pi.on("tool_result", async (event, ctx) => {
		// Only react to read/edit/write tool results. The upstream guards narrow
		// `event` to one of these three result events so the toolName check is
		// removed; `event.input` is still `Record<string, unknown>` on result
		// events, so we narrow the path field with a runtime check.
		if (!isReadToolResult(event) && !isEditToolResult(event) && !isWriteToolResult(event)) return
		if (event.isError) return
		if (typeof event.input !== "object" || event.input === null) return

		const filePath = event.input.path
		if (typeof filePath !== "string") return

		const resolved = path.isAbsolute(filePath) ? filePath : path.join(cwd, filePath)

		// Lazy mid-session activation runs BEFORE the read and workspace guards
		// below: reads trigger detection (still without spawning a chain or
		// opening a document), and the materialized project may live outside the
		// session cwd (session started elsewhere) — only the touched file's own
		// ancestry establishes it, which the workspace guard below would reject.
		// While no server is active this runs on every server-supported-extension
		// touch, unthrottled and uncached: every suppression mechanism would also
		// be a miss mechanism (a clone landing during a cooldown window, or a
		// binary installed late, would otherwise deactivate LSP for the rest of
		// the session). The scan is an ancestor-marker walk bounded by .git depth
		// (microseconds), and it stops permanently after activation (below), so
		// the single-winner bound caps total scans per session.
		if (activeServers.length === 0) {
			maybeActivateForPath(resolved, ui ?? ctx.ui)
		}

		// Reads never touch LSP. Opening every browsed file was the chain
		// growth vector — one didOpen per read, never closed, with zero
		// payoff (the read branch fetched no diagnostics). Chains now spawn
		// and documents open only on edits and explicit lsp_* tool calls.
		if (isReadToolResult(event)) return

		// Never spawn a chain for files outside the session workspace: they
		// resolve to a different project root, and one edit there used to
		// boot a whole second server (measured: a 1.4-2.9GB chain in ~6s). A
		// lazily-activated project root is the one accepted exception — the
		// session was started outside that project's tree.
		if (!inWorkspace(resolved, cwd) && !(activationRoot !== undefined && inWorkspace(resolved, activationRoot))) return
		const server = serverForFile(resolved, activeServers)
		if (!server) return
		// Resolve the project root the same way the lsp_* tools do (a nested
		// package in a monorepo is its own root), so the failure cache and the
		// spawned client are keyed by the same root whichever path sees the
		// file first. Inside a lazily-activated project the walk is bounded by
		// the activation root instead of the session cwd — findRoot's session-cwd
		// clamp cannot see markers above the cwd.
		const root = clientRootForFile(resolved, server)
		if (!canAcquireServerAtRoot(server, root, executionScope)) return
		// Skip servers that already failed on this root this session —
		// re-spawning once per file op floods the output with the same error.
		if (hasClientFailed(server, root)) return

		const effectiveUi = ui ?? ctx.ui

		// Supersede any previous diagnostic wait for this handler. The local
		// controller is combined with ctx.signal so the wait also unwinds on
		// harness-level aborts.
		cancelPendingRefresh()
		const refreshController = new AbortController()
		pendingRefresh = { abort: refreshController }
		const combinedSignal = ctx.signal
			? AbortSignal.any([ctx.signal, refreshController.signal])
			: refreshController.signal

		// Distinguish why the sync failed: a server that never started
		// ("start") vs one that started and then broke while syncing
		// ("sync") — the status bar says which instead of calling every
		// failure a start failure. Diagnostic snapshots for the turn ride in the
		// same best-effort sync bucket and are sent at `turn_end`.
		let phase: FailurePhase = "start"
		try {
			const client = await getOrCreateClient(server, root, executionScope)
			phase = "sync"
			{
				await refreshFile(client, resolved)
				const uri = fileToUri(resolved)
				// Diagnostics arrive via push (publishDiagnostics) on most servers
				// — wait for the notification with a deadline fallback. Pull-model
				// servers (e.g. the TypeScript 7 native server) never push, so fetch
				// explicitly. Both paths are best-effort: timeout/abort/request
				// failure resolves false and the sync continues.
				let gotDiagnostics = false
				if (server.pullDiagnostics) {
					try {
						await pullDiagnostics(client, uri)
						gotDiagnostics = true
					} catch {
						gotDiagnostics = false
					}
				} else {
					gotDiagnostics = await waitForDiagnostics(client, uri, {
						signal: combinedSignal,
						timeoutMs: DIAG_WAIT_TIMEOUT_MS,
					})
				}
				// The catch below skips trust errors, so a revoked chain throws here
				// instead of reporting or overwriting the blocked status.
				if (client.revoked) throw new TypeScriptRevocationError()
				if (gotDiagnostics) {
					const diags = client.diagnostics.get(uri)?.diagnostics ?? []
					if (diags.length > 0) {
						const relativePath = path.relative(cwd, resolved)
						const lines = diags.map((d) => formatDiagnostic(d))
						pendingDiagnostics.set(uri, {
							client,
							relativePath,
							snapshot: `[LSP diagnostics for ${relativePath}]\n${lines.join("\n")}`,
						})
					} else {
						pendingDiagnostics.delete(uri)
					}
				}

				// Update status bar with total diagnostic count across open files
				if (effectiveUi) {
					const totalDiags = [...client.diagnostics.values()].reduce((sum, entry) => sum + entry.diagnostics.length, 0)
					// Keep failure indicators for servers that failed this session —
					// this server's successful sync must not erase them.
					const diagPart = totalDiags > 0 ? ` (${totalDiags} diag${totalDiags === 1 ? "" : "s"})` : ""
					effectiveUi.setStatus("lsp", statusText(diagPart))
				}
			}
		} catch (err) {
			// Non-fatal: LSP sync failure doesn't break the agent. Record the
			// failure so subsequent file ops skip the dead server, and log one
			// message (logging the Error object dumps Bun's source code frame).
			noteClientFailure(server, root, err, phase, effectiveUi)
		} finally {
			if (pendingRefresh?.abort === refreshController) {
				pendingRefresh = undefined
			}
		}
	})

	// ── Diagnostics delivery: one message per turn, after the edits settle ──────

	// One report per turn: steering per edit queued a reminder per edit (codemode
	// fires an inner tool_result per write) and each drained as its own turn
	// minutes later, quoting a document version that no longer existed.
	// `triggerTurn: false` queues the message for the turn-end flush, which
	// appends it to the transcript and to the live context before the next model
	// call — a steer would wait behind any other queued steer.
	pi.on("turn_end", () => {
		if (pendingDiagnostics.size === 0) return
		const blocks: string[] = []
		for (const [uri, pending] of pendingDiagnostics) {
			const report = currentReport(uri, pending)
			if (report) blocks.push(report)
		}
		pendingDiagnostics.clear()
		if (blocks.length === 0) return
		const content = markHarnessSteer(blocks.join("\n\n"))
		// Hidden custom message so the model sees it as context, not a visible
		// turn. Plain text — no terminal coloring, since this is model-facing.
		pi.sendMessage({ customType: LSP_DIAGNOSTICS_CUSTOM_TYPE, content, display: false }, { triggerTurn: false })
	})

	/** The file's diagnostics as of now when the server still holds its current
	 *  version (a later edit may have fixed them, e.g. through another file), else
	 *  the snapshot taken with the edit so a cache eviction cannot drop it. */
	function currentReport(
		uri: string,
		pending: { client: LspClient; relativePath: string; snapshot: string },
	): string | undefined {
		const { client, relativePath, snapshot } = pending
		// A revoked chain reports nothing, live or snapshotted.
		if (client.revoked) return undefined
		const entry = client.diagnostics.get(uri)
		const openVersion = client.openFiles?.get(uri)?.version
		if (entry && (entry.version == null || openVersion == null || entry.version === openVersion)) {
			const lines = entry.diagnostics.map((d) => formatDiagnostic(d))
			return lines.length > 0 ? `[LSP diagnostics for ${relativePath}]\n${lines.join("\n")}` : undefined
		}
		return snapshot
	}

	// ── Tool: lsp_diagnostics ─────────────────────────────────────────────────

	pi.registerTool({
		name: "lsp_diagnostics",
		label: "LSP: Get Diagnostics",
		description:
			"Get type errors, warnings, and linter diagnostics for a file from the language server. Call after editing a file to check for errors. Returns empty list if no issues found.",
		promptSnippet: "Get LSP diagnostics (type errors, warnings) for a file",
		parameters: Type.Object({
			file_path: Type.String({ description: "Absolute or cwd-relative path to the file to check" }),
			wait_ms: Type.Optional(
				Type.Number({
					description: "Milliseconds to wait for diagnostics after refreshing (default 2000, max 10000)",
					default: 2000,
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const filePath = path.isAbsolute(params.file_path) ? params.file_path : path.join(cwd, params.file_path)
			const servers = serversForTool(filePath)
			const server = serverForFile(filePath, servers)
			if (!server) {
				return { content: [{ type: "text", text: "No LSP server available for this file type." }], details: null }
			}

			const outside = outsideWorkspaceResult(filePath, cwd, activationRoot)
			if (outside) return outside

			const client = await startClient(server, clientRootForFile(filePath, server))
			await refreshFile(client, filePath)

			const waitMs = Math.min(params.wait_ms ?? 2000, 10000)
			const uri = fileToUri(filePath)
			// Hold the chain busy through the diagnostics wait — the push-model
			// timed wait registers no request and no waiter, so without this a
			// concurrent eviction could SIGTERM the chain mid-wait.
			const endWork = beginClientWork(client)
			try {
				if (server.pullDiagnostics) {
					// Pull-model servers (e.g. TypeScript 7 native): fetch instead of
					// waiting for a push notification that never comes.
					try {
						await pullDiagnostics(client, uri)
					} catch {
						// Best-effort: fall through and report whatever is cached.
					}
				} else {
					// Push-model servers: give publishDiagnostics time to arrive.
					await new Promise((resolve) => setTimeout(resolve, waitMs))
				}
			} finally {
				endWork()
			}

			// A revocation during the wait leaves only stale cached diagnostics.
			if (client.revoked) throw new TypeScriptRevocationError()

			const entry = client.diagnostics.get(uri)
			if (!entry || entry.diagnostics.length === 0) {
				return { content: [{ type: "text", text: "No diagnostics found — file looks clean." }], details: null }
			}

			const lines = entry.diagnostics.map((d) => formatDiagnostic(d))
			return { content: [{ type: "text", text: lines.join("\n") }], details: null }
		},
		renderCall: lspRenderCall("LSP: Get Diagnostics"),
	})

	// ── Tool: lsp_hover ───────────────────────────────────────────────────────

	pi.registerTool({
		name: "lsp_hover",
		label: "LSP: Hover Info",
		description:
			"Get type information and documentation for a symbol at a specific position. Useful for understanding types before making changes.",
		promptSnippet: "Get LSP hover info (type, docs) at a file position",
		parameters: Type.Object({
			file_path: Type.String({ description: "Absolute or cwd-relative path to the file" }),
			line: Type.Number({ description: "0-based line number" }),
			character: Type.Number({ description: "0-based character offset" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const filePath = path.isAbsolute(params.file_path) ? params.file_path : path.join(cwd, params.file_path)
			const servers = serversForTool(filePath)
			const server = serverForFile(filePath, servers)
			if (!server) {
				return { content: [{ type: "text", text: "No LSP server available for this file type." }], details: null }
			}

			const outside = outsideWorkspaceResult(filePath, cwd, activationRoot)
			if (outside) return outside

			const client = await startClient(server, clientRootForFile(filePath, server))
			await ensureFileOpen(client, filePath)

			const result = (await sendRequest(client, "textDocument/hover", {
				textDocument: { uri: fileToUri(filePath) },
				position: { line: params.line, character: params.character },
			})) as Hover | null

			if (!result) {
				return { content: [{ type: "text", text: "No hover information available at this position." }], details: null }
			}

			const text = extractHoverText(result)
			return { content: [{ type: "text", text }], details: null }
		},
		renderCall: lspRenderCall("LSP: Hover Info"),
	})

	// ── Tool: lsp_definition ─────────────────────────────────────────────────

	pi.registerTool({
		name: "lsp_definition",
		label: "LSP: Go to Definition",
		description:
			"Find the definition of a symbol at a position. Returns file path and line number. Pass method='typeDefinition' or method='implementation' for variants.",
		promptSnippet: "Navigate to definition/type-definition/implementation of a symbol",
		parameters: Type.Object({
			file_path: Type.String({ description: "Absolute or cwd-relative path to the file" }),
			line: Type.Number({ description: "0-based line number" }),
			character: Type.Number({ description: "0-based character offset" }),
			method: Type.Optional(
				Type.Union([Type.Literal("definition"), Type.Literal("typeDefinition"), Type.Literal("implementation")], {
					default: "definition",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const filePath = path.isAbsolute(params.file_path) ? params.file_path : path.join(cwd, params.file_path)
			const servers = serversForTool(filePath)
			const server = serverForFile(filePath, servers)
			if (!server) {
				return { content: [{ type: "text", text: "No LSP server available for this file type." }], details: null }
			}

			const outside = outsideWorkspaceResult(filePath, cwd, activationRoot)
			if (outside) return outside

			const client = await startClient(server, clientRootForFile(filePath, server))
			await ensureFileOpen(client, filePath)

			const lspMethod = `textDocument/${params.method ?? "definition"}`
			const result = (await sendRequest(client, lspMethod, {
				textDocument: { uri: fileToUri(filePath) },
				position: { line: params.line, character: params.character },
			})) as Location | Location[] | LocationLink[] | null

			if (!result) {
				return { content: [{ type: "text", text: "No definition found." }], details: null }
			}

			const locations = normalizeLocations(result)
			const lines = locations.map((loc) => {
				const file = path.relative(cwd, uriToFile(loc.uri))
				return `${file}:${loc.range.start.line + 1}:${loc.range.start.character + 1}`
			})
			return { content: [{ type: "text", text: lines.join("\n") }], details: null }
		},
		renderCall: lspRenderCall("LSP: Go to Definition"),
	})

	// ── Tool: lsp_references ─────────────────────────────────────────────────

	pi.registerTool({
		name: "lsp_references",
		label: "LSP: Find References",
		description:
			"Find all references to a symbol across the codebase. Essential before renaming or deleting a symbol to understand the full impact.",
		promptSnippet: "Find all references to a symbol for refactoring impact analysis",
		parameters: Type.Object({
			file_path: Type.String({ description: "Absolute or cwd-relative path to the file" }),
			line: Type.Number({ description: "0-based line number" }),
			character: Type.Number({ description: "0-based character offset" }),
			include_declaration: Type.Optional(
				Type.Boolean({ description: "Include the declaration itself in results (default: true)", default: true }),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const filePath = path.isAbsolute(params.file_path) ? params.file_path : path.join(cwd, params.file_path)
			const servers = serversForTool(filePath)
			const server = serverForFile(filePath, servers)
			if (!server) {
				return { content: [{ type: "text", text: "No LSP server available for this file type." }], details: null }
			}

			const outside = outsideWorkspaceResult(filePath, cwd, activationRoot)
			if (outside) return outside

			const client = await startClient(server, clientRootForFile(filePath, server))
			await ensureFileOpen(client, filePath)

			const result = (await sendRequest(client, "textDocument/references", {
				textDocument: { uri: fileToUri(filePath) },
				position: { line: params.line, character: params.character },
				context: { includeDeclaration: params.include_declaration ?? true },
			})) as Location[] | null

			if (!result || result.length === 0) {
				return { content: [{ type: "text", text: "No references found." }], details: null }
			}

			const lines = result.map((loc) => {
				const file = path.relative(cwd, uriToFile(loc.uri))
				return `${file}:${loc.range.start.line + 1}:${loc.range.start.character + 1}`
			})
			return { content: [{ type: "text", text: `${result.length} reference(s):\n${lines.join("\n")}` }], details: null }
		},
		renderCall: lspRenderCall("LSP: Find References"),
	})

	// ── Tool: lsp_rename ─────────────────────────────────────────────────────

	pi.registerTool({
		name: "lsp_rename",
		label: "LSP: Rename Symbol",
		description:
			"Atomically rename a symbol across all files. The language server computes all affected locations and the extension applies the edits. Returns a summary of changed files.",
		promptSnippet: "Rename a symbol across all files using the language server",
		parameters: Type.Object({
			file_path: Type.String({ description: "Absolute or cwd-relative path to the file containing the symbol" }),
			line: Type.Number({ description: "0-based line number of the symbol" }),
			character: Type.Number({ description: "0-based character offset of the symbol" }),
			new_name: Type.String({ description: "New name for the symbol" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const filePath = path.isAbsolute(params.file_path) ? params.file_path : path.join(cwd, params.file_path)
			const servers = serversForTool(filePath)
			const server = serverForFile(filePath, servers)
			if (!server) {
				return { content: [{ type: "text", text: "No LSP server available for this file type." }], details: null }
			}

			const outside = outsideWorkspaceResult(filePath, cwd, activationRoot)
			if (outside) return outside

			const client = await startClient(server, clientRootForFile(filePath, server))
			await ensureFileOpen(client, filePath)

			// Check if rename is valid at this position
			const prepareResult = await sendRequest(client, "textDocument/prepareRename", {
				textDocument: { uri: fileToUri(filePath) },
				position: { line: params.line, character: params.character },
			}).catch(() => null)

			if (prepareResult === null) {
				return {
					content: [{ type: "text", text: "Cannot rename: symbol at this position is not renameable." }],
					details: null,
				}
			}

			// Request the rename workspace edit
			const edit = (await sendRequest(client, "textDocument/rename", {
				textDocument: { uri: fileToUri(filePath) },
				position: { line: params.line, character: params.character },
				newName: params.new_name,
			})) as WorkspaceEdit | null

			if (!edit) {
				return { content: [{ type: "text", text: "Rename returned no changes." }], details: null }
			}

			// Keep the chain busy while workspace edits land on disk — a chain
			// evicted here would make the refresh loop below respawn it cold.
			const endApplyWork = beginClientWork(client)
			let applied: string[]
			try {
				applied = await applyWorkspaceEdit(edit, cwd)
			} finally {
				endApplyWork()
			}

			// Refresh all modified files in the client that performed the rename
			const affectedUris = [
				...Object.keys(edit.changes ?? {}),
				...(edit.documentChanges ?? [])
					.filter((c): c is TextDocumentEdit => "textDocument" in c)
					.map((c) => c.textDocument.uri),
			]
			for (const uri of affectedUris) {
				refreshFile(client, uriToFile(uri)).catch(() => {})
			}

			return { content: [{ type: "text", text: applied.join("\n") }], details: null }
		},
		renderCall: lspRenderCall("LSP: Rename Symbol"),
	})
}

// =============================================================================
// Helpers
// =============================================================================

const OUTSIDE_WORKSPACE_TEXT =
	"File is outside the session workspace — LSP is disabled for it to avoid spawning a separate language-server chain outside the project. Start a session rooted at that file's project for LSP there."

/** True when filePath is the session cwd or nested inside it. Comparisons
 *  run on normalized paths (symlinks resolved, `~` expanded, case-folded on
 *  darwin/win32) so a session cwd reached through a symlink and a tool path
 *  through the real path still match. */
function inWorkspace(filePath: string, sessionCwd: string): boolean {
	return isPathWithin(filePath, sessionCwd)
}

/** Guard result shared by the five lsp_* tools: null when the file is
 *  in-workspace — the session cwd, or (lazily-activated sessions) the
 *  activation root when the session started outside the project tree. */
function outsideWorkspaceResult(
	filePath: string,
	sessionCwd: string,
	activationRoot?: string,
): { content: Array<{ type: "text"; text: string }>; details: null } | null {
	if (inWorkspace(filePath, sessionCwd)) return null
	if (activationRoot !== undefined && inWorkspace(filePath, activationRoot)) return null
	return { content: [{ type: "text", text: OUTSIDE_WORKSPACE_TEXT }], details: null }
}

function lspRenderCall(label: string) {
	return (args: Record<string, unknown>, theme: Theme, context: { lastComponent: unknown }): Container => {
		const filePath = (args.file_path as string | undefined) ?? ""
		const line = args.line !== undefined ? `:${(args.line as number) + 1}` : ""
		const char = args.character !== undefined ? `:${(args.character as number) + 1}` : ""
		const loc = filePath ? `${filePath}${line}${char}` : ""
		const header = `${theme.fg("muted", "-")} ${theme.fg("toolTitle", theme.bold(label))}`
		const fileLine = loc
			? `  ${theme.fg("muted", "file:")} ${theme.fg("accent", "`")}${theme.fg("accent", loc)}${theme.fg("accent", "`")}`
			: ""
		const text = fileLine ? `${header}\n${fileLine}` : header
		const component = context.lastComponent instanceof Container ? context.lastComponent : new Container()
		component.clear()
		component.addChild(new Text(text, 0, 0))
		return component
	}
}

function extractHoverText(hover: Hover): string {
	const c = hover.contents
	if (typeof c === "string") return c
	if (Array.isArray(c)) {
		return c
			.map((item) => (typeof item === "string" ? item : item.value))
			.filter(Boolean)
			.join("\n\n")
	}
	if ("value" in c) return c.value
	return String(c)
}

function normalizeLocations(result: Location | Location[] | LocationLink[]): Location[] {
	if (!Array.isArray(result)) return [result as Location]
	return (result as Array<Location | LocationLink>).map((item) => {
		if ("targetUri" in item) {
			return { uri: item.targetUri, range: item.targetSelectionRange }
		}
		return item as Location
	})
}
