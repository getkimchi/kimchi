// ACP integration test fixture. Spawns kimchi with `--mode acp`, returns a
// `ClientContext` + recording client, and loads a throwaway extension
// so every test triggers the fire-and-forget UI surface during `session_start`.
// ACP speaks JSON-RPC over stdio — no node-pty like the TUI fixture.

import { type ChildProcess, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Readable, Writable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable"
import type { ClientContext } from "@agentclientprotocol/sdk/unstable"
import * as acp from "@agentclientprotocol/sdk/unstable"
import {
	DEFAULT_MODEL,
	type FakeModel,
	type FakeOpenAiServer,
	type FakeOrgPolicy,
	type FakeResponseScript,
	resolveModels,
	startFakeOpenAiServer,
} from "../../tui/support/fake-openai-server.js"
import { createMcpFixture, type McpFixture, type McpFixtureOptions } from "../../tui/support/mcp-fixture.js"

const REPO_ROOT = process.env.KIMCHI_REPO_ROOT
	? resolve(process.env.KIMCHI_REPO_ROOT)
	: fileURLToPath(new URL("../../../../", import.meta.url))

const BINARY_PATH = resolve(REPO_ROOT, "dist/bin/kimchi")
const PACKAGE_DIR = resolve(REPO_ROOT, "dist/share/kimchi")
const TEST_EXTENSION_PATH = fileURLToPath(new URL("./test-ui-extension.js", import.meta.url))

/** Tool-call ID prefix used by `FakeOpenAiServer` when none is supplied. */
const FAKE_TOOL_CALL_ID = "call_fake"

/** Time to wait for kimchi to start and accept the first JSON-RPC frame. */
const STARTUP_TIMEOUT_MS = 30_000

/** Hard cap on a single `prompt()` round-trip so a regression can't hang CI. */
const PROMPT_TIMEOUT_MS = 60_000

/** Typed agent-method helpers layered onto the SDK 2.x `ClientContext`. The
 * 2.x client API removed the legacy `ClientConnection` convenience methods
 * (`loadSession`, `setSessionConfigOption`, ...) in favor of generic
 * `request(method, params)`. Tests still read those calls as named methods,
 * so the fixture re-exposes the two the suite uses via the checked-in method
 * spec names — the same `methods.agent.session.*` constants the server side
 * dispatches on. */
export interface AgentMethodHelpers {
	loadSession(params: acp.LoadSessionRequest): Promise<acp.LoadSessionResponse>
	setSessionConfigOption(params: acp.SetSessionConfigOptionRequest): Promise<acp.SetSessionConfigOptionResponse>
}

/** Client context handed to tests: the SDK `ClientContext` plus the legacy
 * named agent-method helpers above. */
export type TestClientContext = ClientContext & AgentMethodHelpers

export interface AcpFixture {
	homeDir: string
	workDir: string
	fake: FakeOpenAiServer
	proc: ChildProcess
	conn: TestClientContext
	client: RecordingClient
	/** The initialize() response captured at connection setup, so tests can assert negotiated agent capabilities without a second initialization call. */
	initializeResponse: acp.InitializeResponse
	mcp?: McpFixture
	/**
	 * Resolve on process exit. Pass `{ signal }` to abort the wait — used by
	 * `stop()` so a SIGKILL doesn't hang the teardown on the exit promise.
	 */
	waitForExit(): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
	stop(): Promise<void>
}

export interface AcpMcpFixture extends AcpFixture {
	mcp: McpFixture
}

export interface AcpFixtureOptions {
	/** Enable telemetry against the fixture server, never a shared ingest endpoint. */
	telemetry?: boolean
	account?: Parameters<typeof startFakeOpenAiServer>[0]["account"]
	billingRows?: Parameters<typeof startFakeOpenAiServer>[0]["billingRows"]
	/** Seed expiring canonical OAuth credentials and serve their fake replacement. */
	oauth?: { refreshedAccessToken: string; orgId?: string }
	/** Serve the workspace verifyKey endpoint (see the fake server option). */
	workspaceApi?: Parameters<typeof startFakeOpenAiServer>[0]["workspaceApi"]
	responses: FakeResponseScript[]
	/** Enable deterministic local embeddings for memory-edit tests. */
	enableMemoryEmbeddings?: boolean
	models?: FakeModel[]
	providerId?: string
	defaultProvider?: string
	/** Pin the fake model by default; false exercises unconfigured startup. */
	defaultModel?: string | false
	/** Merge isolated harness settings before startup reads and caches model roles. */
	settings?: Record<string, unknown>
	extraArgs?: string[]
	/** Input modalities advertised by the default deterministic fake model. Ignored when `models` is provided. */
	modelInput?: ("text" | "image")[]
	/**
	 * Extra capabilities merged on top of the always-present fs baseline.
	 * Defaults to `{}` (just the fs baseline — matches `verify-acp.mjs`).
	 */
	clientCapabilities?: acp.ClientCapabilities
	/**
	 * ACP client identity sent in the initialize request. Kimchi records it
	 * via setAcpClientInfo and stamps it on telemetry attributes and LLM
	 * provider request headers (X-Acp-Client-Name).
	 */
	clientInfo?: { name: string; version: string; title?: string }
	/**
	 * Override the `_meta` object advertised by the client. Use this to opt
	 * into the `_kimchi.dev/pi_*` extension namespace via per-method flags.
	 */
	clientMeta?: Record<string, unknown>
	/**
	 * Path to a JavaScript extension to drop into the harness's
	 * `extensions/` directory before spawning kimchi. Defaults to the
	 * bundled `test-ui-extension.js` (notifies + setStatus). Tests that
	 * need to drive `ctx.ui.confirm`/`select`/`input` should point this at
	 * a custom extension that exercises those calls.
	 */
	extensionPath?: string
	/** Mutate the isolated fixture after its default config/models/settings are written and before the harness starts. */
	seedHome?: (homeDir: string, workDir: string, fakeBaseUrl: string) => void
	/** Seed the isolated Kimchi config with the shared repository-owned MCP fixture. */
	mcp?: McpFixtureOptions
	/** Org policy served by the fake platform endpoints (api-keys:verify +
	 *  settings:resolve). Omit to leave them 404 (fail-open, no policy). */
	policy?: FakeOrgPolicy
	/** Handle additional HTTP routes on the fake API server before built-in endpoints. */
	httpHandler?: Parameters<typeof startFakeOpenAiServer>[0]["httpHandler"]
	/** Reuse an existing home instead of a fresh temp dir (restart tests:
	 *  the second CLI process must see the first one's session store). The
	 *  fixture never deletes an overridden dir — the test owns its lifecycle. */
	homeDirOverride?: string
	/** Explicit agent directory relative to this fixture's isolated HOME. */
	agentDirInHome?: string
	/** Reuse an existing work dir (paired with homeDirOverride — the session
	 *  log's cwd header must match for session/load). */
	workDirOverride?: string
	/** Keep self-created homeDir/workDir on stop() (restart tests: the first
	 *  fixture hands its dirs to a second fixture and the test cleans up). */
	keepDirsOnStop?: boolean
	/**
	 * Spawn the kimchi process with this cwd instead of `workDir`. Boundary
	 * tests use a directory deliberately distinct from the session workDir to
	 * pin where file side effects land when process cwd ≠ session cwd.
	 * Defaults to `workDir` (the ACP protocol's session cwd).
	 */
	processCwd?: string
	/**
	 * Seconds a bash command may run before the tool moves it to the
	 * background. Defaults to 2, so background-bash scenarios hand off fast.
	 * Tests whose command must finish inside the tool call (real work, not a
	 * scripted sleep) need more: under parallel CI load such a command can
	 * take longer than 2s and then still runs when the turn ends.
	 */
	bashHandoffSeconds?: number
}

export interface StartAcpFixtureOptions extends AcpFixtureOptions {
	artifactName: string
	/**
	 * Pre-record a persisted trust decision for the session workDir (default
	 * false). The project-trust gate fail-closes headless sessions without a
	 * decision, so tests that seed .kimchi/ resources into the workDir AFTER
	 * fixture creation need this opt-in — the fixture cannot scan for them at
	 * creation time. Tests that exercise untrusted behavior (e.g. the MCP
	 * project-trust scenarios) rely on the default.
	 */
	pretrustWorkDir?: boolean
	/** Additional workDirs beyond the fixture's own that need persisted trust
	 *  (multi-session tests: each newSession gets its own cwd). Keyed by
	 *  realpath, same as pretrustWorkDir. */
	extraTrustedWorkDirs?: string[]
}

/** Bundle of every notification / request the client received, in arrival order. */
export class RecordingClient {
	readonly sessionUpdates: Array<{ sessionId: string; update: acp.SessionUpdate }> = []
	readonly extMethods: Array<{ method: string; params: unknown }> = []
	readonly extNotifications: Array<{ method: string; params: unknown }> = []
	readonly permissionRequests: acp.RequestPermissionRequest[] = []
	readonly elicitationRequests: Array<{ method: string; params: unknown }> = []
	/** Wire arrival order across channels, labeled "session-update:<kind>" and
	 *  "ext-notification:<method>" — the arrays above lose their interleaving,
	 *  so tests asserting relative order between the two channels read this. */
	readonly wireArrivalOrder: string[] = []

	private permissionResolver:
		| ((
				response: acp.RequestPermissionResponse,
		  ) => acp.RequestPermissionResponse | Promise<acp.RequestPermissionResponse>)
		| null = null
	private elicitationResolver: ((response: acp.CreateElicitationResponse) => acp.CreateElicitationResponse) | null =
		null

	async sessionUpdate(params: acp.SessionNotification): Promise<void> {
		this.sessionUpdates.push({ sessionId: params.sessionId, update: params.update })
		this.wireArrivalOrder.push(`session-update:${params.update.sessionUpdate}`)
	}

	async extMethod(method: string, params: unknown): Promise<Record<string, unknown>> {
		this.extMethods.push({ method, params })
		return {}
	}

	async extNotification(method: string, params: unknown): Promise<void> {
		this.extNotifications.push({ method, params })
		const kind = (params as { kind?: string }).kind
		this.wireArrivalOrder.push(`ext-notification:${method}${kind ? `:${kind}` : ""}`)
	}

	async requestPermission(params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
		this.permissionRequests.push(params)
		// If a test hooked the next permission response, consume it once.
		if (this.permissionResolver) {
			const resolver = this.permissionResolver
			this.permissionResolver = null
			return resolver({ outcome: { outcome: "selected", optionId: "" } })
		}
		// Auto-approve the first allow_once option so the test scenario
		// can proceed through tool execution without manual intervention.
		const allow = params.options.find((o) => o.kind === "allow_once") ?? params.options[0]
		return { outcome: { outcome: "selected", optionId: allow.optionId } }
	}

	async writeTextFile(): Promise<acp.WriteTextFileResponse> {
		return {}
	}

	async readTextFile(): Promise<acp.ReadTextFileResponse> {
		return { content: "" }
	}

	/**
	 * Elicitation handler — the terminal prompter in `permissionsExtension`
	 * calls `ctx.ui.confirm`, which routes through the ACP UI context's
	 * `createElicitation` (stabilized from `unstable_createElicitation` in
	 * SDK 1.4+. We accept with an empty content object
	 * by default; tests can override via `answerNextElicitationWith`.
	 */
	async createElicitation(params: acp.CreateElicitationRequest): Promise<acp.CreateElicitationResponse> {
		this.elicitationRequests.push({ method: "elicitation/create", params })
		if (this.elicitationResolver) {
			const resolver = this.elicitationResolver
			this.elicitationResolver = null
			return resolver({ action: "accept", content: {} })
		}
		return { action: "accept", content: {} }
	}

	/** Hook the next elicitation request to resolve with the given answer. */
	answerNextElicitationWith(response: acp.CreateElicitationResponse): void {
		this.elicitationResolver = () => response
	}

	/**
	 * Hook the next permission request to resolve with the given outcome.
	 * If `optionId` is not supplied, the resolver picks the first option
	 * matching `kind` (e.g. "reject_once") so callers can express intent
	 * without knowing the synthesized option ids.
	 */
	answerNextPermissionWith(response: acp.RequestPermissionResponse | { kind: string }): void {
		this.permissionResolver = () => {
			if ("outcome" in response) return response
			// Find the matching option on the *most recently received* request.
			const req = this.permissionRequests[this.permissionRequests.length - 1]
			const opt = req?.options.find((o) => o.kind === response.kind) ?? req?.options[0]
			return { outcome: { outcome: "selected", optionId: opt?.optionId ?? "" } }
		}
	}

	/**
	 * Leave the next permission request unanswered, like a card the user has
	 * not clicked yet. `received` resolves when the request has arrived;
	 * `respond` answers it, at any later time.
	 */
	holdNextPermission(): {
		received: Promise<acp.RequestPermissionRequest>
		respond: (response: acp.RequestPermissionResponse) => void
	} {
		let arrived: (request: acp.RequestPermissionRequest) => void = () => {}
		const received = new Promise<acp.RequestPermissionRequest>((resolve) => {
			arrived = resolve
		})
		let respond: (response: acp.RequestPermissionResponse) => void = () => {}
		const answer = new Promise<acp.RequestPermissionResponse>((resolve) => {
			respond = resolve
		})
		this.permissionResolver = () => {
			arrived(this.permissionRequests[this.permissionRequests.length - 1])
			return answer
		}
		return { received, respond }
	}

	/** All agent_message_chunk text chunks concatenated, per session. */
	agentTextBySession(): Map<string, string> {
		const map = new Map<string, string>()
		for (const { sessionId, update } of this.sessionUpdates) {
			const text = textOf(update)
			if (text !== undefined) {
				map.set(sessionId, (map.get(sessionId) ?? "") + text)
			}
		}
		return map
	}

	/** All agent_message_chunk texts that start with the `[ACP]` warning prefix. */
	acpWarnings(): string[] {
		const out: string[] = []
		for (const { update } of this.sessionUpdates) {
			const text = textOf(update)
			if (text?.startsWith("[ACP]")) {
				out.push(text)
			}
		}
		return out
	}

	/** True if the given wire method arrived as an extNotification. */
	hasNotification(method: string): boolean {
		return this.extNotifications.some((n) => n.method === method)
	}
}

// Extract the text of an agent_message_chunk, or undefined for any other
// SessionUpdate variant. TypeScript needs the explicit nested narrowing
// through the discriminated union.
function textOf(update: acp.SessionUpdate): string | undefined {
	if (update.sessionUpdate !== "agent_message_chunk") return undefined
	if (update.content.type !== "text") return undefined
	return update.content.text
}

/** A spawned `kimchi --mode acp` with its isolated home and fake model server, before any client connects. */
interface LaunchedAcpHarness {
	homeDir: string
	workDir: string
	fake: FakeOpenAiServer
	proc: ChildProcess
	mcp?: McpFixture
	waitForExit(): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
	stop(): Promise<void>
	recordArtifact(outcome: "pass" | "fail", error?: unknown): void
}

/**
 * Seed the isolated home, start the fake model server and spawn kimchi. The
 * caller connects its ACP client (any protocol version) to `proc`'s stdio.
 * `dumpSections` contributes the client's recordings to failure artifacts.
 */
async function launchAcpHarness(
	options: StartAcpFixtureOptions,
	dumpSections: () => string[],
): Promise<LaunchedAcpHarness> {
	const {
		artifactName,
		responses,
		models,
		modelInput,
		providerId = "fake",
		defaultProvider,
		defaultModel,
		extraArgs = [],
		extensionPath,
	} = options
	const configuredModels = models
		? resolveModels(models)
		: [{ ...DEFAULT_MODEL, input: modelInput ?? DEFAULT_MODEL.input, contextWindow: 64_000, maxTokens: 1024 }]
	const homeDir = options.homeDirOverride ?? mkdtempSync(join(tmpdir(), "kimchi-acp-home-"))
	const workDir = options.workDirOverride ?? mkdtempSync(join(tmpdir(), "kimchi-acp-work-"))
	// Dirs the fixture did not create (or was told to keep) belong to the
	// caller: restart tests hand them across fixtures and clean up themselves.
	// Tracked per dir so a single override can't leak its fresh sibling.
	const keepHomeDir = options.homeDirOverride !== undefined || options.keepDirsOnStop
	const keepWorkDir = options.workDirOverride !== undefined || options.keepDirsOnStop
	const fake = await startFakeOpenAiServer({
		enableMemoryEmbeddings: options.enableMemoryEmbeddings,
		responses,
		models: configuredModels,
		refreshedOAuthAccessToken: options.oauth?.refreshedAccessToken,
		account: options.account,
		billingRows: options.billingRows,
		policy: options.policy,
		workspaceApi: options.workspaceApi,
		httpHandler: options.httpHandler,
	})

	let proc: ChildProcess | null = null
	let mcp: McpFixture | undefined
	const abort = new AbortController()

	const recordArtifact = (outcome: "pass" | "fail", error?: unknown) => {
		try {
			const path = join(REPO_ROOT, `${artifactName}.${outcome}.acp-e2e.log`)
			const sections = [
				"# Kimchi ACP E2E Artifact",
				[
					`name: ${artifactName}`,
					`outcome: ${outcome}`,
					`createdAt: ${new Date().toISOString()}`,
					`binary: ${BINARY_PATH}`,
					`homeDir: ${homeDir}`,
					`workDir: ${workDir}`,
					`fakeModelBaseUrl: ${fake.baseUrl}`,
					`fakeRequestCount: ${fake.requests.length}`,
				].join("\n"),
				error ? `## Error\n\n${formatError(error)}` : undefined,
				...dumpSections(),
			]
				.filter((s): s is string => Boolean(s))
				.join("\n\n")
			writeFileSync(path, sections, "utf-8")
			process.stderr.write(`[acp-e2e] wrote ${outcome} artifact: ${path}\n`)
		} catch (writeError) {
			process.stderr.write(`[acp-e2e] failed to write artifact: ${String(writeError)}\n`)
		}
	}

	// Dump the full client/server state on ANY test failure (not just fixture
	// start failures) — scenario timeouts are otherwise invisible in CI logs.
	// Registered as soon as the fixture exists so the artifact exists even if
	// the failure happens mid-test; harmless when no test context is active
	// (e.g. direct use outside vitest subscriptions).
	if (process.env.VITEST) {
		try {
			const { onTestFailed } = await import("vitest")
			onTestFailed((ctx) => {
				recordArtifact("fail", ctx.task.result?.errors?.[0])
			})
		} catch (hookError) {
			// Not inside a test context — artifacts still written on start failure.
			process.stderr.write(`[acp-e2e] onTestFailed registration skipped: ${String(hookError).slice(0, 200)}\n`)
		}
	}

	try {
		const configDir = join(homeDir, ".config", "kimchi")
		const agentDir = join(configDir, "harness")
		mkdirSync(join(agentDir, "extensions"), { recursive: true })

		writeFileSync(
			join(configDir, "config.json"),
			JSON.stringify(
				{
					...(options.oauth ? {} : { apiKey: "fake" }),
					llmEndpoint: fake.baseUrl,
					...(options.enableMemoryEmbeddings ? { memoryEmbedding: { model: "fake-embedding" } } : {}),
					telemetry: { endpoint: `${fake.baseUrl}/logs`, metricsEndpoint: `${fake.baseUrl}/metrics` },
					skillPaths: [],
					migrationState: "done",
					onboarding: { hideSessionModeDialog: true },
				},
				null,
				"\t",
			),
			"utf-8",
		)

		if (options.oauth) {
			writeFileSync(
				join(agentDir, "auth.json"),
				JSON.stringify({
					"kimchi-dev": {
						type: "oauth",
						access: "expiring-fake-access",
						refresh: "fake-refresh",
						expires: Date.now() + 60_000,
						tokenUrl: `${fake.baseUrl}/oauth/token`,
						clientId: "fake-client",
						useIdToken: false,
						orgId: options.oauth.orgId ?? "fake-org",
					},
				}),
			)
		}

		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify(
				{
					providers: {
						[providerId]: {
							baseUrl: `${fake.baseUrl}/openai/v1`,
							apiKey: "fake",
							api: "openai-completions",
							authHeader: true,
							headers: { "User-Agent": "kimchi/acp-e2e" },
							models: configuredModels.map((model) => ({
								id: model.slug,
								name: model.displayName,
								reasoning: model.reasoning,
								input: model.input,
								contextWindow: model.contextWindow,
								maxTokens: model.maxTokens,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								provider: model.provider,
							})),
						},
					},
				},
				null,
				"\t",
			),
			"utf-8",
		)
		if (defaultModel !== false || options.settings) {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify(
					{
						...(defaultModel === false
							? {}
							: {
									defaultProvider: defaultProvider ?? providerId,
									defaultModel: defaultModel ?? configuredModels[0]?.slug,
								}),
						...options.settings,
					},
					null,
					"\t",
				),
				"utf-8",
			)
		}
		mcp = options.mcp ? await createMcpFixture(agentDir, options.mcp) : undefined
		options.seedHome?.(homeDir, workDir, fake.baseUrl)

		// pi-coding-agent auto-loads `${agentDir}/extensions/*.js` on every session.
		const extPath = extensionPath ?? TEST_EXTENSION_PATH
		const extSource = readFileSync(extPath, "utf-8")
		writeFileSync(join(agentDir, "extensions", "test-ui-extension.js"), extSource, "utf-8")

		// ACP is headless (no trust prompt), and the project-trust gate
		// fail-closes without a persisted decision. Pre-record one only when the
		// test opts in — workDir content is usually seeded after fixture
		// creation, so the fixture cannot detect it itself, and master's own
		// untrusted-MCP scenarios rely on the default (no decision). Keyed by
		// the realpath of the workDir (pi's trust store canonicalizes paths).
		if (options.pretrustWorkDir === true) {
			const trust: Record<string, boolean> = { [realpathSync(workDir)]: true }
			for (const extra of options.extraTrustedWorkDirs ?? []) {
				trust[realpathSync(extra)] = true
			}
			writeFileSync(join(agentDir, "trust.json"), JSON.stringify(trust, null, "\t"), "utf-8")
		}

		const modelArgs = defaultModel === undefined ? ["--model", configuredModels[0].slug] : []
		proc = spawn(BINARY_PATH, ["--mode", "acp", ...modelArgs, ...extraArgs], {
			stdio: ["pipe", "pipe", "inherit"],
			env: {
				...process.env,
				HOME: homeDir,
				PI_PACKAGE_DIR: PACKAGE_DIR,
				// Hermetic against the launching harness: drop its parent-session
				// linkage so the child's mode resolution can't inherit the
				// harness's runtime permission mode.
				KIMCHI_PARENT_SESSION_ID: "",
				// Drop the harness's agent dir so the child derives its own from HOME.
				KIMCHI_CODING_AGENT_DIR: options.agentDirInHome ? join(homeDir, options.agentDirInHome) : "",
				KIMCHI_DISABLE_BUILTIN_PROVIDERS: "1",
				PI_SKIP_VERSION_CHECK: "1",
				// Disable startup network hooks (self-update probe) so the
				// session boots without background HTTP or synchronous tar/exec
				// work. Keeps the ACP e2e hermetic and deterministic.
				KIMCHI_NO_UPDATE_CHECK: "1",
				// Background-bash scenarios script short sleeps (3–6s) that must
				// hand off; keep the e2e handoff at 2s instead of the 15s product
				// default (covered by unit tests).
				KIMCHI_E2E_BASH_HANDOFF_SECONDS: String(options.bashHandoffSeconds ?? 2),
				// Keep the /v1/me identity lookup (telemetry pre-session) on the
				// fake server; otherwise it would reach the real app API.
				KIMCHI_REMOTE_ENDPOINT: fake.baseUrl,
				...(options.telemetry === undefined ? {} : { KIMCHI_TELEMETRY_ENABLED: String(options.telemetry) }),
				...(mcp?.env ?? {}),
			},
			cwd: options.processCwd ?? workDir,
		})
		proc.on("error", (e) => {
			process.stderr.write(`[acp-e2e] spawn error: ${e}\n`)
			abort.abort()
		})

		const launchedProc = proc
		const exitPromise = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
			proc?.once("exit", (code, signal) => resolveExit({ exitCode: code, signal }))
		})
		const waitForExit = () =>
			Promise.race([
				exitPromise,
				new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((_, reject) => {
					abort.signal.addEventListener("abort", () => reject(new Error("spawn aborted")))
				}),
			])

		return {
			homeDir,
			workDir,
			fake,
			proc: launchedProc,
			mcp,
			waitForExit,
			recordArtifact,
			async stop() {
				abort.abort()
				if (proc && proc.exitCode === null && proc.signalCode === null) {
					proc.kill("SIGTERM")
					await Promise.race([
						exitPromise,
						delay(3_000).then(() => {
							proc?.kill("SIGKILL")
						}),
					])
				}
				await fake.stop()
				await mcp?.stop().catch(() => {})
				if (!keepHomeDir) {
					rmSync(homeDir, { recursive: true, force: true })
				}
				if (!keepWorkDir) {
					rmSync(workDir, { recursive: true, force: true })
				}
			},
		}
	} catch (error) {
		recordArtifact("fail", error)
		if (proc && proc.exitCode === null) proc.kill("SIGKILL")
		await fake.stop().catch(() => {})
		await mcp?.stop().catch(() => {})
		if (!keepHomeDir) {
			rmSync(homeDir, { recursive: true, force: true })
		}
		if (!keepWorkDir) {
			rmSync(workDir, { recursive: true, force: true })
		}
		throw error
	}
}

/** Bound a client's `initialize` so a crashing kimchi fails fast instead of hanging. */
function withStartupTimeout<T>(initialize: Promise<T>): Promise<T> {
	return Promise.race([
		initialize,
		delay(STARTUP_TIMEOUT_MS).then((): never => {
			throw new Error(`initialize did not complete within ${STARTUP_TIMEOUT_MS}ms`)
		}),
	])
}

/** The harness process's stdio as ndjson byte streams. */
function stdioOf(proc: ChildProcess): { writable: WritableStream<Uint8Array>; readable: ReadableStream<Uint8Array> } {
	// biome-ignore lint/style/noNonNullAssertion: spawned with piped stdio
	const writable = Writable.toWeb(proc.stdin!)
	// biome-ignore lint/style/noNonNullAssertion: spawned with piped stdio
	const readable = Readable.toWeb(proc.stdout!) as ReadableStream<Uint8Array>
	return { writable, readable }
}

export async function startAcpFixture(options: StartAcpFixtureOptions): Promise<AcpFixture> {
	const { clientCapabilities, clientInfo, clientMeta } = options
	const client = new RecordingClient()
	const harness = await launchAcpHarness(options, () => [
		`## extMethod calls\n\n${formatJson(client.extMethods)}`,
		`## extNotification calls\n\n${formatJson(client.extNotifications)}`,
		`## sessionUpdate notifications\n\n${formatJson(client.sessionUpdates)}`,
		`## permission requests\n\n${formatJson(client.permissionRequests)}`,
		`## elicitation requests\n\n${formatJson(client.elicitationRequests)}`,
	])
	try {
		const { writable, readable } = stdioOf(harness.proc)
		const stream = acp.ndJsonStream(writable, readable)
		const app = acp
			.client()
			.onNotification(acp.methods.client.session.update, ({ params }) => client.sessionUpdate(params))
			.onRequest(acp.methods.client.session.requestPermission, ({ params }) => client.requestPermission(params))
			.onRequest(acp.methods.client.fs.writeTextFile, () => client.writeTextFile())
			.onRequest(acp.methods.client.fs.readTextFile, () => client.readTextFile())
			.onRequest(acp.methods.client.elicitation.create, ({ params }) => client.createElicitation(params))
			.onRequest("*", ({ method, params }) => client.extMethod(method, params))
			.onNotification("*", ({ method, params }) => client.extNotification(method, params))
		const rawConn = app.connect(stream).agent
		// Named agent-method seam over the 2.x generic request API (see
		// AgentMethodHelpers). The proxy keeps `this` bound to the underlying
		// ClientContext for everything else.
		const conn = new Proxy(rawConn, {
			get(target, prop, receiver) {
				if (prop === "loadSession") {
					return (params: acp.LoadSessionRequest) => target.request(acp.methods.agent.session.load, params)
				}
				if (prop === "setSessionConfigOption") {
					return (params: acp.SetSessionConfigOptionRequest) =>
						target.request(acp.methods.agent.session.setConfigOption, params)
				}
				const value = Reflect.get(target, prop, receiver)
				return typeof value === "function" ? value.bind(target) : value
			},
		}) as TestClientContext

		const initResult = await withStartupTimeout<acp.InitializeResponse>(
			rawConn.request(acp.methods.agent.initialize, {
				protocolVersion: acp.PROTOCOL_VERSION,
				clientCapabilities: mergeCapabilities(clientCapabilities, clientMeta),
				...(clientInfo ? { clientInfo } : {}),
			}),
		)
		process.stderr.write(
			`[acp-e2e] initialized protocolVersion=${initResult.protocolVersion} agentCapabilities=${JSON.stringify(initResult.agentCapabilities)}\n`,
		)
		return {
			homeDir: harness.homeDir,
			workDir: harness.workDir,
			fake: harness.fake,
			proc: harness.proc,
			conn,
			client,
			initializeResponse: initResult,
			mcp: harness.mcp,
			waitForExit: harness.waitForExit,
			stop: harness.stop,
		}
	} catch (error) {
		harness.recordArtifact("fail", error)
		await harness.stop().catch(() => {})
		throw error
	}
}

/** A kimchi process driven by a draft ACP v2 client (negotiated `protocolVersion: 2`). */
export interface AcpV2Fixture {
	homeDir: string
	workDir: string
	fake: FakeOpenAiServer
	proc: ChildProcess
	conn: acpV2.ClientContext
	initializeResponse: acpV2.InitializeResponse
	/** Every session/update received, in arrival order. */
	sessionUpdates: acpV2.UpdateSessionNotification[]
	permissionRequests: acpV2.RequestPermissionRequest[]
	waitForExit(): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
	stop(): Promise<void>
}

export async function startAcpV2Fixture(options: StartAcpFixtureOptions): Promise<AcpV2Fixture> {
	const sessionUpdates: acpV2.UpdateSessionNotification[] = []
	const permissionRequests: acpV2.RequestPermissionRequest[] = []
	const harness = await launchAcpHarness(options, () => [
		`## sessionUpdate notifications (v2)\n\n${formatJson(sessionUpdates)}`,
		`## permission requests (v2)\n\n${formatJson(permissionRequests)}`,
	])
	try {
		const { writable, readable } = stdioOf(harness.proc)
		const conn = acpV2
			.client()
			.onNotification(acpV2.methods.client.session.update, ({ params }) => {
				sessionUpdates.push(params)
			})
			.onRequest(acpV2.methods.client.session.requestPermission, ({ params }) => {
				permissionRequests.push(params)
				const allow = params.options.find((option) => option.kind === "allow_once") ?? params.options[0]
				return { outcome: { outcome: "selected", optionId: allow?.optionId ?? "" } }
			})
			.connect(acpV2.ndJsonStream(writable, readable)).agent
		const initializeResponse = await withStartupTimeout(
			conn.request(acpV2.methods.agent.initialize, {
				protocolVersion: 2,
				info: options.clientInfo ?? { name: "acp-e2e-v2", version: "1.0.0" },
				capabilities: { _meta: { "kimchi.dev": { backgroundRuns: true } } },
			}),
		)
		return {
			homeDir: harness.homeDir,
			workDir: harness.workDir,
			fake: harness.fake,
			proc: harness.proc,
			conn,
			initializeResponse,
			sessionUpdates,
			permissionRequests,
			waitForExit: harness.waitForExit,
			stop: harness.stop,
		}
	} catch (error) {
		harness.recordArtifact("fail", error)
		await harness.stop().catch(() => {})
		throw error
	}
}

export async function startAcpMcpFixture(
	options: StartAcpFixtureOptions & { mcp: McpFixtureOptions },
): Promise<AcpMcpFixture> {
	const fixture = await startAcpFixture(options)
	try {
		assertAcpMcpFixture(fixture)
		return fixture
	} catch (error) {
		await fixture.stop().catch(() => {})
		throw error
	}
}

function assertAcpMcpFixture(fixture: AcpFixture): asserts fixture is AcpMcpFixture {
	if (!fixture.mcp) throw new Error("MCP test fixture was requested but not created")
}

function mergeCapabilities(
	override: acp.ClientCapabilities | undefined,
	clientMeta: Record<string, unknown> | undefined,
): acp.ClientCapabilities {
	// Baseline matches `verify-acp.mjs`: fs.read/write off. Tests layer
	// `override` on top. `_meta` nests inside `clientCapabilities` per ACP —
	// that's where `_meta["kimchi.dev"].pi_*` capability checks look for it.
	// Background-runs opt-in by default: the fixture's client mimics a
	// modern client (Studio), which DOES handle background_run_start/background_run_end. Tests for
	// the pre-#1616 completion-guard fallback must say so explicitly.
	const meta = clientMeta ?? override?._meta
	const kimchiDev = { backgroundRuns: true, ...((meta?.["kimchi.dev"] as Record<string, unknown> | undefined) ?? {}) }
	return {
		...override,
		fs: {
			readTextFile: false,
			writeTextFile: false,
			...(override?.fs ?? {}),
		},
		_meta: { ...meta, "kimchi.dev": kimchiDev },
	}
}

function formatJson(value: unknown): string {
	return JSON.stringify(value, null, "\t")
}

function formatError(error: unknown): string {
	if (error instanceof Error) return `${error.name}: ${error.message}\n\n${error.stack ?? "(no stack)"}`
	// Vitest serializes runner errors to plain objects (no Error prototype),
	// and some of those objects can throw on String() coercion — stringify
	// defensively instead of relying on implicit conversion.
	try {
		return JSON.stringify(error, null, "\t")
	} catch {
		return Object.prototype.toString.call(error)
	}
}

export { FAKE_TOOL_CALL_ID, PROMPT_TIMEOUT_MS, STARTUP_TIMEOUT_MS }
