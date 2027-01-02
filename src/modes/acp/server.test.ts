import { spawnSync } from "node:child_process"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { PassThrough } from "node:stream"
import { fileURLToPath, pathToFileURL } from "node:url"
import type {
	AgentContext,
	ContentChunk,
	ListSessionsRequest,
	LoadSessionRequest,
	NewSessionRequest,
	RequestPermissionRequest,
	SessionConfigOption,
	SessionNotification,
	TextContent,
} from "@agentclientprotocol/sdk/unstable"
import { methods, RequestError } from "@agentclientprotocol/sdk/unstable"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import type { OAuthCredentials } from "@earendil-works/pi-ai/oauth"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import {
	type AgentSession,
	type AgentSessionEvent,
	type AgentSessionEventListener,
	type CompactionResult,
	type ExtensionContext,
	type ExtensionUIContext,
	estimateTokens,
	type ModelRegistry,
	ModelRuntime,
	type SessionInfo as PiSessionInfo,
	ProjectTrustStore,
	type ResourceLoader,
	type SessionEntry,
	SessionManager,
	type Skill,
	type Theme,
} from "@earendil-works/pi-coding-agent"
import * as chokidar from "chokidar"
import { lockSync } from "proper-lockfile"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { createContext } from "../../extensions/__mocks__/context.js"
import { createExtensionApi } from "../../extensions/__mocks__/extension-api.js"
import { attrsOf, fakeLaneDeps, loadsOf, perfTestConfig, runsOf } from "../../extensions/__mocks__/perf-lane.js"
import { releaseArtifactSnapshot, snapshotArtifactFiles } from "../../extensions/artifacts/detect.js"
import {
	ARTIFACTS_ENTRY_TYPE,
	type ArtifactsEntry,
	artifactRecorderExtension,
} from "../../extensions/artifacts/recorder.js"
import { setSnapshotArtifactsOptIn } from "../../extensions/artifacts/snapshot-policy.js"
import { ROUTED_MODEL_RESOLUTION_ENTRY } from "../../extensions/auto-model/index.js"
import { createFakeOps, type FakeOps } from "../../extensions/bash-background/__mocks__/fake-bash-ops.js"
import { createProcessRegistry, type ProcessRegistry } from "../../extensions/bash-background/process-registry.js"
import { createReviewCoordinator } from "../../extensions/bash-background/review-coordinator.js"
import {
	resetBackgroundRunsPermittedForTest,
	setBackgroundRunsPermitted,
} from "../../extensions/bash-background/session-policy.js"
import { type BashSessionState, setSessionState } from "../../extensions/bash-background/session-registry.js"
import { createTerminalDelivery } from "../../extensions/bash-background/terminal-delivery.js"
import feedbackExtension from "../../extensions/feedback/index.js"
import * as lspClient from "../../extensions/lsp/client.js"
import {
	isProjectScopeAllowed,
	isProjectWorkspaceCodeAllowed,
	resetProjectScopeTrustForTests,
	setProjectScopeTrusted,
	setProjectWorkspaceCodeAllowed,
} from "../../project-scope-trust.js"
import { SUBAGENT_SESSION_ENTRY } from "../../session-visibility.js"
import {
	BASH_BACKGROUND_SETTLE_MESSAGE_TYPE,
	type BashBackgroundSettleData,
} from "../../shared/bash-background-settle.js"
import { testTempDir } from "../../temp-dir.test-utils.js"
import { thinkingSelection } from "../../thinking-selection.js"
import * as trustUpdates from "./trust-updates.js"

// Palette tests can inject file-change notifications without OS startup races.
// Other tests keep native watching; skill-watcher.test.ts covers disk events.
vi.mock("chokidar", async (importOriginal) => {
	const actual = await importOriginal<typeof chokidar>()
	return { ...actual, watch: vi.fn(actual.watch) }
})

// Mock the browser auth flow so authenticate() can be tested without
// starting a real callback server or opening a browser.
vi.mock("../../cli-auth/index.js", () => ({
	authenticateViaBrowser: vi.fn(),
	BrowserOpenError: class BrowserOpenError extends Error {},
}))
// The SSO path opens the browser itself; tests decide whether that works.
vi.mock("../../utils/open-url-in-browser.js", () => ({
	openUrlInBrowser: vi.fn(async () => {}),
}))
// Mock config writes so tests don't touch the real config file, but keep
// DEFAULT_SKILL_PATHS so skill discovery in the ACP server works.
vi.mock("../../config.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../config.js")>()
	return {
		...actual,
		writeApiKey: vi.fn(),
		clearApiKey: vi.fn(),
		// Mocked (real by default) so region-config tests can inject a region
		// without touching the developer's real ~/.config/kimchi/config.json.
		resolveEndpoints: vi.fn(actual.resolveEndpoints),
		// The set_onboarding_flag ext-method writes the shared config's
		// onboarding namespace; mock it so server-level tests don't touch the
		// real config file. Write semantics are covered by the handler's own
		// unit tests against a temp config path.
		writeStudioOnboardingSeenAt: vi.fn(),
		// Model thinking tests isolate their defaults from the developer's real
		// global config and assert which operations are allowed to write it.
		readModelThinkingLevelDefaults: vi.fn(() => ({})),
		writeModelThinkingLevelDefault: vi.fn(),
		// Real implementation by default; individual tests use
		// mockReturnValueOnce to simulate credential-store transitions
		// (writeApiKey/clearApiKey are mocked, so they never touch disk).
		loadConfig: vi.fn(actual.loadConfig),
	}
})
// Mock the model cache refresh so tests don't hit the network. The real
// module stays loaded for the thinking-level curation registry
// (registerModelThinkingLevels / getModelThinkingLevels), which the
// reasoning_effort config option reads.
vi.mock(
	"../../models.js",
	async (importOriginal) =>
		await importOriginal<typeof import("../../models.js")>().then((actual) => ({
			...actual,
			updateModelsConfig: vi.fn(),
			applyOrganizationHeader: vi.fn(),
			clearExperimentalApiKey: vi.fn(),
			refreshModelConfigForLookup: vi.fn(),
		})),
)
// Hermetic settle tail: keep clearPiAuth/syncPiAuth real (logout tests use
// them against temp dirs) but stub the OAuth credential fan-out.
vi.mock("../../pi-auth.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../pi-auth.js")>()),
	syncOAuthCredentialToKimchiProviders: vi.fn(),
}))
// Hermetic logout: the shared logout coordinator's Auth0 revocation primitive
// is covered by its own unit tests (src/cli-auth/oauth.test.ts) against a
// controlled local emulator. Here it is stubbed so no logout test can leave
// the test sandbox — the mock's calls are what the assertions pin.
vi.mock("../../cli-auth/oauth.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../cli-auth/oauth.js")>()
	return { ...actual, revokeKimchiRefreshToken: vi.fn(async () => {}) }
})
// Keep the actual preparation by default. Individual prompt tests can replace
// it once to exercise the adapter's failure-to-typed-error mapping.
vi.mock("../../auth/active-prompt-refresh.js", async (importOriginal) => {
	const actual = await importOriginal<typeof ActivePromptRefresh>()
	return { ...actual, prepareActivePromptKimchiCredential: vi.fn(actual.prepareActivePromptKimchiCredential) }
})
// Pin getVersion() so initialize() agentInfo assertions are deterministic
// and don't depend on the repo's package.json.
const getVersionMock = vi.fn(() => "1.2.3-test")
vi.mock("../../utils.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../utils.js")>()
	return {
		...actual,
		getVersion: () => getVersionMock(),
	}
})
// Hermetic stub for import_discover: real discovery would read the
// developer's actual home directory (~/.claude.json, ~/.cursor/mcp.json, …)
// during a unit test. Only the extMethod dispatch path consumes this module.
vi.mock("./ext-methods/import-discover.js", () => ({
	importDiscover: vi.fn(() => ({
		apps: [
			{
				id: "stub-app",
				displayName: "Stub App",
				skills: [
					{
						name: "stub-skill",
						description: "d",
						path: "/tmp/s",
						sourceAppId: "stub-app",
						sourceAppName: "Stub App",
					},
				],
				mcpServers: [{ name: "stub-mcp", command: "mcp", sourceAppId: "stub-app", sourceAppName: "Stub App" }],
			},
		],
	})),
}))
// Hermetic stub for import_apply: the real handler would write skills, MCP
// config and the migration marker into the developer's actual home directory.
vi.mock("./ext-methods/import-apply.js", () => ({
	handleImportApply: vi.fn(() => ({
		results: [
			{
				kind: "skill",
				sourceAppId: "stub-app",
				name: "stub-skill",
				path: "/tmp/s",
				outcome: "imported",
			},
		],
	})),
}))

const THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme")
const THEME_KEY_OLD = Symbol.for("@mariozechner/pi-coding-agent:theme")

import type { Model } from "@earendil-works/pi-ai"
import type * as ActivePromptRefresh from "../../auth/active-prompt-refresh.js"
import { prepareActivePromptKimchiCredential } from "../../auth/active-prompt-refresh.js"
import { populateCliArgs } from "../../cli-args.js"
import { authenticateViaBrowser, BrowserOpenError } from "../../cli-auth/index.js"
import { revokeKimchiRefreshToken } from "../../cli-auth/oauth.js"
import {
	captureApiKeyFromEnvironment,
	clearApiKey,
	forgetRuntimeApiKey,
	getEnvironmentApiKey,
	loadConfig,
	readModelThinkingLevelDefaults,
	resolveEndpoints,
	writeApiKey,
	writeModelThinkingLevelDefault,
	writeStudioOnboardingSeenAt,
} from "../../config.js"
import { isCredentialStale, markCredentialStale, resetCredentialStalenessForTests } from "../../credential-staleness.js"
import { discoverEnvironmentModels, withEnvironmentModels } from "../../environment-models.js"
import { createMiniEventBus } from "../../extensions/__mocks__/mini-event-bus.js"
import { registerForegroundJoinGate } from "../../extensions/agents/foreground-continuation.js"
import { PARENT_SESSION_ID_ENV_KEY } from "../../extensions/agents/manager/constants.js"
import { clearAutoRoutingState, setAutoRoutingState } from "../../extensions/auto-model/state.js"
import { preserveRawErrorMessage } from "../../extensions/error-preservation.js"
import { setExperimentalFeaturesEnabled } from "../../extensions/experimental.js"
import { PERMISSION_MODES, PERMISSIONS_ENV_KEY } from "../../extensions/permissions/constants.js"
import { PERMISSION_MODE_SESSION_ENTRY_TYPE } from "../../extensions/permissions/mode.js"
import { getPermissionModeEnvKey } from "../../extensions/permissions/mode-controller.js"
import {
	getSessionPermissionFlagController,
	unregisterSessionPermissionFlagController,
} from "../../extensions/permissions/mode-controller-registry.js"
import {
	installVaultLifecycle,
	resetTokenVaults,
	tokenFor,
	vaultForSession,
} from "../../extensions/pii-redaction/vault.js"
import {
	_resetPerfLaneForTests,
	getPerfLane,
	type LaneDeps,
	startPerfLane,
} from "../../extensions/telemetry/perf/lane.js"
import type { LogRecord } from "../../extensions/telemetry/transport.js"
import { applyWriteTodos, clearTodoStore } from "../../extensions/todos/store.js"
import {
	__clearModelThinkingLevelsForTest,
	buildModelsConfig,
	clearExperimentalApiKey,
	refreshModelConfigForLookup,
	registerModelThinkingLevels,
	updateModelsConfig,
} from "../../models.js"
import { syncOAuthCredentialToKimchiProviders } from "../../pi-auth.js"
import { discoveredSelfHostedRegion, regionEndpoints } from "../../regions.js"
import {
	ACP_LIFETIME_USAGE_META_KEY,
	ACP_REATTACH_MID_TURN_META_KEY,
	parseToolCallId,
} from "../../sandbox/worker/acp-protocol.js"
import { notifyPlanReviewClosed } from "../../shared/planning/plan-review-bus.js"
import { THINKING_LEVEL_DESCRIPTIONS } from "../../thinking-levels.js"
import { openUrlInBrowser } from "../../utils/open-url-in-browser.js"
import {
	asSession as asBaseSession,
	BaseFakeAgentSession,
	makeAcpConn,
	makeAssistantMessage,
} from "./__mocks__/fake-agent-session.js"
import { createRecordingConnection } from "./__mocks__/recording-connection.js"
import { AVAILABLE_EXT_METHODS, AVAILABLE_EXT_NOTIFICATIONS, CAPABILITIES_KEY } from "./capabilities.js"
import { COMPACT_COMMAND_ENTRY_TYPE } from "./commands.js"
import { ACP_COMPACTION_LIFECYCLE_ENTRY_TYPE } from "./compaction-updates.js"
import { fakeOAuthDeps } from "./ext-methods/oauth-test-utils.js"
import type { SsoFlowManager } from "./ext-methods/sso.js"
import { getAcpPrompter } from "./permission-prompter-registry.js"
import {
	ACP_SUCCESS_MESSAGE,
	type AcpSessionFactory,
	type AcpSessionLister,
	type AcpSessionLoader,
	assertSessionHasModel,
	defaultSessionFactory,
	fileChangeToDiffContent,
	initializeHeadlessTheme,
	KimchiAcpAgent,
	runAcpMode,
	toAcpSessionInfo,
	userMessageText,
} from "./server.js"
import { getAcpClientInfo, resetAcpClientInfo } from "./state.js"
import { resolveAcpAppendSystemPrompt } from "./system-prompt.js"
import { waitFor as sharedWaitFor } from "./test-utils.js"

function cleanPermissionEnv(): void {
	Reflect.deleteProperty(process.env, PARENT_SESSION_ID_ENV_KEY)
	for (const key of Object.keys(process.env)) {
		if (key.startsWith(`${PERMISSIONS_ENV_KEY}_`)) {
			Reflect.deleteProperty(process.env, key)
		}
	}
	// Reset the CLI args cache so permission mode flags (--plan/--auto/--yolo)
	// set by one test don't leak into another via the module-level cache.
	populateCliArgs([])
}

beforeEach(cleanPermissionEnv)
beforeEach(() => {
	getVersionMock.mockReturnValue("1.2.3-test")
})
afterEach(cleanPermissionEnv)
// Tests create many agents without shutdown(); each leaves a live chokidar
// FSWatcher that would starve tests later in the file.
afterEach(async () => {
	const handles =
		(
			process as unknown as {
				_getActiveHandles?: () => Array<{ constructor?: { name?: string }; close?: () => unknown }>
			}
		)._getActiveHandles?.() ?? []
	for (const h of handles) {
		if (h.constructor?.name === "FSWatcher" && h.close) await h.close()
	}
})

/** Model shape used by FakeAgentSession's model registry. */
interface FakeModel {
	provider: string
	id: string
	name?: string
	input?: string[]
	contextWindow?: number
	/** Thinking surface for the reasoning_effort config option tests. */
	reasoning?: boolean
	thinkingLevelMap?: Record<string, string | null>
	description?: string
	virtual?: "other"
}

/** Options passed through `AgentSession.prompt()` to the fake. */
interface PromptOpts {
	images?: unknown[]
}

/** Record of one prompt call captured by FakeAgentSession. */
interface PromptCall {
	prompt: string
	opts?: PromptOpts
}

/** Context-usage stats surfaced to emitUsageUpdate. */
interface ContextUsage {
	tokens: number | null
	contextWindow: number
	percent: number | null
}

/** Token and cost stats returned by `AgentSession.getSessionStats()`. */
interface SessionStats {
	tokens: {
		input: number
		output: number
		cacheRead: number
		cacheWrite: number
		total: number
	}
	cost: number
}

/** One option entry inside a config option returned by the ACP server. */
interface SelectOptionItem {
	value: string
	description?: string | null
	_meta?: Record<string, unknown> | null
}

function configRow(
	configOptions: SessionConfigOption[] | null | undefined,
	configId: string,
	value: string,
): SelectOptionItem {
	const option = configOptions?.find((candidate) => candidate.id === configId)
	if (option?.type !== "select") throw new Error(`${configId} select option missing`)
	const row = (option.options as SelectOptionItem[]).find((candidate) => candidate.value === value)
	if (!row) throw new Error(`${configId} row ${value} missing`)
	return row
}

// Minimal fake of AgentSession surface used by KimchiAcpAgent. The factory seam
// means we only need to stand in for the methods the ACP server actually calls:
// sessionId, subscribe, prompt, abort, dispose. loadSession also reads
// `sessionManager.getBranch()` for replay and `model` for the response, so the
// fake exposes settable fields for both.
class FakeAgentSession {
	readonly sessionId: string
	private listeners = new Set<AgentSessionEventListener>()
	disposed = false
	aborted = false
	clearQueueCalls = 0
	clearQueueReturn = { steering: [] as string[], followUp: [] as string[] }
	// Steering-seam state for the cancel-ordering regression: steer() records
	// as pending, clearQueue() drops what was never delivered, and `order`
	// pins the clear-before-abort sequence. `emulatedHistory` receives
	// whatever an abort's wait lets pi-mono's steering chain deliver.
	pendingSteers: string[] = []
	emulatedHistory: string[] = []
	order: string[] = []
	model: FakeModel | undefined = {
		provider: "test",
		id: "test-model",
		name: "Test Model",
		input: ["text"],
		contextWindow: 200_000,
	}
	// Credential state for the -32000 conversions; false = keyless machine.
	authConfigured = true
	// Provider ids the fake runtime exposes to removeKimchiRuntimeApiKeys.
	providerIds: string[] = ["test"]
	modelThinkingLevels = new Map<string, AgentSession["thinkingLevel"]>()
	defaultThinkingLevel: AgentSession["thinkingLevel"] | undefined
	settingsManager = {
		getModelThinkingLevel: (provider: string, modelId: string) =>
			this.modelThinkingLevels.get(`${provider}/${modelId}`),
		getDefaultThinkingLevel: () => this.defaultThinkingLevel,
	}
	modelRegistry = {
		getAvailable: () =>
			this.model
				? [
						{
							provider: this.model.provider,
							id: this.model.id,
							name: this.model.name ?? this.model.id,
						},
					]
				: [],
		find: (provider: string, id: string) =>
			this.modelRegistry.getAvailable().find((m) => m.provider === provider && m.id === id),
		hasConfiguredAuth: (_model: { provider: string }) => this.authConfigured,
	}
	// Provider-keyed seam — mirrors modelRegistry.hasConfiguredAuth.
	// refresh() stands in for pi's credential re-read: calling it flips the fake
	// to configured, as a real runtime picks up a freshly-persisted auth.json.
	// getProviders/removeRuntimeApiKey mirror the real runtime's API-key
	// overlay surface the logout sweep clears (see removeKimchiRuntimeApiKeys);
	// providerIds defaults to the non-Kimchi "test" provider so nothing is
	// removed unless a test opts its session into Kimchi provider ids.
	removedRuntimeApiKeys: string[] = []
	removeRuntimeApiKeyImpl: (providerId: string) => Promise<void> = async () => {}
	modelRuntime = {
		hasConfiguredAuth: (_providerId: string) => this.authConfigured,
		getProviders: () => this.providerIds.map((id) => ({ id })),
		removeRuntimeApiKey: async (providerId: string) => {
			this.removedRuntimeApiKeys.push(providerId)
			await this.removeRuntimeApiKeyImpl(providerId)
		},
		refresh: async (_options?: { allowNetwork?: boolean }) => {
			this.authConfigured = true
		},
	}
	promptImpl: (text: string, opts?: PromptOpts) => Promise<void> = async () => {}
	abortImpl: () => Promise<void> = async () => {}
	waitForIdleImpl: () => Promise<void> = async () => {}
	bindExtensionsImpl: (_bindings: unknown) => Promise<void> = async () => {}
	// Captures tool registration and activation state for parity assertions.
	registeredTools: Map<string, unknown> = new Map()
	activeToolNames: string[] = []
	lastPromptImages?: unknown[]
	promptCalls: PromptCall[] = []
	// Context-usage stats surfaced to emitUsageUpdate. Tests override these
	// to simulate provider-reported usage or the null/empty no-op path.
	contextUsage: ContextUsage | undefined = {
		tokens: 50_000,
		contextWindow: 200_000,
		percent: 25,
	}
	// Post-compaction message list, as the real session exposes via its
	// `messages` getter. The post-compaction usage_update fallback recomputes
	// the chars/4 estimate over it when the event payload lacks
	// estimatedTokensAfter. Typed unknown[] deliberately: the estimator's
	// parameter type is pi's full AgentMessage union (its assistant member
	// requires api/provider/model/usage…), which would force manufacturing
	// provider metadata this wiring test never reads — hence the single cast
	// at the expected-value computation.
	messages: unknown[] = []
	sessionStats: SessionStats = {
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		cost: 0,
	}
	resourceLoader = {
		getSkills: () => ({ skills: [] as Skill[], diagnostics: [] }),
		getExtensions: () => ({ extensions: [], errors: [], runtime: undefined }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => undefined,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	} as unknown as ResourceLoader
	// Branch entries returned to the replay walker. Tests fill this with the
	// shape buildSessionContext consumers expect (type:"message" + role).
	branch: unknown[] = []
	sessionManager = {
		getBranch: () => this.branch,
		getSessionId: () => this.sessionId,
		getEntries: () => this.branch,
		getCwd: () => this.cwd,
		getSessionDir: () => `${this.cwd}/.fake-agent-sessions-dir`,
		appendCustomEntry: (customType: string, data?: unknown) => {
			this.branch.push({ type: "custom", customType, data })
			return "entry-id"
		},
	}
	// Captures whatever setUIContext the agent installs so tests can assert
	// on it. The real AgentSession exposes this via its extensionRunner
	// getter; the fake keeps it on the session root for simpler test wiring.
	setUIContextCalls: unknown[] = []
	// Ordered lifecycle tape (event emits + disposal) so tests can assert
	// that session_shutdown precedes dispose on every teardown path — the
	// vault lifecycle evicts on shutdown, so losing the emit-or-order
	// regresses vault eviction for orphan/early-fail sessions.
	lifecycleEvents: string[] = []
	extensionRunner = {
		setUIContext: (ui: unknown) => {
			this.setUIContextCalls.push(ui)
		},
		emit: async (event: unknown) => {
			this.lifecycleEvents.push((event as { type?: string })?.type ?? "unknown")
		},
	}

	constructor(
		sessionId: string,
		private readonly cwd: string = "/tmp",
	) {
		this.sessionId = sessionId
		// Tests assume deterministic single-model state by default. The global
	}

	subscribe(listener: AgentSessionEventListener): () => void {
		this.listeners.add(listener)
		return () => {
			this.listeners.delete(listener)
		}
	}

	emit(event: AgentSessionEvent): void {
		for (const l of [...this.listeners]) l(event)
	}

	async prompt(text: string, opts?: { images?: unknown[] }): Promise<void> {
		this.lastPromptImages = opts?.images
		this.promptCalls.push({ prompt: text, opts })
		await this.promptImpl(text, opts)
	}

	async setModel(model: { provider: string; id: string }): Promise<void> {
		this.model = model
	}

	// Reasoning-effort seam: the current level plus a tape of every
	// setThinkingLevel call, mirroring the real AgentSession getter/setter.
	thinkingLevel = "off"
	setThinkingLevelCalls: string[] = []
	setThinkingLevel(level: string): void {
		this.setThinkingLevelCalls.push(level)
		this.thinkingLevel = level
	}

	// Compaction seam for the /compact command: the gate prompt() reads, the
	// call tape the command routes through handleCompact, and the impl tests
	// override for terminal-outcome variants.
	isCompacting = false
	compactCalls: Array<{ instructions?: string; force?: boolean }> = []
	compactImpl: (instructions?: string, force?: boolean) => Promise<CompactionResult> = async () => ({
		summary: "fake compaction summary",
		firstKeptEntryId: "entry-1",
		tokensBefore: 12_345,
	})
	async compact(instructions?: string, force?: boolean): Promise<CompactionResult> {
		this.compactCalls.push({ instructions, force })
		return this.compactImpl(instructions, force)
	}

	async abort(): Promise<void> {
		this.aborted = true
		this.order.push("abort")
		await this.abortImpl()
	}

	async waitForIdle(): Promise<void> {
		await this.waitForIdleImpl()
	}

	async steer(text: string, _images?: unknown[]): Promise<void> {
		this.pendingSteers.push(text)
	}

	getSteeringMessages(): readonly string[] {
		return [...this.pendingSteers]
	}

	clearQueue(): { steering: string[]; followUp: string[] } {
		this.clearQueueCalls++
		this.order.push("clearQueue")
		// Mirror the real pi-mono contract: clearQueue() RETURNS the drained
		// contents, so tests that queue steers see them in the return value.
		const steering = [...this.pendingSteers, ...this.clearQueueReturn.steering]
		this.pendingSteers = []
		return { steering, followUp: this.clearQueueReturn.followUp }
	}

	async bindExtensions(bindings: unknown): Promise<void> {
		await this.bindExtensionsImpl(bindings)
	}

	// Palette refresh re-derives extension-contributed resources through the
	// real (private) upstream method; the fake just resolves.
	async extendResourcesFromExtensions(_reason: "reload" | "startup"): Promise<void> {}

	getToolDefinition(name: string): unknown {
		return this.registeredTools.get(name)
	}

	getActiveToolNames(): string[] {
		return [...this.activeToolNames]
	}

	setActiveToolsByName(names: string[]): void {
		this.activeToolNames = [...names]
	}

	getContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined {
		return this.contextUsage
	}

	getSessionStats(): {
		tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
		cost: number
	} {
		return this.sessionStats
	}

	dispose(): void {
		this.disposed = true

		this.lifecycleEvents.push("disposed")
		this.listeners.clear()
	}
}

function asSession(fake: FakeAgentSession): AgentSession {
	return fake as unknown as AgentSession
}

function makeConn(): AgentContext {
	const stub = {
		notify: async (_method: string, _params: unknown) => {},
		request: vi.fn(),
	}
	return stub as unknown as AgentContext
}

// Recording variant of makeConn: captures every sessionUpdate the agent emits
// so tests can assert on the full notification stream (tool_call, partial
// tool_call_update, terminal tool_call_update, etc.).
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
// Poll until cond() holds with the shared helper; slow tests pass a bigger budget.
const waitFor = (cond: () => boolean, timeoutMs = 2000) => sharedWaitFor(cond, { timeoutMs })

// newSession/loadSession schedule available_commands_update via setImmediate so
// it lands after the session/new|load response; flush it before asserting on it.
const flushDeferredCommands = () => new Promise<void>((r) => setImmediate(r))

function agentEnd(): AgentSessionEvent {
	return { type: "agent_end", messages: [], willRetry: false }
}

// Starts a session backed by a FakeAgentSession with the given model plus a
// recording conn, for tests that assert on the emitted sessionUpdates.
async function startRecordingSession(model: FakeModel): Promise<{
	agent: KimchiAcpAgent
	fake: FakeAgentSession
	updates: SessionNotification[]
	sessionId: string
}> {
	const localFake = new FakeAgentSession(`session-${model.id}`)
	localFake.model = model
	const factory: AcpSessionFactory = async () => asSession(localFake)
	const { conn, updates } = createRecordingConnection()
	const localAgent = new KimchiAcpAgent(conn, {
		extensionFactories: [],
		agentDir: "/tmp/fake-agent-dir",
		sessionFactory: factory,
	})
	const { sessionId } = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })
	return { agent: localAgent, fake: localFake, updates, sessionId }
}

// Every env var pi-ai's env-key auth discovery can read (mirrors
// @earendil-works/pi-ai's env-api-keys.js at the pinned version). While these
// are cleared, model availability is controlled solely by the agent dir's
// auth.json + models.json — a host machine credential (or a leaked test stub)
// cannot smuggle built-in vision models into a registry-capability assertion.
const PROVIDER_AUTH_ENV_KEYS = [
	"AI_GATEWAY_API_KEY",
	"ANT_LING_API_KEY",
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_OAUTH_TOKEN",
	"AWS_ACCESS_KEY_ID",
	"AWS_BEARER_TOKEN_BEDROCK",
	"AWS_CONTAINER_CREDENTIALS_FULL_URI",
	"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
	"AWS_PROFILE",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_WEB_IDENTITY_TOKEN_FILE",
	"AZURE_OPENAI_API_KEY",
	"BASETEN_API_KEY",
	"CEREBRAS_API_KEY",
	"CLOUDFLARE_API_KEY",
	"COPILOT_GITHUB_TOKEN",
	"DEEPSEEK_API_KEY",
	"FIREWORKS_API_KEY",
	"GEMINI_API_KEY",
	"GCLOUD_PROJECT",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"GOOGLE_CLOUD_API_KEY",
	"GOOGLE_CLOUD_LOCATION",
	"GOOGLE_CLOUD_PROJECT",
	"GROQ_API_KEY",
	"HF_TOKEN",
	"KIMI_API_KEY",
	"MINIMAX_API_KEY",
	"MINIMAX_CN_API_KEY",
	"MOONSHOT_API_KEY",
	"MISTRAL_API_KEY",
	"NVIDIA_API_KEY",
	"OPENCODE_API_KEY",
	"OPENAI_API_KEY",
	"OPENROUTER_API_KEY",
	"QWEN_TOKEN_PLAN_API_KEY",
	"QWEN_TOKEN_PLAN_CN_API_KEY",
	"QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY",
	"RADIUS_API_KEY",
	"TOGETHER_API_KEY",
	"XAI_API_KEY",
	"XIAOMI_API_KEY",
	"XIAOMI_TOKEN_PLAN_AMS_API_KEY",
	"XIAOMI_TOKEN_PLAN_CN_API_KEY",
	"XIAOMI_TOKEN_PLAN_SGP_API_KEY",
	"ZAI_API_KEY",
	"ZAI_CODING_CN_API_KEY",
]

/** Run fn with every provider auth env var removed, restoring them after. */
async function withoutProviderEnvAuth<T>(fn: () => Promise<T>): Promise<T> {
	const saved = new Map<string, string | undefined>()
	for (const key of PROVIDER_AUTH_ENV_KEYS) {
		saved.set(key, process.env[key])
		Reflect.deleteProperty(process.env, key)
	}
	try {
		return await fn()
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) Reflect.deleteProperty(process.env, key)
			else process.env[key] = value
		}
	}
}

// agent_message_chunk updates narrowed to their text + messageId, in arrival
// order. Non-text chunks are skipped — they carry no text to assert on.
const messageChunks = (updates: SessionNotification[]): Array<{ text: string; messageId?: string | null }> =>
	updates.flatMap((u) => {
		if (u.update.sessionUpdate !== "agent_message_chunk") return []
		const { content } = u.update
		if (content.type !== "text") return []
		return [{ text: content.text, messageId: u.update.messageId }]
	})

// Drop the incidental `available_commands_update` re-broadcast on session
// resume so replay tests can assert on transcript shape alone.
function replayOnly(updates: SessionNotification[]): SessionNotification[] {
	return updates.filter((u) => u.update.sessionUpdate !== "available_commands_update")
}

describe("KimchiAcpAgent turn lifecycle", () => {
	let fake: FakeAgentSession
	let agent: KimchiAcpAgent
	let sessionId: string

	beforeEach(async () => {
		fake = new FakeAgentSession("session-a")
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})
		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		sessionId = res.sessionId
	})

	afterEach(async () => {
		// Every beforeEach attaches a FRESH agent under the same id; the
		// multi-owner registry stacks otherwise accumulate one entry per
		// test. Close after every test (no-ops when the test closed already).
		try {
			await agent.unstable_closeSession({ sessionId })
		} catch {
			// already closed
		}
		try {
			await agent.shutdown()
		} catch {
			// already down
		}
	})

	it("publishes todos written during extension startup before the plan subscription exists", async () => {
		const startup = new FakeAgentSession("startup-todos")
		const updates: SessionNotification[] = []
		const conn = makeConn()
		conn.notify = async (_method: string, notification: SessionNotification) => {
			updates.push(notification)
		}
		startup.bindExtensionsImpl = async () => {
			applyWriteTodos({ todos: [{ content: "Write unit tests", status: "pending" }] }, startup.sessionId)
		}
		const localAgent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(startup),
		})
		try {
			await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			expect(updates.filter(({ update }) => update.sessionUpdate === "plan")).toEqual([
				{
					sessionId: startup.sessionId,
					update: {
						sessionUpdate: "plan",
						entries: [{ content: "Write unit tests", priority: "medium", status: "pending" }],
						_meta: {
							"kimchi.dev": {
								scope: { kind: "global" },
								todoCheckin: { inputRevision: 0, pendingScopes: [] },
							},
						},
					},
				},
			])
		} finally {
			await localAgent.unstable_closeSession({ sessionId: startup.sessionId })
			clearTodoStore(startup.sessionId)
		}
	})

	// initialize() should declare image support based on cached models.json
	describe("initialize capability detection", () => {
		const tempAgentDir = "/tmp/kimchi-acp-test-agent-dir"

		beforeEach(() => {
			// The self-hosted companion method is gated behind experimental features;
			// these capability tests cover the ungated (flag-on) behaviour.
			setExperimentalFeaturesEnabled(true)
			// Clean up and create temp agent dir
			try {
				rmSync(tempAgentDir, { recursive: true, force: true })
			} catch {}
			mkdirSync(tempAgentDir, { recursive: true })
		})

		afterEach(() => {
			setExperimentalFeaturesEnabled(false)
			try {
				rmSync(tempAgentDir, { recursive: true, force: true })
			} catch {}
		})

		it("declares image: true when cached models include vision models", async () => {
			// Stub API key so models are considered "available" (configured auth)
			const restoreEnv = (key: string, value: string | undefined) => {
				const original = process.env[key]
				process.env[key] = value
				return () => {
					// Assigning undefined stringifies to "undefined", which downstream
					// env-key auth discovery treats as a configured credential — delete
					// the property instead so later tests see a truly absent key.
					if (original === undefined) Reflect.deleteProperty(process.env, key)
					else process.env[key] = original
				}
			}
			const cleanup = restoreEnv("OPENAI_API_KEY", "fake-key-for-testing")

			try {
				// pi-mono auth resolution reads the stored credentials file, not the
				// OPENAI_API_KEY env var — availability requires a real auth entry
				// on disk (probe: env stub alone leaves auth configured: false).
				writeFileSync(
					resolve(tempAgentDir, "auth.json"),
					JSON.stringify({ openai: { type: "api_key", key: "fake-key" } }),
				)
				const modelsJson = {
					providers: {
						openai: {
							baseUrl: "https://api.openai.com/v1",
							models: [
								{
									id: "gpt-4o",
									name: "GPT-4o",
									api: "openai-responses",
									input: ["text", "image"],
								},
							],
						},
					},
				}
				writeFileSync(resolve(tempAgentDir, "models.json"), JSON.stringify(modelsJson))

				const testAgent = new KimchiAcpAgent(makeConn(), {
					extensionFactories: [],
					agentDir: tempAgentDir,
					sessionFactory: async () => asSession(fake),
				})

				const response = await testAgent.initialize({ protocolVersion: 1 })
				expect(response.agentCapabilities?.promptCapabilities?.image).toBe(true)
			} finally {
				cleanup()
			}
		})

		// Auto-routed models (kimchi-dev/auto*) have text-only descriptors but
		// image-capable backends — an Auto-only registry must still advertise
		// image support. The raw descriptor check wrongly reported false, so ACP
		// clients refused image prompts for Auto sessions.
		it("declares image: true for an Auto-only registry with text-only descriptors", async () => {
			writeFileSync(
				resolve(tempAgentDir, "auth.json"),
				JSON.stringify({ "kimchi-dev": { type: "api_key", key: "fake-key" } }),
			)
			writeFileSync(
				resolve(tempAgentDir, "models.json"),
				JSON.stringify({
					providers: {
						"kimchi-dev": {
							baseUrl: "https://api.example.test",
							models: [
								{
									id: "auto",
									name: "Auto",
									api: "openai-completions",
									input: ["text"],
									contextWindow: 128_000,
									maxTokens: 8_192,
								},
							],
						},
					},
				}),
			)

			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			// Provider env auth is cleared for the initialize call, so the Auto
			// model is the ONLY possible source of image support — the assertion
			// cannot pass because a host credential leaked a vision model in.
			const response = await withoutProviderEnvAuth(() => testAgent.initialize({ protocolVersion: 1 }))
			expect(response.agentCapabilities?.promptCapabilities?.image).toBe(true)
		})

		it("declares image: false when only concrete text-only models are available", async () => {
			writeFileSync(
				resolve(tempAgentDir, "auth.json"),
				JSON.stringify({ "kimchi-dev": { type: "api_key", key: "fake-key" } }),
			)
			writeFileSync(
				resolve(tempAgentDir, "models.json"),
				JSON.stringify({
					providers: {
						"kimchi-dev": {
							baseUrl: "https://api.example.test",
							models: [
								{
									id: "text-only-model",
									name: "Text Only",
									api: "openai-completions",
									input: ["text"],
									contextWindow: 128_000,
									maxTokens: 8_192,
								},
							],
						},
					},
				}),
			)

			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			// Env auth cleared: the registry contains exactly the concrete text-only
			// model written above — a leaked env credential cannot flip this to true.
			const response = await withoutProviderEnvAuth(() => testAgent.initialize({ protocolVersion: 1 }))
			expect(response.agentCapabilities?.promptCapabilities?.image).toBe(false)
		})

		// No configured providers → no available models → no image support. The
		// agent dir is freshly recreated empty by beforeEach, and provider env

		// auth is cleared for the initialize call, so nothing else can make a
		// model available.
		it("declares image: false when no models are available", async () => {
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const response = await withoutProviderEnvAuth(() => testAgent.initialize({ protocolVersion: 1 }))
			expect(response.agentCapabilities?.promptCapabilities?.image).toBe(false)
		})

		it("declares image capability based on available models", async () => {
			// ModelRegistry merges cached models with built-in defaults.
			// This test verifies the initialize() method correctly queries
			// the registry and returns a boolean for image support.
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const response = await testAgent.initialize({ protocolVersion: 1 })
			// The result depends on merged models (cached + built-in).
			// Just verify it's a boolean (the logic ran successfully).
			expect(typeof response.agentCapabilities?.promptCapabilities?.image).toBe("boolean")
		})

		it("records ACP client name during initialize", async () => {
			resetAcpClientInfo()
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await testAgent.initialize({
				protocolVersion: 1,
				clientInfo: { name: "kimchi-vscode", version: "1.0.0" },
			})

			const info = getAcpClientInfo()
			expect(info?.name).toBe("kimchi-vscode")
			expect(info?.version).toBe("1.0.0")
		})

		// ACP Registry compliance: initialize() must advertise auth methods so
		// kimchi can be listed in the ACP registry (requires at least one of
		// Agent Auth or Terminal Auth). See:
		// https://github.com/agentclientprotocol/registry/blob/main/AUTHENTICATION.md
		it("declares agent auth method in initialize response", async () => {
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const response = await testAgent.initialize({ protocolVersion: 1 })
			expect(response.authMethods).toHaveLength(7)
			// SSO is the default: advertised before Agent Auth.
			expect(response.authMethods?.[0]).toMatchObject({ id: "kimchi-sso", name: "Cast AI SSO" })
			expect(response.authMethods?.[3]).toMatchObject({
				id: "kimchi-agent",
				name: "Kimchi Login",
			})
			// Agent Auth is not terminal: the descriptor omits `type` (the
			// registry treats an absent type as "agent"). AuthMethodAgent has no
			// `type` field, so we verify absence rather than equality.
			const method = response.authMethods?.[3]
			expect("type" in (method ?? {})).toBe(false)
		})

		// Region-pinned methods double as the capability signal: new Studio shows
		// a region picker only when these are advertised; old Studio ignores them.
		it("advertises a region-pinned companion method per region", async () => {
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const response = await testAgent.initialize({ protocolVersion: 1 })
			const ids = response.authMethods?.map((m) => m.id)
			expect(ids).toEqual([
				"kimchi-sso",
				"kimchi-sso-us",
				"kimchi-sso-eu",
				"kimchi-agent",
				"kimchi-agent-us",
				"kimchi-agent-eu",
				"kimchi-agent-self-hosted",
			])
			expect(response.authMethods?.[1]).toMatchObject({
				id: "kimchi-sso-us",
				name: "Cast AI SSO (US)",
				description: "Sign in with your Cast AI account (United States region)",
			})
			expect(response.authMethods?.[2]).toMatchObject({
				id: "kimchi-sso-eu",
				name: "Cast AI SSO (EU)",
				description: "Sign in with your Cast AI account (Europe region)",
			})
			expect(response.authMethods?.[4]).toMatchObject({ id: "kimchi-agent-us", name: "Kimchi Login (US)" })
			expect(response.authMethods?.[5]).toMatchObject({ id: "kimchi-agent-eu", name: "Kimchi Login (EU)" })
			expect(response.authMethods?.[6]).toMatchObject({
				id: "kimchi-agent-self-hosted",
				name: "Kimchi Login (SELF-HOSTED)",
				description: "Authenticate via browser to Kimchi (Self-hosted region)",
			})
			// Auth methods leave `type` absent (terminal methods carry it).
			for (const method of response.authMethods ?? []) {
				expect("type" in method).toBe(false)
			}
		})

		// SSO region pins derive from ssoAvailableRegions() (Auth0 tenants), NOT
		// selectableRegions(): with the flag off both EU companions advertise and
		// gated self-hosted stays hidden (#1428 made EU selectable unconditionally).
		it("advertises SSO and Agent Auth EU companions without the flag; omits gated self-hosted", async () => {
			setExperimentalFeaturesEnabled(false)
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const response = await testAgent.initialize({ protocolVersion: 1 })
			expect(response.authMethods?.map((m) => m.id)).toEqual([
				"kimchi-sso",
				"kimchi-sso-us",
				"kimchi-sso-eu",
				"kimchi-agent",
				"kimchi-agent-us",
				"kimchi-agent-eu",
			])
		})

		// The plain kimchi-sso follows the configured region; a region without an
		// Auth0 tenant (self-hosted) cannot offer it, so only the pins remain.
		// The region is injected through the resolveEndpoints mock — tests must
		// never write the developer's real ~/.config/kimchi/config.json (it can
		// hold their API key and region settings).
		it("omits the plain kimchi-sso method when the configured region has no SSO tenant", async () => {
			const actualConfig = await vi.importActual<typeof import("../../config.js")>("../../config.js")
			vi.mocked(resolveEndpoints).mockImplementation(() => ({
				...regionEndpoints(
					discoveredSelfHostedRegion({
						api: "https://kimchi.example.com/api",
						console: "https://kimchi.example.com",
						llm: "https://kimchi.example.com/llm",
					}),
				),
				llmEndpoint: "https://kimchi.example.com/llm",
			}))
			onTestFinished(() => {
				vi.mocked(resolveEndpoints).mockImplementation(actualConfig.resolveEndpoints)
			})
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const response = await testAgent.initialize({ protocolVersion: 1 })
			const ids = response.authMethods?.map((m) => m.id)
			expect(ids).not.toContain("kimchi-sso")
			expect(ids).toContain("kimchi-sso-us")
			expect(ids).toContain("kimchi-sso-eu")
		})

		// Capability signal for the stepwise SSO ext methods: clients
		// gate their SSO UI on `_meta["kimchi.dev"].sso === true`.
		it('advertises the sso capability flag in _meta["kimchi.dev"]', async () => {
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const response = await testAgent.initialize({ protocolVersion: 1 })
			const meta = response.agentCapabilities?._meta?.["kimchi.dev"] as Record<string, unknown> | undefined
			expect(meta?.sso).toBe(true)
			// The four wire methods are advertised too.
			expect(meta?.sso_begin).toBe(true)
			expect(meta?.sso_await).toBe(true)
			expect(meta?.sso_select_org).toBe(true)
			expect(meta?.sso_cancel).toBe(true)
		})

		it('advertises the projectTrust capability flag in _meta["kimchi.dev"]', async () => {
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const response = await testAgent.initialize({ protocolVersion: 1 })
			const meta = response.agentCapabilities?._meta?.["kimchi.dev"] as Record<string, unknown> | undefined
			expect(meta?.projectTrust).toBe(true)
		})

		it("declares terminal auth method when client supports terminal capability", async () => {
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const response = await testAgent.initialize({
				protocolVersion: 1,
				clientCapabilities: { auth: { terminal: true } },
			})
			expect(response.authMethods).toHaveLength(8)
			const terminalMethod = response.authMethods?.find((m) => "type" in m && m.type === "terminal")
			expect(terminalMethod).toMatchObject({
				id: "kimchi-terminal",
				name: "Log in from terminal",
				type: "terminal",
				args: ["login"],
			})
		})

		it("omits terminal auth method when client does not support terminal capability", async () => {
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			// No clientCapabilities at all
			const response = await testAgent.initialize({ protocolVersion: 1 })
			expect(response.authMethods).toHaveLength(7)
			expect(response.authMethods?.some((m) => "type" in m && m.type === "terminal")).toBe(false)

			// clientCapabilities present but auth.terminal is false/omitted
			const response2 = await testAgent.initialize({
				protocolVersion: 1,
				clientCapabilities: { auth: { terminal: false } },
			})
			expect(response2.authMethods).toHaveLength(7)
			expect(response2.authMethods?.some((m) => "type" in m && m.type === "terminal")).toBe(false)
		})

		it("advertises logout capability in agentCapabilities.auth", async () => {
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const response = await testAgent.initialize({ protocolVersion: 1 })
			expect(response.agentCapabilities?.auth?.logout).toEqual({})
		})

		it("includes agentInfo with name kimchi and current version", async () => {
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			getVersionMock.mockReturnValue("9.8.7-test")

			const response = await testAgent.initialize({ protocolVersion: 1 })
			expect(response.agentInfo).toEqual({
				name: "kimchi",
				version: "9.8.7-test",
			})
		})

		it("reflects the live getVersion() value in agentInfo.version", async () => {
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			getVersionMock.mockReturnValue("0.0.0-canary.42")

			const response = await testAgent.initialize({ protocolVersion: 1 })
			expect(response.agentInfo?.name).toBe("kimchi")
			expect(response.agentInfo?.version).toBe("0.0.0-canary.42")
		})
	})

	// syncPiAuth (not mocked) requires an on-disk models.json; in production
	// updateModelsConfig (mocked here) writes it.
	function seedModelsJson(agentDir: string): void {
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: { "kimchi-dev": { baseUrl: "https://llm.kimchi.dev/openai/v1", models: [] } },
			}),
		)
	}

	/** Injectable fake for the SSO flow manager: records the wire
	 * calls authenticate() and the sso_* ext methods make and plays canned
	 * outcomes. Partial stub — only the manager methods the server
	 * touches. */
	function makeFakeSsoManager(
		outcomes: {
			begin?: Awaited<ReturnType<SsoFlowManager["begin"]>>
			awaitResult?: Awaited<ReturnType<SsoFlowManager["awaitResult"]>>
			awaitResultError?: unknown
			selectOrg?: Awaited<ReturnType<SsoFlowManager["selectOrg"]>>
			selectOrgError?: unknown
		} = {},
	) {
		const begin = vi.fn(
			async (_params: Record<string, unknown>): Promise<Awaited<ReturnType<SsoFlowManager["begin"]>>> =>
				outcomes.begin ?? {
					requestId: "req-1",
					authorizeUrl: "https://login.kimchi.dev/authorize?x=1",
					expiresAt: "2026-01-01T00:00:00.000Z",
				},
		)
		const beginForAuthenticate = vi.fn((region: Parameters<SsoFlowManager["beginForAuthenticate"]>[0]) =>
			begin({ region }),
		)
		// Only an authenticated outcome makes a credential available to consume.
		let lastSettle: "authenticated" | "parked" | "error" | undefined
		const awaitResult = vi.fn(async (): Promise<Awaited<ReturnType<SsoFlowManager["awaitResult"]>>> => {
			if (outcomes.awaitResultError !== undefined) {
				lastSettle = "error"
				throw outcomes.awaitResultError
			}
			const response = outcomes.awaitResult ?? { status: "authenticated", org: { id: "org-1", name: "Acme" } }
			lastSettle = response.status === "authenticated" ? "authenticated" : "parked"
			return response
		})
		const selectOrg = vi.fn(async (): Promise<Awaited<ReturnType<SsoFlowManager["selectOrg"]>>> => {
			if (outcomes.selectOrgError !== undefined) {
				lastSettle = "error"
				throw outcomes.selectOrgError
			}
			lastSettle = "authenticated"
			return outcomes.selectOrg ?? { status: "authenticated", org: { id: "org-1", name: "Acme" } }
		})
		const cancel = vi.fn(() => ({}))
		const settledCredential = {
			credential: { access: "castai_v1_sso-token" } as OAuthCredentials,
			org: { id: "org-1", name: "Acme" },
		}
		const takeSettledCredential = vi.fn((_params: Record<string, unknown>, _orgId: string) => {
			if (lastSettle !== "authenticated") throw new Error("No authenticated SSO flow to consume")
			lastSettle = undefined
			return settledCredential
		})
		// Single cast at the injection seam: the object is typed against the
		// Pick the server actually consumes, so a new consumed method breaks the
		// type check instead of silently staying behind.
		const manager = { begin, beginForAuthenticate, awaitResult, selectOrg, cancel, takeSettledCredential } as Pick<
			SsoFlowManager,
			"begin" | "beginForAuthenticate" | "awaitResult" | "selectOrg" | "cancel" | "takeSettledCredential"
		>
		return {
			manager: manager as SsoFlowManager,
			begin,
			beginForAuthenticate,
			awaitResult,
			selectOrg,
			cancel,
			takeSettledCredential,
			settledCredential,
		}
	}

	describe("authenticate", () => {
		const tempAgentDir = "/tmp/kimchi-acp-test-agent-dir-auth"

		beforeEach(() => {
			try {
				rmSync(tempAgentDir, { recursive: true, force: true })
			} catch {}
			mkdirSync(tempAgentDir, { recursive: true })
			seedModelsJson(tempAgentDir)
			vi.mocked(authenticateViaBrowser).mockReset()
			vi.mocked(writeApiKey).mockReset()
			vi.mocked(updateModelsConfig).mockReset()
		})

		afterEach(() => {
			try {
				rmSync(tempAgentDir, { recursive: true, force: true })
			} catch {}
		})

		it("authenticates with kimchi-agent methodId: runs browser login and persists token", async () => {
			vi.mocked(authenticateViaBrowser).mockResolvedValue({ token: "castai_v1_test-token" })

			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			vi.stubEnv("KIMCHI_REGION", "us")
			vi.stubEnv("KIMCHI_WEB_APP_URL", undefined)
			onTestFinished(() => {
				vi.unstubAllEnvs()
			})
			const result = await testAgent.authenticate({ methodId: "kimchi-agent" })

			expect(result).toEqual({})
			expect(authenticateViaBrowser).toHaveBeenCalledOnce()
			// The callback page copy is per-context: ACP-initiated logins (Studio's
			// in-app flow) must not show the terminal `kimchi login` CLI wording.
			expect(authenticateViaBrowser).toHaveBeenCalledWith({
				webAppUrl: "https://app.kimchi.dev",
				successMessage: ACP_SUCCESS_MESSAGE,
				onOpenFailure: "fail",
			})
			expect(ACP_SUCCESS_MESSAGE).not.toContain("CLI")
			expect(writeApiKey).toHaveBeenCalledWith("castai_v1_test-token", undefined, { region: "us" })
			expect(updateModelsConfig).toHaveBeenCalledWith(join(tempAgentDir, "models.json"), "castai_v1_test-token")
		})

		it("authenticates against the EU region with kimchi-agent-eu and persists the region", async () => {
			vi.mocked(authenticateViaBrowser).mockResolvedValue({ token: "castai_v1_eu-token" })

			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const result = await testAgent.authenticate({ methodId: "kimchi-agent-eu" })

			expect(result).toEqual({})
			expect(authenticateViaBrowser).toHaveBeenCalledWith({
				webAppUrl: "https://app.eu.kimchi.dev",
				successMessage: ACP_SUCCESS_MESSAGE,
				onOpenFailure: "fail",
			})
			expect(writeApiKey).toHaveBeenCalledWith("castai_v1_eu-token", undefined, { region: "eu" })
			expect(updateModelsConfig).toHaveBeenCalledWith(join(tempAgentDir, "models.json"), "castai_v1_eu-token")
		})

		it("authenticates against the US region with kimchi-agent-us and persists the region", async () => {
			vi.mocked(authenticateViaBrowser).mockResolvedValue({ token: "castai_v1_us-token" })

			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await testAgent.authenticate({ methodId: "kimchi-agent-us" })

			expect(authenticateViaBrowser).toHaveBeenCalledWith({
				webAppUrl: "https://app.kimchi.dev",
				successMessage: ACP_SUCCESS_MESSAGE,
				onOpenFailure: "fail",
			})
			expect(writeApiKey).toHaveBeenCalledWith("castai_v1_us-token", undefined, { region: "us" })
		})

		it("authenticates against the self-hosted region and persists region + endpoints", async () => {
			vi.mocked(authenticateViaBrowser).mockResolvedValue({ token: "castai_v1_self-hosted-token" })

			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			// ACP clients have no interactive prompt and cannot run endpoint
			// discovery; the endpoints come from a previous login's stored values.
			const configDir = join(homedir(), ".config", "kimchi")
			const storedEndpoints = {
				api: "https://kimchi.example.com/api",
				console: "https://kimchi.example.com",
				llm: "https://kimchi.example.com/llm",
			}
			mkdirSync(configDir, { recursive: true })
			writeFileSync(
				join(configDir, "config.json"),
				JSON.stringify({ region: "self-hosted", selfHostedEndpoints: storedEndpoints }),
			)
			onTestFinished(() => {
				rmSync(join(configDir, "config.json"), { force: true })
			})

			const result = await testAgent.authenticate({ methodId: "kimchi-agent-self-hosted" })

			expect(result).toEqual({})
			expect(authenticateViaBrowser).toHaveBeenCalledWith({
				webAppUrl: "https://kimchi.example.com",
				successMessage: ACP_SUCCESS_MESSAGE,
				onOpenFailure: "fail",
			})
			// The resolved endpoints are persisted next to the region so later
			// launches resolve without the login that discovered them.
			expect(writeApiKey).toHaveBeenCalledWith("castai_v1_self-hosted-token", undefined, {
				region: "self-hosted",
				selfHostedEndpoints: storedEndpoints,
			})
		})

		it("fails fast when kimchi-agent-self-hosted has no endpoints configured", async () => {
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			// The isolated test home stores no selfHostedEndpoints, so nothing resolves.
			await expect(testAgent.authenticate({ methodId: "kimchi-agent-self-hosted" })).rejects.toThrow(
				/self-hosted.*console URL is configured/s,
			)
			expect(authenticateViaBrowser).not.toHaveBeenCalled()
			expect(writeApiKey).not.toHaveBeenCalled()
		})

		it("throws invalidParams for unknown methodId", async () => {
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await expect(testAgent.authenticate({ methodId: "unknown" })).rejects.toThrow(/unknown auth method/)
			expect(authenticateViaBrowser).not.toHaveBeenCalled()
		})

		it("resolves stored discovery endpoints for self-hosted and persists them", async () => {
			vi.mocked(authenticateViaBrowser).mockResolvedValue({ token: "castai_v1_self-hosted-token" })

			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			// A previous TUI / CLI login stored the console URL and its discovery
			// endpoints; ACP cannot run discovery itself, so it resolves both from
			// the stored configuration.
			const configDir = join(homedir(), ".config", "kimchi")
			const storedEndpoints = {
				api: "https://kimchi.example.com",
				console: "https://kimchi.example.com",
				llm: "https://llm.example.com",
			}
			mkdirSync(configDir, { recursive: true })
			writeFileSync(
				join(configDir, "config.json"),
				JSON.stringify({
					region: "self-hosted",
					selfHostedEndpoints: storedEndpoints,
				}),
			)
			onTestFinished(() => {
				rmSync(join(configDir, "config.json"), { force: true })
			})

			const result = await testAgent.authenticate({ methodId: "kimchi-agent-self-hosted" })

			expect(result).toEqual({})
			// The browser handoff targets the discovered console origin.
			expect(authenticateViaBrowser).toHaveBeenCalledWith({
				webAppUrl: "https://kimchi.example.com",
				successMessage: ACP_SUCCESS_MESSAGE,
				onOpenFailure: "fail",
			})
			// The resolved endpoints ride along with the key so later launches
			// resolve without the login that discovered them.
			expect(writeApiKey).toHaveBeenCalledWith("castai_v1_self-hosted-token", undefined, {
				region: "self-hosted",
				selfHostedEndpoints: storedEndpoints,
			})
		})

		it("throws invalidParams for an unknown region suffix", async () => {
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await expect(testAgent.authenticate({ methodId: "kimchi-agent-moon" })).rejects.toThrow(/unknown auth method/)
			expect(authenticateViaBrowser).not.toHaveBeenCalled()
		})

		it.each([
			{ flow: "API key", methodId: "kimchi-agent" },
			{ flow: "SSO", methodId: "kimchi-sso-us" },
		])("preserves a repeated $flow credential's rejection through a cached model refresh", async ({ methodId }) => {
			vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
			vi.stubEnv("KIMCHI_REGION", "us")
			vi.stubEnv("KIMCHI_CODING_AGENT_DIR", tempAgentDir)
			resetCredentialStalenessForTests()
			onTestFinished(() => {
				resetCredentialStalenessForTests()
				vi.unstubAllEnvs()
			})
			const token = methodId === "kimchi-agent" ? "castai_v1_test-token" : "castai_v1_sso-token"
			markCredentialStale(token, "kimchi-dev")
			vi.mocked(authenticateViaBrowser).mockResolvedValue({ token: "castai_v1_test-token" })
			// A transient refresh failure with cached models neither authenticates
			// the repeated credential nor records another rejection for it.
			vi.mocked(updateModelsConfig).mockResolvedValueOnce({ models: [] })
			const sso = makeFakeSsoManager()
			const testAgent = new KimchiAcpAgent(
				makeConn(),
				{
					extensionFactories: [],
					agentDir: tempAgentDir,
					sessionFactory: async () => asSession(fake),
				},
				methodId === "kimchi-sso-us" ? sso.manager : undefined,
			)

			await testAgent.authenticate({ methodId })

			expect(isCredentialStale(token, "kimchi-dev")).toBe(true)
			resetCredentialStalenessForTests()
			expect(isCredentialStale(token, "kimchi-dev")).toBe(true)
		})

		// ---- Cast AI SSO: the plain authenticate() path ----

		it("authenticates with kimchi-sso-us: drives the stepwise SSO flow with the region pin", async () => {
			vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
			onTestFinished(() => {
				vi.unstubAllEnvs()
			})
			const sso = makeFakeSsoManager()
			const testAgent = new KimchiAcpAgent(
				makeConn(),
				{
					extensionFactories: [],
					agentDir: tempAgentDir,
					sessionFactory: async () => asSession(fake),
				},
				sso.manager,
			)

			const result = await testAgent.authenticate({ methodId: "kimchi-sso-us" })

			expect(result).toEqual({})
			// Region pinned from the method id — never setPendingOAuthRegion.
			expect(sso.beginForAuthenticate).toHaveBeenCalledWith("us")
			expect(sso.awaitResult).toHaveBeenCalledWith({ requestId: "req-1" })
			expect(sso.takeSettledCredential).toHaveBeenCalledExactlyOnceWith({ requestId: "req-1" }, "org-1")
			expect(updateModelsConfig).toHaveBeenCalledWith(join(tempAgentDir, "models.json"), "castai_v1_sso-token", {
				allowCachedFallback: true,
				organizationId: "org-1",
			})
			// The web-app Agent Auth handoff is a different method — untouched.
			expect(authenticateViaBrowser).not.toHaveBeenCalled()
			expect(writeApiKey).not.toHaveBeenCalled()
		})

		it("fails fast with the sign-in link when no browser can be opened for SSO", async () => {
			vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "")
			onTestFinished(() => {
				vi.unstubAllEnvs()
			})
			vi.mocked(openUrlInBrowser).mockReset()
			vi.mocked(openUrlInBrowser).mockRejectedValueOnce(new Error("spawn xdg-open ENOENT"))
			const sso = makeFakeSsoManager()
			const testAgent = new KimchiAcpAgent(
				makeConn(),
				{
					extensionFactories: [],
					agentDir: tempAgentDir,
					sessionFactory: async () => asSession(fake),
				},
				sso.manager,
			)

			await expect(testAgent.authenticate({ methodId: "kimchi-sso-us" })).rejects.toThrow(
				"Could not open a browser for Cast AI sign-in. Open https://login.kimchi.dev/authorize?x=1 manually, then retry.",
			)
			expect(openUrlInBrowser).toHaveBeenCalledWith("https://login.kimchi.dev/authorize?x=1")
			expect(sso.cancel).toHaveBeenCalledWith({ requestId: "req-1" })
			expect(sso.awaitResult).not.toHaveBeenCalled()
		})

		it("preserves a rejected SSO bearer when model refresh falls back to cached models", async () => {
			vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
			vi.stubEnv("KIMCHI_CODING_AGENT_DIR", tempAgentDir)
			resetCredentialStalenessForTests()
			onTestFinished(() => {
				resetCredentialStalenessForTests()
				vi.unstubAllEnvs()
			})
			// A cached fallback resolves the refresh with models after recording
			// its 401; it is not authenticated success and must not clear the mark.
			vi.mocked(updateModelsConfig).mockImplementationOnce(async () => {
				markCredentialStale("castai_v1_sso-token", "kimchi-dev")
				return { models: [] }
			})
			const sso = makeFakeSsoManager()
			const testAgent = new KimchiAcpAgent(
				makeConn(),
				{
					extensionFactories: [],
					agentDir: tempAgentDir,
					sessionFactory: async () => asSession(fake),
				},
				sso.manager,
			)

			await testAgent.authenticate({ methodId: "kimchi-sso-us" })

			expect(isCredentialStale("castai_v1_sso-token", "kimchi-dev")).toBe(true)
			resetCredentialStalenessForTests()
			expect(isCredentialStale("castai_v1_sso-token", "kimchi-dev")).toBe(true)
		})

		it("clears an earlier invalid-grant rejection before a replacement SSO login uses cached models", async () => {
			vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
			vi.stubEnv("KIMCHI_CODING_AGENT_DIR", tempAgentDir)
			resetCredentialStalenessForTests()
			onTestFinished(() => {
				resetCredentialStalenessForTests()
				vi.unstubAllEnvs()
			})
			// An invalid grant cannot attribute the rejection to one bearer, so it
			// leaves an anonymous process-local mark that a new login must retire.
			markCredentialStale(undefined, "kimchi-dev")
			// A transient refresh error resolves through cached models without an
			// authenticated fetch or a new rejection for the replacement bearer.
			vi.mocked(updateModelsConfig).mockResolvedValueOnce({ models: [] })
			const sso = makeFakeSsoManager()
			const testAgent = new KimchiAcpAgent(
				makeConn(),
				{
					extensionFactories: [],
					agentDir: tempAgentDir,
					sessionFactory: async () => asSession(fake),
				},
				sso.manager,
			)

			await testAgent.authenticate({ methodId: "kimchi-sso-us" })

			expect(isCredentialStale("castai_v1_sso-token", "kimchi-dev")).toBe(false)
			resetCredentialStalenessForTests()
			expect(isCredentialStale("castai_v1_sso-token", "kimchi-dev")).toBe(false)
		})

		it("stores the replacement SSO bearer before a no-cache model refresh fails", async () => {
			vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
			vi.stubEnv("KIMCHI_CODING_AGENT_DIR", tempAgentDir)
			resetCredentialStalenessForTests()
			onTestFinished(() => {
				resetCredentialStalenessForTests()
				vi.mocked(syncOAuthCredentialToKimchiProviders).mockReset()
				vi.unstubAllEnvs()
			})
			const authPath = join(tempAgentDir, "auth.json")
			writeFileSync(
				authPath,
				JSON.stringify({
					"kimchi-dev": { type: "oauth", access: "old-rejected-token", refresh: "old-refresh-token" },
				}),
			)
			markCredentialStale("old-rejected-token", "kimchi-dev")
			const { syncOAuthCredentialToKimchiProviders: synchronizeOAuthCredential } =
				await vi.importActual<typeof import("../../pi-auth.js")>("../../pi-auth.js")
			vi.mocked(syncOAuthCredentialToKimchiProviders).mockImplementation(synchronizeOAuthCredential)
			vi.mocked(updateModelsConfig).mockRejectedValueOnce(new Error("network down"))
			const sso = makeFakeSsoManager()
			const testAgent = new KimchiAcpAgent(
				makeConn(),
				{
					extensionFactories: [],
					agentDir: tempAgentDir,
					sessionFactory: async () => asSession(fake),
				},
				sso.manager,
			)

			await expect(testAgent.authenticate({ methodId: "kimchi-sso-us" })).rejects.toThrow("network down")

			const stored = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, { access?: string }>
			expect(stored["kimchi-dev"]?.access).toBe(sso.settledCredential.credential.access)
			resetCredentialStalenessForTests()
			expect(isCredentialStale(sso.settledCredential.credential.access, "kimchi-dev")).toBe(false)
		})

		it("authenticates with the plain kimchi-sso method against the configured region", async () => {
			vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
			vi.stubEnv("KIMCHI_REGION", "eu")
			onTestFinished(() => {
				vi.unstubAllEnvs()
			})
			const sso = makeFakeSsoManager()
			const testAgent = new KimchiAcpAgent(
				makeConn(),
				{
					extensionFactories: [],
					agentDir: tempAgentDir,
					sessionFactory: async () => asSession(fake),
				},
				sso.manager,
			)

			await testAgent.authenticate({ methodId: "kimchi-sso" })

			expect(sso.begin).toHaveBeenCalledWith({ region: "eu" })
		})

		// The Cast AI login page does not scope the session to one org, so the
		// manager parks multi-org flows as org_selection_required. This path has
		// no interactive picker: it tears the parked flow down and surfaces an
		// actionable error pointing at a surface that can pick (Studio).
		it("cancels a parked multi-org flow and fails with an actionable error", async () => {
			vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
			onTestFinished(() => {
				vi.unstubAllEnvs()
			})
			const sso = makeFakeSsoManager({
				awaitResult: {
					status: "org_selection_required",
					organizations: [
						{ id: "org-123", name: "Acme" },
						{ id: "org-456", name: "Acme Staging" },
					],
				},
			})
			const testAgent = new KimchiAcpAgent(
				makeConn(),
				{
					extensionFactories: [],
					agentDir: tempAgentDir,
					sessionFactory: async () => asSession(fake),
				},
				sso.manager,
			)

			// Typed machine code preserved: contract §3 says clients branch on
			// data.code, never message text — a parked multi-org flow must fail
			// as an SSO_IDP_ERROR JSON-RPC error, not a generic internal error.
			const error = await testAgent.authenticate({ methodId: "kimchi-sso-us" }).then(
				() => {
					throw new Error("expected rejection")
				},
				(e: unknown) => e,
			)
			expect(error).toBeInstanceOf(RequestError)
			expect((error as RequestError).code).toBe(-32000)
			expect((error as RequestError).data).toMatchObject({ code: "SSO_IDP_ERROR" })

			expect((error as Error).message).toContain("2 organizations")
			expect((error as Error).message).toContain("choose an organization")
			// The parked flow is torn down so a retry starts clean.
			expect(sso.cancel).toHaveBeenCalledWith({ requestId: "req-1" })
			// Nothing was persisted — no org was chosen.
			expect(sso.takeSettledCredential).not.toHaveBeenCalled()
			expect(updateModelsConfig).not.toHaveBeenCalled()
		})

		it("dispatches the _kimchi.dev/sso_* ext methods to the shared manager", async () => {
			const sso = makeFakeSsoManager()
			const testAgent = new KimchiAcpAgent(
				makeConn(),
				{
					extensionFactories: [],
					agentDir: tempAgentDir,
					sessionFactory: async () => asSession(fake),
				},
				sso.manager,
			)

			await testAgent.extMethod(AVAILABLE_EXT_METHODS.sso_begin, { region: "eu" })
			await testAgent.extMethod(AVAILABLE_EXT_METHODS.sso_await, { requestId: "req-1" })
			await testAgent.extMethod(AVAILABLE_EXT_METHODS.sso_select_org, { requestId: "req-1", orgId: "org-1" })
			await testAgent.extMethod(AVAILABLE_EXT_METHODS.sso_cancel, { requestId: "req-1" })

			expect(sso.begin).toHaveBeenCalledWith({ region: "eu" })
			expect(sso.awaitResult).toHaveBeenCalledWith({ requestId: "req-1" })
			expect(sso.selectOrg).toHaveBeenCalledWith({ requestId: "req-1", orgId: "org-1" })
			expect(sso.cancel).toHaveBeenCalledWith({ requestId: "req-1" })
		})

		it("throws when browser auth returns no token", async () => {
			vi.mocked(authenticateViaBrowser).mockResolvedValue({ token: "" })
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await expect(testAgent.authenticate({ methodId: "kimchi-agent" })).rejects.toThrow(/did not return a token/)
			expect(writeApiKey).not.toHaveBeenCalled()
		})

		it("wraps browser auth errors as RequestError.internalError", async () => {
			vi.mocked(authenticateViaBrowser).mockRejectedValue(new Error("User cancelled"))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await expect(testAgent.authenticate({ methodId: "kimchi-agent" })).rejects.toThrow(
				/Browser authentication failed/,
			)
			expect(writeApiKey).not.toHaveBeenCalled()
		})

		it("fails fast when no browser can be opened for the Kimchi-account sign-in", async () => {
			vi.mocked(authenticateViaBrowser).mockRejectedValue(new BrowserOpenError())
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await expect(testAgent.authenticate({ methodId: "kimchi-agent" })).rejects.toThrow(
				"Could not open a browser for Kimchi sign-in. Run `kimchi login` in a terminal on the machine where Kimchi runs, then retry.",
			)
			expect(writeApiKey).not.toHaveBeenCalled()
		})

		// The respawn workaround (Studio ADR-0042): authenticate() must leave this
		// process usable, not just the next one.
		it("syncs the token into auth.json so freshly created runtimes see it without a respawn", async () => {
			vi.mocked(authenticateViaBrowser).mockResolvedValue({ token: "castai_v1_test-token" })
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await testAgent.authenticate({ methodId: "kimchi-agent" })

			const auth = JSON.parse(readFileSync(join(tempAgentDir, "auth.json"), "utf-8")) as Record<
				string,
				{ type: string; key: string }
			>
			expect(auth["kimchi-dev"]).toEqual({ type: "api_key", key: "castai_v1_test-token" })
		})

		it("refreshes open sessions' credential snapshots so a re-login works without a respawn", async () => {
			vi.mocked(authenticateViaBrowser).mockResolvedValue({ token: "castai_v1_test-token" })
			const openFake = new FakeAgentSession("session-auth-refresh")
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(openFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			// Credentials disappeared server-side since session creation.
			openFake.authConfigured = false
			const refreshSpy = vi.spyOn(openFake.modelRuntime, "refresh")

			await testAgent.authenticate({ methodId: "kimchi-agent" })

			expect(refreshSpy).toHaveBeenCalledWith({ allowNetwork: false })
			expect(openFake.authConfigured).toBe(true)
		})

		it("still succeeds when an open session's runtime refresh fails", async () => {
			vi.mocked(authenticateViaBrowser).mockResolvedValue({ token: "castai_v1_test-token" })
			const openFake = new FakeAgentSession("session-auth-refresh-fail")
			openFake.modelRuntime.refresh = () => Promise.reject(new Error("stale provider cache"))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(openFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			const result = await testAgent.authenticate({ methodId: "kimchi-agent" })

			expect(result).toEqual({})
		})
	})

	// Chunk 5 (CASA 2.2.1): the credential-mutation gate and session epoch.
	// These tests pin the FIFO/lifecycle behavior WITHOUT the Chunk 6 logout
	// sweep — races use browser login / settled-SSO login as the competing
	// credential mutation, and every wait is a caller-controlled deferred
	// promise (never a sleep).
	describe("credential gate and session epoch", () => {
		const tempAgentDir = "/tmp/kimchi-acp-test-agent-dir-gate"

		/** Deterministic deferred: resolution is always driven by the test, so
		 * ordering assertions can never pass on timing luck. */
		function makeDeferred<T>() {
			let resolve!: (value: T | PromiseLike<T>) => void
			let reject!: (reason?: unknown) => void
			const promise = new Promise<T>((res, rej) => {
				resolve = res
				reject = rej
			})
			return { promise, resolve, reject }
		}

		/** Macrotask flush: lets a started prompt/new/load reach its next await
		 * (turn creation, gate queue) without relying on elapsed time. */
		const flushTasks = async () => {
			await new Promise((r) => setTimeout(r, 0))
			await new Promise((r) => setTimeout(r, 0))
		}

		/** The error every stale-epoch path must surface: auth-required
		 * (-32000) through the existing typed channel, never a raw throw. */
		async function expectAuthRequiredRejection(promise: Promise<unknown>): Promise<unknown> {
			return await promise.then(
				() => {
					throw new Error("expected an auth-required rejection")
				},
				(e) => e,
			)
		}

		beforeEach(() => {
			try {
				rmSync(tempAgentDir, { recursive: true, force: true })
			} catch {}
			mkdirSync(tempAgentDir, { recursive: true })
			seedModelsJson(tempAgentDir)
			vi.mocked(authenticateViaBrowser).mockReset()
			vi.mocked(writeApiKey).mockReset()
			vi.mocked(updateModelsConfig).mockReset()
			vi.mocked(syncOAuthCredentialToKimchiProviders).mockReset()
			// mockClear only: the module mock's default is the REAL preparation,
			// which non-Kimchi-provider prompts never call anyway.
			vi.mocked(prepareActivePromptKimchiCredential).mockClear()
			resetCredentialStalenessForTests()
		})

		afterEach(() => {
			resetCredentialStalenessForTests()
			try {
				rmSync(tempAgentDir, { recursive: true, force: true })
			} catch {}
		})

		/** Browser-login fixture: region pinned, token configurable. */
		function stubBrowserLogin(token = "castai_v1_gate-token") {
			vi.stubEnv("KIMCHI_REGION", "us")
			vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
			onTestFinished(() => {
				vi.unstubAllEnvs()
			})
			vi.mocked(authenticateViaBrowser).mockResolvedValue({ token })
			return token
		}

		// Upstream's policy admission rejects a second sign-in while one is in
		// flight, so the FIFO pair is login → logout: logout is the supported
		// competing mutation that queues on the credential gate.
		it("serializes the browser-login and logout durable tails FIFO", async () => {
			const browserToken = stubBrowserLogin("castai_v1_browser-token")
			const order: string[] = []
			// The browser tail parks inside the gate on its model refresh; the
			// logout tail parks behind it on the same credential gate.
			const browserModelsGate = makeDeferred<void>()
			vi.mocked(updateModelsConfig).mockImplementation(async (_modelsPath: string, token: string) => {
				order.push(`models:${token}`)
				if (token === browserToken) await browserModelsGate.promise
				return { models: [] }
			})
			// The config-key clear is the first durable logout step inside the gate.
			vi.mocked(clearApiKey).mockImplementationOnce(() => {
				order.push("logout:clear-config")
			})
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			// First mutation: browser login, blocked mid-tail inside the gate.
			const browserLogin = testAgent.authenticate({ methodId: "kimchi-agent" })
			await waitFor(() => order.includes(`models:${browserToken}`))

			// Competing mutation: logout. It must not revoke or clear credentials
			// while the login tail still holds the gate.
			const logout = testAgent.unstable_logout({})
			await flushTasks()
			expect(order).not.toContain("logout:clear-config")

			// Releasing the first tail lets the logout run — strictly after.
			browserModelsGate.resolve()
			await expect(browserLogin).resolves.toEqual({})
			await expect(logout).resolves.toEqual({})
			expect(order.indexOf(`models:${browserToken}`)).toBeLessThan(order.indexOf("logout:clear-config"))
		})

		it("rejects an overlapping browser authentication while a sign-in commit is in flight", async () => {
			const firstToken = stubBrowserLogin("castai_v1_first-token")
			const order: string[] = []
			const browserModelsGate = makeDeferred<void>()
			vi.mocked(updateModelsConfig).mockImplementation(async (_modelsPath: string, token: string) => {
				order.push(`models:${token}`)
				if (token === firstToken) await browserModelsGate.promise
				return { models: [] }
			})
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			// First mutation: browser login, blocked mid-tail inside its commit.
			const browserLogin = testAgent.authenticate({ methodId: "kimchi-agent" })
			await waitFor(() => order.includes(`models:${firstToken}`))

			// A second browser authentication finishes its browser wait (outside
			// the wrappers) but is rejected by the busy policy admission instead of
			// queueing a second durable tail behind the in-flight sign-in.
			stubBrowserLogin("castai_v1_second-token")
			await expect(testAgent.authenticate({ methodId: "kimchi-agent" })).rejects.toThrow(/Wait for current work/)
			expect(vi.mocked(writeApiKey)).not.toHaveBeenCalledWith("castai_v1_second-token")

			// The in-flight login is unaffected and completes.
			browserModelsGate.resolve()
			await expect(browserLogin).resolves.toEqual({})
		})

		// Regression for the nested admission/gate composition: a busy admission
		// must reject a settled SSO login WITHOUT consuming its request or
		// credential, and the same pending request/org must settle after release.
		it("keeps a settled SSO credential unconsumed while admission is busy, then consumes it on retry", async () => {
			// Park a session load inside policy admission: `opening` rejects any
			// concurrent sign-in commit, including the SSO settle tail.
			const sso = makeFakeSsoManager()
			const loadedFake = new FakeAgentSession("session-sso-busy")
			const loaderGate = makeDeferred<AgentSession>()
			const testAgent = new KimchiAcpAgent(
				makeConn(),
				{
					extensionFactories: [],
					agentDir: tempAgentDir,
					sessionFactory: async () => asSession(new FakeAgentSession("unused")),
					sessionLoader: async () => {
						await loaderGate.promise
						return asSession(loadedFake)
					},
				},
				sso.manager,
			)
			// The fake-browser seam keeps the SSO authenticate path from opening a
			// real browser; its sso_begin/sso_await legs run outside the wrappers.
			vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
			onTestFinished(() => {
				vi.unstubAllEnvs()
			})

			const loaded = testAgent.loadSession({ sessionId: "session-sso-busy", cwd: "/tmp", mcpServers: [] })
			await flushTasks()

			// The authenticated SSO settle hits the busy admission and rejects —
			// the request and its credential must survive unconsumed, with no
			// durable writes on the rejected path.
			await expect(testAgent.authenticate({ methodId: "kimchi-sso-us" })).rejects.toThrow(/Wait for current work/)
			expect(sso.takeSettledCredential).not.toHaveBeenCalled()
			expect(vi.mocked(syncOAuthCredentialToKimchiProviders)).not.toHaveBeenCalled()

			// After the parked load releases, the same pending request/org settles:
			// the credential is consumed exactly once and persisted org-scoped.
			loaderGate.resolve(asSession(loadedFake))
			await expect(loaded).resolves.toMatchObject({ configOptions: expect.anything() })
			await expect(testAgent.authenticate({ methodId: "kimchi-sso-us" })).resolves.toEqual({})
			expect(sso.takeSettledCredential).toHaveBeenCalledTimes(1)
			expect(sso.takeSettledCredential).toHaveBeenCalledWith({ requestId: "req-1" }, "org-1")
			expect(vi.mocked(syncOAuthCredentialToKimchiProviders)).toHaveBeenCalledWith(
				expect.any(String),
				expect.any(String),
				expect.objectContaining({ access: "castai_v1_sso-token", orgId: "org-1", orgName: "Acme" }),
			)
		})

		it("recovers from a failed gated mutation: the next login is not wedged", async () => {
			stubBrowserLogin("castai_v1_first-token")
			// The first login's durable tail dies inside the gate.
			vi.mocked(updateModelsConfig).mockRejectedValueOnce(new Error("network down"))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await expect(testAgent.authenticate({ methodId: "kimchi-agent" })).rejects.toThrow("network down")

			// The tail absorbed the failure, so a second login runs to completion.
			stubBrowserLogin("castai_v1_second-token")
			await expect(testAgent.authenticate({ methodId: "kimchi-agent" })).resolves.toEqual({})
		})

		it("rejects session/new through auth-required and disposes the orphan when a logout completes during creation", async () => {
			const createdFake = new FakeAgentSession("session-new-race")
			// The created runtime still carries its pre-logout Kimchi overlay …
			createdFake.providerIds = ["kimchi-dev"]
			// … but the logout already cleared every durable credential: the
			// no-network refresh re-reads the emptied stores instead of
			// resurrecting the pre-logout auth (which the default fake refresh
			// would model as a fresh credential).
			createdFake.modelRuntime.refresh = async () => {
				createdFake.authConfigured = false
			}
			const refreshSpy = vi.spyOn(createdFake.modelRuntime, "refresh")
			const factoryGate = makeDeferred<AgentSession>()
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => {
					await factoryGate.promise
					return asSession(createdFake)
				},
			})

			const created = testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			// A credential mutation completes while the factory is parked: the
			// factory's runtime captured pre-mutation auth. Logout is the mutation
			// here — upstream's policy admission would reject a concurrent login
			// while the session open is in flight.
			await testAgent.unstable_logout({})
			factoryGate.resolve(asSession(createdFake))

			const err = await expectAuthRequiredRejection(created)
			expect(err).toMatchObject({ code: -32000 })
			expect((err as Error).message).toMatch(/credentials changed/)
			// The never-registered session was disposed, not leaked.
			expect(createdFake.disposed).toBe(true)
			// The pre-logout overlay was detached and the runtime refreshed
			// exactly once without network BEFORE the rejection: the orphan never
			// keeps its old credential in place.
			expect(createdFake.removedRuntimeApiKeys).toEqual(["kimchi-dev"])
			expect(refreshSpy).toHaveBeenCalledTimes(1)
			expect(refreshSpy).toHaveBeenCalledWith({ allowNetwork: false })
		})

		it("keeps session/load presence-only after a logout race with no durable auth: loads, but never submits", async () => {
			const loadedFake = new FakeAgentSession("session-load-race")
			loadedFake.providerIds = ["kimchi-dev"]
			// Post-logout durable state: no configured auth remains, and the
			// no-network refresh re-reads the emptied stores — a refresh alone
			// must never authenticate a logged-out session.
			loadedFake.modelRuntime.refresh = async () => {
				loadedFake.authConfigured = false
			}
			const refreshSpy = vi.spyOn(loadedFake.modelRuntime, "refresh")
			const loaderGate = makeDeferred<AgentSession>()
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(new FakeAgentSession("unused")),
				sessionLoader: async () => {
					await loaderGate.promise
					return asSession(loadedFake)
				},
			})

			const loaded = testAgent.loadSession({ sessionId: "session-load-race", cwd: "/tmp", mcpServers: [] })
			// Logout completes while the loader is parked: the loaded runtime's
			// auth snapshot is pre-mutation. Logout is the mutation here — upstream's
			// policy admission would reject a concurrent login while the load open
			// is in flight.
			await testAgent.unstable_logout({})
			loaderGate.resolve(asSession(loadedFake))

			// Presence-only: the load itself still succeeds.
			const res = await loaded
			expect(res.configOptions).toBeDefined()
			// …the pre-logout overlay was detached and the stale snapshot refreshed
			// WITHOUT network before exposure…
			expect(loadedFake.removedRuntimeApiKeys).toEqual(["kimchi-dev"])
			expect(refreshSpy).toHaveBeenCalledWith({ allowNetwork: false })

			// …but the refresh found no durable auth, so the session stays stamped
			// stale and a prompt never submits with the pre-logout credential.
			const err = await expectAuthRequiredRejection(
				testAgent.prompt({ sessionId: "session-load-race", prompt: [{ type: "text", text: "hello" }] }),
			)
			expect(err).toMatchObject({ code: -32000 })
			expect((err as Error).message).toMatch(/credentials changed/)
			expect(loadedFake.promptCalls).toEqual([])
		})

		it("keeps session/load presence-only when the post-race refresh fails: loads, but never submits", async () => {
			const loadedFake = new FakeAgentSession("session-load-race-stale")
			loadedFake.modelRuntime.refresh = () => Promise.reject(new Error("stale provider cache"))
			const refreshSpy = vi.spyOn(loadedFake.modelRuntime, "refresh")
			const loaderGate = makeDeferred<AgentSession>()
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(new FakeAgentSession("unused")),
				sessionLoader: async () => {
					await loaderGate.promise
					return asSession(loadedFake)
				},
			})

			const loaded = testAgent.loadSession({ sessionId: "session-load-race-stale", cwd: "/tmp", mcpServers: [] })
			await testAgent.unstable_logout({})
			loaderGate.resolve(asSession(loadedFake))

			// The load resolves — presence-only contract — but the session is
			// stamped stale, so it can never use the pre-mutation credential.
			const res = await loaded
			expect(res.configOptions).toBeDefined()
			expect(refreshSpy).toHaveBeenCalledWith({ allowNetwork: false })

			const err = await expectAuthRequiredRejection(
				testAgent.prompt({ sessionId: "session-load-race-stale", prompt: [{ type: "text", text: "hello" }] }),
			)
			expect(err).toMatchObject({ code: -32000 })
			expect((err as Error).message).toMatch(/credentials changed/)
			expect(loadedFake.promptCalls).toEqual([])
		})

		/** Mock one durable active-prompt rotation: writes the replacement
		 * credential and reports the mutation, like the real preparation's
		 * persisted replacement path. */
		function stubDurableRotation() {
			vi.mocked(prepareActivePromptKimchiCredential).mockImplementationOnce(
				async (_paths, _installOAuth, _activeProviderId, _owner, hooks) => {
					writeFileSync(
						join(tempAgentDir, "auth.json"),
						JSON.stringify({
							"kimchi-dev": {
								type: "oauth",
								access: "replacement-access",
								refresh: "rotated-refresh",
								expires: Date.now() + 3_600_000,
							},
						}),
					)
					hooks?.onDurableCredentialMutation?.()
					return "ready"
				},
			)
		}

		/** Mock the next active-prompt preparation as a no-op cache hit: resolves
		 * ready with no durable write, so a follow-up prompt submits without
		 * another credential mutation. */
		function stubNoopPreparation() {
			vi.mocked(prepareActivePromptKimchiCredential).mockImplementationOnce(async () => "ready")
		}

		it("accepts a new Kimchi session whose factory window straddled a durable rotation and submits its next prompt", async () => {
			const kimchiModel: FakeModel = {
				provider: "kimchi-dev",
				id: "kimchi-model",
				name: "Kimchi Model",
				input: ["text"],
				contextWindow: 200_000,
			} as const
			const rotatingFake = new FakeAgentSession("session-rotate-factory-source")
			rotatingFake.model = kimchiModel
			const createdFake = new FakeAgentSession("session-rotate-factory-new")
			createdFake.model = kimchiModel
			createdFake.providerIds = ["kimchi-dev"]
			const refreshSpy = vi.spyOn(createdFake.modelRuntime, "refresh")
			const factoryGate = makeDeferred<AgentSession>()
			let next = 0
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => {
					if (next++ === 0) return asSession(rotatingFake)
					await factoryGate.promise
					return asSession(createdFake)
				},
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			// The new session's factory is parked across the rotation below.
			const created = testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			await flushTasks()

			// A durable active-prompt rotation completes while the factory is
			// parked: the epoch advances past the new session's captured stamp.
			stubDurableRotation()
			await expect(
				testAgent.prompt({
					sessionId: "session-rotate-factory-source",
					prompt: [{ type: "text", text: "hello" }],
				}),
			).resolves.toEqual({ stopReason: "end_turn" })

			factoryGate.resolve(asSession(createdFake))
			// The session is accepted, not rejected as stale …
			const res = await created
			expect(res.configOptions).toBeDefined()
			// …its pre-rotation overlay was detached and the runtime refreshed
			// exactly once without network inside the registration gate.
			expect(createdFake.removedRuntimeApiKeys).toEqual(["kimchi-dev"])
			expect(refreshSpy).toHaveBeenCalledTimes(1)
			expect(refreshSpy).toHaveBeenCalledWith({ allowNetwork: false })

			// The recovered session submits with the post-rotation snapshot.
			stubNoopPreparation()
			await expect(
				testAgent.prompt({
					sessionId: "session-rotate-factory-new",
					prompt: [{ type: "text", text: "hello" }],
				}),
			).resolves.toEqual({ stopReason: "end_turn" })
			expect(createdFake.promptCalls).toHaveLength(1)
		})

		it("accepts a new non-Kimchi session whose bind window straddled a durable rotation and submits its next prompt", async () => {
			const rotatingFake = new FakeAgentSession("session-rotate-bind-source")
			rotatingFake.model = {
				provider: "kimchi-dev",
				id: "kimchi-model",
				name: "Kimchi Model",
				input: ["text"],
				contextWindow: 200_000,
			}
			const createdFake = new FakeAgentSession("session-rotate-bind-new") // default non-Kimchi "test" model
			const refreshSpy = vi.spyOn(createdFake.modelRuntime, "refresh")
			const bindGate = makeDeferred<void>()
			createdFake.bindExtensionsImpl = async () => {
				await bindGate.promise
			}
			let next = 0
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(next++ === 0 ? rotatingFake : createdFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			// The new session's extension bind is parked across the rotation below.
			const created = testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			await flushTasks()

			stubDurableRotation()
			await expect(
				testAgent.prompt({
					sessionId: "session-rotate-bind-source",
					prompt: [{ type: "text", text: "hello" }],
				}),
			).resolves.toEqual({ stopReason: "end_turn" })

			bindGate.resolve()
			const res = await created
			expect(res.configOptions).toBeDefined()
			// Non-Kimchi provider: nothing to detach, but the runtime was still
			// reconciled — refreshed exactly once without network.
			expect(createdFake.removedRuntimeApiKeys).toEqual([])
			expect(refreshSpy).toHaveBeenCalledTimes(1)
			expect(refreshSpy).toHaveBeenCalledWith({ allowNetwork: false })

			// Non-Kimchi prompts need no gated preparation: the recovered session
			// submits on its refreshed snapshot.
			await expect(
				testAgent.prompt({
					sessionId: "session-rotate-bind-new",
					prompt: [{ type: "text", text: "hello" }],
				}),
			).resolves.toEqual({ stopReason: "end_turn" })
			expect(createdFake.promptCalls).toHaveLength(1)
		})

		it("recovers a session load whose loader window straddled a durable rotation and submits its next prompt", async () => {
			const rotatingFake = new FakeAgentSession("session-rotate-load-source")
			rotatingFake.model = {
				provider: "kimchi-dev",
				id: "kimchi-model",
				name: "Kimchi Model",
				input: ["text"],
				contextWindow: 200_000,
			}
			const loadedFake = new FakeAgentSession("session-rotate-load-new")
			loadedFake.model = rotatingFake.model
			loadedFake.providerIds = ["kimchi-dev"]
			const refreshSpy = vi.spyOn(loadedFake.modelRuntime, "refresh")
			const loaderGate = makeDeferred<AgentSession>()
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(rotatingFake),
				sessionLoader: async () => {
					await loaderGate.promise
					return asSession(loadedFake)
				},
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			// The load's loader is parked across the rotation below.
			const loaded = testAgent.loadSession({
				sessionId: "session-rotate-load-new",
				cwd: "/tmp",
				mcpServers: [],
			})
			await flushTasks()

			stubDurableRotation()
			await expect(
				testAgent.prompt({
					sessionId: "session-rotate-load-source",
					prompt: [{ type: "text", text: "hello" }],
				}),
			).resolves.toEqual({ stopReason: "end_turn" })

			loaderGate.resolve(asSession(loadedFake))
			const res = await loaded
			expect(res.configOptions).toBeDefined()
			expect(loadedFake.removedRuntimeApiKeys).toEqual(["kimchi-dev"])
			expect(refreshSpy).toHaveBeenCalledTimes(1)
			expect(refreshSpy).toHaveBeenCalledWith({ allowNetwork: false })

			stubNoopPreparation()
			await expect(
				testAgent.prompt({
					sessionId: "session-rotate-load-new",
					prompt: [{ type: "text", text: "hello" }],
				}),
			).resolves.toEqual({ stopReason: "end_turn" })
			expect(loadedFake.promptCalls).toHaveLength(1)
		})

		it("disposes the orphan new session when the recovery's overlay removal fails", async () => {
			const createdFake = new FakeAgentSession("session-new-recovery-fail")
			createdFake.providerIds = ["kimchi-dev"]
			createdFake.removeRuntimeApiKeyImpl = async () => {
				throw new Error("overlay removal failed")
			}
			const refreshSpy = vi.spyOn(createdFake.modelRuntime, "refresh")
			const factoryGate = makeDeferred<AgentSession>()
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => {
					await factoryGate.promise
					return asSession(createdFake)
				},
			})

			const created = testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			await testAgent.unstable_logout({})
			factoryGate.resolve(asSession(createdFake))

			// The failed removal leaves the runtime unusable: the new session
			// rejects through the auth-required path and the orphan is disposed.
			const err = await expectAuthRequiredRejection(created)
			expect(err).toMatchObject({ code: -32000 })
			expect((err as Error).message).toMatch(/credentials changed/)
			expect(createdFake.disposed).toBe(true)
			// The refresh never ran — the rejection happened at the removal.
			expect(refreshSpy).not.toHaveBeenCalled()
		})

		it("keeps a failed-recovery load presence-only: loads, but never submits", async () => {
			const loadedFake = new FakeAgentSession("session-load-recovery-fail")
			loadedFake.providerIds = ["kimchi-dev"]
			loadedFake.removeRuntimeApiKeyImpl = async () => {
				throw new Error("overlay removal failed")
			}
			const refreshSpy = vi.spyOn(loadedFake.modelRuntime, "refresh")
			const loaderGate = makeDeferred<AgentSession>()
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(new FakeAgentSession("unused")),
				sessionLoader: async () => {
					await loaderGate.promise
					return asSession(loadedFake)
				},
			})

			const loaded = testAgent.loadSession({ sessionId: "session-load-recovery-fail", cwd: "/tmp", mcpServers: [] })
			await testAgent.unstable_logout({})
			loaderGate.resolve(asSession(loadedFake))

			// Presence-only contract: the load resolves …
			const res = await loaded
			expect(res.configOptions).toBeDefined()
			// …but the removal failed, so the record keeps its captured (stale)
			// stamp and no refresh ever ran.
			expect(refreshSpy).not.toHaveBeenCalled()
			const err = await expectAuthRequiredRejection(
				testAgent.prompt({ sessionId: "session-load-recovery-fail", prompt: [{ type: "text", text: "hello" }] }),
			)
			expect(err).toMatchObject({ code: -32000 })
			expect((err as Error).message).toMatch(/credentials changed/)
			expect(loadedFake.promptCalls).toEqual([])
		})

		it("performs no detach or refresh for new/load when no credential mutation intervened", async () => {
			const createdFake = new FakeAgentSession("session-new-noop")
			createdFake.providerIds = ["kimchi-dev"]
			const loadedFake = new FakeAgentSession("session-load-noop")
			loadedFake.providerIds = ["kimchi-dev"]
			const createdRefreshSpy = vi.spyOn(createdFake.modelRuntime, "refresh")
			const loadedRefreshSpy = vi.spyOn(loadedFake.modelRuntime, "refresh")
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(createdFake),
				sessionLoader: async () => asSession(loadedFake),
			})

			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			await testAgent.loadSession({ sessionId: "session-load-noop", cwd: "/tmp", mcpServers: [] })

			// No mutation straddled either window: the fast path touched no
			// runtime — no overlay detach, no refresh.
			expect(createdFake.removedRuntimeApiKeys).toEqual([])
			expect(loadedFake.removedRuntimeApiKeys).toEqual([])
			expect(createdRefreshSpy).not.toHaveBeenCalled()
			expect(loadedRefreshSpy).not.toHaveBeenCalled()
			// Both sessions still submit normally.
			await expect(
				testAgent.prompt({ sessionId: "session-new-noop", prompt: [{ type: "text", text: "hello" }] }),
			).resolves.toEqual({ stopReason: "end_turn" })
			await expect(
				testAgent.prompt({ sessionId: "session-load-noop", prompt: [{ type: "text", text: "hello" }] }),
			).resolves.toEqual({ stopReason: "end_turn" })
		})

		it("rejects a stale session's prompt without provider submission after a login its refresh missed", async () => {
			stubBrowserLogin()
			const staleFake = new FakeAgentSession("session-stale-prompt")
			staleFake.modelRuntime.refresh = () => Promise.reject(new Error("stale provider cache"))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(staleFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			// The login itself succeeds (returns {}), but this session's refresh
			// failed, so its epoch stamp stays behind the connection's.
			await expect(testAgent.authenticate({ methodId: "kimchi-agent" })).resolves.toEqual({})

			const err = await expectAuthRequiredRejection(
				testAgent.prompt({ sessionId: "session-stale-prompt", prompt: [{ type: "text", text: "hello" }] }),
			)
			expect(err).toMatchObject({ code: -32000 })
			expect((err as Error).message).toMatch(/credentials changed/)
			// No provider work was started with the pre-mutation snapshot.
			expect(staleFake.promptCalls).toEqual([])
		})

		it("stamps sessions whose refresh succeeded after a browser login (failed refresh stays stale)", async () => {
			stubBrowserLogin()
			const okFake = new FakeAgentSession("session-browser-stamped")
			const staleFake = new FakeAgentSession("session-browser-stale")
			staleFake.modelRuntime.refresh = () => Promise.reject(new Error("stale provider cache"))
			let next = 0
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(next++ === 0 ? okFake : staleFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			okFake.authConfigured = false
			const refreshSpy = vi.spyOn(okFake.modelRuntime, "refresh")

			await expect(testAgent.authenticate({ methodId: "kimchi-agent" })).resolves.toEqual({})
			expect(refreshSpy).toHaveBeenCalledWith({ allowNetwork: false })
			expect(okFake.authConfigured).toBe(true)

			// The refreshed session keeps working across the login…
			const okRes = await testAgent.prompt({
				sessionId: "session-browser-stamped",
				prompt: [{ type: "text", text: "hello" }],
			})
			expect(okRes).toEqual({ stopReason: "end_turn" })
			expect(okFake.promptCalls).toHaveLength(1)

			// …while the session whose refresh failed is stale, not falsely invalidated-alive.
			const err = await expectAuthRequiredRejection(
				testAgent.prompt({ sessionId: "session-browser-stale", prompt: [{ type: "text", text: "hello" }] }),
			)
			expect(err).toMatchObject({ code: -32000 })
			expect((err as Error).message).toMatch(/credentials changed/)
			expect(staleFake.promptCalls).toEqual([])
		})

		it("stamps sessions whose refresh succeeded after a settled-SSO login (failed refresh stays stale)", async () => {
			stubBrowserLogin()
			const okFake = new FakeAgentSession("session-sso-stamped")
			const staleFake = new FakeAgentSession("session-sso-stale")
			staleFake.modelRuntime.refresh = () => Promise.reject(new Error("stale provider cache"))
			let next = 0
			const sso = makeFakeSsoManager()
			const testAgent = new KimchiAcpAgent(
				makeConn(),
				{
					extensionFactories: [],
					agentDir: tempAgentDir,
					sessionFactory: async () => asSession(next++ === 0 ? okFake : staleFake),
				},
				sso.manager,
			)
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			await expect(testAgent.authenticate({ methodId: "kimchi-sso-us" })).resolves.toEqual({})
			expect(sso.takeSettledCredential).toHaveBeenCalled()

			const okRes = await testAgent.prompt({
				sessionId: "session-sso-stamped",
				prompt: [{ type: "text", text: "hello" }],
			})
			expect(okRes).toEqual({ stopReason: "end_turn" })
			expect(okFake.promptCalls).toHaveLength(1)

			const err = await expectAuthRequiredRejection(
				testAgent.prompt({ sessionId: "session-sso-stale", prompt: [{ type: "text", text: "hello" }] }),
			)
			expect(err).toMatchObject({ code: -32000 })
			expect((err as Error).message).toMatch(/credentials changed/)
			expect(staleFake.promptCalls).toEqual([])
		})

		it("performs no preparation writes for a prompt made stale while queued behind a logout", async () => {
			const kimchiFake = new FakeAgentSession("session-prep-epoch")
			kimchiFake.model = {
				provider: "kimchi-dev",
				id: "kimchi-model",
				name: "Kimchi Model",
				input: ["text"],
				contextWindow: 200_000,
			}
			// The competing logout must leave this session STALE: the fake's
			// default refresh succeeds (it emulates a credential re-read), which
			// would stamp the session with the post-logout epoch and let the queued
			// preparation run. Reject the refresh so the stamp stays behind the
			// connection's epoch (and the logout reports the local/runtime failure).
			kimchiFake.modelRuntime.refresh = () => Promise.reject(new Error("stale provider cache"))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(kimchiFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			// A gated credential mutation is already in flight when the prompt
			// queues its preparation, so the preparation waits on the gate. Logout
			// is the supported competing mutation — upstream's policy admission
			// now rejects a concurrent login while a prompt is being accepted.
			const logoutGate = makeDeferred<void>()
			vi.mocked(clearApiKey).mockImplementationOnce(async () => {
				await logoutGate.promise
			})
			const logout = testAgent.unstable_logout({})

			const prompted = testAgent.prompt({
				sessionId: "session-prep-epoch",
				prompt: [{ type: "text", text: "hello" }],
			})
			await flushTasks()

			// The parked logout completes (epoch advances, this session's refresh
			// fails so its stamp stays stale), THEN the queued preparation
			// revalidates synchronously INSIDE the gate — before any durable work.
			logoutGate.resolve()
			await expect(logout).rejects.toThrow(/could not complete local credential cleanup/)

			// The stale queued prompt exits through the existing auth-required
			// behavior: no model request starts.
			const err = await expectAuthRequiredRejection(prompted)
			expect(err).toMatchObject({ code: -32000 })
			expect((err as Error).message).toMatch(/credentials changed/)
			// No preparation ran at all: no refresh/fan-out writes were performed
			// for a prompt that was already stale when it acquired the gate.
			expect(prepareActivePromptKimchiCredential).not.toHaveBeenCalled()
			expect(vi.mocked(syncOAuthCredentialToKimchiProviders)).not.toHaveBeenCalled()
			expect(kimchiFake.promptCalls).toEqual([])
		})

		it("performs no preparation writes for a prompt cancelled while queued behind a logout", async () => {
			const kimchiFake = new FakeAgentSession("session-prep-cancel-queued")
			kimchiFake.model = {
				provider: "kimchi-dev",
				id: "kimchi-model",
				name: "Kimchi Model",
				input: ["text"],
				contextWindow: 200_000,
			}
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(kimchiFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			// A gated credential mutation is already in flight when the prompt
			// queues its preparation, so the preparation waits on the gate. Logout
			// is the supported competing mutation — upstream's policy admission
			// now rejects a concurrent login while a prompt is being accepted.
			const logoutGate = makeDeferred<void>()
			vi.mocked(clearApiKey).mockImplementationOnce(async () => {
				await logoutGate.promise
			})
			const logout = testAgent.unstable_logout({})

			const prompted = testAgent.prompt({
				sessionId: "session-prep-cancel-queued",
				prompt: [{ type: "text", text: "hello" }],
			})
			await flushTasks()

			// Cancel the prompt while it is still QUEUED on the credential gate,
			// then let the competing logout settle.
			await testAgent.cancel({ sessionId: "session-prep-cancel-queued" })
			logoutGate.resolve()
			await expect(logout).resolves.toEqual({})

			// The cancelled queued prompt resolves through the existing cancelled
			// wire behavior, and its preparation never ran: no credential writes,
			// no model request.
			await expect(prompted).resolves.toEqual({ stopReason: "cancelled" })
			expect(prepareActivePromptKimchiCredential).not.toHaveBeenCalled()
			expect(vi.mocked(syncOAuthCredentialToKimchiProviders)).not.toHaveBeenCalled()
			expect(kimchiFake.promptCalls).toEqual([])
		})

		it("advances the credential epoch after a durable active-prompt rotation so a sibling's old snapshot cannot submit", async () => {
			const kimchiModel: FakeModel = {
				provider: "kimchi-dev",
				id: "kimchi-model",
				name: "Kimchi Model",
				input: ["text"],
				contextWindow: 200_000,
			} as const
			const rotatingFake = new FakeAgentSession("session-prep-rotate")
			rotatingFake.model = kimchiModel
			const siblingFake = new FakeAgentSession("session-prep-rotate-sibling")
			siblingFake.model = kimchiModel
			// The sibling's runtime refresh fails: it keeps the pre-rotation
			// snapshot and must stay stamped stale after the persisted rotation.
			siblingFake.modelRuntime.refresh = () => Promise.reject(new Error("stale provider cache"))
			const siblingRefreshSpy = vi.spyOn(siblingFake.modelRuntime, "refresh")
			let next = 0
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(next++ === 0 ? rotatingFake : siblingFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			// The prompt's preparation performs a durable credential replacement
			// and fan-out (the persisted rotation the real preparation writes for
			// an expiring stored credential) and reports the mutation.
			vi.mocked(prepareActivePromptKimchiCredential).mockImplementationOnce(
				async (_paths, _installOAuth, _activeProviderId, _owner, hooks) => {
					writeFileSync(
						join(tempAgentDir, "auth.json"),
						JSON.stringify({
							"kimchi-dev": {
								type: "oauth",
								access: "replacement-access",
								refresh: "rotated-refresh",
								expires: Date.now() + 3_600_000,
							},
						}),
					)
					hooks?.onDurableCredentialMutation?.()
					return "ready"
				},
			)

			const rotatedRes = await testAgent.prompt({
				sessionId: "session-prep-rotate",
				prompt: [{ type: "text", text: "hello" }],
			})
			expect(rotatedRes).toEqual({ stopReason: "end_turn" })
			expect(rotatingFake.promptCalls).toHaveLength(1)
			// The durable rotation stamped like a login: every live session was
			// refreshed without network, with the same per-success semantics.
			expect(siblingRefreshSpy).toHaveBeenCalledWith({ allowNetwork: false })

			// The sibling whose refresh failed stays stale: its pre-rotation
			// snapshot can never submit a model request after the persisted
			// rotation — the prompt exits auth-required instead.
			const err = await expectAuthRequiredRejection(
				testAgent.prompt({
					sessionId: "session-prep-rotate-sibling",
					prompt: [{ type: "text", text: "hello" }],
				}),
			)
			expect(err).toMatchObject({ code: -32000 })
			expect((err as Error).message).toMatch(/credentials changed/)
			expect(siblingFake.promptCalls).toEqual([])
		})

		it("does not advance the credential epoch for a no-op active-prompt cache hit", async () => {
			const kimchiModel: FakeModel = {
				provider: "kimchi-dev",
				id: "kimchi-model",
				name: "Kimchi Model",
				input: ["text"],
				contextWindow: 200_000,
			} as const
			const promptingFake = new FakeAgentSession("session-prep-noop")
			promptingFake.model = kimchiModel
			const siblingFake = new FakeAgentSession("session-prep-noop-sibling")
			siblingFake.model = kimchiModel
			const siblingRefreshSpy = vi.spyOn(siblingFake.modelRuntime, "refresh")
			let next = 0
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(next++ === 0 ? promptingFake : siblingFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			// A no-op cache hit: the preparation resolves ready without any
			// durable write, so it reports no credential mutation.
			vi.mocked(prepareActivePromptKimchiCredential).mockImplementationOnce(async () => "ready")

			await expect(
				testAgent.prompt({ sessionId: "session-prep-noop", prompt: [{ type: "text", text: "hello" }] }),
			).resolves.toEqual({ stopReason: "end_turn" })

			// No epoch advance: no live session was refreshed or re-stamped …
			expect(siblingRefreshSpy).not.toHaveBeenCalled()
			// … and the sibling still submits on its unchanged snapshot.
			await expect(
				testAgent.prompt({
					sessionId: "session-prep-noop-sibling",
					prompt: [{ type: "text", text: "hello" }],
				}),
			).resolves.toEqual({ stopReason: "end_turn" })
			expect(siblingFake.promptCalls).toHaveLength(1)
		})

		it("revalidates pending cancellation after an active prompt's gated preparation", async () => {
			const kimchiFake = new FakeAgentSession("session-prep-cancel")
			kimchiFake.model = {
				provider: "kimchi-dev",
				id: "kimchi-model",
				name: "Kimchi Model",
				input: ["text"],
				contextWindow: 200_000,
			}
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(kimchiFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			const prepGate = makeDeferred<"ready">()
			vi.mocked(prepareActivePromptKimchiCredential).mockImplementationOnce(async () => prepGate.promise)
			const prompted = testAgent.prompt({
				sessionId: "session-prep-cancel",
				prompt: [{ type: "text", text: "hello" }],
			})
			await waitFor(() => vi.mocked(prepareActivePromptKimchiCredential).mock.calls.length > 0)

			// Cancel while the preparation is still parked on its deferred.
			await testAgent.cancel({ sessionId: "session-prep-cancel" })
			prepGate.resolve("ready")

			// The cancelled preparation resolves cancelled, and no model request
			// starts even though the preparation itself "succeeded".
			await expect(prompted).resolves.toEqual({ stopReason: "cancelled" })
			expect(kimchiFake.promptCalls).toEqual([])
		})

		it('awaits the credential gate before session teardown on shutdown("signal")', async () => {
			const browserToken = stubBrowserLogin("castai_v1_shutdown-token")
			const liveFake = new FakeAgentSession("session-shutdown-gate")
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(liveFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			const loginGate = makeDeferred<void>()
			vi.mocked(updateModelsConfig).mockImplementation(async (_modelsPath: string, token: string) => {
				if (token === browserToken) await loginGate.promise
				return { models: [] }
			})
			const login = testAgent.authenticate({ methodId: "kimchi-agent" })
			await waitFor(() => vi.mocked(updateModelsConfig).mock.calls.length > 0)

			const shutdown = testAgent.shutdown("signal")
			await flushTasks()
			// Shutdown joined the gate: teardown waits for the in-flight mutation.
			expect(liveFake.disposed).toBe(false)

			loginGate.resolve()
			await expect(login).resolves.toEqual({})
			await expect(shutdown).resolves.toBeUndefined()
			expect(liveFake.disposed).toBe(true)
		})

		it('shutdown("disconnect") starts turn failure and disposal without releasing a deferred gate mutation', async () => {
			const liveFake = new FakeAgentSession("session-shutdown-disconnect")
			// Non-Kimchi model: the in-flight turn parks in the fake's prompt, not
			// on the credential gate.
			liveFake.promptImpl = () => new Promise(() => {})
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(liveFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			const inflight = testAgent.prompt({
				sessionId: "session-shutdown-disconnect",
				prompt: [{ type: "text", text: "long turn" }],
			})
			// Pre-attach the test's handler: the turn failure below must never be
			// momentarily unhandled while the test asserts on the teardown order.
			inflight.catch(() => {})
			await waitFor(() => liveFake.promptCalls.length === 1)

			// A credential mutation parks inside the gate — logout deliberately
			// stays outside policy admission, so it can queue behind the live
			// turn — and its first durable step never settles until released.
			const logoutGate = makeDeferred<void>()
			vi.mocked(clearApiKey).mockImplementationOnce(async () => {
				await logoutGate.promise
				// The deferred tail fails after the shutdown already tore the
				// sessions down: its own error must surface to its caller only.
				throw new Error("config clear failed")
			})
			const logoutP = testAgent.logout({})

			const shutdown = testAgent.shutdown("disconnect")
			await flushTasks()
			// Disposal did NOT wait behind the parked mutation: the launcher's
			// ~1s exit window cannot be blocked by the gate join.
			expect(liveFake.disposed).toBe(true)
			// The in-flight turn is failed immediately, not deferred.
			await expect(inflight).rejects.toThrow(/acp agent shutting down/)

			// Releasing the deferred mutation afterwards settles it through the
			// absorbed gate tail — the local-cleanup failure is reported to its
			// own caller, never as an uncaught failure.
			logoutGate.resolve()
			await expect(logoutP).rejects.toThrow(/could not complete local credential cleanup/)
			await expect(shutdown).resolves.toBeUndefined()
		})

		it('absorbs a failing gated mutation so shutdown("signal") still completes', async () => {
			stubBrowserLogin("castai_v1_shutdown-fail-token")
			const liveFake = new FakeAgentSession("session-shutdown-gate-fail")
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(liveFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			vi.mocked(updateModelsConfig).mockRejectedValueOnce(new Error("network down"))
			const login = testAgent.authenticate({ methodId: "kimchi-agent" })
			const shutdown = testAgent.shutdown("signal")

			await expect(login).rejects.toThrow("network down")
			// The tail absorbed the gate error, so the join resolves and the
			// sessions still tear down.
			await expect(shutdown).resolves.toBeUndefined()
			expect(liveFake.disposed).toBe(true)
		})
	})

	describe("unstable_logout", () => {
		const tempAgentDir = "/tmp/kimchi-acp-test-agent-dir-logout"

		/** Deterministic deferred: resolution is always driven by the test, so
		 * ordering assertions can never pass on timing luck. */
		function makeDeferred<T>() {
			let resolve!: (value: T | PromiseLike<T>) => void
			let reject!: (reason?: unknown) => void
			const promise = new Promise<T>((res, rej) => {
				resolve = res
				reject = rej
			})
			return { promise, resolve, reject }
		}

		/** Race a pending prompt against a hang timeout, mirroring the teardown
		 * tests: a parked prompt that logout fails to release would surface as
		 * "hung" instead of flaking on elapsed time. */
		const outcomeOf = (pending: Promise<{ stopReason: string }>) =>
			Promise.race([pending.then((r) => r.stopReason), delay(250).then(() => "hung" as const)])

		/** OAuth credential as stored in auth.json: `refresh` is the field the
		 * logout collector dedupes on and the revocation primitive consumes. */
		function kimchiOAuthFixture(refresh: string): Record<string, unknown> {
			return { type: "oauth", access: `castai_v1_access-${refresh}`, refresh }
		}

		function writeAuthJson(entries: Record<string, unknown>): void {
			writeFileSync(join(tempAgentDir, "auth.json"), JSON.stringify(entries))
		}

		function readAuthJson(): Record<string, unknown> {
			return JSON.parse(readFileSync(join(tempAgentDir, "auth.json"), "utf-8"))
		}

		/** The auth-required (-32000) error every stale-epoch path must surface. */
		async function expectAuthRequiredRejection(promise: Promise<unknown>): Promise<unknown> {
			return await promise.then(
				() => {
					throw new Error("expected an auth-required rejection")
				},
				(e) => e,
			)
		}

		beforeEach(() => {
			try {
				rmSync(tempAgentDir, { recursive: true, force: true })
			} catch {}
			mkdirSync(tempAgentDir, { recursive: true })
			seedModelsJson(tempAgentDir)
			vi.mocked(clearApiKey).mockReset()
			vi.mocked(clearExperimentalApiKey).mockReset()
			// Bare module mocks: reset clears implementations leaked by earlier
			// describes without disturbing anything these tests rely on.
			// `prepareActivePromptKimchiCredential` keeps the REAL default
			// (mockClear only), matching the gate describe's convention.
			vi.mocked(authenticateViaBrowser).mockReset()
			vi.mocked(updateModelsConfig).mockReset()
			vi.mocked(syncOAuthCredentialToKimchiProviders).mockReset()
			vi.mocked(revokeKimchiRefreshToken).mockReset()
			vi.mocked(prepareActivePromptKimchiCredential).mockClear()
			resetCredentialStalenessForTests()
		})

		afterEach(() => {
			resetCredentialStalenessForTests()
			try {
				rmSync(tempAgentDir, { recursive: true, force: true })
			} catch {}
		})

		// Regression: logout must remove kimchi-dev/* sub-provider entries, not just kimchi-dev.
		it("clears API key from config and every Kimchi credential from auth storage", async () => {
			writeAuthJson({
				"kimchi-dev": { type: "oauth", accessToken: "old-token", refreshToken: "old-refresh" },
				"kimchi-dev/anthropic": { type: "api_key", key: "old-api-key" },
				anthropic: { type: "oauth", accessToken: "keep-token", refreshToken: "keep-refresh" },
			})

			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const result = await testAgent.unstable_logout({})

			expect(result).toEqual({})
			// clearApiKey is mocked — verify it was called to clear the config file.
			expect(clearApiKey).toHaveBeenCalledOnce()

			const authJson = readAuthJson()
			expect(authJson["kimchi-dev"]).toBeUndefined()
			expect(authJson["kimchi-dev/anthropic"]).toBeUndefined()
			expect(authJson.anthropic).toEqual({
				type: "oauth",
				accessToken: "keep-token",
				refreshToken: "keep-refresh",
			})
		})

		it("scrubs the experimental models key through the independent agent-dir models path", async () => {
			writeAuthJson({ "kimchi-dev": kimchiOAuthFixture("fake-refresh-a") })
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await expect(testAgent.unstable_logout({})).resolves.toEqual({})

			// The agent-dir models.json, never a path derived from the login
			// auth store (which may resolve to a home fallback).
			expect(clearExperimentalApiKey).toHaveBeenCalledTimes(1)
			expect(clearExperimentalApiKey).toHaveBeenCalledWith(join(tempAgentDir, "models.json"))
		})

		it("surfaces the fixed clear_experimental_models_key failure while still completing every other cleanup step", async () => {
			writeAuthJson({
				"kimchi-dev": kimchiOAuthFixture("fake-refresh-failed-clear"),
				anthropic: { type: "oauth", accessToken: "keep-token", refreshToken: "keep-refresh" },
			})
			vi.mocked(clearExperimentalApiKey).mockRejectedValueOnce(new Error("models scrub failed for fake-raw-key"))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const thrown = await testAgent.logout({}).catch((error: unknown) => error)

			expect(thrown).toBeInstanceOf(AggregateError)
			const aggregate = thrown as AggregateError
			const messages = aggregate.errors.map((error) => (error as Error).message)
			expect(messages).toContain("Clearing the Kimchi API key from the models file failed")
			// Fixed, secret-free label only — the raw underlying error text never leaks.
			expect(`${aggregate.message}${messages.join()}`).not.toContain("fake-raw-key")
			// Every other local cleanup still ran and revocation was still attempted.
			expect(clearApiKey).toHaveBeenCalledOnce()
			const authJson = readAuthJson()
			expect(authJson["kimchi-dev"]).toBeUndefined()
			expect(authJson.anthropic).toEqual({
				type: "oauth",
				accessToken: "keep-token",
				refreshToken: "keep-refresh",
			})
			expect(revokeKimchiRefreshToken).toHaveBeenCalledTimes(1)
		})

		it("revokes every distinct saved Kimchi refresh token once (fan-out dedupe, non-Kimchi excluded)", async () => {
			writeAuthJson({
				"kimchi-dev": kimchiOAuthFixture("fake-shared-refresh"),
				"kimchi-dev/anthropic": kimchiOAuthFixture("fake-shared-refresh"),
				"kimchi-dev/openai": kimchiOAuthFixture("fake-distinct-refresh"),
				anthropic: kimchiOAuthFixture("keep-refresh"),
			})
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await expect(testAgent.logout({})).resolves.toEqual({})

			// Fan-out entries share one refresh token: one revocation per
			// distinct token, never the non-Kimchi provider's token.
			expect(revokeKimchiRefreshToken).toHaveBeenCalledTimes(2)
			const revokedRefreshes = vi
				.mocked(revokeKimchiRefreshToken)
				.mock.calls.map((call) => call[0].refresh)
				.sort()
			expect(revokedRefreshes).toEqual(["fake-distinct-refresh", "fake-shared-refresh"])

			const authJson = readAuthJson()
			expect(authJson["kimchi-dev"]).toBeUndefined()
			expect(authJson["kimchi-dev/anthropic"]).toBeUndefined()
			expect(authJson["kimchi-dev/openai"]).toBeUndefined()
			expect(authJson.anthropic).toEqual(kimchiOAuthFixture("keep-refresh"))
		})

		it("keeps the default response exactly {} and never adds fields for clients that opt into nothing", async () => {
			writeAuthJson({ "kimchi-dev": kimchiOAuthFixture("fake-default-refresh") })
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})
			// Unrelated client _meta: no logout-outcome opt-in was declared.
			await testAgent.initialize({
				protocolVersion: 1,
				clientCapabilities: { _meta: { "kimchi.dev": { sso_credential: true } } },
			})

			await expect(testAgent.logout({})).resolves.toEqual({})
			// The unstable_ alias stays a pure delegate with the same shape.
			await expect(testAgent.unstable_logout({})).resolves.toEqual({})
		})

		it("returns the structured logout outcome only to opted-in clients", async () => {
			const logoutOutcomeWith = async (entries: Record<string, unknown> | null, revokeImpl?: () => Promise<void>) => {
				if (entries) writeAuthJson(entries)
				if (revokeImpl) vi.mocked(revokeKimchiRefreshToken).mockImplementationOnce(revokeImpl)
				const testAgent = new KimchiAcpAgent(makeConn(), {
					extensionFactories: [],
					agentDir: tempAgentDir,
					sessionFactory: async () => asSession(fake),
				})
				await testAgent.initialize({
					protocolVersion: 1,
					clientCapabilities: { _meta: { "_kimchi.dev/logout_outcome": true } },
				})
				return await testAgent.logout({})
			}

			const confirmed = await logoutOutcomeWith({ "kimchi-dev": kimchiOAuthFixture("fake-confirmed-refresh") })
			expect(confirmed).toEqual({
				_meta: { "_kimchi.dev/logout_outcome": { revocation: { status: "confirmed" } } },
			})

			const unconfirmed = await logoutOutcomeWith(
				{ "kimchi-dev": kimchiOAuthFixture("fake-unconfirmed-refresh") },
				async () => {
					throw new Error("revoke failed")
				},
			)
			expect(unconfirmed).toEqual({
				_meta: { "_kimchi.dev/logout_outcome": { revocation: { status: "unconfirmed" } } },
			})

			// No saved refresh tokens (API-key-only, or no auth file at all):
			// no revocation attempt is ever made — but the earlier sub-cases
			// legitimately revoked, so assert on the call-count delta from here.
			const revokeCallsBeforeApiKeyOnly = vi.mocked(revokeKimchiRefreshToken).mock.calls.length
			const apiKeyOnly = await logoutOutcomeWith({
				"kimchi-dev/anthropic": { type: "api_key", key: "fake-user-api-key" },
				anthropic: kimchiOAuthFixture("keep-refresh"),
			})
			expect(apiKeyOnly).toEqual({
				_meta: { "_kimchi.dev/logout_outcome": { revocation: { status: "not_required" } } },
			})
			expect(revokeKimchiRefreshToken).toHaveBeenCalledTimes(revokeCallsBeforeApiKeyOnly)
			const authJson = readAuthJson()
			expect(authJson["kimchi-dev/anthropic"]).toBeUndefined()
			expect(authJson.anthropic).toEqual(kimchiOAuthFixture("keep-refresh"))

			const noAuthFile = await logoutOutcomeWith(null)
			expect(noAuthFile).toEqual({
				_meta: { "_kimchi.dev/logout_outcome": { revocation: { status: "not_required" } } },
			})
		})

		it("clears local credentials on revocation failure and warns once, secret-free", async () => {
			writeAuthJson({ "kimchi-dev": kimchiOAuthFixture("fake-unconfirmed-warning-refresh") })
			vi.mocked(revokeKimchiRefreshToken).mockRejectedValueOnce(new Error("provider unreachable"))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const writes: string[] = []
			const origWrite = process.stderr.write.bind(process.stderr)
			// biome-ignore lint/suspicious/noExplicitAny: test-only stderr capture
			;(process.stderr.write as any) = (chunk: string | Uint8Array) => {
				writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
				return true
			}
			try {
				// Revocation failure alone must not fail the logout RPC.
				await expect(testAgent.logout({})).resolves.toEqual({})
			} finally {
				process.stderr.write = origWrite
			}

			// Local cleanup still ran.
			expect(readAuthJson()["kimchi-dev"]).toBeUndefined()
			expect(clearApiKey).toHaveBeenCalledOnce()
			// Exactly one fixed warning, and no token material on any channel.
			const warnings = writes.filter((w) => w.includes("could not confirm refresh-token revocation"))
			expect(warnings).toHaveLength(1)
			expect(writes.join("")).not.toContain("fake-unconfirmed-warning-refresh")
		})

		it("forgets the startup-captured API key (process-level detach)", async () => {
			process.env.KIMCHI_API_KEY = "castai_v1_startup-key"
			onTestFinished(() => {
				delete process.env.KIMCHI_API_KEY
			})
			expect(captureApiKeyFromEnvironment()).toBe("castai_v1_startup-key")
			expect(getEnvironmentApiKey()).toBe("castai_v1_startup-key")
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await expect(testAgent.logout({})).resolves.toEqual({})

			// Device/process detach only: the captured startup override no longer
			// wins over later config resolution in this process.
			expect(getEnvironmentApiKey()).toBeUndefined()
		})

		it("removes Kimchi runtime API-key overlays before the refresh; a failing removal fails logout and stays stale", async () => {
			writeAuthJson({ "kimchi-dev": kimchiOAuthFixture("fake-overlay-refresh") })
			const badFake = new FakeAgentSession("session-logout-bad-overlay")
			badFake.providerIds = ["kimchi-dev", "kimchi-dev/anthropic", "anthropic"]
			badFake.removeRuntimeApiKeyImpl = async (providerId: string) => {
				if (providerId === "kimchi-dev/anthropic") throw new Error("overlay removal failed")
			}
			const okFake = new FakeAgentSession("session-logout-ok-overlay")
			okFake.providerIds = ["kimchi-dev", "anthropic"]
			let next = 0
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(next++ === 0 ? badFake : okFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			const err = await testAgent.logout({}).then(
				() => {
					throw new Error("expected a local-failure rejection")
				},
				(e) => e,
			)
			// The rejected removal fails the sweep exactly like a failing refresh:
			// one generic, secret-free aggregate local failure.
			expect(err).toBeInstanceOf(AggregateError)
			expect((err as Error).message).toMatch(/could not complete local credential cleanup/)
			expect(String(err)).not.toContain("fake-overlay-refresh")

			// Every Kimchi overlay was attempted sequentially, in both sessions;
			// the failing one stops its session's sweep at the rejection.
			expect(badFake.removedRuntimeApiKeys).toEqual(["kimchi-dev", "kimchi-dev/anthropic"])
			expect(okFake.removedRuntimeApiKeys).toEqual(["kimchi-dev"])
			// Non-Kimchi providers keep their runtime credentials.
			expect(badFake.removedRuntimeApiKeys).not.toContain("anthropic")
			expect(okFake.removedRuntimeApiKeys).not.toContain("anthropic")
			// Local cleanup still ran.
			expect(readAuthJson()["kimchi-dev"]).toBeUndefined()

			// The failing-removal session is stamped stale: its prompt rejects
			// through the auth-required path instead of submitting with the
			// pre-logout runtime credential.
			const promptErr = await expectAuthRequiredRejection(
				testAgent.prompt({
					sessionId: "session-logout-bad-overlay",
					prompt: [{ type: "text", text: "hello" }],
				}),
			)
			expect(promptErr).toBeInstanceOf(RequestError)
			expect((promptErr as RequestError).code).toBe(-32000)
		})

		it("refreshes every live session without network; one failure fails logout and stays stale", async () => {
			writeAuthJson({ "kimchi-dev": kimchiOAuthFixture("fake-partial-refresh") })
			const badFake = new FakeAgentSession("session-logout-bad-refresh")
			badFake.modelRuntime.refresh = () => Promise.reject(new Error("stale provider cache"))
			const badRefreshSpy = vi.spyOn(badFake.modelRuntime, "refresh")
			const okFake = new FakeAgentSession("session-logout-ok-refresh")
			const okRefreshSpy = vi.spyOn(okFake.modelRuntime, "refresh")
			let next = 0
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(next++ === 0 ? badFake : okFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			const err = await testAgent.logout({}).then(
				() => {
					throw new Error("expected a local-failure rejection")
				},
				(e) => e,
			)
			// One generic aggregate local failure: no session-level detail, no
			// token material, in the aggregate or any inner error.
			expect(err).toBeInstanceOf(AggregateError)
			expect((err as Error).message).toMatch(/could not complete local credential cleanup/)
			expect(String(err)).not.toContain("fake-partial-refresh")
			for (const inner of (err as AggregateError).errors) {
				expect(String(inner)).not.toContain("fake-partial-refresh")
			}

			// Later sessions were still attempted (sequential sweep, no skipping).
			expect(badRefreshSpy).toHaveBeenCalledWith({ allowNetwork: false })
			expect(okRefreshSpy).toHaveBeenCalledWith({ allowNetwork: false })
			// Local cleanup still ran.
			expect(readAuthJson()["kimchi-dev"]).toBeUndefined()

			// The failed-refresh session is stamped stale: never submits.
			const promptErr = await expectAuthRequiredRejection(
				testAgent.prompt({
					sessionId: "session-logout-bad-refresh",
					prompt: [{ type: "text", text: "hello" }],
				}),
			)
			expect(promptErr).toMatchObject({ code: -32000 })
			expect(badFake.promptCalls).toEqual([])
			// Per-success epoch stamping: the refreshed session carries the
			// post-logout epoch (its runtime snapshot is post-logout).
			const okRes = await testAgent.prompt({
				sessionId: "session-logout-ok-refresh",
				prompt: [{ type: "text", text: "hello" }],
			})
			expect(okRes).toEqual({ stopReason: "end_turn" })
			expect(okFake.promptCalls).toHaveLength(1)
		})

		/** Model shape for the real runtime created through the environment-models
		 * harness: provider "ai-enabler" maps to the Kimchi provider block. */
		const realRuntimeModel = {
			slug: "runtime-model",
			display_name: "Runtime Model",
			provider: "ai-enabler",
			reasoning: false,
			input_modalities: ["text"] as ("text" | "image")[],
			is_serverless: true,
			limits: { context_window: 1000, max_output_tokens: 100 },
		} as const

		/** Creates a real ModelRuntime with the startup-captured environment key
		 * as its Kimchi overlay, backed by the logout describe's temp agent dir.
		 * Fake token material and a mocked global fetch only — never network. */
		async function makeRealRuntimeSession(sessionId: string) {
			process.env.KIMCHI_API_KEY = "environment-key"
			onTestFinished(() => {
				delete process.env.KIMCHI_API_KEY
				forgetRuntimeApiKey()
				vi.unstubAllGlobals()
			})
			expect(captureApiKeyFromEnvironment()).toBe("environment-key")
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string | URL | Request) =>
					Response.json(String(url).includes("/metadata") ? { models: [realRuntimeModel] } : { models: [] }),
				),
			)
			const providers = buildModelsConfig([realRuntimeModel], "https://example.invalid").providers
			const discover = () =>
				discoverEnvironmentModels(join(tempAgentDir, "models.json"), "environment-key", {
					experimental: false,
				})
			const runtime = await withEnvironmentModels(
				ModelRuntime.create.bind(ModelRuntime),
				"environment-key",
				providers,
				discover,
				() => getEnvironmentApiKey(),
			)({ authPath: join(tempAgentDir, "auth.json"), modelsPath: join(tempAgentDir, "models.json") })
			const fake = new FakeAgentSession(sessionId)
			fake.modelRuntime = runtime as unknown as FakeAgentSession["modelRuntime"]
			return { fake, runtime }
		}

		it("detaches a real runtime's Kimchi overlays: later online/offline refreshes stay unauthenticated", async () => {
			writeAuthJson({ "kimchi-dev": kimchiOAuthFixture("fake-real-runtime-refresh") })
			const { fake, runtime } = await makeRealRuntimeSession("session-logout-real-runtime")
			// Precondition: the real runtime authenticates Kimchi through the
			// environment overlay; an explicit session-scoped overlay wins on top.
			expect((await runtime.getAuth("kimchi-dev"))?.auth.apiKey).toBe("environment-key")
			await runtime.setRuntimeApiKey("kimchi-dev", "explicit-session-key")
			expect((await runtime.getAuth("kimchi-dev"))?.auth.apiKey).toBe("explicit-session-key")
			expect(runtime.getProviderAuthStatus("kimchi-dev").configured).toBe(true)

			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			await expect(testAgent.logout({})).resolves.toEqual({})

			// The real runtime no longer authenticates: both overlays detached,
			// the saved credential cleared, the startup key forgotten.
			expect(runtime.getProviderAuthStatus("kimchi-dev").configured).toBe(false)
			await expect(runtime.getAuth("kimchi-dev")).rejects.toThrow(/API key auth failed/)
			// A later ONLINE refresh (rediscovery included) cannot rehydrate it.
			await runtime.refresh()
			expect(runtime.getProviderAuthStatus("kimchi-dev").configured).toBe(false)
			await expect(runtime.getAuth("kimchi-dev")).rejects.toThrow(/API key auth failed/)
			// Nor a later offline one.
			await runtime.refresh({ allowNetwork: false })
			expect(runtime.getProviderAuthStatus("kimchi-dev").configured).toBe(false)
			await expect(runtime.getAuth("kimchi-dev")).rejects.toThrow(/API key auth failed/)
		})

		it("keeps a real runtime session stale and auth-required when the post-removal refresh fails", async () => {
			writeAuthJson({ "kimchi-dev": kimchiOAuthFixture("fake-real-runtime-stale-refresh") })
			const { fake, runtime } = await makeRealRuntimeSession("session-logout-real-runtime-stale")
			expect((await runtime.getAuth("kimchi-dev"))?.auth.apiKey).toBe("environment-key")

			// Real-runtime failure seam: the overlay removal succeeds (the sweep
			// detached Kimchi credentials), but the post-removal refresh rejects,
			// leaving the session stamped stale.
			let overlaysDetached = false
			const removedProviderIds: string[] = []
			const realRemove = runtime.removeRuntimeApiKey.bind(runtime)
			runtime.removeRuntimeApiKey = async (providerId: string, options?: { signal?: AbortSignal }) => {
				removedProviderIds.push(providerId)
				await realRemove(providerId, options)
				overlaysDetached = true
			}
			const innerRefresh = runtime.refresh.bind(runtime)
			runtime.refresh = async (refreshOptions?: { allowNetwork?: boolean; signal?: AbortSignal }) => {
				if (overlaysDetached) throw new Error("post-removal offline refresh failed")
				return innerRefresh(refreshOptions)
			}

			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			const err = await testAgent.logout({}).then(
				() => {
					throw new Error("expected a local-failure rejection")
				},
				(e) => e,
			)
			// One generic, secret-free aggregate local failure.
			expect(err).toBeInstanceOf(AggregateError)
			expect((err as Error).message).toMatch(/could not complete local credential cleanup/)
			expect(String(err)).not.toContain("fake-real-runtime-stale-refresh")

			// The real overlay was detached before the failing refresh, and local
			// cleanup still ran on disk.
			expect(overlaysDetached).toBe(true)
			expect(removedProviderIds).toContain("kimchi-dev")
			expect(readAuthJson()["kimchi-dev"]).toBeUndefined()

			// The stale session never submits to the provider: its prompt surfaces
			// the existing auth-required (-32000) error.
			const promptErr = await expectAuthRequiredRejection(
				testAgent.prompt({
					sessionId: "session-logout-real-runtime-stale",
					prompt: [{ type: "text", text: "hello" }],
				}),
			)
			expect(promptErr).toBeInstanceOf(RequestError)
			expect((promptErr as RequestError).code).toBe(-32000)
			expect(fake.promptCalls).toEqual([])
		})

		it("cancels parked prompts but never aborts an in-flight turn", async () => {
			const parkedFake = new FakeAgentSession("session-logout-parked")
			parkedFake.waitForIdleImpl = () => new Promise(() => {})
			const inflightFake = new FakeAgentSession("session-logout-inflight")
			let releaseInflight!: () => void
			inflightFake.promptImpl = () =>
				new Promise<void>((resolve) => {
					releaseInflight = resolve
				})
			let next = 0
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(next++ === 0 ? parkedFake : inflightFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			// Parked prompt: accepted but not started (waiting out an
			// unsolicited run that never settles).
			parkedFake.emit({ type: "agent_start" })
			const parked = testAgent.prompt({
				sessionId: "session-logout-parked",
				prompt: [{ type: "text", text: "next question" }],
			})
			await delay(0)

			// In-flight turn: already submitted to the provider.
			const inflight = testAgent.prompt({
				sessionId: "session-logout-inflight",
				prompt: [{ type: "text", text: "long turn" }],
			})
			await waitFor(() => inflightFake.promptCalls.length === 1)

			await expect(testAgent.logout({})).resolves.toEqual({})

			// Parked: resolved cancelled, never started provider work.
			expect(await outcomeOf(parked)).toBe("cancelled")
			expect(parkedFake.promptCalls).toHaveLength(0)
			// In-flight: not aborted — its bearer may already have left the
			// process, and cancelling stream output adds no revocation guarantee.
			expect(inflightFake.aborted).toBe(false)
			releaseInflight()
			await expect(inflight).resolves.toEqual({ stopReason: "end_turn" })
		})

		it("runs after a browser login already inside the gate: no credential resurrection", async () => {
			vi.stubEnv("KIMCHI_REGION", "us")
			vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
			onTestFinished(() => {
				vi.unstubAllEnvs()
			})
			vi.mocked(authenticateViaBrowser).mockResolvedValue({ token: "castai_v1_race-login-token" })
			writeAuthJson({ "kimchi-dev": kimchiOAuthFixture("fake-race-refresh") })
			const order: string[] = []
			const loginGate = makeDeferred<void>()
			vi.mocked(updateModelsConfig).mockImplementationOnce(async () => {
				order.push("login-models")
				await loginGate.promise
				return { models: [] }
			})
			vi.mocked(clearApiKey).mockImplementationOnce(() => {
				order.push("logout-clear")
			})
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			// The login's durable tail holds the gate; logout queues behind it.
			const login = testAgent.authenticate({ methodId: "kimchi-agent" })
			await waitFor(() => order.includes("login-models"))
			const logoutP = testAgent.logout({})

			loginGate.resolve()
			await expect(login).resolves.toEqual({})
			await expect(logoutP).resolves.toEqual({})

			// The login tail's config/auth writes completed BEFORE the logout
			// cleared them — the queued logout cannot be overtaken, and the
			// credential the login persisted does not survive it.
			expect(order.indexOf("login-models")).toBeLessThan(order.indexOf("logout-clear"))
			expect(readAuthJson()["kimchi-dev"]).toBeUndefined()
		})

		it("runs after a settled-SSO tail already inside the gate (FIFO with revocation)", async () => {
			vi.stubEnv("KIMCHI_E2E_FAKE_BROWSER_OPEN", "1")
			onTestFinished(() => {
				vi.unstubAllEnvs()
			})
			writeAuthJson({ "kimchi-dev": kimchiOAuthFixture("fake-sso-race-refresh") })
			const order: string[] = []
			const fanoutGate = makeDeferred<void>()
			vi.mocked(syncOAuthCredentialToKimchiProviders).mockImplementationOnce(async () => {
				order.push("sso-fanout")
				await fanoutGate.promise
			})
			vi.mocked(revokeKimchiRefreshToken).mockImplementationOnce(async () => {
				order.push("revoke")
			})
			const sso = makeFakeSsoManager()
			const testAgent = new KimchiAcpAgent(
				makeConn(),
				{
					extensionFactories: [],
					agentDir: tempAgentDir,
					sessionFactory: async () => asSession(fake),
				},
				sso.manager,
			)

			const login = testAgent.authenticate({ methodId: "kimchi-sso-us" })
			await waitFor(() => order.includes("sso-fanout"))
			const logoutP = testAgent.logout({})

			fanoutGate.resolve()
			await expect(login).resolves.toEqual({})
			await expect(logoutP).resolves.toEqual({})

			// The SSO settle tail ran strictly before the logout's revocation.
			expect(order.indexOf("sso-fanout")).toBeLessThan(order.indexOf("revoke"))
			expect(readAuthJson()["kimchi-dev"]).toBeUndefined()
		})

		it("rejects session/new through auth-required and disposes the orphan when logout completes during creation", async () => {
			const createdFake = new FakeAgentSession("session-logout-new-race")
			// The created runtime still carries its pre-logout Kimchi overlay …
			createdFake.providerIds = ["kimchi-dev"]
			// … but the logout cleared every durable credential: the no-network
			// refresh re-reads the emptied stores, never the old credential.
			createdFake.modelRuntime.refresh = async () => {
				createdFake.authConfigured = false
			}
			const refreshSpy = vi.spyOn(createdFake.modelRuntime, "refresh")
			const factoryGate = makeDeferred<AgentSession>()
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => {
					await factoryGate.promise
					return asSession(createdFake)
				},
			})

			const created = testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			// Logout completes while the factory is parked: the new runtime's
			// auth snapshot is pre-logout.
			await testAgent.logout({})
			factoryGate.resolve(asSession(createdFake))

			const err = await expectAuthRequiredRejection(created)
			expect(err).toMatchObject({ code: -32000 })
			expect((err as Error).message).toMatch(/credentials changed/)
			expect(createdFake.disposed).toBe(true)
			// The pre-logout overlay was detached and the runtime refreshed
			// without network BEFORE the rejection: the orphan never keeps its
			// old credential in place.
			expect(createdFake.removedRuntimeApiKeys).toEqual(["kimchi-dev"])
			expect(refreshSpy).toHaveBeenCalledWith({ allowNetwork: false })
		})

		it("keeps session/load presence-only after a logout race: loads, but never reuses pre-logout auth", async () => {
			const loadedFake = new FakeAgentSession("session-logout-load-race")
			loadedFake.modelRuntime.refresh = () => Promise.reject(new Error("stale provider cache"))
			const refreshSpy = vi.spyOn(loadedFake.modelRuntime, "refresh")
			const loaderGate = makeDeferred<AgentSession>()
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
				sessionLoader: async () => {
					await loaderGate.promise
					return asSession(loadedFake)
				},
			})

			const loaded = testAgent.loadSession({
				sessionId: "session-logout-load-race",
				cwd: "/tmp",
				mcpServers: [],
			})
			await testAgent.logout({})
			loaderGate.resolve(asSession(loadedFake))

			// Presence-only: the load itself still succeeds.
			const res = await loaded
			expect(res.configOptions).toBeDefined()
			// …and the stale snapshot was refreshed WITHOUT network before exposure.
			expect(refreshSpy).toHaveBeenCalledWith({ allowNetwork: false })

			const err = await expectAuthRequiredRejection(
				testAgent.prompt({
					sessionId: "session-logout-load-race",
					prompt: [{ type: "text", text: "hello" }],
				}),
			)
			expect(err).toMatchObject({ code: -32000 })
			expect((err as Error).message).toMatch(/credentials changed/)
			expect(loadedFake.promptCalls).toEqual([])
		})

		it("never starts provider work for a prompt accepted while logout is mid-tail", async () => {
			const kimchiFake = new FakeAgentSession("session-logout-prep-race")
			kimchiFake.model = {
				provider: "kimchi-dev",
				id: "kimchi-model",
				name: "Kimchi Model",
				input: ["text"],
				contextWindow: 200_000,
			}
			// The session's refresh fails, so the logout sweep leaves it stamped
			// stale — and the logout itself reports the local/runtime failure.
			kimchiFake.modelRuntime.refresh = () => Promise.reject(new Error("stale provider cache"))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(kimchiFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			writeAuthJson({ "kimchi-dev": kimchiOAuthFixture("fake-midtail-refresh") })
			const revokeGate = makeDeferred<void>()
			vi.mocked(revokeKimchiRefreshToken).mockImplementationOnce(() => revokeGate.promise)
			const logoutP = testAgent.logout({})
			// The runtime invalidation has run by the time the revocation parks:
			// the epoch is already advanced and the session already stale.
			await waitFor(() => vi.mocked(revokeKimchiRefreshToken).mock.calls.length > 0)

			const err = await expectAuthRequiredRejection(
				testAgent.prompt({
					sessionId: "session-logout-prep-race",
					prompt: [{ type: "text", text: "hello" }],
				}),
			)
			expect(err).toMatchObject({ code: -32000 })
			// The gated Kimchi preparation never even entered the gate.
			expect(prepareActivePromptKimchiCredential).not.toHaveBeenCalled()
			expect(kimchiFake.promptCalls).toEqual([])

			revokeGate.resolve()
			await expect(logoutP).rejects.toThrow(/could not complete local credential cleanup/)
		})

		it("surfaces the combined local/server logout uncertainty to the caller without secrets", async () => {
			// A local cleanup failure (failed post-logout runtime refresh) plus a
			// failed revocation: the AggregateError's top-level message must carry
			// the fixed uncertainty suffix so the existing ACP error propagation
			// reaches the user with an honest combined outcome — and nothing else.
			writeAuthJson({ "kimchi-dev": kimchiOAuthFixture("fake-combined-refresh") })
			vi.mocked(revokeKimchiRefreshToken).mockRejectedValueOnce(
				new Error('HTTP 500 body={"error":"server"} for token=fake-combined-refresh raw connect ECONNRESET'),
			)
			const staleFake = new FakeAgentSession("session-combined-failure")
			staleFake.modelRuntime.refresh = () => Promise.reject(new Error("stale provider cache"))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(staleFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			const err = await testAgent.logout({}).then(
				() => {
					throw new Error("expected a local-failure rejection")
				},
				(e) => e,
			)
			expect(err).toBeInstanceOf(AggregateError)
			expect((err as Error).message).toBe(
				"Kimchi logout could not complete local credential cleanup; server-side revocation could not be confirmed",
			)
			const inner = (err as AggregateError).errors.map((e) => (e as Error).message)
			expect(inner).toContain("Invalidating live Kimchi auth runtimes failed")
			expect(inner).toContain("server-side revocation could not be confirmed")
			// No token material, provider body, or raw error text on any channel.
			expect(String(err)).not.toContain("fake-combined-refresh")
			expect(String(err)).not.toContain("HTTP 500")
			// Local cleanup still ran.
			expect(readAuthJson()["kimchi-dev"]).toBeUndefined()
		})

		it("rejects a stale session's /compact prompt through auth-required without model work", async () => {
			// The logout sweep's refresh fails, so the session stays stamped stale:
			// the /compact command must reject through the same auth-required path
			// as a prompt, before session.compact() submits any model work. The raw
			// command entry is still preserved for replay.
			const staleFake = new FakeAgentSession("session-compact-stale")
			staleFake.modelRuntime.refresh = () => Promise.reject(new Error("stale provider cache"))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(staleFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			await testAgent.logout({}).catch(() => {})

			const err = await expectAuthRequiredRejection(
				testAgent.prompt({
					sessionId: "session-compact-stale",
					prompt: [{ type: "text", text: "/compact" }],
				}),
			)
			expect(err).toMatchObject({ code: -32000 })
			expect((err as Error).message).toMatch(/credentials changed/)
			expect(staleFake.compactCalls).toEqual([])
			expect(staleFake.promptCalls).toEqual([])
			const persisted = staleFake.branch.filter(
				(e) => (e as { type?: string; customType?: string }).customType === COMPACT_COMMAND_ENTRY_TYPE,
			)
			expect(persisted).toEqual([
				{ type: "custom", customType: COMPACT_COMMAND_ENTRY_TYPE, data: { text: "/compact" } },
			])
		})

		it("rejects a stale session's _kimchi.dev/compact ext method through auth-required without model work", async () => {
			const staleFake = new FakeAgentSession("session-compact-ext-stale")
			staleFake.modelRuntime.refresh = () => Promise.reject(new Error("stale provider cache"))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(staleFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			await testAgent.logout({}).catch(() => {})

			const err = await testAgent
				.extMethod(AVAILABLE_EXT_METHODS.compact, { sessionId: "session-compact-ext-stale" })
				.catch((e: unknown) => e)
			expect(err).toMatchObject({ code: -32000 })
			expect((err as Error).message).toMatch(/credentials changed/)
			expect(staleFake.compactCalls).toEqual([])
		})

		it("rejects a /compact prompt accepted while logout is mid-tail (deterministic race)", async () => {
			// The runtime invalidation has run by the time the revocation parks, so
			// a /compact arriving mid-tail must observe the advanced epoch and
			// reject — the check itself cannot go stale, and no compaction runs.
			const raceFake = new FakeAgentSession("session-compact-race")
			raceFake.modelRuntime.refresh = () => Promise.reject(new Error("stale provider cache"))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(raceFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			writeAuthJson({ "kimchi-dev": kimchiOAuthFixture("fake-compact-race-refresh") })
			const revokeGate = makeDeferred<void>()
			vi.mocked(revokeKimchiRefreshToken).mockImplementationOnce(() => revokeGate.promise)
			const logoutP = testAgent.logout({})
			await waitFor(() => vi.mocked(revokeKimchiRefreshToken).mock.calls.length > 0)

			const err = await expectAuthRequiredRejection(
				testAgent.prompt({
					sessionId: "session-compact-race",
					prompt: [{ type: "text", text: "/compact" }],
				}),
			)
			expect(err).toMatchObject({ code: -32000 })
			expect(raceFake.compactCalls).toEqual([])

			revokeGate.resolve()
			await logoutP.catch(() => {})
		})

		it("compacts a session stamped fresh by a successful logout (fresh control)", async () => {
			// Control for the stale rejections above: the same /compact command on a
			// session whose post-logout refresh succeeded (stamped with the
			// post-logout epoch) compacts normally.
			const freshFake = new FakeAgentSession("session-compact-fresh")
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(freshFake),
			})
			await testAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			await expect(testAgent.logout({})).resolves.toEqual({})

			const res = await testAgent.prompt({
				sessionId: "session-compact-fresh",
				prompt: [{ type: "text", text: "/compact" }],
			})
			expect(res.stopReason).toBe("end_turn")
			expect(freshFake.compactCalls).toEqual([{ instructions: undefined, force: false }])
		})

		it("treats a malformed auth store as a local-cleanup rejection: the file is preserved and no revocation is attempted", async () => {
			// A store document that is not a JSON object: the credential collector
			// cannot enumerate it (so the server-side revocation is honestly
			// unconfirmed) and the clear step fails closed instead of silently
			// rewriting the malformed file to an empty store — the logout RPC
			// rejects. Revocation stays mocked — nothing here can reach a provider.
			const authJsonPath = join(tempAgentDir, "auth.json")
			const defaultAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			// Valid-file control: an ordinary store still logs out successfully,
			// unchanged — default {} response, one revocation, cleared file.
			writeAuthJson({ "kimchi-dev": kimchiOAuthFixture("fake-valid-refresh") })
			await expect(defaultAgent.logout({})).resolves.toEqual({})
			expect(readAuthJson()["kimchi-dev"]).toBeUndefined()
			expect(revokeKimchiRefreshToken).toHaveBeenCalledTimes(1)

			// Default client (no logout-outcome opt-in): the same local-cleanup
			// rejection with the combined local/server uncertainty suffix — no {}
			// success while the malformed file survives.
			writeFileSync(authJsonPath, "null")
			await expect(defaultAgent.logout({})).rejects.toThrow(
				"Kimchi logout could not complete local credential cleanup; server-side revocation could not be confirmed",
			)
			// Local cleanup failed closed: the malformed store is preserved, not
			// silently replaced by {}.
			expect(readFileSync(authJsonPath, "utf-8")).toBe("null")
			expect(clearApiKey).toHaveBeenCalledTimes(2)
			expect(revokeKimchiRefreshToken).toHaveBeenCalledTimes(1)

			// Opted-in client: the structured outcome only covers logouts that
			// complete — here the local-cleanup rejection reaches the caller too.
			writeFileSync(authJsonPath, "null")
			const optedInAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})
			await optedInAgent.initialize({
				protocolVersion: 1,
				clientCapabilities: { _meta: { "_kimchi.dev/logout_outcome": true } },
			})
			await expect(optedInAgent.logout({})).rejects.toThrow(
				"Kimchi logout could not complete local credential cleanup; server-side revocation could not be confirmed",
			)
			expect(readFileSync(authJsonPath, "utf-8")).toBe("null")
			expect(revokeKimchiRefreshToken).toHaveBeenCalledTimes(1)
		})
	})

	describe("extMethod auth_status", () => {
		const tempAgentDir = "/tmp/kimchi-acp-test-agent-dir-auth-status"

		// Full KimchiConfig fixture (required fields) with the apiKey varying
		// per credential-store state: empty string = unauthenticated.
		function makeConfig(apiKey: string): ReturnType<typeof loadConfig> {
			return {
				apiKey,
				agentConfigDir: tempAgentDir,
				region: "us",
				selfHostedEndpoints: undefined,
				llmEndpoint: "https://llm.kimchi.dev/openai/v1",
				customLlmEndpoint: undefined,
				maxToolResultChars: 12000,
				mcpSearchLimit: 10,
				mcpSearch: {
					strategy: "bm25",
					bm25K1: 1.2,
					bm25B: 0.75,
					fieldWeights: { name: 6, description: 2, schemaKey: 1 },
				},
				onboarding: {},
				deviceId: "test-device-id",
			}
		}

		beforeEach(() => {
			try {
				rmSync(tempAgentDir, { recursive: true, force: true })
			} catch {}
			mkdirSync(tempAgentDir, { recursive: true })
			seedModelsJson(tempAgentDir)
			vi.mocked(authenticateViaBrowser).mockReset()

			vi.mocked(loadConfig).mockClear()
			resetCredentialStalenessForTests()
		})

		afterEach(() => {
			try {
				rmSync(tempAgentDir, { recursive: true, force: true })
			} catch {}
		})

		it("advertises auth_status in the initialize capabilities _meta", async () => {
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const response = await testAgent.initialize({ protocolVersion: 1 })
			expect(response.agentCapabilities?._meta?.[CAPABILITIES_KEY]).toMatchObject({
				auth_status: true,
			})
		})

		it("reports unauthenticated when the credential store has no API key", async () => {
			vi.mocked(loadConfig).mockReturnValueOnce(makeConfig(""))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await expect(testAgent.extMethod(AVAILABLE_EXT_METHODS.auth_status, {})).resolves.toEqual({
				authenticated: false,
			})
		})

		it("reports authenticated when the credential store has an API key", async () => {
			vi.mocked(loadConfig).mockReturnValueOnce(makeConfig("castai_v1_token"))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await expect(testAgent.extMethod(AVAILABLE_EXT_METHODS.auth_status, {})).resolves.toEqual({
				authenticated: true,
			})
		})

		// Canonical OAuth credential shape ({ type, access, refresh, expires }) —
		// the credential reader drops malformed entries, which would hide a
		// broken logout behind a false unauthenticated result.
		function oauthCredential() {
			return { type: "oauth", access: "token", refresh: "refresh", expires: Date.now() + 3600_000 }
		}

		// Regression: the subscription OAuth login persists credentials to
		// auth.json only (no config.json apiKey), so auth_status must consult
		// both halves of the credential store.
		it("reports authenticated when only auth.json holds OAuth credentials", async () => {
			writeFileSync(join(tempAgentDir, "auth.json"), JSON.stringify({ "kimchi-dev": oauthCredential() }))
			vi.mocked(loadConfig).mockReturnValueOnce(makeConfig(""))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await expect(testAgent.extMethod(AVAILABLE_EXT_METHODS.auth_status, {})).resolves.toEqual({
				authenticated: true,
			})
		})

		it("returns a typed store-unavailable rejection for corrupt auth.json", async () => {
			writeFileSync(join(tempAgentDir, "auth.json"), "{corrupt")
			vi.mocked(loadConfig).mockReturnValueOnce(makeConfig(""))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			const error = await testAgent.extMethod(AVAILABLE_EXT_METHODS.auth_status, {}).catch((e) => e as RequestError)
			expect(error).toBeInstanceOf(RequestError)
			expect(error).toMatchObject({
				code: -32000,
				data: { code: "SSO_STORE_UNAVAILABLE" },
			})
		})

		// Present-but-dead key: presence sees it, registry says rejected →
		// auth_status must read logged-out.
		it("reports unauthenticated when the configured key was observed stale (401 at refresh)", async () => {
			markCredentialStale("castai_v1_dead", "kimchi-dev")
			vi.mocked(loadConfig).mockReturnValueOnce(makeConfig("castai_v1_dead"))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await expect(testAgent.extMethod(AVAILABLE_EXT_METHODS.auth_status, {})).resolves.toEqual({
				authenticated: false,
			})
		})

		// auth.json only: no key to blame — provider mark alone must flip status.
		it("reports unauthenticated when only witnessed provider-level staleness exists (auth.json OAuth)", async () => {
			markCredentialStale(undefined, "kimchi-dev")
			writeFileSync(join(tempAgentDir, "auth.json"), JSON.stringify({ "kimchi-dev": oauthCredential() }))
			vi.mocked(loadConfig).mockReturnValueOnce(makeConfig(""))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			await expect(testAgent.extMethod(AVAILABLE_EXT_METHODS.auth_status, {})).resolves.toEqual({
				authenticated: false,
			})
		})

		// The OAuth half is fully real here: auth.json is seeded on disk and
		// unstable_logout() actually deletes the entry — no simulation. Only
		// the config half is mocked (writeApiKey/clearApiKey never touch disk),
		// so its transitions are simulated via mockReturnValueOnce.
		it("reflects unstable_logout() and authenticate() on subsequent status calls", async () => {
			vi.mocked(authenticateViaBrowser).mockResolvedValue({ token: "castai_v1_test-token" })
			// OAuth credentials present, as after a subscription login.
			writeFileSync(join(tempAgentDir, "auth.json"), JSON.stringify({ "kimchi-dev": oauthCredential() }))
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			vi.mocked(loadConfig).mockReturnValueOnce(makeConfig(""))
			await expect(testAgent.extMethod(AVAILABLE_EXT_METHODS.auth_status, {})).resolves.toEqual({
				authenticated: true,
			})

			await testAgent.unstable_logout({})

			// After logout: the auth.json entry is gone from the real store.
			vi.mocked(loadConfig).mockReturnValueOnce(makeConfig(""))
			await expect(testAgent.extMethod(AVAILABLE_EXT_METHODS.auth_status, {})).resolves.toEqual({
				authenticated: false,
			})

			await testAgent.authenticate({ methodId: "kimchi-agent" })

			// After authenticate(): the config half holds the token.
			vi.mocked(loadConfig).mockReturnValueOnce(makeConfig("castai_v1_test-token"))
			await expect(testAgent.extMethod(AVAILABLE_EXT_METHODS.auth_status, {})).resolves.toEqual({
				authenticated: true,
			})
		})

		// Stale key → login screen → session/authenticate on this connection:
		// marks must clear.
		it("clears staleness marks after authenticate() succeeds on this connection", async () => {
			const deadKey = "castai_v1_dead"
			markCredentialStale(deadKey, "kimchi-dev")
			vi.mocked(authenticateViaBrowser).mockResolvedValue({ token: "castai_v1_fresh-token" })
			const testAgent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})

			// Sanity: while stale, status flips to logged-out even with a key.
			vi.mocked(loadConfig).mockReturnValueOnce(makeConfig(deadKey))
			await expect(testAgent.extMethod(AVAILABLE_EXT_METHODS.auth_status, {})).resolves.toEqual({
				authenticated: false,
			})

			await testAgent.authenticate({ methodId: "kimchi-agent" })

			vi.mocked(loadConfig).mockReturnValueOnce(makeConfig("castai_v1_fresh-token"))
			await expect(testAgent.extMethod(AVAILABLE_EXT_METHODS.auth_status, {})).resolves.toEqual({
				authenticated: true,
			})
		})
	})

	describe("extMethod sso_credential", () => {
		// Dispatch tests against the real handler over the real credential
		// store (handler semantics live in ext-methods/sso-credential.test.ts):
		// the server must route the method with the production installKimchiOAuth
		// registration and the shared agentDir paths.
		const tempAgentDir = "/tmp/kimchi-acp-test-agent-dir-sso-credential"

		// Minimal SSO entry: the org-scoped extras are what distinguishes an SSO
		// credential from a key fan-out (LLM-4134).
		function ssoCredential(): Record<string, unknown> {
			return {
				type: "oauth",
				access: "sso-bearer",
				refresh: "refresh",
				expires: Date.now() + 3600_000,
				region: "us",
				useIdToken: true,
				orgId: "516442fe-054a-49e2-ac2d-9dc9b104c3d2",
				orgName: "CAST AI",
			}
		}

		function makeConfig(apiKey: string): ReturnType<typeof loadConfig> {
			// Mirrors the auth_status fixture (same required fields).
			return {
				apiKey,
				agentConfigDir: tempAgentDir,
				region: "us",
				selfHostedEndpoints: undefined,
				llmEndpoint: "https://llm.kimchi.dev/openai/v1",
				customLlmEndpoint: undefined,
				maxToolResultChars: 12000,

				mcpSearchLimit: 10,
				mcpSearch: {
					strategy: "bm25",
					bm25K1: 1.2,
					bm25B: 0.75,
					fieldWeights: { name: 6, description: 2, schemaKey: 1 },
				},
				onboarding: {},
				deviceId: "test-device-id",
			}
		}

		function makeTestAgent(): KimchiAcpAgent {
			return new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tempAgentDir,
				sessionFactory: async () => asSession(fake),
			})
		}

		beforeEach(() => {
			try {
				rmSync(tempAgentDir, { recursive: true, force: true })
			} catch {}
			mkdirSync(tempAgentDir, { recursive: true })
			seedModelsJson(tempAgentDir)
			resetCredentialStalenessForTests()
		})

		afterEach(() => {
			try {
				rmSync(tempAgentDir, { recursive: true, force: true })
			} catch {}
		})

		it("advertises sso_credential in the initialize capabilities _meta", async () => {
			const testAgent = makeTestAgent()
			const response = await testAgent.initialize({ protocolVersion: 1 })
			expect(response.agentCapabilities?._meta?.[CAPABILITIES_KEY]).toMatchObject({
				sso_credential: true,
			})
		})

		// SECURITY (native-review finding on PR #1722): the export hands out a
		// live org-scoped bearer with no user interaction, so the client must
		// OPT IN via its initialize capabilities — an un opted-in client gets
		// methodNotFound, not a credential.
		it("refuses with methodNotFound when the client did not opt in via its capabilities", async () => {
			const testAgent = makeTestAgent()
			await testAgent.initialize({ protocolVersion: 1 })

			const error = await testAgent.extMethod(AVAILABLE_EXT_METHODS.sso_credential, {}).catch((e) => e as RequestError)
			expect(error).toBeInstanceOf(RequestError)
			expect(error.code).toBe(-32601)
			expect(error.message).toContain(AVAILABLE_EXT_METHODS.sso_credential)
		})

		it("returns the org-scoped SSO credential from the shared store", async () => {
			const entry = ssoCredential()
			writeFileSync(join(tempAgentDir, "auth.json"), JSON.stringify({ "kimchi-dev": entry }))
			vi.mocked(loadConfig).mockReturnValueOnce(makeConfig(""))

			await expect(testExtMethodCredential()).resolves.toEqual({
				credential: "sso-bearer",
				orgId: "516442fe-054a-49e2-ac2d-9dc9b104c3d2",
				orgName: "CAST AI",
				region: "us",
				expiry: new Date(entry.expires as number).toISOString(),
			})
		})

		it("rejects a key-based session with the typed SSO_NOT_AUTHENTICATED error", async () => {
			vi.mocked(loadConfig).mockReturnValueOnce(makeConfig("castai_v1_token"))

			const error = await testExtMethodCredential().catch((e) => e as RequestError)
			expect(error).toBeInstanceOf(RequestError)
			expect(error.data).toMatchObject({ code: "SSO_NOT_AUTHENTICATED" })
		})

		/** Shared body of the opt-in dispatch tests: fresh agent, initialized
		 * with the client-side opt-in capability, then the ext-method call whose
		 * outcome varies with the mocked config half. */
		function testExtMethodCredential(): Promise<Record<string, unknown>> {
			const testAgent = makeTestAgent()
			return testAgent
				.initialize({
					protocolVersion: 1,
					clientCapabilities: { _meta: { [CAPABILITIES_KEY]: { sso_credential: true } } },
				})
				.then(() => testAgent.extMethod(AVAILABLE_EXT_METHODS.sso_credential, {}))
		}
	})

	describe("extMethod set_onboarding_flag", () => {
		// The shared-config write is mocked (see the config.js mock above) —
		// handler write semantics (persistence, sibling-key preservation) are
		// covered by ext-methods/set-onboarding-flag.test.ts against a temp path.

		function makeTestAgent(): KimchiAcpAgent {
			return new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: "/tmp/kimchi-acp-test-agent-dir-set-onboarding-flag",
				sessionFactory: async () => asSession(fake),
			})
		}

		it("advertises set_onboarding_flag in the initialize capabilities _meta", async () => {
			const response = await makeTestAgent().initialize({ protocolVersion: 1 })
			expect(response.agentCapabilities?._meta?.[CAPABILITIES_KEY]).toMatchObject({
				set_onboarding_flag: true,
			})
		})

		it("advertises the trust ext methods in the initialize capabilities _meta", async () => {
			const response = await makeTestAgent().initialize({ protocolVersion: 1 })
			expect(response.agentCapabilities?._meta?.[CAPABILITIES_KEY]).toMatchObject({
				set_project_trust: true,
				get_path_trust: true,
				set_path_trust: true,
			})
		})

		// Sessionless by design (kimchi-studio ADR-0043): onboarding completion is global
		// per-machine state, so the call carries no sessionId.
		it("writes the onboarding flag without requiring a session", async () => {
			vi.mocked(writeStudioOnboardingSeenAt).mockClear()

			await expect(
				makeTestAgent().extMethod(AVAILABLE_EXT_METHODS.set_onboarding_flag, {
					seenAt: "2026-09-11T10:00:00.000Z",
				}),
			).resolves.toEqual({})

			expect(writeStudioOnboardingSeenAt).toHaveBeenCalledWith("2026-09-11T10:00:00.000Z", undefined)
		})

		it("rejects an invalid seenAt as invalidParams", async () => {
			vi.mocked(writeStudioOnboardingSeenAt).mockClear()
			await expect(
				makeTestAgent().extMethod(AVAILABLE_EXT_METHODS.set_onboarding_flag, {
					seenAt: "not-a-date",
				}),
			).rejects.toThrow(/seenAt must be an ISO-8601/)
			expect(writeStudioOnboardingSeenAt).not.toHaveBeenCalled()
		})
	})

	// session.prompt() is the source of truth for "turn is done". When events
	// arrive AFTER session.prompt resolves (e.g. a slow downstream handler
	// awaited something), the turn was already finalized on session.prompt
	// resolve — late events must be dropped. agent_end no longer drives
	// finalization, so it cannot be used as a barrier. If this ever regresses
	// to "wait for late agent_end", we'd be vulnerable to the chained
	// agent.continue() bug again.
	it("drops late turn events that arrive after session.prompt resolves", async () => {
		let lateEventsFired = false
		fake.promptImpl = async () => {
			await delay(5)
			setTimeout(() => {
				fake.emit({ type: "agent_start" })
				fake.emit(agentEnd())
				lateEventsFired = true
			}, 30)
		}

		const result = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "hi" }],
		})
		expect(result.stopReason).toBe("end_turn")
		expect(lateEventsFired).toBe(false)

		await delay(40)
		expect(lateEventsFired).toBe(true)
	})

	// Extension-command / input-handler / no-op path: session.prompt returns
	// without emitting any agent events. The ACP handler must synthesize
	// end_turn itself — no agent_end is ever coming.
	it("synthesizes end_turn when the turn short-circuits without agent_start", async () => {
		fake.promptImpl = async () => {
			// No events emitted — exactly like an extension-command path.
		}

		const result = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "/help" }],
		})

		expect(result.stopReason).toBe("end_turn")
	})

	// Regression: pi-mono's _runAgentPrompt chains multiple agent.prompt /
	// agent.continue calls when retries, queued follow-up messages, or
	// compaction are pending. Each chained call emits its own agent_start +
	// agent_end pair. Previously the ACP handler finalized on the FIRST
	// agent_end, sending end_turn mid-stream — the client then tried to send
	// a new prompt and hit pi-mono's "Agent is already processing" throw
	// because session.prompt was still running the chained continues.
	// Now: end_turn is sent exactly once, only after session.prompt()

	// resolves (i.e. after ALL chained calls complete).
	// Regression: a prompt waiting out an unsolicited run (e.g. a background
	// bash completion waking the agent) has no TurnContext yet. cancel()
	// aborts the unsolicited run, which released the wait and started the
	// cancelled prompt anyway.
	it("a prompt cancelled while waiting out an unsolicited run never starts", async () => {
		let releaseIdle!: () => void
		fake.waitForIdleImpl = () =>
			new Promise<void>((resolve) => {
				releaseIdle = resolve
			})
		fake.abortImpl = async () => releaseIdle()
		// No prompt owns this run: the server allocates unsolicited bookkeeping.
		fake.emit({ type: "agent_start" })

		const pending = agent.prompt({ sessionId, prompt: [{ type: "text", text: "next question" }] })
		await delay(0)
		await agent.cancel({ sessionId })

		await expect(pending).resolves.toEqual({ stopReason: "cancelled" })
		expect(fake.promptCalls).toHaveLength(0)

		// The session stays usable: the next prompt runs normally.
		fake.emit({ type: "agent_settled" } as AgentSessionEvent)
		await expect(agent.prompt({ sessionId, prompt: [{ type: "text", text: "again" }] })).resolves.toEqual({
			stopReason: "end_turn",
		})
		expect(fake.promptCalls.map((c) => c.prompt)).toEqual(["again"])
	})

	// Regression (PR #1616 review): close and shutdown only serviced prompts
	// that owned a turn, so a prompt parked behind an unsolicited run was never
	// answered and the run kept streaming against the disposed session.
	describe("a prompt waiting out an unsolicited run on teardown", () => {
		const outcomeOf = (pending: Promise<{ stopReason: string }>) =>
			Promise.race([pending.then((r) => r.stopReason), delay(250).then(() => "hung" as const)])

		it("is cancelled when the session closes, and the run is aborted", async () => {
			let releaseIdle!: () => void
			fake.waitForIdleImpl = () =>
				new Promise<void>((resolve) => {
					releaseIdle = resolve
				})
			fake.abortImpl = async () => releaseIdle()
			fake.emit({ type: "agent_start" })

			const pending = agent.prompt({ sessionId, prompt: [{ type: "text", text: "next question" }] })
			await delay(0)
			await expect(agent.unstable_closeSession({ sessionId })).resolves.toEqual({})

			expect(await outcomeOf(pending)).toBe("cancelled")
			expect(fake.aborted).toBe(true)
			expect(fake.promptCalls).toHaveLength(0)
		})

		it("is cancelled on close even when abort never settles the wait", async () => {
			fake.waitForIdleImpl = () => new Promise<void>(() => {})
			fake.emit({ type: "agent_start" })

			const pending = agent.prompt({ sessionId, prompt: [{ type: "text", text: "next question" }] })
			await delay(0)
			await agent.unstable_closeSession({ sessionId })

			expect(await outcomeOf(pending)).toBe("cancelled")
			expect(fake.promptCalls).toHaveLength(0)
		})

		it("is cancelled when the server shuts down", async () => {
			fake.waitForIdleImpl = () => new Promise<void>(() => {})
			fake.emit({ type: "agent_start" })

			const pending = agent.prompt({ sessionId, prompt: [{ type: "text", text: "next question" }] })
			await delay(0)
			await agent.shutdown()

			expect(await outcomeOf(pending)).toBe("cancelled")
			expect(fake.promptCalls).toHaveLength(0)
		})
	})

	it("sends exactly one end_turn after chained agent.continue() cycles complete", async () => {
		const { conn: recordingConn, updates } = createRecordingConnection()
		const localAgent = new KimchiAcpAgent(recordingConn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const res = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })
		const localSessionId = res.sessionId

		fake.promptImpl = async () => {
			// Cycle 1 — first agent.prompt call.
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "text_delta",
					delta: "first",
					contentIndex: 0,
					partial: {} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit(agentEnd())
			await delay(5)
			// Cycle 2 — agent.continue() (e.g. follow-up message queued,
			// retry needed, or compaction). The user-visible bug is that the
			// FIRST agent_end used to trigger end_turn here, dropping cycle 2.
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "text_delta",
					delta: "second",
					contentIndex: 0,
					partial: {} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit(agentEnd())
		}

		const result = await localAgent.prompt({
			sessionId: localSessionId,
			prompt: [{ type: "text", text: "go" }],
		})

		// Single end_turn, with stopReason "end_turn".
		expect(result.stopReason).toBe("end_turn")

		// Both cycles' chunks reach the client. Under the OLD behavior,
		// the first agent_end would have cleared entry.turn and dropped
		// every cycle-2 event — so this assertion is the bug-reproducer.
		const chunks = updates.flatMap((u) =>
			u.update.sessionUpdate === "agent_message_chunk" ? [(u.update.content as TextContent).text] : [],
		)
		expect(chunks).toEqual(["first", "second"])
	})

	describe("an unresolved foreground subagent without backgroundRuns", () => {
		let childRunning: boolean
		let cancelled: boolean

		beforeEach(() => {
			childRunning = true
			cancelled = false
			registerForegroundJoinGate(asSession(fake).sessionManager, {
				hasPending: () => childRunning,
				shouldDeliver: () => true,
				cancel: () => {
					cancelled = true
					childRunning = false
				},
			})
		})

		it("holds the original prompt until the completion turn settles", async () => {
			const pending = agent.prompt({ sessionId, prompt: [{ type: "text", text: "do not end early" }] })
			let outcome: string | undefined
			void pending.then((result) => {
				outcome = result.stopReason
			})
			await delay(0)

			// The model chain may drain, but an unresolved foreground child must not
			// be turned into an end_turn response by completing that chain.
			expect(outcome).toBeUndefined()

			childRunning = false
			fake.emit({ type: "agent_start" })
			await delay(0)
			expect(outcome).toBeUndefined()

			fake.emit({ type: "agent_settled", aborted: false })
			await expect(pending).resolves.toEqual({ stopReason: "end_turn" })
			expect(cancelled).toBe(false)
		})

		it("retires the gate on terminal assistant failure", async () => {
			const previousPrompt = fake.promptImpl
			fake.promptImpl = async () => {
				const message: AssistantMessage = {
					...makeAssistantMessage([]),
					stopReason: "error",
					errorMessage: "terminal provider failure",
				}
				fake.emit({ type: "message_end", message })
				fake.emit({ type: "turn_end", message, toolResults: [] })
			}
			try {
				await expect(agent.prompt({ sessionId, prompt: [{ type: "text", text: "terminal failure" }] })).rejects.toThrow(
					"terminal provider failure",
				)
				expect(cancelled).toBe(true)
			} finally {
				fake.promptImpl = previousPrompt
			}
		})

		it("cancellation releases the held prompt without waiting for the child", async () => {
			const pending = agent.prompt({ sessionId, prompt: [{ type: "text", text: "cancelable wait" }] })
			await delay(0)
			await agent.cancel({ sessionId })

			expect(cancelled).toBe(true)
			await expect(pending).resolves.toEqual({ stopReason: "cancelled" })
		})
	})

	// Cancel arrives between chained agent.continue() cycles. Cycle 1 completes
	// normally (agent_start → message_update → agent_end), then the client calls
	// cancel() before cycle 2 starts. session.prompt() resolves (abort may or may
	// not prevent the next continue), and the .then() handler sees cancelled=true.
	// The first cycle's chunks must still reach the client; the result must be
	// "cancelled", not "end_turn".
	it("resolves cancelled when cancel arrives between chained agent.continue() cycles", async () => {
		const { conn: recordingConn, updates } = createRecordingConnection()
		const localAgent = new KimchiAcpAgent(recordingConn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const res = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })
		const localSessionId = res.sessionId

		let cancelSeen = false
		fake.promptImpl = async () => {
			// Cycle 1 — completes normally.
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "text_delta",
					delta: "before-cancel",
					contentIndex: 0,
					partial: {} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit(agentEnd())

			// Simulate the async boundary between chained calls where
			// _handlePostAgentRun decides whether to continue. The client's
			// cancel() lands here.
			while (!cancelSeen) await delay(5)

			// Cycle 2 — would have run, but abort arrived. In real pi-mono the
			// next agent.continue() may not even start; simulate the benign case
			// where it does start but produces nothing meaningful before abort
			// tears it down.
			fake.emit({ type: "agent_start" })
			fake.emit(agentEnd())
		}
		fake.abortImpl = async () => {
			cancelSeen = true
		}

		const promptP = localAgent.prompt({
			sessionId: localSessionId,
			prompt: [{ type: "text", text: "go" }],
		})
		// Let cycle 1 complete and the promptImpl pause at the while-loop.
		await delay(20)
		await localAgent.cancel({ sessionId: localSessionId })

		const result = await promptP
		expect(result.stopReason).toBe("cancelled")
		expect(fake.aborted).toBe(true)

		// Cycle 1's chunk must have been delivered before cancellation.

		const chunks = updates.flatMap((u) =>
			u.update.sessionUpdate === "agent_message_chunk" ? [(u.update.content as TextContent).text] : [],
		)
		expect(chunks).toContain("before-cancel")
	})

	// Client cancels mid-turn: cancelled=true is set on the turn context, then
	// agent_end fires and the subscriber finalizes with stopReason=cancelled.
	it("resolves cancelled when cancel fires before agent_end", async () => {
		let cancelSeen = false
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			// Wait until cancel() runs.
			while (!cancelSeen) await delay(5)
			// pi-mono's abort path still emits agent_end on teardown.
			fake.emit(agentEnd())
		}
		fake.abortImpl = async () => {
			cancelSeen = true
		}

		const promptP = agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run forever" }],
		})
		// Give the prompt a moment to arm the turn context.
		await delay(10)
		await agent.cancel({ sessionId })

		const result = await promptP
		expect(result.stopReason).toBe("cancelled")
		expect(fake.aborted).toBe(true)
	})

	// Cancel while pi-mono is still in session.prompt()'s pre-run awaits:
	// session.abort() finds no active run and is dropped, so the run starts
	// streaming anyway. The server must re-abort when agent_start reveals the
	// turn is already cancelled.
	it("re-aborts on agent_start when cancel landed before the run existed", async () => {
		let abortCalls = 0
		let runMayStart = false
		fake.promptImpl = async () => {
			// Park here so the cancel below lands in the pre-run window.
			while (!runMayStart) await delay(5)
			fake.emit({ type: "agent_start" })
			// The agent_start re-abort is what stops the run.
			while (abortCalls < 2) await delay(5)
			fake.emit(agentEnd())
		}
		fake.abortImpl = async () => {
			abortCalls++
		}

		const promptP = agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "go" }],
		})
		await delay(10)
		await agent.cancel({ sessionId })
		runMayStart = true

		const result = await promptP
		expect(result.stopReason).toBe("cancelled")
		// The original (dropped) cancel abort plus the agent_start re-abort.
		expect(abortCalls).toBeGreaterThanOrEqual(2)
	})

	// Cancel path where pi-mono surfaces abortion as a rejection instead of a
	// final agent_end: the RPC contract still demands stopReason="cancelled",
	// not a JSON-RPC error. The prompt() catch block must honor cancelled=true
	// and resolve, not reject.
	it("resolves cancelled when session.prompt rejects after cancel", async () => {
		let cancelSeen = false
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			while (!cancelSeen) await delay(5)
			// Simulate pi-mono's "abort throws out of prompt()" variant — no
			// agent_end is emitted before the rejection.
			throw new Error("AbortError: operation was aborted")
		}
		fake.abortImpl = async () => {
			cancelSeen = true
		}

		const promptP = agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run forever" }],
		})
		await delay(10)
		await agent.cancel({ sessionId })

		const result = await promptP
		expect(result.stopReason).toBe("cancelled")
		expect(fake.aborted).toBe(true)
	})

	// cancel() must drain the steer/follow-up queue so queued text doesn't
	// leak into the next prompt — mirrors the TUI's Escape → clearAllQueues().
	it("drains the steer queue when cancel arrives mid-turn", async () => {
		let cancelSeen = false
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			while (!cancelSeen) await delay(5)
			fake.emit(agentEnd())
		}
		fake.abortImpl = async () => {
			cancelSeen = true
		}

		const promptP = agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run forever" }],
		})
		await delay(10)
		await agent.cancel({ sessionId })

		await promptP
		expect(fake.aborted).toBe(true)
		expect(fake.clearQueueCalls).toBe(1)
	})

	// cancel() must report still-queued steers to the client as dropped — they
	// were never injected into the turn, so they must not surface as
	// user_message_chunk updates; instead a queue_dropped ext
	// notification carries them for clients that opt into rendering.
	it("notifies the client about dropped steers and emits no phantom user messages on cancel", async () => {
		const { conn: recordingConn, updates, extNotifications } = createRecordingConnection()
		const localAgent = new KimchiAcpAgent(recordingConn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const res = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })
		const localSessionId = res.sessionId

		let cancelSeen = false
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			while (!cancelSeen) await delay(5)
			fake.emit(agentEnd())
		}
		fake.abortImpl = async () => {
			cancelSeen = true
		}

		const promptP = localAgent.prompt({
			sessionId: localSessionId,
			prompt: [{ type: "text", text: "run forever" }],
		})
		await delay(10)

		// Two steers queued but not yet injected into the turn (the fake's live
		// queue mirrors what pi-mono's session.getSteeringMessages() returns).
		await fake.steer("steer one")
		await fake.steer("steer two")

		await localAgent.cancel({ sessionId: localSessionId })
		const result = await promptP
		expect(result.stopReason).toBe("cancelled")

		// No phantom user_message_chunk updates for the drained queue.
		expect(updates.some((u) => u.update.sessionUpdate === "user_message_chunk")).toBe(false)

		// The dropped steers are reported via the extension notification.
		expect(extNotifications).toContainEqual({
			method: "_kimchi.dev/queue_dropped",
			params: {
				sessionId: localSessionId,
				reason: "cancelled",
				steering: ["steer one", "steer two"],
				followUp: [],
			},
		})
	})

	// followUp messages reconcile the same as steering: enqueueing one emits
	// nothing, and when pi consumes it (delivered after the turn settles, when
	// it enters session history) the consumed text echoes to the client as a
	// user_message_chunk.
	it("echoes consumed followUp messages as user_message_chunk but not while queued", async () => {
		const { conn: recordingConn, updates } = createRecordingConnection()
		const localAgent = new KimchiAcpAgent(recordingConn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const res = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })
		const localSessionId = res.sessionId

		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(agentEnd())
		}

		const promptP = localAgent.prompt({
			sessionId: localSessionId,
			prompt: [{ type: "text", text: "go" }],
		})

		// Enqueued followUp: nothing echoed yet.

		fake.emit({
			type: "queue_update",
			steering: [],
			followUp: ["after this, also do X"],
		} as AgentSessionEvent)
		expect(updates.some((u) => u.update.sessionUpdate === "user_message_chunk")).toBe(false)

		// pi delivers the followUp (queue drains) → echo enters the transcript.
		fake.emit({ type: "queue_update", steering: [], followUp: [] } as AgentSessionEvent)

		const userChunks = updates.filter((u) => u.update.sessionUpdate === "user_message_chunk")
		expect(userChunks).toHaveLength(1)
		expect(((userChunks[0].update as ContentChunk).content as TextContent).text).toBe("after this, also do X")

		const result = await promptP
		expect(result.stopReason).toBe("end_turn")
	})

	it("keeps a follow-up's expanded text when a matching steer is consumed later", async () => {
		const { conn: recordingConn, updates } = createRecordingConnection()
		const localAgent = new KimchiAcpAgent(recordingConn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const { sessionId: sid } = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({ type: "queue_update", steering: [], followUp: ["expanded source"] } as AgentSessionEvent)
			sessions.get(sid)?.steerEchoRewrites.push({ original: "/skill:review", rewritten: "expanded source" })
			fake.emit({ type: "queue_update", steering: ["expanded source"], followUp: [] } as AgentSessionEvent)
			fake.emit({ type: "queue_update", steering: [], followUp: [] } as AgentSessionEvent)
			fake.emit(agentEnd())
		}
		const sessions = Reflect.get(localAgent, "sessions") as Map<
			string,
			{ steerEchoRewrites: Array<{ original: string; rewritten: string }> }
		>
		const promptP = localAgent.prompt({ sessionId: sid, prompt: [{ type: "text", text: "go" }] })
		await promptP

		const echoed = updates.filter((u) => u.update.sessionUpdate === "user_message_chunk")
		expect(echoed).toHaveLength(2)
		expect(echoed.map((item) => item.update)).toMatchObject([
			{
				content: { type: "text", text: "expanded source" },
			},
			{
				content: { type: "text", text: "/skill:review" },
			},
		])
	})

	// Arms a turn that hangs until abort() runs — emulating a still-running
	// turn when session/cancel arrives. onAbort runs inside abortImpl after
	// the hang flag flips, while prompt() is still parked.
	function armHangingTurn(onAbort?: () => void): void {
		let cancelSeen = false
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			while (!cancelSeen) await delay(5)
			fake.emit(agentEnd())
		}
		fake.abortImpl = async () => {
			cancelSeen = true
			onAbort?.()
		}
	}

	// Regression: cancel() must drain the queue BEFORE awaiting the abort.
	// pi-mono chains queued steering messages into the running prompt —
	// session.prompt() resolves only after all chained calls — so awaiting
	// abort() first lets every queued steer self-deliver into history one
	// reply at a time (observed in dogfooding: steers landing +3.7s/+10.9s
	// after the abort, each with a full reply). The fake's abortImpl
	// emulates that chaining by delivering whatever is still pending.
	it("never delivers queued steers after cancel", async () => {
		// Emulate pi-mono's steering chain: a waiting abort() gives every
		// still-queued steer time to deliver into the session's history.
		armHangingTurn(() => {
			for (const text of fake.pendingSteers) {
				fake.emulatedHistory.push(text)
			}
		})

		const promptP = agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "t1" }],
		})
		await delay(10)
		await fake.steer("t2")
		await fake.steer("t3")

		await agent.cancel({ sessionId })

		const result = await promptP
		expect(result.stopReason).toBe("cancelled")
		expect(fake.emulatedHistory).toEqual([])
		expect(fake.order).toEqual(["clearQueue", "abort"])
	})

	// If session.prompt throws (pre-turn validation, config error, etc.), the
	// outer RPC promise must reject — not hang — regardless of whether any
	// events were emitted before the throw.
	it("rejects the outer prompt when session.prompt throws", async () => {
		fake.promptImpl = async () => {
			throw new Error("no model configured")
		}

		await expect(agent.prompt({ sessionId, prompt: [{ type: "text", text: "x" }] })).rejects.toThrow(
			/no model configured/,
		)
	})

	// Chained continues: cycle 1 succeeds but cycle 2's agent.continue() throws
	// a non-abort error (e.g. context overflow during compaction retry). The
	// .catch() handler must propagate the error since cancelled is false — the
	// client sees a JSON-RPC error, not a silent end_turn that hides the failure.
	it("rejects the outer prompt when a chained agent.continue() throws a non-abort error", async () => {
		fake.promptImpl = async () => {
			// Cycle 1 — completes normally.
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "text_delta",
					delta: "partial",
					contentIndex: 0,
					partial: {} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit(agentEnd())
			await delay(5)
			// Cycle 2 — blows up.
			fake.emit({ type: "agent_start" })
			throw new Error("context window overflow during compaction")
		}

		await expect(agent.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] })).rejects.toThrow(
			/context window overflow during compaction/,
		)
	})

	// shutdown() must not leave pending PromptResponse promises dangling.
	// When the caller awaits shutdown (e.g. runAcpMode's finally after
	// conn.closed resolves) an in-flight turn must be rejected so the prompt
	// caller's await settles rather than hanging until process exit.
	it("rejects in-flight turns when shutdown() is called", async () => {
		let resumePrompt!: () => void
		const pending = new Promise<void>((resolve) => {
			resumePrompt = resolve
		})
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			await pending // never resolves on its own in this test
		}

		const promptP = agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "hang forever" }],
		})
		// Pre-attach catch handler so the rejection fires synchronously during
		// shutdown without landing as an unhandled rejection.
		const caught = promptP.catch((err) => err)
		// Arm the turn.
		await delay(10)

		await agent.shutdown()
		const err = await caught
		expect(err).toBeInstanceOf(Error)
		expect((err as Error).message).toMatch(/shutting down/)
		// Cleanup the dangling promptImpl.
		resumePrompt()
		expect(fake.disposed).toBe(true)
	})

	// Agent shutdown (conn closed / signal) drops queued steers too — report
	// them with reason "shutdown" alongside disposing the session records.
	it("notifies the client about dropped steers when shutdown() runs", async () => {
		const { conn: recordingConn, extNotifications } = createRecordingConnection()
		const localAgent = new KimchiAcpAgent(recordingConn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const res = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })

		await fake.steer("steer before shutdown")
		await localAgent.shutdown()

		expect(extNotifications).toContainEqual({
			method: "_kimchi.dev/queue_dropped",
			params: {
				sessionId: res.sessionId,
				reason: "shutdown",
				steering: ["steer before shutdown"],
				followUp: [],
			},
		})
	})

	// session/close with a live turn drops queued steers as well — same
	// dropped-steer notification, reason "shutdown".
	it("notifies the client about dropped steers when closing a session with a live turn", async () => {
		const { conn: recordingConn, updates, extNotifications } = createRecordingConnection()
		const localAgent = new KimchiAcpAgent(recordingConn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const res = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })
		const localSessionId = res.sessionId

		let closeSeen = false
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			while (!closeSeen) await delay(5)
			fake.emit(agentEnd())
		}
		fake.abortImpl = async () => {
			closeSeen = true
		}

		const promptP = localAgent.prompt({
			sessionId: localSessionId,
			prompt: [{ type: "text", text: "run forever" }],
		})
		await delay(10)

		await fake.steer("steer before close")
		await localAgent.unstable_closeSession({ sessionId: localSessionId })

		const result = await promptP
		expect(result.stopReason).toBe("cancelled")

		expect(updates.some((u) => u.update.sessionUpdate === "user_message_chunk")).toBe(false)
		expect(extNotifications).toContainEqual({
			method: "_kimchi.dev/queue_dropped",
			params: {
				sessionId: localSessionId,
				reason: "shutdown",
				steering: ["steer before close"],
				followUp: [],
			},
		})
	})

	// Misbehaving client sends a block type our capabilities declared as
	// unsupported (image/audio/embeddedContext). The server drops it silently
	// from the text payload but must warn on stderr so a dev debugging the
	// resulting empty-turn sees what happened. Warn exactly once per type.
	it("warns once on stderr for unsupported prompt block types", async () => {
		const writes: string[] = []
		const origWrite = process.stderr.write.bind(process.stderr)
		// biome-ignore lint/suspicious/noExplicitAny: test-only stderr capture
		;(process.stderr.write as any) = (chunk: string | Uint8Array) => {
			writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
			return true
		}
		try {
			const r1 = await agent.prompt({
				sessionId,
				// biome-ignore lint/suspicious/noExplicitAny: unsupported block on purpose
				prompt: [{ type: "audio" as any, data: "x" } as any],
			})
			expect(r1.stopReason).toBe("end_turn")
			// Second call with same unsupported type: no new warning (deduped).
			const r2 = await agent.prompt({
				sessionId,
				// biome-ignore lint/suspicious/noExplicitAny: unsupported block on purpose
				prompt: [{ type: "audio" as any, data: "y" } as any],
			})
			expect(r2.stopReason).toBe("end_turn")
			// New unsupported type: warns again.
			const r3 = await agent.prompt({
				sessionId,
				// biome-ignore lint/suspicious/noExplicitAny: unsupported block on purpose
				prompt: [{ type: "embeddedContext" as any, data: "z" } as any],
			})
			expect(r3.stopReason).toBe("end_turn")
		} finally {
			process.stderr.write = origWrite
		}
		const matches = writes.filter((w) => w.includes("acp prompt: dropping"))
		expect(matches).toHaveLength(2)
		expect(matches.some((w) => w.includes("audio block"))).toBe(true)
		expect(matches.some((w) => w.includes("embeddedContext block"))).toBe(true)
	})

	// Image blocks are supported when model supports vision: they should be
	// extracted and passed to session.prompt() without warnings.
	it("accepts image blocks when model supports vision", async () => {
		fake.model = {
			provider: "test",
			id: "vision-model",
			input: ["text", "image"],
		}
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			await delay(5)
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({
			sessionId,
			prompt: [
				{ type: "text", text: "describe this image" },
				{ type: "image", data: "base64data", mimeType: "image/png" },
			],
		})
		expect(result.stopReason).toBe("end_turn")
		// Verify images were passed to session.prompt
		expect(fake.lastPromptImages).toHaveLength(1)
		expect(fake.lastPromptImages?.[0]).toMatchObject({
			type: "image",
			data: "base64data",
			mimeType: "image/png",
		})
	})

	// Image blocks on a text-only model: the turn is BLOCKED — nothing reaches
	// the session, so no model turn is spent answering a prompt that is missing
	// its attached context. The client receives exactly one warning chunk, with
	// its own message id namespace and a trailing blank line.
	it("blocks the turn when the model has no vision support", async () => {
		const {
			agent: dropAgent,
			fake: dropFake,
			updates,
			sessionId: sid,
		} = await startRecordingSession({
			provider: "test",
			id: "text-only-model",
			input: ["text"],
		})

		const writes: string[] = []
		const origWrite = process.stderr.write.bind(process.stderr)
		// biome-ignore lint/suspicious/noExplicitAny: test-only stderr capture
		;(process.stderr.write as any) = (chunk: string | Uint8Array) => {
			writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
			return true
		}

		try {
			const result = await dropAgent.prompt({
				sessionId: sid,
				prompt: [
					{ type: "text", text: "describe these images" },
					{ type: "image", data: "base64data1", mimeType: "image/png" },
					{ type: "image", data: "base64data2", mimeType: "image/png" },
				],
			})
			expect(result.stopReason).toBe("refusal")
		} finally {
			process.stderr.write = origWrite
		}

		// Nothing reaches the session: no model turn is spent on the blocked prompt.
		expect(dropFake.promptCalls).toHaveLength(0)
		// The stderr diagnostic fires once for the turn, with the image count.
		const matches = writes.filter((w) => w.includes("acp prompt: refusing prompt with 2 images"))
		expect(matches).toHaveLength(1)

		// The client-visible warning is the turn's only chunk.
		const chunks = messageChunks(updates)
		expect(chunks).toHaveLength(1)
		const warning = chunks[0]
		expect(warning.text).toContain("text-only-model does not accept image input")
		expect(warning.text).toContain("switch to a model with image support or remove the images and resend")
		// Trailing blank line so clients that concatenate chunks render the
		// warning as its own paragraph.
		expect(warning.text.endsWith("\n\n")).toBe(true)
		// The warning id never collides with the session's km.* block ids.
		expect(warning.messageId).toMatch(/^km\./)
	})

	// The warning is per-turn: the old connection-level dedupe left every drop
	// after the first fully invisible to the client.
	it("warns once per blocked turn, with a fresh message id each turn", async () => {
		const {
			agent: dropAgent,
			fake: dropFake,
			updates,
			sessionId: sid,
		} = await startRecordingSession({
			provider: "test",
			id: "text-only-model",
			input: ["text"],
		})

		for (let turn = 0; turn < 2; turn++) {
			const result = await dropAgent.prompt({
				sessionId: sid,
				prompt: [
					{ type: "text", text: "describe this image" },
					{ type: "image", data: "base64data", mimeType: "image/png" },
				],
			})
			expect(result.stopReason).toBe("refusal")
		}

		// Both turns were blocked before reaching the session.
		expect(dropFake.promptCalls).toHaveLength(0)

		const warnings = messageChunks(updates).filter((chunk) => chunk.text.includes("does not accept image input"))
		expect(warnings).toHaveLength(2)
		expect(warnings[0].text).toBe(warnings[1].text)
		expect(warnings[0].messageId).not.toBe(warnings[1].messageId)
	})

	// An image-only prompt on a text-only model follows the same blocked-turn
	// path: the warning chunk goes out, the turn ends, and the user is never
	// left with a silently empty turn.
	it("blocks an image-only prompt on a text-only model", async () => {
		const {
			agent: dropAgent,
			fake: dropFake,
			updates,
			sessionId: sid,
		} = await startRecordingSession({
			provider: "test",
			id: "text-only-model",
			input: ["text"],
		})

		const result = await dropAgent.prompt({
			sessionId: sid,
			prompt: [{ type: "image", data: "base64data", mimeType: "image/png" }],
		})
		expect(result.stopReason).toBe("refusal")
		// Nothing reaches the session — the turn is fully handled server-side.
		expect(dropFake.promptCalls).toHaveLength(0)

		const warnings = messageChunks(updates).filter((chunk) => chunk.text.includes("does not accept image input"))

		expect(warnings).toHaveLength(1)
		expect(warnings[0].text).toContain("remove the image and resend")
		// The warning is harness-synthesized, not a model response: it carries
		// no model-attribution _meta (docs/acp-model-attribution.md scopes
		// attribution to model responses). Frozen by assertion, not accident.
		expect(updates.find((u) => u.update.sessionUpdate === "agent_message_chunk")?.update._meta).toBeUndefined()
	})

	// Auto-routed models (kimchi-dev/auto*) have text-only descriptors but
	// image-capable backends; the raw `input.includes("image")` check wrongly
	// dropped their images. The shared modelSupportsImages capability keeps them.
	it("keeps image blocks for auto-routed models with text-only descriptors", async () => {
		const {
			agent: autoAgent,
			fake: autoFake,
			updates,
			sessionId: sid,
		} = await startRecordingSession({
			provider: "kimchi-dev",
			id: "auto",
			input: ["text"],
		})
		autoFake.promptImpl = async () => {
			autoFake.emit({ type: "agent_start" })
			await delay(5)
			autoFake.emit(agentEnd())
		}

		const result = await autoAgent.prompt({
			sessionId: sid,
			prompt: [
				{ type: "text", text: "describe this image" },
				{ type: "image", data: "base64data", mimeType: "image/png" },
			],
		})
		expect(result.stopReason).toBe("end_turn")
		// Images flow through to session.prompt — no drop, no warning.
		expect(autoFake.lastPromptImages).toHaveLength(1)
		expect(autoFake.lastPromptImages?.[0]).toMatchObject({
			type: "image",
			data: "base64data",
			mimeType: "image/png",
		})
		expect(messageChunks(updates).filter((chunk) => chunk.text.includes("does not accept image input"))).toHaveLength(0)
	})

	it("stops a Kimi prompt on credential-sync failure without requesting sign-in", async () => {
		const {
			agent: localAgent,
			fake: localFake,
			sessionId: sid,
		} = await startRecordingSession({
			provider: "kimchi-dev/openai",
			id: "test-model",
			input: ["text"],
		})
		vi.mocked(prepareActivePromptKimchiCredential).mockResolvedValueOnce("credential_sync_failed")

		await expect(
			localAgent.prompt({ sessionId: sid, prompt: [{ type: "text", text: "hello" }] }),
		).rejects.toMatchObject({
			code: -32603,
			message:
				"Internal error: OAuth refresh succeeded, but the active credential could not be saved. Retry this prompt; sign-in is not required.",
		})
		expect(localFake.promptCalls).toHaveLength(0)
	})

	// Defensive: once a turn is finalized (short-circuit, shutdown, cancel),
	// stray tool_execution_{start,end} must not emit tool_call notifications
	// to the client. Clients would otherwise see tool activity on a turn they
	// consider complete. Checked alongside the existing agent_end drop test.
	it("drops stray tool_execution_start/end after a short-circuited turn", async () => {
		const localFake = new FakeAgentSession("session-tool-late")
		const factory: AcpSessionFactory = async () => asSession(localFake)
		const { conn, updates } = createRecordingConnection()
		const localAgent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		const { sessionId: sid } = await localAgent.newSession({
			cwd: "/tmp",
			mcpServers: [],
		})

		localFake.promptImpl = async () => {
			// Short-circuit: no events.
		}
		const result = await localAgent.prompt({
			sessionId: sid,
			prompt: [{ type: "text", text: "/help" }],
		})
		expect(result.stopReason).toBe("end_turn")
		const updatesBefore = updates.length

		// Stray tool events arrive after finalization — must be dropped.
		localFake.emit({
			type: "tool_execution_start",
			toolCallId: "tc-late",
			toolName: "bash",
			args: { command: "late" },
		})
		localFake.emit({
			type: "tool_execution_end",
			toolCallId: "tc-late",
			toolName: "bash",
			result: { content: [{ type: "text", text: "late" }] },
			isError: false,
		})
		expect(updates.length).toBe(updatesBefore)
	})

	// Defensive: a late agent_end arriving after the short-circuit path has
	// already finalized must be a no-op, not a crash or double-resolve.
	it("ignores a late agent_end after a short-circuited turn", async () => {
		fake.promptImpl = async () => {
			// No events.
		}
		const result = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "/help" }],
		})
		expect(result.stopReason).toBe("end_turn")

		// Stray agent_end arrives later (shouldn't happen in production, but
		// the guard in onSessionEvent must keep us safe either way).
		expect(() => fake.emit(agentEnd())).not.toThrow()
	})

	it("emits a usage_update notification with used/size after a turn resolves", async () => {
		const { conn, updates } = createRecordingConnection()
		const localFake = new FakeAgentSession("session-usage")
		localFake.model = {
			provider: "test",
			id: "m",
			name: "M",
			input: ["text"],
			contextWindow: 200_000,
		}
		localFake.contextUsage = { tokens: 50_000, contextWindow: 200_000, percent: 25 }
		localFake.sessionStats = {
			tokens: { input: 10_000, output: 5_000, cacheRead: 0, cacheWrite: 0, total: 15_000 },
			cost: 0,
		}
		const localAgent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(localFake),
		})
		const { sessionId: sid } = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })

		localFake.promptImpl = async () => {
			localFake.emit({ type: "agent_start" })
			localFake.emit(agentEnd())
		}
		const result = await localAgent.prompt({
			sessionId: sid,
			prompt: [{ type: "text", text: "hi" }],
		})
		expect(result.stopReason).toBe("end_turn")

		const usageUpdates = updates.filter(
			(u) => (u.update as { sessionUpdate?: string }).sessionUpdate === "usage_update",
		)
		expect(usageUpdates).toHaveLength(1)
		expect(usageUpdates[0].sessionId).toBe(sid)
		expect((usageUpdates[0].update as { used: number; size: number }).used).toBe(50_000)
		expect((usageUpdates[0].update as { used: number; size: number }).size).toBe(200_000)
	})

	it("does not emit usage_update when getContextUsage tokens is null (post-compaction)", async () => {
		const { conn, updates } = createRecordingConnection()
		const localFake = new FakeAgentSession("session-usage-fallback")
		localFake.model = {
			provider: "test",
			id: "m",
			name: "M",
			input: ["text"],
			contextWindow: 128_000,
		}
		localFake.contextUsage = { tokens: null, contextWindow: 128_000, percent: null }
		localFake.sessionStats = {
			tokens: { input: 8_000, output: 2_000, cacheRead: 0, cacheWrite: 0, total: 10_000 },
			cost: 0,
		}
		const localAgent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(localFake),
		})
		const { sessionId: sid } = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })

		localFake.promptImpl = async () => {
			localFake.emit({ type: "agent_start" })
			localFake.emit(agentEnd())
		}
		const result = await localAgent.prompt({
			sessionId: sid,
			prompt: [{ type: "text", text: "hi" }],
		})
		expect(result.stopReason).toBe("end_turn")

		const usageUpdates = updates.filter(
			(u) => (u.update as { sessionUpdate?: string }).sessionUpdate === "usage_update",
		)
		// Per the issue doc: skip when tokens is null — no fallback to getSessionStats.
		expect(usageUpdates).toHaveLength(0)
	})

	it("does not emit usage_update when size is unavailable (no contextWindow)", async () => {
		const { conn, updates } = createRecordingConnection()
		const localFake = new FakeAgentSession("session-usage-no-size")
		localFake.model = { provider: "test", id: "m", name: "M", input: ["text"] }
		localFake.contextUsage = undefined
		localFake.sessionStats = {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
		}
		const localAgent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(localFake),
		})
		const { sessionId: sid } = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })

		localFake.promptImpl = async () => {
			localFake.emit({ type: "agent_start" })
			localFake.emit(agentEnd())
		}
		const result = await localAgent.prompt({
			sessionId: sid,
			prompt: [{ type: "text", text: "hi" }],
		})
		expect(result.stopReason).toBe("end_turn")

		const usageUpdates = updates.filter(
			(u) => (u.update as { sessionUpdate?: string }).sessionUpdate === "usage_update",
		)
		expect(usageUpdates).toHaveLength(0)
	})

	// Resource safety on the newSession error path: if subscribe (or any step
	// between factory-returns-session and sessions.set) throws, the live session
	// must be disposed — nothing else will ever clean it up.
	it("disposes the session if subscribe throws during newSession", async () => {
		const leaky = new FakeAgentSession("session-leak")
		leaky.subscribe = () => {
			throw new Error("subscribe boom")
		}
		const factory: AcpSessionFactory = async () => asSession(leaky)
		const localAgent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})

		await expect(localAgent.newSession({ cwd: "/tmp", mcpServers: [] })).rejects.toThrow(/subscribe boom/)
		expect(leaky.disposed).toBe(true)
		// Extensions bind before subscribe fails, so the failure path must
		// still emit session_shutdown before dispose (vault eviction).
		expect(leaky.lifecycleEvents).toEqual(["session_shutdown", "disposed"])
	})

	it("unregisters the ACP permission prompter if bindExtensions throws during newSession", async () => {
		const leaky = new FakeAgentSession("session-bind-leak")
		leaky.bindExtensionsImpl = async () => {
			throw new Error("bind boom")
		}
		const factory: AcpSessionFactory = async () => asSession(leaky)
		const localAgent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})

		await expect(localAgent.newSession({ cwd: "/tmp", mcpServers: [] })).rejects.toThrow(/bind boom/)
		expect(leaky.disposed).toBe(true)
		expect(getAcpPrompter("session-bind-leak")).toBeUndefined()
	})

	it("registers an ACP permission prompter that maps allow_once through requestPermission", async () => {
		const requests: RequestPermissionRequest[] = []
		const conn = {
			notify: async (_method: string, _params: unknown) => {},
			request: async (_method: string, params: RequestPermissionRequest) => {
				requests.push(params)
				return { outcome: { outcome: "selected", optionId: "choice-0" } }
			},
		} as unknown as AgentContext
		const localFake = new FakeAgentSession("session-permission")
		const localAgent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(localFake),
		})
		await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })

		const prompter = getAcpPrompter("session-permission")
		expect(prompter).toBeDefined()
		const result = await prompter?.request({
			toolCallId: "tc-permission",
			toolName: "bash",
			input: { command: "touch allowed.txt" },
			choices: [
				{ kind: "allow-once", label: "Allow once" },
				{ kind: "deny", label: "Deny" },
			],
		})

		expect(result).toEqual({ kind: "allow-once" })
		expect(requests).toHaveLength(1)
		expect(requests[0]).toMatchObject({
			sessionId: "session-permission",
			toolCall: {
				toolCallId: "kt.bash.0",
				title: "touch allowed.txt",
				kind: "execute",
				status: "pending",
				rawInput: { command: "touch allowed.txt" },
				_meta: { piToolCallId: "tc-permission" },
			},
			options: [
				{ optionId: "choice-0", name: "Allow once", kind: "allow_once" },
				{ optionId: "choice-1", name: "Deny", kind: "reject_once" },
			],
		})
		expect(requests[0].toolCall).not.toHaveProperty("sessionUpdate")

		await localAgent.shutdown()
		expect(getAcpPrompter("session-permission")).toBeUndefined()
	})

	it("maps ACP permission cancellation to a client-denial outcome", async () => {
		const requests: RequestPermissionRequest[] = []
		const conn = {
			notify: async (_method: string, _params: unknown) => {},
			request: async (_method: string, params: RequestPermissionRequest) => {
				requests.push(params)
				return {
					outcome: { outcome: "cancelled" },
				}
			},
		} as unknown as AgentContext
		const localFake = new FakeAgentSession("session-permission-cancel")
		const localAgent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(localFake),
		})
		await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })

		const prompter = getAcpPrompter("session-permission-cancel")
		const result = await prompter?.request({
			toolCallId: "tc-cancel",
			toolName: "write",
			input: { path: "/tmp/out.txt", content: "x" },
			choices: [{ kind: "allow-once", label: "Allow once" }],
		})

		// A cancelled permission response is the CLIENT denying (headless
		// hosts cancel fail-safe) — it must NOT report "aborted", which the
		// permission gate's re-evaluation loop treats as "mode changed,
		// retry", looping to its cap and failing with the misleading
		// "Permission mode changed too many times during prompt".
		expect(result).toEqual({ kind: "denied-by-client" })
		expect(requests).toHaveLength(1)

		const abort = new AbortController()
		abort.abort()
		const skippedResult = await prompter?.request({
			toolCallId: "tc-cancel-retry",
			toolName: "write",
			input: { path: "/tmp/out.txt", content: "x" },
			choices: [{ kind: "allow-once", label: "Allow once" }],
			signal: abort.signal,
		})

		// A true abort (the request signal fired, e.g. turn cancelled) still
		// reports aborted — that remains the re-evaluate/mode-change path.
		expect(skippedResult).toEqual({ kind: "aborted" })
		expect(requests).toHaveLength(1)
		await localAgent.shutdown()
	})

	it("closes a live session and unregisters its ACP permission prompter", async () => {
		const ownPrompter = getAcpPrompter(sessionId)
		expect(ownPrompter).toBeDefined()

		await agent.unstable_closeSession({ sessionId })

		expect(fake.disposed).toBe(true)
		// The OWN prompter is unwound from the multi-owner slot; what's
		// visible afterwards may be ANOTHER same-id attach's object (only
		// test-suite id reuse produces that here) — but never ours.
		expect(getAcpPrompter(sessionId)).not.toBe(ownPrompter)
		await expect(
			agent.prompt({
				sessionId,
				prompt: [{ type: "text", text: "hello" }],
			}),
		).rejects.toMatchObject({ code: -32602 })
	})

	it("cancels an in-flight turn when closing a session", async () => {
		let releasePrompt!: () => void
		const promptReleased = new Promise<void>((resolve) => {
			releasePrompt = resolve
		})
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			await promptReleased
		}

		const result = agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "hello" }],
		})
		await delay(0)
		await agent.unstable_closeSession({ sessionId })
		releasePrompt()

		await expect(result).resolves.toEqual({ stopReason: "cancelled" })
		expect(fake.aborted).toBe(true)
		expect(fake.disposed).toBe(true)
	})

	it("keeps a same-id reload isolated while close awaits abort", async () => {
		const sid = "session-close-reload"
		const oldFake = new FakeAgentSession(sid)
		const newFake = new FakeAgentSession(sid)
		const { conn, updates } = createRecordingConnection()
		let loaderCalls = 0
		let releaseOldPrompt!: () => void
		const oldPromptReleased = new Promise<void>((resolve) => {
			releaseOldPrompt = resolve
		})
		let releaseNewPrompt!: () => void
		const newPromptReleased = new Promise<void>((resolve) => {
			releaseNewPrompt = resolve
		})
		let markNewPromptStarted!: () => void
		const newPromptStarted = new Promise<void>((resolve) => {
			markNewPromptStarted = resolve
		})
		let newPrompt: Promise<unknown> | undefined
		const localAgent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(oldFake),
			sessionLoader: async () => {
				loaderCalls++
				return asSession(newFake)
			},
		})

		oldFake.promptImpl = async () => {
			oldFake.emit({ type: "agent_start" })
			await oldPromptReleased
		}
		newFake.promptImpl = async () => {
			newFake.emit({ type: "agent_start" })
			markNewPromptStarted()
			await newPromptReleased
			newFake.emit(agentEnd())
		}
		oldFake.abortImpl = async () => {
			await localAgent.loadSession({
				sessionId: sid,
				cwd: "/tmp",
				mcpServers: [],
			})
			newPrompt = localAgent.prompt({
				sessionId: sid,
				prompt: [{ type: "text", text: "new turn" }],
			})
			await newPromptStarted
			oldFake.emit({
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", delta: "stale old event" },
			} as unknown as AgentSessionEvent)
			releaseNewPrompt()
		}

		await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })
		const oldPrompt = localAgent.prompt({
			sessionId: sid,
			prompt: [{ type: "text", text: "old turn" }],
		})
		await delay(0)

		await localAgent.unstable_closeSession({ sessionId: sid })
		releaseOldPrompt()

		await expect(oldPrompt).resolves.toEqual({ stopReason: "cancelled" })
		await expect(newPrompt).resolves.toEqual({ stopReason: "end_turn" })
		expect(loaderCalls).toBe(1)
		expect(getAcpPrompter(sid)).toBeDefined()
		expect(
			updates.some(
				(u) =>
					u.update.sessionUpdate === "agent_message_chunk" &&
					(u.update as { content: { text: string } }).content.text === "stale old event",
			),
		).toBe(false)

		await localAgent.shutdown()
	})

	it("passes newSession MCP servers to the session factory", async () => {
		const factoryCalled = { count: 0 }
		let receivedServers: NewSessionRequest["mcpServers"] | undefined
		const factory: AcpSessionFactory = async (params) => {
			factoryCalled.count++
			receivedServers = params.mcpServers
			return asSession(new FakeAgentSession("with-mcp"))
		}
		const localAgent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		const mcpServers: NewSessionRequest["mcpServers"] = [{ name: "x", command: "x", args: [], env: [] }]
		const res = await localAgent.newSession({
			cwd: "/tmp",
			mcpServers,
		})
		expect(res.sessionId).toBe("with-mcp")
		expect(factoryCalled.count).toBe(1)
		expect(receivedServers).toEqual(mcpServers)
	})

	// Empty array is fine — equivalent to "no per-session servers requested".
	it("accepts newSession with empty mcpServers array", async () => {
		const localFake = new FakeAgentSession("empty-mcp")
		const factory: AcpSessionFactory = async () => asSession(localFake)
		const localAgent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		const res = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })
		expect(res.sessionId).toBe("empty-mcp")
	})

	// If the factory itself throws (e.g. bindExtensions failure in the default
	// factory), newSession must propagate the error — the factory owns disposal
	// of anything it allocated before throwing.
	it("propagates errors thrown by the session factory", async () => {
		const throwing: AcpSessionFactory = async () => {
			throw new Error("factory refused")
		}
		const localAgent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: throwing,
		})

		await expect(localAgent.newSession({ cwd: "/tmp", mcpServers: [] })).rejects.toThrow(/factory refused/)
	})

	// Two sessions run prompts concurrently; each turn must finalize against
	// its own agent_end. The slower session must not block the faster one.
	it("isolates turn state across parallel sessions", async () => {
		const fakeA = new FakeAgentSession("session-a")
		const fakeB = new FakeAgentSession("session-b")
		const fakes = [fakeA, fakeB]
		let i = 0
		const rotating: AcpSessionFactory = async () => asSession(fakes[i++] ?? fakes[fakes.length - 1])
		const parallelAgent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: rotating,
		})
		const a = await parallelAgent.newSession({ cwd: "/tmp/a", mcpServers: [] })
		const b = await parallelAgent.newSession({ cwd: "/tmp/b", mcpServers: [] })
		expect(a.sessionId).not.toBe(b.sessionId)

		fakeA.promptImpl = async () => {
			fakeA.emit({ type: "agent_start" })
			await delay(5)
			setTimeout(() => fakeA.emit(agentEnd()), 60)
		}
		fakeB.promptImpl = async () => {
			fakeB.emit({ type: "agent_start" })
			await delay(5)
			setTimeout(() => fakeB.emit(agentEnd()), 10)
		}

		const [resA, resB] = await Promise.all([
			parallelAgent.prompt({
				sessionId: a.sessionId,
				prompt: [{ type: "text", text: "a" }],
			}),
			parallelAgent.prompt({
				sessionId: b.sessionId,
				prompt: [{ type: "text", text: "b" }],
			}),
		])
		expect(resA.stopReason).toBe("end_turn")

		expect(resB.stopReason).toBe("end_turn")
	})
})

// Usage reporting (issue #03): the ACP server accumulates pi-ai Usage across
// pi-mono's chained prompt/continue calls — each chain step emits its own
// assistant message_end with its own usage object — folds the sum into the
// (experimental) PromptResponse.usage, and pairs assistant message_end
// events with usage_update sessionUpdates mapped from
// session.getContextUsage(). Both pieces are gated: PromptResponse.usage is
// omitted when the turn collected no usage, and usage_update is skipped when
// the estimate is undefined or its token count is null (post-compaction).
describe("KimchiAcpAgent usage reporting", () => {
	let fake: FakeAgentSession
	let agent: KimchiAcpAgent
	let sessionId: string
	let updates: SessionNotification[]

	beforeEach(async () => {
		fake = new FakeAgentSession("session-usage")
		const { conn, updates: rec } = createRecordingConnection()
		updates = rec
		agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		sessionId = res.sessionId
	})

	const usageUpdates = () => updates.filter((u) => u.update.sessionUpdate === "usage_update")

	// Builds the assistant message_end event pi-mono emits after an LLM
	// response. totalTokens is computed the way providers do (pi-ai 0.84
	// Usage docs): input + output + cacheRead + cacheWrite, where `reasoning`
	// is a subset of `output` and must never be re-added.
	function assistantUsageEvent(usage: {
		input: number
		output: number
		cacheRead?: number
		cacheWrite?: number
		reasoning?: number
	}): AgentSessionEvent {
		const cacheRead = usage.cacheRead ?? 0
		const cacheWrite = usage.cacheWrite ?? 0
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "reply" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude",
			usage: {
				input: usage.input,
				output: usage.output,
				cacheRead,
				cacheWrite,
				...(usage.reasoning !== undefined ? { reasoning: usage.reasoning } : {}),
				totalTokens: usage.input + usage.output + cacheRead + cacheWrite,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		}
		return { type: "message_end", message }
	}

	it("sums pi-ai usage across chained assistant messages into PromptResponse.usage", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantUsageEvent({ input: 100, output: 20, cacheRead: 5, cacheWrite: 3, reasoning: 7 }))
			// Second chain step (e.g. agent.continue after a tool call or follow-up).
			fake.emit(assistantUsageEvent({ input: 50, output: 10, cacheRead: 2, cacheWrite: 1, reasoning: 3 }))
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })

		expect(result.stopReason).toBe("end_turn")
		expect(result.usage).toEqual({
			inputTokens: 150,
			outputTokens: 30,
			cachedReadTokens: 7,
			cachedWriteTokens: 4,
			thoughtTokens: 10,
			// msg1: 100+20+5+3=128, msg2: 50+10+2+1=63 — reasoning (7, 3) is a
			// subset of output and must not be double-counted.
			totalTokens: 191,
		})
	})

	it("omits thoughtTokens when no provider reported a reasoning count", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantUsageEvent({ input: 100, output: 20 }))
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })

		expect(result.usage?.inputTokens).toBe(100)
		expect(result.usage?.outputTokens).toBe(20)
		expect(result.usage).not.toHaveProperty("thoughtTokens")
	})

	it("emits usage_update with size/used on assistant message_end and again at turn end", async () => {
		fake.contextUsage = { tokens: 1234, contextWindow: 200000, percent: 0.617 }
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantUsageEvent({ input: 100, output: 20 }))
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })

		const usage = usageUpdates()
		// One live update on the assistant message_end, one final update at
		// finalizeTurn — both reflect the same getContextUsage() snapshot here.
		expect(usage).toHaveLength(2)
		expect(usage[0].sessionId).toBe(sessionId)
		expect(usage[1].sessionId).toBe(sessionId)
		for (const u of usage) {
			expect(u.update).toMatchObject({ sessionUpdate: "usage_update", size: 200000, used: 1234 })
		}
		// PromptResponse.usage is independent of the context-window estimate.
		expect(result.usage?.inputTokens).toBe(100)
	})

	it("refreshes the context indicator after each chained assistant message", async () => {
		fake.contextUsage = { tokens: 1234, contextWindow: 200000, percent: 0.617 }
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantUsageEvent({ input: 100, output: 20, cacheRead: 5, cacheWrite: 3 }))
			// Second chain step (e.g. agent.continue after a tool call).
			fake.emit(assistantUsageEvent({ input: 50, output: 10, cacheRead: 2, cacheWrite: 1 }))
			fake.emit(agentEnd())
		}

		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })

		// One usage_update per assistant message_end (2), plus the final
		// turn-end emission — the indicator follows the turn live instead of
		// updating only once at the end.
		expect(usageUpdates()).toHaveLength(3)
	})

	it("attaches cumulative lifetime usage totals to usage_update _meta", async () => {
		fake.contextUsage = { tokens: 1234, contextWindow: 200000, percent: 0.617 }
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantUsageEvent({ input: 100, output: 20, cacheRead: 5, cacheWrite: 3 }))
			fake.emit(assistantUsageEvent({ input: 50, output: 10, cacheRead: 2, cacheWrite: 1 }))
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })

		const usage = usageUpdates()
		// One per assistant message_end (2), plus the final turn-end emission.
		expect(usage).toHaveLength(3)
		// Each snapshot carries the cumulative lifetime totals so far — clients
		// derive per-notification deltas from consecutive snapshots.
		expect(usage[0]._meta?.[ACP_LIFETIME_USAGE_META_KEY]).toEqual({
			input: 100,
			output: 20,
			cacheRead: 5,
			cacheWrite: 3,
		})
		expect(usage[1]._meta?.[ACP_LIFETIME_USAGE_META_KEY]).toEqual({
			input: 150,
			output: 30,
			cacheRead: 7,
			cacheWrite: 4,
		})
		// The turn-end emission carries the same final totals.
		expect(usage[2]._meta?.[ACP_LIFETIME_USAGE_META_KEY]).toEqual({
			input: 150,
			output: 30,
			cacheRead: 7,
			cacheWrite: 4,
		})
		// PromptResponse.usage equals the last cumulative snapshot — a client
		// tracking _meta deltas owes nothing extra when the prompt resolves.
		expect(result.usage).toEqual({
			inputTokens: 150,
			outputTokens: 30,
			cachedReadTokens: 7,
			cachedWriteTokens: 4,
			totalTokens: 191,
		})
	})

	it("omits the _meta usage totals when no usage was collected", async () => {
		fake.contextUsage = { tokens: 1234, contextWindow: 200000, percent: 0.617 }
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(agentEnd())
		}

		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })

		const usage = usageUpdates()
		// Only the turn-end emission fires (contextUsage is set) — without any
		// usage-bearing message it must not advertise a _meta totals object.
		expect(usage).toHaveLength(1)
		expect(usage[0]._meta?.[ACP_LIFETIME_USAGE_META_KEY]).toBeUndefined()
	})

	it("skips usage_update when getContextUsage returns undefined", async () => {
		fake.contextUsage = undefined
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantUsageEvent({ input: 100, output: 20 }))
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })

		expect(usageUpdates()).toHaveLength(0)
		// Per-turn summing must not depend on the context-window estimate.
		expect(result.usage?.inputTokens).toBe(100)
	})

	it("skips usage_update when the context estimate has null tokens (post-compaction)", async () => {
		fake.contextUsage = { tokens: null, contextWindow: 200000, percent: null }
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantUsageEvent({ input: 100, output: 20 }))
			fake.emit(agentEnd())
		}

		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })

		expect(usageUpdates()).toHaveLength(0)
	})

	it("never emits usage_update during streaming (message_update deltas)", async () => {
		fake.contextUsage = { tokens: 500, contextWindow: 200000, percent: 0.25 }
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "text_delta",
					delta: "streaming ",
					contentIndex: 0,
					partial: {} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "text_delta",
					delta: "text",
					contentIndex: 0,
					partial: {} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })

		// Streaming chunks arrived, but no assistant message_end with usage
		// ever fired, so PromptResponse.usage is undefined. Exactly one
		// usage_update fires — the final emitUsageUpdate at turn end
		// (contextUsage is set); none in response to the deltas themselves.
		expect(updates.some((u) => u.update.sessionUpdate === "agent_message_chunk")).toBe(true)
		expect(result.usage).toBeUndefined()
		expect(usageUpdates()).toHaveLength(1)
	})

	it("omits PromptResponse.usage when the turn is cancelled before any assistant message", async () => {
		let cancelSeen = false
		fake.promptImpl = async () => {
			// Wait until cancel() runs so the turn context is marked cancelled
			// before promptImpl resolves.
			while (!cancelSeen) await delay(5)
		}
		fake.abortImpl = async () => {
			cancelSeen = true
		}

		const pending = agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })
		await delay(10)
		await agent.cancel({ sessionId })
		const result = await pending

		expect(result.stopReason).toBe("cancelled")
		expect(result.usage).toBeUndefined()
	})
})

// Post-compaction context refresh (docs/acp-compaction.md): a successful
// compaction — manual (_kimchi.dev/compact) or automatic threshold/overflow —
// rebuilds the context, so the client's usage gauge is stale the moment
// compaction_end lands, and getContextUsage().tokens stays null until the
// next LLM response after the compaction boundary. The server therefore
// emits a bare usage_update carrying the compaction_end event's own
// post-compaction estimate, positioned after the compaction_end activity
// notification, and stays silent on cancelled or failed compactions (the
// context did not change).
describe("KimchiAcpAgent post-compaction usage_update", () => {
	let fake: FakeAgentSession
	let agent: KimchiAcpAgent
	let sessionId: string
	let updates: SessionNotification[]
	let trace: Array<{ channel: "session-update" | "ext-notification"; label: string }>

	beforeEach(async () => {
		fake = new FakeAgentSession("session-post-compact-usage")
		const rec = createRecordingConnection()
		updates = rec.updates
		trace = rec.trace
		agent = new KimchiAcpAgent(rec.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		sessionId = res.sessionId
	})

	function compactionEndEvent(
		overrides: Partial<Extract<AgentSessionEvent, { type: "compaction_end" }>> = {},
	): AgentSessionEvent {
		return {
			type: "compaction_end",
			reason: "manual",
			result: {
				summary: "post-compaction summary",
				firstKeptEntryId: "entry-1",
				tokensBefore: 190_000,
				estimatedTokensAfter: 40_000,
			},
			aborted: false,
			willRetry: false,
			...overrides,
		}
	}

	const usageUpdates = () => updates.filter((u) => u.update.sessionUpdate === "usage_update")

	it("emits a bare usage_update after the compaction_end activity when compaction succeeds", () => {
		fake.emit({ type: "compaction_start", reason: "manual" })
		fake.emit(compactionEndEvent())

		const usage = usageUpdates()
		expect(usage).toHaveLength(1)
		expect(usage[0].sessionId).toBe(sessionId)
		// Bare payload — out-of-turn compaction has no lifetime usage for _meta,
		// and the count comes straight off the event's CompactionResult.
		expect(usage[0].update).toEqual({ sessionUpdate: "usage_update", used: 40_000, size: 200_000 })
		// Ordering contract: the value refresh lands after the lifecycle-end
		// notification so clients process compaction_end before the new count.
		const endIndex = trace.findIndex((t) => t.label === "_kimchi.dev/agent_activity:compaction_end")
		const usageIndex = trace.findIndex((t) => t.channel === "session-update" && t.label === "usage_update")
		expect(endIndex).toBeGreaterThanOrEqual(0)
		expect(usageIndex).toBeGreaterThan(endIndex)
		expect(fake.branch).not.toContainEqual(expect.objectContaining({ customType: ACP_COMPACTION_LIFECYCLE_ENTRY_TYPE }))
	})

	it("emits nothing when compaction is aborted", () => {
		fake.emit(compactionEndEvent({ result: undefined, aborted: true }))

		expect(usageUpdates()).toHaveLength(0)
	})

	it("emits nothing when compaction fails", () => {
		fake.emit(compactionEndEvent({ result: undefined, errorMessage: "Compaction failed: boom" }))

		expect(usageUpdates()).toHaveLength(0)
	})

	it("emits nothing when the event is aborted even with a result payload", () => {
		// Pins the `event.aborted` disjunct independently of the missing-result
		// disjunct: a result on an aborted event must not resurrect the emit.
		fake.emit(compactionEndEvent({ aborted: true }))

		expect(usageUpdates()).toHaveLength(0)
	})

	it("logs and stays silent when the context window is unknown", () => {
		// The window-missing guard is unreachable for a compaction that
		// succeeded (both pi compaction paths require a model) — the diagnostic
		// exists so a future pi shape change can't silently strand the client's
		// gauge with no trace of why the refresh never landed.
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
		onTestFinished(() => warnSpy.mockRestore())
		fake.contextUsage = undefined
		fake.emit(compactionEndEvent())

		expect(usageUpdates()).toHaveLength(0)
		expect(warnSpy).toHaveBeenCalledTimes(1)
		const message = String(warnSpy.mock.calls[0]?.[0])
		expect(message).toContain(sessionId)
		expect(message).toContain("context window unknown")
	})

	it("recomputes the estimate from session.messages when the payload omits the count", () => {
		// The fallback reproduces exactly what pi's estimateMessagesTokens
		// computes: a fold of the exported estimateTokens over the rebuilt
		// post-compaction message list. Deriving the expected value with that
		// same exported function pins the wiring (right source, right scope,
		// right function), not the formula — estimateMessagesTokens itself is
		// not root-exported (pi's exports map allows only "." and
		// "./rpc-entry"), so re-check the fold's parity with pi when upgrading
		// pi.
		const kept = [
			{ role: "user", content: [{ type: "text", text: "kept user turn" }] },
			{ role: "assistant", content: [{ type: "text", text: "kept assistant reply" }] },
		]
		fake.messages = kept
		fake.emit(
			compactionEndEvent({
				result: {
					summary: "post-compaction summary",
					firstKeptEntryId: "entry-1",
					tokensBefore: 190_000,
				},
			}),
		)

		const expected = kept.reduce((n, m) => n + estimateTokens(m as Parameters<typeof estimateTokens>[0]), 0)
		expect(expected).toBeGreaterThan(0)
		const usage = usageUpdates()
		expect(usage).toHaveLength(1)
		expect(usage[0].update).toMatchObject({ sessionUpdate: "usage_update", used: expected, size: 200_000 })
	})

	it("emits the refreshed count even while getContextUsage is in its null window", () => {
		// In-turn auto-compaction: pi nulls tokens until the next LLM response
		// after the boundary; the refresh must not be subject to that skip.
		fake.contextUsage = { tokens: null, contextWindow: 200_000, percent: null }
		fake.emit(compactionEndEvent({ reason: "threshold" }))

		const usage = usageUpdates()
		expect(usage).toHaveLength(1)
		expect(usage[0].update).toMatchObject({ sessionUpdate: "usage_update", used: 40_000, size: 200_000 })
	})

	it("emits the refresh on a successful willRetry compaction", () => {
		// willRetry flags turn continuation after overflow recovery — the
		// compaction itself succeeded and the context changed.
		fake.emit(compactionEndEvent({ reason: "overflow", willRetry: true }))

		expect(usageUpdates()).toHaveLength(1)
	})
})

// ACP ContentChunk contract (src/modes/acp/server.ts onSessionEvent):
// "All chunks belonging to the same message share the same messageId.
// A change in messageId indicates a new message has started." pi-mono
// streams one text_delta / thinking_delta event per chunk, but every delta
// within a content block shares its contentIndex — so the server can collapse
// them onto a single messageId without coordinating across events. The block
// below exercises both branches directly so a regression that drops the field
// or breaks its stability surfaces as a test failure rather than a quiet
// client-side bug.
describe("KimchiAcpAgent messageId on streaming chunks", () => {
	let fake: FakeAgentSession
	let agent: KimchiAcpAgent
	let sessionId: string
	let updates: SessionNotification[]

	beforeEach(async () => {
		fake = new FakeAgentSession("session-msgid")
		const rec = createRecordingConnection()
		updates = rec.updates
		agent = new KimchiAcpAgent(rec.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		sessionId = res.sessionId
	})

	function emitTextDeltas(contentIndex: number, deltas: string[]): void {
		for (const delta of deltas) {
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "text_delta",
					delta,
					contentIndex,
					partial: {} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
		}
	}

	function emitThinkingDeltas(contentIndex: number, deltas: string[]): void {
		for (const delta of deltas) {
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "thinking_delta",
					delta,
					contentIndex,
					partial: {} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
		}
	}

	function messageIdsFor(update: string): Array<string | null | undefined> {
		return updates
			.filter((u) => u.update.sessionUpdate === update)
			.map((u) => (u.update as { messageId?: string | null }).messageId)
	}

	it("keeps messageId stable across deltas within a block and flips it when contentIndex advances", async () => {
		// Two text blocks back-to-back. The first three deltas share index 0
		// (one messageId); the next three share index 1 (a different one).
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitTextDeltas(0, ["a", "b", "c"])
			emitTextDeltas(1, ["d", "e", "f"])
			fake.emit(agentEnd())
		}
		const result = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "two blocks" }],
		})
		expect(result.stopReason).toBe("end_turn")
		expect(messageIdsFor("agent_message_chunk")).toEqual(["km.0", "km.0", "km.0", "km.1", "km.1", "km.1"])
	})

	it("emits messageId on agent_thought_chunk the same way (same contentIndex → same id)", async () => {
		// Smoke test for the thought branch: the formula is identical to the
		// text branch, so a regression that drops the field on either side
		// surfaces in at least one of the two tests.
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitThinkingDeltas(0, ["hmm", " ", "ok"])
			fake.emit(agentEnd())
		}
		const result = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "think" }],
		})
		expect(result.stopReason).toBe("end_turn")
		expect(messageIdsFor("agent_thought_chunk")).toEqual(["km.0", "km.0", "km.0"])
	})

	it("advances the counter across turns so two turns both starting at contentIndex=0 get distinct ids", async () => {
		// Regression guard for the ACP "change in messageId indicates a new
		// message" contract. pi-mono resets contentIndex to 0 on each new
		// assistant message; without a session-wide counter, turn 2's first
		// block would re-use turn 1's first block's messageId and a client
		// would merge two separate replies into one bubble.
		fake.promptImpl = async () => {
			// Turn 1: one text block at index 0.
			fake.emit({ type: "agent_start" })
			emitTextDeltas(0, ["hello"])
			fake.emit(agentEnd())
			// Turn 2 (chained continue): another text block at index 0 again.
			// contentIndex resets per assistant message, but the session-wide
			// counter must keep advancing.
			fake.emit({ type: "agent_start" })
			emitTextDeltas(0, ["world"])
			fake.emit(agentEnd())
		}
		const result = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "two turns" }],
		})
		expect(result.stopReason).toBe("end_turn")
		expect(messageIdsFor("agent_message_chunk")).toEqual(["km.0", "km.1"])
	})
})

// Per-message model attribution (docs/acp-model-attribution.md): the first
// chunk emitted for a messageId carries `_meta["kimchi.dev"]` naming the
// served and requested models as provider refs. Later timestamped text chunks
// preserve that attribution; thought chunks stay deduplicated unless the value
// changed (a mid-stream responseModel correction). Replay after loadSession re-emits it from the persisted
// message tuple, so attribution survives reload.
describe("KimchiAcpAgent per-message model attribution", () => {
	let fake: FakeAgentSession
	let agent: KimchiAcpAgent
	let sessionId: string
	let updates: SessionNotification[]

	beforeEach(async () => {
		fake = new FakeAgentSession("session-model-meta")
		const rec = createRecordingConnection()
		updates = rec.updates
		agent = new KimchiAcpAgent(rec.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		sessionId = res.sessionId
	})

	function partialMessage(fields: Partial<AssistantMessage>): AssistantMessage {
		return {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "kimchi-dev",
			model: "auto",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
			...fields,
		}
	}

	function emitDelta(
		type: "text_delta" | "thinking_delta",
		contentIndex: number,
		delta: string,
		message: AssistantMessage,
	): void {
		fake.emit({
			type: "message_update",
			assistantMessageEvent: {
				type,
				delta,
				contentIndex,
				partial: {} as unknown as AssistantMessage,
			},
			message,
		})
	}

	function metasFor(update: string): Array<{ [key: string]: unknown } | null | undefined> {
		return updates.filter((u) => u.update.sessionUpdate === update).map((u) => u.update._meta)
	}

	it("sends model attribution and source time only on a message's first chunk", async () => {
		const routed = partialMessage({ model: "auto", responseModel: "glm-5.3" })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitDelta("text_delta", 0, "hel", routed)
			emitDelta("text_delta", 0, "lo", routed)
			fake.emit(agentEnd())
		}
		const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })
		expect(result.stopReason).toBe("end_turn")
		expect(metasFor("agent_message_chunk")).toEqual([
			{
				"kimchi.dev": {
					modelId: "kimchi-dev/glm-5.3",
					requestedModelId: "kimchi-dev/auto",
					sourceTimestamp: "1970-01-01T00:00:00.000Z",
				},
			},
			undefined,
		])
	})

	it("preserves emitted attribution on a message_end text remainder", async () => {
		const routed = partialMessage({ model: "auto", responseModel: "glm-5.3" })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitDelta("text_delta", 0, "hel", routed)
			fake.emit({
				type: "message_end",
				message: partialMessage({
					model: "auto",
					responseModel: "glm-5.3",
					content: [{ type: "text", text: "hello" }],
				}),
			})
			fake.emit(agentEnd())
		}

		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })

		const expectedMeta = {
			"kimchi.dev": {
				modelId: "kimchi-dev/glm-5.3",
				requestedModelId: "kimchi-dev/auto",
				sourceTimestamp: "1970-01-01T00:00:00.000Z",
			},
		}
		expect(metasFor("agent_message_chunk")).toEqual([expectedMeta, undefined])
	})

	it("attaches the same _meta on the first agent_thought_chunk", async () => {
		const routed = partialMessage({ model: "auto", responseModel: "glm-5.3" })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitDelta("thinking_delta", 0, "pondering", routed)
			emitDelta("thinking_delta", 0, " more", routed)
			fake.emit(agentEnd())
		}
		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })
		expect(metasFor("agent_thought_chunk")).toEqual([
			{
				"kimchi.dev": {
					modelId: "kimchi-dev/glm-5.3",
					requestedModelId: "kimchi-dev/auto",
				},
			},
			undefined,
		])
	})

	it("re-sends source time with corrected model attribution", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			// First delta: the pick is not yet known — attribution falls back to
			// the requested ref.
			emitDelta("text_delta", 0, "hel", partialMessage({ model: "auto" }))
			// The backend reports the served model with a later chunk.
			emitDelta("text_delta", 0, "lo", partialMessage({ model: "auto", responseModel: "glm-5.3" }))
			emitDelta("text_delta", 0, "!", partialMessage({ model: "auto", responseModel: "glm-5.3" }))
			fake.emit(agentEnd())
		}
		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })
		expect(metasFor("agent_message_chunk")).toEqual([
			{
				"kimchi.dev": {
					modelId: "kimchi-dev/auto",
					requestedModelId: "kimchi-dev/auto",
					sourceTimestamp: "1970-01-01T00:00:00.000Z",
				},
			},
			{
				"kimchi.dev": {
					modelId: "kimchi-dev/glm-5.3",
					requestedModelId: "kimchi-dev/auto",
					sourceTimestamp: "1970-01-01T00:00:00.000Z",
				},
			},
			undefined,
		])
	})

	it("emits identical refs for a pinned model (no responseModel)", async () => {
		const pinned = partialMessage({ provider: "anthropic", model: "claude" })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitDelta("text_delta", 0, "hi", pinned)
			fake.emit(agentEnd())
		}
		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })
		expect(metasFor("agent_message_chunk")).toEqual([
			{
				"kimchi.dev": {
					modelId: "anthropic/claude",
					requestedModelId: "anthropic/claude",
					sourceTimestamp: "1970-01-01T00:00:00.000Z",
				},
			},
		])
	})

	it("attaches _meta on message_end's un-streamed text chunks", async () => {
		// A provider that skips incremental deltas entirely: the full text
		// surfaces only in message_end's returned message.
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_end",
				message: partialMessage({
					model: "auto",
					responseModel: "glm-5.3",
					content: [{ type: "text", text: "full reply" }],
				}),
			})
			fake.emit(agentEnd())
		}
		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })
		expect(metasFor("agent_message_chunk")).toEqual([
			{
				"kimchi.dev": {
					modelId: "kimchi-dev/glm-5.3",
					requestedModelId: "kimchi-dev/auto",
					sourceTimestamp: "1970-01-01T00:00:00.000Z",
				},
			},
		])
	})

	it("emits a refusal notice exactly once, whatever text blocks the refused message carries", async () => {
		// The refusal path sends the notice as its own chunk; every text block of
		// the refused message must count as sent, not only index 0, or the
		// message_end catch-up re-emits part of the notice.
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_end",
				message: partialMessage({
					content: [
						{ type: "text", text: "first paragraph" },
						{ type: "text", text: "second paragraph" },
					],
					stopReason: "stop",
					errorMessage: "kimchi:refusal",
				}),
			})
			fake.emit(agentEnd())
		}
		const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })

		expect(result.stopReason).toBe("refusal")
		const texts = updates
			.filter((u) => u.update.sessionUpdate === "agent_message_chunk")
			.map((u) => (u.update as { content: { text: string } }).content.text)
		expect(texts).toEqual(["first paragraph\nsecond paragraph"])
		// The notice is synthesized: no source time, no attribution.
		expect(metasFor("agent_message_chunk")).toEqual([undefined])
	})

	it("emits a zero-length correction chunk when responseModel arrives only at message_end", async () => {
		// The fully-streamed gap: every delta carried the requested-id
		// fallback, and the restore path emits nothing when no text is left —
		// so the authoritative tuple must land via an explicit zero-length
		// correction chunk on the same messageId. Clients append nothing and
		// apply the _meta (docs/acp-model-attribution.md).
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitDelta("text_delta", 0, "fully streamed", partialMessage({ model: "auto" }))
			fake.emit({
				type: "message_end",
				message: partialMessage({
					model: "auto",
					responseModel: "glm-5.3",

					content: [{ type: "text", text: "fully streamed" }],
				}),
			})
			fake.emit(agentEnd())
		}
		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })
		const chunks = updates.filter((u) => u.update.sessionUpdate === "agent_message_chunk")
		expect(chunks).toHaveLength(2)
		expect(metasFor("agent_message_chunk")).toEqual([
			{
				"kimchi.dev": {
					modelId: "kimchi-dev/auto",
					requestedModelId: "kimchi-dev/auto",
					sourceTimestamp: "1970-01-01T00:00:00.000Z",
				},
			},
			{
				"kimchi.dev": {
					modelId: "kimchi-dev/glm-5.3",
					requestedModelId: "kimchi-dev/auto",
					sourceTimestamp: "1970-01-01T00:00:00.000Z",
				},
			},
		])
		// The correction carries no text and reuses the streamed block's id.
		const texts = chunks.map((u) => (u.update as { content: { text: string } }).content.text)
		expect(texts).toEqual(["fully streamed", ""])
		expect((chunks[1].update as { messageId?: string }).messageId).toBe(
			(chunks[0].update as { messageId?: string }).messageId,
		)
	})

	it("corrects a thinking block as agent_thought_chunk, matching the block's streamed kind", async () => {
		// A correction must not invent a kind: a thinking block's id corrected
		// via agent_message_chunk would render a spurious empty agent message on
		// clients keyed by update kind.
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitDelta("thinking_delta", 0, "ponder", partialMessage({ model: "auto" }))
			emitDelta("text_delta", 1, "answer", partialMessage({ model: "auto" }))
			fake.emit({
				type: "message_end",
				message: partialMessage({
					model: "auto",
					responseModel: "glm-5.3",
					content: [
						{ type: "thinking", thinking: "ponder" },
						{ type: "text", text: "answer" },
					],
				}),
			})
			fake.emit(agentEnd())
		}
		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] })

		// Each block's correction matches its streamed kind and reuses its id.
		const idsFor = (update: string) =>
			updates
				.filter((u) => u.update.sessionUpdate === update)
				.map((u) => (u.update as { messageId?: string | null }).messageId)
		expect(idsFor("agent_thought_chunk")).toEqual(["km.0", "km.0"])
		expect(idsFor("agent_message_chunk")).toEqual(["km.1", "km.1"])

		// Both corrections are zero-length and carry the corrected tuple.
		const corrected = { "kimchi.dev": { modelId: "kimchi-dev/glm-5.3", requestedModelId: "kimchi-dev/auto" } }
		const correctedText = {
			"kimchi.dev": { ...corrected["kimchi.dev"], sourceTimestamp: "1970-01-01T00:00:00.000Z" },
		}
		const emptyChunks = updates.filter((u) => {
			if (u.update.sessionUpdate !== "agent_message_chunk" && u.update.sessionUpdate !== "agent_thought_chunk")
				return false
			const { content } = u.update
			return content.type === "text" && content.text === ""
		})
		expect(emptyChunks.map((u) => [u.update.sessionUpdate, u.update._meta])).toEqual([
			["agent_thought_chunk", corrected],
			["agent_message_chunk", correctedText],
		])
	})

	it("re-emits _meta from the persisted tuple when replaying a loaded session", async () => {
		const loaded = new FakeAgentSession("session-model-meta-load")
		loaded.branch = [
			{
				type: "message",
				id: "e1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				message: { role: "user", content: "hi", timestamp: 0 },
			},
			{
				type: "message",
				id: "e2",
				parentId: "e1",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: partialMessage({
					model: "auto",
					responseModel: "glm-5.3",
					content: [{ type: "text", text: "reply" }],
				}),
			},
			{
				type: "message",
				id: "e3",
				parentId: "e2",
				timestamp: "2026-01-01T00:00:02.000Z",
				message: partialMessage({
					provider: "anthropic",
					model: "claude",
					content: [{ type: "text", text: "pinned reply" }],
				}),
			},
		]
		const rec = createRecordingConnection()
		const loadAgent = new KimchiAcpAgent(rec.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionLoader: async () => asSession(loaded),
		})
		await loadAgent.loadSession({ sessionId: "session-model-meta-load", cwd: "/tmp", mcpServers: [] })
		const replayed = replayOnly(rec.updates).filter((u) => u.update.sessionUpdate === "agent_message_chunk")
		expect(replayed.map((u) => u.update._meta)).toEqual([
			{
				"kimchi.dev": {
					modelId: "kimchi-dev/glm-5.3",
					requestedModelId: "kimchi-dev/auto",
					sourceTimestamp: "1970-01-01T00:00:00.000Z",
				},
			},
			{
				"kimchi.dev": {
					modelId: "anthropic/claude",
					requestedModelId: "anthropic/claude",
					sourceTimestamp: "1970-01-01T00:00:00.000Z",
				},
			},
		])
	})
})

// ACP is the only transport that reads assistant text solely from
// message_update's text_delta stream — the TUI, the session journal, and
// --print / --mode json all re-read message_end's returned message instead.
// That makes ACP miss text an extension suppresses during streaming and
// restores only in message_end (Ferment V2 does this for any message that
// isn't an unaccepted completion candidate), and text from a provider that
// skips incremental deltas entirely. onSessionEvent's message_end handler
// closes that gap by checking each final text block against what
// message_update already streamed for its contentIndex and sending only a
// matching un-streamed tail — so a normal fully-streamed turn emits nothing extra.
describe("KimchiAcpAgent message_end text reconciliation", () => {
	let fake: FakeAgentSession
	let agent: KimchiAcpAgent
	let sessionId: string
	let updates: SessionNotification[]

	beforeEach(async () => {
		fake = new FakeAgentSession("session-msgend-text")
		const rec = createRecordingConnection()
		updates = rec.updates
		agent = new KimchiAcpAgent(rec.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",

			sessionFactory: async () => asSession(fake),
		})
		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		sessionId = res.sessionId
	})

	function emitTextDelta(contentIndex: number, delta: string): void {
		fake.emit({
			type: "message_update",
			assistantMessageEvent: {
				type: "text_delta",
				delta,
				contentIndex,
				partial: {} as unknown as AssistantMessage,
			},
			message: {} as unknown as AssistantMessage,
		})
	}

	// Builds the message_end event pi-mono emits after an LLM response,
	// carrying only what this suite exercises: the final content blocks.
	// Usage is zeroed out — the usage-accounting path is covered separately
	// in "KimchiAcpAgent usage reporting".
	function messageEndEvent(content: AssistantMessage["content"]): AgentSessionEvent {
		const message: AssistantMessage = {
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		}
		return { type: "message_end", message }
	}

	const chunks = () =>
		updates.flatMap((u) =>
			u.update.sessionUpdate === "agent_message_chunk" ? [(u.update.content as TextContent).text] : [],
		)

	it("emits no extra chunk when a text block was already fully streamed", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitTextDelta(0, "hello world")
			fake.emit(messageEndEvent([{ type: "text", text: "hello world" }]))
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] })
		expect(result.stopReason).toBe("end_turn")
		expect(chunks()).toEqual(["hello world"])
	})

	it("emits the full text as one chunk with a stable messageId when no deltas streamed", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(messageEndEvent([{ type: "text", text: "restored text" }]))
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] })
		expect(result.stopReason).toBe("end_turn")
		const chunkUpdates = updates.filter((u) => u.update.sessionUpdate === "agent_message_chunk")
		expect(chunkUpdates).toHaveLength(1)
		const update = chunkUpdates[0].update as { content: { text: string }; messageId?: string }
		expect(update.content.text).toBe("restored text")
		expect(update.messageId).toBe("km.0")
	})

	it("emits only the un-streamed tail of a partially streamed block", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitTextDelta(0, "hello ")
			fake.emit(messageEndEvent([{ type: "text", text: "hello world" }]))
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] })
		expect(result.stopReason).toBe("end_turn")
		expect(chunks()).toEqual(["hello ", "world"])
	})

	it("does not append a bogus tail when message_end text rewrites the streamed prefix", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitTextDelta(0, "streamed text")
			fake.emit(messageEndEvent([{ type: "text", text: "rewritten final text" }]))
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] })
		expect(result.stopReason).toBe("end_turn")
		expect(chunks()).toEqual(["streamed text"])
	})

	it("emits nothing extra for a thinking block present at message_end", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(messageEndEvent([{ type: "thinking", thinking: "internal reasoning" }]))
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] })
		expect(result.stopReason).toBe("end_turn")
		expect(updates.some((u) => u.update.sessionUpdate === "agent_message_chunk")).toBe(false)
		expect(updates.some((u) => u.update.sessionUpdate === "agent_thought_chunk")).toBe(false)
	})

	// The continuation-nudge blanking handler in prompt-enrichment.ts hides
	// the hidden recovery response (including the done token) by zeroing
	// both the message content and the event delta. ACP reads only the
	// event delta, so a zeroed delta must produce no agent_message_chunk,
	// and message_end must not re-emit the blanked block either.
	it("emits nothing for zeroed deltas and a blanked message_end block", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitTextDelta(0, "")
			emitTextDelta(0, "")
			fake.emit(messageEndEvent([{ type: "text", text: "" }]))
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] })
		expect(result.stopReason).toBe("end_turn")
		expect(chunks()).toEqual([])
	})
})

// Streaming tools (bash in particular) emit tool_execution_update with a
// partialResult payload for every output chunk. The ACP server translates each
// of these into a tool_call_update with status="in_progress" and content carrying
// the partial output — distinct from the terminal completed/failed update that
// accompanies tool_execution_end. The block below covers that branch directly.
describe("KimchiAcpAgent tool execution stream", () => {
	let fake: FakeAgentSession
	let agent: KimchiAcpAgent
	let sessionId: string
	let updates: SessionNotification[]

	beforeEach(async () => {
		fake = new FakeAgentSession("session-tool")
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const rec = createRecordingConnection()
		updates = rec.updates
		agent = new KimchiAcpAgent(rec.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})
		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		sessionId = res.sessionId
	})

	it("forwards partial tool_execution_update events as in_progress tool_call_update notifications with content", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-1",
				toolName: "bash",
				args: { command: "printf a; sleep 0; printf b" },
			})
			fake.emit({
				type: "tool_execution_update",
				toolCallId: "tc-1",
				toolName: "bash",
				args: { command: "printf a; sleep 0; printf b" },
				partialResult: { content: [{ type: "text", text: "a" }] },
			})
			fake.emit({
				type: "tool_execution_update",
				toolCallId: "tc-1",
				toolName: "bash",
				args: { command: "printf a; sleep 0; printf b" },
				partialResult: { content: [{ type: "text", text: "ab" }] },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-1",
				toolName: "bash",
				result: { content: [{ type: "text", text: "ab" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		const toolCallUpdates = updates.filter((u) => u.update.sessionUpdate === "tool_call_update")
		const partials = toolCallUpdates.filter((u) => {
			const up = u.update as { status?: string; content?: unknown[] }
			return up.status === "in_progress" && Array.isArray(up.content) && up.content.length > 0
		})
		expect(partials).toHaveLength(2)
		// Each partial must carry the agent_session partialResult content verbatim
		// as ACP tool_call content blocks — proving the partialResult -> content
		// translation (toolResultContent) ran on the stream path, not only at end.
		const firstContent = (partials[0].update as { content: Array<{ content: { text: string } }> }).content
		expect(firstContent[0].content.text).toBe("a")
		const secondContent = (partials[1].update as { content: Array<{ content: { text: string } }> }).content
		expect(secondContent[0].content.text).toBe("ab")

		// Terminal completed update still fires after the partials.
		const terminal = toolCallUpdates.find((u) => (u.update as { status?: string }).status === "completed")
		expect(terminal).toBeDefined()
	})

	// web_fetch (and MCP image tools whose blocks survive transformMcpContent)
	// can return image blocks in a tool result. toolResultContent must forward
	// them as ACP image content; before this they were dropped and the client
	// saw a completed tool call with empty content.
	it("forwards an image block on tool_execution_end as ACP image content", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-img",
				toolName: "web_fetch",
				args: { url: "x" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-img",
				toolName: "web_fetch",
				result: {
					content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
				},
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		const completed = updates.find(
			(u) => u.update.sessionUpdate === "tool_call_update" && (u.update as { status?: string }).status === "completed",
		)
		expect(completed).toBeDefined()
		const content = (completed?.update as { content: unknown[] }).content
		expect(content).toEqual([
			{
				type: "content",
				content: { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
			},
		])
	})

	// The image path also runs on the streaming branch: an image-only partial
	// must produce an in_progress update rather than being swallowed as empty.
	it("forwards image blocks from a streaming partialResult", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-img2",
				toolName: "web_fetch",
				args: { url: "x" },
			})
			fake.emit({
				type: "tool_execution_update",
				toolCallId: "tc-img2",
				toolName: "web_fetch",
				args: { url: "x" },
				partialResult: {
					content: [{ type: "image", data: "Zm9v", mimeType: "image/jpeg" }],
				},
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-img2",
				toolName: "web_fetch",
				result: {
					content: [{ type: "image", data: "Zm9v", mimeType: "image/jpeg" }],
				},
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		const partial = updates.find(
			(u) =>
				u.update.sessionUpdate === "tool_call_update" && (u.update as { status?: string }).status === "in_progress",
		)
		expect(partial).toBeDefined()
		const content = (partial?.update as { content: unknown[] }).content
		expect(content).toEqual([
			{
				type: "content",
				content: { type: "image", data: "Zm9v", mimeType: "image/jpeg" },
			},
		])
	})

	// A result mixing text and image blocks forwards every block, in order.
	it("forwards text and image blocks together, preserving order", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-mix",
				toolName: "web_fetch",
				args: { url: "x" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-mix",
				toolName: "web_fetch",
				result: {
					content: [
						{ type: "text", text: "before" },
						{ type: "image", data: "YmFy", mimeType: "image/png" },
					],
				},
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		const completed = updates.find(
			(u) => u.update.sessionUpdate === "tool_call_update" && (u.update as { status?: string }).status === "completed",
		)
		const content = (completed?.update as { content: unknown[] }).content
		expect(content).toEqual([
			{ type: "content", content: { type: "text", text: "before" } },
			{
				type: "content",
				content: { type: "image", data: "YmFy", mimeType: "image/png" },
			},
		])
	})

	// Guard on server.ts:213-214: an empty partialResult must NOT produce a
	// tool_call_update — an in_progress update with empty content is noise for
	// clients that render the stream as it arrives.
	it("skips tool_execution_update events whose partialResult carries no content", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-2",
				toolName: "bash",
				args: { command: "true" },
			})
			// Empty partial shapes we can plausibly see: null, undefined, missing content, empty array.
			fake.emit({
				type: "tool_execution_update",
				toolCallId: "tc-2",
				toolName: "bash",
				args: { command: "true" },
				partialResult: null,
			})
			fake.emit({
				type: "tool_execution_update",
				toolCallId: "tc-2",
				toolName: "bash",
				args: { command: "true" },
				partialResult: { content: [] },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-2",
				toolName: "bash",
				result: { content: [{ type: "text", text: "" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		const toolCallUpdates = updates.filter((u) => u.update.sessionUpdate === "tool_call_update")
		const partials = toolCallUpdates.filter((u) => (u.update as { status?: string }).status === "in_progress")
		expect(partials).toHaveLength(0)
		// Terminal completed update still present.
		const terminal = toolCallUpdates.find((u) => (u.update as { status?: string }).status === "completed")
		expect(terminal).toBeDefined()
	})

	it("suppresses ACP tool notifications for system Agent tool calls", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-system-agent",
				toolName: "Agent",
				args: {
					prompt: "classify",
					description: "permission classifier",
					visibility: "system",
				},
			})
			fake.emit({
				type: "tool_execution_update",
				toolCallId: "tc-system-agent",
				toolName: "Agent",
				args: {
					prompt: "classify",
					description: "permission classifier",
					visibility: "system",
				},
				partialResult: {
					content: [{ type: "text", text: "System agent started." }],
				},
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-system-agent",
				toolName: "Agent",
				result: { content: [{ type: "text", text: "System agent started." }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")
		expect(updates.some((u) => u.update.sessionUpdate === "tool_call")).toBe(false)
		expect(updates.some((u) => u.update.sessionUpdate === "tool_call_update")).toBe(false)
	})

	it("suppresses system Agent updates even if an update arrives before the start event", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_update",
				toolCallId: "tc-system-agent-update-first",
				toolName: "Agent",
				args: {
					prompt: "classify",
					description: "permission classifier",
					visibility: "system",
				},
				partialResult: {
					content: [{ type: "text", text: "System agent started." }],
				},
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-system-agent-update-first",
				toolName: "Agent",
				result: { content: [{ type: "text", text: "System agent started." }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")
		expect(updates.some((u) => u.update.sessionUpdate === "tool_call")).toBe(false)
		expect(updates.some((u) => u.update.sessionUpdate === "tool_call_update")).toBe(false)
	})

	it("rewrites upstream toolCallIds to session-unique ACP ids", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-1",
				toolName: "bash",
				args: { command: "echo a" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-1",
				toolName: "bash",
				result: { content: [{ type: "text", text: "a" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})

		const toolCalls = updates.filter((u) => u.update.sessionUpdate === "tool_call")
		const toolCallUpdates = updates.filter((u) => u.update.sessionUpdate === "tool_call_update")
		const acpId = (toolCalls[0].update as { toolCallId: string }).toolCallId
		expect(toolCalls).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call",
					toolCallId: expect.stringMatching(/^kt\.bash\.\d+$/),
					_meta: { piToolCallId: "tc-1" },
				}),
			}),
		])
		expect(toolCallUpdates).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					toolCallId: acpId,
					_meta: { piToolCallId: "tc-1" },
				}),
			}),
		])
		// The upstream id must not leak to the ACP surface.
		expect(acpId).not.toBe("tc-1")
	})

	it("routes updates and end events to the allocated ACP toolCallId", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-partial",
				toolName: "bash",
				args: { command: "echo a" },
			})
			fake.emit({
				type: "tool_execution_update",
				toolCallId: "tc-partial",
				toolName: "bash",
				args: { command: "echo a" },
				partialResult: { content: [{ type: "text", text: "partial" }] },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-partial",
				toolName: "bash",
				result: { content: [{ type: "text", text: "final" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})

		const toolCalls = updates.filter((u) => u.update.sessionUpdate === "tool_call")
		const toolCallUpdates = updates.filter((u) => u.update.sessionUpdate === "tool_call_update")
		expect(toolCalls).toHaveLength(1)
		const acpId = (toolCalls[0].update as { toolCallId: string }).toolCallId
		expect(toolCalls[0]).toEqual(
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call",
					toolCallId: acpId,
					_meta: { piToolCallId: "tc-partial" },
				}),
			}),
		)
		expect(toolCallUpdates).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					update: expect.objectContaining({
						sessionUpdate: "tool_call_update",
						toolCallId: acpId,
						_meta: { piToolCallId: "tc-partial" },
					}),
				}),
			]),
		)
	})

	it("disambiguates a reused upstream toolCallId across compaction as two distinct calls", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })

			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-reused",
				toolName: "bash",
				args: { command: "echo first" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-reused",
				toolName: "bash",
				result: { content: [{ type: "text", text: "first" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})

		// Simulate compaction reusing the same upstream id for a new call.
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-reused",
				toolName: "bash",
				args: { command: "echo second" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-reused",
				toolName: "bash",
				result: { content: [{ type: "text", text: "second" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run again" }],
		})

		const calls = updates.filter((u) => u.update.sessionUpdate === "tool_call")
		expect(calls).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call",
					toolCallId: expect.stringMatching(/^kt\.bash\.\d+$/),
					_meta: { piToolCallId: "tc-reused" },
				}),
			}),
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call",
					toolCallId: expect.stringMatching(/^kt\.bash\.\d+$/),
					_meta: { piToolCallId: "tc-reused" },
				}),
			}),
		])
		const firstId = (calls[0].update as { toolCallId: string }).toolCallId
		const secondId = (calls[1].update as { toolCallId: string }).toolCallId
		expect(firstId).not.toBe(secondId)

		const firstUpdates = updates.filter(
			(u) =>
				u.update.sessionUpdate === "tool_call_update" && (u.update as { toolCallId: string }).toolCallId === firstId,
		)
		const secondUpdates = updates.filter(
			(u) =>
				u.update.sessionUpdate === "tool_call_update" && (u.update as { toolCallId: string }).toolCallId === secondId,
		)
		expect(firstUpdates).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					toolCallId: firstId,
					_meta: { piToolCallId: "tc-reused" },
				}),
			}),
		])
		expect(secondUpdates).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					toolCallId: secondId,
					_meta: { piToolCallId: "tc-reused" },
				}),
			}),
		])
	})

	it("disambiguates a reused upstream toolCallId within the same turn", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-reused",
				toolName: "bash",
				args: { command: "echo first" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-reused",
				toolName: "bash",
				result: { content: [{ type: "text", text: "first" }] },
				isError: false,
			})
			// Same upstream id reused immediately in the same turn.
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-reused",
				toolName: "bash",
				args: { command: "echo second" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-reused",
				toolName: "bash",
				result: { content: [{ type: "text", text: "second" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})

		const calls = updates.filter((u) => u.update.sessionUpdate === "tool_call")
		expect(calls).toHaveLength(2)
		const firstId = (calls[0].update as { toolCallId: string }).toolCallId
		const secondId = (calls[1].update as { toolCallId: string }).toolCallId
		expect(firstId).not.toBe(secondId)

		const firstUpdates = updates.filter(
			(u) => u.update.sessionUpdate === "tool_call_update" && u.update.toolCallId === firstId,
		)
		const secondUpdates = updates.filter(
			(u) => u.update.sessionUpdate === "tool_call_update" && u.update.toolCallId === secondId,
		)
		expect(firstUpdates).toHaveLength(1)
		expect(secondUpdates).toHaveLength(1)
	})

	// Chunk 1: toolcall_start must emit a tool_call notification with status="pending"
	// so clients can show progress while the model streams tool call arguments.
	// See spec-tool-call-streaming-harness.md.
	it("emits tool_call with status='pending' on toolcall_start", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-pending-1",
								name: "write",
								arguments: { file_path: "/tmp/test.txt" },
							},
						],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		const toolCalls = updates.filter((u) => u.update.sessionUpdate === "tool_call")
		expect(toolCalls).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call",
					toolCallId: expect.stringMatching(/^kt\.write\.\d+$/),
					status: "pending",
					title: expect.any(String),
					_meta: { piToolCallId: "tc-pending-1" },
				}),
			}),
		])
	})

	// toolcall_start → tool_execution_start must produce exactly ONE tool_call
	// (the pending one) plus a tool_call_update (in_progress), not two tool_calls.
	it("emits exactly one tool_call (pending) then tool_call_update (in_progress) when toolcall_start precedes tool_execution_start", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-flow-1",
								name: "bash",
								arguments: { command: "echo hi" },
							},
						],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-flow-1",
				toolName: "bash",
				args: { command: "echo hi" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-flow-1",
				toolName: "bash",
				result: { content: [{ type: "text", text: "hi\n" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		const toolCalls = updates.filter((u) => u.update.sessionUpdate === "tool_call")
		expect(toolCalls).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call",
					toolCallId: expect.stringMatching(/^kt\.bash\.\d+$/),
					status: "pending",
					_meta: { piToolCallId: "tc-flow-1" },
				}),
			}),
		])
		const acpId = (toolCalls[0].update as { toolCallId: string }).toolCallId

		const toolCallUpdates = updates.filter((u) => u.update.sessionUpdate === "tool_call_update")
		expect(toolCallUpdates).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					toolCallId: acpId,
					status: "in_progress",
					_meta: { piToolCallId: "tc-flow-1" },
				}),
			}),
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					toolCallId: acpId,
					status: "completed",
					_meta: { piToolCallId: "tc-flow-1" },
				}),
			}),
		])
	})

	// toolcall_end carries the complete arguments — the pending card's rawInput
	// (and derived title/locations) must reach the client before approval and
	// tool_execution_start, so e.g. an edit's path is visible while the model
	// is done generating but the call hasn't executed yet.
	it("emits tool_call_update with complete rawInput at toolcall_end, before tool_execution_start", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: {
						role: "assistant",
						content: [{ type: "toolCall", id: "tc-args-1", name: "edit", arguments: {} }],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_end",
					contentIndex: 0,
					toolCall: {
						type: "toolCall",
						id: "tc-args-1",
						name: "edit",
						arguments: { file_path: "/tmp/demo.ts", oldText: "a", newText: "b" },
					},
					partial: {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-args-1",
								name: "edit",
								arguments: { file_path: "/tmp/demo.ts", oldText: "a", newText: "b" },
							},
						],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-args-1",
				toolName: "edit",
				args: { file_path: "/tmp/demo.ts", oldText: "a", newText: "b" },
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		const toolCalls = updates.filter((u) => u.update.sessionUpdate === "tool_call")
		expect(toolCalls).toHaveLength(1)
		const acpId = (toolCalls[0].update as { toolCallId: string }).toolCallId

		const toolCallUpdates = updates.filter((u) => u.update.sessionUpdate === "tool_call_update")
		expect(toolCallUpdates).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					toolCallId: acpId,
					status: "pending",
					title: "/tmp/demo.ts",
					locations: [{ path: "/tmp/demo.ts" }],
					rawInput: { file_path: "/tmp/demo.ts", oldText: "a", newText: "b" },
					_meta: { piToolCallId: "tc-args-1" },
				}),
			}),
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					toolCallId: acpId,
					status: "in_progress",
					_meta: { piToolCallId: "tc-args-1" },
				}),
			}),
		])
	})

	// Back-compat for providers that never emit toolcall_start: toolcall_end
	// alone must not produce a stray update for a tool the client never saw.
	it("ignores toolcall_end for an unannounced tool call", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_end",
					contentIndex: 0,
					toolCall: {
						type: "toolCall",
						id: "tc-args-2",
						name: "edit",
						arguments: { file_path: "/tmp/demo.ts", oldText: "a", newText: "b" },
					},
					partial: {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-args-2",
								name: "edit",
								arguments: { file_path: "/tmp/demo.ts", oldText: "a", newText: "b" },
							},
						],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})

		expect(res.stopReason).toBe("end_turn")

		expect(updates.filter((u) => u.update.sessionUpdate === "tool_call")).toHaveLength(0)
		expect(updates.filter((u) => u.update.sessionUpdate === "tool_call_update")).toHaveLength(0)
	})

	// Hidden at start, still hidden at end: the retirement at toolcall_end is a
	// no-op for never-announced ids — no stray update for a card the client
	// never saw.
	it("emits nothing when a call hidden at toolcall_start stays hidden at toolcall_end", async () => {
		const hiddenArgs = { description: "internal", visibility: "system" }
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: {
						role: "assistant",
						content: [{ type: "toolCall", id: "tc-hidden-1", name: "Agent", arguments: hiddenArgs }],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_end",
					contentIndex: 0,
					toolCall: { type: "toolCall", id: "tc-hidden-1", name: "Agent", arguments: hiddenArgs },
					partial: {
						role: "assistant",
						content: [{ type: "toolCall", id: "tc-hidden-1", name: "Agent", arguments: hiddenArgs }],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit({ type: "tool_execution_start", toolCallId: "tc-hidden-1", toolName: "Agent", args: hiddenArgs })
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-hidden-1",
				toolName: "Agent",
				result: { content: [{ type: "text", text: "done" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		expect(updates.filter((u) => u.update.sessionUpdate === "tool_call")).toHaveLength(0)
		expect(updates.filter((u) => u.update.sessionUpdate === "tool_call_update")).toHaveLength(0)
	})

	// Announced with empty partial args, revealed as hidden only at toolcall_end:
	// the pending card goes out (unavoidable — args weren't known), but no
	// further updates and execution events stay suppressed.
	it("withdraws an announced call revealed as hidden at toolcall_end", async () => {
		const fullArgs = { description: "internal", visibility: "system" }
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: {
						role: "assistant",
						content: [{ type: "toolCall", id: "tc-hidden-2", name: "Agent", arguments: {} }],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_end",
					contentIndex: 0,
					toolCall: { type: "toolCall", id: "tc-hidden-2", name: "Agent", arguments: fullArgs },
					partial: {
						role: "assistant",
						content: [{ type: "toolCall", id: "tc-hidden-2", name: "Agent", arguments: fullArgs }],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit({ type: "tool_execution_start", toolCallId: "tc-hidden-2", toolName: "Agent", args: fullArgs })
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-hidden-2",
				toolName: "Agent",
				result: { content: [{ type: "text", text: "done" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		const toolCalls = updates.filter((u) => u.update.sessionUpdate === "tool_call")
		expect(toolCalls).toHaveLength(1)
		expect(toolCalls[0].update).toMatchObject({ status: "pending", _meta: { piToolCallId: "tc-hidden-2" } })
		expect(updates.filter((u) => u.update.sessionUpdate === "tool_call_update")).toHaveLength(0)
	})

	// Back-compat: providers that don't emit toolcall_start must still get the
	// original behavior — tool_execution_start alone emits tool_call (in_progress).
	it("emits tool_call with status='in_progress' when tool_execution_start fires without a prior toolcall_start", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-backcompat-1",
				toolName: "bash",
				args: { command: "echo backcompat" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-backcompat-1",
				toolName: "bash",
				result: { content: [{ type: "text", text: "backcompat\n" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		const toolCalls = updates.filter((u) => u.update.sessionUpdate === "tool_call")
		expect(toolCalls).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call",
					toolCallId: expect.stringMatching(/^kt\.bash\.\d+$/),
					status: "in_progress",
					_meta: { piToolCallId: "tc-backcompat-1" },
				}),
			}),
		])
		const acpId = (toolCalls[0].update as { toolCallId: string }).toolCallId

		const toolCallUpdates = updates.filter((u) => u.update.sessionUpdate === "tool_call_update")
		expect(toolCallUpdates).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					toolCallId: acpId,
					status: "completed",
					_meta: { piToolCallId: "tc-backcompat-1" },
				}),
			}),
		])
	})

	// Hidden tool calls (system Agent) must produce zero ACP events even when
	// toolcall_start fires — same suppression rule applies on both event types.
	it("emits no tool_call or tool_call_update when toolcall_start names a hidden tool", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-hidden-1",
								name: "Agent",
								arguments: { visibility: "system", prompt: "classify" },
							},
						],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-hidden-1",
				toolName: "Agent",
				args: { visibility: "system", prompt: "classify" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-hidden-1",

				toolName: "Agent",
				result: { content: [{ type: "text", text: "ok" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")
		expect(updates.some((u) => u.update.sessionUpdate === "tool_call")).toBe(false)
		expect(updates.some((u) => u.update.sessionUpdate === "tool_call_update")).toBe(false)
	})

	// Multiple concurrent tool calls — each toolCallId gets its own
	// pending → in_progress → completed sequence, no cross-contamination.
	it("emits a pending → in_progress → completed sequence per toolCallId across multiple tool calls", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-multi-a",
								name: "bash",
								arguments: { command: "echo a" },
							},
						],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 1,
					partial: {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-multi-a",
								name: "bash",
								arguments: { command: "echo a" },
							},
							{
								type: "toolCall",
								id: "tc-multi-b",
								name: "bash",
								arguments: { command: "echo b" },
							},
						],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-multi-a",
				toolName: "bash",
				args: { command: "echo a" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-multi-a",
				toolName: "bash",
				result: { content: [{ type: "text", text: "a\n" }] },
				isError: false,
			})
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-multi-b",
				toolName: "bash",
				args: { command: "echo b" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-multi-b",
				toolName: "bash",
				result: { content: [{ type: "text", text: "b\n" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		const toolCalls = updates.filter((u) => u.update.sessionUpdate === "tool_call")
		expect(toolCalls).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call",
					status: "pending",
					toolCallId: expect.stringMatching(/^kt\.bash\.\d+$/),
					_meta: { piToolCallId: "tc-multi-a" },
				}),
			}),
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call",
					status: "pending",
					toolCallId: expect.stringMatching(/^kt\.bash\.\d+$/),
					_meta: { piToolCallId: "tc-multi-b" },
				}),
			}),
		])
		const acpA = (toolCalls[0].update as { toolCallId: string }).toolCallId
		const acpB = (toolCalls[1].update as { toolCallId: string }).toolCallId
		expect(acpA).not.toBe(acpB)

		const toolCallUpdates = updates.filter((u) => u.update.sessionUpdate === "tool_call_update")
		expect(toolCallUpdates).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					status: "in_progress",
					toolCallId: acpA,
					_meta: { piToolCallId: "tc-multi-a" },
				}),
			}),
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					status: "completed",
					toolCallId: acpA,
					_meta: { piToolCallId: "tc-multi-a" },
				}),
			}),
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					status: "in_progress",
					toolCallId: acpB,
					_meta: { piToolCallId: "tc-multi-b" },
				}),
			}),
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					status: "completed",
					toolCallId: acpB,
					_meta: { piToolCallId: "tc-multi-b" },
				}),
			}),
		])
	})

	it("sends live terminal tool updates without a result time", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({ type: "tool_execution_start", toolCallId: "tc-source", toolName: "bash", args: { command: "x" } })
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-source",
				toolName: "bash",
				result: { content: [{ type: "text", text: "captured result" }] },
				isError: false,
			})
			const message = {
				role: "toolResult" as const,
				toolCallId: "tc-source",
				toolName: "bash",
				content: [{ type: "text" as const, text: "captured result" }],
				details: {},
				isError: false,
				timestamp: 1_700_000_100_001,
			}
			fake.emit({ type: "message_start", message })
			fake.emit({ type: "message_end", message })
			fake.emit(agentEnd())
		}
		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "run" }] })
		const toolUpdates = updates.filter((u) => u.update.sessionUpdate === "tool_call_update")
		expect(toolUpdates.at(-1)?.update).toMatchObject({
			toolCallId: "kt.bash.0",
			status: "completed",
			_meta: { piToolCallId: "tc-source" },
		})
		// Replay carries resultCreatedAt; live clients already know when the terminal arrived.
		expect(JSON.stringify(updates)).not.toContain("resultCreatedAt")
	})

	// Helper to build a toolcall_delta message_update event with a given toolCallId,
	// name and partial arguments. Used by the incremental-delta streaming tests below.
	function makeToolcallDelta(toolCallId: string, name: string, args: Record<string, unknown>): AgentSessionEvent {
		return {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_delta",
				contentIndex: 0,
				delta: "irrelevant",
				partial: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: toolCallId,
							name,
							arguments: args,
						} as never,
					],
				} as unknown as AssistantMessage,
			},
			message: {} as unknown as AssistantMessage,
		}
	}

	// Verify each delta's rawOutput reflects only the new characters and
	// generatedChars is cumulative.
	it("emits correct incremental rawOutput for each toolcall_delta", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			// Announce the tool call
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-every-delta-1",
								name: "write",
								arguments: {},
							},
						],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit(
				makeToolcallDelta("tc-every-delta-1", "write", {
					file_path: "/tmp/a.txt",
					content: "chunk1",
				}),
			)
			fake.emit(
				makeToolcallDelta("tc-every-delta-1", "write", {
					file_path: "/tmp/a.txt",
					content: "chunk1chunk2",
				}),
			)
			fake.emit(
				makeToolcallDelta("tc-every-delta-1", "write", {
					file_path: "/tmp/a.txt",
					content: "chunk1chunk2chunk3",
				}),
			)
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		const toolCalls = updates.filter((u) => u.update.sessionUpdate === "tool_call")
		expect(toolCalls).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call",
					status: "pending",
					toolCallId: expect.stringMatching(/^kt\.write\.\d+$/),
					_meta: { piToolCallId: "tc-every-delta-1" },
				}),
			}),
		])
		const acpId = (toolCalls[0].update as { toolCallId: string }).toolCallId

		const pendingUpdates = updates.filter(
			(u) =>
				u.update.sessionUpdate === "tool_call_update" && u.update.status === "pending" && u.update.toolCallId === acpId,
		)
		expect(pendingUpdates).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					status: "pending",
					toolCallId: acpId,
					rawOutput: { delta: "chunk1" },
					_meta: { generatedChars: "chunk1".length, piToolCallId: "tc-every-delta-1" },
				}),
			}),
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					status: "pending",
					toolCallId: acpId,
					rawOutput: { delta: "chunk2" },
					_meta: { generatedChars: "chunk1chunk2".length, piToolCallId: "tc-every-delta-1" },
				}),
			}),
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					status: "pending",
					toolCallId: acpId,
					rawOutput: { delta: "chunk3" },
					_meta: { generatedChars: "chunk1chunk2chunk3".length, piToolCallId: "tc-every-delta-1" },
				}),
			}),
		])
	})

	// Spec test 3: deltas for a toolCallId that was never announced via
	// toolcall_start must produce ZERO tool_call_update notifications.
	it("skips toolcall_delta for tool calls that were not announced via toolcall_start", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			// No prior toolcall_start — tc-orphan-1 is not in announcedToolCallIds.
			fake.emit(makeToolcallDelta("tc-orphan-1", "bash", { command: "ls" }))
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		const pendingUpdates = updates.filter(
			(u) =>
				u.update.sessionUpdate === "tool_call_update" &&
				u.update.status === "pending" &&
				u.update.toolCallId === "tc-orphan-1",
		)
		expect(pendingUpdates).toHaveLength(0)
	})

	// Spec test 4: hidden tool calls (system Agent) must produce zero
	// tool_call_update notifications even when the delta stream is active.
	it("skips toolcall_delta for hidden (system) tool calls", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-hidden-delta-1",
								name: "Agent",
								arguments: { visibility: "system", prompt: "classify" },
							},
						],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit(
				makeToolcallDelta("tc-hidden-delta-1", "Agent", {
					visibility: "system",
					prompt: "classify this request",
				}),
			)
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		// No tool_call (from toolcall_start) AND no tool_call_update (from delta).
		expect(updates.some((u) => u.update.sessionUpdate === "tool_call")).toBe(false)
		const pendingUpdates = updates.filter(
			(u) => u.update.sessionUpdate === "tool_call_update" && u.update.toolCallId === "tc-hidden-delta-1",
		)
		expect(pendingUpdates).toHaveLength(0)
	})

	// Spec test 5: empty arguments (`{}`) carry no useful content — the
	// handler must skip them rather than emit a rawInput={} update.
	it("skips toolcall_delta events whose arguments are still empty", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "tc-empty-1",
								name: "write",
								arguments: {},
							},
						],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit(makeToolcallDelta("tc-empty-1", "write", {}))
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "run" }],
		})
		expect(res.stopReason).toBe("end_turn")

		const pendingUpdates = updates.filter(
			(u) => u.update.sessionUpdate === "tool_call_update" && u.update.toolCallId === "tc-empty-1",
		)
		expect(pendingUpdates).toHaveLength(0)
	})

	it("extracts the correct content field for write and edit tool calls", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })

			// write tool — content field
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: {
						role: "assistant",
						content: [{ type: "toolCall", id: "tc-write-1", name: "write", arguments: {} }],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit(makeToolcallDelta("tc-write-1", "write", { content: "hello world" }))
			// edit tool — newText field
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 1,
					partial: {
						role: "assistant",
						content: [
							{ type: "toolCall", id: "tc-write-1", name: "write", arguments: {} },
							{ type: "toolCall", id: "tc-edit-1", name: "edit", arguments: {} },
						],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit(makeToolcallDelta("tc-edit-1", "edit", { newText: "abc" }))
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "run" }] })
		expect(res.stopReason).toBe("end_turn")

		const toolCalls = updates.filter((u) => u.update.sessionUpdate === "tool_call")
		expect(toolCalls).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call",
					status: "pending",
					toolCallId: expect.stringMatching(/^kt\.write\.\d+$/),
					_meta: { piToolCallId: "tc-write-1" },
				}),
			}),
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call",
					status: "pending",
					toolCallId: expect.stringMatching(/^kt\.edit\.\d+$/),
					_meta: { piToolCallId: "tc-edit-1" },
				}),
			}),
		])
		const writeAcpId = (toolCalls[0].update as { toolCallId: string }).toolCallId
		const editAcpId = (toolCalls[1].update as { toolCallId: string }).toolCallId

		const toolCallUpdates = updates.filter((u) => u.update.sessionUpdate === "tool_call_update")
		expect(toolCallUpdates).toEqual([
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					status: "pending",
					toolCallId: writeAcpId,
					rawOutput: { delta: "hello world" },
					_meta: { generatedChars: 11, piToolCallId: "tc-write-1" },
				}),
			}),
			expect.objectContaining({
				update: expect.objectContaining({
					sessionUpdate: "tool_call_update",
					status: "pending",
					toolCallId: editAcpId,
					rawOutput: { delta: "abc" },
					_meta: { generatedChars: 3, piToolCallId: "tc-edit-1" },
				}),
			}),
		])
	})
})

// Ticket #04 — Per-Turn Diffs. The edit and write tools carry the diff data in
// their own arguments (edit: args.edits[]; write: args.content + pre-write file
// content read at tool_execution_start). tool_execution_end for those tools
// must attach ACP `diff` content blocks to the terminal tool_call_update — in
// addition to the existing text/image content, never replacing it. Read-only
// tools emit no diffs. Args only travel on tool_execution_start, so the server
// captures FileChange data there and emits it at tool_execution_end.
describe("KimchiAcpAgent per-turn diffs", () => {
	let fake: FakeAgentSession
	let agent: KimchiAcpAgent
	let sessionId: string
	let updates: SessionNotification[]
	let tmpDir: string

	beforeEach(async () => {
		tmpDir = mkdtempSync(join(tmpdir(), "kimchi-acp-diff-"))
		fake = new FakeAgentSession("session-diff", tmpDir)
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const rec = createRecordingConnection()
		updates = rec.updates
		agent = new KimchiAcpAgent(rec.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})
		const res = await agent.newSession({ cwd: tmpDir, mcpServers: [] })
		sessionId = res.sessionId
	})

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true })
	})

	// Upstream toolCallIds are rewritten to session-unique ACP ids (kt.<tool>.N)
	// on the wire; the pi id survives in _meta.piToolCallId — key off that.
	const terminalContent = (piToolCallId: string): unknown[] => {
		const terminal = updates.find(
			(u) =>
				u.update.sessionUpdate === "tool_call_update" &&
				(u.update as { _meta?: { piToolCallId?: string } })._meta?.piToolCallId === piToolCallId &&
				((u.update as { status?: string }).status === "completed" ||
					(u.update as { status?: string }).status === "failed"),
		)
		expect(terminal).toBeDefined()
		return (terminal?.update as { content: unknown[] }).content
	}

	it("emits one diff content block for an edit tool call with a single edit", async () => {
		const target = join(tmpDir, "a.txt")
		writeFileSync(target, "hello world")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-edit-1",
				toolName: "edit",
				args: { path: target, edits: [{ oldText: "hello", newText: "goodbye" }] },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-edit-1",
				toolName: "edit",
				result: { content: [{ type: "text", text: "Edited a.txt" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")

		// Existing text content preserved; the diff block is additional content.
		expect(terminalContent("tc-edit-1")).toEqual([
			{ type: "content", content: { type: "text", text: "Edited a.txt" } },
			{ type: "diff", path: target, oldText: "hello", newText: "goodbye" },
		])
	})

	// pi's edit tool accepts a legacy single-edit arg shape {path, oldText,
	// newText} (no edits array) and normalizes it internally. A legacy-shape
	// call must still emit its diff rather than silently producing none.
	it("emits a diff for an edit tool call using the legacy single-edit arg shape", async () => {
		const target = join(tmpDir, "legacy.txt")
		writeFileSync(target, "old text")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-edit-legacy",
				toolName: "edit",
				args: { path: target, oldText: "old text", newText: "new text" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-edit-legacy",
				toolName: "edit",
				result: { content: [{ type: "text", text: "Edited legacy.txt" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")

		const content = terminalContent("tc-edit-legacy") as Array<{ type: string }>
		const diffs = content.filter((b) => b.type === "diff")
		expect(diffs).toEqual([{ type: "diff", path: target, oldText: "old text", newText: "new text" }])
	})

	it("emits one diff content block per edit for an edit tool call with multiple edits", async () => {
		const target = join(tmpDir, "multi.txt")
		writeFileSync(target, "one two")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",

				toolCallId: "tc-edit-2",
				toolName: "edit",
				args: {
					path: target,
					edits: [
						{ oldText: "one", newText: "1" },
						{ oldText: "two", newText: "2" },
					],
				},
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-edit-2",
				toolName: "edit",
				result: { content: [{ type: "text", text: "Edited multi.txt" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")

		const content = terminalContent("tc-edit-2") as Array<{ type: string }>
		const diffs = content.filter((b) => b.type === "diff")
		expect(diffs).toEqual([
			{ type: "diff", path: target, oldText: "one", newText: "1" },
			{ type: "diff", path: target, oldText: "two", newText: "2" },
		])
		// Text content preserved alongside the diffs.
		expect(content.some((b) => b.type === "content")).toBe(true)
	})

	// Relative path exercises the server-side cwd resolution: the pre-write
	// read and the emitted diff path both resolve against the session cwd —
	// protocol compatibility requires absolute paths on the wire.
	it("emits a diff with oldText null for a write tool call creating a new file", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-write-new",
				toolName: "write",
				args: { path: "brand-new.txt", content: "fresh content" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-write-new",
				toolName: "write",
				result: { content: [{ type: "text", text: "Wrote brand-new.txt" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")

		const content = terminalContent("tc-write-new") as Array<{ type: string }>
		const diffs = content.filter((b) => b.type === "diff")
		expect(diffs).toEqual([
			{ type: "diff", path: join(tmpDir, "brand-new.txt"), newText: "fresh content", oldText: null },
		])
	})

	// Overwrite: tool_execution_start must read the existing file into
	// TurnContext.preWriteContents so the diff carries it as oldText.
	it("emits a diff with the previous content as oldText for a write tool call overwriting a file", async () => {
		const target = join(tmpDir, "existing.txt")
		writeFileSync(target, "before content")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-write-over",
				toolName: "write",
				args: { path: target, content: "after content" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-write-over",
				toolName: "write",
				result: { content: [{ type: "text", text: "Wrote existing.txt" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")

		const content = terminalContent("tc-write-over") as Array<{ type: string }>
		const diffs = content.filter((b) => b.type === "diff")
		expect(diffs).toEqual([{ type: "diff", path: target, oldText: "before content", newText: "after content" }])
	})

	// pi's write tool resolves args.path with stripAtPrefix +
	// normalizeUnicodeSpaces before touching disk. The pre-write read must
	// match that resolution or an overwrite of "@notes.txt" / "a b.txt" (typed
	// as "a\u00A0b.txt") would be misclassified as a new-file 'add'.
	it("resolves @-prefixed and unicode-space write paths for the pre-write read", async () => {
		const atTarget = join(tmpDir, "notes.txt")
		writeFileSync(atTarget, "at before")
		const spaceTarget = join(tmpDir, "my file.txt")
		writeFileSync(spaceTarget, "space before")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-write-at",
				toolName: "write",
				args: { path: "@notes.txt", content: "at after" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-write-at",
				toolName: "write",
				result: { content: [{ type: "text", text: "ok" }] },
				isError: false,
			})
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-write-nbsp",
				toolName: "write",
				// No-break space as typed by an LLM mimicking the on-disk name.
				args: { path: join(tmpDir, "my file.txt"), content: "space after" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-write-nbsp",
				toolName: "write",
				result: { content: [{ type: "text", text: "ok" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")

		// Emitted diff paths are absolute and normalized (the same
		// resolution pi's write tool applies — protocol compatibility).
		const atDiffs = (terminalContent("tc-write-at") as Array<{ type: string }>).filter((b) => b.type === "diff")
		expect(atDiffs).toEqual([
			{ type: "diff", path: join(tmpDir, "notes.txt"), oldText: "at before", newText: "at after" },
		])
		const nbspDiffs = (terminalContent("tc-write-nbsp") as Array<{ type: string }>).filter((b) => b.type === "diff")
		expect(nbspDiffs).toEqual([
			{ type: "diff", path: join(tmpDir, "my file.txt"), oldText: "space before", newText: "space after" },
		])
	})

	it("emits no diff content blocks for read-only tool calls", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			for (const [toolCallId, toolName, args] of [
				["tc-bash", "bash", { command: "true" }],
				["tc-read", "read", { path: join(tmpDir, "a.txt") }],
				["tc-grep", "grep", { pattern: "foo" }],
			] as const) {
				fake.emit({ type: "tool_execution_start", toolCallId, toolName, args })
				fake.emit({
					type: "tool_execution_end",
					toolCallId,
					toolName,
					result: { content: [{ type: "text", text: "ok" }] },
					isError: false,
				})
			}
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")

		for (const toolCallId of ["tc-bash", "tc-read", "tc-grep"]) {
			const content = terminalContent(toolCallId) as Array<{ type: string }>
			expect(content.some((b) => b.type === "diff")).toBe(false)
		}
	})

	// A failed mutation must not surface a diff — the client would otherwise
	// render a change that never landed.
	it("emits no diff content blocks when the edit/write tool call failed", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-edit-fail",
				toolName: "edit",
				args: { path: join(tmpDir, "a.txt"), edits: [{ oldText: "x", newText: "y" }] },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-edit-fail",
				toolName: "edit",
				result: { content: [{ type: "text", text: "boom" }] },
				isError: true,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")

		const content = terminalContent("tc-edit-fail") as Array<{ type: string }>
		expect(content.some((b) => b.type === "diff")).toBe(false)
	})
})

// Live turns: generated files flush at turn end as `resource_link`
// chunks carrying `_meta["kimchi.dev"].type = "artifact"`, attached to the
// turn's last text block id.
describe("generated artifacts (live turns)", () => {
	let tmpDir: string
	let fake: FakeAgentSession
	let agent: KimchiAcpAgent
	let updates: SessionNotification[]
	let sessionId: string

	beforeEach(async () => {
		tmpDir = mkdtempSync(join(tmpdir(), "kimchi-acp-artifacts-"))
		fake = new FakeAgentSession("session-artifacts", tmpDir)
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const rec = createRecordingConnection()
		updates = rec.updates
		agent = new KimchiAcpAgent(rec.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})
		await agent.initialize({
			protocolVersion: 1,
			clientCapabilities: { _meta: { "kimchi.dev": { artifacts: true } } },
		})
		const res = await agent.newSession({ cwd: tmpDir, mcpServers: [] })
		sessionId = res.sessionId
	})

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true })
	})

	const assistantMessageEnd = (text: string, content?: unknown[], timestamp = 0): AgentSessionEvent => ({
		type: "message_end",
		message: makeAssistantMessage(content ?? [{ type: "text", text }], timestamp),
	})

	// Emits one text_delta/thinking_delta on the given content index (mirrors
	// the model-attribution suite's emitDelta helper).
	const emitDelta = (
		type: "text_delta" | "thinking_delta",
		contentIndex: number,
		delta: string,
		timestamp = 0,
	): void => {
		fake.emit({
			type: "message_update",
			assistantMessageEvent: {
				type,
				delta,
				contentIndex,
				partial: {} as unknown as AssistantMessage,
			},
			message: makeAssistantMessage(undefined, timestamp),
		})
	}

	const attachArtifactRecorder = (source: FakeAgentSession = fake) => {
		const recorder = createExtensionApi()
		artifactRecorderExtension(recorder.api)
		const sessionManager = asSession(source).sessionManager
		const context = { ...createContext({ cwd: tmpDir }), sessionManager }
		// Match production's shared execution snapshot and concurrency scope.
		setSnapshotArtifactsOptIn(sessionManager, true)
		onTestFinished(() => setSnapshotArtifactsOptIn(sessionManager, false))
		source.subscribe((event) => {
			for (const handler of recorder.getHandlers(event.type)) void handler(event, context)
		})
		return recorder
	}

	// Artifact link chunks, narrowed to messageId + link content + kimchi.dev
	// meta blob (tests assert both link fields and merged attribution fields).
	const artifactChunks = (notifications = updates) =>
		notifications.flatMap((u) => {
			if (u.update.sessionUpdate !== "agent_message_chunk") return []
			const meta = (u.update as { _meta?: { "kimchi.dev"?: Record<string, unknown> } })._meta?.["kimchi.dev"]
			if (meta?.type !== "artifact") return []
			const content = (u.update as { content?: Record<string, unknown> }).content ?? {}
			if (content.type !== "resource_link") return []
			return [
				{
					messageId: u.update.messageId,
					uri: content.uri,
					name: content.name,
					mimeType: content.mimeType,
					meta,
				},
			]
		})

	it("attaches artifacts meta to the assistant message's block id for a write tool call", async () => {
		const target = join(tmpDir, "slides.pptx")
		writeFileSync(target, "pptx bytes")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-write-pptx",
				toolName: "write",
				args: { path: target, content: "pptx bytes" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-write-pptx",
				toolName: "write",
				result: { content: [{ type: "text", text: "Wrote slides.pptx" }] },
				isError: false,
			})
			fake.emit(assistantMessageEnd("Here are your slides."))
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")

		const chunks = artifactChunks()
		expect(chunks).toHaveLength(1)
		expect(chunks[0]).toMatchObject({
			name: "slides.pptx",
			uri: pathToFileURL(target).href,
			mimeType: expect.stringContaining("presentationml"),
		})
		// Attached to a real replicated block id, not a fresh one.
		const textIds = messageChunks(updates).map((c) => c.messageId)
		expect(textIds).toContain(chunks[0].messageId)
		// Artifact chunks emit at finalizeTurn — after all message chunks.
		// (usage_update may still follow.)
		const textIdx = updates.findIndex((u) => {
			if (u.update.sessionUpdate !== "agent_message_chunk") return false
			return (u.update as { content?: { text?: string } }).content?.text === "Here are your slides."
		})
		const artifactIdx = updates.findIndex((u) => {
			if (u.update.sessionUpdate !== "agent_message_chunk") return false
			return (u.update as { content?: { type?: string } }).content?.type === "resource_link"
		})
		expect(artifactIdx).toBeGreaterThan(textIdx)
	})

	it("emits tool-declared artifacts mid-turn (before review UI), no duplicate at turn end", async () => {
		const plan = join(tmpDir, "plan.md")
		const sourceTimestamp = 1_700_000_000_123
		writeFileSync(plan, "# Plan")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			// A text block must already exist for mid-turn attachment.
			emitDelta("text_delta", 0, "First part ", sourceTimestamp)
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-declare",
				toolName: "custom_doc_tool",
				args: { path: plan },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-declare",
				toolName: "custom_doc_tool",
				result: {
					content: [{ type: "text", text: "Doc saved." }],
					details: { artifacts: [{ path: plan }] },
				},
				isError: false,
			})
			// Streaming continues for the same turn AFTER tool completion.
			emitDelta("text_delta", 0, "second part", sourceTimestamp)
			fake.emit(assistantMessageEnd("First part second part", undefined, sourceTimestamp))
			fake.emit(agentEnd())
		}
		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "plan" }] })
		expect(res.stopReason).toBe("end_turn")
		// Exactly one chip: emitNow removed it from the turn-end flush.
		const chunks = artifactChunks()
		expect(chunks).toHaveLength(1)
		expect(chunks[0].uri).toBe(pathToFileURL(plan).href)
		expect(chunks[0].meta).toMatchObject({
			type: "artifact",
			modelId: "anthropic/claude",
			sourceTimestamp: "2023-11-14T22:13:20.123Z",
		})
		const chipIdx = updates.findIndex(
			(u) =>
				u.update.sessionUpdate === "agent_message_chunk" &&
				(u.update as { content?: { type?: string } }).content?.type === "resource_link",
		)
		const laterTextIdx = updates.findIndex(
			(u) =>
				u.update.sessionUpdate === "agent_message_chunk" &&
				(u.update as { content?: { text?: string } }).content?.text === "second part",
		)
		expect(chipIdx).toBeGreaterThan(-1)
		expect(laterTextIdx).toBeGreaterThan(-1)
		// Mid-turn: chip landed before the rest of the turn's streaming —
		// i.e. immediately at tool completion.
		expect(chipIdx).toBeLessThan(laterTextIdx)
	})

	it("drops a declared artifact deleted before any text allowed it to emit", async () => {
		const declared = join(tmpDir, "deleted-declaration.md")
		const recorder = attachArtifactRecorder()
		const declarationTurn = makeAssistantMessage([
			{ type: "toolCall", id: "tc-declare-before-text", name: "custom_doc_tool", arguments: { path: declared } },
		])
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-declare-before-text",
				toolName: "custom_doc_tool",
				args: { path: declared },
			})
			writeFileSync(declared, "# Temporary plan")
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-declare-before-text",
				toolName: "custom_doc_tool",
				result: {
					content: [{ type: "text", text: "Plan saved." }],
					details: { artifacts: [{ path: declared }] },
				},
				isError: false,
			})
			// The declaration is recorded while the file exists, but no text
			// block is available for emitNow to attach it to.
			fake.emit({ type: "message_end", message: declarationTurn })
			fake.emit({
				type: "turn_end",
				message: declarationTurn,
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "tc-declare-before-text",
						toolName: "custom_doc_tool",
						content: [{ type: "text", text: "Plan saved." }],
						details: { artifacts: [{ path: declared }] },
						isError: false,
						timestamp: Date.now(),
					},
				],
			})
			rmSync(declared)
			const textTurn = makeAssistantMessage([{ type: "text", text: "The plan was removed." }])
			fake.emit({ type: "message_end", message: textTurn })
			fake.emit({ type: "turn_end", message: textTurn, toolResults: [] })
			fake.emit(agentEnd())
			fake.emit({ type: "agent_settled" } as AgentSessionEvent)
		}

		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "Write a temporary plan" }] })
		const rows = recorder.getAppendedEntries<ArtifactsEntry>(ARTIFACTS_ENTRY_TYPE)
		const loaded = new FakeAgentSession("loaded-deleted-declaration", tmpDir)
		loaded.branch = [
			userTextEntry("Write a temporary plan", "u1", null),
			assistantTextEntry("The plan was removed.", "a1", "u1"),
			...(rows.length > 0 ? [{ type: "custom", customType: ARTIFACTS_ENTRY_TYPE, data: rows[0] } as never] : []),
		]
		const replay = createRecordingConnection()
		const replayAgent = new KimchiAcpAgent(replay.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("unused")),
			sessionLoader: async () => asSession(loaded),
		})
		await replayAgent.initialize({ protocolVersion: 1, clientCapabilities: {} })
		await replayAgent.loadSession({ sessionId: loaded.sessionId, cwd: tmpDir, mcpServers: [] })
		expect({
			live: artifactChunks().map((chunk) => chunk.uri),
			recorded: rows.flatMap((row) => row.artifacts.map((artifact) => pathToFileURL(artifact.path).href)),
			replayed: artifactChunks(replay.updates).map((chunk) => chunk.uri),
		}).toEqual({ live: [], recorded: [], replayed: [] })
	})

	it("detects artifacts mentioned in bash output and dedupes across calls", async () => {
		const target = join(tmpDir, "report.pdf")
		writeFileSync(target, "pdf")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			for (const toolCallId of ["tc-bash-1", "tc-bash-2"]) {
				fake.emit({ type: "tool_execution_start", toolCallId, toolName: "bash", args: { command: "make report" } })
				fake.emit({
					type: "tool_execution_end",
					toolCallId,
					toolName: "bash",
					result: { content: [{ type: "text", text: `wrote ${target}` }] },
					isError: false,
				})
			}
			fake.emit(assistantMessageEnd("Done."))
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")

		const chunks = artifactChunks()
		expect(chunks).toHaveLength(1)
		expect(chunks.map((c) => c.uri)).toEqual([pathToFileURL(target).href])
	})

	it("keeps snapshot-derived links invisible to an empty-capability client", async () => {
		const legacy = new FakeAgentSession("session-artifacts-no-opt-in", tmpDir)
		const recording = createRecordingConnection()
		const legacyAgent = new KimchiAcpAgent(recording.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(legacy),
		})
		await legacyAgent.initialize({ protocolVersion: 1, clientCapabilities: {} })
		const opened = await legacyAgent.newSession({ cwd: tmpDir, mcpServers: [] })
		const written = join(tmpDir, "legacy-write.md")
		const silent = join(tmpDir, "legacy-silent.html")
		legacy.promptImpl = async () => {
			legacy.emit({ type: "agent_start" })
			legacy.emit({
				type: "tool_execution_start",
				toolCallId: "tc-legacy-write",
				toolName: "write",
				args: { path: written, content: "legacy" },
			})
			writeFileSync(written, "legacy")
			legacy.emit({
				type: "tool_execution_end",
				toolCallId: "tc-legacy-write",
				toolName: "write",
				result: { content: [{ type: "text", text: "Wrote legacy.md" }] },
				isError: false,
			})
			legacy.emit({
				type: "tool_execution_start",
				toolCallId: "tc-legacy-silent",
				toolName: "bash",
				args: { command: "node build.js" },
			})
			writeFileSync(silent, "<h1>Silent</h1>")
			legacy.emit({
				type: "tool_execution_end",
				toolCallId: "tc-legacy-silent",
				toolName: "bash",
				result: { content: [] },
				isError: false,
			})
			legacy.emit(assistantMessageEnd("Done."))
			legacy.emit(agentEnd())
		}
		await legacyAgent.prompt({ sessionId: opened.sessionId, prompt: [{ type: "text", text: "Build" }] })
		expect(artifactChunks(recording.updates).map((chunk) => chunk.uri)).toEqual([pathToFileURL(written).href])
	})

	it("includes a final HTML file created by a silent foreground build after an intermediate write", async () => {
		const template = join(tmpDir, "_code-reviewer-prd.template.html")
		const finalReport = join(tmpDir, "code-reviewer-rebuild-prd.html")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-write-template",
				toolName: "write",
				args: { path: template, content: "<template>" },
			})
			writeFileSync(template, "<template>")
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-write-template",
				toolName: "write",
				result: { content: [{ type: "text", text: "Wrote template." }] },
				isError: false,
			})
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-silent-build",
				toolName: "bash",
				args: { command: "node build-report.js" },
			})
			// Simulate the foreground script's side effect: no redirect and no
			// stdout path token, only a file created after execution starts.
			writeFileSync(finalReport, "<h1>Final report</h1>")
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-silent-build",
				toolName: "bash",
				result: { content: [] },

				isError: false,
			})
			fake.emit(assistantMessageEnd("Built code-reviewer-rebuild-prd.html."))
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "Build the report" }] })
		expect(res.stopReason).toBe("end_turn")
		expect(artifactChunks().map((chunk) => ({ name: chunk.name, uri: chunk.uri }))).toEqual([
			{ name: "_code-reviewer-prd.template.html", uri: pathToFileURL(template).href },
			{ name: "code-reviewer-rebuild-prd.html", uri: pathToFileURL(finalReport).href },
		])
	})

	it("does not duplicate a snapshot-detected file also printed by Bash", async () => {
		const finalReport = join(tmpDir, "final.html")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-printed-build",
				toolName: "bash",
				args: { command: "node build.js" },
			})
			writeFileSync(finalReport, "<h1>Final</h1>")
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-printed-build",
				toolName: "bash",
				result: { content: [{ type: "text", text: "wrote final.html" }] },
				isError: false,
			})
			fake.emit(assistantMessageEnd("Done."))
			fake.emit(agentEnd())
		}

		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "Build" }] })
		expect(artifactChunks().map((chunk) => chunk.uri)).toEqual([pathToFileURL(finalReport).href])
	})

	it("preserves nested write and output-sniff artifacts without client opt-in or snapshot rows", async () => {
		const legacy = new FakeAgentSession("session-nested-legacy-artifacts", tmpDir)
		const recording = createRecordingConnection()
		const legacyAgent = new KimchiAcpAgent(recording.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(legacy),
		})
		await legacyAgent.initialize({ protocolVersion: 1, clientCapabilities: {} })
		const opened = await legacyAgent.newSession({ cwd: tmpDir, mcpServers: [] })
		const recorder = createExtensionApi()
		artifactRecorderExtension(recorder.api)
		const context = createContext({ cwd: tmpDir })
		legacy.subscribe((event) => {
			for (const handler of recorder.getHandlers(event.type)) void handler(event, context)
		})
		const written = join(tmpDir, "nested-write.md")
		const sniffed = join(tmpDir, "nested-sniff.html")
		legacy.promptImpl = async () => {
			legacy.emit({ type: "agent_start" })
			legacy.emit({
				type: "tool_execution_start",
				toolCallId: "tc-nested-write",
				toolName: "write",
				args: { path: written, content: "nested" },
				parentToolCallId: "tc-subagent",
			})
			writeFileSync(written, "nested")
			legacy.emit({
				type: "tool_execution_end",
				toolCallId: "tc-nested-write",
				toolName: "write",
				result: { content: [{ type: "text", text: "Wrote nested-write.md" }] },
				isError: false,
				parentToolCallId: "tc-subagent",
			})
			legacy.emit({
				type: "tool_execution_start",
				toolCallId: "tc-nested-sniff",
				toolName: "bash",
				args: { command: "node nested-build.js" },
				parentToolCallId: "tc-subagent",
			})
			writeFileSync(sniffed, "<h1>Nested</h1>")
			legacy.emit({
				type: "tool_execution_end",
				toolCallId: "tc-nested-sniff",
				toolName: "bash",
				result: { content: [{ type: "text", text: "Wrote nested-sniff.html" }] },
				isError: false,
				parentToolCallId: "tc-subagent",
			})
			const message = makeAssistantMessage([
				{ type: "text", text: "Nested legacy artifacts finished." },
				{ type: "toolCall", id: "tc-nested-write", name: "write", arguments: { path: written } },
				{ type: "toolCall", id: "tc-nested-sniff", name: "bash", arguments: { command: "node nested-build.js" } },
			])
			legacy.emit({ type: "message_end", message })
			legacy.emit({
				type: "turn_end",
				message,
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "tc-nested-write",
						toolName: "write",
						content: [{ type: "text", text: "Wrote nested-write.md" }],
						isError: false,
						timestamp: Date.now(),
					},
					{
						role: "toolResult",
						toolCallId: "tc-nested-sniff",
						toolName: "bash",
						content: [{ type: "text", text: "Wrote nested-sniff.html" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			})
			legacy.emit(agentEnd())
			legacy.emit({ type: "agent_settled" } as AgentSessionEvent)
		}

		await legacyAgent.prompt({ sessionId: opened.sessionId, prompt: [{ type: "text", text: "Write in a subagent" }] })
		const expectedUris = [pathToFileURL(written).href, pathToFileURL(sniffed).href]
		expect(artifactChunks(recording.updates).map((chunk) => chunk.uri)).toEqual(expectedUris)
		const rows = recorder.getAppendedEntries<ArtifactsEntry>(ARTIFACTS_ENTRY_TYPE)
		expect(rows[0].artifacts).toEqual([
			{ path: written, name: "nested-write.md", mimeType: "text/markdown", sniffed: false },
			{ path: sniffed, name: "nested-sniff.html", mimeType: "text/html", sniffed: true },
		])

		const loaded = new FakeAgentSession("loaded-nested-legacy-artifacts", tmpDir)
		loaded.branch = [
			userTextEntry("Write in a subagent", "u1", null),
			assistantTextEntry("Nested legacy artifacts finished.", "a1", "u1"),
			{ type: "custom", customType: ARTIFACTS_ENTRY_TYPE, data: rows[0] } as never,
		]
		const replay = createRecordingConnection()
		const replayAgent = new KimchiAcpAgent(replay.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("unused")),
			sessionLoader: async () => asSession(loaded),
		})
		await replayAgent.initialize({ protocolVersion: 1, clientCapabilities: {} })
		await replayAgent.loadSession({ sessionId: loaded.sessionId, cwd: tmpDir, mcpServers: [] })
		expect(artifactChunks(replay.updates).map((chunk) => chunk.uri)).toEqual(expectedUris)
	})

	it("ignores nested silent builds without hiding their tool-call UI or recording replay artifacts", async () => {
		const nestedReport = join(tmpDir, "nested-final.html")
		const recorder = attachArtifactRecorder()
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-nested-build",
				toolName: "bash",
				args: { command: "node nested-build.js" },
				parentToolCallId: "tc-subagent",
			})
			writeFileSync(nestedReport, "<h1>Nested</h1>")
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-nested-build",
				toolName: "bash",
				result: { content: [] },
				isError: false,
				parentToolCallId: "tc-subagent",
			})
			fake.emit(assistantMessageEnd("Nested build finished."))
			fake.emit(agentEnd())
			fake.emit({ type: "agent_settled" } as AgentSessionEvent)
		}

		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "Build in a subagent" }] })
		expect(artifactChunks()).toEqual([])
		expect(
			updates.some(
				(update) => update.update.sessionUpdate === "tool_call" && update.update.title.includes("node nested-build.js"),
			),
		).toBe(true)
		expect(recorder.getAppendedEntries(ARTIFACTS_ENTRY_TYPE)).toEqual([])

		const loaded = new FakeAgentSession("loaded-nested-build", tmpDir)
		loaded.branch = [
			userTextEntry("Build in a subagent", "u1", null),
			assistantTextEntry("Nested build finished.", "a1", "u1"),
		]
		const replay = createRecordingConnection()
		const replayAgent = new KimchiAcpAgent(replay.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("unused")),
			sessionLoader: async () => asSession(loaded),
		})
		await replayAgent.loadSession({ sessionId: loaded.sessionId, cwd: tmpDir, mcpServers: [] })
		expect(artifactChunks(replay.updates)).toEqual([])
	})

	it("does not expose or record a silent file change at background handoff", async () => {
		const command = "node build.js"
		const report = join(tmpDir, "background-final.html")
		const recorder = attachArtifactRecorder()
		const ops = createFakeOps()
		const registry = createProcessRegistry()
		const handle = registry.spawn(ops, command, tmpDir, undefined, { limitSeconds: 600 })
		const state: BashSessionState = {
			registry,
			coordinator: createReviewCoordinator({ registry, handoffSeconds: 2 }),
			delivery: createTerminalDelivery(),
			limitSeconds: 600,
			sessionKind: "user-facing",
			cwd: tmpDir,
		}
		setSessionState(sessionId, state)
		const details = { handle, exited: false, exitCode: null, handoff: true }
		const args = { command }
		const message = makeAssistantMessage([
			{ type: "text", text: "The build is still running." },
			{ type: "toolCall", id: "tc-handoff-silent", name: "bash", arguments: args },
		])
		onTestFinished(async () => {
			setSessionState(sessionId, undefined)
			await registry.shutdown().catch(() => {})
		})
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({ type: "tool_execution_start", toolCallId: "tc-handoff-silent", toolName: "bash", args })
			// Pre-exit side effects are not the final artifact of a background command.
			writeFileSync(report, "<h1>Build still running</h1>")
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-handoff-silent",
				toolName: "bash",
				result: { content: [{ type: "text", text: "Command handed off; still running." }], details },
				isError: false,
			})
			fake.emit({ type: "message_end", message })
			fake.emit({
				type: "turn_end",
				message,
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "tc-handoff-silent",
						toolName: "bash",
						content: [{ type: "text", text: "Command handed off; still running." }],
						details,
						isError: false,
						timestamp: Date.now(),
					},
				],
			})
			fake.emit(agentEnd())
			fake.emit({ type: "agent_settled" } as AgentSessionEvent)
		}

		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "Build in the background" }] })
		const handoff = updates.find(
			(update) =>
				update.update.sessionUpdate === "tool_call_update" &&
				(update.update as { rawOutput?: { details?: { handoff?: unknown } } }).rawOutput?.details?.handoff === true,
		)
		expect(handoff?.update).toMatchObject({ status: "in_progress" })
		const rows = recorder.getAppendedEntries<ArtifactsEntry>(ARTIFACTS_ENTRY_TYPE)
		const loaded = new FakeAgentSession("loaded-background-handoff", tmpDir)
		loaded.branch = [
			userTextEntry("Build in the background", "u1", null),
			assistantTextEntry("The build is still running.", "a1", "u1"),
			...(rows.length > 0 ? [{ type: "custom", customType: ARTIFACTS_ENTRY_TYPE, data: rows[0] } as never] : []),
		]
		const replay = createRecordingConnection()
		const replayAgent = new KimchiAcpAgent(replay.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("unused")),
			sessionLoader: async () => asSession(loaded),
		})
		await replayAgent.initialize({
			protocolVersion: 1,
			clientCapabilities: { _meta: { "kimchi.dev": { artifacts: true } } },
		})
		await replayAgent.loadSession({ sessionId: loaded.sessionId, cwd: tmpDir, mcpServers: [] })
		expect({
			live: artifactChunks().map((chunk) => chunk.uri),
			recorded: rows.flatMap((row) => row.artifacts.map((artifact) => pathToFileURL(artifact.path).href)),
			replayed: artifactChunks(replay.updates).map((chunk) => chunk.uri),
		}).toEqual({ live: [], recorded: [], replayed: [] })
	})

	it("refreshes a snapshot when cancellation drops a call and the next prompt reuses its ID", async () => {
		const target = join(tmpDir, "cancelled.html")
		writeFileSync(target, "before")
		let promptNumber = 0
		let cancelSeen = false
		let markToolStarted!: () => void
		const toolStarted = new Promise<void>((resolve) => {
			markToolStarted = resolve
		})
		fake.abortImpl = async () => {
			cancelSeen = true
		}
		fake.promptImpl = async () => {
			promptNumber++
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-reused",
				toolName: "bash",
				args: { command: "node build.js" },
			})
			if (promptNumber === 1) {
				writeFileSync(target, "after")
				markToolStarted()
				while (!cancelSeen) await delay(5)
				fake.emit(agentEnd())
				fake.emit({ type: "agent_settled" } as AgentSessionEvent)
				return
			}
			// The second invocation is read-only. A stale first-prompt snapshot
			// would mistake the cancelled command's modification for this call.
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-reused",
				toolName: "bash",
				result: { content: [] },
				isError: false,
			})
			fake.emit(assistantMessageEnd("Done."))
			fake.emit(agentEnd())
		}

		const first = agent.prompt({ sessionId, prompt: [{ type: "text", text: "Cancel an unfinished build" }] })
		await toolStarted
		await agent.cancel({ sessionId })
		expect(await first).toMatchObject({ stopReason: "cancelled" })
		const claim = { scope: fake.sessionManager, toolCallId: "tc-reused", consumer: "acp" as const }
		const cached = snapshotArtifactFiles("bash", { command: "node build.js" }, tmpDir, claim)
		expect(cached?.files.get(target)?.size).toBe(Buffer.byteLength("after"))
		releaseArtifactSnapshot(claim)
		expect(await agent.prompt({ sessionId, prompt: [{ type: "text", text: "Reuse the call ID" }] })).toMatchObject({
			stopReason: "end_turn",
		})
		expect(artifactChunks()).toEqual([])
	})

	it.each([
		{ kind: "direct write", fileName: "other-prompt.html" },
		{ kind: "non-opted redirect", fileName: "nested-redirect.html" },
		{ kind: "non-opted output sniff", fileName: "nested-sniff.html" },
		{ kind: "non-opted output sniff", fileName: "reverse-order.html", reverse: true },
		{ kind: "declaration", fileName: "declared.html" },
	])("does not attribute another session's $kind to a waiting Bash prompt", async ({
		kind,
		fileName,
		reverse = false,
	}) => {
		const waitingSession = new FakeAgentSession("session-waiting-for-bash", tmpDir)
		const writingSession = new FakeAgentSession("session-direct-writer", tmpDir)
		const sessionQueue = [waitingSession, writingSession]
		const sessionFactory: AcpSessionFactory = async () => {
			const next = sessionQueue.shift()
			if (!next) throw new Error("Unexpected extra session")
			return asSession(next)
		}
		const rec = createRecordingConnection()
		const concurrentAgent = new KimchiAcpAgent(rec.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})
		await concurrentAgent.initialize({
			protocolVersion: 1,
			clientCapabilities: { _meta: { "kimchi.dev": { artifacts: true } } },
		})
		const waitingId = (await concurrentAgent.newSession({ cwd: tmpDir, mcpServers: [] })).sessionId
		const writingId = (await concurrentAgent.newSession({ cwd: tmpDir, mcpServers: [] })).sessionId
		const waitingRecorder = attachArtifactRecorder(waitingSession)
		const writingRecorder = attachArtifactRecorder(writingSession)
		setSnapshotArtifactsOptIn(writingSession.sessionManager, false)
		const otherPromptReport = join(tmpDir, fileName)
		let signalBashStarted!: () => void
		let signalProducerStarted!: () => void
		let signalWriterFinished!: () => void
		const bashStarted = new Promise<void>((resolve) => {
			signalBashStarted = resolve
		})
		const producerStarted = new Promise<void>((resolve) => {
			signalProducerStarted = resolve
		})
		const writerFinished = new Promise<void>((resolve) => {
			signalWriterFinished = resolve
		})
		const finishRecordedPrompt = (
			source: FakeAgentSession,
			toolCallId: string,
			toolName: string,

			args: Record<string, unknown>,
			text: string,
			output: string,
			details?: { artifacts: Array<{ path: string; name: string }> },
		) => {
			const message = makeAssistantMessage([
				{ type: "text", text },
				{ type: "toolCall", id: toolCallId, name: toolName, arguments: args },
			])
			source.emit({ type: "message_end", message })
			source.emit({
				type: "turn_end",
				message,
				toolResults: [
					{
						role: "toolResult",
						toolCallId,
						toolName,
						content: output ? [{ type: "text", text: output }] : [],
						details,
						isError: false,
						timestamp: Date.now(),
					},
				],
			})
			source.emit(agentEnd())
			source.emit({ type: "agent_settled" } as AgentSessionEvent)
		}
		const waitArgs = { command: "node wait.js" }
		waitingSession.promptImpl = async () => {
			waitingSession.emit({ type: "agent_start" })
			waitingSession.emit({
				type: "tool_execution_start",
				toolCallId: "tc-other-prompt-bash",
				toolName: "bash",
				args: waitArgs,
			})
			signalBashStarted()
			await (reverse ? producerStarted : writerFinished)
			waitingSession.emit({
				type: "tool_execution_end",
				toolCallId: "tc-other-prompt-bash",
				toolName: "bash",
				result: { content: [] },
				isError: false,
			})
			finishRecordedPrompt(waitingSession, "tc-other-prompt-bash", "bash", waitArgs, "Bash done.", "")
			// In the reverse-order case, the waiting call has emitted and recorded
			// before the producer returns its validated legacy source.
			if (reverse) signalWriterFinished()
		}
		const producerToolName = kind === "direct write" ? "write" : kind === "declaration" ? "render_report" : "bash"
		const producerArgs =
			kind === "direct write"
				? { path: otherPromptReport, content: "<h1>Other prompt</h1>" }
				: kind === "non-opted redirect"
					? { command: `printf html > ${fileName}` }
					: kind === "non-opted output sniff"
						? { command: "node build.js" }
						: {}
		const producerStdout = kind === "non-opted output sniff" ? `Generated ${fileName}` : "Produced other prompt."
		const producerDetails =
			kind === "declaration" ? { artifacts: [{ path: otherPromptReport, name: fileName }] } : undefined
		writingSession.promptImpl = async () => {
			writingSession.emit({ type: "agent_start" })
			writingSession.emit({
				type: "tool_execution_start",
				toolCallId: "tc-other-prompt-producer",
				toolName: producerToolName,
				args: producerArgs,
			})
			writeFileSync(otherPromptReport, "<h1>Other prompt</h1>")
			if (reverse) {
				signalProducerStarted()
				await writerFinished
			}
			writingSession.emit({
				type: "tool_execution_end",
				toolCallId: "tc-other-prompt-producer",
				toolName: producerToolName,
				result: {
					content: [{ type: "text", text: producerStdout }],
					...(producerDetails ? { details: producerDetails } : {}),
				},
				isError: false,
			})
			finishRecordedPrompt(
				writingSession,
				"tc-other-prompt-producer",
				producerToolName,
				producerArgs,
				"Other prompt done.",
				producerStdout,
				producerDetails,
			)
			if (!reverse) signalWriterFinished()
		}

		const waitingPrompt = concurrentAgent.prompt({
			sessionId: waitingId,
			prompt: [{ type: "text", text: "Wait for a silent command" }],
		})
		await bashStarted
		const writingPrompt = concurrentAgent.prompt({
			sessionId: writingId,
			prompt: [{ type: "text", text: "Write directly" }],
		})
		if (reverse) {
			await waitingPrompt
			await writingPrompt
		} else {
			await writingPrompt
			await waitingPrompt
		}

		expect(artifactChunks(rec.updates).map((chunk) => chunk.uri)).toEqual([pathToFileURL(otherPromptReport).href])
		expect(writingRecorder.getAppendedEntries<ArtifactsEntry>(ARTIFACTS_ENTRY_TYPE)).toEqual([
			{
				v: 1,
				artifacts: [
					{
						path: otherPromptReport,
						name: fileName,
						mimeType: "text/html",
						sniffed: kind === "non-opted redirect" || kind === "non-opted output sniff",
					},
				],
			},
		])
		expect(waitingRecorder.getAppendedEntries(ARTIFACTS_ENTRY_TYPE)).toEqual([])
	})

	it("keeps a first prompt's template out of a second prompt that writes the final report and runs Bash", async () => {
		const template = join(tmpDir, "_code-reviewer-prd.template.html")
		const finalReport = join(tmpDir, "code-reviewer-rebuild-prd.html")
		let promptNumber = 0
		fake.promptImpl = async () => {
			promptNumber++
			fake.emit({ type: "agent_start" })
			if (promptNumber === 1) {
				fake.emit({
					type: "tool_execution_start",
					toolCallId: "tc-first-template",
					toolName: "write",
					args: { path: template, content: "<template>" },
				})
				writeFileSync(template, "<template>")
				fake.emit({
					type: "tool_execution_end",
					toolCallId: "tc-first-template",
					toolName: "write",
					result: { content: [{ type: "text", text: "Wrote template." }] },
					isError: false,
				})
				fake.emit(assistantMessageEnd("Template ready."))
				fake.emit(agentEnd())
				return
			}
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-second-final",
				toolName: "write",
				args: { path: finalReport, content: "<h1>Final</h1>" },
			})
			writeFileSync(finalReport, "<h1>Final</h1>")
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-second-final",
				toolName: "write",
				result: { content: [{ type: "text", text: "Wrote final." }] },
				isError: false,
			})
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-second-bash",
				toolName: "bash",
				args: { command: "node verify-report.js" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-second-bash",
				toolName: "bash",
				result: { content: [] },
				isError: false,
			})
			fake.emit(assistantMessageEnd("Final ready."))
			fake.emit(agentEnd())
		}

		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "Write template" }] })
		expect(artifactChunks().map((chunk) => chunk.uri)).toEqual([pathToFileURL(template).href])
		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "Write and verify final" }] })
		expect(artifactChunks().map((chunk) => chunk.uri)).toEqual([
			pathToFileURL(template).href,
			pathToFileURL(finalReport).href,
		])
	})

	it("records each prompt separately and replays only its recorded final files", async () => {
		const template = join(tmpDir, "_code-reviewer-prd.template.html")

		const finalReport = join(tmpDir, "code-reviewer-rebuild-prd.html")
		const recorder = attachArtifactRecorder()
		let promptNumber = 0
		const settle = (
			text: string,
			calls: { id: string; toolName: string; args: Record<string, unknown>; output: string }[],
		) => {
			const message = makeAssistantMessage([
				{ type: "text", text },
				...calls.map(({ id, toolName, args }) => ({ type: "toolCall" as const, id, name: toolName, arguments: args })),
			])
			fake.emit({ type: "message_end", message })
			fake.emit({
				type: "turn_end",
				message,
				toolResults: calls.map(({ id, toolName, output }) => ({
					role: "toolResult" as const,
					toolCallId: id,
					toolName,
					content: output ? [{ type: "text" as const, text: output }] : [],
					isError: false,
					timestamp: Date.now(),
				})),
			})
			fake.emit(agentEnd())
			fake.emit({ type: "agent_settled" } as AgentSessionEvent)
		}
		fake.promptImpl = async () => {
			promptNumber++
			fake.emit({ type: "agent_start" })
			if (promptNumber === 1) {
				const args = { path: template, content: "<template>" }
				fake.emit({ type: "tool_execution_start", toolCallId: "tc-row-template", toolName: "write", args })
				writeFileSync(template, args.content)
				fake.emit({
					type: "tool_execution_end",
					toolCallId: "tc-row-template",
					toolName: "write",
					result: { content: [{ type: "text", text: "Wrote template." }] },
					isError: false,
				})
				settle("Template ready.", [{ id: "tc-row-template", toolName: "write", args, output: "Wrote template." }])
				return
			}
			const writeArgs = { path: finalReport, content: "<h1>Final</h1>" }
			fake.emit({ type: "tool_execution_start", toolCallId: "tc-row-write", toolName: "write", args: writeArgs })
			writeFileSync(finalReport, writeArgs.content)
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-row-write",
				toolName: "write",
				result: { content: [{ type: "text", text: "Wrote final." }] },
				isError: false,
			})
			const bashArgs = { command: "node verify-report.js" }
			fake.emit({ type: "tool_execution_start", toolCallId: "tc-row-final", toolName: "bash", args: bashArgs })
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-row-final",
				toolName: "bash",
				result: { content: [] },
				isError: false,
			})
			settle("Final ready.", [
				{ id: "tc-row-write", toolName: "write", args: writeArgs, output: "Wrote final." },
				{ id: "tc-row-final", toolName: "bash", args: bashArgs, output: "" },
			])
		}

		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "Write the template" }] })
		let rows = recorder.getAppendedEntries<ArtifactsEntry>(ARTIFACTS_ENTRY_TYPE)
		expect(rows.map((row) => row.artifacts.map((artifact) => artifact.path))).toEqual([[template]])
		expect(artifactChunks().map((chunk) => chunk.uri)).toEqual([pathToFileURL(template).href])

		await agent.prompt({ sessionId, prompt: [{ type: "text", text: "Write and verify the final report" }] })
		rows = recorder.getAppendedEntries<ArtifactsEntry>(ARTIFACTS_ENTRY_TYPE)
		expect(rows).toHaveLength(2)
		expect(rows[1].artifacts).toEqual([
			{ path: finalReport, name: "code-reviewer-rebuild-prd.html", mimeType: "text/html", sniffed: false },
		])
		expect(artifactChunks().map((chunk) => chunk.uri)).toEqual([
			pathToFileURL(template).href,
			pathToFileURL(finalReport).href,
		])

		const loaded = new FakeAgentSession("loaded-two-prompt-artifacts", tmpDir)
		loaded.branch = [
			userTextEntry("Write the template", "u1", null),
			assistantBlocksEntry(
				[
					{ type: "text", text: "Template ready." },
					{ type: "toolCall", id: "tc-row-template", name: "write", arguments: { path: template } },
				],
				"a1",
				"u1",
			),
			toolResultEntry("tc-row-template", "write", "Wrote template.", false, "tr1", "a1"),
			{ type: "custom", customType: ARTIFACTS_ENTRY_TYPE, data: rows[0] } as never,
			userTextEntry("Write and verify the final report", "u2", "tr1"),
			assistantBlocksEntry(
				[
					{ type: "text", text: "Final ready." },
					{ type: "toolCall", id: "tc-row-write", name: "write", arguments: { path: finalReport } },
					{ type: "toolCall", id: "tc-row-final", name: "bash", arguments: { command: "node verify-report.js" } },
				],
				"a2",
				"u2",
			),
			toolResultEntry("tc-row-write", "write", "Wrote final.", false, "tr2", "a2"),
			toolResultEntry("tc-row-final", "bash", "", false, "tr3", "tr2"),
			{ type: "custom", customType: ARTIFACTS_ENTRY_TYPE, data: rows[1] } as never,
		]
		const replay = createRecordingConnection()
		const replayAgent = new KimchiAcpAgent(replay.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("unused")),
			sessionLoader: async () => asSession(loaded),
		})
		await replayAgent.initialize({
			protocolVersion: 1,
			clientCapabilities: { _meta: { "kimchi.dev": { artifacts: true } } },
		})
		await replayAgent.loadSession({ sessionId: loaded.sessionId, cwd: tmpDir, mcpServers: [] })
		expect(artifactChunks(replay.updates).map((chunk) => chunk.uri)).toEqual([
			pathToFileURL(template).href,
			pathToFileURL(finalReport).href,
		])
	})

	// A text-less turn has no id to attach to, and a fresh `km.` id has no
	// persisted counterpart for replay — so such artifacts are dropped.
	it("drops artifacts of a text-less turn rather than emitting on a fresh id", async () => {
		const target = join(tmpDir, "deck.pptx")
		writeFileSync(target, "pptx")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-only",
				toolName: "write",
				args: { path: target, content: "pptx" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-only",
				toolName: "write",
				result: { content: [{ type: "text", text: "done" }] },
				isError: false,
			})
			fake.emit(
				assistantMessageEnd("", [
					{ type: "toolCall", id: "tc-only", name: "write", arguments: { path: target, content: "pptx" } },
				]),
			)
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")
		expect(artifactChunks()).toEqual([])
	})

	// A mid-turn tool-only message produces artifacts without any block of
	// its own; turn-scoped emission attaches them at turn end to the turn's
	// LAST text block (the later content-bearing message).
	it("attaches a tool-only message's artifacts to the turn's last text block", async () => {
		const target = join(tmpDir, "notes.md")
		writeFileSync(target, "md")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-mid",
				toolName: "write",
				args: { path: target, content: "md" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-mid",
				toolName: "write",
				result: { content: [{ type: "text", text: "done" }] },
				isError: false,
			})
			fake.emit(
				assistantMessageEnd("", [
					{ type: "toolCall", id: "tc-mid", name: "write", arguments: { path: target, content: "md" } },
				]),
			)
			fake.emit(assistantMessageEnd("All done."))
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")

		const chunks = artifactChunks()
		expect(chunks).toHaveLength(1)
		const textChunk = messageChunks(updates).find((c) => c.text === "All done.")
		expect(chunks[0].messageId).toBe(textChunk?.messageId)

		expect(chunks[0].uri).toBe(pathToFileURL(target).href)
	})

	// The client's _meta rule is last-wins on the whole blob per messageId, so
	// the artifact chunk's _meta must MERGE the attribution the block already
	// carried — otherwise the chip chunk would wipe the model label.
	it("merges the block's model attribution into the artifact chunk meta", async () => {
		const target = join(tmpDir, "slides.pptx")
		const sourceTimestamp = 1_700_000_000_123
		writeFileSync(target, "pptx")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitDelta("text_delta", 0, "Here.", sourceTimestamp)
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-merge",
				toolName: "write",
				args: { path: target, content: "pptx" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-merge",
				toolName: "write",
				result: { content: [{ type: "text", text: "done" }] },
				isError: false,
			})
			fake.emit(assistantMessageEnd("Here.", undefined, sourceTimestamp))
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")

		const chunks = artifactChunks()
		expect(chunks).toHaveLength(1)
		expect(chunks[0].meta).toMatchObject({
			type: "artifact",
			modelId: expect.stringContaining("claude"),
			requestedModelId: expect.stringContaining("claude"),
			sourceTimestamp: "2023-11-14T22:13:20.123Z",
		})
	})

	// Text in message A, then a terminal tool-call-only message B: the
	// artifact attaches to A's block, whose attribution may be absent from
	// the emitted meta map — the noteTextBlock snapshot keeps the model
	// fields on the artifact.
	it("keeps model fields when the last text block predates a tool-only terminal message", async () => {
		const target = join(tmpDir, "plan.md")
		writeFileSync(target, "md")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitDelta("text_delta", 0, "Here is the plan.")
			fake.emit(assistantMessageEnd("Here is the plan."))
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-term",
				toolName: "write",
				args: { path: target, content: "md" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-term",
				toolName: "write",
				result: { content: [{ type: "text", text: "done" }] },
				isError: false,
			})
			fake.emit(
				assistantMessageEnd("", [
					{ type: "toolCall", id: "tc-term", name: "write", arguments: { path: target, content: "md" } },
				]),
			)
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")
		const chunks = artifactChunks()
		expect(chunks).toHaveLength(1)
		expect(chunks[0].meta).toMatchObject({
			modelId: expect.stringContaining("claude"),
		})
	})

	// A turn whose LAST content block is thinking must not see a
	// resource_link chunk attached to the thinking block id — kind-keyed
	// clients would render a spurious empty agent message. The link attaches
	// to the prior text block instead (turn.lastBlockId skips thinking).
	it("skips thinking-kind block ids when attaching artifact chunks", async () => {
		const target = join(tmpDir, "chart.png")
		writeFileSync(target, "png")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			emitDelta("text_delta", 0, "The chart.")
			emitDelta("thinking_delta", 1, "looks good")
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-think",
				toolName: "write",
				args: { path: target, content: "png" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-think",
				toolName: "write",
				result: { content: [{ type: "text", text: "done" }] },
				isError: false,
			})
			fake.emit(
				assistantMessageEnd("", [
					{ type: "text", text: "The chart." },
					{ type: "thinking", thinking: "looks good" },
				]),
			)
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")

		const chunks = artifactChunks()
		expect(chunks).toHaveLength(1)
		const textChunk = messageChunks(updates).find((c) => c.text === "The chart.")
		expect(chunks[0].messageId).toBe(textChunk?.messageId)
	})

	it("emits no artifact chunks when the turn produced none", async () => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-bash-none",
				toolName: "bash",
				args: { command: "echo hi" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-bash-none",
				toolName: "bash",
				result: { content: [{ type: "text", text: "hi" }] },
				isError: false,
			})
			fake.emit(assistantMessageEnd("Nothing generated."))
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")
		expect(artifactChunks()).toEqual([])
	})

	it("ignores artifacts from failed tool calls", async () => {
		const target = join(tmpDir, "ghost.pptx")
		writeFileSync(target, "unrelated")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-write-fail",
				toolName: "write",
				args: { path: target, content: "x" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-write-fail",
				toolName: "write",
				result: { content: [{ type: "text", text: "boom" }], isError: true },
				isError: true,
			})
			fake.emit(assistantMessageEnd("Failed."))
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "do" }] })
		expect(res.stopReason).toBe("end_turn")
		expect(artifactChunks()).toEqual([])
	})

	it("ignores a file created by a failed silent foreground build", async () => {
		const target = join(tmpDir, "failed-build.html")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-bash-fail",
				toolName: "bash",
				args: { command: "node build.js" },
			})
			writeFileSync(target, "<h1>Created before exit 1</h1>")
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-bash-fail",
				toolName: "bash",
				result: { content: [], isError: true },
				isError: true,
			})
			fake.emit(assistantMessageEnd("Build failed."))
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "Build" }] })
		expect(res.stopReason).toBe("end_turn")
		expect(artifactChunks()).toEqual([])
	})

	it("advertises artifacts support in the initialize capabilities _meta", async () => {
		const { conn } = createRecordingConnection()
		const initAgent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
		})
		const response = await initAgent.initialize({
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: "test", version: "0" },
		})
		expect(response.agentCapabilities?._meta?.["kimchi.dev"]).toMatchObject({
			artifacts: true,
			// Clients feature-detect the background-runs gate through this flag
			// before deciding whether to opt in at initialize.
			backgroundRuns: true,
		})
	})
})

// Replay on loadSession must reproduce the live chips: each turn's
// artifacts flush once, attached to the turn's last text block id (before
// the next user message, or at branch end). Existence check skipped.
describe("generated artifacts (replay)", () => {
	function makeAgent(loader: AcpSessionLoader, conn: AgentContext): KimchiAcpAgent {
		return new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("unused")),
			sessionLoader: loader,
		})
	}

	const artifactChunks = (updates: SessionNotification[]) =>
		updates.flatMap((u) => {
			if (u.update.sessionUpdate !== "agent_message_chunk") return []
			const meta = (u.update as { _meta?: { "kimchi.dev"?: { type?: string } } })._meta?.["kimchi.dev"]
			if (meta?.type !== "artifact") return []
			const content = (u.update as { content?: Record<string, unknown> }).content ?? {}
			if (content.type !== "resource_link") return []
			return [
				{
					messageId: u.update.messageId,
					uri: content.uri,
					name: content.name,
					mimeType: content.mimeType,
					meta,
				},
			]
		})

	it("emits artifact link chunks for a turn whose tool call produced a file", async () => {
		const sourceTimestamp = 1_700_000_000_123
		const fake = new FakeAgentSession("loaded-artifacts")
		fake.branch = [
			userTextEntry("make slides", "u1", null),
			assistantBlocksEntry(
				[
					{ type: "text", text: "Here you go." },
					{ type: "toolCall", id: "tc-r1", name: "bash", arguments: { command: "make deck" } },
				],
				"a1",
				"u1",
				sourceTimestamp,
			),
			// The file need not exist anymore — replay skips the existence check.
			toolResultEntry("tc-r1", "bash", "saved to assets/out.pptx", false, "tr1", "a1"),
			{
				type: "custom",
				customType: "kimchi-artifacts",
				data: {
					v: 1,
					artifacts: [
						{
							path: "/tmp/assets/out.pptx",
							name: "out.pptx",
							mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
						},
					],
				},
			} as never,
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), conn)
		await agent.loadSession({ sessionId: "loaded-artifacts", cwd: "/tmp", mcpServers: [] })

		const chunks = artifactChunks(updates)
		expect(chunks).toHaveLength(1)
		expect(chunks[0]).toMatchObject({
			name: "out.pptx",
			uri: pathToFileURL("/tmp/assets/out.pptx").href,
			mimeType: expect.stringContaining("presentationml"),
			meta: {
				type: "artifact",
				modelId: "anthropic/claude",
				requestedModelId: "anthropic/claude",
				sourceTimestamp: "2023-11-14T22:13:20.123Z",
			},
		})
		// Same messageId as the replayed text chunk — the chip attaches to the
		// turn's last text block, reusing the block id (live/replay parity)
		// rather than allocating a fresh one.
		const textChunk = messageChunks(updates).find((c) => c.text === "Here you go.")
		expect(chunks[0].messageId).toBe(textChunk?.messageId)
	})

	it("replays a recorded silent-build final HTML verbatim without live detection", async () => {
		const finalPath = "/tmp/code-reviewer-rebuild-prd.html"
		const fake = new FakeAgentSession("loaded-silent-final")
		fake.branch = [
			userTextEntry("build the report", "u1", null),
			assistantBlocksEntry(
				[
					{ type: "text", text: "Built code-reviewer-rebuild-prd.html." },
					{ type: "toolCall", id: "tc-silent", name: "bash", arguments: { command: "node build.js" } },
				],
				"a1",
				"u1",
			),
			// No path in output and no file on disk: only the version-1 row
			// can supply the action. Replay must not run live filesystem detection.
			toolResultEntry("tc-silent", "bash", "", false, "tr1", "a1"),
			{
				type: "custom",
				customType: "kimchi-artifacts",
				data: {
					v: 1,
					artifacts: [
						{
							path: finalPath,
							name: "code-reviewer-rebuild-prd.html",
							mimeType: "text/html",
							sniffed: true,
							snapshot: true,
						},
					],
				},
			} as never,
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), conn)
		await agent.initialize({
			protocolVersion: 1,
			clientCapabilities: { _meta: { "kimchi.dev": { artifacts: true } } },
		})
		await agent.loadSession({ sessionId: "loaded-silent-final", cwd: "/tmp", mcpServers: [] })
		expect(artifactChunks(updates).map((chunk) => ({ name: chunk.name, uri: chunk.uri }))).toEqual([
			{ name: "code-reviewer-rebuild-prd.html", uri: pathToFileURL(finalPath).href },
		])
	})

	it("omits only snapshot rows when replaying for an empty-capability client", async () => {
		const legacyPath = "/tmp/legacy-replay.md"
		const snapshotPath = "/tmp/snapshot-replay.html"
		const fake = new FakeAgentSession("loaded-snapshot-no-opt-in")
		fake.branch = [
			userTextEntry("show the files", "u1", null),
			assistantTextEntry("Done.", "a1", "u1"),
			{
				type: "custom",
				customType: "kimchi-artifacts",
				data: {
					v: 1,
					artifacts: [
						{ path: legacyPath, name: "legacy-replay.md", mimeType: "text/markdown", sniffed: false },
						{ path: snapshotPath, name: "snapshot-replay.html", mimeType: "text/html", sniffed: true, snapshot: true },
					],
				},
			} as never,
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), conn)
		await agent.initialize({ protocolVersion: 1, clientCapabilities: {} })
		await agent.loadSession({ sessionId: fake.sessionId, cwd: "/tmp", mcpServers: [] })
		expect(artifactChunks(updates).map((chunk) => chunk.uri)).toEqual([pathToFileURL(legacyPath).href])
	})

	it("merges multiple recorded rows within one turn (one row per assistant message)", async () => {
		const fake = new FakeAgentSession("loaded-multirow")
		fake.branch = [
			userTextEntry("make two files", "u1", null),
			assistantBlocksEntry(
				[
					{ type: "text", text: "First." },
					{ type: "toolCall", id: "tc-mr1", name: "write", arguments: { path: "/tmp/mr-a.md" } },
				],
				"a1",
				"u1",
			),
			toolResultEntry("tc-mr1", "write", "ok", false, "tr1", "a1"),
			{
				type: "custom",
				customType: "kimchi-artifacts",
				data: { v: 1, artifacts: [{ path: "/tmp/mr-a.md", name: "mr-a.md", mimeType: "text/markdown" }] },
			} as never,
			assistantBlocksEntry(
				[
					{ type: "text", text: "Second." },
					{ type: "toolCall", id: "tc-mr2", name: "write", arguments: { path: "/tmp/mr-b.md" } },
				],
				"a2",
				"tr1",
			),
			toolResultEntry("tc-mr2", "write", "ok", false, "tr2", "a2"),
			{
				type: "custom",
				customType: "kimchi-artifacts",

				data: { v: 1, artifacts: [{ path: "/tmp/mr-b.md", name: "mr-b.md", mimeType: "text/markdown" }] },
			} as never,
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), conn)
		await agent.loadSession({ sessionId: "loaded-multirow", cwd: "/tmp", mcpServers: [] })
		const names = artifactChunks(updates).map((c) => c.name)
		// Both rows of the turn land — adoption merges, never clears.
		expect(names.sort()).toEqual(["mr-a.md", "mr-b.md"])
	})

	it("adopts a recorded artifact row verbatim instead of re-deriving from output text", async () => {
		const fake = new FakeAgentSession("loaded-recorded")
		fake.branch = [
			userTextEntry("make a deck", "u1", null),
			assistantBlocksEntry(
				[
					{ type: "text", text: "Done." },
					{ type: "toolCall", id: "tc-rec1", name: "bash", arguments: { command: "make" } },
				],
				"a1",
				"u1",
			),
			// Output text would sniff a bogus data-shaped token on replay;
			// the recorded row replaces it with the exact live detection.
			toolResultEntry("tc-rec1", "bash", "wednesday,elated,echo-baby.csv shipped", false, "tr1", "a1"),
			{
				type: "custom",
				customType: "kimchi-artifacts",
				data: {
					v: 1,
					artifacts: [{ path: "/tmp/real-deck.pptx", name: "real-deck.pptx", mimeType: "application/nn-presentation" }],
				},
			} as never,
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), conn)
		await agent.loadSession({ sessionId: "loaded-recorded", cwd: "/tmp", mcpServers: [] })
		const chunks = artifactChunks(updates)
		expect(chunks).toHaveLength(1)
		expect(chunks[0]).toMatchObject({
			uri: pathToFileURL("/tmp/real-deck.pptx").href,
			name: "real-deck.pptx",
			mimeType: "application/nn-presentation",
		})
		const textChunk = messageChunks(updates).find((c) => c.text === "Done.")
		expect(chunks[0].messageId).toBe(textChunk?.messageId)
	})

	it("emits no artifacts chunk for messages without generated files", async () => {
		const fake = new FakeAgentSession("loaded-no-artifacts")
		fake.branch = [
			userTextEntry("hi", "u1", null),
			assistantBlocksEntry(
				[
					{ type: "text", text: "working…" },
					{ type: "toolCall", id: "tc-r2", name: "bash", arguments: { command: "echo" } },
				],
				"a1",
				"u1",
			),
			toolResultEntry("tc-r2", "bash", "done", false, "tr2", "a1"),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), conn)
		await agent.loadSession({ sessionId: "loaded-no-artifacts", cwd: "/tmp", mcpServers: [] })

		expect(artifactChunks(updates)).toEqual([])
	})

	it("skips artifacts from errored historical tool calls", async () => {
		const fake = new FakeAgentSession("loaded-erred")
		fake.branch = [
			userTextEntry("hi", "u1", null),
			assistantBlocksEntry(
				[
					{ type: "text", text: "tried" },
					{ type: "toolCall", id: "tc-r3", name: "bash", arguments: { command: "make deck" } },
				],
				"a1",
				"u1",
			),
			toolResultEntry("tc-r3", "bash", "failed writing out.pptx", true, "tr3", "a1"),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), conn)
		await agent.loadSession({ sessionId: "loaded-erred", cwd: "/tmp", mcpServers: [] })

		expect(artifactChunks(updates)).toEqual([])
	})

	// A tool-call-only assistant message emits no block ids; the turn's
	// artifacts flush once per turn, attached to the turn's last text block
	// — the same id a live turn would have used for its trailing chips.
	it("flushes a tool-call-only message's artifacts on the turn's last text block", async () => {
		const fake = new FakeAgentSession("loaded-defer")
		fake.branch = [
			userTextEntry("make it", "u1", null),
			assistantBlocksEntry(
				[{ type: "toolCall", id: "tc-d1", name: "bash", arguments: { command: "make" } }],
				"a1",
				"u1",
			),
			toolResultEntry("tc-d1", "bash", "wrote assets/mid.pdf", false, "trd1", "a1"),
			{
				type: "custom",
				customType: "kimchi-artifacts",
				data: { v: 1, artifacts: [{ path: "/tmp/assets/mid.pdf", name: "mid.pdf", mimeType: "application/pdf" }] },
			} as never,
			assistantTextEntry("All done.", "a2", "trd1"),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), conn)
		await agent.loadSession({ sessionId: "loaded-defer", cwd: "/tmp", mcpServers: [] })

		const chunks = artifactChunks(updates)
		expect(chunks).toHaveLength(1)
		expect(chunks[0].uri).toBe(pathToFileURL("/tmp/assets/mid.pdf").href)
		const textChunk = messageChunks(updates).find((c) => c.text === "All done.")
		expect(chunks[0].messageId).toBe(textChunk?.messageId)
	})

	it("dedupes repeated paths across a message's tool calls", async () => {
		const fake = new FakeAgentSession("loaded-dedupe")
		fake.branch = [
			userTextEntry("go", "u1", null),
			assistantBlocksEntry(
				[
					{ type: "text", text: "working" },
					{ type: "toolCall", id: "tc-x1", name: "bash", arguments: { command: "one" } },
					{ type: "toolCall", id: "tc-x2", name: "bash", arguments: { command: "two" } },
				],
				"a1",
				"u1",
			),
			toolResultEntry("tc-x1", "bash", "wrote assets/dup.pdf", false, "trx1", "a1"),
			{
				type: "custom",
				customType: "kimchi-artifacts",
				data: { v: 1, artifacts: [{ path: "/tmp/assets/dup.pdf", name: "dup.pdf", mimeType: "application/pdf" }] },
			} as never,
			toolResultEntry("tc-x2", "bash", "wrote assets/dup.pdf", false, "trx2", "a1"),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), conn)
		await agent.loadSession({ sessionId: "loaded-dedupe", cwd: "/tmp", mcpServers: [] })

		const chunks = artifactChunks(updates)
		expect(chunks).toHaveLength(1)
		expect(chunks.map((c) => c.uri)).toEqual([pathToFileURL("/tmp/assets/dup.pdf").href])
	})

	// Live artifact lifetime is per-turn (TurnContext.artifacts dies with the
	// turn): a replayed user message ends the prior turn and flushes its
	// pending artifacts — here the first turn emitted no text block, so the
	// chips drop rather than leaking into the next turn's message.
	it("does not leak pending artifacts across a user-message boundary", async () => {
		const fake = new FakeAgentSession("loaded-noleak")
		fake.branch = [
			userTextEntry("first", "u1", null),
			assistantBlocksEntry(
				[{ type: "toolCall", id: "tc-n1", name: "bash", arguments: { command: "make" } }],
				"a1",
				"u1",
			),
			toolResultEntry("tc-n1", "bash", "wrote old.pdf", false, "trn1", "a1"),
			userTextEntry("second", "u2", "a1"),
			assistantTextEntry("Turn two.", "a2", "u2"),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), conn)
		await agent.loadSession({ sessionId: "loaded-noleak", cwd: "/tmp", mcpServers: [] })

		expect(artifactChunks(updates)).toEqual([])
	})

	// A tool-call-only tail at branch end (e.g. an interrupted turn) still
	// belongs to THIS turn: its artifacts attach to the turn's last text
	// block (emitted earlier in the branch) — the same wire a live turn
	// would have produced at finalizeTurn.
	it("attaches a tool-call-only tail's artifacts to the turn's last text block at branch end", async () => {
		const fake = new FakeAgentSession("loaded-tail")
		fake.branch = [
			userTextEntry("go", "u1", null),
			assistantBlocksEntry(
				[
					{ type: "text", text: "starting" },
					{ type: "toolCall", id: "tc-t1", name: "bash", arguments: { command: "make" } },
				],
				"a1",
				"u1",
			),
			toolResultEntry("tc-t1", "bash", "wrote assets/tail.pdf", false, "trt1", "a1"),
			assistantBlocksEntry(
				[{ type: "toolCall", id: "tc-t2", name: "bash", arguments: { command: "more" } }],
				"a2",
				"trt1",
			),
			toolResultEntry("tc-t2", "bash", "wrote assets/tail2.pdf", false, "trt2", "a2"),
			// One row per turn in reality (recorder appends at turn end).

			{
				type: "custom",
				customType: "kimchi-artifacts",
				data: {
					v: 1,
					artifacts: [
						{ path: "/tmp/assets/tail.pdf", name: "tail.pdf", mimeType: "application/pdf" },
						{ path: "/tmp/assets/tail2.pdf", name: "tail2.pdf", mimeType: "application/pdf" },
					],
				},
			} as never,
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), conn)
		await agent.loadSession({ sessionId: "loaded-tail", cwd: "/tmp", mcpServers: [] })

		// Both files belong to the same turn → both land, attached to the
		// turn's last (and only) text block, a1's "starting" chunk.
		const chunks = artifactChunks(updates)
		expect(chunks).toHaveLength(2)
		expect(chunks.map((c) => c.uri)).toEqual([
			pathToFileURL("/tmp/assets/tail.pdf").href,
			pathToFileURL("/tmp/assets/tail2.pdf").href,
		])
		const textChunk = messageChunks(updates).find((c) => c.text === "starting")
		expect(chunks[0].messageId).toBe(textChunk?.messageId)
		expect(chunks[1].messageId).toBe(textChunk?.messageId)
	})
})

// Pure adapter coverage for the FileChange → v1 Diff mapping, including the
// delete branch the edit/write tools never produce today.
describe("fileChangeToDiffContent", () => {
	it("maps add to a diff with oldText null", () => {
		expect(fileChangeToDiffContent({ operation: "add", path: "/a.txt", newText: "new" })).toEqual({
			type: "diff",
			path: "/a.txt",
			newText: "new",
			oldText: null,
		})
	})

	it("maps modify to a diff carrying both texts", () => {
		expect(
			fileChangeToDiffContent({
				operation: "modify",
				path: "/a.txt",
				oldText: "old",
				newText: "new",
			}),
		).toEqual({
			type: "diff",
			path: "/a.txt",
			oldText: "old",
			newText: "new",
		})
	})

	it("maps delete to a diff omitting newText", () => {
		expect(fileChangeToDiffContent({ operation: "delete", path: "/a.txt", oldText: "gone" })).toEqual({
			type: "diff",
			path: "/a.txt",
			oldText: "gone",
		})
	})
})

// Coverage for assertSessionHasModel: ACP clients (Zed) should see authRequired
// (-32000), not a generic internal error, when the model is unavailable — that
// error code routes to the client's auth UI instead of an opaque failure toast.
describe("assertSessionHasModel", () => {
	it("throws RequestError with code -32000 when model is missing", () => {
		try {
			assertSessionHasModel({ model: undefined } as Parameters<typeof assertSessionHasModel>[0])
			throw new Error("expected throw")
		} catch (err) {
			expect((err as { code?: number }).code).toBe(-32000)
			expect((err as Error).message).toMatch(/No model available/)
		}
	})

	it("is a no-op when model is present", () => {
		expect(() =>
			assertSessionHasModel({
				model: {} as NonNullable<Parameters<typeof assertSessionHasModel>[0]["model"]>,
			}),
		).not.toThrow()
	})
})

// No-auth failures on the ACP surface surface as authRequired (-32000)
// so clients route to their login UI, not generic -32603 (prompt) or
// -32602 (model-set). Keyless → rejected at session/new;
// logout-while-live → prompt and model-set paths.
describe("no-auth failures surface as authRequired (-32000)", () => {
	const makeNoAuthAgent = (fake: FakeAgentSession) =>
		new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})

	it("session/prompt rejects with -32000 when the active model has no configured auth", async () => {
		const fake = new FakeAgentSession("session-noauth-prompt")
		const agent = makeNoAuthAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		// Log out after the session exists (session/new would have rejected a
		// keyless machine up front).
		fake.authConfigured = false
		fake.promptImpl = async () => {
			// pi's plain no-key rejection — message is copy, not contract: the
			// conversion keys off registry credential state, not this text.
			throw new Error(
				"No API key found for the selected model. Use /login to log into a provider via OAuth or API key.",
			)
		}

		const err = await agent
			.prompt({ sessionId: "session-noauth-prompt", prompt: [{ type: "text", text: "hello" }] })
			.then(
				() => {
					throw new Error("expected prompt to reject")
				},
				(e) => e,
			)
		expect(err).toMatchObject({ code: -32000 })
		expect((err as Error).message).toMatch(/auth required/)
	})

	it("session/prompt propagates the original error unchanged when the provider has configured auth", async () => {
		const fake = new FakeAgentSession("session-auth-prompt-error")
		fake.promptImpl = async () => {
			throw new Error("provider exploded")
		}
		const agent = makeNoAuthAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		// Authenticated paths must be untouched: the raw pi error propagates
		// (no -32000 conversion) so rate limits / outages surface as-is.
		const err = await agent
			.prompt({ sessionId: "session-auth-prompt-error", prompt: [{ type: "text", text: "hello" }] })
			.catch((e) => e)
		expect((err as Error).message).toBe("provider exploded")
		expect((err as { code?: number }).code).toBeUndefined()
	})

	it("session/new rejects with -32000 when the active model's provider lacks configured auth", async () => {
		const fake = new FakeAgentSession("session-noauth-create")
		fake.authConfigured = false
		const agent = makeNoAuthAgent(fake)
		const err = await agent.newSession({ cwd: "/tmp", mcpServers: [] }).then(
			() => {
				throw new Error("expected session/new to reject")
			},
			(e) => e,
		)
		expect(err).toMatchObject({ code: -32000 })
		expect((err as Error).message).toMatch(/auth required/)
		// The failed session must be unwound, not left registered.
		expect(fake.disposed).toBe(true)
	})

	it("does not name the placeholder model pi resolves on keyless machines", async () => {
		const fake = new FakeAgentSession("session-noauth-placeholder")
		fake.model = { provider: "unknown", id: "unknown", name: "Unknown" }
		fake.authConfigured = false
		const agent = makeNoAuthAgent(fake)
		const err = await agent.newSession({ cwd: "/tmp", mcpServers: [] }).catch((e) => e)
		expect(err).toMatchObject({ code: -32000 })
		expect((err as Error).message).toMatch(/no credentials configured for the selected model/)
		expect((err as Error).message).not.toMatch(/unknown\/unknown/)
	})

	// Deliberate carve-out: loadSession stays presence-only so reload after
	// logout works; the first prompt surfaces -32000.
	it("loadSession still succeeds on a keyless machine (presence-only gate)", async () => {
		const fake = new FakeAgentSession("session-noauth-load")
		fake.authConfigured = false
		fake.branch = []
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionLoader: async () => asSession(fake),
		})
		const res = await agent.loadSession({
			sessionId: "session-noauth-load",
			cwd: "/tmp",
			mcpServers: [],
		})
		expect(res.configOptions).toBeDefined()
	})
})

// A turn can die on a provider error (stale credential, quota, outage)
// without session.prompt() rejecting: pi ends it with stopReason "error"
// + errorMessage and resolves quietly. Must not report happy end_turn —
// clients see a "sent" chat with no reply and no error.
describe("terminal turn errors surface instead of silent end_turn", () => {
	const makeAgent = (fake: FakeAgentSession) =>
		new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})

	// pi's message_end for a failed response (retries exhausted).
	function assistantErrorEvent(errorMessage: string): AgentSessionEvent {
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage,
			timestamp: 0,
		}
		return { type: "message_end", message }
	}

	function assistantSuccessEvent(): AgentSessionEvent {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "reply" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude",
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		}
		return { type: "message_end", message }
	}

	// aborted = user-initiated; never a turn error.
	function assistantAbortedEvent(): AgentSessionEvent {
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "aborted",
			timestamp: 0,
		}
		return { type: "message_end", message }
	}

	// Presence-check hole: a present-but-dead key passes session/new and
	// fails only on first request. The 401 must surface as authRequired
	// (login pane opens), not a silent zero-token end_turn.
	it("session/prompt rejects with -32000 when the turn dies on a 401 from a stale configured credential", async () => {
		const fake = new FakeAgentSession("session-stale-cred")
		// authConfigured stays true: the key exists, it's dead server-side.
		const agent = makeAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantErrorEvent("Request failed with status code 401: Unauthorized"))
			fake.emit(agentEnd())
		}

		const err = await agent.prompt({ sessionId: "session-stale-cred", prompt: [{ type: "text", text: "hello" }] }).then(
			() => {
				throw new Error("expected prompt to reject")
			},
			(e) => e,
		)
		expect(err).toMatchObject({ code: -32000 })
		expect((err as Error).message).toMatch(/auth required/)
		// Provider text stays in the message: debugging can tell stale from missing.
		expect((err as Error).message).toMatch(/401/)
		// Structured branch signal: clients route to login UI off `data`, not text.
		expect((err as { data?: unknown }).data).toEqual({ kind: "auth" })
	})

	// Incident regression: a canonical Kimchi OAuth token with far-future
	// expiry receives a raw nginx HTML 401 (outside the proactive five-minute
	// window, so nothing refreshes on the first prompt). The turn-time 401
	// persists an exact rejection for the submitted token; the NEXT prompt's
	// preflight must force exactly one refresh of that token, persist the
	// replacement before the second model request, and clear the old mark.
	it("refreshes the exact rejected OAuth token on the next prompt after a turn-time nginx 401 outside the refresh window", async () => {
		resetCredentialStalenessForTests()
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-incident-rejection-refresh-"))
		const authPath = join(agentDir, "auth.json")
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		// Real ModelRuntime OAuth refresh fake: rotate the grant on the token
		// endpoint, recording every refresh call for preflight causality.
		const oauth = fakeOAuthDeps((credential) => ({
			...credential,
			access: "replacement-access",
			refresh: "rotated-refresh",
			expires: credential.expires + 1_000,
		}))
		// Swap the production installKimchiOAuth preflight install for the fake
		// registration so the real resolver/refresh path stays hermetic.
		const realPrepare = vi.mocked(prepareActivePromptKimchiCredential).getMockImplementation()
		if (!realPrepare) throw new Error("expected the default prepareActivePromptKimchiCredential implementation")
		vi.mocked(prepareActivePromptKimchiCredential).mockImplementation(
			async (paths, _install, activeProviderId, owner) =>
				realPrepare(paths, oauth.installOAuth, activeProviderId, owner),
		)
		try {
			writeFileSync(
				authPath,
				JSON.stringify({
					"kimchi-dev": {
						type: "oauth",
						tokenUrl: "https://issuer.invalid/oauth/token",
						clientId: "fake-issuer-client",
						access: "incident-rejected-access",
						refresh: "original-refresh",
						// At least an hour away: well outside the proactive window, so
						// only the exact rejection may force the second refresh.
						expires: Date.now() + 3_600_000,
					},
				}),
			)
			writeFileSync(
				authPath.replace("auth.json", "models.json"),
				JSON.stringify({ providers: { "kimchi-dev/openai": {} } }),
			)
			const fake = new FakeAgentSession("session-incident-401-then-refresh")
			fake.model = {
				provider: "kimchi-dev",
				id: "some-model",
				name: "Some Model",
				input: ["text"],
				contextWindow: 200_000,
			}
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir,
				sessionFactory: async () => asSession(fake),
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			// The raw nginx body a misconfigured gateway returns: multiline HTML,
			// no axios wrapper text, just the 401 title.
			const nginxUnauthorized = [
				"<html>",
				"<head><title>401 Authorization Required</title></head>",
				"<body>",
				"<center><h1>401 Authorization Required</h1></center>",
				"<hr><center>nginx</center>",
				"</body>",
				"</html>",
			].join("\n")

			// First (scheduled-style) prompt: no rejection is recorded yet, so the
			// preflight must not refresh anything — the turn simply dies on the 401.
			fake.promptImpl = async () => {
				fake.emit({ type: "agent_start" })
				fake.emit(assistantErrorEvent(nginxUnauthorized))
				fake.emit(agentEnd())
			}
			const firstError = await agent
				.prompt({ sessionId: "session-incident-401-then-refresh", prompt: [{ type: "text", text: "first attempt" }] })
				.catch((e) => e)
			expect(firstError).toMatchObject({ code: -32000 })
			expect((firstError as { data?: unknown }).data).toEqual({ kind: "auth" })
			// Provider detail (the raw nginx HTML) is preserved in the message.
			expect((firstError as Error).message).toMatch(/401 Authorization Required/)
			expect((firstError as Error).message).toMatch(/nginx/)
			// Preflight causality part one: zero refresh grants on the first prompt.
			expect(oauth.refreshCalls).toHaveLength(0)
			// The actual submitted token is persisted as exactly rejected.
			expect(isCredentialStale("incident-rejected-access", "kimchi-dev")).toBe(true)
			resetCredentialStalenessForTests()
			expect(isCredentialStale("incident-rejected-access", "kimchi-dev")).toBe(true)

			// Second prompt: capture the persisted canonical bearer at model-request
			// time to prove the replacement is what the request would submit.
			let accessAtSecondModelRequest: string | undefined
			fake.promptImpl = async () => {
				const stored = JSON.parse(readFileSync(authPath, "utf-8")) as {
					"kimchi-dev"?: { access?: string }
				}
				accessAtSecondModelRequest = stored["kimchi-dev"]?.access
				fake.emit({ type: "agent_start" })
				fake.emit(assistantSuccessEvent())
				fake.emit(agentEnd())
			}
			await expect(
				agent.prompt({ sessionId: "session-incident-401-then-refresh", prompt: [{ type: "text", text: "retry" }] }),
			).resolves.toMatchObject({ stopReason: "end_turn" })

			// Preflight causality part two: exactly one grant total, rotating the
			// actual rejected token rather than greeting an expired one.
			expect(oauth.refreshCalls).toHaveLength(1)
			expect(oauth.refreshCalls[0]).toMatchObject({
				access: "incident-rejected-access",
				refresh: "original-refresh",
			})
			// The replacement bearer was persisted before the second model request.
			expect(accessAtSecondModelRequest).toBe("replacement-access")
			const stored = JSON.parse(readFileSync(authPath, "utf-8")) as {
				"kimchi-dev"?: { access?: string; refresh?: string }
			}
			expect(stored["kimchi-dev"]).toMatchObject({ access: "replacement-access", refresh: "rotated-refresh" })
			// The old exact rejection is cleared; the replacement is not marked.
			expect(isCredentialStale(undefined, "kimchi-dev")).toBe(false)
			expect(isCredentialStale("incident-rejected-access", "kimchi-dev")).toBe(false)
			resetCredentialStalenessForTests()
			expect(isCredentialStale("incident-rejected-access", "kimchi-dev")).toBe(false)
			expect(isCredentialStale("replacement-access", "kimchi-dev")).toBe(false)
		} finally {
			vi.mocked(prepareActivePromptKimchiCredential).mockImplementation(realPrepare)
			vi.unstubAllEnvs()
			rmSync(agentDir, { recursive: true, force: true })
		}
	})

	// Chain second half: the turn-time 401 is the first proof this key is
	// dead (it passed session/new); later auth_status calls must read
	// logged-out.
	it("persists a sub-provider turn 401 under the canonical Kimchi credential", async () => {
		resetCredentialStalenessForTests()
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-turn-stale-"))
		const authPath = join(agentDir, "auth.json")
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		try {
			writeFileSync(
				authPath,
				JSON.stringify({
					"kimchi-dev": {
						type: "oauth",
						access: "rejected-turn-token",
						refresh: "refresh",
						expires: Date.now() + 1000,
					},
				}),
			)
			const fake = new FakeAgentSession("session-401-marks-stale")
			fake.model = {
				provider: "kimchi-dev/eu",
				id: "some-model",
				name: "Some Model",
				input: ["text"],
				contextWindow: 200_000,
			}
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir,
				sessionFactory: async () => asSession(fake),
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			fake.promptImpl = async () => {
				fake.emit({ type: "agent_start" })
				fake.emit(assistantErrorEvent("Request failed with status code 401: Unauthorized"))
				fake.emit(agentEnd())
			}

			const err = await agent
				.prompt({ sessionId: "session-401-marks-stale", prompt: [{ type: "text", text: "hello" }] })
				.catch((e) => e)
			expect(err).toMatchObject({ code: -32000 })
			// Provider-level mark handles this process even if credential attribution fails.
			expect(isCredentialStale(undefined, "kimchi-dev")).toBe(true)
			// The exact stored credential also persists, so a restarted ACP process stays signed out.
			resetCredentialStalenessForTests()
			expect(isCredentialStale("rejected-turn-token", "kimchi-dev")).toBe(true)
		} finally {
			vi.unstubAllEnvs()
			rmSync(agentDir, { recursive: true, force: true })
		}
	})

	it.each(["response", "refusal"])("clears a persisted rejection after an authenticated %s", async (outcome) => {
		resetCredentialStalenessForTests()
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-turn-retry-success-"))
		const authPath = join(agentDir, "auth.json")
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		try {
			writeFileSync(
				authPath,
				JSON.stringify({
					"kimchi-dev": { type: "oauth", access: "retry-token", refresh: "refresh", expires: Date.now() + 1000 },
				}),
			)
			const fake = new FakeAgentSession("session-401-then-success")
			fake.model = {
				provider: "kimchi-dev",
				id: "some-model",
				name: "Some Model",
				input: ["text"],
				contextWindow: 200_000,
			}
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir,
				sessionFactory: async () => asSession(fake),
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			fake.promptImpl = async () => {
				fake.emit({ type: "agent_start" })
				fake.emit(assistantErrorEvent("Request failed with status code 401: Unauthorized"))
				fake.emit(agentEnd())
			}
			const firstError = await agent
				.prompt({ sessionId: "session-401-then-success", prompt: [{ type: "text", text: "first attempt" }] })
				.catch((e) => e)
			expect(firstError).toMatchObject({ code: -32000 })
			expect(isCredentialStale("retry-token", "kimchi-dev")).toBe(true)

			fake.promptImpl = async () => {
				fake.emit({ type: "agent_start" })
				const response = assistantSuccessEvent()
				if (response.type !== "message_end" || response.message.role !== "assistant") {
					throw new Error("unreachable")
				}
				if (outcome === "refusal") response.message.errorMessage = "kimchi:refusal"
				fake.emit(response)
				fake.emit(agentEnd())
			}
			await expect(
				agent.prompt({ sessionId: "session-401-then-success", prompt: [{ type: "text", text: "retry" }] }),
			).resolves.toMatchObject({ stopReason: outcome === "refusal" ? "refusal" : "end_turn" })

			expect(isCredentialStale(undefined, "kimchi-dev")).toBe(false)
			resetCredentialStalenessForTests()
			expect(isCredentialStale("retry-token", "kimchi-dev")).toBe(false)
		} finally {
			vi.unstubAllEnvs()
			rmSync(agentDir, { recursive: true, force: true })
		}
	})

	it("settles the original 401 when credential attribution cannot read config", async () => {
		resetCredentialStalenessForTests()
		const previousLoadConfig = vi.mocked(loadConfig).getMockImplementation()
		if (!previousLoadConfig) throw new Error("expected the default loadConfig implementation")
		const baseConfig = loadConfig()
		const malformedConfig = { ...baseConfig }
		Object.defineProperty(malformedConfig, "apiKey", {
			get: () => {
				throw new Error("malformed config.json")
			},
		})
		const fake = new FakeAgentSession("session-401-config-read-failure")
		fake.model = {
			provider: "kimchi-dev",
			id: "some-model",
			name: "Some Model",
			input: ["text"],
			contextWindow: 200_000,
		}
		const agent = makeAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantErrorEvent("Request failed with status code 401: Unauthorized"))
			fake.emit(agentEnd())
		}

		try {
			vi.mocked(loadConfig).mockReturnValue(malformedConfig)
			const err = await agent
				.prompt({ sessionId: "session-401-config-read-failure", prompt: [{ type: "text", text: "hello" }] })
				.catch((e) => e)

			expect(err).toMatchObject({ code: -32000, data: { kind: "auth" } })
			expect((err as Error).message).toMatch(/401/)
			expect(isCredentialStale(undefined, "kimchi-dev")).toBe(true)
		} finally {
			vi.mocked(loadConfig).mockImplementation(previousLoadConfig)
		}
	})

	it("does not persist a rejection when config and stored credentials make attribution ambiguous", async () => {
		resetCredentialStalenessForTests()
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-turn-ambiguous-"))
		const authPath = join(agentDir, "auth.json")
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
		const previousLoadConfig = vi.mocked(loadConfig).getMockImplementation()
		if (!previousLoadConfig) throw new Error("expected the default loadConfig implementation")

		const baseConfig = loadConfig()
		try {
			writeFileSync(
				authPath,
				JSON.stringify({
					"kimchi-dev": { type: "oauth", access: "oauth-token", refresh: "refresh", expires: Date.now() + 1000 },
				}),
			)
			const fake = new FakeAgentSession("session-401-ambiguous-credential")
			fake.model = {
				provider: "kimchi-dev",
				id: "some-model",
				name: "Some Model",
				input: ["text"],
				contextWindow: 200_000,
			}
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir,
				sessionFactory: async () => asSession(fake),
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			fake.promptImpl = async () => {
				fake.emit({ type: "agent_start" })
				fake.emit(assistantErrorEvent("Request failed with status code 401: Unauthorized"))
				fake.emit(agentEnd())
			}
			vi.mocked(loadConfig).mockReturnValue({ ...baseConfig, apiKey: "different-config-key" })

			const err = await agent
				.prompt({ sessionId: "session-401-ambiguous-credential", prompt: [{ type: "text", text: "hello" }] })
				.catch((e) => e)

			expect(err).toMatchObject({ code: -32000 })
			expect(isCredentialStale(undefined, "kimchi-dev")).toBe(true)
			resetCredentialStalenessForTests()
			expect(isCredentialStale("different-config-key", "kimchi-dev")).toBe(false)
			expect(isCredentialStale("oauth-token", "kimchi-dev")).toBe(false)
		} finally {
			vi.mocked(loadConfig).mockImplementation(previousLoadConfig)
			vi.unstubAllEnvs()
			rmSync(agentDir, { recursive: true, force: true })
		}
	})

	it("does not mark staleness on non-auth terminal errors (500)", async () => {
		resetCredentialStalenessForTests()
		const fake = new FakeAgentSession("session-500-no-mark")
		const agent = makeAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantErrorEvent("Request failed with status code 500: internal server error"))
			fake.emit(agentEnd())
		}

		await agent.prompt({ sessionId: "session-500-no-mark", prompt: [{ type: "text", text: "hello" }] }).catch(() => {})
		expect(isCredentialStale(undefined, "kimchi-dev")).toBe(false)
		expect(isCredentialStale(undefined, "test")).toBe(false)
	})

	it("session/prompt surfaces a terminal provider error instead of a silent zero-token end_turn", async () => {
		const fake = new FakeAgentSession("session-provider-500")
		const agent = makeAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantErrorEvent("Request failed with status code 500: internal server error"))
			fake.emit(agentEnd())
		}

		const err = await agent
			.prompt({ sessionId: "session-provider-500", prompt: [{ type: "text", text: "hello" }] })
			.then(
				() => {
					throw new Error("expected prompt to reject")
				},
				(e) => e,
			)
		// NOT -32000: a login pane cannot fix a provider 500.
		expect((err as { code?: number }).code).not.toBe(-32000)
		expect((err as Error).message).toMatch(/internal server error/)
	})

	// pi auto-retries; only the LAST message's stopReason decides: error →
	// retry succeeds → must not poison the turn.
	it("does not fail the turn when pi's internal retry recovers after a failed attempt", async () => {
		const fake = new FakeAgentSession("session-retry-recovers")
		const agent = makeAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			// 429 error → pi auto-retry → successful message_end next.
			fake.emit(assistantErrorEvent("Request failed with status code 429: rate limited"))
			fake.emit({ type: "agent_start" })
			fake.emit(assistantSuccessEvent())
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({
			sessionId: "session-retry-recovers",
			prompt: [{ type: "text", text: "hello" }],
		})
		expect(result.stopReason).toBe("end_turn")
		expect(result.usage?.inputTokens).toBe(10)
	})

	it("rejection data carries a structured kind plus rate-limit metadata for classifiable provider errors", async () => {
		const fake = new FakeAgentSession("session-error-data")
		const agent = makeAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantErrorEvent("Request failed with status code 429: rate limited until 2099-01-01T00:00:00Z"))
			fake.emit(agentEnd())
		}

		const err = await agent
			.prompt({ sessionId: "session-error-data", prompt: [{ type: "text", text: "hello" }] })
			.catch((e) => e)
		expect((err as Error).message).toMatch(/429/)
		expect((err as { data?: unknown }).data).toEqual({
			kind: "rate_limit",
			httpStatusCode: 429,
			retryAtMs: Date.parse("2099-01-01T00:00:00Z"),
		})
	})

	it.each([
		{ message: "budget exhausted for this account", kind: "budget_exhausted", httpStatusCode: undefined },
		{ message: "Request failed with status code 503: Service Unavailable", kind: "provider_5xx", httpStatusCode: 503 },
		{ message: "Request failed: prompt too long", kind: "context_window_exceeded", httpStatusCode: undefined },
	])("rejection data carries kind=$kind for classifiable provider errors", async ({
		message,
		kind,
		httpStatusCode,
	}) => {
		const fake = new FakeAgentSession(`session-error-kind-${kind}`)
		const agent = makeAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantErrorEvent(message))
			fake.emit(agentEnd())
		}

		const err = await agent
			.prompt({ sessionId: `session-error-kind-${kind}`, prompt: [{ type: "text", text: "hello" }] })
			.catch((e) => e)
		expect((err as { code?: number }).code).toBe(-32603)
		expect((err as { data?: unknown }).data).toEqual({
			kind,
			...(httpStatusCode !== undefined ? { httpStatusCode } : {}),
		})
	})

	it("unclassifiable provider errors reject without a data payload", async () => {
		const fake = new FakeAgentSession("session-error-nodata")
		const agent = makeAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantErrorEvent("something totally unusual happened"))
			fake.emit(agentEnd())
		}

		const err = await agent
			.prompt({ sessionId: "session-error-nodata", prompt: [{ type: "text", text: "hello" }] })
			.catch((e) => e)
		expect((err as Error).message).toMatch(/something totally unusual/)
		expect((err as { data?: unknown }).data).toBeUndefined()
	})

	// A retried turn that terminally fails must transmit the raw provider
	// text — never the "Retrying…" display placeholder the
	// interactive-error-surface extension writes into errorMessage. The
	// placeholder defeats classifyLLMGatewayError, so data.kind/retryAtMs
	// would be lost as well.
	it("uses the preserved raw error text, not the retry placeholder, as the terminal turn error", async () => {
		const fake = new FakeAgentSession("session-raw-error-after-retry")
		const agent = makeAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		const rawError = "Request failed with status code 503: Service Unavailable"
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			const event = assistantErrorEvent(rawError)
			if (event.type !== "message_end") throw new Error("unreachable")
			// Mimic interactive-error-surface's message_end mutation: preserve
			// the raw text first, then replace the display text. The final
			// attempt ends with the placeholder still in place.
			const message = event.message as AssistantMessage
			preserveRawErrorMessage(message)
			message.errorMessage = "Retrying…"
			fake.emit(event)
			fake.emit(agentEnd())
		}

		const err = await agent
			.prompt({ sessionId: "session-raw-error-after-retry", prompt: [{ type: "text", text: "hello" }] })
			.catch((e) => e)

		expect((err as Error).message).toMatch(/503/)
		expect((err as Error).message).not.toMatch(/Retrying/)
		expect((err as { data?: unknown }).data).toEqual({ kind: "provider_5xx", httpStatusCode: 503 })
	})

	// The ACP wire contract: a present data.kind is what clients branch on.
	// These two pin the PR's new reasons explicitly — the platform-key 503
	// (previously provider_5xx) and the out-of-credits 402 (previously
	// unclassified, so no data at all).
	it("surfaces data.kind platform_key_unavailable for the platform-key 503", async () => {
		const fake = new FakeAgentSession("session-kind-platform-key")
		const agent = makeAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(
				assistantErrorEvent("Kimchi-provided KT models are temporarily unavailable; your own providers still work"),
			)
			fake.emit(agentEnd())
		}
		const err = await agent
			.prompt({ sessionId: "session-kind-platform-key", prompt: [{ type: "text", text: "hello" }] })
			.catch((e) => e)
		expect((err as { data?: unknown }).data).toMatchObject({ kind: "platform_key_unavailable" })
	})

	it("surfaces data.kind credits_exhausted for the out-of-credits 402", async () => {
		const fake = new FakeAgentSession("session-kind-credits")
		const agent = makeAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(
				assistantErrorEvent(
					"the provider for model glm-5.3-flash has exhausted its credits and cannot process requests",
				),
			)
			fake.emit(agentEnd())
		}
		const err = await agent
			.prompt({ sessionId: "session-kind-credits", prompt: [{ type: "text", text: "hello" }] })
			.catch((e) => e)
		expect((err as { data?: unknown }).data).toMatchObject({ kind: "credits_exhausted" })
	})

	// Each retry attempt carries its own message object, and preservation is
	// write-once per object — so the terminal error must come from the FINAL
	// attempt's preserved raw text, never a stale first-attempt error.
	it("uses the last retry attempt's preserved raw text when each attempt fails differently", async () => {
		const fake = new FakeAgentSession("session-raw-error-last-attempt")
		const agent = makeAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			// First attempt: 429, mutated to placeholder by the extension.
			const first = assistantErrorEvent("Request failed with status code 429: rate limited")
			if (first.type !== "message_end") throw new Error("unreachable")
			preserveRawErrorMessage(first.message as AssistantMessage)
			;(first.message as AssistantMessage).errorMessage = "Retrying…"
			fake.emit(first)
			fake.emit({ type: "agent_start" })
			// Final attempt: 503 with different raw text, also placeholder-mutated.
			const second = assistantErrorEvent("Request failed with status code 503: Service Unavailable")
			if (second.type !== "message_end") throw new Error("unreachable")
			preserveRawErrorMessage(second.message as AssistantMessage)
			;(second.message as AssistantMessage).errorMessage = "Retrying…"
			fake.emit(second)
			fake.emit(agentEnd())
		}

		const err = await agent
			.prompt({ sessionId: "session-raw-error-last-attempt", prompt: [{ type: "text", text: "hello" }] })
			.catch((e) => e)
		expect((err as Error).message).toMatch(/503/)
		expect((err as Error).message).not.toMatch(/429/)
		expect((err as { data?: unknown }).data).toEqual({ kind: "provider_5xx", httpStatusCode: 503 })
	})

	it("does not fail the turn when the final assistant message was aborted", async () => {
		const fake = new FakeAgentSession("session-aborted-msg")
		const agent = makeAgent(fake)
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(assistantAbortedEvent())
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({
			sessionId: "session-aborted-msg",
			prompt: [{ type: "text", text: "hello" }],
		})
		expect(result.stopReason).toBe("end_turn")
	})
})

// A turn waiting out a rate-limit deadline or running compaction is silent on
// the wire — an outstanding prompt with no updates, indistinguishable from a
// hang. Those pi events go out as _kimchi.dev/agent_activity notifications so
// the client can pin the stall (and its session) to a cause.
describe("routed model notifications", () => {
	function routedModelEntry(modelId: string, routedProvider?: string): SessionEntry {
		return {
			type: "custom",
			id: "routed-entry",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			customType: ROUTED_MODEL_RESOLUTION_ENTRY,
			data: {
				version: 1,
				requestedId: "auto",
				provider: "kimchi-dev",
				modelId,
				...(routedProvider ? { routedProvider } : {}),
			},
		}
	}

	async function startRoutedTestSession(fake: FakeAgentSession, conn: AgentContext): Promise<KimchiAcpAgent> {
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		return agent
	}

	function messageEndEvent(): AgentSessionEvent {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "reply" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude",
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		}
		return { type: "message_end", message }
	}

	async function runTurn(agent: KimchiAcpAgent, sessionId: string): Promise<void> {
		const result = await agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "hello" }],
		})
		expect(result.stopReason).toBe("end_turn")
	}

	it("forwards a routed pick change with requested and routed ids", async () => {
		const fake = new FakeAgentSession("session-routed-1")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = await startRoutedTestSession(fake, conn)
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({ type: "entry_appended", entry: routedModelEntry("glm-5.3") })
			fake.emit(agentEnd())
		}

		await runTurn(agent, "session-routed-1")
		expect(extNotifications.filter((n) => n.method === "_kimchi.dev/routed_model")).toEqual([
			{
				method: "_kimchi.dev/routed_model",
				params: { sessionId: "session-routed-1", requestedId: "kimchi-dev/auto", routedId: "kimchi-dev/glm-5.3" },
			},
		])
	})

	it("emits the served model's own provider for a sibling-block pick", async () => {
		const fake = new FakeAgentSession("session-routed-7")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = await startRoutedTestSession(fake, conn)
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({ type: "entry_appended", entry: routedModelEntry("claude-haiku-5-5", "kimchi-dev/anthropic") })
			fake.emit(agentEnd())
		}

		await runTurn(agent, "session-routed-7")
		const routedModel = AVAILABLE_EXT_NOTIFICATIONS.routed_model
		expect(extNotifications.filter((n) => n.method === routedModel)).toEqual([
			{
				method: routedModel,
				params: {
					sessionId: "session-routed-7",
					requestedId: "kimchi-dev/auto",
					routedId: "kimchi-dev/anthropic/claude-haiku-5-5",
				},
			},
		])
	})

	it("notifies again on a mid-turn reroute — the mirror adds no dedup", async () => {
		const fake = new FakeAgentSession("session-routed-6")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = await startRoutedTestSession(fake, conn)
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({ type: "entry_appended", entry: routedModelEntry("glm-5.3") })
			fake.emit({ type: "entry_appended", entry: routedModelEntry("kimi-k3") })
			fake.emit(agentEnd())
		}

		await runTurn(agent, "session-routed-6")
		expect(extNotifications.filter((n) => n.method === "_kimchi.dev/routed_model")).toEqual([
			{
				method: "_kimchi.dev/routed_model",
				params: { sessionId: "session-routed-6", requestedId: "kimchi-dev/auto", routedId: "kimchi-dev/glm-5.3" },
			},
			{
				method: "_kimchi.dev/routed_model",
				params: { sessionId: "session-routed-6", requestedId: "kimchi-dev/auto", routedId: "kimchi-dev/kimi-k3" },
			},
		])
	})

	it("does not re-notify when no new routed entry is appended", async () => {
		const fake = new FakeAgentSession("session-routed-2")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = await startRoutedTestSession(fake, conn)
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({ type: "entry_appended", entry: routedModelEntry("glm-5.3") })
			fake.emit(agentEnd())
		}
		await runTurn(agent, "session-routed-2")

		// Second turn lands on the same model: the extension's change-only dedup
		// appends no entry, so the mirror must stay silent.
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(agentEnd())
		}
		await runTurn(agent, "session-routed-2")

		expect(extNotifications.filter((n) => n.method === "_kimchi.dev/routed_model")).toEqual([
			{
				method: "_kimchi.dev/routed_model",
				params: { sessionId: "session-routed-2", requestedId: "kimchi-dev/auto", routedId: "kimchi-dev/glm-5.3" },
			},
		])
	})

	it("forwards unknown-model picks with the provider-prefixed raw id", async () => {
		const fake = new FakeAgentSession("session-routed-3")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = await startRoutedTestSession(fake, conn)
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({ type: "entry_appended", entry: routedModelEntry("brand-new-backend-model") })
			fake.emit(agentEnd())
		}

		await runTurn(agent, "session-routed-3")
		expect(extNotifications.filter((n) => n.method === "_kimchi.dev/routed_model")).toEqual([
			{
				method: "_kimchi.dev/routed_model",
				params: {
					sessionId: "session-routed-3",
					requestedId: "kimchi-dev/auto",
					routedId: "kimchi-dev/brand-new-backend-model",
				},
			},
		])
	})

	it("stays silent for non-routed entries and message events", async () => {
		const fake = new FakeAgentSession("session-routed-4")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = await startRoutedTestSession(fake, conn)
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "entry_appended",
				entry: {
					type: "custom",
					id: "other-entry",
					parentId: null,
					timestamp: "2026-01-01T00:00:00.000Z",
					customType: "some_other_entry",
					data: { version: 1 },
				},
			})
			fake.emit(messageEndEvent())
			fake.emit(agentEnd())
		}

		await runTurn(agent, "session-routed-4")
		expect(extNotifications.filter((n) => n.method === "_kimchi.dev/routed_model")).toEqual([])
	})

	it("a client that ignores the notification sees no error", async () => {
		const fake = new FakeAgentSession("session-routed-5")
		const conn = makeConn()
		const agent = await startRoutedTestSession(fake, conn)
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({ type: "entry_appended", entry: routedModelEntry("glm-5.3") })
			fake.emit(agentEnd())
		}

		// No-op extNotification: the fire-and-forget push must not reject the turn.
		await expect(runTurn(agent, "session-routed-5")).resolves.toBeUndefined()
	})
})

// An agent-initiated run (no prompt owns it, e.g. a background-bash exit
// waking an idle agent) brackets its streamed output with background_run_start / background_run_end
// ext notifications. The boundary must close exactly once per run — also when
// a client prompt waits the run out and when the client cancels mid-run — so
// a client anchored on `state: "running"` never sees a permanent-running
// session.
describe("run boundary notifications", () => {
	const RUN_START = "_kimchi.dev/background_run_start"
	const RUN_END = "_kimchi.dev/background_run_end"

	async function startRunBoundarySession(fake: FakeAgentSession, conn: AgentContext): Promise<KimchiAcpAgent> {
		// Background-runs opt-in: these tests exercise run boundaries, which
		// only fire for clients that opted in at initialize. The unit fabric
		// skips initialize, so set the same process flag it would set there.
		setBackgroundRunsPermitted(true)
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		return agent
	}

	afterEach(() => {
		resetBackgroundRunsPermittedForTest()
	})

	it("closes the boundary once before a prompt that waited out the run starts", async () => {
		let releaseIdle!: () => void
		const fake = new FakeAgentSession("session-rb-wait")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = await startRunBoundarySession(fake, conn)
		// The wait outlasts the run: real pi-mono notifies agent_settled
		// listeners BEFORE waitForIdle resolves (_emitAgentSettled), and this
		// harness mirrors that ordering.
		fake.waitForIdleImpl = () =>
			new Promise<void>((resolve) => {
				releaseIdle = resolve
			})
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(agentEnd())
		}

		// The unsolicited run starts — no prompt owns it.
		fake.emit({ type: "agent_start" })
		expect(extNotifications.filter((n) => n.method === RUN_START)).toEqual([
			{ method: RUN_START, params: { sessionId: "session-rb-wait", state: "running", reason: "agent-initiated" } },
		])

		const pending = agent.prompt({ sessionId: "session-rb-wait", prompt: [{ type: "text", text: "next question" }] })
		await delay(0)
		// The run chain drains; the boundary closes while the prompt still waits.
		fake.emit({ type: "agent_settled" } as AgentSessionEvent)
		releaseIdle()

		await expect(pending).resolves.toEqual({ stopReason: "end_turn" })
		expect(fake.promptCalls.map((c) => c.prompt)).toEqual(["next question"])
		// Exactly one boundary for the run — the waiting prompt's own turn
		// opened no new one.
		expect(extNotifications.filter((n) => n.method === RUN_START)).toHaveLength(1)
		expect(extNotifications.filter((n) => n.method === RUN_END)).toEqual([
			{ method: RUN_END, params: { sessionId: "session-rb-wait", state: "idle", stopReason: "end_turn" } },
		])
	})

	it("a cancel mid-run closes the boundary with stopReason cancelled", async () => {
		const fake = new FakeAgentSession("session-rb-cancel")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = await startRunBoundarySession(fake, conn)

		fake.emit({ type: "agent_start" })
		await agent.cancel({ sessionId: "session-rb-cancel" })
		fake.emit({ type: "agent_settled" } as AgentSessionEvent)

		expect(fake.aborted).toBe(true)
		expect(extNotifications.filter((n) => n.method === RUN_START)).toHaveLength(1)
		// cancel() only marks prompt-owned turns, so without flagging the
		// unsolicited context too this would mislabel the cancel "end_turn".
		expect(extNotifications.filter((n) => n.method === RUN_END)).toEqual([
			{ method: RUN_END, params: { sessionId: "session-rb-cancel", state: "idle", stopReason: "cancelled" } },
		])
	})

	// Regression: a prompt parked behind an unsolicited run that gets cancelled
	// released the parked wait — and the defensive unsolicitedTurn reset ran
	// while the run was still streaming, so the aborted run's agent_settled
	// found no context and skipped background_run_end. The client anchored on
	// `state: "running"` saw a permanently-running session.
	it("a cancel of a prompt parked behind the run still closes the boundary when the run settles", async () => {
		const fake = new FakeAgentSession("session-rb-parked-cancel")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = await startRunBoundarySession(fake, conn)
		// The run stays in flight: waitForIdle never resolves on its own — only
		// cancel's release of the parked wait lets the prompt continue.
		fake.waitForIdleImpl = () => new Promise<void>(() => {})

		// The unsolicited run starts — no prompt owns it.
		fake.emit({ type: "agent_start" })
		expect(extNotifications.filter((n) => n.method === RUN_START)).toEqual([
			{
				method: RUN_START,
				params: { sessionId: "session-rb-parked-cancel", state: "running", reason: "agent-initiated" },
			},
		])

		// The prompt parks behind the run and is cancelled before its turn exists.
		const pending = agent.prompt({
			sessionId: "session-rb-parked-cancel",
			prompt: [{ type: "text", text: "next question" }],
		})
		await delay(0)
		await agent.cancel({ sessionId: "session-rb-parked-cancel" })

		// The parked prompt never started its own turn.
		await expect(pending).resolves.toEqual({ stopReason: "cancelled" })
		expect(fake.promptCalls).toHaveLength(0)

		// The aborted run settles: the boundary closes exactly once, labelled
		// cancelled — resetting the unsolicited context on the cancel path would
		// have skipped this background_run_end and leaked the background_run_start.
		fake.emit({ type: "agent_settled" } as AgentSessionEvent)
		expect(extNotifications.filter((n) => n.method === RUN_START)).toHaveLength(1)
		expect(extNotifications.filter((n) => n.method === RUN_END)).toEqual([
			{ method: RUN_END, params: { sessionId: "session-rb-parked-cancel", state: "idle", stopReason: "cancelled" } },
		])
	})

	// Regression: cancel() during the wake RAMP — the steer is submitted but
	// pi's agent_start has not yet arrived — found no unsolicitedTurn to mark,
	// so the cancel vanished; the run then emitted background_run_start, streamed to
	// completion, and closed end_turn. The cancel now latches and the
	// allocation consumes it: abort + cancelled stopReason.
	it("a cancel during the wake ramp cancels the run when agent_start arrives", async () => {
		const fake = new FakeAgentSession("session-rb-ramp")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = await startRunBoundarySession(fake, conn)

		await agent.cancel({ sessionId: "session-rb-ramp" })
		fake.emit({ type: "agent_start" })
		fake.emit({ type: "agent_settled" } as AgentSessionEvent)

		expect(extNotifications.filter((n) => n.method === RUN_START)).toHaveLength(1)
		expect(extNotifications.filter((n) => n.method === RUN_END)).toEqual([
			{ method: RUN_END, params: { sessionId: "session-rb-ramp", state: "idle", stopReason: "cancelled" } },
		])
	})

	it("emits no run boundary for a client that did not opt into background runs at initialize", async () => {
		// Model what initialize would write for a client without the
		// backgroundRuns capability (initialize never runs in this test
		// fabric). An unsophisticated client must never learn about an
		// agent-initiated run it cannot present — and the completion guard
		// it keeps means the turn wouldn't have ended anyway.
		setBackgroundRunsPermitted(false)
		const fake = new FakeAgentSession("session-rb-gated")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		fake.emit({ type: "agent_start" })
		fake.emit({ type: "agent_settled" } as AgentSessionEvent)

		expect(extNotifications.filter((n) => n.method === RUN_START)).toHaveLength(0)
		expect(extNotifications.filter((n) => n.method === RUN_END)).toHaveLength(0)
	})

	it("an initialize opt-in unlocked run boundaries start-to-end for that process", async () => {
		setBackgroundRunsPermitted(true)
		const fake = new FakeAgentSession("session-rb-opted")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		fake.emit({ type: "agent_start" })
		fake.emit({ type: "agent_settled" } as AgentSessionEvent)

		expect(extNotifications.filter((n) => n.method === RUN_START)).toHaveLength(1)
		expect(extNotifications.filter((n) => n.method === RUN_END)).toHaveLength(1)
	})
})

describe("agent activity notifications", () => {
	function successEvent(): AgentSessionEvent {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "reply" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude",
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		}
		return { type: "message_end", message }
	}

	it("forwards auto_retry_start with sessionId, attempt, delay and error", async () => {
		const fake = new FakeAgentSession("session-activity-retry")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				delayMs: 5000,
				errorMessage: "Request failed with status code 429: rate limited",
			} as AgentSessionEvent)
			fake.emit({
				type: "auto_retry_end",
				success: true,
				attempt: 1,
			} as AgentSessionEvent)
			fake.emit(successEvent())
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({
			sessionId: "session-activity-retry",
			prompt: [{ type: "text", text: "hello" }],
		})
		expect(result.stopReason).toBe("end_turn")
		const activities = extNotifications.filter((n) => n.method === "_kimchi.dev/agent_activity")
		expect(activities).toEqual([
			{
				method: "_kimchi.dev/agent_activity",
				params: {
					sessionId: "session-activity-retry",
					kind: "auto_retry_start",
					attempt: 1,
					maxAttempts: 3,
					delayMs: 5000,
					errorMessage: "Request failed with status code 429: rate limited",
				},
			},
			{
				method: "_kimchi.dev/agent_activity",
				params: { sessionId: "session-activity-retry", kind: "auto_retry_end", success: true, attempt: 1 },
			},
		])
	})

	it("forwards compaction start/end with reason and failure detail", async () => {
		const fake = new FakeAgentSession("session-activity-compaction")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		const compactionResult = {
			summary: "compaction summary text",
			firstKeptEntryId: "entry-42",
			tokensBefore: 190_000,
			estimatedTokensAfter: 40_000,
		}
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({ type: "compaction_start", reason: "overflow" } as AgentSessionEvent)
			fake.emit({
				type: "compaction_end",
				reason: "overflow",
				result: compactionResult,
				aborted: false,
				willRetry: false,
				errorMessage: "summarization failed",
			} as AgentSessionEvent)
			fake.emit(successEvent())
			fake.emit(agentEnd())
		}

		const result = await agent.prompt({
			sessionId: "session-activity-compaction",
			prompt: [{ type: "text", text: "hello" }],
		})
		expect(result.stopReason).toBe("end_turn")
		const activities = extNotifications.filter((n) => n.method === "_kimchi.dev/agent_activity")
		expect(activities).toEqual([
			{
				method: "_kimchi.dev/agent_activity",
				params: { sessionId: "session-activity-compaction", kind: "compaction_start", reason: "overflow" },
			},
			{
				method: "_kimchi.dev/agent_activity",
				params: {
					sessionId: "session-activity-compaction",
					kind: "compaction_end",
					reason: "overflow",
					result: compactionResult,
					aborted: false,
					willRetry: false,
					errorMessage: "summarization failed",
				},
			},
		])
	})

	it.each([
		{
			event: {
				type: "summarization_retry_scheduled",
				attempt: 1,

				maxAttempts: 3,
				delayMs: 5000,
				errorMessage: "Request failed with status code 429",
			},
		},
		{ event: { type: "summarization_retry_attempt_start", source: "branchSummary" } },
		{ event: { type: "summarization_retry_attempt_start", source: "compaction", reason: "threshold" } },
		// pi's finished event carries no fields — payload is the bare envelope.
		{ event: { type: "summarization_retry_finished" } },
	])("forwards summarization retry lifecycle: $event.type [$event.source ?? ''", async ({ event }) => {
		const { type, ...expected } = event
		const sessionId = `session-activity-${type}-${JSON.stringify(expected)}`
		const fake = new FakeAgentSession(sessionId)
		const { conn, extNotifications } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const msg = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(event as AgentSessionEvent)
			fake.emit(successEvent())
			fake.emit(agentEnd())
		}

		await agent.prompt({ sessionId: msg.sessionId, prompt: [{ type: "text", text: "hello" }] })
		expect(extNotifications).toEqual([
			{
				method: "_kimchi.dev/agent_activity",
				params: { ...expected, sessionId: msg.sessionId, kind: type },
			},
		])
	})

	it("does not forward transcript events as activity", async () => {
		const fake = new FakeAgentSession("session-activity-quiet")
		const { conn, extNotifications } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(successEvent())
			fake.emit(agentEnd())
		}

		await agent.prompt({ sessionId: "session-activity-quiet", prompt: [{ type: "text", text: "hello" }] })
		expect(extNotifications.filter((n) => n.method === "_kimchi.dev/agent_activity")).toEqual([])
	})
})

describe("initializeHeadlessTheme", () => {
	beforeEach(() => {
		vi.stubGlobal(THEME_KEY, undefined)
		vi.stubGlobal(THEME_KEY_OLD, undefined)
	})

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("initializes pi's global theme proxy for headless sessions", () => {
		const globals = globalThis as Record<symbol, unknown>

		expect(globals[THEME_KEY]).toBeUndefined()
		expect(globals[THEME_KEY_OLD]).toBeUndefined()

		initializeHeadlessTheme({ getTheme: () => "default" })

		expect(globals[THEME_KEY]).toBeDefined()
		expect(globals[THEME_KEY_OLD]).toBeDefined()
		const initializedTheme = globals[THEME_KEY] as {
			getFgAnsi(color: string): string
		}
		expect(() => initializedTheme.getFgAnsi("accent")).not.toThrow()
	})
})

describe("newSession model state", () => {
	it("returns model state in the response when a model is available", async () => {
		const sessionId = "session-model"
		const fake = new FakeAgentSession(sessionId)
		fake.model = { provider: "openai", id: "gpt-4" }
		fake.modelRegistry = {
			...fake.modelRegistry,
			getAvailable: () => [
				{ provider: "openai", id: "gpt-4", name: "GPT-4" },
				{ provider: "anthropic", id: "claude-3", name: "Claude 3" },
			],
		}
		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		expect(res.sessionId).toBe("session-model")
		const modelOption = res.configOptions?.find((opt) => opt.id === "model")
		expect(modelOption?.type).toBe("select")
		expect(modelOption?.currentValue).toBe("openai/gpt-4")
		const options = (
			modelOption as unknown as { options: Array<{ value: string; name: string; description?: string }> }
		).options
		expect(options).toHaveLength(2)
		// Concrete models sorted by ref.
		expect(options[0]).toEqual({ value: "anthropic/claude-3", name: "Claude 3" })
		expect(options[1]).toEqual({ value: "openai/gpt-4", name: "GPT-4" })
	})

	it("rejects with authRequired when no model is active", async () => {
		const fake = new FakeAgentSession("session-empty")
		fake.model = undefined
		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		await expect(agent.newSession({ cwd: "/tmp", mcpServers: [] })).rejects.toMatchObject({
			code: -32000,
		})
		expect(fake.disposed).toBe(true)
	})

	// A backend-owned routed virtual model arrives as a plain catalog entry on
	// the kimchi-dev provider (runtime api inherited from the provider — no
	// kimchi-auto override). It must get the routed row treatment (description +
	// resolved-pick suffix) exactly like v1 auto did, and auto-beta too.
	function routedVirtualSession(sessionId: string, modelId: string): FakeAgentSession {
		const fake = new FakeAgentSession(sessionId)
		fake.model = {
			provider: "kimchi-dev",
			id: modelId,
			name: modelId === "auto" ? "Auto" : "Auto Beta",
			input: ["text"],
			contextWindow: 128_000,
		}
		fake.modelRegistry = {
			...fake.modelRegistry,
			getAvailable: () => [
				{ provider: "kimchi-dev", id: "auto", name: "Auto" },
				{ provider: "kimchi-dev", id: "auto-beta", name: "Auto Beta" },
				{ provider: "kimchi-dev", id: "kimi-k3", name: "Kimi K3" },
			],
		}
		return fake
	}

	function modelSelectOptions(res: { configOptions?: Array<{ id: string; type: string }> | null }): Array<{
		value: string
		name: string
		description?: string
	}> {
		const modelOption = res.configOptions?.find((opt) => opt.id === "model")
		expect(modelOption?.type).toBe("select")
		return (modelOption as unknown as { options: Array<{ value: string; name: string; description?: string }> }).options
	}

	it("labels a catalog-style backend auto with the routed description", async () => {
		const sessionId = "session-routed-auto"
		const fake = routedVirtualSession(sessionId, "auto")
		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})

		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		const options = modelSelectOptions(res)
		expect(options.find((o) => o.value === "kimchi-dev/auto")).toEqual({
			value: "kimchi-dev/auto",
			name: "Auto",
			description: "Picks the best model for your tasks automatically.",
		})
	})

	it("splits a backend display name that carries its description", async () => {
		const sessionId = "session-routed-auto-named"
		const fake = routedVirtualSession(sessionId, "auto")
		const compositeName = "Auto — Picks the best model for your tasks automatically."
		fake.model = {
			provider: "kimchi-dev",
			id: "auto",
			name: compositeName,
			input: ["text"],
			contextWindow: 128_000,
		}
		fake.modelRegistry = {
			...fake.modelRegistry,
			getAvailable: () => [{ provider: "kimchi-dev", id: "auto", name: compositeName }],
		}
		const factory: AcpSessionFactory = async () => asSession(fake)

		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})

		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		const options = modelSelectOptions(res)
		expect(options.find((o) => o.value === "kimchi-dev/auto")).toEqual({
			value: "kimchi-dev/auto",
			name: "Auto",
			description: "Picks the best model for your tasks automatically.",
		})
	})

	it("appends the resolved pick to the auto row name for the owning session", async () => {
		const sessionId = "session-routed-auto-resolved"
		const fake = routedVirtualSession(sessionId, "auto")
		setAutoRoutingState(sessionId, {
			status: "resolved",
			model: { provider: "kimchi-dev", id: "kimi-k3", name: "Kimi K3" } as Model<string>,
			requestedId: "auto",
		})
		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})

		try {
			const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			const options = modelSelectOptions(res)
			expect(options.find((o) => o.value === "kimchi-dev/auto")?.name).toBe("Auto (kimi-k3)")
			// A different virtual row with no resolved pick keeps its base name.
			expect(options.find((o) => o.value === "kimchi-dev/auto-beta")).toEqual({
				value: "kimchi-dev/auto-beta",
				name: "Auto Beta",
				description: "Picks the best model for your tasks automatically.",
			})
		} finally {
			clearAutoRoutingState(sessionId)
		}
	})

	it("appends the resolved pick to the auto-beta row too", async () => {
		const sessionId = "session-routed-beta-resolved"
		const fake = routedVirtualSession(sessionId, "auto-beta")
		setAutoRoutingState(sessionId, {
			status: "resolved",
			model: { provider: "kimchi-dev", id: "glm-5.3-flash", name: "GLM 5.3 Flash" } as Model<string>,
			requestedId: "auto-beta",
		})
		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})

		try {
			const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			const options = modelSelectOptions(res)
			expect(options.find((o) => o.value === "kimchi-dev/auto-beta")?.name).toBe("Auto Beta (glm-5.3-flash)")
			// The auto row is not the resolved one — base name only.
			expect(options.find((o) => o.value === "kimchi-dev/auto")?.name).toBe("Auto")
		} finally {
			clearAutoRoutingState(sessionId)
		}
	})

	it("leaves concrete model rows untouched", async () => {
		const sessionId = "session-routed-concrete"
		const fake = routedVirtualSession(sessionId, "kimi-k3")
		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})

		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		const options = modelSelectOptions(res)
		expect(options.find((o) => o.value === "kimchi-dev/kimi-k3")).toEqual({
			value: "kimchi-dev/kimi-k3",
			name: "Kimi K3",
		})
	})

	it("returns configOptions in newSession response", async () => {
		const fake = new FakeAgentSession("test-session-config")
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})

		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		expect(res.configOptions).toBeDefined()
		expect(res.configOptions).toHaveLength(2)
		expect(res.configOptions?.[0].id).toBe("permissions-mode")
		expect(res.configOptions?.[0].type).toBe("select")
		expect(res.configOptions?.[0].currentValue).toBeDefined()
		expect(res.configOptions?.[1].id).toBe("model")
		expect(res.configOptions?.[1].type).toBe("select")
	})
})

describe("newSession available commands", () => {
	it("sends available_commands_update with /bug command on session init", async () => {
		const fake = new FakeAgentSession("session-commands")
		const factory: AcpSessionFactory = async () => asSession(fake)
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		// The palette broadcast is deferred past the response: it must NOT be on
		// the wire when the newSession handler returns.
		expect(updates.find((u) => u.update.sessionUpdate === "available_commands_update")).toBeUndefined()
		await flushDeferredCommands()

		// Find the available_commands_update notification
		const update = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
		expect(update).toBeDefined()
		expect(update?.sessionId).toBe("session-commands")

		const updatePayload = update?.update as {
			availableCommands: Array<Record<string, unknown>>
		}
		expect(updatePayload.availableCommands.length).toBeGreaterThanOrEqual(1)

		const cmd = updatePayload.availableCommands.find((c) => c.name === "bug")
		expect(cmd).toMatchObject({
			name: "bug",
			description: expect.any(String),
			input: { hint: expect.any(String) },
		})
	})

	it("does not send available_commands_update when the session is torn down before the flush", async () => {
		const fake = new FakeAgentSession("session-torn-down")
		const factory: AcpSessionFactory = async () => asSession(fake)
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		// Tear the session down before the deferred broadcast fires — the
		// dead-session guard must suppress the send.
		const sessions = (agent as unknown as { sessions: Map<string, unknown> }).sessions
		sessions.delete("session-torn-down")

		await flushDeferredCommands()

		expect(updates.find((u) => u.update.sessionUpdate === "available_commands_update")).toBeUndefined()
	})
})

describe("loadSession available commands", () => {
	it("sends available_commands_update alongside the transcript replay", async () => {
		const fake = new FakeAgentSession("session-load-test")
		fake.branch = [userTextEntry("previous message", "u1", null)]
		const loader: AcpSessionLoader = async () => asSession(fake)
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("unused")),
			sessionLoader: loader,
		})

		await agent.loadSession({
			sessionId: "session-load-test",
			cwd: "/tmp",
			mcpServers: [],
		})

		// Deferred past the response, like newSession.
		expect(updates.find((u) => u.update.sessionUpdate === "available_commands_update")).toBeUndefined()
		await flushDeferredCommands()

		// loadSessionFresh re-broadcasts the command palette on resume.
		const cmdUpdate = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
		expect(cmdUpdate).toBeDefined()
		expect(updates.find((u) => u.update.sessionUpdate === "user_message_chunk")).toBeDefined()
	})
})

describe("newSession skill commands", () => {
	function makeSkillDir(loose = false): { dir: string; skillName: string; skill: Skill } {
		const dir = testTempDir("acp-server-skills-")
		const skillName = "acp-test-skill"
		const skillDir = loose ? join(dir, ".pi", "agent", "skills") : join(dir, ".pi", "agent", "skills", skillName)
		mkdirSync(skillDir, { recursive: true })
		const filePath = join(skillDir, loose ? `${skillName}.md` : "SKILL.md")
		writeFileSync(
			filePath,
			`---\nname: ${skillName}\ndescription: ACP test skill\n---\nAlways use strict types.`,
			"utf-8",
		)
		const skill = {
			name: skillName,
			description: "ACP test skill",
			filePath,
			baseDir: skillDir,
			sourceInfo: { source: "test", path: skillDir, scope: "user", origin: "top-level" },
		} as unknown as Skill
		return { dir, skillName, skill }
	}

	function makeSkillLoader(skills: Skill[]): ResourceLoader {
		return {
			getSkills: () => ({ skills, diagnostics: [] }),
			getExtensions: () => ({ extensions: [], errors: [], runtime: undefined }),
			getPrompts: () => ({ prompts: [], diagnostics: [] }),
			getThemes: () => ({ themes: [], diagnostics: [] }),
			getAgentsFiles: () => ({ agentsFiles: [] }),
			getSystemPrompt: () => undefined,
			getSystemPromptSource: () => undefined,
			getAppendSystemPrompt: () => [],
			getAppendSystemPromptSources: () => [],
			extendResources: () => {},
			reload: async () => {},
		} as unknown as ResourceLoader
	}

	it("advertises discovered skills as available commands", async () => {
		const { dir, skillName, skill } = makeSkillDir()
		const fake = new FakeAgentSession("session-skill-cmd", dir)
		fake.resourceLoader = makeSkillLoader([skill])
		const factory: AcpSessionFactory = async () => asSession(fake)
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		await agent.newSession({ cwd: dir, mcpServers: [] })
		await flushDeferredCommands()

		const update = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
		expect(update).toBeDefined()
		const availableCommands = (update?.update as { availableCommands: Array<Record<string, unknown>> })
			.availableCommands
		const skillCmd = availableCommands.find((c) => c.name === `skill:${skillName}`)
		expect(skillCmd).toMatchObject({
			name: `skill:${skillName}`,
			description: "ACP test skill",
			input: { hint: expect.any(String) },
		})
	})

	it("re-discovers cwd-local skills contributed during extension binding", async () => {
		const { dir, skillName, skill } = makeSkillDir()
		const fake = new FakeAgentSession("session-skill-binding", dir)
		// Real sessions only learn about .claude/skills, ancestor .kimchi/skills,
		// harness, and bundled skills when extensions answer pi's
		// resources_discover event during bindExtensions — the loader is still
		// empty when the session record is created.
		const skills: Skill[] = []
		fake.resourceLoader = makeSkillLoader(skills)
		fake.bindExtensionsImpl = async () => {
			skills.push(skill)
		}
		const factory: AcpSessionFactory = async () => asSession(fake)
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		await agent.newSession({ cwd: dir, mcpServers: [] })
		await flushDeferredCommands()

		const update = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
		const availableCommands =
			(update?.update as { availableCommands?: Array<Record<string, unknown>> }).availableCommands ?? []
		expect(availableCommands.map((c) => c.name)).toContain(`skill:${skillName}`)
	})

	it("re-discovers cwd-local skills contributed during extension binding on session load", async () => {
		const { dir, skillName, skill } = makeSkillDir()
		const fake = new FakeAgentSession("session-skill-load-binding", dir)
		const skills: Skill[] = []
		fake.resourceLoader = makeSkillLoader(skills)
		fake.bindExtensionsImpl = async () => {
			skills.push(skill)
		}
		const loader: AcpSessionLoader = async () => asSession(fake)
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("unused")),
			sessionLoader: loader,
		})
		await agent.loadSession({
			sessionId: "session-skill-load-binding",
			cwd: dir,
			mcpServers: [],
		})
		await flushDeferredCommands()

		const update = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
		const availableCommands =
			(update?.update as { availableCommands?: Array<Record<string, unknown>> }).availableCommands ?? []
		expect(availableCommands.map((c) => c.name)).toContain(`skill:${skillName}`)
	})

	function makeRefreshableSession(
		id: string,
		dir: string,
		skills: Skill[],
	): {
		fake: FakeAgentSession
		reloads: { n: number }
	} {
		const reloads = { n: 0 }
		const fake = new FakeAgentSession(id, dir)
		fake.resourceLoader = {
			...makeSkillLoader(skills),
			// The refresh sweep calls refreshSkills (the ACP adapter's
			// resources-only discovery), not loader.reload().
			refreshSkills: async () => {
				reloads.n++
			},
		} as unknown as ResourceLoader
		return { fake, reloads }
	}

	async function simulateSkillWatchEvents(): Promise<((path: string) => void) & { addedRoots: () => string[] }> {
		const watchers: chokidar.FSWatcher[] = []
		const added: string[] = []
		const originalWatch = (await vi.importActual<typeof chokidar>("chokidar")).watch
		const mockWatch = vi.mocked(chokidar.watch).mockImplementation((_paths, options) => {
			const watcher = new chokidar.FSWatcher(options)
			// Preserve the real event emitter and cleanup API without opening
			// native subscriptions. The real skill watcher still handles events
			// and debounce; its co-located tests cover filesystem integration.
			vi.spyOn(watcher, "add").mockImplementation(((paths: string | string[]) => {
				for (const p of Array.isArray(paths) ? paths : [paths]) added.push(p)
				return watcher
			}) as typeof watcher.add)
			watchers.push(watcher)
			return watcher
		})
		onTestFinished(() => {
			mockWatch.mockImplementation(originalWatch)
		})
		const notify = (path: string): void => {
			expect(watchers.length).toBeGreaterThan(0)
			for (const watcher of watchers) watcher.emit("all", "add", path)
		}
		return Object.assign(notify, { addedRoots: () => [...new Set(added)] })
	}

	it("re-advertises palettes when a global skill changes on disk", async () => {
		const { dir, skillName, skill } = makeSkillDir()
		const notifySkillAdded = await simulateSkillWatchEvents()
		// Hermetic home: the watcher resolves roots from os.homedir() ($HOME),
		// so without this the real dev harness dir is also watched.
		vi.stubEnv("HOME", testTempDir("acp-server-home-"))
		const agentDir = testTempDir("acp-server-agdir-")
		const skills: Skill[] = []
		const { fake, reloads } = makeRefreshableSession("session-skill-watch-global", dir, skills)
		const factory: AcpSessionFactory = async () => asSession(fake)
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir,
			sessionFactory: factory,
		})
		try {
			await agent.newSession({ cwd: dir, mcpServers: [] })
			await flushDeferredCommands()

			// Baseline palette: no skill commands yet.
			const baseline = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
			const baselineCmds =
				(baseline?.update as { availableCommands?: Array<Record<string, unknown>> }).availableCommands ?? []
			expect(baselineCmds.map((c) => c.name)).not.toContain(`skill:${skillName}`)

			// A skill lands in the global skills dir (e.g. uploaded from a
			// settings UI) — the agent notices on its own and re-advertises.
			skills.push(skill)
			updates.length = 0
			updates.length = 0
			const reloadsBase = reloads.n

			mkdirSync(join(agentDir, "skills", skillName), { recursive: true })
			writeFileSync(join(agentDir, "skills", skillName, "SKILL.md"), `---\nname: ${skillName}\n---\nbody`, "utf-8")
			notifySkillAdded(join(agentDir, "skills", skillName, "SKILL.md"))
			await waitFor(() => updates.some((u) => u.update.sessionUpdate === "available_commands_update"), 5000)

			expect(reloads.n).toBe(reloadsBase + 1)
			const repaint = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
			const repaintedCmds =
				(repaint?.update as { availableCommands?: Array<Record<string, unknown>> }).availableCommands ?? []
			expect(repaintedCmds.map((c) => c.name)).toContain(`skill:${skillName}`)
		} finally {
			await agent.shutdown()
			vi.unstubAllEnvs()
		}
	})

	it("re-advertises palettes when a process-private additional skill path changes on disk", async () => {
		const { dir, skillName, skill } = makeSkillDir()
		const notifySkillAdded = await simulateSkillWatchEvents()
		// Hermetic home: the watcher resolves roots from os.homedir() ($HOME).
		vi.stubEnv("HOME", testTempDir("acp-server-home-"))
		const agentDir = testTempDir("acp-server-agdir-")
		// The private root exists before session creation — the watcher's
		// resolver skips nonexistent extra roots at startup (Studio pre-creates
		// the root before spawning the ACP process).
		const privateSkills = testTempDir("acp-server-private-skills-")
		const skills: Skill[] = []
		const { fake, reloads } = makeRefreshableSession("session-skill-watch-private", dir, skills)
		const factory: AcpSessionFactory = async () => asSession(fake)
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir,
			sessionFactory: factory,
			additionalSkillPaths: [privateSkills],
		})
		try {
			await agent.newSession({ cwd: dir, mcpServers: [] })
			await flushDeferredCommands()

			// The process-private root participates in the watcher machinery:
			// it is among the roots the skill watcher subscribed to.
			expect(notifySkillAdded.addedRoots()).toContain(privateSkills)

			// Baseline palette: no skill commands yet.
			const baseline = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
			const baselineCmds =
				(baseline?.update as { availableCommands?: Array<Record<string, unknown>> }).availableCommands ?? []
			expect(baselineCmds.map((c) => c.name)).not.toContain(`skill:${skillName}`)

			// A skill lands in the private root — the watcher notices and the
			// refresh sweep re-advertises it through available_commands_update.
			skills.push(skill)
			updates.length = 0
			const reloadsBase = reloads.n

			mkdirSync(join(privateSkills, skillName), { recursive: true })
			writeFileSync(join(privateSkills, skillName, "SKILL.md"), `---\nname: ${skillName}\n---\nbody`, "utf-8")
			notifySkillAdded(join(privateSkills, skillName, "SKILL.md"))
			await waitFor(() => updates.some((u) => u.update.sessionUpdate === "available_commands_update"), 5000)

			expect(reloads.n).toBe(reloadsBase + 1)
			const repaint = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
			const repaintedCmds =
				(repaint?.update as { availableCommands?: Array<Record<string, unknown>> }).availableCommands ?? []
			expect(repaintedCmds.map((c) => c.name)).toContain(`skill:${skillName}`)
		} finally {
			await agent.shutdown()
			vi.unstubAllEnvs()
		}
	})

	it("re-advertises palettes when a relative additional skill path changes in an untrusted cwd", async () => {
		const { dir, skillName, skill } = makeSkillDir()
		const notifySkillAdded = await simulateSkillWatchEvents()
		// Hermetic home: the watcher resolves roots from os.homedir() ($HOME).
		vi.stubEnv("HOME", testTempDir("acp-server-home-"))
		const agentDir = testTempDir("acp-server-agdir-")
		// A relative root under the (untrusted) session cwd: the config-path
		// resolver would drop it, but process-scoped roots are watched as-is.
		const privateSkills = join(dir, "private-skills")
		mkdirSync(privateSkills)
		const skills: Skill[] = []
		const { fake, reloads } = makeRefreshableSession("session-skill-watch-relative", dir, skills)
		const factory: AcpSessionFactory = async () => asSession(fake)
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir,
			sessionFactory: factory,
			additionalSkillPaths: ["private-skills"],
		})
		try {
			await agent.newSession({ cwd: dir, mcpServers: [] })
			await flushDeferredCommands()

			expect(notifySkillAdded.addedRoots()).toContain(privateSkills)

			const baseline = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
			const baselineCmds =
				(baseline?.update as { availableCommands?: Array<Record<string, unknown>> }).availableCommands ?? []
			expect(baselineCmds.map((c) => c.name)).not.toContain(`skill:${skillName}`)

			skills.push(skill)
			updates.length = 0
			const reloadsBase = reloads.n

			mkdirSync(join(privateSkills, skillName), { recursive: true })
			writeFileSync(join(privateSkills, skillName, "SKILL.md"), `---\nname: ${skillName}\n---\nbody`, "utf-8")
			notifySkillAdded(join(privateSkills, skillName, "SKILL.md"))
			await waitFor(() => updates.some((u) => u.update.sessionUpdate === "available_commands_update"), 5000)

			expect(reloads.n).toBe(reloadsBase + 1)
			const repaint = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
			const repaintedCmds =
				(repaint?.update as { availableCommands?: Array<Record<string, unknown>> }).availableCommands ?? []
			expect(repaintedCmds.map((c) => c.name)).toContain(`skill:${skillName}`)
		} finally {
			await agent.shutdown()
			vi.unstubAllEnvs()
		}
	})

	it("re-advertises palettes when an additional skill path created after startup changes", async () => {
		const { dir, skillName, skill } = makeSkillDir()
		const notifySkillAdded = await simulateSkillWatchEvents()
		// Hermetic home: the watcher resolves roots from os.homedir() ($HOME).
		vi.stubEnv("HOME", testTempDir("acp-server-home-"))
		const agentDir = testTempDir("acp-server-agdir-")
		// The root does NOT exist when the session is created: the watcher must
		// still watch it (chokidar tolerates roots that appear later).
		const privateSkills = join(testTempDir("acp-server-late-parent-"), "skills")
		const skills: Skill[] = []
		const { fake, reloads } = makeRefreshableSession("session-skill-watch-late", dir, skills)
		const factory: AcpSessionFactory = async () => asSession(fake)
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir,
			sessionFactory: factory,
			additionalSkillPaths: [privateSkills],
		})
		try {
			await agent.newSession({ cwd: dir, mcpServers: [] })
			await flushDeferredCommands()

			expect(notifySkillAdded.addedRoots()).toContain(privateSkills)

			const baseline = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
			const baselineCmds =
				(baseline?.update as { availableCommands?: Array<Record<string, unknown>> }).availableCommands ?? []
			expect(baselineCmds.map((c) => c.name)).not.toContain(`skill:${skillName}`)

			skills.push(skill)
			updates.length = 0
			const reloadsBase = reloads.n

			mkdirSync(join(privateSkills, skillName), { recursive: true })
			writeFileSync(join(privateSkills, skillName, "SKILL.md"), `---\nname: ${skillName}\n---\nbody`, "utf-8")
			notifySkillAdded(join(privateSkills, skillName, "SKILL.md"))
			await waitFor(() => updates.some((u) => u.update.sessionUpdate === "available_commands_update"), 5000)

			expect(reloads.n).toBe(reloadsBase + 1)
			const repaint = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
			const repaintedCmds =
				(repaint?.update as { availableCommands?: Array<Record<string, unknown>> }).availableCommands ?? []
			expect(repaintedCmds.map((c) => c.name)).toContain(`skill:${skillName}`)
		} finally {
			await agent.shutdown()
			vi.unstubAllEnvs()
		}
	})

	it("re-advertises palettes when a project skill changes on disk", async () => {
		const { dir, skillName, skill } = makeSkillDir()
		const notifySkillAdded = await simulateSkillWatchEvents()
		vi.stubEnv("HOME", testTempDir("acp-server-home-"))
		// .claude/skills is one of the resolver's default config paths; it is
		// picked up only while the project is trusted.
		setProjectScopeTrusted(dir, true)
		mkdirSync(join(dir, ".claude", "skills"), { recursive: true })
		const agentDir = testTempDir("acp-server-agdir-")
		const skills: Skill[] = []
		const { fake, reloads } = makeRefreshableSession("session-skill-watch-project", dir, skills)
		const factory: AcpSessionFactory = async () => asSession(fake)
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir,
			sessionFactory: factory,
		})
		try {
			await agent.newSession({ cwd: dir, mcpServers: [] })
			await flushDeferredCommands()
			updates.length = 0

			skills.push({
				...skill,
				filePath: join(dir, ".claude", "skills", skillName, "SKILL.md"),
			})
			updates.length = 0
			const reloadsBase = reloads.n

			mkdirSync(join(dir, ".claude", "skills", skillName), { recursive: true })
			writeFileSync(
				join(dir, ".claude", "skills", skillName, "SKILL.md"),
				`---\nname: ${skillName}\n---\nbody`,
				"utf-8",
			)
			notifySkillAdded(join(dir, ".claude", "skills", skillName, "SKILL.md"))
			await waitFor(() => updates.some((u) => u.update.sessionUpdate === "available_commands_update"), 5000)

			expect(reloads.n).toBe(reloadsBase + 1)
			const repaint = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
			const repaintedCmds =
				(repaint?.update as { availableCommands?: Array<Record<string, unknown>> }).availableCommands ?? []
			expect(repaintedCmds.map((c) => c.name)).toContain(`skill:${skillName}`)
		} finally {
			await agent.shutdown()
		}
	})

	it("rewrites a skill command prompt to inject skill content", async () => {
		const { dir, skillName, skill } = makeSkillDir(true)
		const fake = new FakeAgentSession("session-skill-invoke", dir)
		fake.resourceLoader = makeSkillLoader([skill])
		fake.promptImpl = async () => {
			fake.emit(agentEnd())
		}
		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		await agent.newSession({ cwd: dir, mcpServers: [] })

		await agent.prompt({
			sessionId: "session-skill-invoke",
			prompt: [{ type: "text", text: `/skill:${skillName} review this file` }],
		})

		expect(fake.promptCalls).toHaveLength(1)
		const sentPrompt = fake.promptCalls[0]?.prompt
		expect(sentPrompt).toContain("Invoking skill: acp-test-skill")
		expect(sentPrompt).toContain(`Skill directory: ${skill.baseDir}`)
		expect(sentPrompt).toContain(`References are relative to ${skill.baseDir}.`)
		expect(sentPrompt).toContain("Always use strict types.")
		expect(sentPrompt).toContain("review this file")
		expect(sentPrompt).not.toContain("description: ACP test skill")
		expect(sentPrompt).not.toContain("---")
	})

	it("leaves non-skill prompts unchanged", async () => {
		const { dir } = makeSkillDir()
		const fake = new FakeAgentSession("session-skill-pass-through", dir)
		fake.promptImpl = async () => {
			fake.emit(agentEnd())
		}
		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		await agent.newSession({ cwd: dir, mcpServers: [] })

		await agent.prompt({
			sessionId: "session-skill-pass-through",
			prompt: [{ type: "text", text: "hello world" }],
		})

		expect(fake.promptCalls).toHaveLength(1)
		expect(fake.promptCalls[0]?.prompt).toBe("hello world")
	})

	it("activates the Skill tool when it is registered", async () => {
		const { dir } = makeSkillDir()
		const fake = new FakeAgentSession("session-skill-tool", dir)
		fake.registeredTools.set("Skill", { name: "Skill" })
		fake.activeToolNames = ["read", "bash"]
		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		await agent.newSession({ cwd: dir, mcpServers: [] })

		expect(fake.activeToolNames).toContain("Skill")
		expect(fake.activeToolNames).toContain("read")
		expect(fake.activeToolNames).toContain("bash")
	})
})

describe("unstable_setSessionModel", () => {
	it("should refresh the model config and retry when the session's registry misses the model", async () => {
		// A session that outlived a provider-list change: the refresh reloads
		// the registry, the retry finds the model, the switch proceeds.
		const fake = new FakeAgentSession("stale-session")
		fake.model = { provider: "provider-a", id: "model-a" }
		const available = [{ provider: "provider-a", id: "model-a", name: "Model A" }]
		fake.modelRegistry = { ...fake.modelRegistry, getAvailable: () => available }
		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		vi.mocked(refreshModelConfigForLookup).mockImplementationOnce(async () => {
			available.push({ provider: "provider-b", id: "model-b", name: "Model B" })
			return true
		})
		const res = await agent.unstable_setSessionModel({
			sessionId: "stale-session",
			modelId: "provider-b/model-b",
		})
		expect(res).toEqual({})
		expect(refreshModelConfigForLookup).toHaveBeenCalledWith(
			"/tmp/fake-agent-dir/models.json",
			expect.anything(),
			expect.anything(),
		)
		expect(fake.model?.provider).toBe("provider-b")
		expect(fake.model?.id).toBe("model-b")
	})

	it("should keep the not-found error when the refresh cannot run", async () => {
		const fake = new FakeAgentSession("stale-session")
		fake.model = { provider: "provider-a", id: "model-a" }
		fake.modelRegistry = {
			...fake.modelRegistry,
			getAvailable: () => [{ provider: "provider-a", id: "model-a", name: "Model A" }],
		}
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		vi.mocked(refreshModelConfigForLookup).mockResolvedValueOnce(false)
		await expect(
			agent.unstable_setSessionModel({ sessionId: "stale-session", modelId: "provider-b/model-b" }),
		).rejects.toMatchObject({ message: expect.stringContaining("model not found") })
	})

	it("switches to a valid model", async () => {
		const fake = new FakeAgentSession("switch-session")
		fake.model = { provider: "provider-a", id: "model-a" }
		fake.modelRegistry = {
			...fake.modelRegistry,
			getAvailable: () => [
				{ provider: "provider-a", id: "model-a", name: "Model A" },
				{ provider: "provider-b", id: "model-b", name: "Model B" },
			],
		}
		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		const res = await agent.unstable_setSessionModel({
			sessionId: "switch-session",
			modelId: "provider-b/model-b",
		})
		expect(res).toEqual({})
		expect(fake.model?.provider).toBe("provider-b")
		expect(fake.model?.id).toBe("model-b")
	})

	it("pushes config_option_update with refreshed options on switch", async () => {
		// The legacy wire shape returns {}, so a client tracking the model-dependent
		// reasoning_effort option can only learn the new selection from this push.
		registerModelThinkingLevels("provider-a/model-a", ["low", "high", "max"])
		const fake = new FakeAgentSession("switch-session")
		fake.model = {
			provider: "provider-a",
			id: "model-a",
			name: "Model A",
			input: ["text"],
			contextWindow: 200_000,
			reasoning: true,
			thinkingLevelMap: { low: "low", high: "high", max: "max" },
		}
		fake.modelRegistry = {
			...fake.modelRegistry,
			getAvailable: () => [
				{ provider: "provider-a", id: "model-a", name: "Model A" },
				{ provider: "provider-b", id: "model-b", name: "Model B" },
			],
		}
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const { configOptions } = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		expect(configOptions?.find((o) => o.id === "reasoning_effort")).toBeDefined()
		const updatesBeforeSwitch = updates.length

		await agent.unstable_setSessionModel({
			sessionId: "switch-session",
			modelId: "provider-b/model-b",
		})

		const pushed = updates.slice(updatesBeforeSwitch).find((u) => u.update.sessionUpdate === "config_option_update")
		const options = (pushed?.update as { configOptions?: Array<{ id: string; currentValue?: string }> })?.configOptions
		expect(options?.find((o) => o.id === "model")?.currentValue).toBe("provider-b/model-b")
		// The non-reasoning target offers no selectable levels — the push drops
		// the option so the client doesn't keep advertising the stale set.
		expect(options?.find((o) => o.id === "reasoning_effort")).toBeUndefined()
	})

	it("throws invalidParams for unknown modelId", async () => {
		const fake = new FakeAgentSession("switch-session")
		fake.model = { provider: "provider-a", id: "model-a" }
		fake.modelRegistry = {
			...fake.modelRegistry,
			getAvailable: () => [{ provider: "provider-a", id: "model-a", name: "Model A" }],
		}
		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		await expect(
			agent.unstable_setSessionModel({
				sessionId: "switch-session",
				modelId: "unknown",
			}),
		).rejects.toThrow()
	})

	it("prompt still works after switching model", async () => {
		const fake = new FakeAgentSession("switch-session")
		fake.model = { provider: "provider-a", id: "model-a" }
		fake.modelRegistry = {
			...fake.modelRegistry,
			getAvailable: () => [
				{ provider: "provider-a", id: "model-a", name: "Model A" },
				{ provider: "provider-b", id: "model-b", name: "Model B" },
			],
		}
		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		await agent.unstable_setSessionModel({
			sessionId: "switch-session",
			modelId: "provider-b/model-b",
		})
		const result = await agent.prompt({
			sessionId: "switch-session",
			prompt: [{ type: "text", text: "hello" }],
		})
		expect(result).toBeDefined()
		expect(fake.model?.provider).toBe("provider-b")
		expect(fake.model?.id).toBe("model-b")
	})

	it("throws invalidParams for unknown sessionId", async () => {
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
		})
		await expect(
			agent.unstable_setSessionModel({
				sessionId: "no-such-session",
				modelId: "model-a",
			}),
		).rejects.toThrow()
	})
})

describe("setSessionConfigOption", () => {
	it("sets permission mode via setSessionConfigOption and returns configOptions", async () => {
		const fake = new FakeAgentSession("test-session")
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})

		const { sessionId } = await agent.newSession({
			cwd: "/tmp",
			mcpServers: [],
		})

		const res = await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "plan",
		})

		expect(res.configOptions).toHaveLength(2)
		expect(res.configOptions[0].id).toBe("permissions-mode")
		expect(res.configOptions[0].currentValue).toBe("plan")
		expect(res.configOptions[1].id).toBe("model")
	})

	it("sets all valid permission modes", async () => {
		const fake = new FakeAgentSession("test-session-modes")
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})

		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		for (const mode of PERMISSION_MODES) {
			const res = await agent.setSessionConfigOption({
				sessionId: "test-session-modes",
				configId: "permissions-mode",
				value: mode,
			})
			expect(res.configOptions).toHaveLength(2)
			expect(res.configOptions[0].currentValue).toBe(mode)
			expect(res.configOptions[1].id).toBe("model")
		}
	})

	it("sets a model whose ref contains a sub-provider slash (regression: kimchi-dev/anthropic/...)", async () => {
		const fake = new FakeAgentSession("test-session-sub-provider")
		fake.model = {
			provider: "kimchi-dev/anthropic",
			id: "claude-opus-4-6",
			name: "Opus 4.6",
			input: ["text"],
			contextWindow: 200_000,
		}
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})

		const { sessionId } = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		const res = await agent.setSessionConfigOption({
			sessionId,
			configId: "model",
			value: "kimchi-dev/anthropic/claude-opus-4-6",
		})
		expect(fake.model).toMatchObject({ provider: "kimchi-dev/anthropic", id: "claude-opus-4-6" })
		const modelOption = res.configOptions.find((opt) => opt.id === "model")
		expect(modelOption?.currentValue).toBe("kimchi-dev/anthropic/claude-opus-4-6")
	})

	it("rejects invalid permission mode value", async () => {
		const fake = new FakeAgentSession("test-session-invalid")
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})

		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		await expect(
			agent.setSessionConfigOption({
				sessionId: "test-session-invalid",
				configId: "permissions-mode",
				value: "invalid-mode",
			}),
		).rejects.toMatchObject({ code: -32602 })
	})

	it("rejects unknown configId", async () => {
		const fake = new FakeAgentSession("test-session-unknown-config")
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})

		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		await expect(
			agent.setSessionConfigOption({
				sessionId: "test-session-unknown-config",
				configId: "unknown-config",
				value: "plan",
			}),
		).rejects.toMatchObject({ code: -32602 })
	})

	it("rejects unknown sessionId", async () => {
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
		})

		await expect(
			agent.setSessionConfigOption({
				sessionId: "no-such-session",
				configId: "permissions-mode",
				value: "plan",
			}),
		).rejects.toMatchObject({ code: -32602 })
	})

	it("returns configOptions with correct structure", async () => {
		const fake = new FakeAgentSession("test-session-structure")
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})

		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		const res = await agent.setSessionConfigOption({
			sessionId: "test-session-structure",
			configId: "permissions-mode",
			value: "auto",
		})

		expect(res.configOptions[0]).toMatchObject({
			id: "permissions-mode",
			name: "Permissions Mode",
			type: "select",
			category: "mode",
			currentValue: "auto",
		})
		// Verify options array is present with all valid modes
		// biome-ignore lint/suspicious/noExplicitAny: union type requires assertion
		const selectOption = res.configOptions[0] as any
		expect(selectOption.options).toHaveLength(4)
		expect(selectOption.options.map((o: SelectOptionItem) => o.value)).toEqual(PERMISSION_MODES)
	})

	describe("reasoning_effort config option", () => {
		const REASONING_MODEL: FakeModel = {
			provider: "test",
			id: "reasoner",
			name: "Reasoner",
			input: ["text"],
			contextWindow: 200_000,
			reasoning: true,
			thinkingLevelMap: { low: "low", high: "high", max: "max" },
		}

		function makeAgent(fake: FakeAgentSession): KimchiAcpAgent {
			return new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async () => asSession(fake),
				sessionLoader: async () => asSession(fake),
			})
		}

		async function optIntoModelThinking(agent: KimchiAcpAgent): Promise<void> {
			await agent.initialize({
				protocolVersion: 1,
				clientCapabilities: { _meta: { "kimchi.dev": { modelThinking: 1 } } },
			})
		}

		beforeEach(() => {
			vi.mocked(readModelThinkingLevelDefaults).mockReturnValue({})
			vi.mocked(writeModelThinkingLevelDefault).mockClear()
		})

		afterEach(() => {
			__clearModelThinkingLevelsForTest()
		})

		it("advertises Thinking level only through the versioned capability with or without opt-in", async () => {
			for (const withOptIn of [false, true]) {
				const agent = makeAgent(new FakeAgentSession(`test-session-thinkingLevel-capability-${withOptIn}`))
				const response = await agent.initialize({
					protocolVersion: 1,
					clientCapabilities: withOptIn ? { _meta: { "kimchi.dev": { modelThinking: 1 } } } : {},
				})
				const meta = response.agentCapabilities?._meta?.["kimchi.dev"] as Record<string, unknown> | undefined

				expect(meta).toMatchObject({ modelThinking: 1 })
				expect(meta).not.toHaveProperty("get_model_thinking")
				expect(meta).not.toHaveProperty("set_model_thinking")
				if (!withOptIn) {
					await expect(agent.extMethod(AVAILABLE_EXT_METHODS.get_model_thinking, {})).rejects.toMatchObject({
						code: -32601,
					})
					await expect(agent.extMethod(AVAILABLE_EXT_METHODS.set_model_thinking, {})).rejects.toMatchObject({
						code: -32601,
					})
				}
			}
		})

		it("returns complete config options from the Model Thinking read operation", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			vi.mocked(readModelThinkingLevelDefaults).mockReturnValue({ "test/reasoner": "high" })
			const fake = new FakeAgentSession("test-session-thinking-read")
			fake.model = REASONING_MODEL
			const agent = makeAgent(fake)
			await optIntoModelThinking(agent)
			const created = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			await expect(agent.extMethod("_kimchi.dev/get_model_thinking", { sessionId: "missing" })).rejects.toMatchObject({
				code: -32602,
			})
			await expect(agent.extMethod("_kimchi.dev/get_model_thinking", { sessionId: fake.sessionId })).resolves.toEqual({
				configOptions: created.configOptions,
			})
		})

		it("advertises the remembered Session value only to opted-in clients", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			vi.mocked(readModelThinkingLevelDefaults).mockReturnValue({ "test/reasoner": "high" })
			const optedIn = new FakeAgentSession("test-session-thinkingLevel-row-opted-in")
			optedIn.model = REASONING_MODEL
			optedIn.branch = [
				{
					type: "custom",
					customType: "model_effort_selection",
					data: { modelId: "test/reasoner", value: "low" },
				},
			]
			const optedInAgent = makeAgent(optedIn)
			await optIntoModelThinking(optedInAgent)

			const { configOptions } = await optedInAgent.newSession({ cwd: "/tmp", mcpServers: [] })

			const model = configOptions?.find((option) => option.id === "model")
			if (model?.type !== "select") throw new Error("model select option missing")
			expect(model.options).toEqual([
				expect.objectContaining({
					value: "test/reasoner",
					_meta: {
						"kimchi.dev": {
							modelThinking: {
								availability: "multiple",
								levels: ["low", "high", "max"],
								currentValue: "low",
							},
						},
					},
				}),
			])
			const thinkingLevelOptions = configOptions?.filter((option) => option.id === "reasoning_effort")
			expect(thinkingLevelOptions).toHaveLength(1)
			expect(thinkingLevelOptions?.[0]).toMatchObject({ category: "model_config", currentValue: "low" })

			const legacy = new FakeAgentSession("test-session-thinkingLevel-row-legacy")
			legacy.model = REASONING_MODEL
			legacy.thinkingLevel = "low"
			const legacyAgent = makeAgent(legacy)
			await legacyAgent.initialize({ protocolVersion: 1, clientCapabilities: {} })
			const legacyResponse = await legacyAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			const legacyModel = legacyResponse.configOptions?.find((option) => option.id === "model")
			if (legacyModel?.type !== "select") throw new Error("legacy model select option missing")
			expect((legacyModel.options as SelectOptionItem[])[0]?._meta).toBeUndefined()
			expect(legacyResponse.configOptions?.find((option) => option.id === "reasoning_effort")).toMatchObject({
				category: "thought_level",
				currentValue: "low",
			})
			expect(legacy.thinkingLevel).toBe("low")
		})

		it("advertises every availability state with native descriptions and actual fallback values", async () => {
			const fixed = { ...REASONING_MODEL, id: "fixed", name: "Fixed" }
			const provider = { ...REASONING_MODEL, id: "provider", name: "Provider controlled" }
			const intersection = { ...REASONING_MODEL, id: "intersection", name: "Empty intersection" }
			const allNullMap = {
				...REASONING_MODEL,
				id: "all-null-map",
				name: "All-null map",
				thinkingLevelMap: {
					off: null,
					minimal: null,
					low: null,
					medium: null,
					high: null,
					xhigh: null,
					max: null,
				},
			}
			const plain = { ...REASONING_MODEL, id: "plain", name: "Plain", reasoning: false, thinkingLevelMap: {} }
			const auto = { ...REASONING_MODEL, provider: "kimchi-dev", id: "auto", name: "Auto" }
			const family = {
				...REASONING_MODEL,
				provider: "kimchi-dev",
				id: "family",
				name: "Family alias",
				virtual: "other" as const,
			}
			const other = {
				...REASONING_MODEL,
				id: "other",
				name: "Other",
				description: "Configured model description",
			}
			const models = [REASONING_MODEL, fixed, provider, intersection, allNullMap, plain, auto, family, other].map(
				(model) => ({
					...model,
					name: model.name ?? model.id,
				}),
			)
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			registerModelThinkingLevels("test/fixed", ["high"])
			registerModelThinkingLevels("test/provider", [])
			registerModelThinkingLevels("test/intersection", ["xhigh"])

			// Leave the all-null map uncurated: Pi returns no selectable levels,
			// but the provider still owns reasoning for this reasoning model.
			registerModelThinkingLevels("test/other", ["low", "high", "max"])
			vi.mocked(readModelThinkingLevelDefaults).mockReturnValue({ "test/fixed": "high" })
			const fake = new FakeAgentSession("test-session-thinkingLevel-availability")
			fake.model = REASONING_MODEL
			fake.thinkingLevel = "low"
			fake.modelThinkingLevels.set("test/other", "max")
			fake.modelRegistry = { ...fake.modelRegistry, getAvailable: () => models }
			const agent = makeAgent(fake)
			await optIntoModelThinking(agent)

			const { configOptions } = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			expect(configRow(configOptions, "model", "test/reasoner")._meta).toMatchObject({
				"kimchi.dev": { modelThinking: { availability: "multiple", currentValue: "low" } },
			})
			expect(configRow(configOptions, "model", "test/fixed")._meta).toMatchObject({
				"kimchi.dev": {
					modelThinking: { availability: "fixed", levels: ["high"], currentValue: "high" },
				},
			})
			expect(configRow(configOptions, "model", "test/provider")._meta).toMatchObject({
				"kimchi.dev": { modelThinking: { availability: "provider-controlled", currentValue: null } },
			})
			expect(configRow(configOptions, "model", "test/intersection")._meta).toMatchObject({
				"kimchi.dev": { modelThinking: { availability: "provider-controlled", currentValue: null } },
			})
			expect(configRow(configOptions, "model", "test/all-null-map")._meta).toMatchObject({
				"kimchi.dev": { modelThinking: { availability: "provider-controlled", currentValue: null } },
			})
			expect(configRow(configOptions, "model", "test/plain")._meta).toMatchObject({
				"kimchi.dev": { modelThinking: { availability: "unsupported", currentValue: null } },
			})
			expect(configRow(configOptions, "model", "kimchi-dev/auto")._meta).toMatchObject({
				"kimchi.dev": { modelThinking: { availability: "routed", currentValue: null, virtual: "auto" } },
			})
			expect(configRow(configOptions, "model", "kimchi-dev/family")._meta).toEqual({
				"kimchi.dev": {
					modelThinking: { availability: "routed", currentValue: null, virtual: "other" },
				},
			})
			const otherRow = configRow(configOptions, "model", "test/other")
			expect(otherRow).toMatchObject({ description: "Configured model description" })
			expect(otherRow._meta).toEqual({
				"kimchi.dev": {
					modelThinking: {
						availability: "multiple",
						levels: ["low", "high", "max"],
						currentValue: "max",
					},
				},
			})
			expect(otherRow).not.toHaveProperty("modelThinking")

			await expect(
				agent.extMethod("_kimchi.dev/set_model_thinking", {
					sessionId: fake.sessionId,
					modelId: "kimchi-dev/family",
					value: "high",
				}),
			).rejects.toMatchObject({ code: -32602 })
			expect(fake.model).toBe(REASONING_MODEL)
			expect(writeModelThinkingLevelDefault).not.toHaveBeenCalled()

			const selectedFamily = await agent.setSessionConfigOption({
				sessionId: fake.sessionId,
				configId: "model",
				value: "kimchi-dev/family",
			})
			// The routed model is reasoning-capable; it is routing ownership,
			// not a no-level selection, that must suppress its Thinking level editor.
			expect(thinkingSelection(fake.model).mode).toBe("levels")
			expect(selectedFamily.configOptions.find((option) => option.id === "reasoning_effort")).toBeUndefined()
			await expect(
				agent.setSessionConfigOption({
					sessionId: fake.sessionId,
					configId: "reasoning_effort",
					value: "high",
				}),
			).rejects.toMatchObject({ code: -32602 })
			expect(fake.model).toMatchObject({ provider: "kimchi-dev", id: "family" })
			expect(fake.thinkingLevel).toBe("low")
			expect(fake.branch).not.toContainEqual(
				expect.objectContaining({
					customType: "model_effort_selection",
					data: { modelId: "kimchi-dev/family", value: "low" },
				}),
			)
			expect(writeModelThinkingLevelDefault).not.toHaveBeenCalled()

			const legacy = new FakeAgentSession("test-session-thinkingLevel-availability-legacy")
			legacy.model = REASONING_MODEL
			legacy.modelRegistry = { ...legacy.modelRegistry, getAvailable: () => models }
			const legacyAgent = makeAgent(legacy)
			await legacyAgent.initialize({ protocolVersion: 1, clientCapabilities: {} })
			const legacyResponse = await legacyAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			const legacyOther = configRow(legacyResponse.configOptions, "model", "test/other")
			expect(legacyOther._meta).toBeUndefined()
			expect(legacyOther.description).toBeUndefined()
		})

		it("reuses actual row metadata across switches, writes, complete updates, and attached loads", async () => {
			const other = { ...REASONING_MODEL, id: "other", name: "Other" }
			const models = [REASONING_MODEL, other].map((model) => ({ ...model, name: model.id }))
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			registerModelThinkingLevels("test/other", ["low", "high", "max"])
			vi.mocked(readModelThinkingLevelDefaults).mockReturnValue({ "test/other": "high" })
			const fake = new FakeAgentSession("test-session-thinkingLevel-refresh")
			fake.model = REASONING_MODEL
			fake.thinkingLevel = "low"
			fake.modelRegistry = {
				...fake.modelRegistry,
				getAvailable: () => models,
				find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
			}
			const { conn, updates } = createRecordingConnection()
			const agent = new KimchiAcpAgent(conn, {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async () => asSession(fake),
				sessionLoader: async () => asSession(fake),
			})
			await optIntoModelThinking(agent)
			const created = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			expect(configRow(created.configOptions, "model", "test/other")._meta).toEqual({
				"kimchi.dev": {
					modelThinking: {
						availability: "multiple",
						levels: ["low", "high", "max"],
						currentValue: "high",
					},
				},
			})

			const beforeSwitch = updates.length
			const switched = await agent.setSessionConfigOption({
				sessionId: fake.sessionId,
				configId: "model",
				value: "test/other",
			})
			expect(configRow(switched.configOptions, "model", "test/reasoner")._meta).toMatchObject({
				"kimchi.dev": { modelThinking: { currentValue: "low" } },
			})
			expect(configRow(switched.configOptions, "model", "test/other")._meta).toMatchObject({
				"kimchi.dev": { modelThinking: { currentValue: "high" } },
			})
			const switchPush = updates
				.slice(beforeSwitch)
				.find((entry) => entry.update.sessionUpdate === "config_option_update")
			const pushedOptions = (switchPush?.update as { configOptions?: SessionConfigOption[] }).configOptions
			expect(configRow(pushedOptions, "model", "test/other")._meta).toMatchObject({
				"kimchi.dev": { modelThinking: { currentValue: "high" } },
			})

			const written = await agent.setSessionConfigOption({
				sessionId: fake.sessionId,
				configId: "reasoning_effort",
				value: "max",
			})
			expect(configRow(written.configOptions, "model", "test/other")._meta).toMatchObject({
				"kimchi.dev": { modelThinking: { currentValue: "max" } },
			})

			const beforePermission = updates.length
			vi.mocked(readModelThinkingLevelDefaults).mockClear()
			await agent.setSessionConfigOption({
				sessionId: fake.sessionId,
				configId: "permissions-mode",
				value: "auto",
			})
			// One live snapshot per complete build: response + pushed update.
			// Previously each of those builds reread defaults for both model rows.
			expect(readModelThinkingLevelDefaults).toHaveBeenCalledTimes(2)
			const permissionPush = updates
				.slice(beforePermission)
				.find((entry) => entry.update.sessionUpdate === "config_option_update")
			const permissionOptions = (permissionPush?.update as { configOptions?: SessionConfigOption[] }).configOptions
			expect(configRow(permissionOptions, "model", "test/other")._meta).toMatchObject({
				"kimchi.dev": { modelThinking: { currentValue: "max" } },
			})

			const loaded = await agent.loadSession({
				sessionId: fake.sessionId,
				cwd: "/tmp",
				mcpServers: [],
			})
			expect(configRow(loaded.configOptions, "model", "test/other")._meta).toMatchObject({
				"kimchi.dev": { modelThinking: { currentValue: "max" } },
			})
			expect(writeModelThinkingLevelDefault).not.toHaveBeenCalled()
		})

		it("keeps Auto identity in row metadata after its display name resolves", async () => {
			const fake = new FakeAgentSession("test-session-thinkingLevel-resolved-auto")
			const auto = { ...REASONING_MODEL, provider: "kimchi-dev", id: "auto", name: "Auto" }
			fake.model = auto
			fake.modelRegistry = { ...fake.modelRegistry, getAvailable: () => [auto] }
			setAutoRoutingState(fake.sessionId, {
				status: "resolved",

				requestedId: "auto",
				model: { ...REASONING_MODEL, name: "Resolved" } as Model<string>,
			})
			try {
				const agent = makeAgent(fake)
				await optIntoModelThinking(agent)
				const { configOptions } = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

				const row = configRow(configOptions, "model", "kimchi-dev/auto")
				expect(row).toMatchObject({ name: "Auto (reasoner)" })
				expect(row._meta).toMatchObject({
					"kimchi.dev": {
						modelThinking: { availability: "routed", currentValue: null, virtual: "auto" },
					},
				})
				expect(configOptions?.find((option) => option.id === "reasoning_effort")).toBeUndefined()
				await expect(
					agent.setSessionConfigOption({
						sessionId: fake.sessionId,
						configId: "reasoning_effort",
						value: "high",
					}),
				).rejects.toMatchObject({ code: -32602 })
				expect(fake.branch).not.toContainEqual(expect.objectContaining({ customType: "model_effort_selection" }))
			} finally {
				clearAutoRoutingState(fake.sessionId)
			}
		})

		it("applies the concrete model default on first use", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			vi.mocked(readModelThinkingLevelDefaults).mockReturnValue({ "test/reasoner": "high" })
			const fake = new FakeAgentSession("test-session-thinkingLevel-default")
			fake.model = REASONING_MODEL
			fake.thinkingLevel = "low"
			const agent = makeAgent(fake)
			await optIntoModelThinking(agent)

			const { configOptions } = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			expect(fake.thinkingLevel).toBe("high")
			expect(configOptions?.find((o) => o.id === "reasoning_effort")?.currentValue).toBe("high")
			expect(writeModelThinkingLevelDefault).not.toHaveBeenCalled()
		})

		it.each([
			{ stored: "high", expected: "max", direction: "higher" },
			{ stored: "xhigh", expected: "max", direction: "lower" },
		])("resolves an unavailable stored default to the nearest $direction supported level", async ({
			stored,
			expected,
		}) => {
			registerModelThinkingLevels("test/reasoner", ["low", "max"])
			vi.mocked(readModelThinkingLevelDefaults).mockReturnValue({ "test/reasoner": stored })
			const fake = new FakeAgentSession(`test-session-thinkingLevel-fallback-${stored}`)
			fake.model = REASONING_MODEL
			const agent = makeAgent(fake)
			await optIntoModelThinking(agent)

			const { configOptions } = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			expect(fake.thinkingLevel).toBe(expected)
			const thinkingLevel = configOptions?.find((option) => option.id === "reasoning_effort")
			expect(thinkingLevel?.currentValue).toBe(expected)
			expect(thinkingLevel).toMatchObject({ options: [{ value: "low" }, { value: "max" }] })
		})

		it("applies and persists an unsupported harness fallback across model switches and reload", async () => {
			const curated = { ...REASONING_MODEL, id: "curated", name: "Curated" }
			const models = [{ ...REASONING_MODEL, name: "Reasoner" }, curated]
			registerModelThinkingLevels("test/reasoner", ["low", "medium", "high", "max"])
			registerModelThinkingLevels("test/curated", ["low", "high"])
			const fake = new FakeAgentSession("test-session-thinkingLevel-clamped-fallback")
			fake.model = REASONING_MODEL
			fake.thinkingLevel = "medium"
			fake.modelRegistry = {
				...fake.modelRegistry,
				getAvailable: () => models,
				find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
			}
			const agent = makeAgent(fake)
			await optIntoModelThinking(agent)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			await agent.setSessionConfigOption({ sessionId: fake.sessionId, configId: "model", value: "test/curated" })

			expect(fake.thinkingLevel).toBe("high")
			expect(fake.branch).toContainEqual(
				expect.objectContaining({
					customType: "model_effort_selection",
					data: { modelId: "test/curated", value: "high" },
				}),
			)
			expect(writeModelThinkingLevelDefault).not.toHaveBeenCalled()

			const reloaded = new FakeAgentSession(fake.sessionId)
			reloaded.model = curated
			reloaded.thinkingLevel = "medium"
			reloaded.branch = [...fake.branch]
			const reloadAgent = makeAgent(reloaded)
			await optIntoModelThinking(reloadAgent)

			const { configOptions } = await reloadAgent.loadSession({
				sessionId: reloaded.sessionId,
				cwd: "/tmp",
				mcpServers: [],
			})

			expect(reloaded.thinkingLevel).toBe("high")
			expect(configOptions?.find((option) => option.id === "reasoning_effort")?.currentValue).toBe("high")
		})

		it("restores a session's previous level after switching models without writing a default", async () => {
			const other = { ...REASONING_MODEL, id: "other", name: "Other" }
			const models = [
				{ ...REASONING_MODEL, name: "Reasoner" },
				{ ...other, name: "Other" },
			]
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			registerModelThinkingLevels("test/other", ["low", "high", "max"])
			vi.mocked(readModelThinkingLevelDefaults).mockReturnValue({
				"test/reasoner": "high",
				"test/other": "low",
			})
			const fake = new FakeAgentSession("test-session-thinkingLevel-return")
			fake.model = REASONING_MODEL
			fake.modelRegistry = {
				...fake.modelRegistry,
				getAvailable: () => models,
				find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
			}
			const agent = makeAgent(fake)
			await optIntoModelThinking(agent)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			vi.mocked(writeModelThinkingLevelDefault).mockClear()

			await agent.setSessionConfigOption({
				sessionId: fake.sessionId,
				configId: "reasoning_effort",
				value: "max",
			})
			await agent.setSessionConfigOption({ sessionId: fake.sessionId, configId: "model", value: "test/other" })
			expect(fake.thinkingLevel).toBe("low")
			await agent.setSessionConfigOption({ sessionId: fake.sessionId, configId: "model", value: "test/reasoner" })

			expect(fake.thinkingLevel).toBe("max")
			expect(writeModelThinkingLevelDefault).not.toHaveBeenCalled()
		})

		it("updates the Session and concrete-model default for a fresh edit", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			vi.mocked(readModelThinkingLevelDefaults).mockReturnValue({})
			vi.mocked(writeModelThinkingLevelDefault).mockClear()
			const fake = new FakeAgentSession("test-session-thinkingLevel-fresh-edit")
			fake.model = REASONING_MODEL
			const agent = makeAgent(fake)
			await agent.initialize({
				protocolVersion: 1,
				clientCapabilities: { _meta: { "kimchi.dev": { modelThinking: 1 } } },
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			const result = await agent.extMethod("_kimchi.dev/set_model_thinking", {
				sessionId: fake.sessionId,
				modelId: "test/reasoner",
				value: "max",
			})

			expect(fake.thinkingLevel).toBe("max")
			expect(writeModelThinkingLevelDefault).toHaveBeenCalledExactlyOnceWith("test/reasoner", "max")
			expect(result).toMatchObject({
				configOptions: expect.arrayContaining([
					expect.objectContaining({ id: "reasoning_effort", currentValue: "max" }),
				]),
			})
		})

		it("reports the applied session Thinking level when persisting its default fails", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			const fake = new FakeAgentSession("test-session-thinkingLevel-persist-failure")
			fake.model = REASONING_MODEL
			fake.thinkingLevel = "low"
			const agent = makeAgent(fake)
			await optIntoModelThinking(agent)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			const failure = new Error("config is read-only")
			vi.mocked(writeModelThinkingLevelDefault).mockImplementationOnce(() => {
				throw failure
			})
			const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {})
			onTestFinished(() => diagnostic.mockRestore())

			const result = await agent.extMethod(AVAILABLE_EXT_METHODS.set_model_thinking, {
				sessionId: fake.sessionId,
				modelId: "test/reasoner",
				value: "max",
			})

			expect(fake.thinkingLevel).toBe("max")
			expect(result).toMatchObject({
				persistenceFailed: true,
				configOptions: expect.arrayContaining([
					expect.objectContaining({ id: "reasoning_effort", currentValue: "max" }),
				]),
			})
			expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
				"[model-thinking] failed to persist test/reasoner default after applying session Thinking level:",
				failure,
			)
		})

		it("rejects a fresh edit when another request changes its model mid-switch", async () => {
			const other = { ...REASONING_MODEL, id: "other", name: "Other" }
			const models = [REASONING_MODEL, other].map((model) => ({ ...model, name: model.id }))
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			registerModelThinkingLevels("test/other", ["low", "high", "max"])
			const fake = new FakeAgentSession("test-session-thinkingLevel-concurrent-model")
			fake.model = other
			fake.thinkingLevel = "low"
			fake.defaultThinkingLevel = "low"
			fake.modelRegistry = {
				...fake.modelRegistry,
				getAvailable: () => models,
				find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
			}
			const agent = makeAgent(fake)
			await optIntoModelThinking(agent)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			let markSwitchStarted!: () => void
			const switchStarted = new Promise<void>((resolve) => {
				markSwitchStarted = resolve
			})
			let releaseSwitch!: () => void
			const switchReleased = new Promise<void>((resolve) => {
				releaseSwitch = resolve
			})
			fake.setModel = async (model) => {
				fake.model = model
				if (model.provider === "test" && model.id === "reasoner") {
					markSwitchStarted()
					await switchReleased
				}
			}
			vi.mocked(writeModelThinkingLevelDefault).mockClear()

			const freshEdit = agent.extMethod(AVAILABLE_EXT_METHODS.set_model_thinking, {
				sessionId: fake.sessionId,
				modelId: "test/reasoner",
				value: "max",
			})
			await switchStarted
			await agent.setSessionConfigOption({ sessionId: fake.sessionId, configId: "model", value: "test/other" })
			releaseSwitch()

			await expect(freshEdit).rejects.toMatchObject({ code: -32602 })
			expect(fake.model).toMatchObject({ provider: "test", id: "other" })
			expect(fake.thinkingLevel).toBe("low")
			expect(writeModelThinkingLevelDefault).not.toHaveBeenCalled()
			expect(fake.branch).not.toContainEqual(
				expect.objectContaining({
					customType: "model_effort_selection",
					data: { modelId: "test/other", value: "max" },
				}),
			)
		})

		it("does not rewrite another existing session when a fresh edit changes the default", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			vi.mocked(readModelThinkingLevelDefaults).mockReturnValue({ "test/reasoner": "high" })
			const first = new FakeAgentSession("test-session-thinkingLevel-edit-owner")
			const other = new FakeAgentSession("test-session-thinkingLevel-other")
			first.model = REASONING_MODEL
			other.model = REASONING_MODEL
			const sessions = [first, other]
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async () => {
					const session = sessions.shift()
					if (!session) throw new Error("test created an unexpected extra session")
					return asSession(session)
				},
			})
			await agent.initialize({
				protocolVersion: 1,
				clientCapabilities: { _meta: { "kimchi.dev": { modelThinking: 1 } } },
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			expect(other.thinkingLevel).toBe("high")

			await agent.extMethod("_kimchi.dev/set_model_thinking", {
				sessionId: first.sessionId,
				modelId: "test/reasoner",
				value: "max",
			})

			expect(first.thinkingLevel).toBe("max")
			expect(other.thinkingLevel).toBe("high")
		})

		it("uses flat defaults and persists Session selections for opted-in setups", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			vi.mocked(readModelThinkingLevelDefaults).mockReturnValue({ "test/reasoner": "max" })
			const fake = new FakeAgentSession("test-session-thinkingLevel-flat-defaults")
			fake.model = REASONING_MODEL
			fake.thinkingLevel = "low"
			const agent = makeAgent(fake)
			await optIntoModelThinking(agent)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			expect(fake.thinkingLevel).toBe("max")

			await agent.setSessionConfigOption({
				sessionId: fake.sessionId,
				configId: "reasoning_effort",
				value: "high",
			})

			expect(fake.thinkingLevel).toBe("high")
			expect(fake.branch).toContainEqual(
				expect.objectContaining({
					customType: "model_effort_selection",
					data: { modelId: "test/reasoner", value: "high" },
				}),
			)
			expect(writeModelThinkingLevelDefault).not.toHaveBeenCalled()
		})

		it("remembers a level change after a turn ends before set_model finishes", async () => {
			const other = { ...REASONING_MODEL, id: "other", name: "Other" }
			const models = [REASONING_MODEL, other].map((model) => ({ ...model, name: model.id }))
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			registerModelThinkingLevels("test/other", ["low", "high", "max"])
			vi.mocked(readModelThinkingLevelDefaults).mockReturnValue({ "test/reasoner": "high", "test/other": "low" })
			const fake = new FakeAgentSession("test-session-thinkingLevel-late-set-model")
			fake.model = REASONING_MODEL
			fake.modelRegistry = {
				...fake.modelRegistry,
				getAvailable: () => models,
				find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
			}
			const { conn, updates } = createRecordingConnection()
			const agent = new KimchiAcpAgent(conn, {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async () => asSession(fake),
			})
			await optIntoModelThinking(agent)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			fake.promptImpl = async () => {
				fake.emit({ type: "agent_start" })
				fake.emit({
					type: "tool_execution_start",
					toolCallId: "set-model-late",
					toolName: "set_model",
					args: { model: "test/other" },
				})
			}

			await expect(
				agent.prompt({ sessionId: fake.sessionId, prompt: [{ type: "text", text: "Switch models" }] }),
			).resolves.toMatchObject({ stopReason: "end_turn" })
			fake.model = other
			fake.emit({ type: "thinking_level_changed", level: "high" })
			const beforeLateFinish = updates.length
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "set-model-late",
				toolName: "set_model",
				result: { content: [] },
				isError: false,
			})

			expect(fake.model).toBe(other)
			expect(fake.thinkingLevel).toBe("low")
			const pushed = updates
				.slice(beforeLateFinish)
				.find((entry) => entry.update.sessionUpdate === "config_option_update")
			const options = (pushed?.update as { configOptions?: SessionConfigOption[] } | undefined)?.configOptions
			expect(options?.find((option) => option.id === "model")?.currentValue).toBe("test/other")
			expect(options?.find((option) => option.id === "reasoning_effort")?.currentValue).toBe("low")

			fake.emit({ type: "thinking_level_changed", level: "max" })
			expect(fake.branch).toContainEqual(
				expect.objectContaining({
					customType: "model_effort_selection",
					data: { modelId: "test/other", value: "max" },
				}),
			)
		})

		it("preserves legacy behavior for a non-opt-in client and rejects its fresh edit", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			vi.mocked(readModelThinkingLevelDefaults).mockReturnValue({ "test/reasoner": "max" })
			vi.mocked(writeModelThinkingLevelDefault).mockClear()
			const fake = new FakeAgentSession("test-session-thinkingLevel-no-opt-in")
			fake.model = REASONING_MODEL
			fake.thinkingLevel = "low"
			const agent = makeAgent(fake)
			await agent.initialize({ protocolVersion: 1, clientCapabilities: {} })
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			expect(fake.thinkingLevel).toBe("low")

			await agent.setSessionConfigOption({
				sessionId: fake.sessionId,
				configId: "reasoning_effort",
				value: "high",
			})
			expect(fake.thinkingLevel).toBe("high")
			await expect(
				agent.extMethod("_kimchi.dev/set_model_thinking", {
					sessionId: fake.sessionId,
					modelId: "test/reasoner",
					value: "high",
				}),
			).rejects.toMatchObject({ code: -32601 })
			expect(fake.thinkingLevel).toBe("high")
			expect(fake.branch).not.toContainEqual(expect.objectContaining({ customType: "model_effort_selection" }))
			expect(writeModelThinkingLevelDefault).not.toHaveBeenCalled()
		})

		it.each([
			{ name: "an unknown session-independent model", modelId: "test/missing", value: "high" },
			{ name: "a noncanonical level", modelId: "test/reasoner", value: "ultra" },
			{ name: "an unavailable level", modelId: "test/reasoner", value: "max" },
			{ name: "a non-reasoning model", modelId: "test/plain", value: "high" },
			{ name: "a fixed informational model", modelId: "test/fixed", value: "high" },
			{ name: "a provider-controlled model", modelId: "test/provider", value: "high" },
			{ name: "Auto", modelId: "kimchi-dev/auto", value: "high" },
		])("rejects $name without changing the session or default", async ({ modelId, value }) => {
			const plain = { ...REASONING_MODEL, id: "plain", reasoning: false, thinkingLevelMap: {} }
			const fixed = { ...REASONING_MODEL, id: "fixed" }
			const provider = { ...REASONING_MODEL, id: "provider" }
			const auto = { ...REASONING_MODEL, provider: "kimchi-dev", id: "auto" }
			const models = [REASONING_MODEL, plain, fixed, provider, auto].map((model) => ({
				...model,
				name: model.id,
			}))
			registerModelThinkingLevels("test/reasoner", ["low", "high"])
			registerModelThinkingLevels("test/fixed", ["high"])
			registerModelThinkingLevels("test/provider", [])
			vi.mocked(writeModelThinkingLevelDefault).mockClear()
			const fake = new FakeAgentSession(`test-session-thinkingLevel-reject-${modelId}`)
			fake.model = REASONING_MODEL
			fake.thinkingLevel = "low"
			fake.modelRegistry = {
				...fake.modelRegistry,
				getAvailable: () => models,
				find: (providerId: string, id: string) =>
					models.find((model) => model.provider === providerId && model.id === id),
			}
			const agent = makeAgent(fake)
			await agent.initialize({
				protocolVersion: 1,
				clientCapabilities: { _meta: { "kimchi.dev": { modelThinking: 1 } } },
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			await expect(
				agent.extMethod("_kimchi.dev/set_model_thinking", {
					sessionId: fake.sessionId,
					modelId,
					value,
				}),
			).rejects.toMatchObject({ code: -32602 })
			expect(fake.model).toBe(REASONING_MODEL)
			expect(fake.thinkingLevel).toBe("low")
			expect(writeModelThinkingLevelDefault).not.toHaveBeenCalled()
		})

		it("rejects a fresh edit when the current model is no longer available", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			const fake = new FakeAgentSession("test-session-thinkingLevel-stale-current")
			fake.model = REASONING_MODEL
			fake.thinkingLevel = "low"
			const agent = makeAgent(fake)
			await agent.initialize({
				protocolVersion: 1,
				clientCapabilities: { _meta: { "kimchi.dev": { modelThinking: 1 } } },
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			fake.modelRegistry = { ...fake.modelRegistry, getAvailable: () => [] }

			await expect(
				agent.extMethod("_kimchi.dev/set_model_thinking", {
					sessionId: fake.sessionId,
					modelId: "test/reasoner",
					value: "high",
				}),
			).rejects.toMatchObject({ code: -32602 })
			expect(fake.thinkingLevel).toBe("low")
			expect(writeModelThinkingLevelDefault).not.toHaveBeenCalled()
		})

		it("advertises the curated selection with the session level as currentValue", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			const fake = new FakeAgentSession("test-session-thinkingLevel-advertise")
			fake.model = REASONING_MODEL
			fake.thinkingLevel = "high"
			const agent = makeAgent(fake)

			const { configOptions } = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			const thinkingLevel = configOptions?.find((o) => o.id === "reasoning_effort")
			expect(thinkingLevel).toMatchObject({
				name: "Reasoning Effort",
				type: "select",
				category: "thought_level",
				currentValue: "high",
			})
			// biome-ignore lint/suspicious/noExplicitAny: union type requires assertion
			const select = thinkingLevel as any
			expect(select.options).toEqual([
				{ value: "low", name: "Low", description: THINKING_LEVEL_DESCRIPTIONS.low },
				{ value: "high", name: "High", description: THINKING_LEVEL_DESCRIPTIONS.high },
				{ value: "max", name: "Max", description: THINKING_LEVEL_DESCRIPTIONS.max },
			])
		})

		it("sets a valid level and reports the new current value", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			const fake = new FakeAgentSession("test-session-thinkingLevel-set")
			fake.model = REASONING_MODEL
			const agent = makeAgent(fake)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			const res = await agent.setSessionConfigOption({
				sessionId: "test-session-thinkingLevel-set",
				configId: "reasoning_effort",
				value: "max",
			})

			expect(fake.setThinkingLevelCalls).toEqual(["max"])
			expect(fake.thinkingLevel).toBe("max")
			const thinkingLevel = res.configOptions?.find((o) => o.id === "reasoning_effort")
			expect(thinkingLevel?.currentValue).toBe("max")
		})

		it("rejects a level outside the selection without assigning it", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high"])
			const fake = new FakeAgentSession("test-session-thinkingLevel-invalid")
			fake.model = REASONING_MODEL
			const agent = makeAgent(fake)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			await expect(
				agent.setSessionConfigOption({
					sessionId: "test-session-thinkingLevel-invalid",
					configId: "reasoning_effort",
					value: "max",
				}),
			).rejects.toMatchObject({ code: -32602 })
			expect(fake.setThinkingLevelCalls).toEqual([])
		})

		it("omits the option for models with no selectable levels and rejects sets", async () => {
			const fake = new FakeAgentSession("test-session-thinkingLevel-none")
			// Default fake model: no reasoning flag → nothing selectable.
			const agent = makeAgent(fake)
			const { configOptions } = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			expect(configOptions?.find((o) => o.id === "reasoning_effort")).toBeUndefined()

			await expect(
				agent.setSessionConfigOption({
					sessionId: "test-session-thinkingLevel-none",
					configId: "reasoning_effort",
					value: "high",
				}),
			).rejects.toMatchObject({ code: -32602 })
			expect(fake.setThinkingLevelCalls).toEqual([])
		})

		it("rejects a set when the session has no model", async () => {
			// buildThinkingConfigOption omits the option without a model; the
			// setter must reject the same state instead of applying a level
			// against thinkingSelection(undefined)'s canonical fallback set.
			// (newSession itself refuses model-less sessions, so the state is
			// only reachable if the model drops after creation.)
			const fake = new FakeAgentSession("test-session-thinkingLevel-nomodel")
			const agent = makeAgent(fake)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			fake.model = undefined

			await expect(
				agent.setSessionConfigOption({
					sessionId: "test-session-thinkingLevel-nomodel",
					configId: "reasoning_effort",
					value: "high",
				}),
			).rejects.toMatchObject({ code: -32602 })
			expect(fake.setThinkingLevelCalls).toEqual([])
		})

		it("clamps currentValue to the rank-nearest selectable level", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			const fake = new FakeAgentSession("test-session-thinkingLevel-clamp")
			fake.model = REASONING_MODEL
			// "medium" is pi-supported for this map but not curated — the stored
			// level predates the curation, so the advertised value clamps upward.
			fake.thinkingLevel = "medium"
			const agent = makeAgent(fake)

			const { configOptions } = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			const thinkingLevel = configOptions?.find((o) => o.id === "reasoning_effort")
			expect(thinkingLevel?.currentValue).toBe("high")
		})

		it("refreshes the option after a model switch", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			const fake = new FakeAgentSession("test-session-thinkingLevel-switch")
			fake.model = REASONING_MODEL
			// Registry rows only feed the model picker and find-by-ref; the
			// session's model keeps the full FakeModel shape with its thinking
			// surface.
			fake.modelRegistry = {
				...fake.modelRegistry,
				getAvailable: () => [
					{ provider: "test", id: "reasoner", name: "Reasoner" },
					{ provider: "test", id: "plain", name: "Plain" },
				],
			}
			const agent = makeAgent(fake)
			const { configOptions } = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			expect(configOptions?.find((o) => o.id === "reasoning_effort")).toBeDefined()

			const res = await agent.setSessionConfigOption({
				sessionId: "test-session-thinkingLevel-switch",
				configId: "model",
				value: "test/plain",
			})

			expect(fake.model).toMatchObject({ provider: "test", id: "plain" })
			// The non-reasoning target model has no selectable levels, so the
			// refreshed list the client replaces its state with drops the option.
			expect(res.configOptions?.find((o) => o.id === "reasoning_effort")).toBeUndefined()
			expect(res.configOptions?.find((o) => o.id === "model")?.currentValue).toBe("test/plain")
		})

		it("pushes config_option_update on a model switch via set_config_option", async () => {
			registerModelThinkingLevels("test/reasoner", ["low", "high", "max"])
			const fake = new FakeAgentSession("test-session-thinkingLevel-switch-push")
			fake.model = REASONING_MODEL
			fake.modelRegistry = {
				...fake.modelRegistry,
				getAvailable: () => [
					{ provider: "test", id: "reasoner", name: "Reasoner" },
					{ provider: "test", id: "plain", name: "Plain" },
				],
			}
			const { conn, updates } = createRecordingConnection()
			const agent = new KimchiAcpAgent(conn, {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async () => asSession(fake),
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			const updatesBeforeSwitch = updates.length

			await agent.setSessionConfigOption({
				sessionId: "test-session-thinkingLevel-switch-push",
				configId: "model",
				value: "test/plain",
			})

			const pushed = updates.slice(updatesBeforeSwitch).find((u) => u.update.sessionUpdate === "config_option_update")
			const options = (pushed?.update as { configOptions?: Array<{ id: string; currentValue?: string }> })
				?.configOptions
			expect(options?.find((o) => o.id === "model")?.currentValue).toBe("test/plain")
		})
	})

	describe("compact command", () => {
		function makeRecordingAgent(fake: FakeAgentSession): {
			agent: KimchiAcpAgent
			updates: SessionNotification[]
		} {
			const { conn, updates } = createRecordingConnection()
			const agent = new KimchiAcpAgent(conn, {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async () => asSession(fake),
			})
			return { agent, updates }
		}

		it("advertises the compact command in the session palette", async () => {
			const fake = new FakeAgentSession("test-session-compact-advertise")
			const { agent, updates } = makeRecordingAgent(fake)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			await flushDeferredCommands()

			const update = updates.find((u) => u.update.sessionUpdate === "available_commands_update")
			const palette = update?.update as { availableCommands: Array<Record<string, unknown>> }
			expect(palette.availableCommands.find((c) => c.name === "compact")).toMatchObject({
				name: "compact",
				description: expect.any(String),
				input: { hint: expect.any(String) },
			})
		})

		it("runs compaction for a /compact prompt without a model turn", async () => {
			const fake = new FakeAgentSession("test-session-compact-run")
			const { agent, updates } = makeRecordingAgent(fake)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			const res = await agent.prompt({
				sessionId: "test-session-compact-run",
				prompt: [{ type: "text", text: "/compact" }],
			})

			expect(fake.compactCalls).toEqual([{ instructions: undefined, force: false }])
			expect(fake.promptCalls).toEqual([])
			expect(res.stopReason).toBe("end_turn")
			// No user echo: commands arrive as regular user messages, which the
			// client already rendered when it sent the prompt.
			expect(updates.some((u) => u.update.sessionUpdate === "user_message_chunk")).toBe(false)
			const outcome = updates.find((u) => u.update.sessionUpdate === "agent_message_chunk")
			// A completed compaction prints a one-line status (token count), never
			// the summary — mirroring the TUI's collapsed-by-default [compaction]
			// row. The full summary stays available programmatically in the
			// _kimchi.dev/compact response.
			expect((outcome?.update as { content: { text: string } }).content.text).toBe(
				"Context compacted from 12,345 tokens.\n\n",
			)
			expect((outcome?.update as { content: { text: string } }).content.text).not.toContain("fake compaction summary")
		})

		it("holds sign-in admission while direct compaction is still starting", async () => {
			const fake = new FakeAgentSession("test-session-compact-admission")
			let finishCompaction!: () => void
			fake.compactImpl = async () => {
				await new Promise<void>((resolve) => {
					finishCompaction = resolve
				})
				return { summary: "summary", firstKeptEntryId: "entry-1", tokensBefore: 100 }
			}
			const { agent } = makeRecordingAgent(fake)
			const { sessionId } = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			const compacting = agent.extMethod(AVAILABLE_EXT_METHODS.compact, { sessionId })
			try {
				await vi.waitFor(() => expect(fake.compactCalls).toHaveLength(1))
				expect(fake.isCompacting).toBe(false)
				// Upstream's admission rejects a sign-in while direct compaction is
				// still starting. CASA logout deliberately stays outside admission,
				// so authenticate() is the busy probe here.
				vi.mocked(authenticateViaBrowser).mockReset()
				vi.mocked(authenticateViaBrowser).mockResolvedValue({ token: "castai_v1_compaction-probe" })
				await expect(agent.authenticate({ methodId: "kimchi-agent" })).rejects.toThrow(/Wait for current work/)
				await expect(agent.extMethod(AVAILABLE_EXT_METHODS.compact, { sessionId })).rejects.toThrow(
					/compaction is already in progress/,
				)
			} finally {
				finishCompaction?.()
			}
			await expect(compacting).resolves.toMatchObject({ status: "completed" })
		})

		it("omits the token count when the compaction result has none", async () => {
			const fake = new FakeAgentSession("test-session-compact-notokens")
			fake.compactImpl = async () => ({
				summary: "fake compaction summary",
				firstKeptEntryId: "entry-1",
				tokensBefore: undefined as unknown as number,
			})
			const { agent, updates } = makeRecordingAgent(fake)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			await agent.prompt({
				sessionId: "test-session-compact-notokens",
				prompt: [{ type: "text", text: "/compact" }],
			})

			const outcome = updates.find((u) => u.update.sessionUpdate === "agent_message_chunk")
			expect((outcome?.update as { content: { text: string } }).content.text).toBe("Context compacted.\n\n")
		})

		it("passes free text after /compact as the compaction instructions", async () => {
			const fake = new FakeAgentSession("test-session-compact-args")
			const { agent } = makeRecordingAgent(fake)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			await agent.prompt({
				sessionId: "test-session-compact-args",
				prompt: [{ type: "text", text: "/compact keep the API notes" }],
			})

			expect(fake.compactCalls).toEqual([{ instructions: "keep the API notes", force: false }])
		})

		it("does not treat /compactfoo as the command", async () => {
			const fake = new FakeAgentSession("test-session-compact-prefix")
			const { agent } = makeRecordingAgent(fake)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			await agent.prompt({
				sessionId: "test-session-compact-prefix",
				prompt: [{ type: "text", text: "/compactfoo now" }],
			})

			expect(fake.compactCalls).toEqual([])
			expect(fake.promptCalls.map((c) => c.prompt)).toEqual(["/compactfoo now"])
		})

		it("treats a /compact prompt carrying extra blocks as an ordinary turn", async () => {
			// The command dispatch only matches a lone text block; with an
			// attachment or further text the extra content would otherwise be
			// silently dropped — the user gets no signal it was ignored.
			const fake = new FakeAgentSession("test-session-compact-extra")
			fake.model = { provider: "test", id: "vision-model", input: ["text", "image"] }
			const { agent } = makeRecordingAgent(fake)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			await agent.prompt({
				sessionId: "test-session-compact-extra",
				prompt: [
					{ type: "text", text: "/compact" },
					{ type: "image", data: "base64data", mimeType: "image/png" },
				],
			})
			await agent.prompt({
				sessionId: "test-session-compact-extra",
				prompt: [
					{ type: "text", text: "/compact" },
					{ type: "text", text: "see above" },
				],
			})

			expect(fake.compactCalls).toEqual([])
			expect(fake.promptCalls).toHaveLength(2)
		})

		it("reports a cancelled compaction as stopReason cancelled", async () => {
			const fake = new FakeAgentSession("test-session-compact-cancelled")
			fake.compactImpl = async () => {
				throw new Error("Compaction cancelled")
			}
			const { agent, updates } = makeRecordingAgent(fake)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			const res = await agent.prompt({
				sessionId: "test-session-compact-cancelled",
				prompt: [{ type: "text", text: "/compact" }],
			})

			expect(res.stopReason).toBe("cancelled")
			const outcome = updates.find((u) => u.update.sessionUpdate === "agent_message_chunk")
			expect((outcome?.update as { content: { text: string } }).content.text).toContain("Compaction cancelled")
		})

		it("reports an expected compaction no-op as a failed outcome with end_turn", async () => {
			const fake = new FakeAgentSession("test-session-compact-noop")
			fake.compactImpl = async () => {
				throw new Error("Nothing to compact")
			}
			const { agent, updates } = makeRecordingAgent(fake)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			const res = await agent.prompt({
				sessionId: "test-session-compact-noop",
				prompt: [{ type: "text", text: "/compact" }],
			})

			expect(res.stopReason).toBe("end_turn")
			const outcome = updates.find((u) => u.update.sessionUpdate === "agent_message_chunk")
			expect((outcome?.update as { content: { text: string } }).content.text).toContain("Nothing to compact")
		})

		it("persists the raw command text as a metadata-only custom entry", async () => {
			// The command prompt is intercepted locally, so no session message
			// records that it ever ran: without this row a session/load replay
			// loses the invocation entirely. Recorded before the compaction
			// runs, so even a failed or aborted one leaves its mark.
			const fake = new FakeAgentSession("test-session-compact-persist")
			const { agent } = makeRecordingAgent(fake)
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			await agent.prompt({
				sessionId: "test-session-compact-persist",
				prompt: [{ type: "text", text: "/compact keep the API notes" }],
			})

			const persisted = fake.branch.filter(
				(e) => (e as { type?: string; customType?: string }).customType === COMPACT_COMMAND_ENTRY_TYPE,
			)

			expect(persisted).toEqual([
				{
					type: "custom",
					customType: COMPACT_COMMAND_ENTRY_TYPE,
					data: { text: "/compact keep the API notes" },
				},
			])
		})

		function makeReplayAgent(fake: FakeAgentSession): { agent: KimchiAcpAgent; updates: SessionNotification[] } {
			const { conn, updates } = createRecordingConnection()
			const agent = new KimchiAcpAgent(conn, {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async () => asSession(new FakeAgentSession("unused")),
				sessionLoader: async () => asSession(fake),
			})
			return { agent, updates }
		}

		it("replays a persisted compact-command entry as a user message on session load", async () => {
			const fake = new FakeAgentSession("test-session-compact-replay")
			fake.branch = [
				userTextEntry("how does this work?", "u1", null),
				assistantTextEntry("Like this.", "a1", "u1"),
				{
					type: "custom",
					customType: COMPACT_COMMAND_ENTRY_TYPE,
					data: { text: "/compact keep the API notes" },
				} as never,
				userTextEntry("now change it", "u2", "a1"),
			]
			const { agent, updates } = makeReplayAgent(fake)
			await agent.loadSession({ sessionId: "test-session-compact-replay", cwd: "/tmp", mcpServers: [] })

			const userChunks = updates
				.filter((u) => u.update.sessionUpdate === "user_message_chunk")
				.map((u) => (u.update as { content: { text: string } }).content.text)
			expect(userChunks).toEqual(["how does this work?", "/compact keep the API notes", "now change it"])
		})

		it("ignores a malformed compact-command entry on replay", async () => {
			// Transcript entries are untrusted IO: a partial/corrupt payload is
			// dropped, never crashed on nor rendered as an empty message.
			const fake = new FakeAgentSession("test-session-compact-replay-bad")
			fake.branch = [
				userTextEntry("hello", "u1", null),
				{
					type: "custom",
					customType: COMPACT_COMMAND_ENTRY_TYPE,
					data: { text: 42 },
				} as never,
			]
			const { agent, updates } = makeReplayAgent(fake)
			await agent.loadSession({ sessionId: "test-session-compact-replay-bad", cwd: "/tmp", mcpServers: [] })

			const userChunks = updates
				.filter((u) => u.update.sessionUpdate === "user_message_chunk")
				.map((u) => (u.update as { content: { text: string } }).content.text)
			expect(userChunks).toEqual(["hello"])
		})
	})

	describe("model config option", () => {
		it("switches to a valid single model", async () => {
			const fake = new FakeAgentSession("test-session-model-single")
			fake.model = { provider: "provider-a", id: "model-a" }
			fake.modelRegistry = {
				...fake.modelRegistry,
				getAvailable: () => [
					{ provider: "provider-a", id: "model-a", name: "Model A" },
					{ provider: "provider-b", id: "model-b", name: "Model B" },
				],
			}
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async () => asSession(fake),
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			const res = await agent.setSessionConfigOption({
				sessionId: "test-session-model-single",
				configId: "model",
				value: "provider-b/model-b",
			})

			expect(fake.model).toMatchObject({
				provider: "provider-b",
				id: "model-b",
			})
			const modelOption = res.configOptions?.find((o) => o.id === "model")
			expect(modelOption?.currentValue).toBe("provider-b/model-b")
		})

		it("rejects the retired multi-model value as an invalid model (-32602)", async () => {
			const fake = new FakeAgentSession("test-session-model-multi-missing")
			fake.model = { provider: "provider-a", id: "model-a", name: "Model A" }
			fake.modelRegistry = {
				...fake.modelRegistry,
				getAvailable: () => [{ provider: "provider-a", id: "model-a", name: "Model A" }],
			}
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async () => asSession(fake),
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			const err = await agent
				.setSessionConfigOption({
					sessionId: "test-session-model-multi-missing",
					configId: "model",
					value: "multi-model",
				})
				.catch((e) => e)
			expect(err).toMatchObject({ code: -32602 })
			expect((err as Error).message).toContain('invalid model format: "multi-model"')
		})

		it("rejects invalid model format", async () => {
			const fake = new FakeAgentSession("test-session-model-format")
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async () => asSession(fake),
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			await expect(
				agent.setSessionConfigOption({
					sessionId: "test-session-model-format",
					configId: "model",
					value: "not-a-valid-ref",
				}),
			).rejects.toThrow(/invalid model format/)
		})

		it("rejects unknown single model", async () => {
			const fake = new FakeAgentSession("test-session-model-unknown")
			fake.model = { provider: "provider-a", id: "model-a", name: "Model A" }
			fake.modelRegistry = {
				...fake.modelRegistry,
				getAvailable: () => [{ provider: "provider-a", id: "model-a", name: "Model A" }],
			}
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async () => asSession(fake),
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			await expect(
				agent.setSessionConfigOption({
					sessionId: "test-session-model-unknown",
					configId: "model",
					value: "provider-b/model-b",
				}),
			).rejects.toThrow(/model not found/)
		})

		it("returns updated configOptions when model changes", async () => {
			const fake = new FakeAgentSession("test-session-model-return")
			fake.model = { provider: "provider-a", id: "model-a", name: "Model A" }
			fake.modelRegistry = {
				...fake.modelRegistry,
				getAvailable: () => [
					{ provider: "provider-a", id: "model-a", name: "Model A" },
					{ provider: "provider-b", id: "model-b", name: "Model B" },
				],
			}
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async () => asSession(fake),
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			const res = await agent.setSessionConfigOption({
				sessionId: "test-session-model-return",
				configId: "model",
				value: "provider-b/model-b",
			})

			const modelOption = res.configOptions?.find((o) => o.id === "model")
			expect(modelOption?.currentValue).toBe("provider-b/model-b")
		})

		it("rejects model change when a prompt is in progress", async () => {
			const fake = new FakeAgentSession("test-session-model-busy")
			fake.model = { provider: "provider-a", id: "model-a", name: "Model A" }
			fake.modelRegistry = {
				...fake.modelRegistry,
				getAvailable: () => [
					{ provider: "provider-a", id: "model-a", name: "Model A" },
					{ provider: "provider-b", id: "model-b", name: "Model B" },
				],
			}
			let releasePrompt!: () => void
			const promptReleased = new Promise<void>((resolve) => {
				releasePrompt = resolve
			})
			fake.promptImpl = async () => {
				fake.emit({ type: "agent_start" })
				await promptReleased
			}
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async () => asSession(fake),
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			const promptP = agent.prompt({
				sessionId: "test-session-model-busy",
				prompt: [{ type: "text", text: "x" }],
			})
			await delay(10)

			await expect(
				agent.setSessionConfigOption({
					sessionId: "test-session-model-busy",
					configId: "model",
					value: "provider-b/model-b",
				}),
			).rejects.toThrow(/prompt is already in progress/)

			// Release the prompt so the test runner doesn't wait on it.
			releasePrompt()
			await promptP
		})
	})

	it("emits config_option_update when permission mode changes", async () => {
		const { conn, updates } = createRecordingConnection()
		const fake = new FakeAgentSession("test-session-notify")
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})

		// Create a session (this subscribes to mode changes)
		const { sessionId } = await agent.newSession({
			cwd: "/tmp",
			mcpServers: [],
		})

		// Change the mode using setSessionConfigOption (this emits the notification)
		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "plan",
		})

		// Check that config_option_update was emitted
		const configUpdates = updates.filter((u) => u.update.sessionUpdate === "config_option_update")
		expect(configUpdates).toHaveLength(1)
		expect(configUpdates[0].sessionId).toBe(sessionId)
		// Type assertion needed because SessionUpdate is a union type
		const configUpdate = configUpdates[0].update as {
			sessionUpdate: "config_option_update"
			configOptions: Array<{ id: string; currentValue: string }>
		}
		expect(configUpdate.configOptions[0].id).toBe("permissions-mode")
		expect(configUpdate.configOptions[0].currentValue).toBe("plan")
	})

	it("session-scoped mode is used by permissions extension for tool gating", async () => {
		const fake = new FakeAgentSession("test-session-enforcement")
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})

		// Create a session
		const { sessionId } = await agent.newSession({
			cwd: "/tmp",
			mcpServers: [],
		})

		// Verify initial mode is default
		const initialRes = await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "default",
		})
		expect(initialRes.configOptions[0].currentValue).toBe("default")

		// Switch to plan mode via ACP
		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "plan",
		})

		// Verify the mode was updated
		const controller = getSessionPermissionFlagController(sessionId)
		expect(controller).toBeDefined()
		expect(controller?.getMode()).toEqual({ mode: "plan", source: "runtime", initiatedBy: "user" })

		// Verify mode can be switched back
		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "yolo",
		})
		expect(controller?.getMode()).toEqual({ mode: "yolo", source: "runtime", initiatedBy: "user" })

		// Cleanup
		await agent.unstable_closeSession({ sessionId })
		const afterClose = getSessionPermissionFlagController(sessionId)
		expect(afterClose).toBeUndefined()
	})

	it("mode changes via setSessionConfigOption are visible to permissions extension currentMode", async () => {
		const fake = new FakeAgentSession("test-session-permissions-integration")
		// Ensure clean env state - previous tests may have set this
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})

		// Create a session
		const { sessionId } = await agent.newSession({
			cwd: "/tmp",
			mcpServers: [],
		})

		// Verify the session controller is registered
		const controller = getSessionPermissionFlagController(sessionId)
		expect(controller).toBeDefined()
		expect(controller?.getMode()).toEqual({
			mode: "auto",
			source: "config",
			initiatedBy: "user",
		})

		// Change to plan mode via ACP
		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "plan",
		})

		// Verify the controller reflects the new mode

		expect(controller?.getMode()).toEqual({ mode: "plan", source: "runtime", initiatedBy: "user" })

		await agent.unstable_closeSession({ sessionId })
	})

	it("delivers config_option_update to multiple concurrent sessions independently", async () => {
		const updates1: SessionNotification[] = []
		const updates2: SessionNotification[] = []

		// Create a connection that splits notifications by sessionId
		const conn = {
			notify: async (method: string, params: unknown) => {
				if (method !== methods.client.session.update) return
				const msg = params as SessionNotification
				if (msg.sessionId === "multi-session-1") {
					updates1.push(msg)
				} else if (msg.sessionId === "multi-session-2") {
					updates2.push(msg)
				}
			},
		} as unknown as AgentContext

		let callCount = 0
		const fake1 = new FakeAgentSession("multi-session-1")
		const fake2 = new FakeAgentSession("multi-session-2")

		// One agent with a session factory that returns different sessions
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => {
				callCount++
				return asSession(callCount === 1 ? fake1 : fake2)
			},
		})

		const { sessionId: sid1 } = await agent.newSession({
			cwd: "/tmp",
			mcpServers: [],
		})
		const { sessionId: sid2 } = await agent.newSession({
			cwd: "/tmp",
			mcpServers: [],
		})

		// Verify sessions are under the same agent (same entries map)
		expect(sid1).toBe("multi-session-1")
		expect(sid2).toBe("multi-session-2")

		const filter = (u: SessionNotification) => u.update.sessionUpdate === "config_option_update"

		// Change mode via session 1 — only session 1 is notified
		await agent.setSessionConfigOption({
			sessionId: sid1,
			configId: "permissions-mode",
			value: "yolo",
		})

		// Session 1 should have exactly 1 notification (its own)
		expect(updates1.filter(filter)).toHaveLength(1)
		// Session 2 should have no notification yet
		expect(updates2.filter(filter)).toHaveLength(0)

		// Change mode via session 2 — only session 2 is notified
		await agent.setSessionConfigOption({
			sessionId: sid2,
			configId: "permissions-mode",
			value: "auto",
		})

		// Session 1 should still have only 1 notification
		expect(updates1.filter(filter)).toHaveLength(1)
		// Session 2 should now have exactly 1 notification
		expect(updates2.filter(filter)).toHaveLength(1)
	})
})

describe("ACP mode controller integration with permissions extension", () => {
	// Import permissions extension test utilities
	async function createPermissionsHarness(tools: string[], flags: Record<string, unknown> = {}) {
		const { default: permissionsExtension } = await import("../../extensions/permissions/index.js")
		const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>()
		const commands = new Map<
			string,
			{
				description: string
				handler: (args: string, ctx: unknown) => Promise<void> | void
			}
		>()
		let activeTools: string[] = []

		const pi = {
			on: (event: string, handler: (...args: unknown[]) => unknown) => {
				const list = handlers.get(event) ?? []
				list.push(handler)
				handlers.set(event, list)
			},
			registerCommand: (
				name: string,
				command: {
					description: string
					handler: (args: string, ctx: unknown) => Promise<void> | void
				},
			) => {
				commands.set(name, command)
			},
			getAllTools: () => tools,
			getActiveTools: () => activeTools,
			setActiveTools: (names: string[]) => {
				activeTools = names.filter((n) => tools.includes(n))
			},
			getFlag: (name: string) => flags[name],
			registerFlag: () => {},
			registerTool: () => {},
			sendMessage: () => {},
			appendEntry: () => {},
			events: createMiniEventBus().events,
			getEnvironment: () => ({
				environmentInfo: {
					permittedTools: new Set(tools),
				},
			}),
			setActiveToolIdsByServer: () => {},
		} as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI

		permissionsExtension(pi)

		return {
			async fireSessionStart(ctx: unknown) {
				for (const handler of handlers.get("session_start") ?? []) {
					await handler({}, ctx)
				}
			},
			async fireToolCall(event: { toolName: string; input: unknown }, ctx: unknown) {
				const toolHandlers = handlers.get("tool_call") ?? []
				for (const handler of toolHandlers) {
					const result = await handler(event, ctx)
					if (result) return result
				}
				return undefined
			},
			commands,
		}
	}

	function createMockContext(sessionId: string, cwd: string): ExtensionContext {
		return {
			sessionManager: {
				getSessionId: vi.fn().mockReturnValue(sessionId),
				getSessionFile: () => undefined,
				getEntries: () => [],
			} as unknown as SessionManager,
			cwd,
			mode: "rpc",
			hasUI: true,
			ui: {
				notify: vi.fn(),
				setStatus: vi.fn(),
				onTerminalInput: vi.fn(),
				theme: {
					fg: vi.fn(),
					bg: vi.fn(),
					getFgAnsi: vi.fn(),
				} as unknown as Theme,
			} as unknown as ExtensionUIContext,
			modelRegistry: {
				authStorage: {},
				getApiKeyAndHeaders: vi.fn().mockReturnValue({ ok: true, apiKey: "test" }),
				getAvailable: vi.fn().mockReturnValue([
					{
						id: "kimi",
						name: "kimi",
					},
				]),
				find: vi.fn().mockReturnValue({ id: "kimi", name: "kimi" }),
			} as unknown as ModelRegistry,
		} as unknown as ExtensionContext
	}

	afterEach(() => {
		vi.unstubAllEnvs()
	})

	it("plan mode via ACP blocks write operations through permissions extension", async () => {
		// Clean env state
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const sessionId = "test-plan-mode-session"
		const cwd = "/tmp"

		// Set up permissions extension with write tool
		const harness = await createPermissionsHarness(["write", "read"])

		// Create an ACP session (registers the controller)
		const fake = new FakeAgentSession(sessionId)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})

		await agent.newSession({ cwd, mcpServers: [] })

		// Fire session_start so the permissions extension subscribes to the controller
		const mockCtx = createMockContext(sessionId, cwd)
		await harness.fireSessionStart(mockCtx)

		// Verify controller is registered
		const controller = getSessionPermissionFlagController(sessionId)
		expect(controller).toBeDefined()

		// Switch to plan mode via ACP
		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "plan",
		})

		// Verify controller mode is plan
		expect(controller?.getMode()).toEqual({ mode: "plan", source: "runtime", initiatedBy: "user" })
		const writeToolEvent = {
			toolName: "write",
			input: { path: "/tmp/test.txt", content: "hello" },
		}

		const result = (await harness.fireToolCall(writeToolEvent, mockCtx)) as
			| { block: boolean; reason: string }
			| undefined

		// Should be blocked in plan mode
		expect(result).toBeDefined()
		expect(result?.block).toBe(true)
		expect(result?.reason).toContain("Blocked: the session is in plan mode")

		// Cleanup
		await agent.unstable_closeSession({ sessionId })
	})

	it("yolo mode via ACP allows write operations through permissions extension", async () => {
		// Clean env state
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const sessionId = "test-yolo-mode-session"
		const cwd = "/tmp"

		// Set up permissions extension
		const harness = await createPermissionsHarness(["write", "read", "bash"])

		// Create an ACP session
		const fake = new FakeAgentSession(sessionId)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})

		await agent.newSession({ cwd, mcpServers: [] })

		// Fire session_start so the permissions extension subscribes to the controller
		const mockCtx = createMockContext(sessionId, cwd)
		await harness.fireSessionStart(mockCtx)

		// Switch to yolo mode via ACP
		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "yolo",
		})

		// Verify controller mode is yolo
		const controller = getSessionPermissionFlagController(sessionId)
		expect(controller?.getMode()).toEqual({ mode: "yolo", source: "runtime", initiatedBy: "user" })
		const writeToolEvent = {
			toolName: "write",
			input: { path: "/tmp/test.txt", content: "hello" },
		}

		const result = await harness.fireToolCall(writeToolEvent, mockCtx)

		// Should NOT be blocked in yolo mode
		expect(result).toBeUndefined()

		// Cleanup
		await agent.unstable_closeSession({ sessionId })
	})

	it("regression: yolo mode via ACP blocks blocklisted commands (deny rules beat approval-skip)", async () => {
		// Clean env state
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const sessionId = "test-yolo-deny-session"
		const cwd = "/tmp"

		// User blocklist injected through the session CLI-flag seam
		const harness = await createPermissionsHarness(["write", "read", "bash"], { "deny-tool": "bash(gh *)" })

		const fake = new FakeAgentSession(sessionId)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})

		await agent.newSession({ cwd, mcpServers: [] })

		const mockCtx = createMockContext(sessionId, cwd)
		await harness.fireSessionStart(mockCtx)

		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "yolo",
		})

		const controller = getSessionPermissionFlagController(sessionId)
		expect(controller?.getMode()).toEqual({ mode: "yolo", source: "runtime", initiatedBy: "user" })

		const bashToolEvent = {
			toolName: "bash",
			input: { command: "gh --version" },
		}

		const result = (await harness.fireToolCall(bashToolEvent, mockCtx)) as
			| { block: boolean; reason: string }
			| undefined

		// The user's blocklist wins over YOLO's approval-skip on the ACP surface too
		expect(result).toBeDefined()
		expect(result?.block).toBe(true)
		expect(result?.reason).toBe("Denied by rule bash(gh *) [cli]")

		// Cleanup
		await agent.unstable_closeSession({ sessionId })
	})

	it("setSessionConfigOption emits exactly one config_option_update when permissions extension is active", async () => {
		// Regression test for the double-notification bug:
		// setSessionConfigOption -> controller.setMode fires the ACP notification subscriber.
		// The permissions extension's session_start subscriber also fires changeMode ->
		// setRuntimePermissionMode, which must NOT re-enter controller.setMode (which would
		// fire a second notification). The insideControllerCallback guard prevents this.
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const sessionId = "test-no-double-notify"
		const cwd = "/tmp"

		const harness = await createPermissionsHarness(["write", "read"])

		const { conn, updates } = createRecordingConnection()
		const fake = new FakeAgentSession(sessionId)
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})

		await agent.newSession({ cwd, mcpServers: [] })

		// Fire session_start so the permissions extension subscribes to the controller.
		const mockCtx = createMockContext(sessionId, cwd)
		await harness.fireSessionStart(mockCtx)

		// Drain any notifications emitted during session setup.
		updates.length = 0

		// Change mode — this is the operation that previously emitted two notifications.
		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "plan",
		})

		const configUpdates = updates.filter((u) => u.update.sessionUpdate === "config_option_update")
		expect(configUpdates).toHaveLength(1)
		// biome-ignore lint/suspicious/noExplicitAny: union type requires assertion
		const update = configUpdates[0].update as any
		expect(update.configOptions[0].currentValue).toBe("plan")

		await agent.unstable_closeSession({ sessionId })
	})

	it("leaving plan mode via ACP restores write/edit tools and emits exactly one config update", async () => {
		// Changing permissions-mode through ACP must run the full changeMode transition,
		// including restoring tool visibility and aborting stale permission prompts.
		// The skipNotify flag should prevent duplicate ACP config updates.
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const sessionId = "test-leave-plan-mode"
		const cwd = "/tmp"

		// Set up harness with write and edit tools that would be hidden in plan mode
		const harness = await createPermissionsHarness(["write", "edit", "read", "bash"])

		const { conn, updates } = createRecordingConnection()
		const fake = new FakeAgentSession(sessionId)
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})

		await agent.newSession({ cwd, mcpServers: [] })

		// Fire session_start so the permissions extension subscribes to the controller
		const mockCtx = createMockContext(sessionId, cwd)
		await harness.fireSessionStart(mockCtx)

		// Clear any notifications from setup
		updates.length = 0

		// Start in plan mode via ACP
		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "plan",
		})

		// Verify we're in plan mode - write/edit should be blocked by permissions extension
		const writeBlockedResult = (await harness.fireToolCall(
			{ toolName: "write", input: { path: "/tmp/test.txt", content: "hello" } },
			mockCtx,
		)) as { block: boolean; reason: string }
		expect(writeBlockedResult?.block).toBe(true)
		expect(writeBlockedResult?.reason).toContain("Blocked: the session is in plan mode")

		// Clear notifications from entering plan mode
		updates.length = 0

		// Test leaving plan mode to yolo
		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "yolo",
		})

		// Verify exactly one config_option_update was emitted
		const yoloConfigUpdates = updates.filter((u) => u.update.sessionUpdate === "config_option_update")
		expect(yoloConfigUpdates).toHaveLength(1)
		// biome-ignore lint/suspicious/noExplicitAny: union type requires assertion
		const yoloUpdate = yoloConfigUpdates[0].update as any
		expect(yoloUpdate.configOptions[0].currentValue).toBe("yolo")

		// Verify write operations are now allowed (permissions extension allows them in yolo)
		const writeAllowedResult = await harness.fireToolCall(
			{ toolName: "write", input: { path: "/tmp/test.txt", content: "hello" } },
			mockCtx,
		)
		expect(writeAllowedResult).toBeUndefined() // Not blocked

		// Reset and test leaving plan mode to default
		updates.length = 0

		// Go back to plan mode
		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "plan",
		})
		updates.length = 0 // Clear notifications

		// Verify tools are blocked again in plan mode
		const writeBlockedAgain = (await harness.fireToolCall(
			{ toolName: "write", input: { path: "/tmp/test.txt", content: "hello" } },
			mockCtx,
		)) as { block: boolean; reason: string }
		expect(writeBlockedAgain?.block).toBe(true)

		// Leave plan mode to default
		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "default",
		})

		// Verify exactly one config_option_update was emitted
		const defaultConfigUpdates = updates.filter((u) => u.update.sessionUpdate === "config_option_update")
		expect(defaultConfigUpdates).toHaveLength(1)
		// biome-ignore lint/suspicious/noExplicitAny: union type requires assertion
		const defaultUpdate = defaultConfigUpdates[0].update as any
		expect(defaultUpdate.configOptions[0].currentValue).toBe("default")

		// Verify write operations are now gated behind explicit user approval
		const writeDefaultResult = (await harness.fireToolCall(
			{ toolName: "write", input: { path: "/tmp/test.txt", content: "hello" } },
			mockCtx,
		)) as { block: boolean; reason: string }
		expect(writeDefaultResult.block).toBe(true)
		expect(writeDefaultResult.reason).toContain("Declined by user")

		await agent.unstable_closeSession({ sessionId })
	})
})

describe("session mode controller lifecycle", () => {
	afterEach(() => {
		vi.unstubAllEnvs()
		for (const key of Object.keys(process.env)) {
			if (key.startsWith(`${PERMISSIONS_ENV_KEY}_`)) {
				Reflect.deleteProperty(process.env, key)
			}
		}
		unregisterSessionPermissionFlagController("env-baseline-1")
		unregisterSessionPermissionFlagController("env-default-1")
		unregisterSessionPermissionFlagController("config-default-1")
		unregisterSessionPermissionFlagController("env-beats-config-1")
		unregisterSessionPermissionFlagController("no-leak-1")
		unregisterSessionPermissionFlagController("no-leak-2")
	})

	it("unregisters mode controller on closeSession", async () => {
		const fake = new FakeAgentSession("close-mode-ctrl")
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})

		const { sessionId } = await agent.newSession({
			cwd: "/tmp",
			mcpServers: [],
		})
		expect(getSessionPermissionFlagController(sessionId)).toBeDefined()

		await agent.unstable_closeSession({ sessionId })
		expect(getSessionPermissionFlagController(sessionId)).toBeUndefined()
	})

	it("unregisters mode controllers on shutdown", async () => {
		const fake1 = new FakeAgentSession("shutdown-mode-1")
		const fake2 = new FakeAgentSession("shutdown-mode-2")
		let callCount = 0
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(++callCount === 1 ? fake1 : fake2),
		})

		const r1 = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		const r2 = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		expect(getSessionPermissionFlagController(r1.sessionId)).toBeDefined()
		expect(getSessionPermissionFlagController(r2.sessionId)).toBeDefined()

		await agent.shutdown()
		expect(getSessionPermissionFlagController(r1.sessionId)).toBeUndefined()
		expect(getSessionPermissionFlagController(r2.sessionId)).toBeUndefined()
	})

	it("seeds initial mode from env baseline, not from live env mutations", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "auto")
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("env-baseline-1")),
		})

		// Mutate env after construction (simulates another session writing to env)
		process.env[PERMISSIONS_ENV_KEY] = "yolo"

		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		// Should use the snapshotted baseline (auto), not the live env (yolo)
		expect(res.configOptions?.[0].currentValue).toBe("auto")
	})

	it("defaults to 'auto' mode when KIMCHI_PERMISSIONS env is unset", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("env-unset")),
		})

		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		expect(res.configOptions?.[0].currentValue).toBe("auto")
	})

	it("uses defaultMode from permissions config file when env is not set", async () => {
		// Create a temp directory with a .kimchi/permissions.json
		const tmpDir = mkdtempSync(join(tmpdir(), "acp-mode-config-test-"))
		const kimchiDir = join(tmpDir, ".kimchi")
		mkdirSync(kimchiDir, { recursive: true })
		writeFileSync(join(kimchiDir, "permissions.json"), JSON.stringify({ defaultMode: "plan" }))

		// Project permissions are gated on project trust — trust the temp project.
		setProjectScopeTrusted(tmpDir, true)

		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		try {
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async (params) => asSession(new FakeAgentSession("config-mode", params.cwd)),
			})

			const res = await agent.newSession({ cwd: tmpDir, mcpServers: [] })
			expect(res.configOptions?.[0].currentValue).toBe("plan")
		} finally {
			rmSync(tmpDir, { recursive: true, force: true })
		}
	})

	it("env KIMCHI_PERMISSIONS takes precedence over config defaultMode", async () => {
		// Create a temp directory with a .kimchi/permissions.json
		const tmpDir = mkdtempSync(join(tmpdir(), "acp-mode-env-precedence-test-"))
		const kimchiDir = join(tmpDir, ".kimchi")
		mkdirSync(kimchiDir, { recursive: true })
		writeFileSync(join(kimchiDir, "permissions.json"), JSON.stringify({ defaultMode: "plan" }))

		// Set env to a different mode
		vi.stubEnv(PERMISSIONS_ENV_KEY, "auto")

		try {
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async (params) => asSession(new FakeAgentSession("env-precedence", params.cwd)),
			})

			const res = await agent.newSession({ cwd: tmpDir, mcpServers: [] })
			// Env should take precedence over config
			expect(res.configOptions?.[0].currentValue).toBe("auto")
		} finally {
			rmSync(tmpDir, { recursive: true, force: true })
		}
	})

	it("per-session mode changes do not leak across sessions", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)
		const fake1 = new FakeAgentSession("isolate-1")
		const fake2 = new FakeAgentSession("isolate-2")
		let callCount = 0
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(++callCount === 1 ? fake1 : fake2),
		})

		const r1 = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		const r2 = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		// Both sessions start at the built-in "auto"
		expect(getSessionPermissionFlagController(r1.sessionId)?.getMode()).toEqual({
			mode: "auto",
			source: "config",
			initiatedBy: "user",
		})
		expect(getSessionPermissionFlagController(r2.sessionId)?.getMode()).toEqual({
			mode: "auto",
			source: "config",
			initiatedBy: "user",
		})

		// Change session 1 to yolo
		await agent.setSessionConfigOption({
			sessionId: r1.sessionId,
			configId: "permissions-mode",
			value: "yolo",
		})

		// Session 1 is yolo, session 2 is still auto
		expect(getSessionPermissionFlagController(r1.sessionId)?.getMode()).toEqual({
			mode: "yolo",
			source: "runtime",
			initiatedBy: "user",
		})
		expect(getSessionPermissionFlagController(r2.sessionId)?.getMode()).toEqual({
			mode: "auto",
			source: "config",
			initiatedBy: "user",
		})
	})

	it("closeSession deletes the KIMCHI_PERMISSIONS_<sessionId> env key", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const fake = new FakeAgentSession("close-env-key")
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})

		const { sessionId } = await agent.newSession({
			cwd: "/tmp",
			mcpServers: [],
		})

		// Set a mode so the namespaced env key is definitely written.
		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "yolo",
		})
		const envKey = `${PERMISSIONS_ENV_KEY}_${sessionId}`
		expect(process.env[envKey]).toBe("yolo")

		await agent.unstable_closeSession({ sessionId })

		expect(process.env[envKey]).toBeUndefined()
	})

	it("shutdown deletes KIMCHI_PERMISSIONS_<sessionId> env keys for all sessions", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const fake1 = new FakeAgentSession("shutdown-env-1")
		const fake2 = new FakeAgentSession("shutdown-env-2")
		let callCount = 0
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(++callCount === 1 ? fake1 : fake2),
		})

		const r1 = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		const r2 = await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		// Write a namespaced env key for each session.
		await agent.setSessionConfigOption({
			sessionId: r1.sessionId,
			configId: "permissions-mode",
			value: "plan",
		})
		await agent.setSessionConfigOption({
			sessionId: r2.sessionId,
			configId: "permissions-mode",
			value: "auto",
		})

		const key1 = `${PERMISSIONS_ENV_KEY}_${r1.sessionId}`
		const key2 = `${PERMISSIONS_ENV_KEY}_${r2.sessionId}`
		expect(process.env[key1]).toBe("plan")
		expect(process.env[key2]).toBe("auto")

		await agent.shutdown()

		expect(process.env[key1]).toBeUndefined()
		expect(process.env[key2]).toBeUndefined()
	})
})

describe("ACP newSession CLI permission mode flags", () => {
	it("--yolo flag sets initial permission mode to yolo", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)
		populateCliArgs(["--yolo"])

		const fake = new FakeAgentSession("cli-yolo-1")
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})

		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		expect(res.configOptions?.[0].currentValue).toBe("yolo")

		const controller = getSessionPermissionFlagController(res.sessionId)
		expect(controller?.getMode()).toEqual({ mode: "yolo", source: "flag", initiatedBy: "user" })
	})

	it("CLI flag takes precedence over config defaultMode", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "acp-cli-flag-precedence-"))
		const kimchiDir = join(tmpDir, ".kimchi")
		mkdirSync(kimchiDir, { recursive: true })
		writeFileSync(join(kimchiDir, "permissions.json"), JSON.stringify({ defaultMode: "plan" }))

		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)
		populateCliArgs(["--yolo"])

		try {
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: async (params) => asSession(new FakeAgentSession("cli-precedence-1", params.cwd)),
			})

			const res = await agent.newSession({ cwd: tmpDir, mcpServers: [] })
			// --yolo flag should win over config defaultMode "plan"
			expect(res.configOptions?.[0].currentValue).toBe("yolo")
		} finally {
			rmSync(tmpDir, { recursive: true, force: true })
		}
	})
})

// Helper for the listSessions tests: builds a pi SessionInfo with sensible
// defaults so each test only spells out the fields it cares about.
function makePiSession(overrides: Partial<PiSessionInfo> = {}): PiSessionInfo {
	return {
		path: "/tmp/sessions/x.jsonl",
		id: "id-x",
		cwd: "/tmp/proj",
		name: undefined,
		parentSessionPath: undefined,
		created: new Date("2026-01-01T00:00:00Z"),
		modified: new Date("2026-01-01T00:00:00Z"),
		messageCount: 0,
		firstMessage: "",
		allMessagesText: "",
		...overrides,
	}
}

// Direct coverage for the pi → ACP SessionInfo mapping. Title fallback and
// updatedAt formatting are both load-bearing for Zed's thread-picker UI.
describe("toAcpSessionInfo", () => {
	it("uses the user-defined name when present", () => {
		const out = toAcpSessionInfo(
			makePiSession({
				id: "s1",
				cwd: "/p",
				name: "named",
				firstMessage: "ignored",
			}),
		)
		expect(out).toEqual({
			sessionId: "s1",
			cwd: "/p",
			title: "named",
			updatedAt: "2026-01-01T00:00:00.000Z",
		})
	})

	it("falls back to truncated firstMessage when name is absent", () => {
		const long = "q".repeat(120)
		const out = toAcpSessionInfo(makePiSession({ firstMessage: long }))
		expect(out.title).toBe(`${"q".repeat(80)}…`)
	})

	it("returns null title when both name and firstMessage are empty", () => {
		const out = toAcpSessionInfo(makePiSession({ name: undefined, firstMessage: "" }))
		expect(out.title).toBeNull()
	})

	it("falls back to firstMessage when name is the empty string (not just undefined)", () => {
		// Pi types `name?: string`, but a hand-edited / migrated session info
		// entry can land with name === "". A previous version used `??` which
		// only short-circuits on null/undefined, so the fallback was skipped
		// and the title became null even though firstMessage was populated.
		const out = toAcpSessionInfo(makePiSession({ name: "", firstMessage: "hello world" }))
		expect(out.title).toBe("hello world")
	})

	it("formats updatedAt as ISO 8601 from the modified Date", () => {
		const out = toAcpSessionInfo(makePiSession({ modified: new Date("2026-05-09T12:34:56.789Z") }))
		expect(out.updatedAt).toBe("2026-05-09T12:34:56.789Z")
	})
})

describe("KimchiAcpAgent listSessions", () => {
	function makeAgent(lister: AcpSessionLister): KimchiAcpAgent {
		return new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("unused")),
			sessionLister: lister,
		})
	}

	it("advertises sessionCapabilities.list in initialize", async () => {
		const agent = makeAgent(async () => [])
		const init = await agent.initialize({
			protocolVersion: 1,
			clientCapabilities: {} as never,
		} as never)
		expect(init.agentCapabilities?.sessionCapabilities?.list).toEqual({})
	})

	it("dispatches to SessionManager.list when cwd is provided", async () => {
		let received: { cwd?: string | null } = {}
		const agent = makeAgent(async (params) => {
			received = { cwd: params.cwd }
			return []
		})
		await agent.listSessions({ cwd: "/repo/foo", mcpServers: [] } as never)
		expect(received.cwd).toBe("/repo/foo")
	})

	it("falls back to listAll when cwd is omitted", async () => {
		let cwdSeen: string | null | undefined = "sentinel"
		const agent = makeAgent(async (params) => {
			cwdSeen = params.cwd
			return []
		})
		await agent.listSessions({} as never)
		// Lister receives the original (undefined) cwd; the default lister maps
		// that to listAll(). Tests of the default lister itself live in pi.
		expect(cwdSeen).toBeUndefined()
	})

	it("forwards additionalDirectories to the session lister", async () => {
		let received: ListSessionsRequest | undefined
		const agent = makeAgent(async (params) => {
			received = params
			return []
		})
		await agent.listSessions({
			cwd: "/repo/foo",
			additionalDirectories: ["/repo/bar", "/repo/baz"],
		} as never)
		// SDK 1.9.0 removed additionalDirectories from ListSessionsRequest
		// — assert through a widening cast for the old clients that
		// still send it.
		expect(
			(received as (ListSessionsRequest & { additionalDirectories?: string[] }) | undefined)?.additionalDirectories,
		).toEqual(["/repo/bar", "/repo/baz"])
	})

	it("dedupes sessions returned across multiple roots by id", async () => {
		// Custom lister stand-in for the multi-root default lister: returns the
		// same id from two roots; handler must surface it once.
		const dup = makePiSession({
			id: "shared",
			modified: new Date("2026-04-01T00:00:00Z"),
			name: "shared",
		})
		const uniq = makePiSession({
			id: "uniq",
			modified: new Date("2026-03-01T00:00:00Z"),
			name: "uniq",
		})
		const agent = makeAgent(async () => [dup, uniq, dup])
		const res = await agent.listSessions({ cwd: "/p" } as never)
		expect(res.sessions.map((s) => s.sessionId)).toEqual(["shared", "uniq"])
	})

	it("returns empty array for a directory with no sessions", async () => {
		const agent = makeAgent(async () => [])
		const res = await agent.listSessions({ cwd: "/empty" } as never)
		expect(res.sessions).toEqual([])
	})

	it("returns nextCursor: null to signal end-of-pagination", async () => {
		const agent = makeAgent(async () => [makePiSession({ id: "s" })])
		const res = await agent.listSessions({ cwd: "/p" } as never)
		expect(res.nextCursor).toBeNull()
	})

	it("sorts sessions newest-first by updatedAt", async () => {
		const piSessions: PiSessionInfo[] = [
			makePiSession({
				id: "old",
				modified: new Date("2026-01-01T00:00:00Z"),
				name: "old",
			}),
			makePiSession({
				id: "new",
				modified: new Date("2026-05-09T00:00:00Z"),
				name: "new",
			}),
			makePiSession({
				id: "mid",
				modified: new Date("2026-03-01T00:00:00Z"),
				name: "mid",
			}),
		]
		const agent = makeAgent(async () => piSessions)
		const res = await agent.listSessions({ cwd: "/p" } as never)
		expect(res.sessions.map((s) => s.sessionId)).toEqual(["new", "mid", "old"])
	})

	it("uses truncated firstMessage as title when name is absent", async () => {
		const long = "z".repeat(120)
		const agent = makeAgent(async () => [makePiSession({ id: "s", firstMessage: long, name: undefined })])
		const res = await agent.listSessions({ cwd: "/p" } as never)
		expect(res.sessions[0].title).toBe(`${"z".repeat(80)}…`)
	})

	it("preserves default hiding of parented sessions, including ordinary user forks", async () => {
		const directory = mkdtempSync(join(tmpdir(), "kimchi-acp-session-roles-"))
		try {
			const parentSessionPath = join(directory, "parent.jsonl")
			writeFileSync(parentSessionPath, "")
			const sessionFile = (id: string, marker?: Record<string, unknown>) => {
				const path = join(directory, `${id}.jsonl`)
				writeFileSync(
					path,
					[
						{ type: "session", version: 3, id, cwd: directory, timestamp: "2026-01-01T00:00:00Z" },
						...(marker ? [marker] : []),
					]
						.map((entry) => JSON.stringify(entry))
						.join("\n"),
				)
				return path
			}
			const userSession = makePiSession({ id: "user-session", name: "User session" })
			const userFork = makePiSession({
				id: "user-fork",
				name: "User fork",
				path: sessionFile("user-fork"),
				parentSessionPath,
			})
			const subagentSession = makePiSession({
				id: "subagent-session",
				name: "Subagent session",
				path: sessionFile("subagent-session", {
					type: "custom",
					id: "marker",
					timestamp: "2026-01-01T00:00:00Z",
					customType: SUBAGENT_SESSION_ENTRY,
					data: { type: "Reviewer" },
				}),
				parentSessionPath,
			})
			const agent = makeAgent(async () => [userSession, userFork, subagentSession])
			const res = await agent.listSessions({ cwd: "/p" } as never)
			expect(res.sessions.map((s) => s.sessionId)).toEqual(["user-session"])
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	})
})

// Helpers for replay tests: build the SessionMessageEntry shape that
// SessionManager.getBranch() returns. `userText` / `assistantText` produce the
// minimal valid envelope — id/parentId/timestamp are not consulted by the
// replay walker, so any non-empty placeholder is fine.
function userTextEntry(text: string, id = "u1", parentId: string | null = null): unknown {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-05-09T00:00:00Z",
		message: { role: "user", content: text, timestamp: 0 },
	}
}
function assistantTextEntry(text: string, id = "a1", parentId: string | null = null): unknown {
	return assistantBlocksEntry([{ type: "text", text }], id, parentId)
}

// Variant that builds an assistant entry from arbitrary content blocks (text,
// thinking, toolCall). Used by replay tests to drop in mixed-block fixtures
// without re-spelling the message envelope each time.
function assistantBlocksEntry(content: unknown[], id = "a1", parentId: string | null = null, timestamp = 0): unknown {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-05-09T00:00:01Z",
		message: {
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp,
		},
	}
}

function toolResultEntry(
	toolCallId: string,
	toolName: string,

	text: string,
	isError = false,
	id = `tr-${toolCallId}`,
	parentId: string | null = null,
): unknown {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-05-09T00:00:02Z",
		message: {
			role: "toolResult",
			toolCallId,
			toolName,
			content: [{ type: "text", text }],
			isError,
			timestamp: 0,
		},
	}
}

function testEncodeCwdDir(cwd: string): string {
	return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
}

describe("KimchiAcpAgent loadSession", () => {
	/** An isolated agent dir configured like the real harness: a fake provider
	 * catalog plus its default selection. */
	function makeRestartAgentDir(prefix: string): { agentDir: string; cwd: string } {
		const agentDir = mkdtempSync(join(tmpdir(), prefix))
		const cwd = join(agentDir, "work")
		mkdirSync(cwd)
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					fake: {
						api: "openai-completions",
						apiKey: "fake",
						baseUrl: "http://127.0.0.1:1/v1",
						models: [{ id: "fake-model", name: "Fake Model", input: ["text"], contextWindow: 64_000, maxTokens: 1024 }],
					},
				},
			}),
		)
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-model" }),
		)
		return { agentDir, cwd }
	}

	/** A minimal persisted log a restart-rate test loads: session header, one
	 * user prompt, one assistant reply carrying its own persisted stop reason
	 * (the settle fact the derivation reads), optionally pre-rated. Returns
	 * the session file path. */
	function writeRestartRateLog(
		agentDir: string,
		cwd: string,
		sessionId: string,
		opts?: { stopReason?: string; rated?: boolean },
	): string {
		const sessionDir = join(agentDir, "sessions", testEncodeCwdDir(cwd))
		mkdirSync(sessionDir, { recursive: true })
		const sessionFile = join(sessionDir, `2026-05-09T00-00-00.000Z_${sessionId}.jsonl`)
		const lines: object[] = [
			{ type: "session", version: 3, id: sessionId, timestamp: "2026-05-09T00:00:00Z", cwd },
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-05-09T00:00:01Z",
				message: { role: "user", content: "do work", timestamp: 0 },
			},
			{
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp: "2026-05-09T00:00:02Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "done" }],
					api: "openai-completions",
					provider: "fake",
					model: "fake-model",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: opts?.stopReason ?? "stop",
					timestamp: 0,
				},
			},
		]
		if (opts?.rated) {
			lines.push({
				type: "custom",
				id: "m3",
				parentId: "m2",
				timestamp: "2026-05-09T00:00:03Z",
				customType: "feedback-summary",
				data: { sentiment: "positive", reason: "already recorded" },
			})
		}
		writeFileSync(sessionFile, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`)
		return sessionFile
	}
	function makeAgent(loader: AcpSessionLoader, opts?: { conn?: AgentContext }): KimchiAcpAgent {
		return new KimchiAcpAgent(opts?.conn ?? makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("unused")),
			sessionLoader: loader,
		})
	}

	it("allows loadSession to attach while a turn is in progress (client takeover)", async () => {
		// The bridge guarantees the previous client is gone before a new
		// client's frames reach stdin (takeover closes the old WS, and the
		// child has a single stdin pipe). A load arriving mid-turn can
		// therefore only mean reconnect-after-disconnect — attach instead of
		// rejecting; replay history and let the in-flight turn's subsequent
		// updates flow to the new client via the bridge's active connection.
		const live = new FakeAgentSession("live-turn")
		live.branch = [userTextEntry("earlier", "u1", null)]
		live.promptImpl = () => new Promise<void>(() => {}) // turn never settles
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(live),
			sessionLoader: async () => asSession(new FakeAgentSession("unused")),
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		// Start a turn that never unwinds (mirrors the post-disconnect wedge).
		void agent.prompt({
			sessionId: "live-turn",
			prompt: [{ type: "text", text: "go" }],
		})
		// entry.turn is assigned after an await (skill-command parse) inside
		// prompt() — give it a macrotask so the turn is firmly in progress.
		await new Promise((r) => setTimeout(r, 0))

		// Previously this rejected with "has a turn in progress; cancel it first".
		const res = await agent.loadSession({
			sessionId: "live-turn",
			cwd: "/tmp",
			mcpServers: [],
			_meta: { [ACP_REATTACH_MID_TURN_META_KEY]: true },
		})

		expect(res.configOptions?.find((opt) => opt.id === "model")?.currentValue).toBe("test/test-model")
		// History was replayed for the attaching client.
		const replayUpdates = replayOnly(updates)
		expect(replayUpdates.some((u) => u.update.sessionUpdate === "user_message_chunk")).toBe(true)
	})

	it("still rejects mid-turn loadSession without the reattach opt-in flag", async () => {
		// The strict ACP guard stays the default: clients that don't declare
		// a takeover get the original error and may cancel the turn first.
		const live = new FakeAgentSession("guarded-turn")
		live.promptImpl = () => new Promise<void>(() => {}) // turn never settles
		const { conn } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(live),
			sessionLoader: async () => asSession(new FakeAgentSession("unused")),
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		void agent.prompt({
			sessionId: "guarded-turn",
			prompt: [{ type: "text", text: "go" }],
		})
		await new Promise((r) => setTimeout(r, 0))

		await expect(agent.loadSession({ sessionId: "guarded-turn", cwd: "/tmp", mcpServers: [] })).rejects.toThrow(
			"has a turn in progress; cancel it first",
		)
	})

	it("advertises loadSession capability in initialize", async () => {
		const agent = makeAgent(async () => asSession(new FakeAgentSession("unused")))
		const init = await agent.initialize({
			protocolVersion: 1,
			clientCapabilities: {} as never,
		} as never)
		expect(init.agentCapabilities?.loadSession).toBe(true)
		expect(init.agentCapabilities?.sessionCapabilities?.close).toEqual({})
		expect(init.agentCapabilities?.sessionCapabilities?.resume).toEqual({})
	})

	it("accepts loadSession with non-empty mcpServers (invokes loader)", async () => {
		const loaderCalls = { count: 0 }
		let receivedServers: LoadSessionRequest["mcpServers"] | undefined
		const loader: AcpSessionLoader = async (params) => {
			loaderCalls.count++
			receivedServers = params.mcpServers
			return asSession(new FakeAgentSession("s1"))
		}
		const agent = makeAgent(loader)
		const mcpServers: LoadSessionRequest["mcpServers"] = [{ name: "x", command: "x", args: [], env: [] }]
		await agent.loadSession({
			sessionId: "s1",
			cwd: "/tmp",
			mcpServers,
		})
		expect(loaderCalls.count).toBe(1)
		expect(receivedServers).toEqual(mcpServers)
	})

	it("replays and returns an already loaded session without reopening it", async () => {
		const loaderCalls = { count: 0 }
		const live = new FakeAgentSession("live-1")
		live.branch = [userTextEntry("already here", "u1", null)]
		const factory: AcpSessionFactory = async () => asSession(live)
		const loader: AcpSessionLoader = async () => {
			loaderCalls.count++
			return asSession(new FakeAgentSession("unused"))
		}
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
			sessionLoader: loader,
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		const res = await agent.loadSession({
			sessionId: "live-1",
			cwd: "/tmp",
			mcpServers: [],
		})

		expect(res.configOptions?.find((opt) => opt.id === "model")?.currentValue).toBe("test/test-model")
		expect(loaderCalls.count).toBe(0)

		const replayUpdates = replayOnly(updates)
		// loadSession replay sends user_message_chunk
		expect(replayUpdates).toHaveLength(1)
		expect(replayUpdates[0].update).toMatchObject({
			sessionUpdate: "user_message_chunk",
			content: { type: "text", text: "already here" },
		})
	})

	// A load owns the registration until it publishes, so a close arriving
	// mid-load used to find nothing in `sessions`, answer {}, and leave the
	// load to publish a live session the client had already closed (#2199).
	it("closes the session an in-flight load publishes when session/close arrives mid-load", async () => {
		const loaded = new FakeAgentSession("closed-mid-load")
		let releaseLoader!: () => void
		const loaderReleased = new Promise<void>((resolve) => {
			releaseLoader = resolve
		})
		const agent = makeAgent(async () => {
			await loaderReleased
			return asSession(loaded)
		})

		const load = agent.loadSession({ sessionId: "closed-mid-load", cwd: "/tmp", mcpServers: [] })
		await delay(0)
		let closeSettled = false
		const close = agent.unstable_closeSession({ sessionId: "closed-mid-load" }).finally(() => {
			closeSettled = true
		})
		await delay(0)
		// No success response for a session that is about to go live.
		expect(closeSettled).toBe(false)

		releaseLoader()
		await expect(load).resolves.toMatchObject({ configOptions: expect.any(Array) })
		await expect(close).resolves.toEqual({})

		expect(loaded.disposed).toBe(true)
		await expect(
			agent.prompt({ sessionId: "closed-mid-load", prompt: [{ type: "text", text: "hello" }] }),
		).rejects.toThrow("unknown sessionId closed-mid-load")
	})

	// The identical load would otherwise coalesce with the load the close
	// undoes and report success for a closed session; the resume never coalesces.
	it.each(["load", "resume"] as const)("keeps a %s requested after a mid-load session/close open", async (later) => {
		const sessions: FakeAgentSession[] = []
		let releaseLoader!: () => void
		const loaderReleased = new Promise<void>((resolve) => {
			releaseLoader = resolve
		})
		const agent = makeAgent(async () => {
			const fake = new FakeAgentSession("reopened-mid-load")
			sessions.push(fake)
			await loaderReleased
			return asSession(fake)
		})
		const params = { sessionId: "reopened-mid-load", cwd: "/tmp", mcpServers: [] }
		const load = agent.loadSession(params)
		await delay(0)
		const close = agent.unstable_closeSession({ sessionId: "reopened-mid-load" })
		await delay(0)
		const reopened = later === "resume" ? agent.resumeSession(params) : agent.loadSession(params)
		await delay(0)
		releaseLoader()
		await load
		await expect(close).resolves.toEqual({})
		await reopened

		expect(sessions.map((session) => session.disposed)).toEqual([true, false])
		await expect(
			agent.prompt({ sessionId: "reopened-mid-load", prompt: [{ type: "text", text: "hello" }] }),
		).resolves.toEqual({ stopReason: "end_turn" })
	})

	it("still answers session/close when the in-flight load fails", async () => {
		let failLoader!: (reason: Error) => void
		const loaderFailed = new Promise<AgentSession>((_resolve, reject) => {
			failLoader = reject
		})
		const agent = makeAgent(() => loaderFailed)

		const load = agent.loadSession({ sessionId: "failed-mid-load", cwd: "/tmp", mcpServers: [] })
		await delay(0)
		const close = agent.unstable_closeSession({ sessionId: "failed-mid-load" })
		await delay(0)
		failLoader(new Error("session file is unreadable"))

		await expect(load).rejects.toThrow("session file is unreadable")
		await expect(close).resolves.toEqual({})
	})

	describe("resumeSession", () => {
		it("attaches to an already loaded session without replaying history", async () => {
			// session/resume differs from session/load precisely in the replay:
			// the client keeps its own transcript, so the agent must NOT
			// re-emit history before the response (spec: resume carries no replay).
			const live = new FakeAgentSession("resume-live")
			live.branch = [userTextEntry("already here", "u1", null)]
			const factory: AcpSessionFactory = async () => asSession(live)
			const loaderCalls = { count: 0 }
			const loader: AcpSessionLoader = async () => {
				loaderCalls.count++
				return asSession(new FakeAgentSession("unused"))
			}
			const { conn, updates } = createRecordingConnection()
			const agent = new KimchiAcpAgent(conn, {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: factory,
				sessionLoader: loader,
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			const before = updates.length

			const res = await agent.resumeSession({
				sessionId: "resume-live",
				cwd: "/tmp",
				mcpServers: [],
			})

			expect(res.configOptions).toBeDefined()
			expect(res.configOptions?.find((opt) => opt.id === "model")?.currentValue).toBe("test/test-model")
			expect(loaderCalls.count).toBe(0)

			const resumeReplay = replayOnly(updates.slice(before)).filter(
				(u) => u.update.sessionUpdate === "user_message_chunk" || u.update.sessionUpdate === "agent_message_chunk",
			)
			expect(resumeReplay).toHaveLength(0)
		})

		it("loads a cold session through the loader without replaying history, defaulting mcpServers", async () => {
			let receivedServers: LoadSessionRequest["mcpServers"] | undefined
			const cold = new FakeAgentSession("resume-cold")
			cold.branch = [userTextEntry("old mission", "u1", null)]
			const loader: AcpSessionLoader = async (params) => {
				receivedServers = params.mcpServers
				return asSession(cold)
			}
			const { conn, updates } = createRecordingConnection()
			const agent = new KimchiAcpAgent(conn, {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionLoader: loader,
			})

			// mcpServers is optional on ResumeSessionRequest (unlike
			// LoadSessionRequest) — the handler normalizes it to [].
			const res = await agent.resumeSession({
				sessionId: "resume-cold",
				cwd: "/tmp",
			})

			expect(receivedServers).toEqual([])
			expect(res.configOptions).toBeDefined()
			expect(res.configOptions?.find((opt) => opt.id === "model")?.currentValue).toBe("test/test-model")

			const replay = replayOnly(updates).filter((u) => u.update.sessionUpdate === "user_message_chunk")
			expect(replay).toHaveLength(0)
		})

		it("shares the mid-turn attach guard with loadSession", async () => {
			const live = new FakeAgentSession("resume-turn")
			live.promptImpl = () => new Promise<void>(() => {}) // turn never settles
			const factory: AcpSessionFactory = async () => asSession(live)
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: "/tmp/fake-agent-dir",
				sessionFactory: factory,
			})
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })
			void agent.prompt({
				sessionId: "resume-turn",
				prompt: [{ type: "text", text: "go" }],
			})
			await new Promise((r) => setTimeout(r, 0))

			await expect(agent.resumeSession({ sessionId: "resume-turn", cwd: "/tmp" })).rejects.toThrow(
				"has a turn in progress; cancel it first",
			)
		})
	})

	it("allows loadSession to attach while a turn is in progress (client takeover)", async () => {
		// Reconnect-after-disconnect attaches mid-turn: replay history and let
		// the in-flight turn keep streaming to the new client.
		const live = new FakeAgentSession("live-turn")
		live.branch = [userTextEntry("earlier", "u1", null)]
		live.promptImpl = () => new Promise<void>(() => {}) // turn never settles
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(live),
			sessionLoader: async () => asSession(new FakeAgentSession("unused")),
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		// Start a turn that never unwinds (mirrors the post-disconnect wedge).
		void agent.prompt({
			sessionId: "live-turn",
			prompt: [{ type: "text", text: "go" }],
		})
		// entry.turn is assigned after an await (skill-command parse) inside
		// prompt() — give it a macrotask so the turn is firmly in progress.
		await new Promise((r) => setTimeout(r, 0))

		// Previously this rejected with "has a turn in progress; cancel it first".
		const res = await agent.loadSession({
			sessionId: "live-turn",
			cwd: "/tmp",
			mcpServers: [],
			_meta: { [ACP_REATTACH_MID_TURN_META_KEY]: true },
		})

		expect(res.configOptions?.find((opt) => opt.id === "model")?.currentValue).toBe("test/test-model")
		// History was replayed for the attaching client.
		const replayUpdates = replayOnly(updates)
		expect(replayUpdates.some((u) => u.update.sessionUpdate === "user_message_chunk")).toBe(true)
	})

	it("still rejects mid-turn loadSession without the reattach opt-in flag", async () => {
		// The strict ACP guard stays the default: clients that don't declare
		// a takeover get the original error and may cancel the turn first.
		const live = new FakeAgentSession("guarded-turn")
		live.promptImpl = () => new Promise<void>(() => {}) // turn never settles
		const { conn } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(live),
			sessionLoader: async () => asSession(new FakeAgentSession("unused")),
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		void agent.prompt({
			sessionId: "guarded-turn",
			prompt: [{ type: "text", text: "go" }],
		})
		await new Promise((r) => setTimeout(r, 0))

		await expect(agent.loadSession({ sessionId: "guarded-turn", cwd: "/tmp", mcpServers: [] })).rejects.toThrow(
			"has a turn in progress; cancel it first",
		)
	})

	it("returns configOptions in loadSession response", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "kimchi-acp-load-config-"))
		try {
			const fake = new FakeAgentSession("test-load-session-config")
			const sessionFactory: AcpSessionFactory = async () => asSession(fake)
			const lister: AcpSessionLister = async () => [
				makePiSession({
					id: "test-load-session-config",
					cwd: tmpDir,
					path: join(tmpDir, "test-load-session-config.jsonl"),
				}),
			]
			const loader: AcpSessionLoader = async () => {
				return asSession(fake)
			}
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir: tmpDir,
				sessionFactory,
				sessionLister: lister,
				sessionLoader: loader,
			})

			// Create the session first
			await agent.newSession({ cwd: tmpDir, mcpServers: [] })

			// Close it
			await agent.unstable_closeSession({
				sessionId: "test-load-session-config",
			})

			// Load it back
			const res = await agent.loadSession({
				sessionId: "test-load-session-config",
				cwd: tmpDir,
				mcpServers: [],
			})

			expect(res.configOptions).toBeDefined()
			expect(res.configOptions).toHaveLength(2)
			expect(res.configOptions?.[0].id).toBe("permissions-mode")
			expect(res.configOptions?.[1].id).toBe("model")
		} finally {
			rmSync(tmpDir, { recursive: true, force: true })
		}
	})

	it("coalesces concurrent loadSession requests for the same sessionId", async () => {
		const fake = new FakeAgentSession("coalesce-1")
		let loaderCalls = 0
		let markLoaderStarted!: () => void
		let releaseLoader!: () => void
		const loaderStarted = new Promise<void>((resolve) => {
			markLoaderStarted = resolve
		})
		const release = new Promise<void>((resolve) => {
			releaseLoader = resolve
		})
		const loader: AcpSessionLoader = async () => {
			loaderCalls++
			markLoaderStarted()
			await release
			return asSession(fake)
		}
		const agent = makeAgent(loader)
		const first = agent.loadSession({
			sessionId: "coalesce-1",
			cwd: "/tmp",
			mcpServers: [],
		})
		await loaderStarted
		const second = agent.loadSession({
			sessionId: "coalesce-1",
			cwd: "/tmp",
			mcpServers: [],
		})
		releaseLoader()

		await expect(Promise.all([first, second])).resolves.toHaveLength(2)
		expect(loaderCalls).toBe(1)
	})

	it("serializes concurrent loadSession and resumeSession without conflating replay decisions", async () => {
		// Load replays history; the following resume attaches without replaying it.
		const fake = new FakeAgentSession("mutual-1")
		fake.branch = [userTextEntry("historic", "u1", null)]
		let loaderCalls = 0
		const loader: AcpSessionLoader = async () => {
			loaderCalls++
			return asSession(fake)
		}
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(loader, { conn })
		const params = { sessionId: "mutual-1", cwd: "/tmp", mcpServers: [] }
		const [loaded, resumed] = await Promise.all([agent.loadSession(params), agent.resumeSession(params)])
		expect(loaded.configOptions).toBeDefined()
		expect(resumed.configOptions).toBeDefined()
		expect(loaderCalls).toBe(1)
		expect(updates.filter(({ update }) => update.sessionUpdate === "user_message_chunk")).toHaveLength(1)
	})

	it("propagates loader errors (e.g. missing file → invalidParams)", async () => {
		const agent = makeAgent(async () => {
			throw Object.assign(new Error("session not found"), { code: -32602 })
		})
		await expect(agent.loadSession({ sessionId: "missing", cwd: "/tmp", mcpServers: [] })).rejects.toThrow(
			/session not found/,
		)
	})

	it("recreates an unpersisted empty session after restart without writing a session file", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-empty-load-"))
		const cwd = join(agentDir, "work")
		mkdirSync(cwd)
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					fake: {
						api: "openai-completions",
						apiKey: "fake",
						baseUrl: "http://127.0.0.1:1/v1",
						models: [
							{
								id: "fake-model",
								name: "Fake Model",
								input: ["text"],
								contextWindow: 64_000,
								maxTokens: 1024,
							},
						],
					},
				},
			}),
		)
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-model" }),
		)
		const sessionId = "01a06ca3-276b-7af3-b210-05d649cdb3a0"
		const sessionDir = join(agentDir, "sessions", testEncodeCwdDir(cwd))

		try {
			for (let restart = 0; restart < 2; restart++) {
				const agent = new KimchiAcpAgent(makeConn(), { extensionFactories: [], agentDir })
				await agent.loadSession({ sessionId, cwd, mcpServers: [] })
				expect(readdirSync(sessionDir).filter((file) => file.endsWith(".jsonl"))).toEqual([])
				await agent.unstable_closeSession({ sessionId })
			}
		} finally {
			rmSync(agentDir, { recursive: true, force: true })
		}
	})

	it("a loaded session's settled-unrated tail arms the rating window — the restart flow rates end-to-end", async () => {
		const { agentDir, cwd } = makeRestartAgentDir("kimchi-acp-restart-rate-")
		try {
			const sessionId = "01a06ca3-276b-7af3-b210-05d649cdb3a0"
			const sessionFile = writeRestartRateLog(agentDir, cwd, sessionId)

			// A fresh process: the session is not live in it, only its log.
			const agent = new KimchiAcpAgent(makeConn(), { extensionFactories: [feedbackExtension], agentDir })
			await agent.loadSession({ sessionId, cwd, mcpServers: [] })

			const result = await agent.extMethod(AVAILABLE_EXT_METHODS.feedback, {
				sessionId,
				action: "rate_response",
				sentiment: "positive",
				reason: "Solved my task",
			})
			expect(result).toEqual({ status: "recorded" })

			// The rating landed in the SAME log the session was loaded from.
			const persisted = readFileSync(sessionFile, "utf-8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { type: string; customType?: string; data?: unknown })
			const summary = persisted.find((entry) => entry.type === "custom" && entry.customType === "feedback-summary")
			expect(summary?.data).toEqual({ sentiment: "positive", reason: "Solved my task" })

			// One rating per settled response — byte-identical rejection.
			await expect(
				agent.extMethod(AVAILABLE_EXT_METHODS.feedback, {
					sessionId,
					action: "rate_response",
					sentiment: "negative",
				}),
			).rejects.toMatchObject({ code: -32600, message: "Invalid request: no settled response to rate" })
		} finally {
			rmSync(agentDir, { recursive: true, force: true })
		}
	})

	it("a loaded log with an aborted tail leaves nothing to rate — byte-identical rejection", async () => {
		const { agentDir, cwd } = makeRestartAgentDir("kimchi-acp-restart-aborted-")
		try {
			const sessionId = "01a06ca3-276b-7af3-b210-05d649cdb3a0"

			writeRestartRateLog(agentDir, cwd, sessionId, { stopReason: "aborted" })

			const agent = new KimchiAcpAgent(makeConn(), { extensionFactories: [feedbackExtension], agentDir })
			await agent.loadSession({ sessionId, cwd, mcpServers: [] })

			await expect(
				agent.extMethod(AVAILABLE_EXT_METHODS.feedback, {
					sessionId,
					action: "rate_response",
					sentiment: "positive",
				}),
			).rejects.toMatchObject({ code: -32600, message: "Invalid request: no settled response to rate" })
		} finally {
			rmSync(agentDir, { recursive: true, force: true })
		}
	})

	it("a loaded log whose reply is already rated leaves nothing to rate — byte-identical rejection", async () => {
		const { agentDir, cwd } = makeRestartAgentDir("kimchi-acp-restart-rated-")
		try {
			const sessionId = "01a06ca3-276b-7af3-b210-05d649cdb3a0"
			const sessionFile = writeRestartRateLog(agentDir, cwd, sessionId, { rated: true })

			const agent = new KimchiAcpAgent(makeConn(), { extensionFactories: [feedbackExtension], agentDir })
			await agent.loadSession({ sessionId, cwd, mcpServers: [] })

			await expect(
				agent.extMethod(AVAILABLE_EXT_METHODS.feedback, {
					sessionId,
					action: "rate_response",
					sentiment: "negative",
				}),
			).rejects.toMatchObject({ code: -32600, message: "Invalid request: no settled response to rate" })

			// Nothing new was recorded: the pre-seeded rating is the only one.
			const summaries = readFileSync(sessionFile, "utf-8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { customType?: string; data?: { reason?: string } })
				.filter((entry) => entry.customType === "feedback-summary")
			expect(summaries).toHaveLength(1)
			expect(summaries[0]?.data?.reason).toBe("already recorded")
		} finally {
			rmSync(agentDir, { recursive: true, force: true })
		}
	})

	it("rejects an invalid missing session id instead of recreating it", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-invalid-load-"))
		try {
			const agent = new KimchiAcpAgent(makeConn(), { extensionFactories: [], agentDir })
			await expect(agent.loadSession({ sessionId: "../escape", cwd: agentDir, mcpServers: [] })).rejects.toMatchObject({
				code: -32602,
			})
		} finally {
			rmSync(agentDir, { recursive: true, force: true })
		}
	})

	it("rejects default-loaded sessions whose header cwd disagrees before opening", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kimchi-acp-load-"))
		try {
			const sessionId = "cwd-mismatch"
			const requestedCwd = "/tmp/requested"
			const sessionDir = join(agentDir, "sessions", testEncodeCwdDir(requestedCwd))
			mkdirSync(sessionDir, { recursive: true })
			writeFileSync(
				join(sessionDir, `2026-05-09T00-00-00.000Z_${sessionId}.jsonl`),
				`${JSON.stringify({
					type: "session",
					version: 3,
					id: sessionId,
					timestamp: "2026-05-09T00:00:00Z",
					cwd: "/tmp/other",
				})}\n`,
			)
			const agent = new KimchiAcpAgent(makeConn(), {
				extensionFactories: [],
				agentDir,
				sessionFactory: async () => asSession(new FakeAgentSession("unused")),
			})

			await expect(agent.loadSession({ sessionId, cwd: requestedCwd, mcpServers: [] })).rejects.toThrow(
				/session cwd \/tmp\/other does not match requested cwd \/tmp\/requested/,
			)
		} finally {
			rmSync(agentDir, { recursive: true, force: true })
		}
	})

	it("disposes the session if subscribe throws during loadSession", async () => {
		const leaky = new FakeAgentSession("leak-1")
		leaky.subscribe = () => {
			throw new Error("subscribe boom")
		}
		const agent = makeAgent(async () => asSession(leaky))
		await expect(agent.loadSession({ sessionId: "leak-1", cwd: "/tmp", mcpServers: [] })).rejects.toThrow(
			/subscribe boom/,
		)
		expect(leaky.disposed).toBe(true)
	})

	it("unwinds registration and disposes the session if replay throws", async () => {
		// Pin the atomic-ownership invariant: a throw during replay must remove
		// the session from the registry AND dispose it, otherwise the id stays
		// "live" while loadSession rejects — blocking re-load with invalidRequest.
		const fake = new FakeAgentSession("replay-boom")
		fake.sessionManager = {
			...fake.sessionManager,
			getBranch: () => {
				throw new Error("branch read failed")
			},
		}
		const agent = makeAgent(async () => asSession(fake))
		await expect(
			agent.loadSession({
				sessionId: "replay-boom",
				cwd: "/tmp",
				mcpServers: [],
			}),
		).rejects.toThrow(/branch read failed/)
		expect(fake.disposed).toBe(true)
		// Re-load must not see the failed session as already-live.
		fake.sessionManager = { ...fake.sessionManager, getBranch: () => [] }
		fake.disposed = false
		await expect(
			agent.loadSession({
				sessionId: "replay-boom",
				cwd: "/tmp",
				mcpServers: [],
			}),
		).resolves.toBeDefined()
	})

	it("replays user/assistant text turns as session/update notifications before the response resolves", async () => {
		const fake = new FakeAgentSession("loaded-1")
		fake.model = { provider: "test", id: "test-model", name: "Test Model" }
		fake.modelRegistry = {
			...fake.modelRegistry,
			getAvailable: () => [{ provider: "test", id: "test-model", name: "Test Model" }],
		}
		fake.branch = [
			userTextEntry("hello", "u1", null),
			assistantTextEntry("hi there", "a1", "u1"),
			userTextEntry("how are you?", "u2", "a1"),
			assistantTextEntry("doing well", "a2", "u2"),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), { conn })

		// Capture the order: replay notifications must land BEFORE the response
		// resolves so Zed sees a coherent transcript on the load promise.
		const updatesAtResolve: (typeof updates)[number][] = []
		const res = await agent.loadSession({
			sessionId: "loaded-1",
			cwd: "/tmp",
			mcpServers: [],
		})
		// Snapshot updates seen at this point (ie. before any further awaits).
		// Drop the incidental available_commands_update so we can assert on
		// transcript shape without coupling to the command palette.
		updatesAtResolve.push(...replayOnly(updates))

		expect(updatesAtResolve).toHaveLength(4)
		expect(updatesAtResolve[0].update).toMatchObject({
			sessionUpdate: "user_message_chunk",
			content: { type: "text", text: "hello" },
		})
		expect(updatesAtResolve[1].update).toMatchObject({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "hi there" },
		})
		expect(updatesAtResolve[2].update).toMatchObject({
			sessionUpdate: "user_message_chunk",
			content: { type: "text", text: "how are you?" },
		})
		expect(updatesAtResolve[3].update).toMatchObject({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "doing well" },
		})
		expect(res.configOptions?.find((opt) => opt.id === "model")?.currentValue).toBe("test/test-model")
	})

	// Replay walker: text + thinking + tool calls all surface as their own
	// session/update notifications; non-message entries (compaction,
	// branch_summary, model_change, custom) emit nothing. The block of tests
	// below exercises one fixture per kind plus a combined fixture.

	it("rejects a load whose session-header id disagrees with the requested sessionId", async () => {
		// Defensive: pi reads sessionId from the JSONL header, not the file
		// name. A corrupt / hand-edited session whose header drifted from the
		// filename would otherwise land in `sessions` under a different key
		// than the client knows, and subsequent prompts would 404 even though
		// the file is held open.
		const fake = new FakeAgentSession("header-id")
		const loader: AcpSessionLoader = async () => asSession(fake)
		const agent = makeAgent(loader)
		await expect(
			agent.loadSession({
				sessionId: "requested-id",

				cwd: "/tmp",
				mcpServers: [],
			}),
		).rejects.toMatchObject({
			code: -32602,
		})
		expect(fake.disposed).toBe(true)
		// Orphan teardown must emit session_shutdown BEFORE dispose so
		// extension state keyed on it (the token vault) is evicted.
		expect(fake.lifecycleEvents).toEqual(["session_shutdown", "disposed"])
	})

	it("a corrupt duplicate of a LIVE session's file leaves the live session's registrations intact", async () => {
		// failure-004 trigger: loading a hand-edited copy of a RUNNING
		// session's file — its header claims the live session's id while the
		// request asks for a different one. The attach fails (mismatch), but
		// its catch must unwind ONLY what THIS attach registered: the live
		// session's prompter / mode controller / vault must survive. Without
		// the identity guards the catch would evict them by key.
		const conn = makeConn()
		const live = new FakeAgentSession("session-alive")
		const liveAgent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(live),
		})
		await liveAgent.newSession({ cwd: "/tmp", mcpServers: [] })
		expect(getAcpPrompter("session-alive")).toBeDefined()
		// Note: same header id as the LIVE session, different requested id.
		const dup = new FakeAgentSession("session-alive")
		const loadAgent = makeAgent(async () => asSession(dup), { conn })
		await expect(
			loadAgent.loadSession({
				sessionId: "session-other",
				cwd: "/tmp",
				mcpServers: [],
			}),
		).rejects.toMatchObject({ code: -32602 })
		// The orphan itself still got the full emit→dispose teardown...
		expect(dup.lifecycleEvents).toEqual(["session_shutdown", "disposed"])
		// ...but nothing registered by the LIVE session was touched.
		expect(getAcpPrompter("session-alive")).toBeDefined()
		expect(getSessionPermissionFlagController("session-alive")).toBeDefined()
		await liveAgent.closeSession({ sessionId: "session-alive" })
		expect(getAcpPrompter("session-alive")).toBeUndefined()
		expect(getSessionPermissionFlagController("session-alive")).toBeUndefined()
	})

	it("preserves a registered session's bindings when another attach follows", async () => {
		// Ordered load/resume operations never compete to replace an already
		// registered root. The second operation must not create a loser session.
		const conn = makeConn()
		const winner = new FakeAgentSession("session-raced")
		const competing = new FakeAgentSession("session-raced")
		competing.bindExtensionsImpl = async () => {
			throw new Error("unexpected competing bind")
		}
		let loaderCalls = 0
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("unused-x")),
			sessionLoader: async () => {
				loaderCalls += 1
				return asSession(loaderCalls === 1 ? winner : competing)
			},
		})
		const load = agent.loadSession({ sessionId: "session-raced", cwd: "/tmp", mcpServers: [] })
		const attach = agent.resumeSession({ sessionId: "session-raced", cwd: "/tmp", mcpServers: [] })
		await Promise.all([load, attach])
		expect(loaderCalls).toBe(1)
		expect(getAcpPrompter("session-raced")).toBeDefined()
		expect(getSessionPermissionFlagController("session-raced")).toBeDefined()
		await expect(agent.loadSession({ sessionId: "session-raced", cwd: "/tmp", mcpServers: [] })).resolves.toMatchObject(
			{},
		)
	})

	it("coalesces contiguous text blocks within an assistant message into one chunk", async () => {
		// Replay contract: emit the full message as a single chunk. Adjacent
		// text blocks (rare but legal) must merge into one agent_message_chunk;
		// structural blocks (thinking / toolCall) flush the buffer so ordering
		// stays faithful.
		const fake = new FakeAgentSession("loaded-coalesce")
		fake.branch = [
			userTextEntry("go", "u1", null),
			assistantBlocksEntry(
				[
					{ type: "text", text: "first " },
					{ type: "text", text: "second" },
					{ type: "thinking", thinking: "pondering" },
					{ type: "text", text: "third" },
				],
				"a1",
				"u1",
			),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), { conn })
		await agent.loadSession({
			sessionId: "loaded-coalesce",
			cwd: "/tmp",
			mcpServers: [],
		})
		const replay = replayOnly(updates)
		expect(replay.map((u) => u.update.sessionUpdate)).toEqual([
			"user_message_chunk",
			"agent_message_chunk",
			"agent_thought_chunk",
			"agent_message_chunk",
		])
		expect((replay[1].update as { content: { text: string } }).content.text).toBe("first second")
		expect((replay[3].update as { content: { text: string } }).content.text).toBe("third")
	})

	it("routes ANSI-dimmed replay text to thought chunks and strips remaining ANSI", async () => {
		// hide-thinking-aware models (DeepSeek, QwQ) persist text with ANSI dim escapes around inner <think> content. The
		// live TUI renders them as reasoning; ACP's text content type is
		// plaintext, so replay must preserve that semantic split explicitly.
		const dimmed = "before \x1b[2minner\x1b[22m after"
		const fake = new FakeAgentSession("loaded-ansi")
		fake.branch = [
			userTextEntry("go", "u1", null),
			assistantBlocksEntry(
				[
					{ type: "text", text: dimmed },
					{ type: "thinking", thinking: "raw \x1b[2mthought\x1b[22m" },
				],
				"a1",
				"u1",
			),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), { conn })
		await agent.loadSession({
			sessionId: "loaded-ansi",
			cwd: "/tmp",
			mcpServers: [],
		})
		const messageTexts = updates
			.filter((u) => u.update.sessionUpdate === "agent_message_chunk")
			.map((u) => (u.update as { content: { text: string } }).content.text)
		const thoughtTexts = updates
			.filter((u) => u.update.sessionUpdate === "agent_thought_chunk")
			.map((u) => (u.update as { content: { text: string } }).content.text)
		expect(messageTexts).toEqual(["before ", " after"])
		expect(thoughtTexts).toEqual(["inner", "raw thought"])
		expect(updates.find((u) => u.update.sessionUpdate === "agent_thought_chunk")?.update._meta).toEqual({
			"kimchi.dev": {
				modelId: "anthropic/claude",
				requestedModelId: "anthropic/claude",
			},
		})
	})

	it("treats a concurrent session/cancel during replay as a no-op (no turn active)", async () => {
		const fake = new FakeAgentSession("loaded-cancel")
		fake.branch = [userTextEntry("hi", "u1", null)]
		const agent = makeAgent(async () => asSession(fake))
		await agent.loadSession({
			sessionId: "loaded-cancel",
			cwd: "/tmp",
			mcpServers: [],
		})
		// No turn was created during loadSession, so cancel must not throw and
		// must not invoke abort with side effects beyond the no-op session.abort.
		await expect(agent.cancel({ sessionId: "loaded-cancel" })).resolves.toBeUndefined()
	})

	it("rejects loaded sessions with no model", async () => {
		const fake = new FakeAgentSession("loaded-no-model")
		fake.model = undefined
		fake.branch = []
		const agent = makeAgent(async () => asSession(fake))
		await expect(
			agent.loadSession({
				sessionId: "loaded-no-model",
				cwd: "/tmp",
				mcpServers: [],
			}),
		).rejects.toMatchObject({ code: -32000 })
		expect(fake.disposed).toBe(true)
	})

	it("registers the loaded session so a follow-up prompt is accepted", async () => {
		const fake = new FakeAgentSession("loaded-prompt")
		fake.branch = [userTextEntry("prior", "u1", null)]
		const agent = makeAgent(async () => asSession(fake))
		await agent.loadSession({
			sessionId: "loaded-prompt",
			cwd: "/tmp",
			mcpServers: [],
		})
		// Drive a turn through the loaded session — short-circuit path is fine,
		// we just need to confirm prompt() doesn't reject with "unknown
		// sessionId" (which would mean the load registration failed).
		fake.promptImpl = async () => {}
		const res = await agent.prompt({
			sessionId: "loaded-prompt",
			prompt: [{ type: "text", text: "follow up" }],
		})
		expect(res.stopReason).toBe("end_turn")
	})

	// Per ToolKind: replayed tool calls should produce the same shape as live
	// turns — an initial tool_call carrying the kind/title/locations, followed

	// by a single terminal tool_call_update that pins status + content. This
	// matrix locks in describeToolCall coverage on the replay path so a future
	// kind addition doesn't silently bypass replay.
	const toolKindMatrix: Array<{
		name: string
		toolName: string
		args: Record<string, unknown>
		result: { text: string; isError?: boolean }
		expect: {
			kind: string
			title: string
			status: string
			locations: Array<{ path: string }>
		}
	}> = [
		{
			name: "bash → execute",
			toolName: "bash",
			args: { command: "ls -la" },
			result: { text: "ok" },
			expect: {
				kind: "execute",
				title: "ls -la",
				status: "completed",
				locations: [],
			},
		},
		{
			name: "read → read with location",
			toolName: "read",
			args: { file_path: "/tmp/a.ts" },
			result: { text: "contents" },
			expect: {
				kind: "read",
				title: "/tmp/a.ts",
				status: "completed",
				locations: [{ path: "/tmp/a.ts" }],
			},
		},
		{
			name: "edit → edit with location",
			toolName: "edit",
			args: { file_path: "/tmp/b.ts" },
			result: { text: "edited" },
			expect: {
				kind: "edit",
				title: "/tmp/b.ts",
				status: "completed",
				locations: [{ path: "/tmp/b.ts" }],
			},
		},
		{
			name: "grep → search",
			toolName: "grep",
			args: { pattern: "foo" },
			result: { text: "match" },
			expect: {
				kind: "search",
				title: "foo",
				status: "completed",
				locations: [],
			},
		},
		{
			name: "ls → read",
			toolName: "ls",
			args: { path: "/tmp" },
			result: { text: "listing" },
			expect: {
				kind: "read",
				title: "/tmp",
				status: "completed",
				locations: [{ path: "/tmp" }],
			},
		},
		{
			name: "find → search",
			toolName: "find",
			args: { pattern: "*.ts" },
			result: { text: "found" },
			expect: {
				kind: "search",
				title: "*.ts",
				status: "completed",
				locations: [],
			},
		},
		{
			name: "web_fetch → fetch",
			toolName: "web_fetch",
			args: { url: "https://example.com" },
			result: { text: "html" },
			expect: {
				kind: "fetch",
				title: "https://example.com",
				status: "completed",
				locations: [],
			},
		},
		{
			name: "Agent → think",
			toolName: "Agent",
			args: { prompt: "go" },
			result: { text: "done" },
			expect: {
				kind: "think",
				title: "Agent",
				status: "completed",
				locations: [],
			},
		},
		{
			name: "unknown tool → other",
			toolName: "mcp__foo__bar",
			args: { arg: 1 },
			result: { text: "ok" },
			expect: {
				kind: "other",
				title: "mcp__foo__bar",
				status: "completed",
				locations: [],
			},
		},
	]
	for (const c of toolKindMatrix) {
		it(`replays tool call (${c.name}) as tool_call + terminal tool_call_update`, async () => {
			const fake = new FakeAgentSession(`loaded-tool-${c.toolName}`)
			fake.branch = [
				userTextEntry("go", "u1", null),
				assistantBlocksEntry(
					[
						{
							type: "toolCall",
							id: "tc-1",
							name: c.toolName,
							arguments: c.args,
						},
					],
					"a1",
					"u1",
				),
				toolResultEntry("tc-1", c.toolName, c.result.text, c.result.isError ?? false, "tr1", "a1"),
			]
			const { conn, updates } = createRecordingConnection()
			const agent = makeAgent(async () => asSession(fake), { conn })
			await agent.loadSession({
				sessionId: fake.sessionId,
				cwd: "/tmp",
				mcpServers: [],
			})
			const seq = replayOnly(updates).map((u) => u.update.sessionUpdate)
			expect(seq).toEqual(["user_message_chunk", "tool_call", "tool_call_update"])

			const replay = replayOnly(updates)
			const toolCall = replay[1].update as Record<string, unknown>
			expect(toolCall).toMatchObject({
				sessionUpdate: "tool_call",
				toolCallId: `kt.${c.toolName}.0`,
				kind: c.expect.kind,
				title: c.expect.title,
				status: c.expect.status,
				locations: c.expect.locations,
				rawInput: c.args,
			})
			const update = replay[2].update as Record<string, unknown>
			expect(update).toMatchObject({
				sessionUpdate: "tool_call_update",
				toolCallId: `kt.${c.toolName}.0`,
				status: c.expect.status,
			})
			const content = (update as { content: Array<{ content: { text: string } }> }).content
			expect(content[0].content.text).toBe(c.result.text)
		})
	}

	it("replays a denied/failed tool call with status failed and the persisted error content", async () => {
		const fake = new FakeAgentSession("loaded-tool-fail")
		fake.branch = [
			userTextEntry("go", "u1", null),
			assistantBlocksEntry(
				[
					{
						type: "toolCall",
						id: "tc-deny",
						name: "bash",
						arguments: { command: "rm -rf /" },
					},
				],
				"a1",
				"u1",
			),
			toolResultEntry("tc-deny", "bash", "permission denied", true, "tr1", "a1"),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), { conn })
		await agent.loadSession({
			sessionId: "loaded-tool-fail",
			cwd: "/tmp",
			mcpServers: [],
		})

		const replay = replayOnly(updates)
		const toolCall = replay[1].update as { status?: string }
		const update = replay[2].update as {
			status?: string
			content: Array<{ content: { text: string } }>
		}
		expect(toolCall.status).toBe("failed")
		expect(update.status).toBe("failed")
		expect(update.content[0].content.text).toBe("permission denied")
	})

	it("replays an interrupted tool call (no persisted result) as failed with empty content", async () => {
		// Session was killed mid tool execution; the tool result never landed in
		// the JSONL. "failed" is the only honest terminal status we can synthesize
		// — leaving it in_progress would hang the client's spinner forever.
		const fake = new FakeAgentSession("loaded-tool-orphan")
		fake.branch = [
			userTextEntry("go", "u1", null),
			assistantBlocksEntry(
				[
					{
						type: "toolCall",
						id: "tc-orphan",
						name: "bash",
						arguments: { command: "sleep 100" },
					},
				],
				"a1",
				"u1",
			),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), { conn })
		await agent.loadSession({
			sessionId: "loaded-tool-orphan",
			cwd: "/tmp",
			mcpServers: [],
		})
		expect(replayOnly(updates).map((u) => u.update.sessionUpdate)).toEqual([
			"user_message_chunk",
			"tool_call",
			"tool_call_update",
		])
		const replay = replayOnly(updates)
		const toolCall = replay[1].update as { status?: string }
		const update = replay[2].update as { status?: string; content: unknown[] }
		expect(toolCall.status).toBe("failed")
		expect(update.status).toBe("failed")
		expect(update.content).toEqual([])
	})

	it("replays thinking blocks as agent_thought_chunk with raw text (no ANSI)", async () => {
		const fake = new FakeAgentSession("loaded-thinking")
		fake.branch = [
			userTextEntry("go", "u1", null),
			assistantBlocksEntry([{ type: "thinking", thinking: "considering options" }], "a1", "u1"),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), { conn })
		await agent.loadSession({
			sessionId: "loaded-thinking",
			cwd: "/tmp",
			mcpServers: [],
		})
		const thought = updates.find((u) => u.update.sessionUpdate === "agent_thought_chunk")
		expect(thought).toBeDefined()
		const content = (thought?.update as { content: { type: string; text: string } }).content
		expect(content.text).toBe("considering options")
		// No ANSI escape codes — filterThinkingForDisplay returns dimmed text
		// for live TUI rendering, but ACP clients can't render escapes. Replay
		// uses the helper as a yes/no predicate and emits the raw thinking.
		expect(content.text.includes("\x1b[")).toBe(false)
	})

	it("skips redacted thinking blocks", async () => {
		// Redacted thinking has only an opaque encrypted payload (in
		// thinkingSignature) for multi-turn provider continuity — no plaintext
		// to surface to the user.
		const fake = new FakeAgentSession("loaded-thinking-redacted")
		fake.branch = [
			userTextEntry("go", "u1", null),
			assistantBlocksEntry(
				[
					{
						type: "thinking",
						thinking: "ignored",
						redacted: true,
						thinkingSignature: "opaque",
					},
				],
				"a1",
				"u1",
			),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), { conn })
		await agent.loadSession({
			sessionId: "loaded-thinking-redacted",
			cwd: "/tmp",
			mcpServers: [],
		})
		expect(updates.find((u) => u.update.sessionUpdate === "agent_thought_chunk")).toBeUndefined()
	})

	it("emits zero notifications for compaction / branch_summary / model_change / custom entries", async () => {
		// Non-message entries are LLM-context artifacts (or, for model_change,
		// already conveyed via the load response's models field). Surfacing
		// them as session updates would make Zed's transcript UI churn through
		// historical state changes the user never saw the first time around.
		const fake = new FakeAgentSession("loaded-skip-only")
		fake.branch = [
			{
				type: "model_change",
				id: "mc1",
				parentId: null,
				timestamp: "x",
				provider: "p",
				modelId: "m",
			},
			{
				type: "compaction",
				id: "c1",
				parentId: "mc1",
				timestamp: "x",
				summary: "snip",
				firstKeptEntryId: "u1",
				tokensBefore: 0,
			},
			{
				type: "branch_summary",
				id: "bs1",
				parentId: "c1",
				timestamp: "x",
				summary: "branch",
			},
			{
				type: "custom",
				id: "cu1",
				parentId: "bs1",
				timestamp: "x",
				payload: { whatever: true },
			},
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), { conn })
		await agent.loadSession({
			sessionId: "loaded-skip-only",
			cwd: "/tmp",
			mcpServers: [],
		})
		await flushDeferredCommands()

		// The only update expected here is a no-op surface commands update
		expect(updates).toHaveLength(1)
		expect(updates[0].update.sessionUpdate).toEqual("available_commands_update")
	})

	it("replays a mixed transcript end-to-end (text, thinking, tool, skipped entries, follow-up text)", async () => {
		const fake = new FakeAgentSession("loaded-mixed")
		fake.branch = [
			userTextEntry("question", "u1", null),
			assistantBlocksEntry(
				[
					{ type: "text", text: "let me check" },
					{ type: "thinking", thinking: "weighing options" },
					{
						type: "toolCall",
						id: "tc-1",
						name: "bash",
						arguments: { command: "ls" },
					},
				],
				"a1",
				"u1",
			),
			toolResultEntry("tc-1", "bash", "file1\nfile2", false, "tr1", "a1"),
			// Skipped entries scattered through the branch must not break the walker.
			{
				type: "model_change",
				id: "mc1",
				parentId: "tr1",
				timestamp: "x",
				provider: "p",
				modelId: "m",
			},
			{
				type: "compaction",
				id: "c1",
				parentId: "mc1",
				timestamp: "x",
				summary: "snip",
				firstKeptEntryId: "u1",
				tokensBefore: 0,
			},
			assistantTextEntry("here is what I found", "a2", "c1"),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = makeAgent(async () => asSession(fake), { conn })
		await agent.loadSession({
			sessionId: "loaded-mixed",

			cwd: "/tmp",
			mcpServers: [],
		})
		// Flush the deferred palette broadcast: post-response, it lands after
		// the replayed transcript.
		await flushDeferredCommands()

		// Order is significant: tool_call must precede tool_call_update, and
		// the post-skipped-entries assistant text must land last.
		expect(updates.map((u) => u.update.sessionUpdate)).toEqual([
			"user_message_chunk",
			"agent_message_chunk",
			"agent_thought_chunk",
			"tool_call",
			"tool_call_update",
			"agent_message_chunk",
			"available_commands_update",
		])
	})

	it("does not deliver synthetic agent_* events to session subscribers during replay", async () => {
		// Acceptance criterion from the plan: extensions registered on a loaded
		// session must not see the historical turns as if they were live —
		// otherwise telemetry/loop-guard/etc. would double-count. Replay sends
		// notifications straight to conn.sessionUpdate, never via emit().
		const fake = new FakeAgentSession("loaded-no-events")
		fake.branch = [
			userTextEntry("hi", "u1", null),
			assistantBlocksEntry(
				[
					{ type: "text", text: "hello" },
					{ type: "thinking", thinking: "thinking" },
					{
						type: "toolCall",
						id: "tc-1",
						name: "bash",
						arguments: { command: "ls" },
					},
				],
				"a1",
				"u1",
			),
			toolResultEntry("tc-1", "bash", "out", false, "tr1", "a1"),
		]
		// Pre-subscribe a counter BEFORE loadSession so it sits alongside the
		// agent's own subscriber; if replay went through the event emitter we'd
		// see agent_start / message_update / tool_execution_* / agent_end here.
		let extensionEventCount = 0
		fake.subscribe(() => {
			extensionEventCount++
		})
		const agent = makeAgent(async () => asSession(fake))
		await agent.loadSession({
			sessionId: "loaded-no-events",
			cwd: "/tmp",
			mcpServers: [],
		})
		expect(extensionEventCount).toBe(0)
	})

	it("replays a 200-turn session well within a generous bound (regression guard)", async () => {
		// Regression guard against quadratic walker behavior. The fake skips
		// disk I/O and JSON-RPC framing — what's actually under test is that
		// the walker stays O(N). Bound is loose (3s) because shared CI runners
		// are noisy; a real regression would blow past it by orders of
		// magnitude.
		const fake = new FakeAgentSession("loaded-perf")
		const branch: unknown[] = []
		for (let i = 0; i < 200; i++) {
			branch.push(userTextEntry(`q${i}`, `u${i}`, i === 0 ? null : `a${i - 1}`))
			branch.push(
				assistantBlocksEntry(
					[
						{ type: "text", text: `a${i}` },
						{
							type: "toolCall",
							id: `tc-${i}`,
							name: "bash",
							arguments: { command: `echo ${i}` },
						},
					],
					`a${i}`,
					`u${i}`,
				),
			)
			branch.push(toolResultEntry(`tc-${i}`, "bash", `out${i}`, false, `tr-${i}`, `a${i}`))
		}
		fake.branch = branch
		const agent = makeAgent(async () => asSession(fake))
		const start = Date.now()
		await agent.loadSession({
			sessionId: "loaded-perf",
			cwd: "/tmp",
			mcpServers: [],
		})
		const elapsed = Date.now() - start
		expect(elapsed).toBeLessThan(3000)
	})
})

describe("KimchiAcpAgent permission mode session-log persistence", () => {
	function makeAgent(loader: AcpSessionLoader): KimchiAcpAgent {
		return new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("unused")),
			sessionLoader: loader,
		})
	}

	function makePermissionModeEntry(mode: string): {
		type: "custom"
		customType: string
		data: { mode: string; source: string; initiatedBy: string }
	} {
		return {
			type: "custom",
			customType: PERMISSION_MODE_SESSION_ENTRY_TYPE,
			data: { mode, source: "runtime", initiatedBy: "user" },
		}
	}

	it("loadSession restores the last persisted permission mode", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const fake = new FakeAgentSession("loaded-plan-mode")
		fake.branch = [makePermissionModeEntry("plan")]

		const agent = makeAgent(async () => asSession(fake))
		const res = await agent.loadSession({
			sessionId: "loaded-plan-mode",
			cwd: "/tmp",
			mcpServers: [],
		})

		expect(res.configOptions?.[0].currentValue).toBe("plan")
		expect(getSessionPermissionFlagController("loaded-plan-mode")?.getMode()).toEqual({
			mode: "plan",
			source: "runtime",
			initiatedBy: "user",
		})
	})

	it("loads a managed session with its saved yolo mode", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const sessionId = "managed-yolo-mode"
		const fake = new FakeAgentSession(sessionId, "/tmp")
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
			sessionLoader: async () => asSession(fake),
		})

		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "yolo",
		})
		await agent.unstable_closeSession({ sessionId })

		const res = await agent.loadSession({ sessionId, cwd: "/tmp", mcpServers: [] })

		expect(res.configOptions?.find((option) => option.id === "permissions-mode")?.currentValue).toBe("yolo")
		expect(getSessionPermissionFlagController(sessionId)?.getMode()).toEqual({
			mode: "yolo",
			source: "runtime",
			initiatedBy: "user",
		})
		expect(fake.branch).toEqual([makePermissionModeEntry("yolo")])
		expect(JSON.stringify(updates)).not.toContain("foreign session")
	})

	it("env var beats persisted mode when loading a session", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "yolo")

		const fake = new FakeAgentSession("loaded-auto-mode")
		fake.branch = [makePermissionModeEntry("auto")]

		const agent = makeAgent(async () => asSession(fake))
		const res = await agent.loadSession({
			sessionId: "loaded-auto-mode",
			cwd: "/tmp",
			mcpServers: [],
		})

		expect(res.configOptions?.[0].currentValue).toBe("yolo")
	})

	it("setSessionConfigOption persists the mode to the session log", async () => {
		const fake = new FakeAgentSession("persist-mode", "/tmp")
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})

		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		await agent.setSessionConfigOption({
			sessionId: "persist-mode",
			configId: "permissions-mode",
			value: "plan",
		})

		const modeEntries = (fake.branch as Array<{ type: string; customType: string; data: { mode: string } }>).filter(
			(e) => e.type === "custom" && e.customType === PERMISSION_MODE_SESSION_ENTRY_TYPE,
		)
		// Only the user-driven plan change is persisted; newSession does not log
		// the resolved initial mode.
		expect(modeEntries).toHaveLength(1)
		expect(modeEntries.at(-1)?.data.mode).toBe("plan")
	})

	it("setSessionConfigOption does not write duplicate permission_mode entries", async () => {
		const fake = new FakeAgentSession("persist-mode-dup", "/tmp")
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})

		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		await agent.setSessionConfigOption({
			sessionId: "persist-mode-dup",
			configId: "permissions-mode",
			value: "plan",
		})
		await agent.setSessionConfigOption({
			sessionId: "persist-mode-dup",

			configId: "permissions-mode",
			value: "plan",
		})

		const modeEntries = (fake.branch as Array<{ type: string; customType: string; data: { mode: string } }>).filter(
			(e) => e.type === "custom" && e.customType === PERMISSION_MODE_SESSION_ENTRY_TYPE,
		)
		// Only the user-driven plan change is persisted; the duplicate plan call
		// must not add another entry.
		expect(modeEntries).toHaveLength(1)
	})

	it("newSession does not persist the resolved initial mode to the session log", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const fake = new FakeAgentSession("new-session-persist", "/tmp")
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})

		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		const modeEntries = (fake.branch as Array<{ type: string; customType: string; data: { mode: string } }>).filter(
			(e) => e.type === "custom" && e.customType === PERMISSION_MODE_SESSION_ENTRY_TYPE,
		)
		expect(modeEntries).toHaveLength(0)
	})

	it("loadSession does not persist the resolved initial mode when no prior entry exists", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const fake = new FakeAgentSession("load-session-persist", "/tmp")
		fake.branch = []
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession("unused")),
			sessionLoader: async () => asSession(fake),
		})

		await agent.loadSession({ sessionId: "load-session-persist", cwd: "/tmp", mcpServers: [] })

		const modeEntries = (fake.branch as Array<{ type: string; customType: string; data: { mode: string } }>).filter(
			(e) => e.type === "custom" && e.customType === PERMISSION_MODE_SESSION_ENTRY_TYPE,
		)
		expect(modeEntries).toHaveLength(0)
	})

	it("subagent inherits the parent session mode via the per-session env key", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const parentSessionId = "parent-acp-session"
		const childSessionId = "child-acp-session"
		process.env[PARENT_SESSION_ID_ENV_KEY] = parentSessionId
		process.env[getPermissionModeEnvKey(parentSessionId)] = "plan"

		const fake = new FakeAgentSession(childSessionId, "/tmp")
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})

		try {
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			expect(getSessionPermissionFlagController(childSessionId)?.getMode()).toEqual({
				mode: "plan",
				source: "runtime",
				initiatedBy: "user",
			})
		} finally {
			Reflect.deleteProperty(process.env, PARENT_SESSION_ID_ENV_KEY)
			Reflect.deleteProperty(process.env, getPermissionModeEnvKey(parentSessionId))
		}
	})

	it("parent per-session env key takes precedence over child session log", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const parentSessionId = "parent-acp-session-2"
		const childSessionId = "child-acp-session-2"
		process.env[PARENT_SESSION_ID_ENV_KEY] = parentSessionId
		process.env[getPermissionModeEnvKey(parentSessionId)] = "yolo"

		const fake = new FakeAgentSession(childSessionId, "/tmp")
		fake.branch = [makePermissionModeEntry("plan")]
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})

		try {
			await agent.newSession({ cwd: "/tmp", mcpServers: [] })

			expect(getSessionPermissionFlagController(childSessionId)?.getMode()).toEqual({
				mode: "yolo",
				source: "runtime",
				initiatedBy: "user",
			})
		} finally {
			Reflect.deleteProperty(process.env, PARENT_SESSION_ID_ENV_KEY)
			Reflect.deleteProperty(process.env, getPermissionModeEnvKey(parentSessionId))
		}
	})

	it("changing mode in one session does not affect another session", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new FakeAgentSession(`multi-session-${Date.now()}-${Math.random()}`)),
		})

		const session1 = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		const session2 = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		const session2InitialValue = session2.configOptions?.[0].currentValue

		const res1 = await agent.setSessionConfigOption({
			sessionId: session1.sessionId,
			configId: "permissions-mode",
			value: "plan",
		})

		expect(res1.configOptions?.[0].currentValue).toBe("plan")
		// The built-in default; a client-set mode is never saved for new sessions.
		expect(session2InitialValue).toBe("auto")
		expect(getSessionPermissionFlagController(session2.sessionId)?.getMode().mode).toBe("auto")
	})

	it("close and reload a session restores the last persisted mode", async () => {
		vi.stubEnv(PERMISSIONS_ENV_KEY, "")
		Reflect.deleteProperty(process.env, PERMISSIONS_ENV_KEY)

		const sessionId = "close-reload-mode"
		const fake = new FakeAgentSession(sessionId, "/tmp")
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
			sessionLoader: async () => asSession(fake),
		})

		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		await agent.setSessionConfigOption({
			sessionId,
			configId: "permissions-mode",
			value: "plan",
		})
		await agent.unstable_closeSession({ sessionId })

		const loaded = await agent.loadSession({ sessionId, cwd: "/tmp", mcpServers: [] })
		expect(loaded.configOptions?.[0].currentValue).toBe("plan")
		expect(getSessionPermissionFlagController(sessionId)?.getMode()).toEqual({
			mode: "plan",
			source: "runtime",
			initiatedBy: "user",
		})
	})
})

// Ordering regression test: permission flag controller must be registered
// BEFORE bindAcpExtensions is called. This ensures that when upstream
// bindExtensions() emits session_start, the permissions extension already
// has access to the shared controller and doesn't create a duplicate one.
describe("KimchiAcpAgent permission flag controller registration ordering", () => {
	it("registers permission flag controller before bindAcpExtensions in newSession", async () => {
		const ordering: string[] = []
		const fake = new FakeAgentSession("session-ordering-test")

		fake.bindExtensionsImpl = async () => {
			// At this point, the permission controller should already be registered
			const controller = getSessionPermissionFlagController("session-ordering-test")
			ordering.push(controller ? "controller-present" : "controller-missing")
			ordering.push("bindAcpExtensions-called")
		}

		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})

		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		// The controller should be present when bindAcpExtensions is called
		expect(ordering).toEqual(["controller-present", "bindAcpExtensions-called"])
		// And should still be registered after newSession completes
		expect(getSessionPermissionFlagController("session-ordering-test")).toBeDefined()

		await agent.shutdown()
	})

	it("registers permission flag controller before bindAcpExtensions in loadSessionFresh", async () => {
		const ordering: string[] = []
		const fake = new FakeAgentSession("load-session-ordering")
		// Add a minimal branch for replay
		fake.branch = [
			{
				type: "message",
				message: { role: "user", content: "test" },
				timestamp: Date.now(),
			},
		]

		fake.bindExtensionsImpl = async () => {
			const controller = getSessionPermissionFlagController("load-session-ordering")
			ordering.push(controller ? "controller-present" : "controller-missing")
			ordering.push("bindAcpExtensions-called")
		}

		let loaderCallCount = 0
		const loader: AcpSessionLoader = async () => {
			loaderCallCount++
			return asSession(fake)
		}

		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionLoader: loader,
		})

		await agent.loadSession({
			sessionId: "load-session-ordering",
			cwd: "/tmp",
			mcpServers: [],
		})

		expect(loaderCallCount).toBe(1)
		expect(ordering).toEqual(["controller-present", "bindAcpExtensions-called"])
		expect(getSessionPermissionFlagController("load-session-ordering")).toBeDefined()

		await agent.shutdown()
	})

	it("unregisters permission flag controller when bindAcpExtensions throws in newSession", async () => {
		const fake = new FakeAgentSession("session-bind-failure")
		// Verify controller is registered during the call (before bind fails)
		let controllerDuringBind: ReturnType<typeof getSessionPermissionFlagController>
		fake.bindExtensionsImpl = async () => {
			controllerDuringBind = getSessionPermissionFlagController("session-bind-failure")
			throw new Error("bindExtensions failed")
		}

		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})

		await expect(agent.newSession({ cwd: "/tmp", mcpServers: [] })).rejects.toThrow(/bindExtensions failed/)

		// Controller should have been present during bind
		expect(controllerDuringBind).toBeDefined()
		// But should be unregistered after the catch block runs
		expect(getSessionPermissionFlagController("session-bind-failure")).toBeUndefined()
		expect(fake.disposed).toBe(true)
	})

	it("unregisters permission flag controller when bindAcpExtensions throws in loadSession", async () => {
		const fake = new FakeAgentSession("load-bind-failure")
		fake.branch = [
			{
				type: "message",
				message: { role: "user", content: "test" },
				timestamp: Date.now(),
			},
		]
		fake.bindExtensionsImpl = async () => {
			throw new Error("bindExtensions failed in load")
		}

		const loader: AcpSessionLoader = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionLoader: loader,
		})

		await expect(
			agent.loadSession({
				sessionId: "load-bind-failure",
				cwd: "/tmp",
				mcpServers: [],
			}),
		).rejects.toThrow(/bindExtensions failed in load/)

		expect(getSessionPermissionFlagController("load-bind-failure")).toBeUndefined()
		expect(fake.disposed).toBe(true)
	})

	it("provides a working controller that can get and set mode during bindAcpExtensions", async () => {
		const fake = new FakeAgentSession("session-controller-functional")
		let capturedMode: { mode: string; source: string } | undefined

		fake.bindExtensionsImpl = async () => {
			const controller = getSessionPermissionFlagController("session-controller-functional")
			if (controller) {
				// Verify the controller works - get initial mode
				capturedMode = controller.getMode()
				// Set a new mode
				controller.setMode({ mode: "plan", initiatedBy: "user", source: "runtime" })
			}
		}

		const factory: AcpSessionFactory = async () => asSession(fake)
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: factory,
		})

		await agent.newSession({ cwd: "/tmp", mcpServers: [] })

		// The controller should be present and functional during bindExtensions
		expect(capturedMode).toBeDefined()
		expect(capturedMode?.mode).toBeDefined()
		expect(capturedMode?.source).toBeDefined()

		// After setMode in bindExtensions, the controller should have the new mode "plan"
		const finalController = getSessionPermissionFlagController("session-controller-functional")
		expect(finalController?.getMode()).toEqual({
			mode: "plan",
			source: "runtime",
			initiatedBy: "user",
		})

		await agent.shutdown()
	})
})

describe("KimchiAcpAgent session event handlers", () => {
	let fake: FakeAgentSession
	let agent: KimchiAcpAgent
	let sessionId: string
	let updates: SessionNotification[]

	beforeEach(async () => {
		fake = new FakeAgentSession("session-title")
		const { conn, updates: recorded } = createRecordingConnection()
		updates = recorded
		agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		sessionId = res.sessionId
		await flushDeferredCommands()
		updates.length = 0 // clear the deferred available_commands_update from newSession
	})

	describe("session_info_changed event", () => {
		it("emits session_info_update when session_info_changed fires with a name", () => {
			fake.emit({ type: "session_info_changed", name: "Fix the login bug" })

			const titleUpdates = updates.filter((u) => u.update.sessionUpdate === "session_info_update")
			expect(titleUpdates).toHaveLength(1)
			expect(titleUpdates[0]).toMatchObject({
				sessionId,
				update: {
					sessionUpdate: "session_info_update",
					title: "Fix the login bug",
				},
			})
		})

		it("does not emit session_info_update when name is undefined", () => {
			fake.emit({ type: "session_info_changed", name: undefined })

			const titleUpdates = updates.filter((u) => u.update.sessionUpdate === "session_info_update")
			expect(titleUpdates).toHaveLength(0)
		})

		it("emits the latest name when session_info_changed fires multiple times", () => {
			fake.emit({ type: "session_info_changed", name: "Draft title" })
			fake.emit({ type: "session_info_changed", name: "Final title" })

			const titleUpdates = updates.filter((u) => u.update.sessionUpdate === "session_info_update")
			expect(titleUpdates).toHaveLength(2)
			expect((titleUpdates[0].update as { title?: string }).title).toBe("Draft title")
			expect((titleUpdates[1].update as { title?: string }).title).toBe("Final title")
		})
	})
})

describe("userMessageText", () => {
	it("returns string content unchanged for user messages", () => {
		expect(userMessageText("hello world")).toBe("hello world")
	})
	it("joins text blocks and skips images for user messages", () => {
		expect(
			userMessageText([
				{ type: "text", text: "hi " },
				{ type: "image", data: "x", mimeType: "image/png" },
				{ type: "text", text: "there" },
			]),
		).toBe("hi there")
	})
	it("returns empty string for null / non-array user content", () => {
		expect(userMessageText(null)).toBe("")
		expect(userMessageText(42)).toBe("")
	})
})

describe("resolveAcpAppendSystemPrompt", () => {
	const noOptions = {}

	it("returns undefined when neither CLI flag nor ACP meta is present (backward compat)", () => {
		expect(resolveAcpAppendSystemPrompt({}, noOptions)).toBeUndefined()
		expect(resolveAcpAppendSystemPrompt({ _meta: {} }, noOptions)).toBeUndefined()
		expect(resolveAcpAppendSystemPrompt({ _meta: { "kimchi.dev": {} } }, noOptions)).toBeUndefined()
	})

	it("threads _meta['kimchi.dev'].appendSystemPrompt through for newSession", () => {
		const params = {
			_meta: { "kimchi.dev": { appendSystemPrompt: "You are a worker under AO supervision." } },
		}
		expect(resolveAcpAppendSystemPrompt(params, noOptions)).toEqual(["You are a worker under AO supervision."])
	})

	it("threads _meta['kimchi.dev'].appendSystemPrompt through identically for loadSession", () => {
		const params = {
			_meta: { "kimchi.dev": { appendSystemPrompt: "Loaded sessions get the same prompt." } },
		}
		expect(resolveAcpAppendSystemPrompt(params, noOptions)).toEqual(["Loaded sessions get the same prompt."])
	})

	it("appends meta content after CLI flag content when both are present", () => {
		const params = { _meta: { "kimchi.dev": { appendSystemPrompt: "meta prompt" } } }
		expect(resolveAcpAppendSystemPrompt(params, { appendSystemPrompt: ["cli one", "cli two"] })).toEqual([
			"cli one",
			"cli two",
			"meta prompt",
		])
	})

	it("returns CLI flag content unchanged when no meta is present", () => {
		expect(resolveAcpAppendSystemPrompt({}, { appendSystemPrompt: ["cli only"] })).toEqual(["cli only"])
	})

	it("ignores non-string, empty, and whitespace-only meta appendSystemPrompt values", () => {
		expect(
			resolveAcpAppendSystemPrompt({ _meta: { "kimchi.dev": { appendSystemPrompt: 42 } } }, noOptions),
		).toBeUndefined()
		expect(
			resolveAcpAppendSystemPrompt({ _meta: { "kimchi.dev": { appendSystemPrompt: "" } } }, noOptions),
		).toBeUndefined()
		expect(
			resolveAcpAppendSystemPrompt({ _meta: { "kimchi.dev": { appendSystemPrompt: "   \n  " } } }, noOptions),
		).toBeUndefined()
	})

	it("ignores the plain systemPrompt key — the meta value appends, it never replaces", () => {
		// The plain `systemPrompt` name is reserved: if a replace-the-system-prompt
		// API is ever exposed over _meta, it gets its own distinctly named key.
		expect(
			resolveAcpAppendSystemPrompt({ _meta: { "kimchi.dev": { systemPrompt: "ignored" } } }, noOptions),
		).toBeUndefined()
	})

	it("tolerates non-object _meta and non-object kimchi.dev payloads", () => {
		expect(resolveAcpAppendSystemPrompt({ _meta: "nope" }, noOptions)).toBeUndefined()
		expect(resolveAcpAppendSystemPrompt({ _meta: { "kimchi.dev": "nope" } }, noOptions)).toBeUndefined()
		expect(resolveAcpAppendSystemPrompt({ _meta: null }, noOptions)).toBeUndefined()
	})
})

describe("extMethod dispatch", () => {
	it("dispatches the sessionless import_discover method and returns its payload", async () => {
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
		})

		const result = (await agent.extMethod(AVAILABLE_EXT_METHODS.import_discover, {})) as {
			apps: Array<{
				id: string
				displayName: string
				skills: Array<{ name: string }>
				mcpServers: unknown[]
			}>
		}

		expect(result.apps).toEqual([
			{
				id: "stub-app",
				displayName: "Stub App",
				skills: [
					{
						name: "stub-skill",
						description: "d",
						path: "/tmp/s",
						sourceAppId: "stub-app",
						sourceAppName: "Stub App",
					},
				],
				mcpServers: [{ name: "stub-mcp", command: "mcp", sourceAppId: "stub-app", sourceAppName: "Stub App" }],
			},
		])
	})

	it("dispatches the sessionless import_apply method and returns its per-item results", async () => {
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
		})

		const result = (await agent.extMethod(AVAILABLE_EXT_METHODS.import_apply, {
			skills: [{ sourceAppId: "stub-app", path: "/tmp/s" }],
		})) as {
			results: Array<{ kind: string; name: string; outcome: string }>
		}

		expect(result.results).toEqual([
			{
				kind: "skill",
				sourceAppId: "stub-app",
				name: "stub-skill",
				path: "/tmp/s",
				outcome: "imported",
			},
		])
	})

	it("rejects unknown extension methods as method-not-found", async () => {
		const agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
		})

		await expect(agent.extMethod("_kimchi.dev/no_such_method", {})).rejects.toThrow(/Method not found/)
	})
})

describe("KimchiAcpAgent project trust writes and pin sweep", () => {
	let agent: KimchiAcpAgent
	let agentDir: string
	let parentDir: string
	let childDir: string

	beforeEach(() => {
		resetProjectScopeTrustForTests()
		agentDir = mkdtempSync(join(tmpdir(), "acp-trust-agent-"))
		parentDir = mkdtempSync(join(tmpdir(), "acp-trust-parent-"))
		childDir = join(parentDir, "proj")
		mkdirSync(childDir)
	})

	afterEach(() => {
		vi.restoreAllMocks()
		resetProjectScopeTrustForTests()
		rmSync(agentDir, { recursive: true, force: true })
		rmSync(parentDir, { recursive: true, force: true })
	})

	function makeTrustAgent(): Record<string, FakeAgentSession> {
		const parentFake = new FakeAgentSession("session-parent", parentDir)
		const childFake = new FakeAgentSession("session-child", childDir)
		// Map requested cwd → fake session so two sessions with distinct cwds
		// can share one factory (the real factory is per-request too).
		const byCwd = new Map([
			[parentDir, parentFake],
			[childDir, childFake],
		])
		agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir,
			sessionFactory: async (params) => asSession(byCwd.get(params.cwd) ?? parentFake),
		})
		return { parent: parentFake, child: childFake }
	}

	it("keeps the process alive when the deferred trust notification reads a malformed store", () => {
		const malformed = '{"/private/project": true, "secret-store-content":'
		writeFileSync(join(agentDir, "trust.json"), malformed)
		const tsxCli = fileURLToPath(new URL("../../../node_modules/tsx/dist/cli.mjs", import.meta.url))
		const scriptPath = join(agentDir, "deferred-trust-repro.mts")
		const serverUrl = new URL("./server.ts", import.meta.url).href
		writeFileSync(
			scriptPath,
			`import { KimchiAcpAgent } from ${JSON.stringify(serverUrl)};
const agent = new KimchiAcpAgent(
	{ notify: async () => {}, request: async () => ({ outcome: "cancelled" }) },
	{ extensionFactories: [], agentDir: ${JSON.stringify(agentDir)} },
);
Reflect.get(agent, "sessions").set("s1", { cwd: ${JSON.stringify(parentDir)}, hasSessionDecision: false });
Reflect.get(agent, "scheduleProjectTrustUpdate").call(agent, "s1");
setImmediate(() => {
	process.stdout.write("alive");
	process.exit(0);
});`,
		)

		const child = spawnSync(process.execPath, [tsxCli, scriptPath], { encoding: "utf8", timeout: 20_000 })

		expect(child.status, child.stderr).toBe(0)
		expect(child.stdout).toBe("alive")
		expect(child.stderr).toContain("trust.json")
		expect(child.stderr).toContain("Repair or remove")
		expect(child.stderr).not.toContain("secret-store-content")
	}, 30_000)

	it("creation applies a persisted trust decision to both gates", async () => {
		new ProjectTrustStore(agentDir).set(parentDir, true)
		const session = await defaultSessionFactory({ extensionFactories: [], agentDir })({
			cwd: parentDir,
			mcpServers: [],
		})

		try {
			expect(isProjectScopeAllowed(parentDir)).toBe(true)
			expect(isProjectWorkspaceCodeAllowed(parentDir)).toBe(true)
		} finally {
			session.dispose()
		}
	})

	it("creation keeps no-resource automatic trust out of the workspace gate", async () => {
		const session = await defaultSessionFactory({ extensionFactories: [], agentDir })({
			cwd: parentDir,
			mcpServers: [],
		})

		try {
			expect(isProjectScopeAllowed(parentDir)).toBe(true)
			expect(isProjectWorkspaceCodeAllowed(parentDir)).toBe(false)
		} finally {
			session.dispose()
		}
	})

	it("trust persists the decision and opens both gates", async () => {
		makeTrustAgent()
		const res = await agent.newSession({ cwd: parentDir, mcpServers: [] })

		const result = await agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, {
			sessionId: res.sessionId,
			decision: "trust",
		})

		expect(result).toEqual({ trusted: true, hasPersistedDecision: true, hasSessionDecision: true, blocked: [] })
		expect(isProjectScopeAllowed(parentDir)).toBe(true)
		expect(isProjectWorkspaceCodeAllowed(parentDir)).toBe(true)
		expect(new ProjectTrustStore(agentDir).getEntry(parentDir)?.decision).toBe(true)
	})

	it("trust_parent flips a fail-closed pin at the affected root itself", async () => {
		makeTrustAgent()
		// Session start fail-closes undecided projects by pinning the session
		// cwd untrusted — here at the parent, the directory trust_parent grants.
		setProjectScopeTrusted(parentDir, false)
		setProjectScopeTrusted(childDir, false)

		const res = await agent.newSession({ cwd: childDir, mcpServers: [] })
		await agent.newSession({ cwd: parentDir, mcpServers: [] })

		const result = await agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, {
			sessionId: res.sessionId,
			decision: "trust_parent",
		})

		// The store-mirroring sweep must include sessions AT affectedRoot
		// (here the parent session, whose cwd equals the granted directory):

		// its own fail-closed pin is nearer in the ancestor walk than the new
		// grant and would otherwise keep shadowing it.
		expect(result).toEqual({ trusted: true, hasPersistedDecision: true, hasSessionDecision: true, blocked: [] })
		expect(isProjectScopeAllowed(parentDir)).toBe(true)
		expect(isProjectScopeAllowed(childDir)).toBe(true)
		expect(isProjectWorkspaceCodeAllowed(parentDir)).toBe(true)
		expect(isProjectWorkspaceCodeAllowed(childDir)).toBe(true)
		// The store now holds the pi-shaped pair: parent granted, cwd cleared.
		const store = new ProjectTrustStore(agentDir)
		expect(store.getEntry(parentDir)?.decision).toBe(true)
		// getEntry walks ancestors: with the cwd's own entry cleared, the
		// parent's grant is the nearest deciding entry for the child.
		expect(store.getEntry(childDir)?.path).toBe(realpathSync(parentDir))
	})

	it("trust_parent uses the canonical parent and matches the notification for a symlinked cwd", async () => {
		const lexicalDir = join(parentDir, "lexical")
		const actualParent = join(parentDir, "actual")
		const actualDir = join(actualParent, "project")
		const link = join(lexicalDir, "project-link")
		mkdirSync(lexicalDir)
		mkdirSync(join(actualDir, ".kimchi", "skills"), { recursive: true })
		symlinkSync(actualDir, link, "dir")
		// A lexical-parent grant leaves this canonical ancestor denial governing
		// the session, making the pre-repin RPC response contradict the notification.
		new ProjectTrustStore(agentDir).set(parentDir, false)
		const linkFake = new FakeAgentSession("session-link", link)
		agent = new KimchiAcpAgent(makeConn(), {
			extensionFactories: [],
			agentDir,
			sessionFactory: async () => asSession(linkFake),
		})
		const res = await agent.newSession({ cwd: link, mcpServers: [] })
		const notify = vi.spyOn(trustUpdates, "notifyProjectTrustUpdate")

		const result = await agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, {
			sessionId: res.sessionId,
			decision: "trust_parent",
		})

		const store = new ProjectTrustStore(agentDir)
		expect(store.getEntry(link)).toEqual({ path: realpathSync(actualParent), decision: true })
		expect(store.getEntry(lexicalDir)?.decision).toBe(false)
		expect(JSON.parse(readFileSync(join(agentDir, "trust.json"), "utf8"))).toEqual({
			[realpathSync(parentDir)]: false,
			[realpathSync(actualParent)]: true,
		})
		expect(result).toEqual({
			trusted: true,
			hasPersistedDecision: true,
			hasSessionDecision: true,
			blocked: [],
		})
		expect(notify).toHaveBeenCalledWith(expect.anything(), {
			sessionId: res.sessionId,
			trusted: true,
			hasPersistedDecision: true,
			hasSessionDecision: true,
			blocked: [],
		})
	})

	it("trust_session keeps the requester's in-memory pin and store-mirrors siblings", async () => {
		makeTrustAgent()
		setProjectScopeTrusted(parentDir, false)

		const res = await agent.newSession({ cwd: parentDir, mcpServers: [] })
		const result = await agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, {
			sessionId: res.sessionId,
			decision: "trust_session",
		})

		// In-memory grant for this connection; the store stays empty, so the
		// decision is not persisted (nothing to assert on disk beyond the
		// absence of trust.json).
		expect(result).toEqual({ trusted: true, hasPersistedDecision: false, hasSessionDecision: true, blocked: [] })
		expect(isProjectScopeAllowed(parentDir)).toBe(true)
		expect(isProjectWorkspaceCodeAllowed(parentDir)).toBe(true)
		expect(existsSync(join(agentDir, "trust.json"))).toBe(false)
	})

	it("deny_persist stores the refusal and pins the requester untrusted", async () => {
		makeTrustAgent()

		const res = await agent.newSession({ cwd: parentDir, mcpServers: [] })
		setProjectWorkspaceCodeAllowed(parentDir, true)
		const result = await agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, {
			sessionId: res.sessionId,
			decision: "deny_persist",
		})

		// The refusal is both in the store (future sessions) and mirrored to
		// the live pin (this session).
		expect(result).toEqual({ trusted: false, hasPersistedDecision: true, hasSessionDecision: true, blocked: [] })
		expect(isProjectScopeAllowed(parentDir)).toBe(false)
		expect(isProjectWorkspaceCodeAllowed(parentDir)).toBe(false)
		const store = new ProjectTrustStore(agentDir)
		expect(store.getEntry(parentDir)?.decision).toBe(false)
	})

	it("deny pins the requester untrusted without touching the store", async () => {
		makeTrustAgent()

		const res = await agent.newSession({ cwd: parentDir, mcpServers: [] })
		setProjectWorkspaceCodeAllowed(parentDir, true)
		const result = await agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, {
			sessionId: res.sessionId,
			decision: "deny",
		})

		// In-memory refusal for this connection only: the gate is closed now,
		// but nothing is persisted — the next session still re-asks.
		expect(result).toEqual({ trusted: false, hasPersistedDecision: false, hasSessionDecision: true, blocked: [] })
		expect(isProjectScopeAllowed(parentDir)).toBe(false)
		expect(isProjectWorkspaceCodeAllowed(parentDir)).toBe(false)
		expect(existsSync(join(agentDir, "trust.json"))).toBe(false)
	})

	it("returns the session-only decision snapshot when a concurrent write lands during teardown", async () => {
		makeTrustAgent()
		const res = await agent.newSession({ cwd: parentDir, mcpServers: [] })
		let release!: () => void
		const termination = new Promise<void>((resolve) => {
			release = resolve
		})
		vi.spyOn(lspClient, "terminateWorkspaceTypeScriptClients").mockReturnValue(termination)

		const deny = agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, {
			sessionId: res.sessionId,
			decision: "deny",
		})
		await vi.waitFor(() => expect(lspClient.terminateWorkspaceTypeScriptClients).toHaveBeenCalledTimes(1))

		const trust = agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, {
			sessionId: res.sessionId,
			decision: "trust",
		})
		await expect(trust).resolves.toEqual({
			trusted: true,
			hasPersistedDecision: true,
			hasSessionDecision: true,
			blocked: [],
		})

		release()
		await expect(deny).resolves.toEqual({
			trusted: false,
			hasPersistedDecision: false,
			hasSessionDecision: true,
			blocked: [],
		})
	})

	it.each([
		{ decision: "trust_session", failure: "malformed", trustedBefore: false },
		{ decision: "deny", failure: "malformed", trustedBefore: true },
		{ decision: "trust_session", failure: "locked", trustedBefore: false },
		{ decision: "deny", failure: "locked", trustedBefore: true },
	] as const)("$decision leaves gates and hasSessionDecision unchanged when trust.json is $failure", async ({
		decision,
		failure,
		trustedBefore,
	}) => {
		makeTrustAgent()
		const res = await agent.newSession({ cwd: parentDir, mcpServers: [] })
		setProjectScopeTrusted(parentDir, trustedBefore)
		setProjectWorkspaceCodeAllowed(parentDir, trustedBefore)
		const { sessions } = agent as unknown as {
			sessions: ReadonlyMap<string, { hasSessionDecision: boolean }>
		}

		let release: (() => void) | undefined
		if (failure === "malformed") {
			writeFileSync(join(agentDir, "trust.json"), '{"secret-store-content":')
		} else {
			release = lockSync(agentDir, {
				realpath: false,
				lockfilePath: join(agentDir, "trust.json.lock"),
			})
		}

		try {
			await expect(
				agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, { sessionId: res.sessionId, decision }),
			).rejects.toThrow()
		} finally {
			release?.()
		}

		expect(isProjectScopeAllowed(parentDir)).toBe(trustedBefore)
		expect(isProjectWorkspaceCodeAllowed(parentDir)).toBe(trustedBefore)
		expect(sessions.get(res.sessionId)?.hasSessionDecision).toBe(false)
	})

	it("malformed decisions and unknown sessions leave the live session-decision state untouched", async () => {
		makeTrustAgent()
		const res = await agent.newSession({ cwd: parentDir, mcpServers: [] })
		const { sessions } = agent as unknown as { sessions: ReadonlyMap<string, { hasSessionDecision: boolean }> }

		await expect(
			agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, { sessionId: res.sessionId, decision: "maybe" }),
		).rejects.toThrow()
		await expect(
			agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, { sessionId: "missing", decision: "trust" }),
		).rejects.toThrow()
		expect(sessions.get(res.sessionId)?.hasSessionDecision).toBe(false)

		await agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, {
			sessionId: res.sessionId,
			decision: "trust_session",
		})
		expect(sessions.get(res.sessionId)?.hasSessionDecision).toBe(true)
	})

	it("notifications preserve each affected session's own hasSessionDecision state", async () => {
		makeTrustAgent()
		const parent = await agent.newSession({ cwd: parentDir, mcpServers: [] })
		const child = await agent.newSession({ cwd: childDir, mcpServers: [] })
		const notify = vi.spyOn(trustUpdates, "notifyProjectTrustUpdate")

		await agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, {
			sessionId: parent.sessionId,
			decision: "trust_session",
		})

		expect(notify).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ sessionId: parent.sessionId, hasPersistedDecision: false, hasSessionDecision: true }),
		)
		expect(notify).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ sessionId: child.sessionId, hasPersistedDecision: false, hasSessionDecision: false }),
		)

		await agent.extMethod(AVAILABLE_EXT_METHODS.set_path_trust, { path: parentDir, decision: "deny" })

		expect(notify).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ sessionId: parent.sessionId, hasPersistedDecision: true, hasSessionDecision: true }),
		)
		expect(notify).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ sessionId: child.sessionId, hasPersistedDecision: true, hasSessionDecision: false }),
		)
	})

	it.each(["deny", "deny_persist"])("%s denies synchronously and awaits TypeScript termination", async (decision) => {
		makeTrustAgent()
		const res = await agent.newSession({ cwd: parentDir, mcpServers: [] })
		setProjectWorkspaceCodeAllowed(parentDir, true)
		let finishTermination!: () => void
		const termination = new Promise<void>((resolve) => {
			finishTermination = resolve
		})
		const terminate = vi.spyOn(lspClient, "terminateWorkspaceTypeScriptClients").mockReturnValue(termination)

		const request = agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, {
			sessionId: res.sessionId,
			decision,
		})

		expect(isProjectScopeAllowed(parentDir)).toBe(false)
		expect(isProjectWorkspaceCodeAllowed(parentDir)).toBe(false)
		expect(terminate).toHaveBeenCalledTimes(1)
		const pending = await Promise.race([
			request.then(() => false),
			new Promise<true>((resolve) => setTimeout(() => resolve(true), 10)),
		])
		expect(pending).toBe(true)
		finishTermination()
		await expect(request).resolves.toEqual({
			trusted: false,
			hasPersistedDecision: decision === "deny_persist",
			hasSessionDecision: true,
			blocked: [],
		})
	})

	it("sessionless denial denies synchronously and awaits TypeScript termination", async () => {
		makeTrustAgent()
		await agent.newSession({ cwd: parentDir, mcpServers: [] })
		setProjectWorkspaceCodeAllowed(parentDir, true)
		let finishTermination!: () => void
		const termination = new Promise<void>((resolve) => {
			finishTermination = resolve
		})
		const terminate = vi.spyOn(lspClient, "terminateWorkspaceTypeScriptClients").mockReturnValue(termination)

		const request = agent.extMethod(AVAILABLE_EXT_METHODS.set_path_trust, { path: parentDir, decision: "deny" })

		expect(isProjectWorkspaceCodeAllowed(parentDir)).toBe(false)
		expect(terminate).toHaveBeenCalledTimes(1)
		finishTermination()
		await expect(request).resolves.toMatchObject({ trusted: false })
	})

	it("a failed TypeScript teardown still notifies clients and refreshes the palette", async () => {
		makeTrustAgent()
		const res = await agent.newSession({ cwd: parentDir, mcpServers: [] })
		setProjectWorkspaceCodeAllowed(parentDir, true)
		vi.spyOn(lspClient, "terminateWorkspaceTypeScriptClients").mockRejectedValue(new Error("teardown failed"))
		const notify = vi.spyOn(trustUpdates, "notifyProjectTrustUpdate")
		const { commandsRefresher } = agent as unknown as { commandsRefresher: { request(): void } }
		const refresh = vi.spyOn(commandsRefresher, "request")

		await expect(
			agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, { sessionId: res.sessionId, decision: "deny" }),
		).rejects.toThrow("teardown failed")

		expect(isProjectWorkspaceCodeAllowed(parentDir)).toBe(false)
		expect(notify).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				sessionId: res.sessionId,
				trusted: false,
				hasPersistedDecision: false,
				hasSessionDecision: false,
			}),
		)
		expect(refresh).toHaveBeenCalled()
	})

	it("grants do not terminate or eagerly reconcile TypeScript clients", async () => {
		makeTrustAgent()
		const res = await agent.newSession({ cwd: parentDir, mcpServers: [] })
		const terminate = vi.spyOn(lspClient, "terminateWorkspaceTypeScriptClients")

		await agent.extMethod(AVAILABLE_EXT_METHODS.set_project_trust, {
			sessionId: res.sessionId,
			decision: "trust",
		})
		await agent.extMethod(AVAILABLE_EXT_METHODS.set_path_trust, { path: parentDir, decision: "trust" })

		expect(terminate).not.toHaveBeenCalled()
	})

	it("sessionless trust and denial writes update both gates", async () => {
		makeTrustAgent()

		await agent.extMethod(AVAILABLE_EXT_METHODS.set_path_trust, { path: parentDir, decision: "trust" })
		expect(isProjectScopeAllowed(parentDir)).toBe(true)
		expect(isProjectWorkspaceCodeAllowed(parentDir)).toBe(true)

		await agent.extMethod(AVAILABLE_EXT_METHODS.set_path_trust, { path: parentDir, decision: "deny" })
		expect(isProjectScopeAllowed(parentDir)).toBe(false)
		expect(isProjectWorkspaceCodeAllowed(parentDir)).toBe(false)
	})
})

// =============================================================================
// Plan-review held prompts (submit_plan): the model turn ends in a plan
// review — the PromptRequest must stay OPEN (single end_turn) until the
// decision's follow-up turn drains, the review closes without work, or the
// client cancels. See .kimchi/plans/acp-plan-review-turn-lifecycle.md.
// =============================================================================

describe("plan-review held prompt", () => {
	function makeHeldAgent() {
		const { conn, updates, extNotifications } = createRecordingConnection()
		const heldFake = new FakeAgentSession("session-plan-review")
		const localAgent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(heldFake),
		})
		return { localAgent, heldFake, updates, extNotifications }
	}

	/** pi's message_end for a failed assistant response (retries exhausted). */
	function assistantErrorEvent(errorMessage: string): AgentSessionEvent {
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage,
			timestamp: 0,
		}
		return { type: "message_end", message }
	}

	/** Emit the submit_plan tool lifecycle pi-mono fires when a plan is
	 * submitted: the tool executes and the model turn ends. */
	function emitSubmitPlan(heldFake: FakeAgentSession): void {
		heldFake.emit({
			type: "tool_execution_start",
			toolCallId: "tc-submit-plan",
			toolName: "submit_plan",
			args: { planContent: "# Plan" },
		})
		heldFake.emit({
			type: "tool_execution_end",
			toolCallId: "tc-submit-plan",
			toolName: "submit_plan",
			result: { content: [{ type: "text", text: "Plan submitted." }] },
			isError: false,
		})
	}

	/** Start a prompt whose model turn ends in submit_plan; returns the pending
	 * PromptRequest promise plus a flag flipped when it settles. */
	async function startHeldPrompt(localAgent: KimchiAcpAgent, heldFake: FakeAgentSession) {
		const res = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })
		heldFake.promptImpl = async () => {
			heldFake.emit({ type: "agent_start" })
			emitSubmitPlan(heldFake)
			// Turn ends here — session.prompt resolves. The review is pending.
		}
		let settled: { ok: boolean; value?: unknown; error?: unknown } | undefined
		const promptPromise = localAgent
			.prompt({ sessionId: res.sessionId, prompt: [{ type: "text", text: "plan it" }] })
			.then(
				(value) => {
					settled = { ok: true, value }
				},
				(error) => {
					settled = { ok: false, error }
				},
			)
		// Let session.prompt() resolve inside the agent. The PromptRequest must
		// stay pending: no early end_turn while the review is undecided.
		await vi.waitFor(() => {
			expect(heldFake.promptCalls).toHaveLength(1)
		})
		await delay(30)
		return { sessionId: res.sessionId, promptPromise, isSettled: () => settled, settledValue: () => settled }
	}

	it("holds the prompt open while the review is undecided (no early end_turn)", async () => {
		const { localAgent, heldFake } = makeHeldAgent()
		const { promptPromise, isSettled } = await startHeldPrompt(localAgent, heldFake)
		expect(isSettled()).toBeUndefined()

		// Permissions reports the review closed without a follow-up turn
		// (rework / dismissal) → the prompt resolves with exactly one end_turn.
		notifyPlanReviewClosed(heldFake.sessionId)
		await promptPromise
		const settled = isSettled()
		expect(settled?.ok).toBe(true)
		expect((settled?.value as { stopReason: string })?.stopReason).toBe("end_turn")
	})

	it("streams the execution turn into the held prompt and ends it once, after agent_settled", async () => {
		const { localAgent, heldFake, updates } = makeHeldAgent()
		const { promptPromise, isSettled } = await startHeldPrompt(localAgent, heldFake)
		expect(isSettled()).toBeUndefined()
		const updatesBefore = updates.length

		// Decision approved → the follow-up turn starts as an internal pi turn.
		heldFake.emit({ type: "agent_start" })
		heldFake.emit({
			type: "message_update",
			assistantMessageEvent: {
				type: "text_delta",
				delta: "executing the plan",
				contentIndex: 0,
				partial: {} as unknown as AssistantMessage,
			},
			message: {} as unknown as AssistantMessage,
		})
		heldFake.emit(agentEnd())
		// Still in flight: agent_end alone must not finalize (chained continues).
		await delay(10)
		expect(isSettled()).toBeUndefined()

		heldFake.emit({ type: "agent_settled", aborted: false })
		await promptPromise
		const settled = isSettled()
		expect(settled?.ok).toBe(true)
		expect((settled?.value as { stopReason: string })?.stopReason).toBe("end_turn")
		// Execution chunks were forwarded into the same prompt's update stream.
		expect(updates.slice(updatesBefore).some((u) => u.update.sessionUpdate === "agent_message_chunk")).toBe(true)
	})

	it("delivers a single end_turn across chained continue cycles of the execution turn", async () => {
		const { localAgent, heldFake } = makeHeldAgent()
		const { promptPromise, isSettled } = await startHeldPrompt(localAgent, heldFake)

		heldFake.emit({ type: "agent_start" })
		heldFake.emit(agentEnd())
		await delay(5)
		expect(isSettled()).toBeUndefined()
		// Chained continue (retry / queued message): second cycle in the same run.
		heldFake.emit({ type: "agent_start" })
		heldFake.emit(agentEnd())
		await delay(5)
		expect(isSettled()).toBeUndefined()

		heldFake.emit({ type: "agent_settled", aborted: false })
		await promptPromise
		expect(isSettled()?.ok).toBe(true)
	})

	it("finalizes immediately when the review closes without a follow-up turn", async () => {
		const { localAgent, heldFake } = makeHeldAgent()
		const { promptPromise, isSettled } = await startHeldPrompt(localAgent, heldFake)
		notifyPlanReviewClosed(heldFake.sessionId)
		await promptPromise
		expect(isSettled()?.ok).toBe(true)
	})

	it("ignores close notifications for other sessions and non-held turns", async () => {
		const { localAgent, heldFake } = makeHeldAgent()
		const { promptPromise, isSettled } = await startHeldPrompt(localAgent, heldFake)
		notifyPlanReviewClosed("some-other-session")
		await delay(20)
		expect(isSettled()).toBeUndefined()
		notifyPlanReviewClosed(heldFake.sessionId)
		await promptPromise
		expect(isSettled()?.ok).toBe(true)
	})

	it("cancel during the review pause resolves with stopReason cancelled", async () => {
		const { localAgent, heldFake } = makeHeldAgent()
		const { sessionId, promptPromise, isSettled } = await startHeldPrompt(localAgent, heldFake)
		await localAgent.cancel({ sessionId })
		await promptPromise
		const settled = isSettled()
		expect(settled?.ok).toBe(true)
		expect((settled?.value as { stopReason: string })?.stopReason).toBe("cancelled")
	})

	it("surfaces a terminal execution error as a JSON-RPC failure, not a silent end_turn", async () => {
		const { localAgent, heldFake } = makeHeldAgent()
		const { promptPromise, isSettled } = await startHeldPrompt(localAgent, heldFake)

		heldFake.emit({ type: "agent_start" })
		heldFake.emit(assistantErrorEvent("boom"))
		heldFake.emit(agentEnd())
		heldFake.emit({ type: "agent_settled", aborted: false })
		await promptPromise
		expect(isSettled()?.ok).toBe(false)
	})

	// A late plan follow-up after the held prompt finalized must still get a
	// lifecycle owner — Studio adopts its output and waits for
	// background_run_end, otherwise it stays on Working until a manual abort.
	describe("late plan follow-up", () => {
		// Use the production registry names, not fresh wire literals: the
		// check-acp-wire tripwire treats new quoted ext-method strings as
		// unadvertised wire surface.
		const RUN_START = AVAILABLE_EXT_NOTIFICATIONS.background_run_start
		const RUN_END = AVAILABLE_EXT_NOTIFICATIONS.background_run_end

		beforeEach(() => {
			setBackgroundRunsPermitted(true)
		})
		afterEach(() => {
			resetBackgroundRunsPermittedForTest()
		})

		function emitFollowUpContent(heldFake: FakeAgentSession): void {
			heldFake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "text_delta",
					delta: "late plan follow-up output",
					contentIndex: 0,
					partial: {} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
		}

		it("review closed THEN late follow-up: run boundaries bracket the follow-up", async () => {
			const { localAgent, heldFake, updates, extNotifications } = makeHeldAgent()
			const { promptPromise } = await startHeldPrompt(localAgent, heldFake)

			// Review cancelled/dismissed → held prompt finalizes with end_turn.
			notifyPlanReviewClosed(heldFake.sessionId)
			await promptPromise
			const updatesBefore = updates.length

			// A late follow-up starts anyway (raced execute decision).
			heldFake.emit({ type: "agent_start" })
			emitFollowUpContent(heldFake)
			heldFake.emit(agentEnd())
			heldFake.emit({ type: "agent_settled", aborted: false })
			await delay(10)

			expect(extNotifications.filter((n) => n.method === RUN_START)).toHaveLength(1)
			expect(extNotifications.filter((n) => n.method === RUN_END)).toEqual([
				{ method: RUN_END, params: { sessionId: "session-plan-review", state: "idle", stopReason: "end_turn" } },
			])
			expect(updates.slice(updatesBefore).some((u) => u.update.sessionUpdate === "agent_message_chunk")).toBe(true)
		})

		it("follow-up agent_start racing prompt resolution must not orphan the run", async () => {
			const { localAgent, heldFake, updates, extNotifications } = makeHeldAgent()
			const res = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })
			heldFake.promptImpl = async () => {
				heldFake.emit({ type: "agent_start" })
				emitSubmitPlan(heldFake)
				heldFake.emit(agentEnd())
				heldFake.emit({ type: "agent_settled", aborted: false })
				// The follow-up is an INDEPENDENT run (pi.sendMessage triggerTurn
				// dispatched on the review decision), not a chained continue of the
				// original prompt — its agent_start lands before the original
				// session.prompt() resolution callback runs.
				heldFake.emit({ type: "agent_start" })
			}
			let settled: { ok: boolean; value?: unknown; error?: unknown } | undefined
			const promptPromise = localAgent
				.prompt({ sessionId: res.sessionId, prompt: [{ type: "text", text: "plan it" }] })
				.then(
					(value) => {
						settled = { ok: true, value }
					},
					(error) => {
						settled = { ok: false, error }
					},
				)
			await vi.waitFor(() => {
				expect(heldFake.promptCalls).toHaveLength(1)
			})
			await delay(30)
			const settledWhileFollowUpRunning = settled
			const updatesBefore = updates.length

			// The follow-up is still streaming: end_turn must NOT have been sent
			// yet (keep-held fix), or the run must be re-classified unsolicited
			// with paired boundaries (adopt fix). An orphaned run is the bug.
			emitFollowUpContent(heldFake)
			heldFake.emit(agentEnd())
			heldFake.emit({ type: "agent_settled", aborted: false })
			await promptPromise
			await delay(10)

			expect(settledWhileFollowUpRunning).toBeUndefined()
			expect(settled?.ok).toBe(true)
			expect((settled?.value as { stopReason: string })?.stopReason).toBe("end_turn")
			expect(updates.slice(updatesBefore).some((u) => u.update.sessionUpdate === "agent_message_chunk")).toBe(true)
			expect(extNotifications.filter((n) => n.method === RUN_START)).toHaveLength(0)
			expect(extNotifications.filter((n) => n.method === RUN_END)).toHaveLength(0)
		})

		it("cancel while the follow-up executes finalizes cancelled on agent_settled, exactly once", async () => {
			const { localAgent, heldFake } = makeHeldAgent()
			const { sessionId, promptPromise, isSettled } = await startHeldPrompt(localAgent, heldFake)

			heldFake.emit({ type: "agent_start" }) // review decided: follow-up executing
			await localAgent.cancel({ sessionId })
			await delay(10)
			// No immediate finalization: held-executing turns finalize via
			// agent_settled after the abort, never at the cancel call itself.
			expect(isSettled()).toBeUndefined()

			heldFake.emit(agentEnd())
			heldFake.emit({ type: "agent_settled", aborted: true })
			await promptPromise
			const settled = isSettled()
			expect(settled?.ok).toBe(true)
			expect((settled?.value as { stopReason: string })?.stopReason).toBe("cancelled")

			// A duplicate settle after cleanup is a no-op: entry.turn is gone,
			// so no second finalization and no new prompt dispatch.
			heldFake.emit({ type: "agent_settled", aborted: true })
			await delay(10)
			expect(heldFake.promptCalls).toHaveLength(1)
		})

		it("review close while the follow-up executes is ignored until agent_settled drains", async () => {
			const { localAgent, heldFake } = makeHeldAgent()
			const { promptPromise, isSettled } = await startHeldPrompt(localAgent, heldFake)

			heldFake.emit({ type: "agent_start" }) // review decided: follow-up executing
			// A close notification means "no follow-up turn"; with execution
			// already in flight it must NOT finalize the held prompt early.
			notifyPlanReviewClosed(heldFake.sessionId)
			await delay(20)
			expect(isSettled()).toBeUndefined()

			heldFake.emit(agentEnd())
			heldFake.emit({ type: "agent_settled", aborted: false })
			await promptPromise
			const settled = isSettled()
			expect(settled?.ok).toBe(true)
			expect((settled?.value as { stopReason: string })?.stopReason).toBe("end_turn")

			// A second close after cleanup must not re-finalize either.
			notifyPlanReviewClosed(heldFake.sessionId)
			await delay(10)
			expect(heldFake.promptCalls).toHaveLength(1)
		})
	})
})

// ---------------------------------------------------------------------------
// Reversible redaction — presentation substitution of `[ENTITY_N]` tokens
// ---------------------------------------------------------------------------

describe("ACP token substitution (pii-redaction token mode)", () => {
	// Install the production vault lifecycle (same wiring the pii-redaction
	// extension uses) keyed to whatever session ids the tests register.
	const extApi = () => {
		const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<unknown> | unknown>>()
		return {
			api: {
				on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
					const list = handlers.get(event) ?? []
					list.push(handler)
					handlers.set(event, list)
				},
			} as unknown as ExtensionAPI,
			fire: (event: string, sessionId: string) => {
				const ctx = { sessionManager: { getSessionId: () => sessionId } }
				return Promise.all((handlers.get(event) ?? []).map((h) => h({}, ctx)))
			},
		}
	}

	const textDelta = (delta: string, contentIndex = 0): AgentSessionEvent => ({
		type: "message_update",
		assistantMessageEvent: {
			type: "text_delta",
			delta,
			contentIndex,
			partial: {} as unknown as AssistantMessage,
		},
		message: {} as unknown as AssistantMessage,
	})

	const messageEnd = (text: string): AgentSessionEvent => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		}
		return { type: "message_end", message }
	}

	type Started = { agent: KimchiAcpAgent; updates: SessionNotification[]; fakes: Map<string, FakeAgentSession> }

	async function startTwoSessions(): Promise<Started> {
		const { conn: recordingConn, updates } = createRecordingConnection()
		const fakes = new Map<string, FakeAgentSession>()
		// ACP's session/new allocates ids itself — pre-assign on the fake so
		// the response id IS the fake's id, then key the map by it.
		const ids = ["token-a", "token-b"]
		let next = 0
		const localAgent = new KimchiAcpAgent(recordingConn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => {
				const fake = new FakeAgentSession(ids[next] ?? `fake-${next}`)
				next++
				fakes.set(fake.sessionId, fake)
				return asSession(fake)
			},
		})
		await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })
		await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })
		return { agent: localAgent, updates, fakes }
	}

	const chunks = (updates: SessionNotification[], sessionId: string) =>
		updates
			.filter((u) => u.sessionId === sessionId && u.update.sessionUpdate === "agent_message_chunk")
			.map((u) => (u.update as { content?: { text?: string } }).content?.text ?? "")

	beforeEach(() => {
		resetTokenVaults()
	})

	afterEach(() => {
		resetTokenVaults()
	})

	it("substitutes vault-known tokens in streamed chunks, incl. tokens split across deltas", async () => {
		const { updates, fakes } = await startTwoSessions()
		const lifecycle = extApi()
		installVaultLifecycle(lifecycle.api as ExtensionAPI, () => true)
		await lifecycle.fire("session_start", "token-a")
		await lifecycle.fire("session_start", "token-b")

		const vaultA = vaultForSession("token-a")
		expect(vaultA).toBeDefined()
		if (!vaultA) return
		const original = "jane.doe@acme.com"
		const token = tokenFor(vaultA, "EMAIL_ADDRESS", original)

		const fake = fakes.get("token-a")
		expect(fake).toBeDefined()
		if (!fake) return
		// Token split mid-identifier across two deltas — no partial original
		// or half-token may reach the wire.
		fake.emit({ type: "agent_start" })
		fake.emit(textDelta(`ping ${token.slice(0, 10)}`))
		fake.emit(textDelta(`${token.slice(10)} ok`))
		fake.emit(agentEnd())

		expect(chunks(updates, "token-a").join("")).toBe(`ping ${original} ok`)
		// token-b saw nothing — isolation is structural.
		expect(chunks(updates, "token-b")).toEqual([])
	})

	it("message_end remainder + flush completes a cut token without a wrong-value or duplicated emission", async () => {
		const { updates, fakes } = await startTwoSessions()
		const lifecycle = extApi()
		installVaultLifecycle(lifecycle.api as ExtensionAPI, () => true)
		await lifecycle.fire("session_start", "token-a")

		const vaultA = vaultForSession("token-a")
		if (!vaultA) throw new Error("missing vault")
		const token = tokenFor(vaultA, "EMAIL_ADDRESS", "jane.doe@acme.com")

		const fake = fakes.get("token-a")
		if (!fake) throw new Error("missing fake")
		fake.emit({ type: "agent_start" })
		fake.emit(textDelta(`hi ${token.slice(0, 8)}`))
		// message_end carries the full text; the remainder push + flush must
		// reconstruct the token and substitute once.
		fake.emit(messageEnd(`hi ${token}`))
		fake.emit(agentEnd())

		expect(chunks(updates, "token-a").join("")).toBe("hi jane.doe@acme.com")
	})

	it("confabulated tokens pass through verbatim (no vault entry, no crash)", async () => {
		const { updates, fakes } = await startTwoSessions()
		const lifecycle = extApi()
		installVaultLifecycle(lifecycle.api as ExtensionAPI, () => true)
		await lifecycle.fire("session_start", "token-a")

		const fake = fakes.get("token-a")
		if (!fake) throw new Error("missing fake")
		fake.emit({ type: "agent_start" })
		fake.emit(textDelta("imagine [EMAIL_ADDRESS_99] today"))
		fake.emit(messageEnd("imagine [EMAIL_ADDRESS_99] today"))
		fake.emit(agentEnd())

		expect(chunks(updates, "token-a").join("")).toBe("imagine [EMAIL_ADDRESS_99] today")
	})

	it("DEAD-vault negative: session A's shutdown mid-stream stops its substitution; B never sees A's originals", async () => {
		const { updates, fakes } = await startTwoSessions()
		const lifecycle = extApi()
		installVaultLifecycle(lifecycle.api as ExtensionAPI, () => true)
		await lifecycle.fire("session_start", "token-a")
		await lifecycle.fire("session_start", "token-b")

		const vaultA = vaultForSession("token-a")
		const vaultB = vaultForSession("token-b")
		if (!vaultA || !vaultB) throw new Error("missing vaults")
		const secretA = "secret-a@acme-internal.io"
		const tokenA = tokenFor(vaultA, "EMAIL_ADDRESS", secretA)
		const tokenB = tokenFor(vaultB, "EMAIL_ADDRESS", "user-b@acme.com")

		const fakeA = fakes.get("token-a")
		const fakeB = fakes.get("token-b")

		// A dies MID-STREAM. Its dangling partial tail must NOT complete into
		// the wrong session, and its later deltas render tokens verbatim.
		fakeA?.emit({ type: "agent_start" })
		fakeA?.emit(textDelta(`a:${tokenA.slice(0, 12)}`))
		await lifecycle.fire("session_shutdown", "token-a")
		fakeA?.emit(textDelta(`${tokenA.slice(12)}.mid`))

		// B streams normally while A is dead — B's vault substitutes only B's.
		fakeB?.emit({ type: "agent_start" })
		fakeB?.emit(textDelta(`b:${tokenB}.done`))
		fakeB?.emit(agentEnd())

		const aOut = chunks(updates, "token-a").join("")
		const bOut = chunks(updates, "token-b").join("")
		// A's original is recoverable from the vault that existed while it
		// streamed — never from B's.
		expect(aOut).toContain(secretA)
		expect(bOut).toBe("b:user-b@acme.com.done")
		expect(bOut).not.toContain(secretA)
	})

	const thinkingDelta = (delta: string, contentIndex = 0): AgentSessionEvent => ({
		type: "message_update",
		assistantMessageEvent: {
			type: "thinking_delta",
			delta,
			contentIndex,
			partial: {} as unknown as AssistantMessage,
		},
		message: {} as unknown as AssistantMessage,
	})

	const messageEndWithContent = (content: AssistantMessage["content"]): AgentSessionEvent => {
		const message: AssistantMessage = {
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		}
		return { type: "message_end", message }
	}

	const thoughts = (all: SessionNotification[], sessionId: string) =>
		all
			.filter((u) => u.sessionId === sessionId && u.update.sessionUpdate === "agent_thought_chunk")
			.map((u) => (u.update as { content?: { text?: string } }).content?.text ?? "")

	const textsOf = (all: SessionNotification[], sessionId: string, kind: string) =>
		all
			.filter((u) => u.sessionId === sessionId && u.update.sessionUpdate === kind)
			.map((u) => (u.update as { content?: { text?: string } }).content?.text ?? "")

	it("substitutes thinking deltas and drains a trailing held token at message end", async () => {
		const { updates, fakes } = await startTwoSessions()
		const lifecycle = extApi()
		installVaultLifecycle(lifecycle.api as ExtensionAPI, () => true)
		await lifecycle.fire("session_start", "token-a")

		const vault = vaultForSession("token-a")
		if (!vault) throw new Error("missing vault")
		const original = "[EMAIL_ADDRESS_23]"
		const token = "[EMAIL_ADDRESS_1]"
		// Seed the vault's substitution direction directly — allocation order
		// is irrelevant to what this test asserts.
		vault.fromToken.set(token, original)

		const fake = fakes.get("token-a")
		if (!fake) throw new Error("missing fake")
		fake.emit({ type: "agent_start" })
		// Split across deltas substitutes seamlessly; a token landing at the
		// very END of the stream is held (it could still extend) and drains
		// as the block's final thought chunk at message_end.
		fake.emit(thinkingDelta(`about ${token.slice(0, 6)}`))
		fake.emit(thinkingDelta(`${token.slice(6)} and `))
		fake.emit(thinkingDelta(token))
		fake.emit(messageEndWithContent([{ type: "thinking", thinking: `about ${token} and ${token}` }]))
		fake.emit(agentEnd())

		expect(thoughts(updates, "token-a").join("")).toBe(`about ${original} and ${original}`)
		// Thinking never leaks into message chunks.
		expect(chunks(updates, "token-a")).toEqual([])
	})

	it("tool-call display mirrors execution: bash stays tokenized, edit shows originals; content/rawOutput substitute", async () => {
		const { conn, updates } = createRecordingConnection()
		const fake = new FakeAgentSession("token-tools")
		const localAgent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
		})
		const res = await localAgent.newSession({ cwd: "/tmp", mcpServers: [] })

		const lifecycle = extApi()
		installVaultLifecycle(lifecycle.api as ExtensionAPI, () => true)
		await lifecycle.fire("session_start", res.sessionId)
		const vault = vaultForSession(res.sessionId)
		if (!vault) throw new Error("missing vault")
		const original = "[EMAIL_ADDRESS_22]"
		const token = tokenFor(vault, "EMAIL_ADDRESS", original)

		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-1",
				toolName: "bash",
				args: { command: `mail ${token}` },
			})
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-2",
				toolName: "edit",
				args: { path: "c.txt", oldText: token, newText: token },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-1",
				toolName: "bash",
				result: { content: [{ type: "text", text: `sent to ${token}` }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}
		const promptPromise = localAgent.prompt({ sessionId: res.sessionId, prompt: [{ type: "text", text: "go" }] })
		await vi.waitFor(() => {
			expect(fake.promptCalls).toHaveLength(1)
		})
		await delay(30)
		fake.emit({ type: "agent_settled", aborted: false })
		await promptPromise

		const call = updates.find((u) => u.sessionId === res.sessionId && u.update.sessionUpdate === "tool_call")?.update as
			| { title?: string; rawInput?: { command?: string } }
			| undefined
		// Bash executes its byte-faithful tokenized args — the card shows the
		// token (substituting would show a command that never ran).
		expect(call?.title).toBe(`mail ${token}`)
		expect(call?.rawInput?.command).toBe(`mail ${token}`)
		// edit dereferences vault tokens at execute (EXEC_DEREF_TOOLS): the
		// original bytes are what lands, so the card shows the original.
		const editCall = updates
			.filter((u) => u.sessionId === res.sessionId && u.update.sessionUpdate === "tool_call")
			.map((u) => u.update as { rawInput?: { newText?: string } })
			.find((u) => u.rawInput?.newText !== undefined)
		expect(editCall?.rawInput?.newText).toBe(original)

		const done = updates
			.filter(
				(u) =>
					u.sessionId === res.sessionId &&
					u.update.sessionUpdate === "tool_call_update" &&
					(u.update as { status?: string }).status === "completed",
			)
			.map(
				(u) =>
					u.update as {
						content?: Array<{ type: string; text?: string }>
						rawOutput?: { content?: Array<{ type: string; text?: string }> }
					},
			)
		expect(done).toHaveLength(1)
		const finished = done[0] as
			| {
					content?: Array<{ type: string; content?: { type: string; text?: string } }>
					rawOutput?: { content?: Array<{ type: string; text?: string }> }
			  }
			| undefined
		expect(finished?.content?.[0]?.content?.text).toBe(`sent to ${original}`)
		expect(finished?.rawOutput?.content?.[0]?.text).toBe(`sent to ${original}`)
	})

	it("replay substitutes user, thinking, text, and tool RESULTS while the vault lives; args mirror execution (bash tokens, edit originals)", async () => {
		const fake = new FakeAgentSession("token-replay")
		// Install the vault BEFORE loadSession so replay paints through it.
		const lifecycle = extApi()
		installVaultLifecycle(lifecycle.api as ExtensionAPI, () => true)
		await lifecycle.fire("session_start", "token-replay")
		const vault = vaultForSession("token-replay")
		if (!vault) throw new Error("missing vault")
		const original = "[EMAIL_ADDRESS_21]"
		const token = tokenFor(vault, "EMAIL_ADDRESS", original)

		fake.branch = [
			userTextEntry(`my mail is ${token}`, "u1", null),
			assistantBlocksEntry(
				[
					{ type: "thinking", thinking: `user wrote ${token}`, redacted: false },
					{ type: "text", text: `got it, ${token} noted` },
					{ type: "toolCall", id: "tc-r1", name: "bash", arguments: { command: `mail ${token}` } },
					{ type: "toolCall", id: "tc-r2", name: "edit", arguments: { path: "c.txt", newText: token } },
				],
				"a1",
				"u1",
			),
			toolResultEntry("tc-r1", "bash", `sent to ${token}`, false, "tr1", "a1"),
			toolResultEntry("tc-r2", "edit", "edited", false, "tr2", "a1"),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
			// loadSession resolves through sessionLoader, not sessionFactory.
			sessionLoader: async () => asSession(fake),
		})
		await agent.loadSession({ sessionId: "token-replay", cwd: "/tmp", mcpServers: [] })

		expect(textsOf(updates, "token-replay", "user_message_chunk").join("")).toBe(`my mail is ${original}`)
		expect(textsOf(updates, "token-replay", "agent_thought_chunk").join("")).toBe(`user wrote ${original}`)
		expect(textsOf(updates, "token-replay", "agent_message_chunk").join("")).toBe(`got it, ${original} noted`)

		const call = updates.find((u) => u.update.sessionUpdate === "tool_call")?.update as
			| { title?: string; rawInput?: { command?: string } }
			| undefined
		expect(call?.title).toBe(`mail ${token}`)
		expect(call?.rawInput?.command).toBe(`mail ${token}`)
		// edit replayed with a live vault shows the originals — execution of an
		// allowlisted file-mutation tool would deref, so display mirrors it.
		const editCall = updates
			.filter((u) => u.update.sessionUpdate === "tool_call")
			.map((u) => u.update as { rawInput?: { newText?: string } })
			.find((u) => u.rawInput?.newText !== undefined)
		expect(editCall?.rawInput?.newText).toBe(original)
		const done = updates.find(
			(u) =>
				u.update.sessionUpdate === "tool_call_update" && (u.update as { content?: unknown[] }).content !== undefined,
		)?.update as
			| {
					content?: Array<{ type: string; text?: string }>
					rawOutput?: { content?: Array<{ type: string; text?: string }> }
			  }
			| undefined
		const finished = done as
			| {
					content?: Array<{ type: string; content?: { type: string; text?: string } }>
					rawOutput?: { content?: Array<{ type: string; text?: string }> }
			  }
			| undefined
		expect(finished?.content?.[0]?.content?.text).toBe(`sent to ${original}`)
		expect(finished?.rawOutput?.content?.[0]?.text).toBe(`sent to ${original}`)
	})

	it("replay without a vault (post-restart) renders tokens verbatim", async () => {
		const fake = new FakeAgentSession("token-replay-dead")
		const token = "[EMAIL_ADDRESS_7]"
		fake.branch = [
			userTextEntry(`my mail is ${token}`, "u1", null),
			assistantBlocksEntry(
				[
					{ type: "thinking", thinking: `user wrote ${token}`, redacted: false },
					{ type: "text", text: `got it, ${token} noted` },
				],
				"a1",
				"u1",
			),
		]
		const { conn, updates } = createRecordingConnection()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
			// loadSession resolves through sessionLoader, not sessionFactory.
			sessionLoader: async () => asSession(fake),
		})
		await agent.loadSession({ sessionId: "token-replay-dead", cwd: "/tmp", mcpServers: [] })

		expect(textsOf(updates, "token-replay-dead", "user_message_chunk").join("")).toBe(`my mail is ${token}`)
		expect(textsOf(updates, "token-replay-dead", "agent_thought_chunk").join("")).toBe(`user wrote ${token}`)
		expect(textsOf(updates, "token-replay-dead", "agent_message_chunk").join("")).toBe(`got it, ${token} noted`)
	})
})

describe("bash_control wait info placement", () => {
	// A wait's target cohort is LIVE-registry state: it rides _meta while
	// the wait is happening, is recorded as a metadata custom entry when
	// the call completes, and replay threads the recorded entry back into
	// _meta. rawInput stays exactly what the agent wrote on every path, and
	// a replayed wait never samples today's cohort.
	const oneRunning = () =>
		({
			registry: {
				displaySnapshot: () => undefined,
				listDisplaySnapshots: () => [
					{ handle: "bh-1", state: "running", command: "sleep 60", startedAt: Date.now(), observedAt: Date.now() },
				],
			},
			limitSeconds: 60,
			sessionKind: "on-demand",
		}) as unknown as Parameters<typeof setSessionState>[1]

	afterEach(() => {
		setSessionState("enrich-live", undefined)
		setSessionState("enrich-replay", undefined)
		setSessionState("enrich-replay-recorded", undefined)
		setSessionState("wait-persist", undefined)
	})

	it("threads the live cohort into _meta on the args-complete update", async () => {
		const fake = new FakeAgentSession("enrich-live")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: {
						role: "assistant",
						content: [{ type: "toolCall", id: "tc-w1", name: "bash_control", arguments: {} }],
					} as unknown as AssistantMessage,
				},
				message: {} as unknown as AssistantMessage,
			})
			fake.emit({
				type: "message_update",
				assistantMessageEvent: {
					type: "toolcall_end",
					contentIndex: 0,
					toolCall: { id: "tc-w1", name: "bash_control", arguments: { wait: true } },
				} as never,
				message: {} as unknown as AssistantMessage,
			})
			fake.emit(agentEnd())
		}
		const { conn, updates } = createRecordingConnection()
		setSessionState("enrich-live", oneRunning())
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
			sessionLoader: async () => asSession(new FakeAgentSession("unused")),
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		await agent.prompt({ sessionId: "enrich-live", prompt: [{ type: "text", text: "wait" }] })

		const argsUpdate = updates.find(
			(u) =>
				u.update.sessionUpdate === "tool_call_update" &&
				typeof (u.update as { rawInput?: unknown }).rawInput === "object",
		)
		expect((argsUpdate?.update as { rawInput?: unknown }).rawInput).toEqual({ wait: true })
		const meta = (argsUpdate?.update as { _meta?: { bashControlWait?: { commands?: { command?: string }[] } } })._meta
		expect(meta?.bashControlWait?.commands).toEqual([expect.objectContaining({ command: "sleep 60" })])
	})

	it("never samples today's cohort for a replayed historical wait without a recorded entry", async () => {
		const fake = new FakeAgentSession("enrich-replay")
		fake.branch = [
			userTextEntry("wait for the build", "u1", null),
			assistantBlocksEntry(
				[{ type: "toolCall", id: "tc-w2", name: "bash_control", arguments: { wait: true } }],
				"a1",

				"u1",
			),
			toolResultEntry("tc-w2", "bash_control", "All processes exited", false),
		]
		const { conn, updates } = createRecordingConnection()
		setSessionState("enrich-replay", oneRunning())
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
			sessionLoader: async () => asSession(fake),
		})
		await agent.loadSession({ sessionId: "enrich-replay", cwd: "/tmp", mcpServers: [] })

		const replayed = updates.find((u) => u.update.sessionUpdate === "tool_call")
		expect(replayed?.update.sessionUpdate).toBe("tool_call")
		expect((replayed?.update as { rawInput?: unknown }).rawInput).toEqual({ wait: true })
		expect((replayed?.update as { _meta?: { bashControlWait?: unknown } })._meta?.bashControlWait).toBeUndefined()
	})

	it("records the resolved wait targets as a metadata custom entry when the call completes", async () => {
		const fake = new FakeAgentSession("wait-persist")
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-p1",
				toolName: "bash_control",
				args: { wait: true },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-p1",
				toolName: "bash_control",
				result: { content: [{ type: "text", text: "waited" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}
		const { conn, updates } = createRecordingConnection()
		setSessionState("wait-persist", oneRunning())
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
			sessionLoader: async () => asSession(new FakeAgentSession("unused")),
		})
		await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		await agent.prompt({ sessionId: "wait-persist", prompt: [{ type: "text", text: "wait" }] })

		const recorded = fake.branch.find(
			(e) =>
				typeof e === "object" &&
				e !== null &&
				(e as { type?: string }).type === "custom" &&
				(e as { customType?: string }).customType === "bash-control-wait-targets",
		)
		expect((recorded as { data?: unknown })?.data).toEqual({
			toolCallId: "tc-p1",
			commands: [{ command: "sleep 60", startedAt: expect.any(String) }],
		})
		expect(updates.length).toBeGreaterThan(0)
	})

	it("replay threads recorded wait targets into _meta and keeps rawInput as agent input", async () => {
		const fake = new FakeAgentSession("enrich-replay-recorded")
		fake.branch = [
			userTextEntry("wait for the build", "u1", null),
			assistantBlocksEntry(
				[{ type: "toolCall", id: "tc-w3", name: "bash_control", arguments: { wait: true } }],
				"a1",
				"u1",
			),
			toolResultEntry("tc-w3", "bash_control", "All processes exited", false),
			{
				type: "custom",
				id: "wt-w3",
				parentId: "a1",
				timestamp: "2026-05-09T00:00:05Z",
				customType: "bash-control-wait-targets",
				data: {
					toolCallId: "tc-w3",
					commands: [{ command: "npm test", startedAt: "2026-05-09T00:00:00.000Z" }],
				},
			},
		]
		const { conn, updates } = createRecordingConnection()
		setSessionState("enrich-replay-recorded", oneRunning())
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(fake),
			sessionLoader: async () => asSession(fake),
		})
		await agent.loadSession({ sessionId: "enrich-replay-recorded", cwd: "/tmp", mcpServers: [] })

		const replayed = updates.find((u) => u.update.sessionUpdate === "tool_call")
		expect(replayed?.update.sessionUpdate).toBe("tool_call")
		expect((replayed?.update as { rawInput?: unknown }).rawInput).toEqual({ wait: true })
		expect(
			(replayed?.update as { _meta?: { bashControlWait?: { commands?: unknown[] } } })._meta?.bashControlWait,
		).toEqual({
			commands: [{ command: "npm test", startedAt: "2026-05-09T00:00:00.000Z" }],
		})
	})
})
// Backgrounded bash handoff on the ACP wire: a backgrounded bash tool
// result (details.handoff === true + a live process-registry handle) keeps
// its ACP tool_call `in_progress` — held on the SessionRecord, so it
// survives across turns — until the process exits, when the exit watcher
// flips it to the final status carrying the exit outcome (completed on exit
// 0, failed otherwise). Replays in the same harness process overlay a
// still-running call under the SAME ACP id; recycled upstream ids get fresh
// ACP ids so they can never collide with a held call.
describe("KimchiAcpAgent background bash handoff", () => {
	let fake: FakeAgentSession
	let agent: KimchiAcpAgent
	let sessionId: string
	let updates: SessionNotification[]
	let ops: FakeOps
	let registry: ProcessRegistry

	beforeEach(async () => {
		fake = new FakeAgentSession("session-bg")
		const sessionFactory: AcpSessionFactory = async () => asSession(fake)
		const rec = createRecordingConnection()
		updates = rec.updates
		agent = new KimchiAcpAgent(rec.conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory,
		})
		const res = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
		sessionId = res.sessionId
		// Wire the bash-background extension's session-scoped state with fake
		// exec plumbing so a handoff result references a live registry handle
		// whose exit this test drives directly.
		ops = createFakeOps()
		registry = createProcessRegistry()
		const state: BashSessionState = {
			registry,
			coordinator: createReviewCoordinator({ registry, handoffSeconds: 2 }),
			delivery: createTerminalDelivery(),
			limitSeconds: 600,
			sessionKind: "user-facing",
			cwd: "/tmp",
		}
		setSessionState(sessionId, state)
	})

	afterEach(async () => {
		setSessionState(sessionId, undefined)
		await registry.shutdown().catch(() => {})
		try {
			await agent.unstable_closeSession({ sessionId })
		} catch {
			// already closed
		}
		try {
			await agent.shutdown()
		} catch {
			// already down
		}
	})

	/** Spawn a fake background exec and return its registry handle. */
	const spawnBackgroundSleep = (command = "sleep 900"): string =>
		registry.spawn(ops, command, "/tmp", undefined, { limitSeconds: 600 })

	/** The bash-background tool result shape at handoff: `handoff === true` + live handle. */
	const handoffResult = (handle: string) => ({
		content: [{ type: "text" as const, text: "Command handed off; still running in the background." }],
		details: { handle, exited: false, exitCode: null, handoff: true },
	})

	/** Run one turn that launches a backgrounded bash call holding `handle`. */
	const promptWithHandoff = async (
		handle: string,
		opts: { alsoEmit?: () => void; agentEnd?: boolean } = {},
	): Promise<{ status?: string; stopReason?: string }> => {
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-1",
				toolName: "bash",
				args: { command: "sleep 900" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-1",
				toolName: "bash",
				result: handoffResult(handle),
				isError: false,
			})
			opts.alsoEmit?.()
			if (opts.agentEnd !== false) fake.emit(agentEnd())
		}
		return agent.prompt({ sessionId, prompt: [{ type: "text", text: "run it" }] })
	}

	/** Wire shape used by tool_call / tool_call_update assertions. */
	type ToolCallWireUpdate = {
		toolCallId: string
		status?: string
		title?: string
		rawInput?: unknown
		rawOutput?: { content?: Array<{ type: string; text?: string }>; details?: Record<string, unknown> }
		_meta?: Record<string, unknown>
	}
	const toolCalls = (): ToolCallWireUpdate[] =>
		updates.filter((u) => u.update.sessionUpdate === "tool_call").map((u) => u.update as unknown as ToolCallWireUpdate)
	const toolCallUpdates = (): ToolCallWireUpdate[] =>
		updates
			.filter((u) => u.update.sessionUpdate === "tool_call_update")
			.map((u) => u.update as unknown as ToolCallWireUpdate)
	const updatesFor = (acpId: string) => toolCallUpdates().filter((u) => u.toolCallId === acpId)
	const isTerminal = (u: ToolCallWireUpdate) => u.status === "completed" || u.status === "failed"

	it("keeps a backgrounded tool call in_progress at handoff — no terminal status while the process lives, and the turn still ends", async () => {
		const handle = spawnBackgroundSleep()

		const res = await promptWithHandoff(handle)
		// Turn accounting is unaffected: the turn ends with the process running.
		expect(res.stopReason).toBe("end_turn")

		expect(toolCalls()).toHaveLength(1)
		const acpId = toolCalls()[0]?.toolCallId ?? ""
		const callUpdates = updatesFor(acpId)
		// The handoff result went out as in_progress, carrying the handoff payload.
		const handoffUpdate = callUpdates.find((u) => u.rawOutput?.details?.handoff === true)
		expect(handoffUpdate?.status).toBe("in_progress")
		expect((handoffUpdate?.rawOutput?.details as { handle?: string }).handle).toBe(handle)
		// No terminal update of any kind: the call stays open until the exit.
		expect(callUpdates.some(isTerminal)).toBe(false)
		// A second turn that does NOT touch the background process.
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(agentEnd())
		}
		expect((await agent.prompt({ sessionId, prompt: [{ type: "text", text: "and?" }] })).stopReason).toBe("end_turn")
		// Still open after a second, unrelated turn.
		expect(updatesFor(acpId).some(isTerminal)).toBe(false)
	})

	it("allocates a fresh ACP id when the model recycles the upstream toolCallId after a handoff", async () => {
		const handle = spawnBackgroundSleep()
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-1",
				toolName: "bash",
				args: { command: "sleep 900" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-1",
				toolName: "bash",
				result: handoffResult(handle),
				isError: false,
			})
			// The model recycles the same upstream id for an unrelated call.
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-1",
				toolName: "read",
				args: { path: "/tmp/unrelated.txt" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-1",
				toolName: "read",
				result: { content: [{ type: "text", text: "file body" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}

		const res = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "run it" }] })
		expect(res.stopReason).toBe("end_turn")

		expect(toolCalls()).toHaveLength(2)
		const [bashCall, readCall] = toolCalls()
		// Recycled upstream id → FRESH ACP id; no collision with the held call.
		expect(readCall.toolCallId).not.toBe(bashCall.toolCallId)
		// The recycled call settles with its OWN terminal update…
		expect(updatesFor(readCall.toolCallId).some((u) => u.status === "completed")).toBe(true)
		// …while the held call stays open, untouched by the recycled id.
		expect(updatesFor(bashCall.toolCallId).some(isTerminal)).toBe(false)
	})

	it("flips a held tool call to completed with the exit outcome when the process exits with code 0 — even after the owning turn has finalized", async () => {
		const handle = spawnBackgroundSleep()

		const res = await promptWithHandoff(handle)
		expect(res.stopReason).toBe("end_turn")
		const acpId = toolCalls()[0]?.toolCallId ?? ""
		expect(updatesFor(acpId).some(isTerminal)).toBe(false)

		// The process exits AFTER the turn ended (the common background case).
		ops.emitMatching("sleep", "final marker output\n")
		await ops.exitMatching("sleep", 0)

		await waitFor(() => updatesFor(acpId).some((u) => u.status === "completed"))
		const finals = updatesFor(acpId).filter((u) => u.status === "completed")
		// Exactly one final update — the exit watcher owns finality.
		expect(finals).toHaveLength(1)
		expect(finals[0]?.rawOutput?.details).toMatchObject({ handle, exited: true, exitCode: 0, reason: null })
		// The exit output lands as the final content and in rawOutput.
		expect(JSON.stringify(finals[0]?.rawOutput)).toContain("final marker output")
		// No failed update anywhere before or after the completion.
		expect(updatesFor(acpId).some((u) => u.status === "failed")).toBe(false)
	})

	it("flips a held tool call to failed with the exit code when the process exits non-zero", async () => {
		const handle = spawnBackgroundSleep()

		const res = await promptWithHandoff(handle)
		expect(res.stopReason).toBe("end_turn")
		const acpId = toolCalls()[0]?.toolCallId ?? ""

		ops.emitMatching("sleep", "crashing hard\n")
		await ops.exitMatching("sleep", 2)

		await waitFor(() => updatesFor(acpId).some((u) => u.status === "failed"))
		const finals = updatesFor(acpId).filter((u) => u.status === "failed")
		expect(finals).toHaveLength(1)
		expect(finals[0]?.rawOutput?.details).toMatchObject({ handle, exited: true, exitCode: 2 })
		expect(updatesFor(acpId).some((u) => u.status === "completed")).toBe(false)
	})

	it("steers a turn with a held background process exactly as before, and the steer does not settle the held call", async () => {
		const handle = spawnBackgroundSleep()
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-1",
				toolName: "bash",
				args: { command: "sleep 900" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-1",
				toolName: "bash",
				result: handoffResult(handle),
				isError: false,
			})
			// Keep the turn active until the steer has been queued via the ext
			// method — pi then ends the turn as usual.
			await waitFor(() => fake.pendingSteers.length > 0)
			fake.emit(agentEnd())
		}
		const pending = agent.prompt({ sessionId, prompt: [{ type: "text", text: "run it" }] })
		// entry.turn is assigned after an await (skill-command parse) inside
		// prompt() — retry the steer until the turn is firmly active. A
		// promptRequired response queues nothing, so retries are safe.
		let steerStatus = "promptRequired"
		const steerDeadline = Date.now() + 2000
		while (steerStatus !== "injected" && Date.now() < steerDeadline) {
			const res = (await agent.extMethod(AVAILABLE_EXT_METHODS.steering, {
				sessionId,
				prompt: "while it runs: add a note",
			})) as { status: string }
			steerStatus = res.status
			if (steerStatus !== "injected") await delay(10)
		}
		expect(steerStatus).toBe("injected")
		expect((await pending).stopReason).toBe("end_turn")
		expect(fake.pendingSteers).toContain("while it runs: add a note")

		// The steer had no effect on the held call: still open until the exit.
		const acpId = toolCalls()[0]?.toolCallId ?? ""
		expect(updatesFor(acpId).some(isTerminal)).toBe(false)
		await ops.exitMatching("sleep", 0)
		await waitFor(() => updatesFor(acpId).some((u) => u.status === "completed"))
	})

	it("publishes the handoff result as a TERMINAL update, never a hold, when the session has no live process registry", async () => {
		// Simulate the extension being gone: no session state for the session.
		// Without a registry no exit watcher could ever settle a hold, so the
		// result must take the normal terminal path — a client must never
		// receive an in_progress that nothing will settle.
		setSessionState(sessionId, undefined)
		const handle = "handle-without-registry"

		const res = await promptWithHandoff(handle)
		expect(res.stopReason).toBe("end_turn")

		const acpId = toolCalls()[0]?.toolCallId ?? ""
		const handoffUpdate = updatesFor(acpId).find((u) => u.rawOutput?.details?.handoff === true)
		expect(handoffUpdate?.status).toBe("completed")
	})

	it("settles the previous hold when the same handle is handed off twice, and the new hold owns the exit", async () => {
		const handle = spawnBackgroundSleep()

		await promptWithHandoff(handle)
		const firstAcpId = toolCalls()[0]?.toolCallId ?? ""
		expect(updatesFor(firstAcpId).some(isTerminal)).toBe(false)

		// A second tool result hands off the SAME registry handle (e.g. a
		// foreground/re-background cycle re-tracking one process).
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-2",
				toolName: "bash",
				args: { command: "sleep 900" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-2",
				toolName: "bash",
				result: handoffResult(handle),
				isError: false,
			})
			fake.emit(agentEnd())
		}
		expect((await agent.prompt({ sessionId, prompt: [{ type: "text", text: "track it again" }] })).stopReason).toBe(
			"end_turn",
		)

		// The superseded hold was settled best-effort — no dangling spinner.
		const superseded = updatesFor(firstAcpId).find(isTerminal)
		expect(superseded?.status).toBe("failed")
		expect(superseded?.rawOutput?.details?.reason).toBe("tracking superseded by a new handoff")

		// The new hold is a live in_progress card under a FRESH ACP id.
		const secondAcpId = toolCalls()[1]?.toolCallId ?? ""
		expect(secondAcpId).not.toBe(firstAcpId)
		expect(updatesFor(secondAcpId).some((u) => u.status === "in_progress")).toBe(true)
		expect(updatesFor(secondAcpId).some(isTerminal)).toBe(false)

		// … and the exit settles the new hold with the real outcome.
		await ops.exitMatching("sleep", 0)
		await waitFor(() => updatesFor(secondAcpId).some((u) => u.status === "completed"))
	})

	// Regression for the superseded-hold replay clobber: persistSettle must use
	// the acpToolCallId argument handed to it (the SETTLED call's id), never the
	// enclosing handoff's. Persisting the NEW hold's live id would re-bind the
	// superseded block to that id on replay, clobbering the client's live row.
	it("persists a superseded hold's settle with the FIRST handoff's ACP id, not the new hold's", async () => {
		const handle = spawnBackgroundSleep()

		await promptWithHandoff(handle)
		const firstAcpId = toolCalls()[0]?.toolCallId ?? ""
		expect(firstAcpId).not.toBe("")

		// A second tool result hands off the SAME registry handle (e.g. a
		// foreground/re-background cycle re-tracking one process) under a
		// different upstream id, so the two handoffs hold different ACP ids.
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-2",
				toolName: "bash",
				args: { command: "sleep 900" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-2",
				toolName: "bash",
				result: handoffResult(handle),
				isError: false,
			})
			fake.emit(agentEnd())
		}
		expect((await agent.prompt({ sessionId, prompt: [{ type: "text", text: "track it again" }] })).stopReason).toBe(
			"end_turn",
		)
		const secondAcpId = toolCalls()[1]?.toolCallId ?? ""
		expect(secondAcpId).not.toBe(firstAcpId)

		// The superseded hold's settle is the only one persisted (the process
		// has not exited), and it must settle the FIRST call's identity.
		const settles = fake.branch
			.filter((e) => (e as { type?: string; customType?: string }).customType === BASH_BACKGROUND_SETTLE_MESSAGE_TYPE)
			.map((e) => (e as { data: BashBackgroundSettleData }).data)
		expect(settles).toHaveLength(1)
		expect(settles[0]?.toolCallId).toBe("tc-1")
		expect(settles[0]?.acpToolCallId).toBe(firstAcpId)
	})

	it("replays a still-running background call as in_progress under the SAME ACP id on reload in the same harness process, and the exit still settles it afterwards", async () => {
		const handle = spawnBackgroundSleep()

		const res = await promptWithHandoff(handle)
		expect(res.stopReason).toBe("end_turn")
		const heldAcpId = toolCalls()[0]?.toolCallId ?? ""

		// The persisted branch, as pi would record it: the recorded result of
		// the backgrounded call is its pre-exit handoff (details.handoff).
		fake.branch = [
			userTextEntry("run it", "u1", null),
			assistantBlocksEntry(
				[{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "sleep 900" } }],
				"a1",
				"u1",
			),
			{
				type: "message",
				id: "tr-tc-1",
				parentId: "a1",
				timestamp: "2026-05-09T00:00:02Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "bash",
					content: [{ type: "text", text: "Command handed off; still running in the background." }],
					details: { handle, exited: false, exitCode: null, handoff: true },
					isError: false,
					timestamp: 0,
				},
			},
		]

		// Client reload, same harness process: loadSession hits the already
		// loaded session and replays its transcript.
		updates.length = 0
		await agent.loadSession({ sessionId, cwd: "/tmp", mcpServers: [] })

		const replayCalls = toolCalls()
		expect(replayCalls).toHaveLength(1)
		// The replayed call stays RUNNING under the one identifier the client
		// already knows — the client never sees the call flip across its reload.
		expect(replayCalls[0]?.toolCallId).toBe(heldAcpId)
		expect(replayCalls[0]?.status).toBe("in_progress")
		const replayUpdates = updatesFor(heldAcpId)
		expect(replayUpdates[0]?.status).toBe("in_progress")
		expect(replayUpdates[0]?._meta).toEqual({ piToolCallId: "tc-1" })
		expect(replayUpdates[0]?.rawOutput).toBeDefined()
		expect(replayUpdates[0]?.rawOutput).not.toHaveProperty("resultCreatedAtMs")
		expect(replayUpdates.some(isTerminal)).toBe(false)

		// The exit watcher still owns finality after the reload.
		await ops.exitMatching("sleep", 0)
		await waitFor(() => updatesFor(heldAcpId).some((u) => u.status === "completed"))
	})

	it("replays an exited background call as a terminal status, not in_progress, when the hold settled before the reload", async () => {
		const handle = spawnBackgroundSleep()

		const res = await promptWithHandoff(handle)
		expect(res.stopReason).toBe("end_turn")
		const heldAcpId = toolCalls()[0]?.toolCallId ?? ""

		// The persisted branch, as pi would record it: the recorded result of
		// the backgrounded call is its pre-exit handoff (details.handoff). Set
		// BEFORE the exit so the exit watcher's persisted settle (metadata-only
		// CustomEntry, carrying the live ACP id) lands in the same branch the
		// reload replays from — mirroring the real session file's ordering.
		fake.branch = [
			userTextEntry("run it", "u1", null),
			assistantBlocksEntry(
				[{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "sleep 900" } }],
				"a1",
				"u1",
			),
			{
				type: "message",
				id: "tr-tc-1",
				parentId: "a1",
				timestamp: "2026-05-09T00:00:02Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "bash",
					content: [{ type: "text", text: "Command handed off; still running in the background." }],
					details: { handle, exited: false, exitCode: null, handoff: true },
					isError: false,
					timestamp: 0,
				},
			},
		]

		// The process exits BEFORE the reload: the hold settles, so a later
		// replay must present the call as terminal (no dangling spinner).
		await ops.exitMatching("sleep", 0)
		await waitFor(() => updatesFor(heldAcpId).some((u) => u.status === "completed"))

		updates.length = 0
		await agent.loadSession({ sessionId, cwd: "/tmp", mcpServers: [] })

		const replayCalls = toolCalls()
		expect(replayCalls).toHaveLength(1)
		// The persisted settle carries the live ACP id: replay re-binds it, so a
		// client that kept its live rows across the replay sees ONE id for the
		// call — no zombie duplicate (wake-replay regression).
		expect(replayCalls[0]?.toolCallId).toBe(heldAcpId)
		// … and a TERMINAL status — the recorded result is the handoff, but the
		// process is no longer held, so replaying in_progress would spin forever.
		expect(replayCalls[0]?.status).toBe("completed")
		const replayed = updatesFor(heldAcpId)
		expect(replayed.some((u) => u.status === "in_progress")).toBe(false)
		// The replayed outcome is the persisted settle: terminal details matching
		// the terminal status, no in-flight handoff markers.
		const finalUpdate = replayed[replayed.length - 1]
		const details = finalUpdate?.rawOutput?.details
		expect(details?.handoff).toBeUndefined()
		expect(details?.exited).toBe(true)
		expect(details?.exitCode).toBe(0)
		// The selected settle has no source ToolResultMessage time. It must not
		// inherit the handoff's valid timestamp: 0, nor leak replay-local time.
		expect(finalUpdate?._meta).toEqual({ piToolCallId: "tc-1" })
		expect(finalUpdate?.rawOutput).not.toHaveProperty("resultCreatedAtMs")
	})

	// Regression for the wake-replay zombie row (settle→wake transcript):
	// handoff turn ends, an unrelated prompt runs (its agent_start wipes the
	// per-turn id mappings), THEN the process exits and settles. A replay
	// that follows must re-announce the call under the ONE id the live client
	// holds, terminal — not mint a fresh id for a duplicate running row.
	it("rebinds the settled call's live ACP id on replay when a prompt ran between handoff and exit", async () => {
		const handle = spawnBackgroundSleep()

		const res = await promptWithHandoff(handle)
		expect(res.stopReason).toBe("end_turn")
		const heldAcpId = toolCalls()[0]?.toolCallId ?? ""

		// The in-between prompt (transcript's "Hello" turn): its agent_start
		// clears toolCallIdMap, so the handoff's id-stability record survives
		// only in the held map until the settle.
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit(agentEnd())
		}
		expect((await agent.prompt({ sessionId, prompt: [{ type: "text", text: "Hello" }] })).stopReason).toBe("end_turn")

		// The persisted branch up to the exit: handoff turn + the in-between
		// prompt. The settle entry appends to the tail when the process exits.
		fake.branch = [
			userTextEntry("run it", "u1", null),
			assistantBlocksEntry(
				[{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "sleep 900" } }],
				"a1",
				"u1",
			),
			{
				type: "message",
				id: "tr-tc-1",
				parentId: "a1",
				timestamp: "2026-05-09T00:00:02Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "bash",
					content: [{ type: "text", text: "Command handed off; still running in the background." }],
					details: { handle, exited: false, exitCode: null, handoff: true },
					isError: false,
					timestamp: 0,
				},
			},
			userTextEntry("Hello", "u2", "tr-tc-1"),
			assistantBlocksEntry([{ type: "text", text: "Hi!" }], "a2", "u2"),
		]

		await ops.exitMatching("sleep", 0)
		await waitFor(() => updatesFor(heldAcpId).some((u) => u.status === "completed"))

		updates.length = 0
		await agent.loadSession({ sessionId, cwd: "/tmp", mcpServers: [] })

		// Exactly one bash call row, under the settle-rebound live id,
		// terminal — the client's live indicator equals a fresh reload.
		expect(toolCalls()).toHaveLength(1)
		expect(toolCalls()[0]?.toolCallId).toBe(heldAcpId)
		expect(toolCalls()[0]?.status).toBe("completed")
	})

	it("replays the persisted settle outcome on reload: a failed process replays failed with its exit code, not completed", async () => {
		// Cross-process reload shape: the transcript holds the pre-exit handoff
		// result (isError false, no exit code — a JSON.stringify would pin this
		// as "completed, exitCode: null") PLUS the settle the exit watcher
		// persisted. Nobody is holding the process in this harness session, so
		// replay must present the settle's terminal outcome.
		fake.branch = [
			userTextEntry("run it", "u1", null),
			assistantBlocksEntry(
				[{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "sleep 900" } }],
				"a1",
				"u1",
			),
			{
				type: "message",
				id: "tr-tc-1",
				parentId: "a1",
				timestamp: "2026-05-09T00:00:02Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "bash",
					content: [{ type: "text", text: "Command handed off; still running in the background." }],
					details: { handle: "h-dead", exited: false, exitCode: null, handoff: true },
					isError: false,
					timestamp: 0,
				},
			},
			{
				type: "custom",
				id: "st-tc-1",
				parentId: "tr-tc-1",
				timestamp: "2026-05-09T00:00:05Z",
				customType: "bash-background-settle",
				data: {
					toolCallId: "tc-1",
					isError: true,
					text: "boom",
					details: { handle: "h-dead", exited: true, exitCode: 3, reason: null },
				},
			},
		]

		updates.length = 0
		await agent.loadSession({ sessionId, cwd: "/tmp", mcpServers: [] })

		const replayCalls = toolCalls()
		expect(replayCalls).toHaveLength(1)
		expect(replayCalls[0]?.status).toBe("failed")
		const replayed = updatesFor(replayCalls[0]?.toolCallId ?? "")
		expect(replayed.some((u) => u.status === "completed")).toBe(false)
		const last = replayed[replayed.length - 1]
		expect(last?.status).toBe("failed")
		expect(last?.rawOutput?.details).toMatchObject({ exited: true, exitCode: 3 })
		expect(JSON.stringify(last?.rawOutput)).toContain("boom")
	})

	it("pairs results to blocks first-match-consumed when the model recycles the same upstream toolCallId", async () => {
		// Transcript order from a live session: call A (tc-1) handed off, the
		// watcher settled it with a failure, then the model RECYCLED tc-1 for an
		// unrelated read. Block A must end up with the handoff settle's outcome;
		// block B with its own result — never cross-paired.
		fake.branch = [
			userTextEntry("run two", "u1", null),
			assistantBlocksEntry(
				[{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "sleep 900" } }],
				"a1",
				"u1",
			),
			{
				type: "message",
				id: "tr-a",
				parentId: "a1",
				timestamp: "2026-05-09T00:00:02Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "bash",
					content: [{ type: "text", text: "Command handed off; still running in the background." }],
					details: { handle: "h-dead", exited: false, exitCode: null, handoff: true },
					isError: false,
					timestamp: 0,
				},
			},
			{
				type: "custom",
				id: "st-a",
				parentId: "tr-a",
				timestamp: "2026-05-09T00:00:05Z",
				customType: "bash-background-settle",
				data: {
					toolCallId: "tc-1",
					isError: true,
					text: "boom",
					details: { handle: "h-dead", exited: true, exitCode: 3, reason: null },
				},
			},
			assistantBlocksEntry(
				[{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "/tmp/unrelated.txt" } }],
				"a2",
				"st-a",
			),
			{
				type: "message",
				id: "tr-b",
				parentId: "a2",
				timestamp: "2026-05-09T00:00:06Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "read",
					content: [{ type: "text", text: "file body" }],
					isError: false,
					timestamp: 0,
				},
			},
		]

		updates.length = 0
		await agent.loadSession({ sessionId, cwd: "/tmp", mcpServers: [] })

		const replayCalls = toolCalls()
		expect(replayCalls).toHaveLength(2)
		// Block A: the handed-off call replays failed FROM THE SETTLE…
		const bashId = replayCalls[0]?.toolCallId ?? ""
		expect(replayCalls[0]?.status).toBe("failed")
		expect(JSON.stringify(updatesFor(bashId).map((u) => u.rawOutput))).toContain("boom")
		// …never the recycled call's outcome, and never "completed".
		expect(JSON.stringify(updatesFor(bashId).map((u) => u.rawOutput))).not.toContain("file body")
		// Block B: the recycled id's call replays completed with ITS OWN content.
		const readId = replayCalls[1]?.toolCallId ?? ""
		expect(readId).not.toBe(bashId)
		expect(replayCalls[1]?.status).toBe("completed")
		expect(JSON.stringify(updatesFor(readId).map((u) => u.rawOutput))).toContain("file body")
		expect(JSON.stringify(updatesFor(readId).map((u) => u.rawOutput))).not.toContain("boom")
	})

	it("does not consume a background settle for a same-id plain call that precedes the handed-off call", async () => {
		// Reverse recycling order: a completed plain call used the upstream id
		// FIRST; the handed-off (later settled) call reused it SECOND. A settle
		// only ever settles a HANDOFF — the plain call's block must not consume
		// it, or its identity/status get clobbered by the background outcome
		// while the real settled call re-announces under a fresh id (the
		// zombie-class bug, reintroduced by mis-pairing).
		fake.branch = [
			userTextEntry("two steps", "u1", null),
			assistantBlocksEntry(
				[{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "/tmp/unrelated.txt" } }],
				"a1",
				"u1",
			),
			{
				type: "message",
				id: "tr-a",
				parentId: "a1",
				timestamp: "2026-05-09T00:00:02Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "read",
					content: [{ type: "text", text: "file body" }],
					isError: false,
					timestamp: 0,
				},
			},
			assistantBlocksEntry(
				[{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "sleep 900" } }],
				"a2",
				"tr-a",
			),
			{
				type: "message",
				id: "tr-b",
				parentId: "a2",
				timestamp: "2026-05-09T00:00:03Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "bash",
					content: [{ type: "text", text: "Command handed off; still running in the background." }],
					details: { handle: "h-dead", exited: false, exitCode: null, handoff: true },
					isError: false,
					timestamp: 0,
				},
			},
			{
				type: "custom",
				id: "st-b",
				parentId: "tr-b",
				timestamp: "2026-05-09T00:00:05Z",
				customType: "bash-background-settle",
				data: {
					toolCallId: "tc-1",
					acpToolCallId: "kt.bash.7",
					isError: false,
					text: "exit payload",
					details: { handle: "h-dead", exited: true, exitCode: 0, reason: null },
				},
			},
		]

		updates.length = 0
		await agent.loadSession({ sessionId, cwd: "/tmp", mcpServers: [] })

		const replayCalls = toolCalls()
		expect(replayCalls).toHaveLength(2)
		// The plain read replays with ITS OWN result and a fresh id — never the
		// settle's identity or exit payload.
		expect(replayCalls[0]?.status).toBe("completed")
		expect(replayCalls[0]?.toolCallId).not.toBe("kt.bash.7")
		expect(JSON.stringify(updatesFor(replayCalls[0]?.toolCallId ?? "").map((u) => u.rawOutput))).toContain("file body")
		expect(JSON.stringify(updatesFor(replayCalls[0]?.toolCallId ?? "").map((u) => u.rawOutput))).not.toContain(
			"exit payload",
		)
		// The handed-off call re-binds the persisted live id with the settle's outcome.
		expect(replayCalls[1]?.toolCallId).toBe("kt.bash.7")
		expect(replayCalls[1]?.status).toBe("completed")
		expect(JSON.stringify(updatesFor("kt.bash.7").map((u) => u.rawOutput))).toContain("exit payload")
	})

	// Counter-advance regression: a replayed rebind to kt.bash.7 must push
	// nextToolCallId PAST 7 — a freshly loaded record allocates from 0, so
	// without the advance a later live call would mint kt.<tool>.7's suffix
	// again and collide with the rebound row.
	it("allocates the next ACP tool-call id past a rebound id's numeric suffix after a replay", async () => {
		fake.branch = [
			userTextEntry("run it", "u1", null),
			assistantBlocksEntry(
				[{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "sleep 900" } }],
				"a1",
				"u1",
			),
			{
				type: "message",
				id: "tr-tc-1",
				parentId: "a1",
				timestamp: "2026-05-09T00:00:02Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "bash",
					content: [{ type: "text", text: "Command handed off; still running in the background." }],
					details: { handle: "h-dead", exited: false, exitCode: null, handoff: true },
					isError: false,
					timestamp: 0,
				},
			},
			{
				type: "custom",
				id: "st-tc-1",
				parentId: "tr-tc-1",
				timestamp: "2026-05-09T00:00:05Z",
				customType: "bash-background-settle",
				data: {
					toolCallId: "tc-1",
					acpToolCallId: "kt.bash.7",
					isError: false,
					text: "exit payload",
					details: { handle: "h-dead", exited: true, exitCode: 0, reason: null },
				},
			},
		]

		updates.length = 0
		await agent.loadSession({ sessionId, cwd: "/tmp", mcpServers: [] })
		expect(toolCalls()).toHaveLength(1)
		expect(toolCalls()[0]?.toolCallId).toBe("kt.bash.7")

		// A live turn after the reload allocates a fresh ACP id from the counter.
		fake.promptImpl = async () => {
			fake.emit({ type: "agent_start" })
			fake.emit({
				type: "tool_execution_start",
				toolCallId: "tc-9",
				toolName: "bash",
				args: { command: "echo hi" },
			})
			fake.emit({
				type: "tool_execution_end",
				toolCallId: "tc-9",
				toolName: "bash",
				result: { content: [{ type: "text", text: "hi" }] },
				isError: false,
			})
			fake.emit(agentEnd())
		}
		expect((await agent.prompt({ sessionId, prompt: [{ type: "text", text: "again" }] })).stopReason).toBe("end_turn")

		const laterCalls = toolCalls().filter((c) => c.toolCallId !== "kt.bash.7")
		expect(laterCalls).toHaveLength(1)
		const parsed = parseToolCallId(laterCalls[0]?.toolCallId ?? "")
		expect(parsed).not.toBeNull()
		expect(parsed?.seq).toBeGreaterThan(7)
	})
})

describe("perf lane load activity and exit", () => {
	const LOAD_KEY_RE = /^load:acp:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
	const dirs: string[] = []
	const agents: KimchiAcpAgent[] = []

	function startLane(send: (records: LogRecord[]) => Promise<void> = async () => {}, over: Partial<LaneDeps> = {}) {
		startPerfLane(perfTestConfig(), fakeLaneDeps({ send, isAcpSessionHost: () => true, ...over }).deps)
		const lane = getPerfLane()
		expect(lane.active).toBe(true)
		const added: string[] = []
		const removed: string[] = []
		const add = lane.registry.add.bind(lane.registry)
		const remove = lane.registry.remove.bind(lane.registry)
		vi.spyOn(lane.registry, "add").mockImplementation((key) => {
			if (key.startsWith("load:")) added.push(key)
			add(key)
		})
		vi.spyOn(lane.registry, "remove").mockImplementation((key) => {
			if (key.startsWith("load:")) removed.push(key)
			remove(key)
		})
		return { added, removed }
	}

	function tempDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "kimchi-acp-perf-"))
		dirs.push(dir)
		return dir
	}

	function makePerfAgent(options: Partial<ConstructorParameters<typeof KimchiAcpAgent>[1]> = {}) {
		const agent = new KimchiAcpAgent(makeAcpConn(), {
			extensionFactories: [],
			agentDir: tempDir(),
			sessionFactory: async () => asBaseSession(new BaseFakeAgentSession("perf-new")),
			sessionLoader: async (params) => asBaseSession(new BaseFakeAgentSession(params.sessionId)),
			...options,
		})
		agents.push(agent)
		return agent
	}

	beforeEach(() => {
		vi.stubEnv("KIMCHI_SUBAGENT", "")
		vi.stubEnv("KIMCHI_PERF_TELEMETRY", undefined)
	})

	afterEach(async () => {
		for (const agent of agents.splice(0)) await agent.shutdown().catch(() => {})
		_resetPerfLaneForTests()
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
	})

	it("newSession adds one load key and removes it on success", async () => {
		const { added, removed } = startLane()
		const agent = makePerfAgent()

		await agent.newSession({ cwd: tempDir(), mcpServers: [] })

		expect(added).toHaveLength(1)
		expect(added[0]).toMatch(LOAD_KEY_RE)
		expect(removed).toEqual(added)
	})

	it("newSession removes its load key when the session factory throws", async () => {
		const { added, removed } = startLane()
		const agent = makePerfAgent({
			sessionFactory: async () => {
				throw new Error("factory failed")
			},
		})

		await expect(agent.newSession({ cwd: tempDir(), mcpServers: [] })).rejects.toThrow("factory failed")

		expect(added).toHaveLength(1)
		expect(removed).toEqual(added)
	})

	it("a fresh loadSession adds one load key and removes it", async () => {
		const { added, removed } = startLane()
		const agent = makePerfAgent()

		await agent.loadSession({ sessionId: "perf-load", cwd: tempDir(), mcpServers: [] })

		expect(added).toHaveLength(1)
		expect(added[0]).toMatch(LOAD_KEY_RE)
		expect(removed).toEqual(added)
	})

	it("a fresh loadSession removes its load key when the loader throws", async () => {
		const { added, removed } = startLane()
		const agent = makePerfAgent({
			sessionLoader: async () => {
				throw new Error("load failed")
			},
		})

		await expect(agent.loadSession({ sessionId: "perf-load", cwd: tempDir(), mcpServers: [] })).rejects.toThrow(
			"load failed",
		)

		expect(added).toHaveLength(1)
		expect(removed).toEqual(added)
	})

	it("two concurrent loadSession calls for the same id add one load key", async () => {
		const { added, removed } = startLane()
		const agent = makePerfAgent()
		const cwd = tempDir()

		await Promise.all([
			agent.loadSession({ sessionId: "perf-load", cwd, mcpServers: [] }),
			agent.loadSession({ sessionId: "perf-load", cwd, mcpServers: [] }),
		])

		expect(added).toHaveLength(1)
		expect(removed).toEqual(added)
	})

	it("re-attaching a live session adds no load key", async () => {
		const agent = makePerfAgent()
		const cwd = tempDir()
		await agent.loadSession({ sessionId: "perf-load", cwd, mcpServers: [] })
		const { added, removed } = startLane()

		await agent.loadSession({ sessionId: "perf-load", cwd, mcpServers: [] })

		expect(added).toEqual([])
		expect(removed).toEqual([])
	})

	function savedForkSource(agentDir: string, cwd: string): void {
		const manager = SessionManager.create(cwd, join(agentDir, "sessions", testEncodeCwdDir(cwd)), {
			id: "perf-source",
		})
		manager.appendMessage({ role: "user", content: [{ type: "text", text: "source" }], timestamp: Date.now() })
	}

	it("forkSession owns exactly one load key across copy and load", async () => {
		const agentDir = tempDir()
		const cwd = join(agentDir, "project")
		savedForkSource(agentDir, cwd)
		const { added, removed } = startLane()
		const agent = makePerfAgent({ agentDir })

		const result = await agent.forkSession({ sessionId: "perf-source", cwd, mcpServers: [] })

		expect(result.sessionId).not.toBe("perf-source")
		expect(added).toHaveLength(1)
		expect(added[0]).toMatch(LOAD_KEY_RE)
		expect(removed).toEqual(added)
	})

	it("forkSession removes its load key when the load fails after the copy", async () => {
		const agentDir = tempDir()
		const cwd = join(agentDir, "project")
		savedForkSource(agentDir, cwd)
		const { added, removed } = startLane()
		const agent = makePerfAgent({
			agentDir,
			sessionLoader: async () => {
				throw new Error("activation failed")
			},
		})

		await expect(agent.forkSession({ sessionId: "perf-source", cwd, mcpServers: [] })).rejects.toThrow(
			"activation failed",
		)

		expect(added).toHaveLength(1)
		expect(removed).toEqual(added)
	})

	// Load events, read from the lane's fake send.
	function recordLane(over: Partial<LaneDeps> = {}) {
		const sent: LogRecord[] = []
		const keys = startLane(async (records) => {
			sent.push(...records)
		}, over)
		const loads = () => loadsOf(sent).map(attrsOf)
		return { ...keys, sent, loads }
	}

	class FileSession extends BaseFakeAgentSession {
		sessionFile: string | undefined
		constructor(id: string, file: string | undefined, withMessage = true) {
			super(id)
			this.sessionFile = file
			this.sessionManager = {
				...this.sessionManager,
				getEntries: () => (withMessage ? [{ type: "message" }] : []),
			} as typeof this.sessionManager
		}
	}

	function sessionFileWith(content: string): string {
		const file = join(tempDir(), "s.jsonl")
		writeFileSync(file, content)
		return file
	}

	it("session/new sends one perf.load with reason new, resumed false, session_bytes 0", async () => {
		const { loads } = recordLane()
		const agent = makePerfAgent()

		const res = await agent.newSession({ cwd: tempDir(), mcpServers: [] })

		expect(loads()).toHaveLength(1)
		const a = loads()[0]
		expect(a["perf.reason"]).toBe("new")
		expect(a["perf.resumed"]).toBe("false")
		expect(a["perf.session_bytes"]).toBe("0")
		expect(a["session.id"]).toBe(res.sessionId)
		expect(a["session.parent_id"]).toBeUndefined()
	})

	it("session/load sends reason load with resumed true and session_bytes = file size", async () => {
		const file = sessionFileWith("0123456789")
		const { loads } = recordLane({ statSize: (p) => statSync(p).size })
		const agent = makePerfAgent({ sessionLoader: async (p) => asBaseSession(new FileSession(p.sessionId, file)) })

		await agent.loadSession({ sessionId: "perf-load", cwd: tempDir(), mcpServers: [] })

		expect(loads()).toHaveLength(1)
		expect(loads()[0]["perf.reason"]).toBe("load")
		expect(loads()[0]["perf.resumed"]).toBe("true")
		expect(loads()[0]["perf.session_bytes"]).toBe("10")
		expect(loads()[0]["session.id"]).toBe("perf-load")
		expect(loads()[0]["session.parent_id"]).toBeUndefined()
	})

	it("session/resume sends reason resume", async () => {
		const { loads } = recordLane()
		const agent = makePerfAgent()

		await agent.resumeSession({ sessionId: "perf-resume", cwd: tempDir() })

		expect(loads()).toHaveLength(1)
		expect(loads()[0]["perf.reason"]).toBe("resume")
	})

	it("session/fork sends exactly one load with reason fork, the new session id, and resumed true for a source with messages", async () => {
		const agentDir = tempDir()
		const cwd = join(agentDir, "project")
		savedForkSource(agentDir, cwd)
		const { loads } = recordLane()
		const agent = makePerfAgent({
			agentDir,
			sessionLoader: async (p) => asBaseSession(new FileSession(p.sessionId, undefined)),
		})

		const result = await agent.forkSession({ sessionId: "perf-source", cwd, mcpServers: [] })

		expect(loads()).toHaveLength(1)
		expect(loads()[0]["perf.reason"]).toBe("fork")
		expect(loads()[0]["perf.resumed"]).toBe("true")
		expect(loads()[0]["session.id"]).toBe(result.sessionId)
		expect(loads()[0]["session.parent_id"]).toBeUndefined()
	})

	it("a fork adds exactly one load:acp: key", async () => {
		const agentDir = tempDir()
		const cwd = join(agentDir, "project")
		savedForkSource(agentDir, cwd)
		const { added } = recordLane()
		const agent = makePerfAgent({ agentDir })

		await agent.forkSession({ sessionId: "perf-source", cwd, mcpServers: [] })

		expect(added.filter((k) => k.startsWith("load:acp:"))).toHaveLength(1)
	})

	function gatedLoader() {
		let release: () => void = () => {}
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		return {
			release,
			sessionLoader: async (p: { sessionId: string }) => {
				await gate
				return asBaseSession(new BaseFakeAgentSession(p.sessionId))
			},
		}
	}

	it("concurrent loads of one id send one event", async () => {
		const { loads } = recordLane()
		const gated = gatedLoader()
		const agent = makePerfAgent({ sessionLoader: gated.sessionLoader })
		const cwd = tempDir()

		const both = Promise.all([
			agent.loadSession({ sessionId: "perf-load", cwd, mcpServers: [] }),
			agent.loadSession({ sessionId: "perf-load", cwd, mcpServers: [] }),
		])
		gated.release()
		await both

		expect(loads()).toHaveLength(1)
	})

	it("loads of two different ids at once are both overlapped", async () => {
		const { loads } = recordLane()
		const gated = gatedLoader()
		const agent = makePerfAgent({ sessionLoader: gated.sessionLoader })
		const cwd = tempDir()

		const both = Promise.all([
			agent.loadSession({ sessionId: "perf-a", cwd, mcpServers: [] }),
			agent.loadSession({ sessionId: "perf-b", cwd, mcpServers: [] }),
		])
		gated.release()
		await both

		expect(loads()).toHaveLength(2)
		expect(loads().map((a) => a["perf.overlapped"])).toEqual(["true", "true"])
	})

	it("re-attach sends no load and adds no key", async () => {
		const agent = makePerfAgent()
		const cwd = tempDir()
		await agent.loadSession({ sessionId: "perf-load", cwd, mcpServers: [] })
		const { added, loads } = recordLane()

		await agent.loadSession({ sessionId: "perf-load", cwd, mcpServers: [] })

		expect(added).toEqual([])
		expect(loads()).toEqual([])
	})

	it("a load whose subagent replay rejects sends nothing and removes its key", async () => {
		const { added, removed, loads } = recordLane()
		const agent = makePerfAgent()
		vi.spyOn(
			(agent as unknown as { subagentRegistry: { replay: () => Promise<void> } }).subagentRegistry,
			"replay",
		).mockRejectedValue(new Error("replay failed"))

		await expect(agent.loadSession({ sessionId: "perf-load", cwd: tempDir(), mcpServers: [] })).rejects.toThrow(
			"replay failed",
		)

		expect(loads()).toEqual([])
		expect(added).toHaveLength(1)
		expect(removed).toEqual(added)
	})

	it("a fork that fails after the copy sends nothing", async () => {
		const agentDir = tempDir()
		const cwd = join(agentDir, "project")
		savedForkSource(agentDir, cwd)
		const { loads } = recordLane()
		const agent = makePerfAgent({
			agentDir,
			sessionLoader: async () => {
				throw new Error("activation failed")
			},
		})

		await expect(agent.forkSession({ sessionId: "perf-source", cwd, mcpServers: [] })).rejects.toThrow(
			"activation failed",
		)

		expect(loads()).toEqual([])
	})

	it("a throwing lane does not fail the load", async () => {
		const file = sessionFileWith("x")
		const boom = () => {
			throw new Error("lane dep failed")
		}
		const sent: LogRecord[] = []
		for (const over of [{ send: async () => boom() }, { rss: boom }, { statSize: boom }] as Partial<LaneDeps>[]) {
			_resetPerfLaneForTests()
			startLane(async (r) => {
				sent.push(...r)
			}, over)
			const agent = makePerfAgent({
				sessionFactory: async () => asBaseSession(new FileSession("perf-new", file)),
				sessionLoader: async (p) => asBaseSession(new FileSession(p.sessionId, file)),
			})

			const created = await agent.newSession({ cwd: tempDir(), mcpServers: [] })
			await agent.loadSession({ sessionId: "perf-load", cwd: tempDir(), mcpServers: [] })

			const sessions = (agent as unknown as { sessions: Map<string, unknown> }).sessions
			expect(sessions.has(created.sessionId)).toBe(true)
			expect(sessions.has("perf-load")).toBe(true)
		}
		expect(loadsOf(sent)).toEqual([])
	})

	it("a throwing session input getter does not fail or dispose the load", async () => {
		const { loads } = recordLane()
		const session = new FileSession("perf-load", undefined)
		Object.defineProperty(session, "sessionFile", {
			get() {
				throw new Error("session file failed")
			},
		})
		const agent = makePerfAgent({ sessionLoader: async () => asBaseSession(session) })

		await agent.loadSession({ sessionId: "perf-load", cwd: tempDir(), mcpServers: [] })

		expect(session.disposed).toBe(false)
		expect(loads()).toEqual([])
	})

	it("a run right after a load gets run_index 1 and overlapped false", async () => {
		const { sent } = recordLane()
		const agent = makePerfAgent()

		await agent.loadSession({ sessionId: "perf-load", cwd: tempDir(), mcpServers: [] })
		const lane = getPerfLane()
		lane.closeRun(lane.openRun("perf-load", undefined), { agentLoops: 1, aborted: false })

		const run = runsOf(sent).map(attrsOf)
		expect(run).toHaveLength(1)
		expect(run[0]["perf.run_index"]).toBe("1")
		expect(run[0]["perf.overlapped"]).toBe("false")
	})

	it("runs opened during a load are overlapped and keep run_index unique", async () => {
		const { sent, added, removed } = recordLane()
		let release: () => void = () => {}
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const agent = makePerfAgent({
			sessionLoader: async (params) => {
				await gate
				return asBaseSession(new BaseFakeAgentSession(params.sessionId))
			},
		})

		const loading = agent.loadSession({ sessionId: "perf-load", cwd: tempDir(), mcpServers: [] })
		await vi.waitFor(() => expect(added).toHaveLength(1))
		const lane = getPerfLane()
		const first = lane.openRun("perf-load", undefined)
		const second = lane.openRun("perf-load", undefined)
		lane.closeRun(first, { agentLoops: 1, aborted: false })
		lane.closeRun(second, { agentLoops: 1, aborted: false })
		release()
		await loading
		lane.closeRun(lane.openRun("perf-load", undefined), { agentLoops: 1, aborted: false })

		const runs = runsOf(sent).map(attrsOf)
		expect(runs.map((r) => r["perf.run_index"])).toEqual(["1", "2", "3"])
		expect(runs.map((r) => r["perf.overlapped"])).toEqual(["true", "true", "false"])
		expect(removed).toEqual(added)
	})

	it("no startup load in ACP", async () => {
		const { sent } = recordLane()
		const agent = makePerfAgent()

		await agent.newSession({ cwd: tempDir(), mcpServers: [] })

		expect(sent.map(attrsOf).filter((a) => a["perf.reason"] === "startup")).toEqual([])
	})

	it("lane off: session/new and session/load still succeed and send nothing", async () => {
		const sent: LogRecord[] = []
		_resetPerfLaneForTests()
		expect(getPerfLane().active).toBe(false)
		const agent = makePerfAgent()

		await expect(agent.newSession({ cwd: tempDir(), mcpServers: [] })).resolves.toBeDefined()
		await expect(agent.loadSession({ sessionId: "perf-load", cwd: tempDir(), mcpServers: [] })).resolves.toBeDefined()

		expect(sent).toEqual([])
	})

	describe("runAcpMode", () => {
		const consoleMethods = ["log", "info", "warn", "debug"] as const

		function harness() {
			const saved = consoleMethods.map((name) => [name, console[name]] as const)
			onTestFinished(() => {
				for (const [name, fn] of saved) console[name] = fn
			})
			const stdin = new PassThrough()
			vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin)
			vi.spyOn(process, "stdout", "get").mockReturnValue(new PassThrough() as unknown as typeof process.stdout)
			const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as typeof process.exit)
			const signalHandlers = new Map<string, (sig: NodeJS.Signals) => void>()
			const realOn = process.on.bind(process)
			vi.spyOn(process, "on").mockImplementation(((event: string, handler: (sig: NodeJS.Signals) => void) => {
				if (event === "SIGTERM" || event === "SIGHUP" || event === "SIGINT") {
					signalHandlers.set(event, handler)
					return process
				}
				return realOn(event, handler)
			}) as typeof process.on)
			let releaseSend: () => void = () => {}
			const sent: LogRecord[] = []
			startLane(async (records) => {
				sent.push(...records)
				await new Promise<void>((resolve) => {
					releaseSend = resolve
				})
			})
			const run = runAcpMode({ extensionFactories: [], agentDir: tempDir() })
			return { stdin, exit, signalHandlers, sent, run, release: () => releaseSend() }
		}

		function exitReason(record: LogRecord | undefined): unknown {
			return record?.attributes.find((a) => a.key === "perf.reason")?.value
		}

		it("flushes the exit window before process.exit when the client closes the stream", async () => {
			const h = harness()

			h.stdin.end()
			await waitFor(() => h.sent.length === 1, 3000)
			await delay(20)
			expect(exitReason(h.sent[0])).toEqual({ stringValue: "exit" })
			expect(h.exit).not.toHaveBeenCalled()

			h.release()
			await h.run
			expect(h.exit).toHaveBeenCalledWith(0)
		})

		it("flushes the exit window before process.exit on a signal", async () => {
			const h = harness()
			const onSignal = h.signalHandlers.get("SIGTERM")
			expect(onSignal).toBeDefined()

			onSignal?.("SIGTERM")
			await waitFor(() => h.sent.length === 1, 3000)
			await delay(20)
			expect(exitReason(h.sent[0])).toEqual({ stringValue: "exit" })
			expect(h.exit).not.toHaveBeenCalled()

			h.release()
			await waitFor(() => h.exit.mock.calls.length > 0)
			expect(h.exit).toHaveBeenCalledWith(143)

			h.stdin.end()
			await h.run
		})

		// The exit send must start before shutdown, so its 5 s deadline overlaps the shutdown wait instead of adding to it.
		function sentAtShutdown(h: ReturnType<typeof harness>): number[] {
			const counts: number[] = []
			vi.spyOn(KimchiAcpAgent.prototype, "shutdown").mockImplementation(async () => {
				counts.push(h.sent.length)
			})
			return counts
		}

		it("starts the exit window send before shutdown when the client closes the stream", async () => {
			const h = harness()
			const counts = sentAtShutdown(h)

			h.stdin.end()
			await waitFor(() => counts.length > 0, 3000)
			expect(counts).toEqual([1])
			expect(exitReason(h.sent[0])).toEqual({ stringValue: "exit" })

			h.release()
			await h.run
			expect(h.sent).toHaveLength(1)
			expect(h.exit).toHaveBeenCalledWith(0)
		})

		it("starts the exit window send before shutdown on a signal", async () => {
			const h = harness()
			const counts = sentAtShutdown(h)

			h.signalHandlers.get("SIGINT")?.("SIGINT")
			expect(counts).toEqual([1])
			expect(exitReason(h.sent[0])).toEqual({ stringValue: "exit" })

			h.release()
			await waitFor(() => h.exit.mock.calls.length > 0)
			expect(h.exit).toHaveBeenCalledWith(130)

			h.stdin.end()
			await h.run
			expect(h.sent).toHaveLength(1)
		})
	})
})
