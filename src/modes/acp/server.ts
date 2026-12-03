// ACP (Agent Client Protocol) mode: JSON-RPC 2.0 over stdio using
// @agentclientprotocol/sdk. Lets IDE extensions, Zed, openclaw drive kimchi in-process.
// Size limit: biome.json's style/noExcessiveLinesPerFile override for this file.
// Keep this adapter focused on orchestration; extract cohesive logic into tested modules.

import { randomUUID } from "node:crypto"
import { readFileSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { Readable, Writable } from "node:stream"
import { isDeepStrictEqual } from "node:util"
import {
	type SessionInfo as AcpSessionInfo,
	type AgentContext,
	type AuthenticateRequest,
	type AuthenticateResponse,
	type AuthMethod,
	agent,
	type CancelNotification,
	type ClientCapabilities,
	type CloseSessionRequest,
	type CloseSessionResponse,
	type ContentBlock,
	type ForkSessionRequest,
	type ForkSessionResponse,
	type InitializeRequest,
	type InitializeResponse,
	type ListSessionsRequest,
	type ListSessionsResponse,
	type LoadSessionRequest,
	type LoadSessionResponse,
	type LogoutRequest,
	type LogoutResponse,
	type McpServer,
	methods,
	type NewSessionRequest,
	type NewSessionResponse,
	ndJsonStream,
	PROTOCOL_VERSION,
	type PromptRequest,
	type PromptResponse,
	RequestError,
	type ResumeSessionRequest,
	type ResumeSessionResponse,
	type SessionConfigOption,
	type SessionConfigSelectOption,
	type SessionId,
	type SessionNotification,
	type SessionUpdate,
	type SetSessionConfigOptionRequest,
	type SetSessionConfigOptionResponse,
	type ToolCallContent,
} from "@agentclientprotocol/sdk/unstable"
import type { Api, AssistantMessage, ImageContent, Model, ModelThinkingLevel } from "@earendil-works/pi-ai"
import type { OAuthCredentials } from "@earendil-works/pi-ai/oauth"
import type { AgentSessionEvent, ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	estimateTokens,
	type InlineExtension,
	initTheme,
	ModelRegistry,
	ModelRuntime,
	type SessionInfo as PiSessionInfo,
	ProjectTrustStore,
	readStoredCredential,
	type SessionHeader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent"
import open from "open"
import { prepareActivePromptKimchiCredential } from "../../auth/active-prompt-refresh.js"
import { loginAuthPath } from "../../auth/gateway-credentials.js"
import { performKimchiLogout } from "../../auth/logout.js"
import { releasePreparedOAuthCredential } from "../../auth/short-lived-credential-handoff.js"
import { getParsedCliArgs } from "../../cli-args.js"
import {
	authMethodRegion,
	isSsoAuthMethodId,
	KIMCHI_AGENT_AUTH_METHOD_ID,
	KIMCHI_SSO_AUTH_METHOD_ID,
} from "../../cli-auth/auth-methods.js"
import { startCallbackServer } from "../../cli-auth/callback-server.js"
import { authenticateViaBrowser } from "../../cli-auth/index.js"
import { exchangeAuthorizationCode, type KimchiOrganization, listUserOrganizations } from "../../cli-auth/oauth.js"
import {
	clearApiKey,
	endpointsForRegion,
	loadConfig as loadKimchiConfig,
	readModelThinkingLevelDefaults,
	resolveEndpoints,
	resolveSelfHostedEndpoints,
	type WriteApiKeyOptions,
	writeApiKey,
	writeModelThinkingLevelDefault,
	writeRegion,
} from "../../config.js"
import {
	clearCredentialStale,
	isAuthRejectedMessage,
	markCredentialStale,
	prepareCredentialForLogin,
} from "../../credential-staleness.js"
import { removeKimchiRuntimeApiKeys } from "../../environment-models.js"
import { markDeclaredArtifactsEmitted } from "../../extensions/artifacts/declared-emissions.js"
import {
	observeDirectArtifactWrite,
	releaseArtifactSnapshot,
	snapshotArtifactFiles,
} from "../../extensions/artifacts/detect.js"
import { resolveToolPath } from "../../extensions/artifacts/paths.js"
import { setSnapshotArtifactsOptIn, snapshotArtifactsOptedIn } from "../../extensions/artifacts/snapshot-policy.js"
import {
	AUTO_MODEL_DESCRIPTION,
	AUTO_MODEL_PROVIDER,
	isAutoRoutedModel,
	splitModelDisplayName,
} from "../../extensions/auto-model/constants.js"
import { getAutoRoutingState, isRoutedModel } from "../../extensions/auto-model/state.js"
import {
	getBackgroundRunsPermitted,
	setBackgroundRunsPermitted,
} from "../../extensions/bash-background/session-policy.js"
import { getSessionState as getBashSessionState } from "../../extensions/bash-background/session-registry.js"
import { resolveMarkerForDisplay } from "../../extensions/display-budget.js"
import { readE2eSeam } from "../../extensions/e2e-seam.js"
import { getRawErrorMessage } from "../../extensions/error-preservation.js"
import { clearRatingWindow } from "../../extensions/feedback/rating-window.js"
import { setFermentPermitted } from "../../extensions/ferment-v2/session-policy.js"
import { installKimchiOAuth } from "../../extensions/login/flow.js"
import { convertAcpMcpServers } from "../../extensions/mcp/acp-config.js"
import type { KimchiMcpAdapterExtensionOptions } from "../../extensions/mcp/index.js"
import type { McpProbe, ProbeResult } from "../../extensions/mcp/probe.js"
import { loadConfig } from "../../extensions/permissions/config.js"
import {
	PERMISSION_MODES,
	PERMISSION_MODES_WITH_META,
	PERMISSIONS_ENV_KEY,
} from "../../extensions/permissions/constants.js"
import {
	clearPermissionModeEnv,
	createSessionPermissionFlagController,
	getPermissionMode,
	persistPermissionModeIfChanged,
	resolveInitialPermissionMode,
	setPermissionMode,
} from "../../extensions/permissions/mode-controller.js"
import {
	registerSessionPermissionFlagController,
	unregisterSessionPermissionFlagController,
} from "../../extensions/permissions/mode-controller-registry.js"
import { getAllowedModes, hasOrgPolicyRestrictions, isModeAllowed } from "../../extensions/permissions/policy.js"
import type {
	PermissionMode,
	PermissionModeState,
	SessionPermissionFlagController,
} from "../../extensions/permissions/types.js"
import { StreamDesanitizer } from "../../extensions/pii-redaction/stream-desanitizer.js"
import {
	EXEC_DEREF_TOOLS,
	substituteTokens,
	substituteTokensDeep,
	vaultForSession,
} from "../../extensions/pii-redaction/vault.js"
import { prWatchCommandArgs, runPRWatchCommand } from "../../extensions/pr-watch/command.js"
import { getPRWatcher } from "../../extensions/pr-watch/index.js"
import { formatPRWatchStatus } from "../../extensions/pr-watch/presentation.js"
import { setPRMonitoringPermitted } from "../../extensions/pr-watch/session-policy.js"
import { isRefusal, refusalText } from "../../extensions/refused-turns.js"
import { cancelActiveReview } from "../../extensions/review-command/active-runs.js"
import { setSessionMessagesPermitted } from "../../extensions/session-messages/session-policy.js"
import { modelSupportsImages } from "../../extensions/vision-support.js"
import { configureHttpIdleTimeout } from "../../http/proxy.js"
import { isKimchiProvider, KIMCHI_PROVIDER_ID } from "../../kimchi-provider.js"
import { classifyLLMGatewayError, parseRateLimitRetryAt } from "../../llm-gateway-error.js"
import { collectDeprecationMarkers } from "../../model-deprecation.js"
import {
	getModelThinkingLevelDefault,
	MODEL_THINKING_SELECTION_ENTRY_TYPE,
	parseModelThinkingLevel,
	readSessionThinkingSelections,
} from "../../model-thinking.js"
import { applyOrganizationHeader, getModelDescription, updateModelsConfig } from "../../models.js"
import { oauthConfigForRegion, ssoAvailableRegions } from "../../oauth-config.js"
import { syncOAuthCredentialToKimchiProviders, syncPiAuth } from "../../pi-auth.js"
import { clearProjectScopeTrust, setProjectScopeTrusted } from "../../project-scope-trust.js"
import { resolveHeadlessProjectTrust } from "../../project-trust.js"
import { isRegionId, type KimchiRegion, REGIONS, type RegionId, selectableRegions } from "../../regions.js"
import {
	ACP_LIFETIME_USAGE_META_KEY,
	ACP_REATTACH_MID_TURN_META_KEY,
	buildToolCallId,
} from "../../sandbox/worker/acp-protocol.js"
import {
	BASH_BACKGROUND_SETTLE_MESSAGE_TYPE,
	type BashBackgroundSettleData,
} from "../../shared/bash-background-settle.js"
import { availableModelRefs, findModelByRef, refFromModel, splitModelRef } from "../../shared/model-ref.js"
import { subscribePlanReviewClosed } from "../../shared/planning/plan-review-bus.js"
import { takePendingRunReason } from "../../shared/run-reason-registry.js"
import { discardPendingSession, markSessionPending, markSessionReady } from "../../shared/session-ready.js"
import { thinkingLevelDescription, thinkingLevelName } from "../../thinking-levels.js"
import { clampToSelection, thinkingSelection } from "../../thinking-selection.js"
import { getVersion } from "../../utils.js"
import { createAcpPermissionPrompter } from "./acp-prompter.js"
import { createAcpUIContext } from "./acp-ui-context.js"
import { emitAgentActivityUpdate } from "./activity-updates.js"
import { TurnArtifactBuffer } from "./artifact-links.js"
import {
	ADVERTISED_CAPABILITIES,
	AVAILABLE_EXT_METHODS,
	BACKGROUND_RUNS_CAPABILITY,
	FERMENT_CAPABILITY,
	getClientOptedIntoArtifacts,
	getClientOptedIntoBackgroundRuns,
	getClientOptedIntoFerment,
	getClientOptedIntoMcpOAuthTurn,
	getClientOptedIntoModelThinking,
	getClientOptedIntoPRMonitoring,
	getClientOptedIntoSessionMessages,
	getClientSupportsMethod,
	kimchiDevMetaOf,
	MCP_OAUTH_TURN_CAPABILITY,
	MODEL_THINKING_CAPABILITY,
	MODEL_THINKING_VERSION,
	PR_MONITORING_CAPABILITY,
	SESSION_MESSAGES_CAPABILITY,
} from "./capabilities.js"
import { registerAcpChildInteraction, registerAcpRootUIContext } from "./child-interaction-registry.js"
import {
	COMPACT_COMMAND_ENTRY_TYPE,
	composeAvailableCommands,
	createCommandsRefresher,
	discoverSkillCommandsMap,
	tryParseCompactCommand,
} from "./commands.js"
import { handleAuthStatus } from "./ext-methods/auth-status.js"
import { compactOutcomeText, handleCompact } from "./ext-methods/compact.js"
import { handleCompactAbort } from "./ext-methods/compact-abort.js"
import { handleFeedback } from "./ext-methods/feedback.js"
import { handleImportApply } from "./ext-methods/import-apply.js"
import { importDiscover } from "./ext-methods/import-discover.js"
import { handleLiveSessions } from "./ext-methods/live-sessions.js"
import { handleProbeMcpServer } from "./ext-methods/mcp.js"
import {
	handleMemoryDelete,
	handleMemoryGet,
	handleMemoryList,
	handleMemoryReset,
	handleMemorySearch,
	handleMemoryStatus,
	handleMemoryUpdate,
	handleSetMemoryEnabled,
} from "./ext-methods/memory.js"
import { handleListResources, handleSetResourceEnabled } from "./ext-methods/resources.js"
import { handleSetOnboardingFlag } from "./ext-methods/set-onboarding-flag.js"
import { handleSetSessionTitle } from "./ext-methods/set-session-title.js"
import { SsoFlowManager, type SsoFlowManagerDeps, ssoError } from "./ext-methods/sso.js"
import { handleSsoCredential, ssoCredentialError } from "./ext-methods/sso-credential.js"
import { handleSteering } from "./ext-methods/steering.js"
import { type ModelAttribution, modelAttributionFrom, modelMetaFor, spreadModelMeta } from "./model-attribution.js"
import {
	buildModelThinkingMeta,
	configuredModelDescription,
	type ModelThinkingMetadataContext,
	modelVirtualIdentity,
} from "./model-thinking-metadata.js"
import { registerAcpPrompter, unregisterAcpPrompter } from "./permission-prompter-registry.js"
import { AcpPlanTracker } from "./plans.js"
import { emitRoutedModelUpdate } from "./routed-model-updates.js"
import { emitRunEnd, emitRunStart, runStopReasonFromFlags } from "./run-boundary.js"
import {
	encodeCwdDir,
	hasAcpForkProvenance,
	persistAcpFork,
	readSessionHeader,
	resolveSessionPathById,
} from "./session-file.js"
import {
	cancelPendingPrompts,
	createPendingPrompt,
	createProjectionSessionRecord,
	type PendingPrompt,
	type SessionRecord,
} from "./session-record.js"
import { AcpSessionResourceLoader } from "./session-resource-loader.js"
import { emitSkillAutoloadUpdate } from "./skill-autoload-updates.js"
import { buildSkillCommandPrompt, tryParseSkillCommand } from "./skill-commands.js"
import { createSkillWatcher, type SkillWatcher } from "./skill-watcher.js"
import { resetAcpClientInfo, setAcpClientInfo } from "./state.js"
import { notifyDroppedQueue, reconcileQueue, takeSteerEchoOriginal } from "./steering.js"
import { SubagentConfigReporter } from "./subagent-config.js"
import { hasConfirmedModelSelection, type RecoveredSubagent } from "./subagent-recovery.js"
import { SubagentRegistry, type SubagentRoute } from "./subagent-registry.js"
import {
	absoluteSubagentCwd,
	backgroundAgentIdFromResult,
	clientSupportsSubagents,
	presentAgentToolCall,
	type SubagentSessionCreatedEvent,
	type SubagentSessionFailedEvent,
	subagentPromptMessages,
	subagentQueuePromptMessages,
	subagentSessionCreatedExtension,
	withSubagentSessionLink,
} from "./subagents.js"
import {
	type AcpResourceOptions,
	type AcpSetupRequest,
	readAcpSessionSetup,
	resolveAcpAppendSystemPrompt,
} from "./system-prompt.js"
import { holdAndWatchBackgroundToolCall, liveBackgroundHandoffHandle } from "./tool-calls/background.js"
import {
	BASH_CONTROL_WAIT_TARGETS_ENTRY_TYPE,
	type BashControlWaitTargetsData,
	bashControlWaitMeta,
	buildToolCall,
	buildToolCallUpdate,
	describeToolCall,
	isHiddenToolCall,
	resolveBashControlWaitInfo,
} from "./tool-calls/utils.js"
import {
	replayTranscript as replayAcpTranscript,
	seedBlockCounterFromBranch as seedAcpBlockCounterFromBranch,
	stripAnsi,
	type TranscriptReplayHost,
} from "./transcript-replay.js"
import {
	buildPathTrustInfo,
	buildProjectTrustUpdate,
	isPathWithin,
	notifyProjectTrustUpdate,
	parentTrustPath,
	parsePathTrustDecision,
	parseProjectTrustDecision,
	pathTrustResponse,
	requireAbsolutePath,
} from "./trust-updates.js"
import type { FileChange, PendingFileChange, SessionTurnTarget, TurnContext, TurnUsage } from "./types.js"
import { emptyTurnUsage, updateTurnUsage } from "./usage.js"
import { asString, extractImages, truncate } from "./utils.js"

/** Region-pinned Agent Auth methods (`kimchi-agent-<regionId>`). Advertised in
 * addition to `kimchi-agent` — the advertised list doubles as the capability
 * signal: new Studio versions show a region picker only when these methods
 * exist, while old Studio ignores them and keeps calling `kimchi-agent`.
 */
function regionAuthMethod(region: KimchiRegion): AuthMethod {
	return {
		id: `${KIMCHI_AGENT_AUTH_METHOD_ID}-${region.id}`,
		name: `Kimchi Login (${region.id.toUpperCase()})`,
		description: `Authenticate via browser to Kimchi (${region.label} region)`,
	}
}

/** Region-pinned Cast AI SSO methods (`kimchi-sso-<regionId>`), advertised
 * before `kimchi-agent` so clients that pick the first method get SSO as the
 * default. Derived from `ssoAvailableRegions()` — SSO exists only
 * where an Auth0 tenant is registered (us/eu), NOT everywhere
 * `selectableRegions()` lists; the legacy EU gate stays experimental. */
function ssoRegionAuthMethod(region: KimchiRegion): AuthMethod {
	return {
		id: `${KIMCHI_SSO_AUTH_METHOD_ID}-${region.id}`,
		name: `Cast AI SSO (${region.id.toUpperCase()})`,
		description: `Sign in with your Cast AI account (${region.label} region)`,
	}
}

/** Copy shown on the OAuth callback success page when the flow was launched by
 * an ACP client (e.g. Studio's in-app login) rather than `kimchi login`. It
 * must not assume the terminal CLI. */
export const ACP_SUCCESS_MESSAGE = "You are now connected to Kimchi. You can close this window and start using it."

/** IO deps for the SSO flow manager: region-aware Auth0 tenant config, the
 * loopback callback server, token exchange, and org listing. The manager is
 * created per connection (one-flow-per-connection rule). */
const SSO_FLOW_MANAGER_DEPS: SsoFlowManagerDeps = {
	configuredRegion: () => resolveEndpoints().region,
	// Map the region id through the registry: oauthConfigForRegion
	// consumes the full KimchiRegion (castApiUrl etc.).
	oauthConfigForRegion: (region) => oauthConfigForRegion(REGIONS[region]),
	startCallbackServer,
	exchangeAuthorizationCode,
	listUserOrganizations,
}

/** Resolve --plan/--auto/--yolo CLI flags into a PermissionMode. */
function resolveCliPermissionMode(): PermissionMode | undefined {
	const { options } = getParsedCliArgs()
	if (options.plan) return "plan"
	if (options.auto) return "auto"
	if (options.yolo) return "yolo"
	return undefined
}

type SessionMcpOAuthOptions = {
	/** Mapped from initialize capabilities by the agent; not a wire request field. */
	holdOAuthTurn?: boolean
}
type SessionFactoryParams = NewSessionRequest & SessionMcpOAuthOptions
type SessionLoaderParams = LoadSessionRequest & SessionMcpOAuthOptions

/**
 * Produces an unbound AgentSession for a newSession request. The ACP agent owns
 * model verification, extension binding, ACP prompter registration, and final
 * lifecycle registration. Exposed so tests can inject fakes; production uses
 * {@link defaultSessionFactory}.
 */
export type AcpSessionFactory = (params: SessionFactoryParams) => Promise<AgentSession>

/**
 * Enumerates persisted sessions for a listSessions request. Mirrors pi's
 * SessionManager.list/listAll seam so tests can stub disk access.
 */
export type AcpSessionLister = (params: ListSessionsRequest) => Promise<PiSessionInfo[]>

/**
 * Opens a persisted, unbound session for a loadSession request. The returned
 * AgentSession is seeded with the on-disk transcript; the ACP agent owns model
 * verification, extension binding, replay, and response shaping. Exposed so
 * tests can stub disk access.
 */
export type AcpSessionLoader = (params: SessionLoaderParams) => Promise<AgentSession>
/** Read-only construction from a locally recovered association, not direct child load/resume. */
export type AcpSubagentReplayResult = AgentSession | { session: AgentSession; modelFallbackMessage?: string }

export type AcpSubagentReplayLoader = (association: RecoveredSubagent) => Promise<AcpSubagentReplayResult>

export interface RunAcpOptions {
	extensionFactories: InlineExtension[] | ((resources: AcpResourceOptions) => InlineExtension[])
	agentDir: string
	/** Add the session-scoped MCP adapter after caller servers are known. */
	mcpExtensionFactory?: (options: KimchiMcpAdapterExtensionOptions) => ExtensionFactory
	/**
	 * Content of the `--append-system-prompt` CLI flag, forwarded verbatim to
	 * every session's DefaultResourceLoader. When a client also sends
	 * `_meta["kimchi.dev"].appendSystemPrompt`, meta content is appended after this.
	 */
	appendSystemPrompt?: string[]
	/** `--system-prompt`, `--no-skills` and `--skill` from the CLI, applied to every session's loaders. */
	systemPrompt?: string
	noSkills?: boolean
	noContextFiles?: boolean
	explicitSkillPaths?: string[]
	/** Override for tests. Defaults to the pi-coding-agent-backed factory. */
	sessionFactory?: AcpSessionFactory
	/** Test seam for fabricated lifecycle events without a native session payload. */
	subagentSessionResolver?: (agentId: string) => AgentSession | undefined
	/** Override for tests. Defaults to {@link defaultSessionLister}. */
	sessionLister?: AcpSessionLister
	/** Override for tests. Defaults to {@link defaultSessionLoader}. */
	sessionLoader?: AcpSessionLoader
	/** Override for tests. Defaults to {@link defaultSubagentReplayLoader}. */
	subagentReplayLoader?: AcpSubagentReplayLoader
	/**
	 * Isolated MCP probe used by `_kimchi.dev/probe_mcp_server`. Injected so
	 * tests can stub it; production uses the upstream-adapter-backed probe.
	 */
	mcpProbe?: McpProbe
	/** Process-scoped extra roots supplied by --additional-skill-paths. */
	additionalSkillPaths?: string[]
}

/**
 * Fresh turn bookkeeping (id maps, artifact buffer, usage accumulator).
 * Prompt turns pass the resolve/reject pair that settles their PromptRequest;
 * unsolicited runs pass no-ops — nothing awaits their outcome.
 */
function releaseTurnArtifactSnapshots(turn: TurnContext): void {
	for (const stashed of turn.toolCallArgs.values()) releaseArtifactSnapshot(stashed.snapshotClaim)
	turn.toolCallArgs.clear()
}

function createTurnContext(
	resolve: (res: PromptResponse) => void = () => {},
	reject: (err: unknown) => void = () => {},
): TurnContext {
	return {
		cancelled: false,
		hiddenToolCallIds: new Set(),
		announcedToolCallIds: new Set(),
		lastStreamedContent: new Map(),
		preWriteContents: new Map(),
		pendingFileChanges: new Map(),
		toolCallArgs: new Map(),
		artifactBuffer: new TurnArtifactBuffer(),
		usage: emptyTurnUsage(),
		resolve,
		reject,
	}
}

/** Options for {@link KimchiAcpAgent.disposeSessionRecord}. */
interface DisposeSessionRecordOpts {
	alreadyUnsubscribed?: boolean
}

/** Options for {@link KimchiAcpAgent.retireToolCall}. */
interface RetireToolCallOpts {
	removeFromHidden?: boolean
}

// ─── Schema-compat types removed upstream by SDK 1.9.0 ───
// Upstream dropped model selectors: the `session/set_model` method and the
// `models` field on session/new + session/load responses (model switching now
// happens through `session/set_config_option`). These are local copies of the
// 0.19.2-era shapes kept for `session/set_model`, which the 1.9 schema
// deleted outright while in-flight clients (Zed, Kimchi Studio, the VS Code
// extension) still call it. Served through the extension-method fallback —
// see the compat tests. The legacy top-level `models` field on new/load
// responses was dropped for the 1.9 line: spec-strict clients only get the
// schema surface, and Studio/VS Code both read the model catalogue from the
// `model` config option already.
export type ModelId = string
export interface SetSessionModelRequest {
	sessionId: SessionId
	modelId: ModelId
	_meta?: { [key: string]: unknown } | null
}
export type SetSessionModelResponse = Record<string, never>

/** Wire name of the upstream-removed set-model method, kept for old clients. */
const SET_MODEL_COMPAT_METHOD = "session/set_model"

interface ParentSessionLoadResult {
	response: LoadSessionResponse
	publication: Promise<void>
}

/**
 * `clientCapabilities._meta` opt-in key for detailed logout outcomes at
 * initialize. Clients that set it to `true` receive the structured revocation
 * result under the same key in LogoutResponse._meta; everyone else keeps the
 * exact pre-existing `{}` wire response. Nothing is ever added to
 * `agentCapabilities.auth.logout`.
 */
const LOGOUT_OUTCOME_META_KEY = "_kimchi.dev/logout_outcome"

export class KimchiAcpAgent {
	private readonly transcriptReplayHost: TranscriptReplayHost = {
		rootRecord: (sessionId) => this.sessions.get(sessionId),
		send: (params) => this.send(params),
		allocateAcpToolCallId: (record, piToolCallId, toolName) =>
			this.getOrAllocateAcpToolCallId(record, piToolCallId, toolName),
		displayText: (sessionId, text) => this.displayText(sessionId, text),
		displayArgs: (sessionId, toolName, args) => this.displayArgs(sessionId, toolName, args),
		displayContent: (sessionId, content) => this.displayContent(sessionId, content),
		displayOptionalRecord: (sessionId, value) => this.displayOptionalRecord(sessionId, value),
		userMessageText,
		toolResultContent,
		wireSafeToolResult,
		clientOptedIntoMcpOAuthTurn: () => getClientOptedIntoMcpOAuthTurn(this.clientCapabilities),
		stripAnsi,
	}
	private sessions = new Map<string, SessionRecord>()
	private pendingSubagentEvents = new Map<string, SubagentSessionCreatedEvent[]>()
	private readonly subagentRegistry: SubagentRegistry<SessionRecord>
	private rootUiCleanups = new Map<string, () => void>()
	private readonly commandsRefresher = createCommandsRefresher({
		sessions: () => this.sessions,
		broadcast: (sessionId) => this.scheduleAvailableCommandsUpdate(sessionId),
	})
	private readonly sessionFactory: AcpSessionFactory
	private readonly subagentSessionResolver: (agentId: string) => AgentSession | undefined
	private readonly agentDir: string
	private readonly skillWatcher: SkillWatcher
	private readonly sessionLister: AcpSessionLister
	private readonly sessionLoader: AcpSessionLoader
	private readonly subagentReplayLoader: AcpSubagentReplayLoader
	private readonly mcpProbe: McpProbe | undefined
	private readonly sso: SsoFlowManager
	private readonly permissionsEnvFlag = process.env[PERMISSIONS_ENV_KEY]
	private clientCapabilities: ClientCapabilities | undefined
	/** Client opted into detailed logout outcomes at initialize
	 * (`_meta["_kimchi.dev/logout_outcome"] === true`). Default clients keep
	 * the exact `{}` logout response. */
	private clientOptedIntoLogoutOutcome = false
	// Track non-text prompt block types we've already warned about so a
	// misbehaving client that sends 1000 image blocks doesn't flood stderr.
	private warnedBlockTypes = new Set<string>()
	// In-flight loadSession calls, keyed by session id. Without this, two
	// concurrent loads of the same id both pass the `sessions.has()` guard, open
	// the JSONL twice, and the later registration overwrites (and leaks) the
	// earlier session record.
	private loadingSessions = new Map<string, Promise<LoadSessionResponse>>()
	private readonly parentSessionLoads = new Map<string, Promise<void>>()
	private shutdownPromise: Promise<void> | undefined
	/**
	 * FIFO tail of in-flight credential mutations: only one durable tail
	 * (browser login persistence, settled-SSO, an active prompt's refresh or
	 * fan-out) executes at a time, so their durable writes never interleave;
	 * always re-armed with callbacks absorbed so one failure cannot wedge a
	 * later login/logout or the shutdown join.
	 */
	private authGateTail: Promise<void> = Promise.resolve()
	/**
	 * Monotonic credential generation: incremented after each completed
	 * mutation; sessions compare their captured stamp against it to detect a
	 * stale pre-mutation snapshot.
	 */
	private credentialEpoch = 0
	/** Held-prompt plan reviews finalize when permissions reports the review
	 * closed without a follow-up turn (rework / menu dismissal). Execution
	 * decisions are pi-observable (agent_start) and never notify. */
	private readonly unsubPlanReviewClosed: () => void = subscribePlanReviewClosed((notifiedSessionId) => {
		const entry = this.sessions.get(notifiedSessionId)
		const turn = entry?.turn
		if (!entry || !turn?.planReviewHeld || turn.planReviewExecuting) return
		this.finalizeHeldPlanReviewTurn(entry, turn)
	})

	/**
	 * Resolve the initial permission mode for a session.
	 */
	private getInitialPermissionMode(session: AgentSession): PermissionModeState {
		const cwd = session.sessionManager.getCwd()
		const { loaded } = loadConfig({ cwd })
		return resolveInitialPermissionMode(
			session.sessionManager,
			this.permissionsEnvFlag,
			resolveCliPermissionMode(),
			loaded,
		)
	}

	constructor(
		private readonly conn: AgentContext,
		options: RunAcpOptions,
		/** Test seam: production always builds the default manager. Shared by
		 * the `kimchi-sso*` authenticate() path and the `_kimchi.dev/sso_*` ext
		 * methods so one-flow-per-connection holds across both. */
		ssoManager?: SsoFlowManager,
	) {
		this.subagentSessionResolver = options.subagentSessionResolver ?? (() => undefined)
		this.sessionFactory =
			options.sessionFactory ??
			defaultSessionFactory(
				options,
				(event) => this.onSubagentSessionCreated(event),
				(event) => this.onSubagentSessionFailed(event),
			)
		this.agentDir = options.agentDir
		this.sessionLister = options.sessionLister ?? defaultSessionLister(options)
		this.sessionLoader =
			options.sessionLoader ??
			defaultSessionLoader(
				options,
				(event) => this.onSubagentSessionCreated(event),
				(event) => this.onSubagentSessionFailed(event),
			)
		this.subagentReplayLoader = options.subagentReplayLoader ?? defaultSubagentReplayLoader(options)
		this.subagentRegistry = new SubagentRegistry<SessionRecord>({
			enabled: () => clientSupportsSubagents(this.clientCapabilities),
			send: (params) => this.send(params),
			rootExists: (sessionId) => this.sessions.has(sessionId),
			loadRecovered: async (association) => {
				const result = await this.subagentReplayLoader(association)
				const session = "session" in result ? result.session : result
				const fallback = "session" in result ? result.modelFallbackMessage : undefined
				try {
					return this.createSubagentReplayProjection(session, association, fallback)
				} catch (error) {
					const resources = session.resourceLoader as { dispose?: () => void } | undefined
					resources?.dispose?.()
					session.dispose()
					throw error
				}
			},
			projectReplay: (association, session) => this.createSubagentReplayProjection(session, association),
			replay: (_parent, _association, projection, replayHistory) => {
				if (replayHistory) this.replaySubagentTranscript(projection.record.session, projection.record)
				else this.seedBlockCounterFromBranch(projection.record.session, projection.record)
			},
		})
		this.mcpProbe = options.mcpProbe
		this.sso = ssoManager ?? new SsoFlowManager(SSO_FLOW_MANAGER_DEPS)
		this.skillWatcher = createSkillWatcher({
			agentDir: options.agentDir,
			getSkillPathSources: () => ({
				// Kimchi-config skillPaths, re-read per change event so mid-process config edits are picked up.
				configSkillPaths: loadKimchiConfig().skillPaths ?? [],
				cliAdditionalSkillPaths: options.additionalSkillPaths ?? [],
			}),
			requestRefresh: () => this.commandsRefresher.request(),
		})
	}

	async initialize(request: InitializeRequest): Promise<InitializeResponse> {
		setAcpClientInfo(request.clientInfo ?? { name: "unknown", version: "0.0.0" })

		this.clientCapabilities = request.clientCapabilities
		this.clientOptedIntoLogoutOutcome = request.clientCapabilities?._meta?.[LOGOUT_OUTCOME_META_KEY] === true
		// One CLI process = one ACP client: the opt-in steers BOTH the wire
		// (background_run_start/background_run_end emission below and in the session event
		// subscriber) and the bash-background session policy (turns yielding
		// live commands vs. the completion guard) for every session this
		// server creates.
		setBackgroundRunsPermitted(getClientOptedIntoBackgroundRuns(request.clientCapabilities))
		setPRMonitoringPermitted(getClientOptedIntoPRMonitoring(request.clientCapabilities))
		setSessionMessagesPermitted(getClientOptedIntoSessionMessages(request.clientCapabilities))
		setFermentPermitted(getClientOptedIntoFerment(request.clientCapabilities))

		const modelRuntime = await createSsoAwareModelRuntime(this.agentDir)
		const modelRegistry = new ModelRegistry(modelRuntime)
		const supportsImages = modelRegistry.getAvailable().some((m) => modelSupportsImages(m))

		// ACP Registry compliance: advertise at least one auth method.
		//
		// Cast AI SSO first: clients that pick the first advertised
		// method get SSO as the default. `kimchi-sso` follows the configured
		// region and is only advertised when that region has an Auth0 tenant
		// (mirrors the TUI selector hiding SSO for self-hosted); the pinned
		// companions cover every tenant region so clients can pick explicitly.
		// Agent Auth + Terminal Auth stay as fallbacks, and old Studio versions
		// ignore the kimchi-sso* ids and keep calling `kimchi-agent` — the
		// advertised list doubles as the capability signal.
		const configuredRegionHasSsoTenant = oauthConfigForRegion(REGIONS[resolveEndpoints().region]) !== undefined
		const authMethods: AuthMethod[] = [
			...(configuredRegionHasSsoTenant
				? [
						{
							id: KIMCHI_SSO_AUTH_METHOD_ID,
							name: "Cast AI SSO",
							description: "Sign in with your Cast AI account",
						},
					]
				: []),
			// Region-pinned SSO companions for clients that can pick a region.
			...ssoAvailableRegions().map(ssoRegionAuthMethod),
			{
				id: KIMCHI_AGENT_AUTH_METHOD_ID,
				name: "Kimchi Login",
				description: "Authenticate via browser to Kimchi",
			},
			// Region-pinned companions for clients that can pick a region.
			...selectableRegions().map(regionAuthMethod),
		]
		if (request.clientCapabilities?.auth?.terminal === true) {
			authMethods.push({
				id: "kimchi-terminal",
				name: "Log in from terminal",
				description: "Run Kimchi's interactive login flow",
				type: "terminal",
				args: ["login"],
			})
		}

		return {
			protocolVersion: PROTOCOL_VERSION,
			agentInfo: {
				name: "kimchi",
				version: getVersion(),
			},
			agentCapabilities: {
				loadSession: true,
				// Advertise logout support so clients know they can call
				// `unstable_logout` to clear stored credentials.
				auth: { logout: {} },
				// `list: {}` advertises support for session/list per spec
				// (SessionListCapabilities is `{ _meta? }` — empty object means
				// "supported"). loadSession remains the top-level flag because
				// the spec hasn't unified it under sessionCapabilities yet.
				sessionCapabilities: { list: {}, close: {}, resume: {}, fork: {}, systemPrompt: { mode: { override: {} } } },
				promptCapabilities: { image: supportsImages, audio: false, embeddedContext: false },
				mcpCapabilities: { http: true, sse: false },
				// Extended capabilities
				_meta: kimchiDevMetaOf({
					...ADVERTISED_CAPABILITIES,
					...(this.mcpProbe ? {} : { probe_mcp_server: false }),
					// Advertises that the agent emits generated files at turn end
					// as `resource_link` chunks carrying
					// `_meta["kimchi.dev"].type = "artifact"`.
					artifacts: true,
					// Advertises the background-runs GATE: clients that opt in at
					// initialize with the same key get async background runs plus
					// background_run_start/background_run_end; everyone else keeps the completion guard
					// (pre-#1616) so no client sees a ghost run without a stop
					// button. Note the agent NEEDS this flag advertised only so
					// clients feature-detect the gate; emission is opt-in gated.
					[BACKGROUND_RUNS_CAPABILITY]: true,
					[MCP_OAUTH_TURN_CAPABILITY]: true,
					[PR_MONITORING_CAPABILITY]: true,
					[SESSION_MESSAGES_CAPABILITY]: true,
					[FERMENT_CAPABILITY]: true,
					[MODEL_THINKING_CAPABILITY]: MODEL_THINKING_VERSION,
					// Cast AI SSO login via the stepwise `_kimchi.dev/sso_*` ext
					// methods. Clients gate their SSO UI on this flag.
					sso: true,
				}),
			},
			authMethods,
		}
	}

	async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
		// Cursor pagination is out of scope for v1. `additionalDirectories`
		// (@experimental) is honored when non-empty by the default lister.
		const piSessions = await this.sessionLister(params)
		// Dedupe by session id: the default lister merges results from multiple
		// roots (cwd + additionalDirectories), and the same session can surface
		// twice when a client passes its cwd as one of the additional roots.
		// Keep first occurrence so cwd-listed entries win.
		const seen = new Set<string>()
		const sessions: ReturnType<typeof toAcpSessionInfo>[] = []
		for (const s of piSessions) {
			if (seen.has(s.id)) continue
			seen.add(s.id)
			// Preserve the established ACP visibility rule for all clients. A
			// parent marks both delegated runs and ordinary user forks; exposing
			// the latter requires a separately negotiated capability.
			if (s.parentSessionPath) continue
			sessions.push(toAcpSessionInfo(s))
		}
		// Sort newest-first by updatedAt so Zed's picker surfaces recent threads
		// at the top without client-side sorting.
		sessions.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
		// Explicit `nextCursor: null` signals end-of-pagination per the v1 spec
		// so clients don't infer it from an omitted field.
		return { sessions, nextCursor: null }
	}

	async authenticate(params: AuthenticateRequest): Promise<AuthenticateResponse> {
		// Agent Auth ("kimchi-agent") follows the configured region; the pinned
		// "kimchi-agent-<regionId>" companions authenticate against that region
		// regardless of config. Terminal Auth ("kimchi-terminal") is resolved
		// out-of-band: the client launches `kimchi login` as a separate process,
		// so this method is never called for it.
		const region = authMethodRegion(params.methodId)
		if (region === undefined) {
			throw RequestError.invalidParams(undefined, `unknown auth method: ${params.methodId}`)
		}

		// Cast AI SSO (OAuth code + PKCE) rides the stepwise ext-method manager:
		// the loopback callback works on localhost, so the plain path opens the
		// browser harness-side. Studio drives the `_kimchi.dev/sso_*` ext methods
		// itself; see ext-methods/sso.ts.
		if (isSsoAuthMethodId(params.methodId)) {
			return this.authenticateViaSso(region)
		}

		// Run the browser OAuth flow: starts a local callback server, opens the
		// user's browser to the Kimchi web app, and awaits the resulting token.
		// The success page copy names no client: this flow may be launched by any
		// ACP client, so it stays neutral instead of the terminal CLI wording.
		//
		// Self-hosted resolves its web-app URL from the stored endpoints —
		// ACP clients have no interactive prompt surface, so a missing value
		// fails fast here with the actionable configuration error instead of
		// being prompted for. ACP cannot run endpoint discovery itself (no URL
		// input); logins created by the TUI /login or `kimchi login
		// <console-url>` persist the discovered endpoints that this path then
		// resolves.
		const selfHostedEndpoints = region === "self-hosted" ? resolveSelfHostedEndpoints() : undefined
		let token: string
		try {
			;({ token } = await authenticateViaBrowser({
				webAppUrl: endpointsForRegion(region, { endpoints: selfHostedEndpoints }).webAppUrl,
				successMessage: ACP_SUCCESS_MESSAGE,
			}))
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error)
			throw RequestError.internalError(undefined, `Browser authentication failed: ${detail}`)
		}
		if (!token) {
			throw RequestError.internalError(undefined, "Browser authentication did not return a token")
		}

		// Persist the key so new sessions pick it up via the login extension's
		// session_start handler (which reads loadConfig().apiKey), with its region
		// and — for self-hosted — the console URL and discovery endpoints it was
		// authenticated against.
		// The durable tail below — first credential write through the live runtime
		// fan-out — runs inside the credential gate, FIFO with every other mutation
		// (a settled-SSO login, an active prompt's durable refresh). The browser
		// wait above stays OUTSIDE the gate: it holds no credentials and can run for
		// minutes, so parking it would block an unrelated logout or refresh.
		return await this.withAuthGate(async () => {
			const persist: WriteApiKeyOptions = { region }
			if (selfHostedEndpoints) persist.selfHostedEndpoints = selfHostedEndpoints
			writeApiKey(token, undefined, persist)
			// A replacement invalidates earlier marks, but a repeated key retains its
			// observed rejection through a cached refresh until authentication succeeds.
			prepareCredentialForLogin(token, KIMCHI_PROVIDER_ID)

			// Eagerly refresh the model cache so the subsequent newSession() call
			// finds available models without another round-trip.
			await updateModelsConfig(join(this.agentDir, "models.json"), token)

			// Write Pi's credential store and refresh every OPEN session's ModelRuntime:
			// hasConfiguredAuth reads a snapshot captured at session creation, so without
			// this an already-open session keeps rejecting with -32000 until respawned. A
			// failing refresh must not fail the login — the credential is persisted and
			// the next action re-reads it.
			await syncPiAuth(loginAuthPath(this.agentDir), join(this.agentDir, "models.json"), token)
			await this.stampSessionsAfterCredentialMutation()
			return {}
		})
	}

	/** Plain-authenticate Cast AI SSO path (non-Studio ACP clients): reuse the
	 * stepwise ext-method flow but open the browser harness-side. Shares the
	 * manager's one-flow-per-connection slot, so it serializes with the ext
	 * methods (SSO_IN_PROGRESS protects against interleaved logins). */
	private async authenticateViaSso(region: RegionId): Promise<AuthenticateResponse> {
		const begin = await this.sso.begin({ region })

		// The e2e seam skips the opener (TUI e2e parity with
		// authenticateViaBrowser).
		if (readE2eSeam("KIMCHI_E2E_FAKE_BROWSER_OPEN") !== "1") {
			try {
				await open(begin.authorizeUrl)
			} catch {
				// Headless/SSH machines: no browser opens and no surface ever shows
				// the URL — fail fast with the sign-in link instead of hanging
				// until the loopback timeout.
				this.sso.cancel({ requestId: begin.requestId })
				throw RequestError.internalError(
					undefined,
					`Could not open a browser for Cast AI sign-in. Open ${begin.authorizeUrl} manually, then retry.`,
				)
			}
		}

		// sso_await settles either directly to authenticated (single-org listing)
		// or to org_selection_required. This path has no interactive picker, so
		// a parked multi-org flow is torn down and surfaced as a typed,
		// actionable SSO_IDP_ERROR (data.code preserved so clients keep their
		// branch point) — org picking is the Studio ext-method flow's job. Any
		// terminal failure propagates and consumes the flow, so a retry starts
		// clean.
		const awaitResponse = await this.sso.awaitResult({ requestId: begin.requestId })
		if (awaitResponse.status === "org_selection_required") {
			this.sso.cancel({ requestId: begin.requestId })
			throw ssoError(
				"SSO_IDP_ERROR",
				`This Cast AI account has ${awaitResponse.organizations.length} organizations. Sign in from the Kimchi app, where you can choose an organization during login.`,
			)
		}
		await this.applySsoSettledCredential()
		return {}
	}

	/** Apply the manager's settled credential — the one shared piece of the
	 * settle tail: consume takeSettledCredential() and, when a login just
	 * settled, persist + fan out + refresh. No-op for a settle that carries no
	 * credential (e.g. org_selection_required). */
	private async applySsoSettledCredential(): Promise<void> {
		const settled = this.sso.takeSettledCredential()
		if (!settled) return
		// The settle tail is the shared durable credential mutation for both SSO entry
		// points, so it runs inside the credential gate, FIFO with every other
		// mutation. The sso_begin/sso_await waits stayed OUTSIDE the gate: they park
		// on the user's browser and hold no credentials.
		await this.withAuthGate(() => this.settleSsoCredential(settled.credential, settled.org))
	}

	/** Run an SSO ext-method manager call and apply the settle tail to its
	 * response. The one seam through which `_kimchi.dev/sso_await` and
	 * `_kimchi.dev/sso_select_org` reach the manager, so the tail cannot drift
	 * between the two arms. */
	private async settleSsoExtMethod(
		call: (params: Record<string, unknown>) => Promise<Record<string, unknown>>,
		params: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		const response = await call(params)
		await this.applySsoSettledCredential()
		return response
	}

	/**
	 * Settle tail of a successful Cast AI SSO login — shared by the
	 * authenticate() path above and the `_kimchi.dev/sso_*` ext methods. Mirrors
	 * completeKimchiSsoLogin in the login extension (TUI):
	 *
	 * 1. Drop a stale config.json apiKey: the startup sync mirrors it into
	 *    auth.json and would overwrite the OAuth entries at the next launch.
	 * 2. Persist the signed-in region so endpoint derivation matches the
	 *    tenant the user authenticated against.
	 * 3. Store the org-scoped credential durably before clearing rejection
	 *    state for the credential it replaces.
	 * 4. Refresh models metadata with the fresh bearer (cached fallback
	 *    allowed, like the browser-key flow) and stamp the org header on every
	 *    Kimchi provider — the gateway routes SSO requests by
	 *    X-CastAi-Organization-Id (covers the cached-fallback path too).
	 * 5. Fan the org-scoped credential out to every Kimchi-managed provider in
	 *    models.json (sub-providers resolve auth per provider id).
	 * 6. Refresh every OPEN session's ModelRuntime snapshot (same rationale as
	 *    authenticate()). updateModelsConfig already clears stale marks only
	 *    after an authenticated fetch; the settle tail must not clear a cached-401 fallback.
	 */
	private async settleSsoCredential(credential: OAuthCredentials, org: KimchiOrganization): Promise<void> {
		clearApiKey()
		// `region` rides the credential extras (untyped in pi-ai's OAuthCredentials,
		// same access pattern as the login extension's completeKimchiSsoLogin).
		const credentialRegion = (credential as { region?: unknown }).region
		if (isRegionId(credentialRegion)) {
			writeRegion(credentialRegion)
		}
		const modelsPath = join(this.agentDir, "models.json")
		const authPath = loginAuthPath(this.agentDir)
		const orgScopedCredential = { ...credential, orgId: org.id, orgName: org.name }
		// A failed refresh with no cached models must not leave old stored
		// credentials with their rejection removed. Store the replacement first.
		await syncOAuthCredentialToKimchiProviders(authPath, modelsPath, orgScopedCredential)
		// Retire anonymous/replaced-credential state before refreshing. Preserve
		// this bearer's known rejection through a transient cached fallback.
		prepareCredentialForLogin(credential.access, KIMCHI_PROVIDER_ID)
		await updateModelsConfig(modelsPath, credential.access, {
			allowCachedFallback: true,
			organizationId: org.id,
		})
		applyOrganizationHeader(modelsPath, org.id)
		await syncOAuthCredentialToKimchiProviders(authPath, modelsPath, orgScopedCredential)
		await this.stampSessionsAfterCredentialMutation()
	}

	/**
	 * Run `fn` as the next credential mutation, strictly FIFO with every other
	 * gated mutation: the returned promise settles with `fn`'s value/error,
	 * while `authGateTail` is always re-armed to a callback-absorbed promise so
	 * one failing mutation can never wedge a later login/logout (or the
	 * shutdown join). Only durable credential-mutation tails may enter here;
	 * browser waits and session lifetimes stay outside the gate.
	 */
	private withAuthGate<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.authGateTail.then(fn)
		this.authGateTail = run.then(
			() => undefined,
			() => undefined,
		)
		return run
	}

	/**
	 * Complete a credential mutation: refresh every live session's ModelRuntime
	 * snapshot without network, stamp the sessions whose refresh SUCCEEDED with
	 * the next credential epoch, then publish the epoch. Sessions whose refresh
	 * failed keep their old stamp, so they stay stale and their prompt preflight
	 * rejects with auth-required instead of submitting provider work with the
	 * pre-mutation credential. Sessions created while the mutation ran are not
	 * in `sessions` yet and are stamped stale by construction.
	 */
	private async stampSessionsAfterCredentialMutation(): Promise<void> {
		const nextEpoch = this.credentialEpoch + 1
		await Promise.all(
			[...this.sessions.values()].map((record) =>
				record.session.modelRuntime.refresh({ allowNetwork: false }).then(
					() => {
						record.credentialEpoch = nextEpoch
					},
					() => {
						// A failing refresh must not fail the login; the session stays stamped
						// stale (see above).
					},
				),
			),
		)
		this.credentialEpoch = nextEpoch
	}

	async logout(_params: LogoutRequest): Promise<LogoutResponse> {
		// The whole logout coordinator (local detachment, live-session invalidation,
		// best-effort revocation) runs inside the credential gate, FIFO with every other
		// mutation: a login queued before it completed its durable writes, and one
		// queued after cannot resurrect the revoked credentials.
		const result = await this.withAuthGate(() =>
			performKimchiLogout({
				authPath: loginAuthPath(this.agentDir),
				invalidateRuntime: () => this.invalidateSessionsAfterLogout(),
			}),
		)
		if (result.revocation.status === "unconfirmed") {
			// Fixed, secret-free wording on the existing logging channel: revocation
			// failure alone must not fail the logout RPC (local cleanup succeeded), but the
			// operator gets an honest record that the provider may still honor the token.
			process.stderr.write(
				"kimchi logout: signed out locally, but the identity provider could not confirm refresh-token revocation\n",
			)
		}
		// Default wire response stays exactly {}: a client that opted into nothing sees
		// changed security behavior but no new fields; opted-in clients get the structured
		// outcome under the same initialize key (a declared SDK type — no cast, no root field).
		if (!this.clientOptedIntoLogoutOutcome) return {}
		return { _meta: { [LOGOUT_OUTCOME_META_KEY]: result } }
	}

	/**
	 * Runtime-invalidation callback for performKimchiLogout, running after the
	 * disk clears were attempted:
	 *
	 * 1. Publish the next credential epoch first, so every live session's stamp
	 *    is immediately stale even if the sweep below fails partway.
	 * 2. Cancel parked prompts and latch the unsolicited-cancel wake ramp.
	 *    Already-started turns are deliberately NOT aborted (their bearer may
	 *    already have left the process); the epoch/preflight gate is what keeps
	 *    every new or parked turn from starting with pre-logout runtime auth.
	 * 3. Sequentially detach each live session's Kimchi runtime API-key
	 *    overlays and refresh its runtime without network, stamping the
	 *    post-logout epoch only after both succeed. A failed removal or refresh
	 *    leaves that session stamped stale (its prompt preflight returns the
	 *    existing -32000 auth-required error) and fails the callback with one
	 *    generic, secret-free error so no pre-logout runtime auth survives.
	 */
	private async invalidateSessionsAfterLogout(): Promise<void> {
		this.credentialEpoch += 1
		const logoutEpoch = this.credentialEpoch
		for (const entry of this.sessions.values()) {
			cancelPendingPrompts(entry)
			// A wake still ramping (steer submitted, agent_start not yet arrived) has neither
			// context to mark — latch the cancel so the run it starts is cancelled immediately.
			if (!entry.turn && !entry.unsolicitedTurn) entry.unsolicitedCancelRequested = true
		}
		let refreshFailed = false
		for (const entry of this.sessions.values()) {
			try {
				// Kimchi overlays must be gone before the no-network refresh; a rejected removal fails this sweep.
				await removeKimchiRuntimeApiKeys(entry.session.modelRuntime)
				await entry.session.modelRuntime.refresh({ allowNetwork: false })
				entry.credentialEpoch = logoutEpoch
			} catch {
				// Stamped stale by construction — see the doc comment above.
				refreshFailed = true
			}
		}
		if (refreshFailed) {
			throw new Error("Kimchi logout could not invalidate one or more live session runtimes")
		}
	}

	async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
		// Capture the credential epoch BEFORE creating the session: a mutation completing
		// while the factory runs leaves the new runtime's snapshot pre-mutation, so the
		// epoch check below rejects the session through the existing auth-required path
		// (the catch disposes the orphan); the gate is deliberately NOT held here.
		const credentialEpoch = this.credentialEpoch
		const { resources } = readAcpSessionSetup(params)
		const session = await this.sessionFactory({
			...params,
			holdOAuthTurn: getClientOptedIntoMcpOAuthTurn(this.clientCapabilities),
		})
		// Captured for the identity-checked catch unwind: a concurrent
		// attach of the same id may own the prompter registry by then.
		let ownPrompter: ReturnType<typeof createAcpPermissionPrompter> | undefined
		let ownFlagController: SessionPermissionFlagController | undefined
		// Set once this call marks the session pending, so a throw before that leaves another call's mark alone.
		let markedPending = false
		try {
			if (this.credentialEpoch !== credentialEpoch) {
				// A credential mutation completed during creation: the runtime captured
				// pre-mutation auth and must never start provider work. Reject through the
				// auth-required path; the catch below disposes the orphan session.
				throw sessionCredentialEpochStaleError()
			}
			const initialMode = this.getInitialPermissionMode(session)
			assertSessionHasModel(session)
			// Credential gate (work item #367): a keyless machine must reject
			// here, not only at first prompt — this is the earliest reactive
			// login trigger clients consume.
			assertSessionModelHasAuth(session)

			const sessionId = session.sessionId
			setSnapshotArtifactsOptIn(session.sessionManager, getClientOptedIntoArtifacts(this.clientCapabilities))
			const uiContext = this.createUiContext(session)
			ownFlagController = registerPermissionFlagController(
				session,
				initialMode,
				(params) => this.send(params),
				() => buildConfigOptions(record, initialMode.mode, getClientOptedIntoModelThinking(this.clientCapabilities)),
			)
			// Build the record early so the ACP prompter can allocate ACP
			// toolCallIds that match the ids later emitted by tool_execution_start.
			// The unsubscribe placeholder is replaced after bindAcpExtensions so no
			// extension events are dropped before this.sessions is populated.
			const record: SessionRecord = {
				session,
				thinkingLevelByModel: readSessionThinkingSelections(session.sessionManager.getEntries()),
				unsubscribe: () => {},
				cwd: session.sessionManager.getCwd(),
				// Stamped with the captured epoch: a mutation completing between the check above and
				// registration leaves this session stale by construction — its prompt preflight rejects.
				credentialEpoch,
				nextBlockId: 0,
				contentIndexToBlockId: new Map(),
				streamDesanitizers: new Map(),
				streamedText: new Map(),
				emittedModelMeta: new Map(),
				nextToolCallId: 0,
				toolCallIdMap: new Map(),
				pendingAgentSessionLinks: new Map(),
				heldBackgroundToolCalls: new Map(),
				skillCommands: new Map(),
				steerEchoRewrites: [],
				ownFlagController,
			}
			ownPrompter = createAcpPermissionPrompter(
				this.conn,
				sessionId,
				uiContext,
				(piToolCallId, toolName, agentId) => this.getOrAllocateAcpToolCallId(record, piToolCallId, toolName, agentId),

				record.cwd,
				(piToolCallId, agentId) => this.releaseEscalatedAcpToolCallId(record, piToolCallId, agentId),
			)
			registerAcpPrompter(sessionId, ownPrompter)
			record.ownPrompter = ownPrompter
			// session_start runs inside the binding; see src/shared/session-ready.ts.
			markSessionPending(sessionId)
			markedPending = true
			await this.bindAcpExtensions(session, uiContext)

			// Populate skill commands only after binding: extensions contribute
			// cwd-local skill roots to the loader during resources_discover, so
			// the palette and /skill: parsing see every skill exactly once.
			this.populateSkillCommands(session, record)
			record.resourceOptions = resources
			this.skillWatcher.addSession(record)

			record.unsubscribe = session.subscribe((event) => this.onSessionEvent(sessionId, event))
			this.subagentRegistry.release(sessionId)
			this.sessions.set(sessionId, record)

			this.flushPendingSubagentEvents(sessionId)
			this.startPlanTracker(record, sessionId)

			this.scheduleAvailableCommandsUpdate(sessionId)
			this.scheduleProjectTrustUpdate(sessionId)

			this.restoreModelThinking(record)
			const configOptions = buildConfigOptions(
				record,
				initialMode.mode,
				getClientOptedIntoModelThinking(this.clientCapabilities),
			)
			// Seed the tracker with what the client is about to receive, so the
			// first message_start only re-publishes when the router's pick has
			// actually changed the label.
			record.lastModelOptionName = autoOptionName(configOptions)
			markSessionReady(sessionId)
			return {
				sessionId,
				configOptions,
			}
		} catch (err) {
			if (markedPending) discardPendingSession(session.sessionId)
			// Only when registration actually ran — an `undefined` expected
			// value means UNCONDITIONAL delete, which could evict a concurrent
			// same-id session's registry slots (e.g. loading a corrupted
			// duplicate of a LIVE session's file hits this catch).
			if (ownPrompter) unregisterAcpPrompter(session.sessionId, ownPrompter)
			if (ownFlagController && unregisterSessionPermissionFlagController(session.sessionId, ownFlagController)) {
				clearPermissionModeEnv(session.sessionId)
			}
			await this.disposeOrphanSession(session)
			throw err
		}
	}

	private createUiContext(session: AgentSession): ExtensionUIContext {
		// Build the ExtensionUIContext that pi's runner routes `ctx.ui.*` calls
		// through. Bound to a single session for its lifetime — the connection,
		// capabilities, and `send` callback are all session-scoped state.
		const context = createAcpUIContext(this.conn, session.sessionId, this.clientCapabilities, (params) =>
			this.send(params),
		)
		this.rootUiCleanups.get(session.sessionId)?.()
		this.rootUiCleanups.set(
			session.sessionId,
			registerAcpRootUIContext(session.sessionId, context, () => clientSupportsSubagents(this.clientCapabilities)),
		)
		return context
	}

	private async bindAcpExtensions(session: AgentSession, uiContext: ExtensionUIContext): Promise<void> {
		await session.bindExtensions({
			uiContext,
			// Mode is "rpc" so extensions can branch on `ctx.mode === "rpc"` to detect
			// this transport (added in pi-coding-agent 0.78.1). `ctx.hasUI` is derived
			// from the uiContext by the runner, so extensions that only check the
			// legacy boolean keep working too.
			mode: "rpc",
			onError: (err) => {
				process.stderr.write(`acp ext error [${err.extensionPath}] ${err.event}: ${err.error}\n`)
			},
		})

		// Activate the Skill tool if the claude-code-skills extension registered it.
		// This gives ACP sessions the same model-driven skill loading that TUI has
		// by default (skills === true).
		if (session.getToolDefinition("Skill")) {
			const active = new Set(session.getActiveToolNames())
			if (!active.has("Skill")) {
				session.setActiveToolsByName([...active, "Skill"])
			}
		}
	}

	private populateSkillCommands(session: AgentSession, record: SessionRecord): void {
		record.skillCommands = discoverSkillCommandsMap(session)
	}

	/** Start forwarding this session's Todo store writes to the ACP client. */
	private startPlanTracker(record: SessionRecord, sessionId: string): void {
		const tracker = new AcpPlanTracker({
			sessionId,
			send: (params) => this.send(params),
		})
		tracker.start()
		record.planTracker = tracker
		// Startup hooks and restored sessions can populate Todos before subscription.
		tracker.emitRestoredSnapshot()
	}

	// NOTE: upstream never stabilized this method — it was removed from the
	// schema in favor of session/set_config_option. `unstable_setSessionModel`
	// is kept as purely our legacy-compat surface (served to old clients over
	// the removed wire name via the extMethod fallback); the name's `unstable_`
	// prefix intentionally signals "not part of the current spec".
	async unstable_setSessionModel(params: SetSessionModelRequest): Promise<SetSessionModelResponse> {
		this.rejectSubagentMutation(params.sessionId)
		const record = this.sessions.get(params.sessionId)
		if (!record) {
			throw RequestError.invalidParams(undefined, `unknown sessionId ${params.sessionId}`)
		}
		await this.doSetModel(record, params.modelId)
		return {}
	}

	async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
		this.rejectSubagentMutation(params.sessionId)
		const record = this.sessions.get(params.sessionId)
		if (!record) {
			throw RequestError.invalidParams(undefined, `unknown sessionId ${params.sessionId}`)
		}
		switch (params.configId) {
			case "permissions-mode": {
				this.doSetPermissionMode(record, params.value ? `${params.value}` : "")
				break
			}
			case "model": {
				await this.doSetModel(record, params.value ? `${params.value}` : "")
				break
			}
			case "reasoning_effort": {
				this.doSetThinkingLevel(record, params.value ? `${params.value}` : "")
				break
			}
			default:
				throw RequestError.invalidParams(undefined, `unknown config option ${params.configId}`)
		}
		return {
			configOptions: buildConfigOptions(
				record,
				this.getInitialPermissionMode(record.session).mode,
				getClientOptedIntoModelThinking(this.clientCapabilities),
			),
		}
	}

	private doSetPermissionMode(record: SessionRecord, mode: string): PermissionMode {
		const permissionMode = mode as PermissionMode
		if (!PERMISSION_MODES.includes(permissionMode)) {
			throw RequestError.invalidParams(undefined, `invalid mode ${permissionMode}`)
		}
		if (!isModeAllowed(permissionMode)) {
			throw RequestError.invalidParams(
				undefined,
				`mode "${permissionMode}" is not allowed by your organization's policy. Allowed: ${[...getAllowedModes()].join(", ")}`,
			)
		}
		const sessionId = record.session.sessionId
		const { sessionManager } = record.session
		const state: PermissionModeState = { mode: permissionMode, initiatedBy: "user", source: "runtime" }
		persistPermissionModeIfChanged(sessionManager, (...args) => sessionManager.appendCustomEntry(...args), state)
		setPermissionMode(sessionId, state)
		return permissionMode
	}

	private async setModelThinking(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const record = this.sessions.get(typeof params.sessionId === "string" ? params.sessionId : "")
		if (!record) throw RequestError.invalidParams(undefined, "sessionId must identify a current session")
		if (typeof params.modelId !== "string" || !splitModelRef(params.modelId)) {
			throw RequestError.invalidParams(undefined, "modelId must be a concrete provider/modelId reference")
		}
		const currentRef = record.session.model ? refFromModel(record.session.model) : undefined
		const target = findModelByRef(getSessionModelRegistry(record.session), params.modelId)
		if (!target || modelVirtualIdentity(target)) {
			throw RequestError.invalidParams(undefined, `model not available for Thinking level selection: ${params.modelId}`)
		}
		const selection = thinkingSelection(
			currentRef === params.modelId && record.session.model ? record.session.model : target,
		)
		const thinkingLevel = parseModelThinkingLevel(params.value)
		if (
			selection.mode !== "levels" ||
			selection.selectable.length < 2 ||
			!thinkingLevel ||
			!selection.selectable.includes(thinkingLevel)
		) {
			throw RequestError.invalidParams(
				undefined,
				`invalid thinking level "${params.value}" for model ${params.modelId}`,
			)
		}

		if (currentRef !== params.modelId) await this.doSetModel(record, params.modelId, false)
		if (!record.session.model || refFromModel(record.session.model) !== params.modelId) {
			throw RequestError.invalidParams(
				undefined,
				"the session model changed during Thinking level selection; retry the request",
			)
		}
		this.doSetThinkingLevel(record, thinkingLevel)
		const configOptions = () =>
			buildConfigOptions(
				record,
				this.getInitialPermissionMode(record.session).mode,
				getClientOptedIntoModelThinking(this.clientCapabilities),
			)
		try {
			writeModelThinkingLevelDefault(params.modelId, thinkingLevel)
		} catch (error) {
			console.error(
				`[model-thinking] failed to persist ${params.modelId} default after applying session Thinking level:`,
				error,
			)
			// Retain the applied state, but let the client distinguish partial persistence failure.
			return { configOptions: configOptions(), persistenceFailed: true }
		}
		return { configOptions: configOptions() }
	}

	/** Apply a reasoning_effort set request; the value must be one of the
	 *  advertised (model-curated) levels. */
	private doSetThinkingLevel(record: SessionRecord, value: string): void {
		const { session } = record
		// The option is not advertised without a model, so a set in that state is invalid.
		if (!session.model) {
			throw RequestError.invalidParams(undefined, "no model is selected for this session")
		}
		if (getClientOptedIntoModelThinking(this.clientCapabilities) && modelVirtualIdentity(session.model)) {
			throw RequestError.invalidParams(undefined, "routed virtual models have no session Thinking level value")
		}
		const selection = thinkingSelection(session.model)
		if (selection.mode !== "levels" || selection.selectable.length === 0) {
			throw RequestError.invalidParams(undefined, "the current model offers no selectable thinking levels")
		}
		const thinkingLevel = parseModelThinkingLevel(value)
		if (!thinkingLevel || !selection.selectable.includes(thinkingLevel)) {
			throw RequestError.invalidParams(
				undefined,
				`invalid thinking level "${value}". available levels: ${selection.selectable.join(", ")}`,
			)
		}
		session.setThinkingLevel(thinkingLevel)
		this.rememberModelThinking(record, thinkingLevel)
	}

	/** Keep per-model Thinking memory aligned with both user and harness selections. */
	private rememberModelThinking(record: SessionRecord, value: AgentSession["thinkingLevel"]): void {
		const { session } = record
		if (!session.model || !getClientOptedIntoModelThinking(this.clientCapabilities)) return
		if (modelVirtualIdentity(session.model)) return
		const modelId = refFromModel(session.model)
		if (record.thinkingLevelByModel.get(modelId) === value) return
		record.thinkingLevelByModel.set(modelId, value)
		session.sessionManager.appendCustomEntry(MODEL_THINKING_SELECTION_ENTRY_TYPE, { modelId, value })
	}

	/** Resolve the current concrete model through session memory, then its
	 * concrete-model default, then the session's existing harness level. */
	private restoreModelThinking(record: SessionRecord): void {
		if (!getClientOptedIntoModelThinking(this.clientCapabilities)) return
		const { session } = record
		const model = session.model
		if (!model || modelVirtualIdentity(model)) return
		const selection = thinkingSelection(model)
		if (selection.mode !== "levels" || selection.selectable.length === 0) return

		const modelId = refFromModel(model)
		const remembered = record.thinkingLevelByModel.get(modelId)
		const stored = remembered ?? getModelThinkingLevelDefault(modelId)
		const clamped = clampToSelection(stored ?? session.thinkingLevel, selection)
		const thinkingLevel = parseModelThinkingLevel(clamped)
		if (!thinkingLevel) return
		if (session.thinkingLevel !== thinkingLevel) session.setThinkingLevel(thinkingLevel)
		this.rememberModelThinking(record, thinkingLevel)
	}

	private async doSetModel(record: SessionRecord, value: string, persist = true): Promise<string> {
		if (record.turn) {
			throw RequestError.invalidRequest(undefined, "a prompt is already in progress for this session")
		}
		if (!value) {
			throw RequestError.invalidParams(undefined, "modelId is required")
		}
		const { session } = record
		const sessionId = session.sessionId
		const modelRegistry = getSessionModelRegistry(session)
		const parsed = splitModelRef(value)
		if (!parsed) {
			throw RequestError.invalidParams(undefined, `invalid model format: "${value}". expected "provider/modelId".`)
		}
		const target = findModelByRef(modelRegistry, value)
		if (!target) {
			throw RequestError.invalidParams(
				undefined,
				`model not found: "${value}". available models: ${availableModelRefs(modelRegistry).join(", ")}`,
			)
		}

		try {
			// Ordinary model selections save a default; Thinking level-only switches stay session-scoped.
			await session.setModel(target, { persist })
		} catch {
			// Pi's setModel only throws "if no auth is configured for the model"
			throw RequestError.authRequired(undefined, `model ${refFromModel(target)} is not available: auth required`)
		}
		this.restoreModelThinking(record)
		// Both entry points advertise refreshed options here: the model-dependent
		// reasoning_effort set changes with the model, and unstable_setSessionModel's
		// legacy wire shape returns {}, so those clients can only learn it via push.
		this.send({
			sessionId,
			update: {
				sessionUpdate: "config_option_update",
				configOptions: buildConfigOptions(
					record,
					this.getInitialPermissionMode(session).mode,
					getClientOptedIntoModelThinking(this.clientCapabilities),
				),
			},
		})
		return value
	}

	async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
		return this.loadSessionInternal(params, true)
	}

	// session/resume (stable since the 1.9 schema line, advertised via
	// sessionCapabilities.resume): attach to an existing session WITHOUT
	// replaying its transcript — the client keeps its own history, so
	// re-emitting it before the response would duplicate every message.
	async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
		// mcpServers is optional on resume (unlike load) — normalize before
		// sharing the load pipeline.
		return this.loadSessionInternal({ ...params, mcpServers: params.mcpServers ?? [] }, false)
	}

	async forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
		readAcpSessionSetup(params)
		if (params.cursorId != null) {
			throw RequestError.invalidParams(
				undefined,
				"forking at a cursor is not supported; omit cursorId to fork the current tip",
			)
		}
		// Initial values are governed by sessionCapabilities.options, which this
		// agent does not advertise. Never silently discard client-directed config.
		if (params.configOptions?.length) {
			throw RequestError.invalidParams(undefined, "initial configOptions are not supported for session forks")
		}
		this.rejectSubagentMutation(params.sessionId)

		const source = this.sessions.get(params.sessionId)
		if (source?.turn || source?.unsolicitedTurn || source?.pendingPrompts?.size || source?.session.isCompacting) {
			throw RequestError.invalidRequest(
				undefined,
				`session ${params.sessionId} has work in progress; wait for it to finish before forking`,
			)
		}

		const setup = {
			cwd: params.cwd,
			additionalDirectories: params.additionalDirectories,
			mcpServers: params.mcpServers ?? [],
			systemPrompt: params.systemPrompt,
			_meta: params._meta,
		}
		const sessionDir = join(this.agentDir, "sessions", encodeCwdDir(params.cwd))
		let sourcePath = source?.session.sessionFile
		if (!sourcePath) {
			try {
				sourcePath = resolveSessionPathById(sessionDir, params.sessionId) ?? undefined
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err)
				throw RequestError.invalidParams(undefined, `failed to locate source session: ${msg}`)
			}
		}
		if (!sourcePath) {
			throw RequestError.invalidParams(undefined, `unknown or unsaved source session ${params.sessionId}`)
		}

		let header: Pick<SessionHeader, "id" | "cwd" | "parentSession"> | null
		try {
			header = readSessionHeader(sourcePath)
		} catch (err) {
			// A live source may have only Pi's assigned future path plus
			// in-memory entries. That is not a persisted transcript, but its
			// settings and lineage are still forkable.
			if (!source || (err as NodeJS.ErrnoException).code !== "ENOENT") {
				const msg = err instanceof Error ? err.message : String(err)
				throw RequestError.invalidParams(undefined, `failed to read source session: ${msg}`)
			}
			header = { id: params.sessionId, cwd: source.cwd }
		}
		if (!header || header.id !== params.sessionId) {
			throw RequestError.invalidParams(undefined, `source session header id does not match ${params.sessionId}`)
		}
		if (header.parentSession && !hasAcpForkProvenance(sourcePath)) {
			throw RequestError.invalidParams(undefined, `subagent session ${params.sessionId} is read-only`)
		}
		const expectedSourceCwd = source?.cwd ?? params.cwd
		if (header.cwd !== expectedSourceCwd) {
			throw RequestError.invalidParams(
				undefined,
				`source session cwd ${header.cwd} does not match ${expectedSourceCwd}`,
			)
		}

		let forkedPath = ""
		let sessionId = ""
		try {
			const fork = persistAcpFork({
				source: source
					? {
							sessionId: source.session.sessionId,
							cwd: source.cwd,
							sessionManager: source.session.sessionManager,
						}
					: undefined,
				cwd: params.cwd,
				sessionDir,
				sourceId: params.sessionId,
				sourcePath,
			})
			sessionId = fork.sessionId
			forkedPath = fork.path
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err)
			throw RequestError.invalidParams(undefined, `failed to fork session ${params.sessionId}: ${msg}`)
		}
		try {
			sessionId = SessionManager.open(forkedPath, sessionDir, params.cwd).getSessionId()
			const response = await this.loadSessionInternal({ ...setup, sessionId }, false)
			return { sessionId, configOptions: response.configOptions }
		} catch (err) {
			// The new ID is private until a successful response. If activation did
			// not leave a live record (or a concurrent attach owns it), remove only
			// the copy this request created; never touch the source or another live session.
			if (!sessionId || !this.sessions.has(sessionId)) rmSync(forkedPath, { force: true })
			throw err
		}
	}

	private async loadSessionInternal(params: LoadSessionRequest, replayHistory: boolean): Promise<LoadSessionResponse> {
		const sessionId = params.sessionId
		this.rejectSubagentMutation(sessionId)
		const attached = this.sessions.has(sessionId)
		const setup = readAcpSessionSetup(params)
		const coalesceKey = JSON.stringify([sessionId, replayHistory, setup])
		if (!attached) {
			const loading = this.loadingSessions.get(coalesceKey)
			if (loading) return loading
		}
		const operation = this.serializeParentSessionLoad(sessionId, () => this.loadSessionOnce(params, replayHistory))
		if (attached) return operation
		this.loadingSessions.set(coalesceKey, operation)
		try {
			return await operation
		} finally {
			if (this.loadingSessions.get(coalesceKey) === operation) this.loadingSessions.delete(coalesceKey)
		}
	}

	private serializeParentSessionLoad(
		sessionId: string,
		load: () => Promise<ParentSessionLoadResult>,
	): Promise<LoadSessionResponse> {
		const previous = this.parentSessionLoads.get(sessionId)
		const operation = previous ? previous.then(load) : load()
		const completion = operation.then(({ publication }) => publication).catch(() => undefined)
		this.parentSessionLoads.set(sessionId, completion)
		void completion.then(() => {
			if (this.parentSessionLoads.get(sessionId) === completion) this.parentSessionLoads.delete(sessionId)
		})
		return operation.then(({ response }) => response)
	}

	private async loadSessionOnce(params: LoadSessionRequest, replayHistory: boolean): Promise<ParentSessionLoadResult> {
		const sessionId = params.sessionId
		const recovery = this.subagentRegistry.begin(sessionId)
		try {
			const existing = this.sessions.get(sessionId)
			if (existing) {
				// Mid-turn attach is opt-in; clients passing the flag declared the
				// previous connection dead, so attach and replay instead of rejecting.
				// Everyone else keeps the strict guard.
				if (existing.turn && params._meta?.[ACP_REATTACH_MID_TURN_META_KEY] !== true) {
					throw RequestError.invalidRequest(undefined, `session ${sessionId} has a turn in progress; cancel it first`)
				}
				const { prompt, resources } = readAcpSessionSetup(params)
				const current = {
					noSkills: false,
					noContextFiles: false,
					additionalSkillPaths: [],
					...existing.resourceOptions,
				}
				if (!isDeepStrictEqual(current, { ...current, ...resources })) {
					throw RequestError.invalidParams(
						undefined,
						"To change resource options on an attached session, close it and load or resume it with the new options",
					)
				}
				const loader = existing.session.resourceLoader
				if (
					params.systemPrompt !== undefined &&
					loader instanceof AcpSessionResourceLoader &&
					!loader.hasNativePrompt(prompt)
				) {
					if (existing.turn || existing.unsolicitedTurn || existing.session.isCompacting) {
						throw RequestError.invalidRequest(
							undefined,
							"Wait for the current turn to finish before changing the system prompt",
						)
					}
					loader.setNativePrompt(prompt)
					existing.session.setActiveToolsByName(existing.session.getActiveToolNames())
				}
				await this.subagentRegistry.replay(existing.session, replayHistory)
				if (replayHistory) this.replayTranscript(existing.session)
				this.scheduleAvailableCommandsUpdate(sessionId)
				this.scheduleProjectTrustUpdate(sessionId)

				const configOptions = buildConfigOptions(
					existing,
					this.getInitialPermissionMode(existing.session).mode,
					getClientOptedIntoModelThinking(this.clientCapabilities),
				)
				return { response: { configOptions }, publication: this.subagentRegistry.complete(sessionId, recovery) }
			}
			const response = await this.loadSessionFresh(params, replayHistory)
			return { response, publication: this.subagentRegistry.complete(sessionId, recovery) }
		} catch (error) {
			this.pendingSubagentEvents.delete(sessionId)
			this.subagentRegistry.discard(sessionId, recovery)
			this.subagentRegistry.clearRecovered(sessionId)
			throw error
		}
	}

	private async loadSessionFresh(params: LoadSessionRequest, replayHistory: boolean): Promise<LoadSessionResponse> {
		// Captured before the loader runs, mirroring newSession. Loads stay presence-only
		// (no auth-required gate on the load itself): a mutation completing while the loader
		// ran leaves the runtime's snapshot pre-mutation, so it is refreshed without network
		// before exposure; a failed refresh leaves the session stamped stale so its prompt
		// preflight returns the existing -32000 auth-required error.
		const credentialEpoch = this.credentialEpoch
		// Atomic ownership transfer mirrors newSession but covers the full
		// register → replay → respond path: a throw at any point after the
		// loader hands back a live session must unwind registration AND dispose,
		// otherwise the session sits in `sessions` while loadSession rejects —
		// Zed thinks load failed but the agent thinks the id is live, and the
		// next loadSession for the same id wrongly returns invalidRequest.
		const { resources } = readAcpSessionSetup(params)
		const session = await this.sessionLoader({
			...params,
			holdOAuthTurn: getClientOptedIntoMcpOAuthTurn(this.clientCapabilities),
		})
		let sessionEpoch = credentialEpoch
		if (this.credentialEpoch !== credentialEpoch) {
			const epochBeforeRefresh = this.credentialEpoch
			await session.modelRuntime.refresh({ allowNetwork: false }).then(
				() => {
					// Stamp fresh only when no further mutation raced the refresh; otherwise
					// stay stale and let the prompt preflight reject conservatively.
					if (this.credentialEpoch === epochBeforeRefresh) sessionEpoch = epochBeforeRefresh
				},
				() => {
					// Failed refresh: stay stamped stale (presence-only load contract — the
					// session loads, but can never use the pre-mutation credential).
				},
			)
		}
		const initialMode = this.getInitialPermissionMode(session)
		const sessionId = session.sessionId
		let ownPrompter: ReturnType<typeof createAcpPermissionPrompter> | undefined
		let ownFlagController: SessionPermissionFlagController | undefined
		// Set once this call marks the session pending, so a throw before that leaves another call's mark alone.
		let markedPending = false
		try {
			// Defensive: pi reads the sessionId from the JSONL header, not the
			// filename, so a corrupted / hand-edited session whose header id
			// disagrees with the requested id would land under the wrong key in
			// `sessions`. Subsequent session/prompt for params.sessionId would then
			// fail with "unknown sessionId" while the file is still held open.
			// Reject up front; the catch below tears the session down.
			if (sessionId !== params.sessionId) {
				throw RequestError.invalidParams(
					undefined,
					`session header id ${sessionId} does not match requested sessionId ${params.sessionId}`,
				)
			}
			assertSessionHasModel(session)
			setSnapshotArtifactsOptIn(session.sessionManager, getClientOptedIntoArtifacts(this.clientCapabilities))

			const uiContext = this.createUiContext(session)
			ownFlagController = registerPermissionFlagController(
				session,
				initialMode,
				(params) => this.send(params),
				() => buildConfigOptions(record, initialMode.mode, getClientOptedIntoModelThinking(this.clientCapabilities)),
			)
			// Build the record early so the ACP prompter can allocate ACP
			// toolCallIds that match the ids later emitted by tool_execution_start.
			// The unsubscribe placeholder is replaced after bindAcpExtensions so no
			// extension events are dropped before this.sessions is populated.
			const record: SessionRecord = {
				session,
				thinkingLevelByModel: readSessionThinkingSelections(session.sessionManager.getEntries()),
				unsubscribe: () => {},
				// The session header cwd was validated against params.cwd above, so
				// the session manager's cwd is the session's true cwd.
				cwd: session.sessionManager.getCwd(),
				credentialEpoch: sessionEpoch,
				nextBlockId: 0,
				contentIndexToBlockId: new Map(),
				streamDesanitizers: new Map(),
				streamedText: new Map(),
				emittedModelMeta: new Map(),
				nextToolCallId: 0,
				toolCallIdMap: new Map(),
				pendingAgentSessionLinks: new Map(),
				heldBackgroundToolCalls: new Map(),
				skillCommands: new Map(),
				steerEchoRewrites: [],
				ownFlagController,
			}
			ownPrompter = createAcpPermissionPrompter(
				this.conn,
				sessionId,
				uiContext,
				(piToolCallId, toolName, agentId) => this.getOrAllocateAcpToolCallId(record, piToolCallId, toolName, agentId),
				record.cwd,
				(piToolCallId, agentId) => this.releaseEscalatedAcpToolCallId(record, piToolCallId, agentId),
			)
			registerAcpPrompter(sessionId, ownPrompter)
			record.ownPrompter = ownPrompter
			// session_start runs inside the binding; see src/shared/session-ready.ts.
			markSessionPending(sessionId)
			markedPending = true
			await this.bindAcpExtensions(session, uiContext)

			// Same post-binding skill population as newSession (see there).
			this.populateSkillCommands(session, record)
			record.resourceOptions = resources
			this.skillWatcher.addSession(record)

			record.unsubscribe = session.subscribe((event) => this.onSessionEvent(sessionId, event))
			this.subagentRegistry.release(sessionId)
			this.sessions.set(sessionId, record)

			this.flushPendingSubagentEvents(sessionId)
			this.startPlanTracker(record, sessionId)

			// Seed the block counter from the persisted branch so replay emits the
			// same messageIds the live turn would have — and so any new block the
			// user creates after the load gets a fresh, non-colliding id.
			this.seedBlockCounterFromBranch(session, record)

			// Replay BEFORE the response resolves so client sees a coherent transcript
			// when the loadSession promise settles. No turn context is created, so a
			// concurrent session/cancel during replay is a no-op — a turn must not
			// be considered active during replay.
			if (replayHistory) this.replayTranscript(session)
			this.scheduleAvailableCommandsUpdate(sessionId)
			this.scheduleProjectTrustUpdate(sessionId)

			this.restoreModelThinking(record)
			const configOptions = buildConfigOptions(
				record,
				initialMode.mode,
				getClientOptedIntoModelThinking(this.clientCapabilities),
			)
			await this.subagentRegistry.replay(session, replayHistory)
			// Same seeding as newSession (see there) — a resumed Auto session
			// hydrates its pick before this point, so the label is already final.
			record.lastModelOptionName = autoOptionName(configOptions)
			// After the replay, so a turn queued at session_start follows the
			// transcript and gets its run start and end.
			markSessionReady(sessionId)
			return {
				configOptions,
			}
		} catch (err) {
			if (markedPending) discardPendingSession(sessionId)
			if (ownPrompter) unregisterAcpPrompter(sessionId, ownPrompter)
			if (ownFlagController && unregisterSessionPermissionFlagController(sessionId, ownFlagController)) {
				clearPermissionModeEnv(sessionId)
			}
			// Identity check: load and resume of one id coalesce separately, so
			// a concurrent attach may already own the registry slot — tearing
			// down the WINNER's record would kill a live session.
			const existing = this.sessions.get(sessionId)
			if (existing && existing.session === session) {
				this.sessions.delete(sessionId)
				existing.planTracker?.stop()
				existing.unsubscribe()
			}
			await this.disposeOrphanSession(session)
			this.cleanupSubagentsForParent(sessionId)
			throw err
		}
	}

	async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
		this.rejectSubagentMutation(params.sessionId)
		await this.closeSessionRecord(params.sessionId)
		return {}
	}

	// ─── Compat aliases ───
	// The `unstable_*` prefix was dropped from SDK method names when the wire
	// methods stabilized (names on the wire never changed). Clients built
	// against 0.19-era release of this harness may still be calling the old
	// TS-surface names via subclassing/test helpers, so keep thin aliases —
	// they delegate, they never duplicate logic.
	async unstable_logout(params: LogoutRequest): Promise<LogoutResponse> {
		return this.logout(params)
	}

	async unstable_closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
		return this.closeSession(params)
	}

	async prompt(params: PromptRequest): Promise<PromptResponse> {
		this.rejectSubagentMutation(params.sessionId)
		const entry = this.sessions.get(params.sessionId)
		if (!entry) {
			throw RequestError.invalidParams(undefined, `unknown sessionId ${params.sessionId}`)
		}
		if (entry.turn) {
			throw RequestError.invalidRequest(undefined, "a prompt is already in progress for this session")
		}
		// Compaction runs outside the main agent loop (its lifecycle streams via
		// the agent_activity notification, not the turn's session updates), so a
		// prompt accepted mid-compaction would only die deep inside
		// session.prompt() with an internal-looking "Cannot submit a prompt …"
		// throw. Gate here instead: an immediate, clearly worded rejection the
		// client can retry after the compaction_end activity notification.
		if (entry.session.isCompacting) {
			throw RequestError.invalidRequest(
				undefined,
				"compaction is in progress for this session — wait for the compaction_end activity notification and retry",
			)
		}
		// Own cancellation from acceptance: until this prompt creates its
		// TurnContext (which cancel() marks directly), a cancel arriving during
		// its awaits — skill parsing, or waiting out an unsolicited run — must
		// still stop it from starting.
		const pending = createPendingPrompt()
		entry.pendingPrompts ??= new Set()
		const pendingPrompts = entry.pendingPrompts
		pendingPrompts.add(pending)
		try {
			return await this.runPrompt(entry, params, pending)
		} finally {
			pendingPrompts.delete(pending)
		}
	}

	private async runPrompt(
		entry: SessionRecord,
		params: PromptRequest,
		pending: PendingPrompt,
	): Promise<PromptResponse> {
		const supportsImages = modelSupportsImages(entry.session.model)
		// Warn about unsupported block types (audio, embeddedContext) once per
		// type. Dropped images do NOT join this dedupe — they additionally surface
		// to the client as a per-turn agent_message_chunk warning below, so every
		// dropping turn is visible, not just the first one per connection.
		for (const b of params.prompt) {
			if (b.type !== "text" && b.type !== "image" && !this.warnedBlockTypes.has(b.type)) {
				this.warnedBlockTypes.add(b.type)
				process.stderr.write(`acp prompt: dropping ${b.type} block (unsupported block type)\n`)
			}
		}
		let text = params.prompt
			.map((b: ContentBlock) => (b.type === "text" ? b.text : ""))
			.join("")
			.trim()

		// If the prompt starts with `/skill:<name>` and matches a skill advertised
		// for this session, rewrite the turn to inject the skill content.
		const skillRewrite = await tryParseSkillCommand(text, entry.skillCommands)
		if (skillRewrite) {
			text = buildSkillCommandPrompt(skillRewrite)
		}

		// Extract image blocks from the prompt only if model supports vision.
		const images: ImageContent[] = supportsImages ? extractImages(params.prompt) : []
		// Image blocks a text-only model cannot take: the turn is refused, not
		// sent text-only — sending it would spend a model turn answering a prompt
		// missing its attached context, and the TUI vision gate never silently
		// submits text-only either. The client is informed exactly once per turn
		// as ordinary assistant text via the standard agent_message_chunk schema
		// (ACP has no dedicated warning channel), with its own km.-prefixed message
		// id plus a trailing blank line so clients that concatenate chunks keep it
		// visually separate.
		const droppedImages = supportsImages ? 0 : params.prompt.filter((b) => b.type === "image").length
		if (droppedImages > 0) {
			const noun = droppedImages === 1 ? "image" : "images"
			const modelId = entry.session.model?.id ?? "The current model"
			process.stderr.write(
				`acp prompt: refusing prompt with ${droppedImages} ${noun} (active model has no vision input)\n`,
			)
			this.send({
				sessionId: params.sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					messageId: `km.${randomUUID()}`,
					content: {
						type: "text",
						text: `${modelId} does not accept image input — switch to a model with image support or remove the ${noun} and resend.\n\n`,
					},
				},
			})
			// Nothing reaches the session — the turn is refused without a model call.
			return { stopReason: "refusal" }
		}
		if (!text && images.length === 0) {
			return { stopReason: "end_turn" }
		}
		const prWatchArgs =
			getClientOptedIntoPRMonitoring(this.clientCapabilities) && images.length === 0
				? prWatchCommandArgs(text)
				: undefined
		if (prWatchArgs !== undefined) {
			// Replies go back as agent text; requests that need checkouts continue as an ordinary prompt.
			let reply: string | undefined
			try {
				const watcher = getPRWatcher(entry.session.sessionManager)
				if (!watcher) throw new Error("PR watch is unavailable in this session.")
				const result = await runPRWatchCommand(watcher, prWatchArgs)
				if ("prompt" in result) text = result.prompt
				else reply = formatPRWatchStatus(result.state)
			} catch (error) {
				reply = `PR watch: ${error instanceof Error ? error.message : String(error)}`
			}
			if (reply !== undefined) {
				this.send({
					sessionId: params.sessionId,
					update: {
						sessionUpdate: "agent_message_chunk",
						messageId: `km.${randomUUID()}`,
						content: { type: "text", text: `${reply}\n\n` },
					},
				})
				return { stopReason: "end_turn" }
			}
		}
		// An unsolicited run (e.g. a completion-notification wake) may still be
		// streaming: the client's previous prompt already resolved, so it
		// legitimately believes the session is free — but pi rejects a prompt
		// mid-run ("Agent is already processing"). Wait the run out, then start
		// this prompt's own turn. The code between the await and
		// session.prompt() is synchronous, so no new wake can interleave; the
		// wait is bounded by the run itself.
		if (entry.unsolicitedTurn) {
			// Cancel, close, and shutdown release the wait directly: abort may not
			// settle waitForIdle() on a session being torn down.
			await Promise.race([entry.session.waitForIdle(), pending.released])
		}
		// Cancelled before its turn existed: never start it. Do NOT reset the
		// unsolicited context here: cancel released the wait while the run is
		// still streaming, so agent_settled must keep the context to close the
		// run boundary with stopReason "cancelled" — resetting it would leak the
		// background_run_start with no matching background_run_end.
		if (pending.cancelled) return { stopReason: "cancelled" }
		if (entry.unsolicitedTurn) {
			// Defensive reset (settled-run path only): agent_settled already
			// clears it after the full run chain — anything left here is stale
			// state, never this prompt's turn.
			releaseTurnArtifactSnapshots(entry.unsolicitedTurn)
			entry.unsolicitedTurn = undefined
		}
		// A prompt consisting of exactly one text block that starts with
		// "/compact" invokes the locally-handled compaction command
		// (advertised in availableCommands) instead of a model turn: parse per
		// the ACP command contract (exact name, whitespace or end), then drive
		// the same handler as the _kimchi.dev/compact ext method. A prompt
		// carrying anything else — further text blocks, attachments — falls
		// through to the model: silently dropping the extra content would
		// leave the user with no signal it was ignored.
		const singleTextBlock = params.prompt.length === 1 && params.prompt[0]?.type === "text"
		const compactCommand = singleTextBlock ? tryParseCompactCommand(text) : undefined
		if (compactCommand) {
			return await this.runCompactCommand(params.sessionId, text, compactCommand, pending)
		}
		let turnResolve!: (r: PromptResponse) => void
		let turnReject!: (e: unknown) => void
		const result = new Promise<PromptResponse>((resolve, reject) => {
			turnResolve = resolve
			turnReject = reject
		})
		entry.turn = createTurnContext(turnResolve, turnReject)
		// This is the ACP counterpart of the TUI input preflight. Keep turn creation
		// in its original position so steering, feedback, and cancellation observe
		// an active turn during the auth await. Resolve revoked or incompletely
		// synchronized credentials through the ordinary typed failure path without
		// another model-request grant attempt.
		const activeProviderId = entry.session.model?.provider
		// Revalidation before any durable write: a cancelled prompt, or a session whose stamp
		// went stale (a mutation completed since creation/load without a successful refresh),
		// must not refresh or fan out credentials — exit through cancelled/auth-required.
		if (!entry.turn) return result
		if (entry.turn.cancelled) {
			this.finalizeTurn(entry, "cancelled")
			return result
		}
		if (entry.credentialEpoch !== this.credentialEpoch) {
			this.failTurn(entry, sessionCredentialEpochStaleError())
			return result
		}
		// The active-prompt preparation's durable refresh/fan-out is a credential mutation,
		// so it runs inside the same FIFO gate as login/logout — held only for the
		// preparation, never the prompt's lifetime, with the same validation re-run
		// SYNCHRONOUSLY in-gate: a cancelled prompt or stale session performs no writes.
		const preparationStillValid = (): boolean =>
			entry.turn !== undefined && !entry.turn.cancelled && entry.credentialEpoch === this.credentialEpoch
		let preparationMutatedCredentials = false
		const preparation =
			activeProviderId !== undefined && !isKimchiProvider(activeProviderId)
				? "ready"
				: await this.withAuthGate(async () => {
						if (!preparationStillValid()) return "preparation_aborted"
						const status = await prepareActivePromptKimchiCredential(
							{ authPath: loginAuthPath(this.agentDir), modelsPath: join(this.agentDir, "models.json") },
							(runtime, owner) => installKimchiOAuth(runtime, loginAuthPath(this.agentDir), owner),
							activeProviderId,
							entry.session.modelRuntime,
							{
								// Narrow pre-write boundary validation: a cancellation (or staleness) landing while
								// the asynchronous preparation runs stops the NEXT durable write instead of racing it.
								shouldContinue: preparationStillValid,
								onDurableCredentialMutation: () => {
									preparationMutatedCredentials = true
								},
							},
						)
						if (preparationMutatedCredentials) {
							// A completed durable active-prompt credential replacement or fan-out is a mutation
							// like a login: advance the epoch and refresh + stamp every live session with the
							// same per-success semantics; a no-op cache hit reports no mutation and does not stamp.
							await this.stampSessionsAfterCredentialMutation()
						}
						return status
					})
		// Final revalidation, synchronously immediately before provider submission: the epoch
		// may have advanced (or the prompt been cancelled) while the preparation waited or ran —
		// a stale or cancelled preparation must not start a model request; nothing may await
		if (!entry.turn) return result
		if (entry.turn.cancelled) {
			this.finalizeTurn(entry, "cancelled")
			return result
		}
		if (entry.credentialEpoch !== this.credentialEpoch) {
			this.failTurn(entry, sessionCredentialEpochStaleError())
			return result
		}
		if (preparation === "preparation_aborted") {
			// The in-gate revalidation or a pre-write hook refused durable work; the checks above
			// already re-derived the current cancelled/stale state, so the refusal's cause no longer
			// holds — never submit on an unprepared credential; exit through existing auth-required
			this.failTurn(entry, sessionCredentialEpochStaleError())
			return result
		}
		if (preparation === "oauth_revoked") {
			this.failTurn(
				entry,
				RequestError.authRequired(
					{ kind: "auth" },
					"OAuth refresh was rejected: auth required. Call session/authenticate to sign in again, then retry.",
				),
			)
			return result
		}
		if (preparation === "oauth_refresh_failed") {
			this.failTurn(
				entry,
				RequestError.internalError(undefined, "OAuth refresh failed. Retry this prompt; sign-in is not required."),
			)
			return result
		}
		if (preparation === "credential_sync_failed") {
			this.failTurn(
				entry,
				RequestError.internalError(
					undefined,
					"OAuth refresh succeeded, but the active credential could not be saved. Retry this prompt; sign-in is not required.",
				),
			)
			return result
		}
		// Kick off session.prompt but don't await inside the async function body —
		// shutdown() needs to be able to reject `result` and have the caller's await
		// on prompt() settle immediately, which can't happen while this body is
		// paused on `await session.prompt()`. Instead, attach handlers that drive
		// finalizeTurn/failTurn and return `result` directly; settling `result`
		// propagates to the caller regardless of whether session.prompt ever resolves.
		entry.session.prompt(text, { source: "rpc", images }).then(
			() => {
				// session.prompt() is the source of truth for "turn is done". We
				// deliberately do NOT finalize on agent_end: pi-mono's _runAgentPrompt
				// (agent-session.js) chains multiple agent.prompt / agent.continue
				// calls — each emits its own agent_start + agent_end — when retries,
				// queued follow-up messages, or compaction are pending. If we finalized
				// on the first agent_end, end_turn would be sent mid-stream and the
				// client's subsequent prompt would hit pi-mono's
				// "Agent is already processing" throw because session.prompt is still
				// running the chained continues. session.prompt() resolves only after
				// ALL chained calls complete.
				if (!entry.turn) return
				// Held plan-review turn: the turn ended in submit_plan and its
				// follow-up execution hasn't started — keep the prompt OPEN so the
				// review's outcome lands inside this PromptRequest. Finalization is
				// driven by agent_settled (execution drained), the plan-review-closed
				// notification (rework / dismissal), or cancel during the review
				// pause — never here. If a decision raced in BEFORE prompt
				// resolution, the follow-up chained into this same prompt run
				// (planReviewExecuting already true) and finalization proceeds below.
				if (entry.turn.planReviewHeld && !entry.turn.planReviewExecuting) return
				// Resolved with terminal "error" (retries exhausted): do not report

				// end_turn — the client would show a silent empty reply.
				if (entry.turn.lastAssistantError && !entry.turn.cancelled) {
					const terminal = entry.turn.lastAssistantError
					// Turn-time 401 = first proof this credential is dead. Keep
					// the anonymous provider mark for this process, and persist the
					// concrete stored/configured key when it can be attributed.
					if (isAuthRejectedMessage(terminal.errorMessage)) {
						const modelProviderId = entry.session.model?.provider ?? KIMCHI_PROVIDER_ID
						// Kimchi sub-providers share one credential with the base provider;
						// auth_status also reads this canonical rejection key.
						const providerId = isKimchiProvider(modelProviderId) ? KIMCHI_PROVIDER_ID : modelProviderId
						markCredentialStale(undefined, providerId)
						try {
							const configuredApiKey = isKimchiProvider(providerId) ? loadKimchiConfig().apiKey : undefined
							const stored = readStoredCredential(
								providerId,
								isKimchiProvider(providerId) ? loginAuthPath(this.agentDir) : join(this.agentDir, "auth.json"),
							)
							const storedApiKey =
								stored?.type === "oauth" ? stored.access : stored?.type === "api_key" ? stored.key : undefined
							const ambiguous =
								configuredApiKey !== undefined &&
								storedApiKey !== undefined &&
								configuredApiKey !== "" &&
								storedApiKey !== "" &&
								configuredApiKey !== storedApiKey
							const rejectedApiKey = ambiguous ? undefined : configuredApiKey || storedApiKey
							if (rejectedApiKey) markCredentialStale(rejectedApiKey, providerId)
						} catch {
							// Attribution is best-effort. The provider mark must remain
							// non-throwing so failTurn always delivers the original error.
						}
					}
					this.failTurn(entry, toTurnError(terminal))
				} else {
					this.finalizeTurn(entry, entry.turn.cancelled ? "cancelled" : entry.turn.refused ? "refusal" : "end_turn")
				}
			},
			(err) => {
				// If cancel() arrived mid-turn, session.prompt() may reject with an abort
				// error instead of resolving and letting agent_end drive finalization. The
				// spec still says the client-initiated cancel should surface as
				// stopReason: "cancelled", not a JSON-RPC error — so swallow the abort
				// and resolve with the expected stop reason. Any other error propagates.
				// shutdown() may have already failed the turn; failTurn is a no-op in that case.
				if (!entry.turn) return
				if (entry.turn.cancelled) {
					this.finalizeTurn(entry, "cancelled")
				} else {
					this.failTurn(entry, this.toAuthRequiredIfUnauthenticated(entry.session, err))
				}
			},
		)
		return result
	}

	/** Run the locally-handled /compact command: persist the raw command text
	 *  as a metadata-only custom entry so a session/load replay can re-surface
	 *  it (commands are intercepted locally, so no session message records it),
	 *  drive the same handler as the _kimchi.dev/compact ext method (progress
	 *  streams via agent_activity, the usage gauge refreshes via
	 *  compaction_end) and report the outcome as an assistant message — the
	 *  same locally-decided-outcome pattern as the vision gate. */
	private async runCompactCommand(
		sessionId: string,
		rawText: string,
		args: { instructions?: string },
		pending: PendingPrompt,
	): Promise<PromptResponse> {
		if (pending.cancelled) return { stopReason: "cancelled" }
		// Written BEFORE the compaction runs so the record survives even if the
		// session dies mid-compaction. Any outcome still belongs in the log: the
		// user issued the command whether it compacted, failed, or was aborted.
		this.sessions.get(sessionId)?.session.sessionManager.appendCustomEntry(COMPACT_COMMAND_ENTRY_TYPE, {
			text: rawText,
		})
		const outcome = await handleCompact((id) => this.getSessionTurnTarget(id), {
			sessionId,
			instructions: args.instructions,
		})
		this.send({
			sessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				messageId: `km.${randomUUID()}`,
				content: { type: "text", text: compactOutcomeText(outcome) },
			},
		})
		return { stopReason: outcome.status === "cancelled" ? "cancelled" : "end_turn" }
	}

	async cancel(params: CancelNotification): Promise<void> {
		if (this.subagentRegistry.canAcceptCancellation(params.sessionId)) {
			await this.subagentRegistry.stop(params.sessionId)
			return
		}
		if (this.subagentRegistry.has(params.sessionId)) return
		const entry = this.sessions.get(params.sessionId)
		if (!entry) return
		if (entry.turn) entry.turn.cancelled = true
		// An unsolicited run (no prompt owns it) has no turn to mark: flag its
		// passive context so agent_settled closes the run boundary with
		// stopReason "cancelled" instead of mislabeling the cancel "end_turn".
		if (entry.unsolicitedTurn) entry.unsolicitedTurn.cancelled = true
		// A cancel during the wake RAMP (steer submitted, agent_start not yet
		// arrived) has neither context to mark — latch it for the allocation.
		else if (!entry.turn) entry.unsolicitedCancelRequested = true
		cancelPendingPrompts(entry)
		// Drain the steer/follow-up queue BEFORE awaiting the abort. pi-mono
		// chains queued steering messages into the running prompt —
		// session.prompt() resolves only after all chained calls — so awaiting
		// abort() first lets every still-queued steer self-deliver into history
		// with a full reply while we wait for idle. clearQueue() is synchronous,
		// so running it first drops undelivered steers before the chain can
		// drain them. Mirrors the TUI's Escape → clearAllQueues() behaviour.
		const droppedQueue = this.drainQueue(entry)
		notifyDroppedQueue(this.conn, params.sessionId, droppedQueue, "cancelled")
		// Extension commands do not create a Pi model turn. Cancel any active
		// review first so its finalization and cleanup complete before the
		// cancelled prompt response is released to the client.
		await cancelActiveReview(params.sessionId)
		await entry.session.abort()
		await this.subagentRegistry.stopParent(params.sessionId, false)
		// Held plan-review turn still in the review pause: abort() above was a
		// no-op (nothing is streaming) and no agent_settled is coming — finalize
		// here. Held-executing turns finalize via agent_settled after the abort.
		const heldTurn = entry.turn
		if (heldTurn?.planReviewHeld && !heldTurn.planReviewExecuting) {
			this.finalizeTurn(entry, "cancelled")
		}
	}

	async extMethod(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
		// Raw ACP requests may omit params. Preserve the legacy empty-object fallback before child routing.
		this.rejectSubagentMutation(params.sessionId)
		switch (method) {
			case AVAILABLE_EXT_METHODS.probe_mcp_server: {
				const result = await handleProbeMcpServer(this.mcpProbe, params)
				return result as Record<keyof ProbeResult, unknown>
			}
			case AVAILABLE_EXT_METHODS.auth_status:
				// Read the shared credential store per call so authenticate(),
				// unstable_logout(), and logins from other Kimchi surfaces are
				// reflected without a reconnect.
				return handleAuthStatus({
					authPath: loginAuthPath(this.agentDir),
					modelsPath: join(this.agentDir, "models.json"),
				})
			case AVAILABLE_EXT_METHODS.sso_begin:
				// Cast AI SSO: stepwise login driven by the client.
				// Sessionless; the manager owns the one-flow-per-connection rule,
				// region resolution (per-param, never setPendingOAuthRegion), and
				// the typed data.code errors. See ext-methods/sso.ts.
				return this.sso.begin(params)
			case AVAILABLE_EXT_METHODS.sso_await:
			case AVAILABLE_EXT_METHODS.sso_select_org:
				// A settled browser leg persists nothing itself — the server applies
				// the settle tail (persist + fan out + session refresh) so the
				// manager stays free of agent-owned state. An
				// org_selection_required settle (sso_await) carries no credential
				// yet; the parked flow completes via sso_select_org, whose
				// authenticated settle carries it and settles through the same
				// shared tail.
				if (method === AVAILABLE_EXT_METHODS.sso_await) {
					return this.settleSsoExtMethod((p) => this.sso.awaitResult(p), params)
				}
				return this.settleSsoExtMethod((p) => this.sso.selectOrg(p), params)
			case AVAILABLE_EXT_METHODS.sso_cancel:
				return this.sso.cancel(params)
			case AVAILABLE_EXT_METHODS.sso_credential:
				// SECURITY (native-review finding on PR #1722): this export hands out a
				// LIVE org-scoped bearer, and unlike the sso_* login flow it needs no
				// user interaction. Serve it ONLY to clients that explicitly opted in
				// by declaring `sso_credential: true` in their initialize
				// `_meta["kimchi.dev"]` capabilities: an ACP transport exposed over a
				// socket, port-forward, or remote container must not become a
				// credential-harvest endpoint by default, and the opt-in keeps the
				// trust assumption on one greppable seam (see capabilities.ts).
				if (!getClientSupportsMethod(this.clientCapabilities, "sso_credential")) {
					throw RequestError.methodNotFound(AVAILABLE_EXT_METHODS.sso_credential)
				}
				{
					// Sessionless credential export for the client's own users-API calls
					// (LLM-4134): the org-scoped OAuth bearer of the canonical kimchi-dev
					// entry, refreshed through the shared lazy-refresh discipline
					// (installKimchiOAuth registers the real refresh handler on the
					// throwaway runtime; getAuth reuses it). See ext-methods/sso-credential.ts.
					const authPath = resolve(this.agentDir, "auth.json")
					if (loginAuthPath(this.agentDir) !== authPath) {
						throw ssoCredentialError(
							"SSO_NOT_AUTHENTICATED",
							"No Kimchi SSO credential is stored in this agent directory",
						)
					}
					const response = await handleSsoCredential(
						{ installOAuth: (runtime) => installKimchiOAuth(runtime, authPath) },
						{
							authPath,
							modelsPath: join(this.agentDir, "models.json"),
						},
					)
					// Audit trail for every export — org + expiry only, NEVER the token
					// (same stderr channel as the [acp-usage] logs).
					console.warn(`[sso-credential] exported credential for org ${response.orgId} (expires ${response.expiry})`)
					return response
				}
			case AVAILABLE_EXT_METHODS.set_onboarding_flag:
				// Write the shared config per call through the harness's
				// read-modify-write helper so sibling onboarding keys set by other
				// Kimchi surfaces survive.
				return handleSetOnboardingFlag({}, params)
			case AVAILABLE_EXT_METHODS.get_model_thinking:
			case AVAILABLE_EXT_METHODS.set_model_thinking: {
				if (!getClientOptedIntoModelThinking(this.clientCapabilities)) {
					throw RequestError.methodNotFound(method)
				}
				if (method === AVAILABLE_EXT_METHODS.get_model_thinking) {
					const record = this.sessions.get(typeof params.sessionId === "string" ? params.sessionId : "")
					if (!record) throw RequestError.invalidParams(undefined, "sessionId must identify a current session")
					return {
						configOptions: buildConfigOptions(record, this.getInitialPermissionMode(record.session).mode, true),
					}
				}
				return this.setModelThinking(params)
			}
			case AVAILABLE_EXT_METHODS.set_session_title:
				return handleSetSessionTitle((sessionId) => this.sessions.get(sessionId)?.session, params)
			case AVAILABLE_EXT_METHODS.steering:
				return handleSteering((sessionId) => this.getSessionTurnTarget(sessionId), params)
			case AVAILABLE_EXT_METHODS.feedback:
				// Session-scoped rating submission (docs/acp-feedback.md): the rating
				// window arms when the settled response's prompt() resolves end_turn
				// and is cleared for cancelled/errored turns at finalize/fail time.
				return handleFeedback((sessionId) => this.getSessionTurnTarget(sessionId), params)
			case AVAILABLE_EXT_METHODS.import_discover:
				// Sessionless, read-only source-app discovery for the import screen
				// (ADR-0043/ADR-0044): nothing is written to disk and no session is
				// touched. ImportDiscoverResult is a type alias, so it is directly
				// assignable to the string-indexed record the extMethod contract
				// wants — no cast, no spread.
				return importDiscover()
			case AVAILABLE_EXT_METHODS.import_apply:
				// Sessionless write half of the import (ADR-0043/ADR-0044): copies
				// selected skills into Kimchi's own skills dir, merges selected MCP
				// servers conservatively, and satisfies the migration marker. No
				// session is touched. The copied skills land in a watched root, so
				// the file watcher re-advertises palettes on its own.
				return { ...handleImportApply({ agentDir: this.agentDir }, params) }
			case AVAILABLE_EXT_METHODS.set_project_trust:
				// Session-scoped trust survey answer (LLM-3628): persists the
				// decision, opens the kimchi project-scope gate, and (on grant)
				// live-refreshes skills. See handleSetProjectTrust.
				return this.handleSetProjectTrust(params)
			case AVAILABLE_EXT_METHODS.get_path_trust:
				// Sessionless read (LLM-3628): resolved trust state for an
				// arbitrary path, incl. ancestor inheritance and the canonicalized
				// deciding entry. See handleGetPathTrust.
				return this.handleGetPathTrust(params)
			case AVAILABLE_EXT_METHODS.set_path_trust:
				// Sessionless write (LLM-3628): persist a trust/deny decision for
				// any path (root and home included — deliberate power-user
				// capability), then live-refresh affected sessions. See
				// handleSetPathTrust.
				return this.handleSetPathTrust(params)
			case AVAILABLE_EXT_METHODS.list_resources:
				// Sessionless read: every known resource with its effective state
				// — the /resources machinery for client-built settings UIs.
				return handleListResources()
			case AVAILABLE_EXT_METHODS.set_resource_enabled:
				// Sessionless write: the persistent resource override; the response
				// carries restartRequired so the client can surface the hint.
				return handleSetResourceEnabled({}, params)
			case AVAILABLE_EXT_METHODS.memory_status:
				// Session-scoped: the session's memory toggle state plus the
				// sessionless store overview (adminOverview).
				return handleMemoryStatus((sessionId) => this.sessions.get(sessionId)?.session, {}, params)
			case AVAILABLE_EXT_METHODS.set_memory_enabled:
				// Session-scoped: flip the session's runtime memory toggle — the
				// memory extension reads it at its next agent start.
				return handleSetMemoryEnabled((sessionId) => this.sessions.get(sessionId)?.session, params)
			case AVAILABLE_EXT_METHODS.live_sessions:
				// Session-scoped, for the client's @ list. Only clients that opted into session messages: the
				// others' sessions take no part, so a list would invite tags nothing reads.
				if (!getClientOptedIntoSessionMessages(this.clientCapabilities)) {
					throw RequestError.methodNotFound(AVAILABLE_EXT_METHODS.live_sessions)
				}
				return handleLiveSessions((sessionId) => this.sessions.get(sessionId)?.session, params)
			case AVAILABLE_EXT_METHODS.memory_get:
				return handleMemoryGet({}, params)
			case AVAILABLE_EXT_METHODS.memory_update:
				return handleMemoryUpdate({}, params)
			case AVAILABLE_EXT_METHODS.memory_list:
				// Sessionless store op: paginated facts across the selected scopes.
				return handleMemoryList({}, params)
			case AVAILABLE_EXT_METHODS.memory_search:
				// Sessionless store op: ranked search across the selected scopes.
				return handleMemorySearch({}, params)
			case AVAILABLE_EXT_METHODS.memory_delete:
				// Sessionless store op: delete facts by id across all stores.
				return handleMemoryDelete({}, params)
			case AVAILABLE_EXT_METHODS.memory_reset:
				// Sessionless store op: wipe a scope — the client-confirmed
				// destructive op (the required confirm param mirrors --yes).
				return handleMemoryReset({}, params)
			case AVAILABLE_EXT_METHODS.compact:
				// Session-scoped manual compaction. turnActive mirrors the turn
				// bookkeeping prompt() uses: upstream compact() would silently abort
				// the running turn, so the handler requires an idle session.
				return handleCompact((sessionId) => this.getSessionTurnTarget(sessionId), params)
			case SET_MODEL_COMPAT_METHOD: {
				// Compat: upstream removed `session/set_model` from the
				// schema in favor of configOptions, so SDK 1.9.0 no longer routes
				// it to a typed handler — it arrives here raw via the extMethod
				// fallback. Validate the 0.19.2-era shape and delegate; new
				// clients use session/set_config_option, which serves the same
				// state (see buildConfigOptions).
				const { sessionId, modelId } = params as { sessionId?: unknown; modelId?: unknown }
				if (typeof sessionId !== "string" || !sessionId) {
					throw RequestError.invalidParams(undefined, "sessionId is required")
				}
				if (typeof modelId !== "string" || !modelId) {
					throw RequestError.invalidParams(undefined, "modelId is required")
				}
				return this.unstable_setSessionModel({ sessionId, modelId })
			}
			case AVAILABLE_EXT_METHODS.compact_abort:
				// Compaction-specific abort (not the whole-turn kill switch): stops
				// only the summarization; idempotent when nothing is compacting.
				return handleCompactAbort((sessionId) => this.sessions.get(sessionId)?.session, params)
			default:
				throw RequestError.methodNotFound(method)
		}
	}

	async shutdown(cause: "signal" | "disconnect" = "disconnect"): Promise<void> {
		if (this.shutdownPromise) return this.shutdownPromise
		this.shutdownPromise = this.doShutdown(cause)
		return this.shutdownPromise
	}

	private createSubagentReplayProjection(session: AgentSession, association: RecoveredSubagent, fallback?: string) {
		const model =
			fallback || !hasConfirmedModelSelection(session.sessionManager.getBranch()) ? undefined : session.model
		const record = createProjectionSessionRecord(session, association.cwd, association.parentSessionId, "replay")
		const configReporter = new SubagentConfigReporter(
			{
				model,
				modelRuntime: session.modelRuntime,
				routedModel: session.routedModel,
				sessionId: session.sessionId,
				sessionManager: session.sessionManager,
				modelRegistry: getSessionModelRegistry(session),
				thinkingLevel: session.thinkingLevel,
			},
			{
				buildPermissionsConfigOption,
				buildModelConfigOption,
				buildThinkingConfigOption,
				getEffectivePermissionMode: () => this.getInitialPermissionMode(session).mode,
			},
		)
		return { record, configReporter }
	}

	private async doShutdown(_cause: "signal" | "disconnect"): Promise<void> {
		this.commandsRefresher.cancel()
		this.skillWatcher.close()
		this.unsubPlanReviewClosed()
		// Join the credential-mutation gate before session teardown: an in-flight login or
		// prompt-preparation tail must complete (or fail) before the sessions it may still
		// refresh are disposed (the tail absorbs gate errors by construction).
		await this.authGateTail
		// Drain any in-flight turn promises before tearing down the session.
		// On the signal path we process.exit immediately so this is mostly
		// cosmetic, but runAcpMode's finally also calls shutdown when conn.closed
		// resolves — in that window a pending PromptResponse would otherwise hang
		// until process exit. Reject symmetrically so the caller's await settles.
		for (const entry of this.sessions.values()) {
			if (entry.turn) this.failTurn(entry, new Error("acp agent shutting down"))
			cancelPendingPrompts(entry)
			if (entry.unsolicitedTurn) entry.unsolicitedTurn.cancelled = true
			else entry.unsolicitedCancelRequested = true
			await this.subagentRegistry.stopParent(entry.session.sessionId, true)
			this.cleanupSubagentsForParent(entry.session.sessionId)
			unregisterAcpPrompter(entry.session.sessionId, entry.ownPrompter)
			if (unregisterSessionPermissionFlagController(entry.session.sessionId, entry.ownFlagController)) {
				clearPermissionModeEnv(entry.session.sessionId)
			}
			const droppedQueue = this.drainQueue(entry)
			notifyDroppedQueue(this.conn, entry.session.sessionId, droppedQueue, "shutdown")
			await this.disposeSessionRecord(entry)
		}
		this.sessions.clear()
		resetAcpClientInfo()
	}

	private async closeSessionRecord(sessionId: string): Promise<void> {
		const entry = this.sessions.get(sessionId)
		if (!entry) return
		this.sessions.delete(sessionId)
		cancelPendingPrompts(entry)
		if (entry.turn) entry.turn.cancelled = true
		if (entry.unsolicitedTurn) entry.unsolicitedTurn.cancelled = true
		else entry.unsolicitedCancelRequested = true
		await this.subagentRegistry.stopParent(sessionId, true)
		this.cleanupSubagentsForParent(sessionId)
		clearRatingWindow(sessionId)
		const droppedQueue = this.drainQueue(entry)
		notifyDroppedQueue(this.conn, sessionId, droppedQueue, "shutdown")
		unregisterAcpPrompter(sessionId, entry.ownPrompter)
		if (unregisterSessionPermissionFlagController(sessionId, entry.ownFlagController)) {
			clearPermissionModeEnv(sessionId)
		}
		entry.unsubscribe()
		if (entry.turn) entry.turn.cancelled = true
		// Abort whatever is running — a prompt's turn or an unsolicited run (a
		// background exit waking the agent) — so nothing keeps streaming
		// against the disposed session.
		if (entry.turn || entry.unsolicitedTurn) {
			try {
				await cancelActiveReview(sessionId, "Review session closing")
				await entry.session.abort()
			} catch {
				// Closing is best-effort cleanup; still resolve the pending prompt
				// as cancelled and release the session resources below.
			}
		}

		if (entry.turn) this.finalizeTurn(entry, "cancelled")
		await this.disposeSessionRecord(entry, { alreadyUnsubscribed: true })
	}

	/**
	 * Read-and-drain via clearQueue()'s return value. The previousQueue reset
	 * MUST precede clearQueue(): pi-mono dispatches queue_update synchronously
	 * (AgentSession._emit is a plain listener loop, and clearQueue/
	 * message_start-splice emit inline — verified in the bundled source), so
	 * the post-drain empty snapshot arrives before this method returns and
	 * diffs against `undefined` → zero consumed. Any pre-drain snapshot this
	 * drains reports is gone; there is no async buffer in which a stale
	 * queue_update could resurrect dropped messages.
	 */
	private drainQueue(entry: SessionRecord): {
		steering: string[]
		followUp: string[]
	} {
		entry.previousQueue = undefined
		const dropped = entry.session.clearQueue()
		// The client restores dropped steers to its composer and matches on
		// submitted text — hand back originals for rewritten steers.
		return {
			steering: dropped.steering.map((text) => takeSteerEchoOriginal(entry.steerEchoRewrites, text)),
			followUp: dropped.followUp,
		}
	}

	/**
	 * Forward one assistant text/thinking delta to the client.
	 *
	 * All bookkeeping here is ENTRY-level (block ids, streamed-text
	 * tracking, emitted model meta), so the same path serves prompt-owned
	 * turns and UNSOLICITED runs (no active turn): a background-bash
	 * completion notification waking an idle agent streams its response
	 * with no prompt attached, and the client still receives the message.
	 * The optional `noteTextBlock` registers artifact links on the owning
	 * turn's buffer — unsolicited runs pass none (their artifacts are not
	 * attachable; the persisted history still carries the text).
	 */
	private forwardAssistantDelta(
		sessionId: string,
		entry: SessionRecord,
		event: Extract<AgentSessionEvent, { type: "message_update" }>,
		noteTextBlock?: (messageId: string, attribution: ModelAttribution | undefined) => void,
	): void {
		const ame = event.assistantMessageEvent
		if ((ame.type !== "text_delta" && ame.type !== "thinking_delta") || !ame.delta) return
		let messageId = entry.contentIndexToBlockId.get(ame.contentIndex)
		if (messageId === undefined) {
			messageId = `km.${entry.nextBlockId++}`
			entry.contentIndexToBlockId.set(ame.contentIndex, messageId)
		}
		// Artifact links attach to the turn's last text block id.
		// Thinking ids are never registered: a chunk on one would
		// render as an empty agent message on kind-keyed clients.
		if (ame.type === "text_delta") {
			noteTextBlock?.(messageId, event.message.role === "assistant" ? modelAttributionFrom(event.message) : undefined)
		}
		// modelAttributionFrom reads the partial assistant message — the
		// same best-known tuple the auto-model extension learns from — so
		// the first chunk of a block carries its attribution and a later
		// chunk corrects it if `responseModel` lands mid-stream.
		const modelMeta =
			event.message.role === "assistant"
				? modelMetaFor(entry.emittedModelMeta, messageId, modelAttributionFrom(event.message))
				: undefined
		this.send({
			sessionId,
			update: {
				sessionUpdate: ame.type === "text_delta" ? "agent_message_chunk" : "agent_thought_chunk",
				content: {
					type: "text",
					// Presentation-side token substitution: the session file and
					// provider keep `[ENTITY_N]` tokens; the user's IDE sees the
					// original — text AND thinking deltas (both are user-facing display;
					// thinking tails drain at message end in forwardThinkingTails).
					// No session vault → markers mode passthrough.
					text: this.pushText(sessionId, entry, ame.contentIndex, ame.delta),
				},
				messageId,
				...spreadModelMeta(modelMeta),
			},
		})
		// Track streamed text length only — thinking is not restored at
		// message_end and must not be re-emitted from that path.
		if (ame.type === "text_delta") {
			const streamed = entry.streamedText.get(ame.contentIndex) ?? ""
			entry.streamedText.set(ame.contentIndex, streamed + ame.delta)
		}
	}

	/**
	 * Feed one text block's stream through its session desanitizer. No
	 * vault → passthrough without allocating state (markers mode pays
	 * zero cost).
	 */
	private pushText(sessionId: string, entry: SessionRecord, contentIndex: number, text: string): string {
		let desanitizer = entry.streamDesanitizers.get(contentIndex)
		if (!desanitizer) {
			const vault = vaultForSession(sessionId)
			if (!vault) return text
			desanitizer = new StreamDesanitizer(vault)
			entry.streamDesanitizers.set(contentIndex, desanitizer)
		}
		return desanitizer.push(text)
	}

	/**
	 * Drain a block's desanitizer at block end. An empty result means no
	 * desanitizer existed (markers mode) or nothing was held.
	 */
	private flushText(entry: SessionRecord, contentIndex: number): string {
		const desanitizer = entry.streamDesanitizers.get(contentIndex)
		if (!desanitizer) return ""
		entry.streamDesanitizers.delete(contentIndex)
		return desanitizer.flush()
	}

	/**
	 * Thinking blocks' desanitizer tails. Streaming routes thinking deltas
	 * through substitution, so a token split across the block's last deltas
	 * is held back; the held tail goes out here as the block's final
	 * agent_thought_chunk, on the id its streamed chunks used. Text blocks
	 * drained in forwardUnsentMessageText above; any remaining desanitizer
	 * after this pass (a block dropped from the final message) is flushed
	 * and DISCARDED — content indexes restart at 0 next turn, so no
	 * desanitizer may outlive the message that allocated its index.
	 */
	private forwardThinkingTails(sessionId: string, entry: SessionRecord, msg: AssistantMessage): void {
		if (!Array.isArray(msg.content)) return
		for (const [index, block] of msg.content.entries()) {
			if (block.type !== "thinking") continue
			const tail = this.flushText(entry, index)
			if (!tail) continue
			let messageId = entry.contentIndexToBlockId.get(index)
			if (messageId === undefined) {
				messageId = `km.${entry.nextBlockId++}`
				entry.contentIndexToBlockId.set(index, messageId)
			}
			const modelMeta = modelMetaFor(entry.emittedModelMeta, messageId, modelAttributionFrom(msg))
			this.send({
				sessionId,
				update: {
					sessionUpdate: "agent_thought_chunk",
					content: { type: "text", text: tail },
					messageId,
					...spreadModelMeta(modelMeta),
				},
			})
		}
		for (const index of [...entry.streamDesanitizers.keys()]) {
			this.flushText(entry, index)
		}
	}

	/**
	 * Display-only token substitution for whole strings (titles, replayed
	 * message text). No vault (markers mode, post-restart) → passthrough.
	 * NEVER apply to permission prompts: an approval is a decision about
	 * execution, and what executes is the literal token — the prompt must
	 * show what will run, not the original it stands for.
	 */
	private displayText(sessionId: string, text: string): string {
		const vault = vaultForSession(sessionId)
		return vault ? substituteTokens(vault, text) : text
	}

	/**
	 * Display-only deep substitution for tool RESULTS (rawOutput).
	 * substituteTokensDeep rebuilds plain objects — the in-memory values
	 * stay tokenized because they are shared with agent state. rawInput
	 * comes through displayArgs instead (see below). Use
	 * displayOptionalRecord when the source itself may be undefined
	 * (wireSafeToolResult's output).
	 */
	/**
	 * Display for tool-call ARGS mirrors execution: tools in
	 * EXEC_DEREF_TOOLS (edit/write) execute on vault-dereferenced args, so
	 * their cards show the originals — that IS what runs. Every other tool
	 * executes its byte-faithful tokenized args, and its card must show the
	 * same tokens. No vault (markers mode, post-restart) → passthrough:
	 * execution would not deref then either.
	 */
	private displayArgs(sessionId: string, toolName: string, args: Record<string, unknown>): Record<string, unknown> {
		return EXEC_DEREF_TOOLS.has(toolName) ? this.displayRecord(sessionId, args) : args
	}
	/**
	 * Display for tool-call ARGS mirrors execution (edit/write dereference,
	 * see displayArgs). rawInput is never enriched with live session state:
	 * it MUST stay exactly what the agent wrote — registry-resolved context
	 * (e.g. the cohort behind a bash_control wait) is metadata by
	 * definition and rides _meta["kimchi.dev"] via buildToolCallShape.
	 * Beware the replay direction: pairing live registry state with
	 * historical args fabricates targets a past wait never had, so
	 * history/replay paths pass no registry to the shape builder.
	 */
	private displayRecord(sessionId: string, value: Record<string, unknown>): Record<string, unknown> {
		const vault = vaultForSession(sessionId)
		return vault ? (substituteTokensDeep(vault, value) as Record<string, unknown>) : value
	}

	/** The undefined-tolerant twin of displayRecord, for optional sources. */
	private displayOptionalRecord(
		sessionId: string,
		value: Record<string, unknown> | undefined,
	): Record<string, unknown> | undefined {
		if (value === undefined) return undefined
		return this.displayRecord(sessionId, value)
	}

	/**
	 * Display-only substitution across a ToolCallContent array. Text takes
	 * the ACP wrapper shape toolResultContent emits —
	 * `{ type: "content", content: { type: "text", text } }` — so the nested
	 * payload substitutes. Diffs pass through untouched BY DESIGN: a diff
	 * displays what landed on disk, and what landed is the literal token
	 * (side effects never substitute) — showing the original there would
	 * misrepresent the file's actual content, the same way a substituted
	 * permission prompt would mislead an approval. Generic over the item
	 * type so callers keep their element types (ToolCallContent here).
	 */
	private displayContent<T>(sessionId: string, content: T[] | undefined): T[] | undefined {
		if (content === undefined) return undefined
		const vault = vaultForSession(sessionId)
		if (!vault) return content
		return content.map((item) => {
			const wrapper = item as { type?: unknown; content?: { type?: unknown; text?: unknown } } | null
			if (
				wrapper &&
				typeof wrapper === "object" &&
				wrapper.type === "content" &&
				wrapper.content &&
				typeof wrapper.content === "object" &&
				wrapper.content.type === "text" &&
				typeof wrapper.content.text === "string"
			) {
				return { ...item, content: { ...wrapper.content, text: substituteTokens(vault, wrapper.content.text) } } as T
			}
			return item
		})
	}

	/**
	 * Emit text a message_end carries that streaming never sent — entry-level
	 * bookkeeping only, so it also serves unsolicited runs (no active turn).
	 * See forwardAssistantDelta for the entry-level guarantee.
	 */
	private forwardUnsentMessageText(
		sessionId: string,
		entry: SessionRecord,
		msg: AssistantMessage,
		noteTextBlock?: (messageId: string, attribution: ModelAttribution | undefined) => void,
	): void {
		if (!Array.isArray(msg.content)) return
		msg.content.forEach((block, index) => {
			if (block.type !== "text") return
			const streamed = entry.streamedText.get(index) ?? ""
			const unstreamed = block.text === streamed || (streamed && !block.text.startsWith(streamed))
			// Even an unstreamed-remainder block routes through the desanitizer
			// (token substitution applies to this emission too), and a fully
			// streamed block can STILL hold bytes back (a token cut by the last
			// delta) — flush drains them. Empty emits drop out below.
			const substituted = unstreamed ? "" : this.pushText(sessionId, entry, index, block.text.slice(streamed.length))
			const emitted = substituted + this.flushText(entry, index)
			if (!emitted) return
			let messageId = entry.contentIndexToBlockId.get(index)
			if (messageId === undefined) {
				messageId = `km.${entry.nextBlockId++}`
				entry.contentIndexToBlockId.set(index, messageId)
			}
			// Text blocks only reach here (filtered above).
			noteTextBlock?.(messageId, modelAttributionFrom(msg))
			const modelMeta = modelMetaFor(entry.emittedModelMeta, messageId, modelAttributionFrom(msg))
			this.send({
				sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: emitted },
					messageId,
					...spreadModelMeta(modelMeta),
				},
			})
			entry.streamedText.set(index, block.text)
		})
	}

	/**
	 * Land per-block model-attribution corrections after the final message —
	 * entry-level only, so it also serves unsolicited runs (no active turn).
	 */
	private correctEmittedModelMeta(sessionId: string, entry: SessionRecord, msg: AssistantMessage): void {
		// A provider may report the served model only on this final message,
		// so every streamed chunk carried the requested-id fallback. When the
		// authoritative attribution differs from what a block id already
		// emitted — and the restore path sent no chunk for it — land the
		// correction explicitly: a zero-length chunk on that id. Content-append
		// is a no-op and the client's last-wins rule
		// (docs/acp-model-attribution.md) applies the served ref.
		const authoritativeAttribution = modelAttributionFrom(msg)
		for (const [contentIndex, blockId] of entry.contentIndexToBlockId) {
			// Correction only: ids that already carried an attribution. A block
			// that streamed without one (malformed partial events) has nothing to
			// correct, and the restore path above covers un-streamed text.
			if (!entry.emittedModelMeta.has(blockId)) continue
			const modelMeta = modelMetaFor(entry.emittedModelMeta, blockId, authoritativeAttribution)
			if (modelMeta === undefined) continue
			// Match the correction's update kind to the block's real chunks — a
			// thinking block corrected as agent_message_chunk would render a
			// spurious empty agent message on clients keyed by kind. The final
			// message's content array is index-aligned with the streamed
			// contentIndexes (the restore path above relies on the same pairing).
			const blockKind = msg.content[contentIndex]?.type
			this.send({
				sessionId,
				update: {
					sessionUpdate: blockKind === "thinking" ? "agent_thought_chunk" : "agent_message_chunk",
					content: { type: "text", text: "" },
					messageId: blockId,
					...spreadModelMeta(modelMeta),
				},
			})
		}
	}

	/**
	 * The single emit→dispose teardown primitive: fire session_shutdown and
	 * await extension handlers before dispose(), ALWAYS paired. Every
	 * session teardown routes here — early attach-fail orphans (header-id
	 * mismatch, registration unwind, newSession catch) and registered
	 * sessions via disposeSessionRecord — because the vault lifecycle (and
	 * every extension teardown keyed on it) listens for the session_shutdown
	 * event, and disposing without emitting it would leak extension state
	 * (token vaults, etc.) for a session that did start.
	 */
	private rejectSubagentMutation(sessionId: unknown): void {
		if (typeof sessionId === "string" && this.subagentRegistry.has(sessionId)) {
			throw RequestError.invalidParams(undefined, `subagent session ${sessionId} is read-only`)
		}
	}

	private async disposeOrphanSession(session: AgentSession): Promise<void> {
		this.rootUiCleanups.get(session.sessionId)?.()
		this.rootUiCleanups.delete(session.sessionId)
		try {
			await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" })
		} catch {
			// Teardown must not fail the caller: extension shutdown handlers
			// are fail-quiet (matching disposeSessionRecord's contract).
		}
		session.dispose()
	}

	private async disposeSessionRecord(entry: SessionRecord, opts: DisposeSessionRecordOpts = {}): Promise<void> {
		setSnapshotArtifactsOptIn(entry.session.sessionManager, false)
		if (entry.turn) releaseTurnArtifactSnapshots(entry.turn)
		if (entry.unsolicitedTurn) releaseTurnArtifactSnapshots(entry.unsolicitedTurn)
		entry.planTracker?.stop()
		this.rootUiCleanups.get(entry.session.sessionId)?.()
		this.rootUiCleanups.delete(entry.session.sessionId)
		// Stop the adapter from publishing skill-refresh results: a discovery
		// pass still in flight must not commit an obsolete snapshot (or
		// rebuild prompt options) after the session is gone.
		const disposable = entry.session.resourceLoader as { dispose?: () => void }
		disposable.dispose?.()
		if (!opts.alreadyUnsubscribed) entry.unsubscribe()
		// Emit session_shutdown to extensions and await all handlers before
		// calling dispose(). dispose() is synchronous and returns void, so async
		// extension handlers (e.g. telemetry drain, shutdown marker) would be
		// fire-and-forgotten if we relied on dispose() alone.
		await this.disposeOrphanSession(entry.session)
		this.skillWatcher?.removeSession(entry)
	}

	/** Orchestrator queue consumption is an inter-session message, not a human-user echo. */
	private projectSubagentQueue(
		route: SubagentRoute<SessionRecord>,
		event: Extract<AgentSessionEvent, { type: "queue_update" }>,
	): void {
		const entry = route.record
		if (!entry.previousQueue) entry.previousQueue = { steering: [], followUp: [] }
		const steering = reconcileQueue(entry.previousQueue.steering, event.steering)
		const followUp = reconcileQueue(entry.previousQueue.followUp, event.followUp)
		entry.previousQueue = { steering: steering.previousQueue, followUp: followUp.previousQueue }
		for (const update of [...steering.sessionUpdates, ...followUp.sessionUpdates]) {
			if (update.sessionUpdate !== "user_message_chunk" || update.content.type !== "text") continue
			const prompt = takeSteerEchoOriginal(entry.steerEchoRewrites, update.content.text)
			const event = { sessionId: entry.session.sessionId, prompt }
			for (const message of subagentQueuePromptMessages(route.parentSessionId, event)) this.send(message)
		}
	}

	private onSubagentSessionCreated(event: SubagentSessionCreatedEvent): void {
		// Capability and semantic eligibility come first: an unrelated root must
		// never enable a child surface for a client that did not opt in.
		if (!clientSupportsSubagents(this.clientCapabilities)) return
		if (event.remote || event.visibility.toLowerCase() === "system" || event.sessionId === event.agentId) return
		// This projection is deliberately one-level: only root sessions observe its
		// creation events. Nested Agent calls need no linked SessionReference.
		const parent = this.sessions.get(event.parentSessionId)

		const existingRoute = this.subagentRegistry.getLive(event.sessionId)
		if (event.phase === "resumed") {
			if (existingRoute?.parentSessionId !== event.parentSessionId) return
			for (const message of subagentPromptMessages(event.parentSessionId, event)) this.send(message)
			return
		}
		if (!parent) {
			const pending = this.pendingSubagentEvents.get(event.parentSessionId) ?? []
			pending.push(event)
			this.pendingSubagentEvents.set(event.parentSessionId, pending)
			return
		}
		if (this.sessions.has(event.sessionId) || this.subagentRegistry.has(event.sessionId) || existingRoute) return
		const session = event.agentSession ?? this.subagentSessionResolver(event.agentId)
		if (!session || session.sessionId !== event.sessionId || event.parentSessionId !== parent.session.sessionId) return

		const cwd = absoluteSubagentCwd(event.cwd, parent.cwd)
		const record = createProjectionSessionRecord(session, cwd, event.parentSessionId)
		const configReporter = new SubagentConfigReporter(session, {
			buildPermissionsConfigOption,
			buildModelConfigOption,
			buildThinkingConfigOption,
			getEffectivePermissionMode: () => this.getInitialPermissionMode(session).mode,
		})
		const childUiContext = createAcpUIContext(this.conn, event.sessionId, this.clientCapabilities, (params) =>
			this.send(params),
		)
		const cleanupInteraction = registerAcpChildInteraction({
			childSessionId: event.sessionId,
			parentSessionId: event.parentSessionId,
			uiContext: childUiContext,
			permissionPrompter: createAcpPermissionPrompter(
				this.conn,
				event.sessionId,
				childUiContext,
				(piToolCallId, toolName) => this.getOrAllocateAcpToolCallId(record, piToolCallId, toolName),
				record.cwd,
			),
			onRequiresActionChange: (waiting) => {
				if (waiting) this.subagentRegistry.publishState(event.sessionId, { state: "requires_action" })
				else if (record.turn || record.unsolicitedTurn) {
					this.subagentRegistry.publishState(event.sessionId, { state: "running" })
				}
			},
		})
		this.subagentRegistry.register(event, {
			parentSessionId: event.parentSessionId,
			parentToolCallId: event.toolCallId,
			record,
			configReporter,
			cleanupInteraction,
			background: event.background,
			abort: event.abort,
		})
		record.unsubscribe = session.subscribe((childEvent) => this.onSessionEvent(event.sessionId, childEvent))
		this.startPlanTracker(record, event.sessionId)
		const invocation = parent.pendingAgentSessionLinks.get(event.agentId)
		if (invocation) {
			parent.pendingAgentSessionLinks.delete(event.agentId)
			this.send({
				sessionId: event.parentSessionId,
				update: this.presentToolCall("Agent", {
					sessionUpdate: "tool_call_update",
					toolCallId: invocation.toolCallId,
					content: withSubagentSessionLink(invocation.content, event.sessionId),
				}),
			})
		}
	}

	private onSubagentSessionFailed(event: SubagentSessionFailedEvent): void {
		this.sessions.get(event.parentSessionId)?.pendingAgentSessionLinks.delete(event.agentId)
	}

	private flushPendingSubagentEvents(parentSessionId: string): void {
		const pending = this.pendingSubagentEvents.get(parentSessionId)
		this.pendingSubagentEvents.delete(parentSessionId)
		for (const event of pending ?? []) this.onSubagentSessionCreated(event)
	}

	private cleanupSubagentsForParent(parentSessionId: string): void {
		this.pendingSubagentEvents.delete(parentSessionId)
		this.subagentRegistry.cleanup(parentSessionId)
	}

	private onSessionEvent(sessionId: string, event: AgentSessionEvent): void {
		const route = this.subagentRegistry.getLive(sessionId)
		const entry = this.sessions.get(sessionId) ?? route?.record
		if (!entry) return
		if (route) this.subagentRegistry.publishConfig(sessionId)
		// The active run's bookkeeping: the prompt-owned turn, or — for an
		// unsolicited run (no prompt in flight, e.g. a background-bash
		// completion notification waking an idle agent) — its passive context.
		// Handlers below stay uniform across both; paths that must only ever
		// see a prompt-owned turn (finalizeTurn and friends) read entry.turn
		// directly.
		const turn = entry.turn ?? entry.unsolicitedTurn
		// Stall/retry/compaction events have no schema session-update type —
		// forward them as a kimchi.dev activity notification so the client can
		// pin a running turn's pause to its cause. No-op for transcript/tool
		// events, which carry their own schema updates.
		emitAgentActivityUpdate(this.conn, sessionId, event)
		// Routed-model pick changes mirror the transcript entry as an ext
		// notification; change-only, per the extension's dedup.
		emitRoutedModelUpdate(this.conn, sessionId, event)
		// Skill auto-loads mirror their transcript entry the same way, so IDE
		// clients can surface what the TUI renders as a one-line entry.
		emitSkillAutoloadUpdate(this.conn, sessionId, event)
		switch (event.type) {
			case "queue_update": {
				if (route && !this.sessions.has(sessionId)) {
					this.projectSubagentQueue(route, event)
					return
				}
				if (!entry.previousQueue) {
					entry.previousQueue = { steering: [], followUp: [] }
				}
				const steering = reconcileQueue(entry.previousQueue.steering, event.steering)
				const followUp = reconcileQueue(entry.previousQueue.followUp, event.followUp)
				entry.previousQueue = {
					steering: steering.previousQueue,
					followUp: followUp.previousQueue,
				}
				// Echo the client's original text for rewritten steers:
				// pending-steer acknowledgements match the submitted text exactly.
				for (const update of steering.sessionUpdates) {
					if (update.sessionUpdate === "user_message_chunk" && update.content.type === "text") {
						update.content = {
							...update.content,
							text: takeSteerEchoOriginal(entry.steerEchoRewrites, update.content.text),
						}
					}
					this.send({ sessionId, update })
				}
				for (const update of followUp.sessionUpdates) {
					this.send({ sessionId, update })
				}
				return
			}
			case "agent_start": {
				// New turn → contentIndex restarts from 0 and any in-flight tool
				// id mappings from the previous turn are stale (the calls either
				// ended or were orphaned). Wipe both maps so fresh allocations
				// don't reuse old ids.
				entry.contentIndexToBlockId.clear()
				entry.streamedText.clear()
				entry.emittedModelMeta.clear()
				entry.toolCallIdMap.clear()
				// An unsolicited run started (no prompt owns it): allocate its
				// passive bookkeeping so its streamed text, tool calls, and usage
				// forward exactly like a prompt turn's. agent_start fires per
				// chained continue within the run, so an existing context is
				// kept — only the run chain's first start allocates.
				// The wake reason is consumed (and cleared) on EVERY agent_start:
				// for a prompt-owned start the registered reason belonged to a steer
				// that continued an existing turn, so it is discarded; for the run
				// chain's first unsolicited start it labels the run boundary.
				const runStartReason = takePendingRunReason(sessionId)
				const wakeCancel = entry.unsolicitedCancelRequested === true
				entry.unsolicitedCancelRequested = false
				if (route) route.cancelRequested = false
				if (!entry.turn && !entry.unsolicitedTurn) {
					entry.unsolicitedTurn = createTurnContext()
					// Announce the agent-initiated run BEFORE its streamed output
					// (v1 bridge for the v2 Background Work RFD state transition).
					// Opted-in clients only: a non-opted client should have had the
					// completion guard hold its turn open — never reach here — and
					// must not learn about runs it cannot present.
					if (route) {
						this.subagentRegistry.publishState(sessionId, { state: "running" })
					} else if (getBackgroundRunsPermitted()) {
						emitRunStart(this.conn, sessionId, runStartReason)
					}
					if (wakeCancel) {
						// Cancel raced the wake ramp: no unsolicitedTurn existed to
						// mark when it arrived, so latch+apply here — otherwise the
						// run would stream to completion and close end_turn.
						entry.unsolicitedTurn.cancelled = true
						void entry.session.abort()
					}
				}
				// A held plan-review turn seeing the follow-up turn begin: pi events
				// derive "decision applied with work" — no extension notification.
				if (turn?.planReviewHeld) turn.planReviewExecuting = true
				// Cancel raced the run start (acp-tck ACP-CANCEL-001/002):
				// pi-mono's session.abort() drops the abort when it lands after
				// _startRun marked the session active (_agentRunAbortRequested is only
				// consulted BETWEEN chained continues) but before agent.prompt() gave
				// the agent its AbortController (agent.activeRun is still undefined).
				// A cancel in that window only set turn.cancelled — the first model
				// call then streams to completion and the prompt response arrives
				// minutes late. agent_start is the first signal that the run (and its
				// AbortController) actually exists, so re-issue the abort for a
				// cancelled turn here. abort() is idempotent for an idle agent and
				// fire-and-forget: the subscriber runs synchronously inside pi's
				// event loop, so it must not be awaited.
				if (turn?.cancelled) void entry.session.abort()
				return
			}
			case "agent_settled": {
				// Held plan-review execution drained: pi-mono emits agent_settled
				// exactly once, after the FULL run chain (chained continues, retries,
				// compaction) completes — the deterministic end point for an internal
				// turn that has no session.prompt() promise to await. Prompt-owned
				// only: an unsolicited run has no prompt to hold open.
				if (entry.turn?.planReviewHeld && entry.turn.planReviewExecuting) {
					this.finalizeHeldPlanReviewTurn(entry, entry.turn)
				}
				// An unsolicited run finished its full chain: flush its buffered
				// artifacts and final usage the way finalizeTurn does for prompts,
				// then drop its bookkeeping — the session is idle again for
				// turn-target gating and new prompts.
				if (!entry.turn && entry.unsolicitedTurn) {
					const unsolicited = entry.unsolicitedTurn
					releaseTurnArtifactSnapshots(unsolicited)
					entry.unsolicitedTurn = undefined

					for (const update of unsolicited.artifactBuffer.flush(entry.emittedModelMeta)) {
						this.send({ sessionId: entry.session.sessionId, update })
					}
					this.emitUsageUpdate(entry.session, unsolicited.usage)
					// Close the run boundary AFTER the last streamed output, mirroring
					// finalizeTurn's stopReason mapping for prompt-owned turns.
					// Symmetric with background_run_start: non-opted clients never see it.
					const stopReason = runStopReasonFromFlags({
						cancelled: unsolicited.cancelled,
						lastAssistantError: unsolicited.lastAssistantError,
						refused: unsolicited.refused,
					})
					if (route) {
						this.subagentRegistry.publishState(sessionId, {
							state: "idle",
							stopReason: route.cancelRequested ? "cancelled" : stopReason,
						})
					} else if (getBackgroundRunsPermitted()) {
						emitRunEnd(this.conn, sessionId, stopReason)
					}
				}
				return
			}
			case "thinking_level_changed": {
				if (this.subagentRegistry.has(sessionId)) return
				this.rememberModelThinking(entry, event.level)
				return
			}
			case "message_start": {
				// New assistant message → contentIndex restarts from 0. Wipe the
				// per-message maps so a fresh block at index 0 gets a fresh id
				// (and no streamed prefix) instead of inheriting the previous
				// message's assignment.
				entry.contentIndexToBlockId.clear()
				entry.streamedText.clear()
				entry.streamDesanitizers.clear()
				entry.emittedModelMeta.clear()
				// A resolved pick may already be known here (e.g. restored from the
				// last session), so push the resolved label once per change so clients
				// showing the selected model reflect what the auto model chose.
				this.publishModelOptionIfChanged(sessionId, entry)
				return
			}
			case "message_update": {
				const ame = event.assistantMessageEvent
				// Unsolicited run (no active prompt — e.g. a background-bash
				// completion notification waking an idle agent): forward the
				// assistant's streamed text and thinking so the client still
				// receives the response. Tool-call streaming stays turn-scoped
				// (its progress/result bookkeeping lives on the turn), so it is
				// not forwarded for runs no prompt owns; the persisted history
				// still carries those results for the next prompt to replay.
				if (!turn) {
					this.forwardAssistantDelta(sessionId, entry, event)
					return
				}
				this.forwardAssistantDelta(sessionId, entry, event, (messageId, attribution) =>
					turn.artifactBuffer.noteTextBlock(messageId, attribution),
				)

				// Tool call argument generation started — emit pending tool_call so
				// the client can show progress while the model streams the arguments.
				if (ame.type === "toolcall_start") {
					const block = ame.partial?.content?.[ame.contentIndex]
					if (block?.type === "toolCall" && block.id && block.name) {
						if (isHiddenToolCall(block.name, block.arguments)) {
							turn.hiddenToolCallIds.add(block.id)
							return
						}
						const update: SessionUpdate = this.presentToolCall(
							block.name,
							buildToolCall({
								toolName: block.name,
								toolCallId: this.getOrAllocateAcpToolCallId(entry, block.id, block.name),
								piToolCallId: block.id,
								// Args display mirrors execution (displayArgs): edit/write
								// dereference at execute time, so their originals are what
								// runs; every other tool keeps its tokens.
								rawInput: this.displayArgs(sessionId, block.name, block.arguments as Record<string, unknown>),
								// Arguments are still streaming: the call hasn't been approved or started
								// executing yet, so ACP status is `pending`, not `in_progress`.
								status: "pending",
								cwd: entry.cwd,
								bashControlRegistry: getBashSessionState(sessionId)?.registry,
							}),
						)
						this.send({ sessionId, update })
						turn.announcedToolCallIds.add(block.id)
					}
					return
				}

				// Progress streaming — emit the incremental content delta (just
				// the new characters) so the client can show a live preview without
				// re-sending the full arguments on every delta.
				if (ame.type === "toolcall_delta") {
					const block = ame.partial?.content?.[ame.contentIndex]
					if (
						block?.type === "toolCall" &&
						block.id &&
						turn.announcedToolCallIds.has(block.id) &&
						!turn.hiddenToolCallIds.has(block.id)
					) {
						const content = extractStreamContent(block.arguments)
						if (content) {
							const prev = turn.lastStreamedContent.get(block.id) ?? ""
							const delta = content.slice(prev.length)
							if (delta.length > 0) {
								turn.lastStreamedContent.set(block.id, content)
								const update: SessionUpdate = buildToolCallUpdate({
									toolCallId: this.getOrAllocateAcpToolCallId(entry, block.id, block.name),
									piToolCallId: block.id,
									rawOutput: { delta },
									_meta: { generatedChars: content.length },
									// Arguments are still streaming: the call hasn't been approved or started
									// executing yet, so ACP status is `pending`, not `in_progress`.
									status: "pending",
								})
								this.send({ sessionId, update })
							}
						}
					}
					return
				}

				// Argument generation finished — the pending tool_call sent at
				// toolcall_start carried partial (usually empty) arguments. Push the
				// complete rawInput now, before approval and tool_execution_start,
				// so clients can show the target (e.g. the path of an edit) during
				// the whole approval window instead of only once execution begins.
				if (ame.type === "toolcall_end") {
					const toolCall = ame.toolCall
					if (!toolCall?.id || !toolCall.name) return
					if (isHiddenToolCall(toolCall.name, toolCall.arguments)) {
						// Arguments revealed the call as hidden only at stream end (the
						// start event's partial arguments couldn't see it yet) — retire
						// the pending card that went out early. retireToolCall only
						// deletes keyed state (no id allocation, no emission), so this
						// is also safe for calls that were hidden at toolcall_start
						// and never announced.
						turn.hiddenToolCallIds.add(toolCall.id)
						this.retireToolCall(entry, turn, toolCall.id)
						return
					}
					if (!turn.announcedToolCallIds.has(toolCall.id) || turn.hiddenToolCallIds.has(toolCall.id)) {
						return
					}
					// Args display mirrors execution (displayArgs).
					const rawInput = this.displayArgs(sessionId, toolCall.name, toolCall.arguments as Record<string, unknown>)
					const { title, kind, locations } = describeToolCall(toolCall.name, rawInput, entry.cwd)
					const update: SessionUpdate = this.presentToolCall(
						toolCall.name,
						buildToolCallUpdate({
							toolCallId: this.getOrAllocateAcpToolCallId(entry, toolCall.id, toolCall.name),
							piToolCallId: toolCall.id,
							title,
							kind,
							locations,
							rawInput,
							_meta: bashControlWaitMeta(toolCall.name, rawInput, getBashSessionState(sessionId)?.registry),
							// Arguments are complete but the call hasn't been approved or
							// started executing yet, so ACP status stays `pending`.
							status: "pending",
						}),
					)
					this.send({ sessionId, update })
				}

				return
			}
			case "message_end": {
				const msg = event.message
				if (msg.role !== "assistant") return
				// Unsolicited run (no active prompt — see forwardAssistantDelta):
				// publish the resolved model pick, flush any text streaming never
				// sent, and land attribution corrections, so the client receives
				// the wake run's response. Turn-scoped outcome tracking, artifacts,
				// and usage accounting do not apply — no prompt owns the run, so
				// there is no turn to finalize.
				if (!turn) {
					this.publishModelOptionIfChanged(sessionId, entry)
					this.forwardUnsentMessageText(sessionId, entry, msg)
					this.forwardThinkingTails(sessionId, entry, msg)
					this.correctEmittedModelMeta(sessionId, entry, msg)
					return
				}
				// The pick is learned from this message (responseModel), after
				// message_start — push the resolved label here too. Idempotent: the
				// lastModelOptionName seed makes this a no-op unless the label changed.
				this.publishModelOptionIfChanged(sessionId, entry)
				// Terminal-error tracking for the finalize path: only the LAST
				// assistant message's stopReason decides the turn outcome.
				// StopReason (pi-ai): error → record; aborted → leave (finalization
				// reads entry.turn.cancelled instead); anything else (stop, length,
				// toolUse, deferred) → a completed message, clear. A failed attempt
				// pi auto-retries is superseded by the retry's message_end, which
				// lands here and clears the flag.
				turn.refused = isRefusal(msg)
				const authenticatedResponse = turn.refused || (msg.stopReason !== "error" && msg.stopReason !== "aborted")
				// Any completed provider response, including a refusal, proves the
				// credential authenticated. Local no-op turns emit no assistant message.
				const providerId = entry.session.model?.provider
				if (authenticatedResponse && providerId && isKimchiProvider(providerId)) {
					clearCredentialStale(KIMCHI_PROVIDER_ID)
				}

				if (turn.refused) {
					// A refusal is a turn outcome, not a failure: report it as
					// stopReason "refusal" with the reason the user can act on. The
					// canned text may already be streamed and can't be retracted, so
					// the notice — the message's text after the refused-turns
					// rewrite — goes out as a separate message.
					turn.lastAssistantError = undefined
					const notice = refusalText(msg)
					// Mark every text block as sent so forwardUnsentMessageText below
					// does not emit the replaced content a second time — whatever
					// block layout the refused-turns rewrite produces.
					for (const [index, block] of msg.content.entries()) {
						if (block.type === "text") entry.streamedText.set(index, block.text)
					}
					this.send({
						sessionId,
						update: {
							sessionUpdate: "agent_message_chunk",
							messageId: `km.${randomUUID()}`,
							content: { type: "text", text: notice },
						},
					})
				} else if (msg.stopReason === "error") {
					// Capture the preserved raw text, not the display placeholder: the
					// interactive-error-surface extension may have mutated errorMessage
					// to "Retrying…" in an earlier message_end handler. The placeholder
					// must not become the terminal turn error: it would reach the
					// JSON-RPC error message, defeat classifyLLMGatewayError (so
					// data.kind/retryAtMs are lost), and pollute the persisted log the
					// Studio error restore reads.
					turn.lastAssistantError = { stopReason: "error", errorMessage: getRawErrorMessage(msg) }
				} else if (msg.stopReason !== "aborted") {
					turn.lastAssistantError = undefined
				}
				// Emit whatever text a block carries that streaming never sent —
				// an extension can zero text_delta while streaming and restore the
				// text only in message_end's returned message (Ferment V2 does
				// this for any message that isn't an unaccepted completion
				// candidate), and a provider can emit a text block with no
				// incremental deltas at all. In the normal fully-streamed case
				// sent === block.text.length for every block, so nothing extra
				// goes out here. Emitted before usage accounting so ordering
				// relative to emitUsageUpdate is unchanged.
				this.forwardUnsentMessageText(sessionId, entry, msg, (messageId, attribution) =>
					turn.artifactBuffer.noteTextBlock(messageId, attribution),
				)
				this.forwardThinkingTails(sessionId, entry, msg)
				this.correctEmittedModelMeta(sessionId, entry, msg)
				const usage = msg.usage
				if (usage) {
					updateTurnUsage(turn, usage)
					// Live context-window refresh: a message_end carrying usage means
					// the session's estimate just moved. Emit here (subject to
					// emitUsageUpdate's undefined/null skip) so clients track the
					// context window across chained steps, not just at turn end.
					this.emitUsageUpdate(entry.session, turn.usage)
				}
				return
			}
			case "tool_execution_start": {
				// Symmetry with the other turn-lifecycle branches: if the turn was
				// already finalized (e.g., shutdown cleared it), don't emit stray
				// tool_call notifications the client would have to reconcile against
				// a turn it already considers over.
				if (!turn) return
				const hidden = isHiddenToolCall(event.toolName, event.args)
				const startedAt = Date.now()
				const snapshotClaim = {
					scope: entry.session.sessionManager,
					toolCallId: event.toolCallId,
					consumer: "acp" as const,
					capture: !event.parentToolCallId && snapshotArtifactsOptedIn(entry.session.sessionManager),
				}
				// Nested/non-opted calls track ambiguity without file snapshots. ACP
				// and the recorder share one observation for the execution.
				const fileSnapshot = snapshotArtifactFiles(event.toolName, event.args, entry.cwd, snapshotClaim)
				turn.toolCallArgs.set(event.toolCallId, {
					toolName: event.toolName,
					args: event.args,
					startedAt,
					fileSnapshot,
					snapshotClaim,
				})
				observeDirectArtifactWrite(event.toolName, event.args, entry.cwd)
				if (hidden) {
					turn.hiddenToolCallIds.add(event.toolCallId)
					// A hidden call may already have an allocated ACP id if the permission
					// prompter ran before we knew it was hidden — retire its state.
					this.retireToolCall(entry, turn, event.toolCallId)
					return
				}
				// Capture the diff data now — tool_execution_end carries no args.
				// For `write` the pre-existing content must be read before the tool
				// runs; afterwards the file already holds the new content.
				const fileChanges = collectFileChanges(event.toolName, event.args, entry.cwd, turn, event.toolCallId)
				if (fileChanges.length > 0) {
					turn.pendingFileChanges.set(event.toolCallId, fileChanges)
				}
				const acpToolCallId = this.getOrAllocateAcpToolCallId(entry, event.toolCallId, event.toolName)
				const rawInput = this.displayArgs(sessionId, event.toolName, event.args)
				if (turn.announcedToolCallIds.has(event.toolCallId)) {
					// Pending tool_call was already sent via toolcall_start → emit update
					const { title, kind, locations } = describeToolCall(event.toolName, rawInput, entry.cwd)
					const update: SessionUpdate = this.presentToolCall(
						event.toolName,
						buildToolCallUpdate({
							toolCallId: acpToolCallId,
							piToolCallId: event.toolCallId,
							title,
							kind,
							locations,
							rawInput,
							status: "in_progress",
						}),
					)
					this.send({ sessionId, update })
				} else {
					const update: SessionUpdate = this.presentToolCall(
						event.toolName,
						buildToolCall({
							toolCallId: acpToolCallId,
							piToolCallId: event.toolCallId,
							toolName: event.toolName,
							rawInput,
							status: "in_progress",
							cwd: entry.cwd,
							bashControlRegistry: getBashSessionState(sessionId)?.registry,
						}),
					)
					// No pending notification was sent (back-compat) → emit tool_call as before
					this.send({ sessionId, update })
				}
				return
			}
			case "tool_execution_update": {
				if (!turn) return
				if (turn.hiddenToolCallIds.has(event.toolCallId) || isHiddenToolCall(event.toolName, event.args)) {
					turn.hiddenToolCallIds.add(event.toolCallId)
					// A hidden call may already have an allocated ACP id if the permission
					// prompter ran before we knew it was hidden — retire its state.
					this.retireToolCall(entry, turn, event.toolCallId)
					return
				}
				const acpToolCallId = this.resolveAcpToolCallId(entry, event.toolCallId)
				const partial = toolResultContent(event.partialResult)
				if (partial.length === 0) return
				const update: SessionUpdate = this.presentToolCall(
					event.toolName,
					buildToolCallUpdate({
						toolCallId: acpToolCallId,
						piToolCallId: event.toolCallId,
						content: this.agentContent(
							sessionId,
							event.toolName,
							event.toolCallId,
							this.displayContent(sessionId, partial),
						),
						status: "in_progress",
					}),
				)
				this.send({ sessionId, update })
				return
			}
			case "tool_execution_end": {
				if (!turn) return
				// submit_plan ends the model turn while the review is still open:
				// mark the hold so prompt() resolution skips finalizeTurn and the
				// review's outcome drives finalization instead. A FAILED execution
				// (validation error, worker path...) never opens a review — holding
				// would strand the prompt forever.
				if (event.toolName === "submit_plan" && !event.isError) turn.planReviewHeld = true
				if (turn.hiddenToolCallIds.has(event.toolCallId)) {
					const stashed = turn.toolCallArgs.get(event.toolCallId)
					if (stashed) releaseArtifactSnapshot(stashed.snapshotClaim)
					turn.toolCallArgs.delete(event.toolCallId)
					this.retireToolCall(entry, turn, event.toolCallId, { removeFromHidden: true })
					return
				}
				// Consume the per-call capture so a later turn reusing the id (or a
				// retried call) can't leak stale diff data across tool calls.
				const pending = turn.pendingFileChanges.get(event.toolCallId) ?? []
				turn.pendingFileChanges.delete(event.toolCallId)
				// Generated-artifact detection needs args+result together; the args
				// stash is consumed here even on error so ids can't leak.
				const stashed = turn.toolCallArgs.get(event.toolCallId)
				turn.toolCallArgs.delete(event.toolCallId)
				// The wait targets ARE a fact, not live context: the registry
				// holding them dies with the session, so record which background
				// commands this completed bash_control actually resolved against
				// as a metadata-only custom entry (pi's `type: "custom"` —
				// transcript for replays, NEVER model context, never triggers a
				// turn). Replay threads them back into _meta. Nothing to record
				// when nothing resolves.
				const registry = getBashSessionState(sessionId)?.registry
				if (stashed?.toolName === "bash_control" && registry) {
					try {
						const waitInfo = resolveBashControlWaitInfo(stashed.args as Record<string, unknown>, registry)
						if (waitInfo) {
							const data: BashControlWaitTargetsData = { toolCallId: event.toolCallId, commands: waitInfo.commands }
							entry.session.sessionManager.appendCustomEntry(BASH_CONTROL_WAIT_TARGETS_ENTRY_TYPE, data)
						}
					} catch (err) {
						// Never fail an execution-end on a recording miss.
						console.error("bash-control wait targets persist failed:", err)
					}
				}
				if (!event.isError && stashed) {
					turn.artifactBuffer.collectFromToolCall(
						{
							toolName: stashed.toolName,
							args: stashed.args,
							result: event.result,
							cwd: entry.cwd,
							windowStart: stashed.startedAt,
							fileSnapshot: stashed.fileSnapshot,
						},
						{ includeSnapshotArtifacts: snapshotArtifactsOptedIn(entry.session.sessionManager) },
					)
					// Tool-declared artifacts are deliverables the user may need
					// MID-turn (a submitted plan chips before its review
					// questionnaire opens) — emit immediately. emitNow marks them
					// emitted, so turn-end flush can't double-chip; the buffer
					// keys come from this one collect (no re-parse).
					const paths = turn.artifactBuffer.getDeclaredPaths()
					if (paths.length > 0) {
						const emitted = turn.artifactBuffer.emitNow(paths, entry.emittedModelMeta)
						if (emitted.length > 0) markDeclaredArtifactsEmitted(entry.session.sessionManager, paths)
						for (const update of emitted) this.send({ sessionId, update })
					}
				}
				if (stashed) releaseArtifactSnapshot(stashed.snapshotClaim)
				const preWrite = turn.preWriteContents.get(event.toolCallId)
				turn.preWriteContents.delete(event.toolCallId)
				// Diffs are additional content blocks, appended after the existing
				// text/image content. Failed mutations emit no diff: the client
				// would otherwise render a change that never landed.
				// Protocol compatibility requires diff content `path` to be
				// absolute — resolve the tool arg through pi's own normalization
				// (cwd + @-prefix/nbsp handling) so the wire path matches what the
				// tool touched.
				const diffs = event.isError
					? []
					: pending.map((p) => {
							const change = resolveFileChange(p, preWrite)
							return fileChangeToDiffContent({ ...change, path: resolveToolPath(change.path, entry.cwd) })
						})
				const acpToolCallId = this.resolveAcpToolCallId(entry, event.toolCallId)
				// Backgrounded bash handoff: the process is still alive — this tool
				// result is the pre-exit handoff, not the outcome. The ACP tool_call
				// therefore reports `in_progress` (NOT a terminal status) and stays open
				// until the exit watcher flips it to its final status with the exit
				// outcome — mirroring the v2 Background Work RFD's entity model. Turn
				// accounting is unaffected (finalizeTurn never inspects open tool
				// calls), so steering and turn end behave unchanged. Without a live
				// registry the gate declines the hold and the result takes the normal
				// terminal path — nothing holds a call it could never settle.
				const handoffHandle = event.isError ? undefined : liveBackgroundHandoffHandle(sessionId, event.result)
				if (handoffHandle !== undefined) {
					const runningUpdate: SessionUpdate = buildToolCallUpdate({
						toolCallId: acpToolCallId,
						piToolCallId: event.toolCallId,
						status: "in_progress",
						content: this.displayContent(sessionId, [...toolResultContent(event.result), ...diffs]),
						rawOutput: this.displayOptionalRecord(
							sessionId,
							wireSafeToolResult(event.toolName, event.result, getClientOptedIntoMcpOAuthTurn(this.clientCapabilities)),
						),
					})
					this.send({ sessionId, update: runningUpdate })
					// Retire the upstream-id mapping exactly as a completed call would:
					// the model may recycle the pi id later and a recycled id must get a
					// FRESH ACP id, never the held one. Turn-scoped state goes too — the
					// owning turn may finalize while the process is still running.
					this.retireToolCall(entry, turn, event.toolCallId, { removeFromHidden: true })
					holdAndWatchBackgroundToolCall(
						{
							send: (notification) => this.send(notification),
							displayContent: (sid, content) => this.displayContent(sid, content),
							displayRecord: (sid, value) => this.displayRecord(sid, value),
							isCurrent: () => this.sessions.get(sessionId) === entry,
							persistSettle: (piToolCallId, outcome, settleAcpToolCallId) => {
								// A metadata-only CustomEntry (pi's `type: "custom"`):
								// written to the session file, ignored by
								// buildSessionContext — NEVER injected into model
								// context and never triggers or steers a turn. This is
								// a recorded FACT for future replays, not a message.
								// The wire flip already told the live client: a persist
								// failure degrades to wire-only, never a settle failure.
								// Use the PASSED id, never the enclosing handoff's: a
								// superseded-hold settle fires inside a LATER handoff's
								// scope, and persisting that scope's live id re-binds
								// the superseded block to it on replay, clobbering the
								// client's live row.
								try {
									const data: BashBackgroundSettleData = {
										toolCallId: piToolCallId,
										acpToolCallId: settleAcpToolCallId,
										isError: outcome.isError,
										text: outcome.text,
										details: outcome.details,
									}
									entry.session.sessionManager.appendCustomEntry(BASH_BACKGROUND_SETTLE_MESSAGE_TYPE, data)
								} catch (err) {
									console.error("bash-background settle persist failed:", err)
								}
							},
						},
						sessionId,
						entry.heldBackgroundToolCalls,
						handoffHandle,
						{ acpToolCallId, piToolCallId: event.toolCallId },
					)
					return
				}
				const content = this.agentContent(
					sessionId,
					event.toolName,
					event.toolCallId,
					this.displayContent(sessionId, [...toolResultContent(event.result), ...diffs]),
				)
				const update: SessionUpdate = this.presentToolCall(
					event.toolName,
					buildToolCallUpdate({
						toolCallId: acpToolCallId,
						piToolCallId: event.toolCallId,
						status: event.isError ? "failed" : "completed",
						content,
						rawOutput: this.displayOptionalRecord(
							sessionId,
							wireSafeToolResult(event.toolName, event.result, getClientOptedIntoMcpOAuthTurn(this.clientCapabilities)),
						),
					}),
				)
				this.send({ sessionId, update })
				const agentId = backgroundAgentIdFromResult(event.result)
				if (
					!event.isError &&
					agentId !== undefined &&
					this.subagentSessionForTool(sessionId, event.toolCallId) === undefined
				) {
					entry.pendingAgentSessionLinks.set(agentId, { toolCallId: acpToolCallId, content })
				}
				// Upstream ids can repeat after compaction or even within a turn. Retire
				// all state keyed on this upstream id so a future call reusing it starts
				// with a fresh ACP id and clean streaming/announcement state.
				this.retireToolCall(entry, turn, event.toolCallId, { removeFromHidden: true })
				return
			}
			case "session_info_changed": {
				const name = event.name
				if (!name) return
				this.send({
					sessionId,
					update: {
						sessionUpdate: "session_info_update",
						title: name,
					},
				})
				return
			}
			case "compaction_end": {
				// Successful compaction changed the context — refresh the client's
				// usage gauge immediately (see emitPostCompactionUsage).
				this.emitPostCompactionUsage(sessionId, entry.session, event)
				return
			}
			default:
				return
		}
	}

	private replayTranscript(
		session: AgentSession,
		record: SessionRecord | undefined = this.sessions.get(session.sessionId),
	): void {
		replayAcpTranscript(session, record, this.transcriptReplayHost)
	}

	private replaySubagentTranscript(session: AgentSession, record: SessionRecord): void {
		const nextBlockId = record.nextBlockId
		record.nextBlockId = 0
		try {
			this.replayTranscript(session, record)
		} finally {
			record.nextBlockId = nextBlockId
		}
	}

	private seedBlockCounterFromBranch(session: AgentSession, record: SessionRecord): void {
		seedAcpBlockCounterFromBranch(session, record)
	}

	/**
	 * Re-publish the session's config options when the model option's name has
	 * changed since the last push — which happens when the Auto router resolves
	 * a concrete model and the label becomes `Auto (<id>)`.
	 *
	 * No-op for concrete and unresolved selections, so a session that never uses
	 * Auto sends nothing extra — which relies on session creation/load seeding
	 * `lastModelOptionName` with the label the client already received.
	 */
	private publishModelOptionIfChanged(sessionId: string, entry: SessionRecord): void {
		// Child snapshots have one authoritative publisher which also includes
		// routed physical reasoning and the child's own permission state.
		if (this.subagentRegistry.has(sessionId)) return
		const configOptions = buildConfigOptions(
			entry,
			this.getInitialPermissionMode(entry.session).mode,
			getClientOptedIntoModelThinking(this.clientCapabilities),
		)
		const autoName = autoOptionName(configOptions)
		if (!autoName || autoName === entry.lastModelOptionName) return
		entry.lastModelOptionName = autoName
		this.send({ sessionId, update: { sessionUpdate: "config_option_update", configOptions } })
	}

	private subagentSessionForTool(parentSessionId: string, toolCallId: string): string | undefined {
		return this.subagentRegistry.childForTool(parentSessionId, toolCallId)
	}

	private agentContent(
		sessionId: string,
		toolName: string,
		toolCallId: string,
		content: ToolCallContent[] | undefined,
	): ToolCallContent[] | undefined {
		if (toolName !== "Agent") return content
		return withSubagentSessionLink(content, this.subagentSessionForTool(sessionId, toolCallId))
	}

	private presentToolCall(toolName: string, update: SessionUpdate): SessionUpdate {
		return presentAgentToolCall(update, toolName, clientSupportsSubagents(this.clientCapabilities))
	}

	private send(params: SessionNotification): void {
		// Fire-and-forget is safe here because the ACP SDK chains every outbound
		// message onto a shared writeQueue Promise (see @agentclientprotocol/sdk
		// acp.js#sendMessage), so two consecutive sessionUpdate() calls are
		// written to the stream in the order we invoked them even though we
		// don't await. Do NOT "fix" this into awaiting the notification in
		// onSessionEvent — the subscriber is called synchronously from the
		// AgentSession event emitter, and awaiting inside it would back-pressure
		// every subsequent event through the event loop, which pi-mono's
		// _processAgentEvent does not expect.
		this.conn.notify(methods.client.session.update, params).catch((err: unknown) => {
			process.stderr.write(`acp sessionUpdate failed: ${String(err)}\n`)
		})
	}

	/** Remove an escalated child's composite id mapping when its permission settles. */
	private releaseEscalatedAcpToolCallId(record: SessionRecord, piToolCallId: string, agentId: string): void {
		record.toolCallIdMap.delete(`${agentId}:${piToolCallId}`)
	}

	/**
	 * Return the existing ACP toolCallId for an upstream id, allocating a fresh
	 * session-unique id if none exists. Permission prompts fire before
	 * `tool_execution_start`, so this ensures the permission request and the
	 * subsequent tool_call notification share the same id.
	 */
	private getOrAllocateAcpToolCallId(
		record: SessionRecord,
		piToolCallId: string,
		toolName: string,
		agentId?: string,
	): string {
		// Escalated subagent calls arrive with the CHILD's call id, unknown to the
		// parent's record; two children hashing onto the same id would collide, so
		// the allocator key carries the requesting agent's identity.
		const key = agentId ? `${agentId}:${piToolCallId}` : piToolCallId
		let acpId = record.toolCallIdMap.get(key)
		if (acpId === undefined) {
			acpId = buildToolCallId(toolName, record.nextToolCallId++)
			record.toolCallIdMap.set(key, acpId)
			record.childToolIdHistory?.record(piToolCallId, acpId)
		}
		return acpId
	}

	/**
	 * Look up the ACP toolCallId for an in-flight upstream call. Falls back to
	 * the upstream id if no mapping exists (defensive: should only happen for
	 * events that arrived before their start, which pi-mono does not emit).
	 */
	private resolveAcpToolCallId(record: SessionRecord, piToolCallId: string): string {
		return record.toolCallIdMap.get(piToolCallId) ?? piToolCallId
	}

	/**
	 * Retire all per-call state keyed on an upstream toolCallId.
	 *
	 * Upstream ids are provider-supplied and can repeat within a turn (e.g. after
	 * compaction). Leaving stale entries in `announcedToolCallIds` or
	 * `lastStreamedContent` causes corrupted deltas or updates for ids the client
	 * never saw when the id is reused.
	 */
	private retireToolCall(
		record: SessionRecord,
		turn: TurnContext,
		piToolCallId: string,
		opts: RetireToolCallOpts = {},
	): void {
		this.subagentRegistry.retireTool(record.session.sessionId, piToolCallId)
		record.toolCallIdMap.delete(piToolCallId)
		turn.announcedToolCallIds.delete(piToolCallId)
		turn.lastStreamedContent.delete(piToolCallId)
		const stashed = turn.toolCallArgs.get(piToolCallId)
		if (stashed) releaseArtifactSnapshot(stashed.snapshotClaim)
		turn.toolCallArgs.delete(piToolCallId)
		if (opts.removeFromHidden) {
			turn.hiddenToolCallIds.delete(piToolCallId)
		}
	}

	/**
	 * Broadcast the command palette AFTER the pending session/new or
	 * session/load response, not while the handler is still building it. The
	 * SDK writes the response only once the handler's returned promise
	 * resolves, so sending inside the handler puts the notification on the
	 * wire BEFORE the client learns the session id — and clients drop
	 * session/update notifications for sessions they haven't registered yet
	 * (https://github.com/zed-industries/zed/issues/53161). A setImmediate
	 * macrotask outlasts the SDK's response-writing microtask chain, and the
	 * outbound writeQueue then keeps notification after response (see `send`),
	 * so the update lands strictly after the response.
	 *
	 * This is the ecosystem-wide pattern: the reference claude-agent-acp
	 * adapter defers with setTimeout(0) under a "Needs to happen after we
	 * return the session" comment (with the same dead-session guard)
	 * (https://github.com/agentclientprotocol/claude-agent-acp/blob/main/src/acp-agent.ts),
	 * and prime-agent (https://github.com/PrimeIntellect-ai/prime-agent/pull/1308),
	 * pi-acp, and hermes-agent all schedule the same way.
	 */
	private scheduleAvailableCommandsUpdate(sessionId: string): void {
		setImmediate(() => {
			// The session may have been torn down between the response and
			// the deferred send (e.g. instant disconnect); don't broadcast a
			// palette for a dead session.
			const record = this.sessions.get(sessionId)
			if (!record) return
			this.send({
				sessionId,
				update: {
					sessionUpdate: "available_commands_update",
					availableCommands: composeAvailableCommands(
						record.skillCommands,
						getClientOptedIntoPRMonitoring(this.clientCapabilities),
						getClientOptedIntoSessionMessages(this.clientCapabilities),
					),
				},
			})
		})
	}

	/**
	 * Push the session's project-trust state to the client after the
	 * session/new (or loadSession) response — same setImmediate-after-response
	 * pattern and for the same reason as scheduleAvailableCommandsUpdate: a
	 * client drops notifications for sessions it hasn't registered yet.
	 *
	 * Delivered as a `_kimchi.dev/project_trust_update` extNotification (the
	 * SDK's SessionUpdate union cannot carry a custom kind); unaware clients
	 * ignore unknown ext notifications per JSON-RPC rules, so this is purely
	 * additive.
	 */
	private scheduleProjectTrustUpdate(sessionId: string): void {
		setImmediate(() => {
			const record = this.sessions.get(sessionId)
			if (!record) return
			notifyProjectTrustUpdate(this.conn, buildProjectTrustUpdate(sessionId, record.cwd))
		})
	}

	/**
	 * `_kimchi.dev/set_project_trust` — record the client's trust-survey answer
	 * for the session's project (LLM-3628).
	 *
	 * - "trust" / "deny_persist" persist via pi's ProjectTrustStore (canonical
	 *   keying is the store's job — the /var vs /private/var trap lives there).
	 * - "trust_parent" mirrors the TUI's "Trust parent folder" option exactly:
	 *   it persists { [parent]: true, [cwd]: null } (one level up — the same
	 *   single-level semantics pi's getProjectTrustOptions offers) and the
	 *   clearing write keeps the parent's grant the nearest entry for the cwd.
	 *   Sessions under that parent are refreshed and notified too.
	 * - "trust_session" opens the gate for this connection only — the mirror
	 *   of "deny": skills load live, but nothing is stored and the next
	 *   session asks again.
	 * - "deny" keeps the decision in-memory for this connection only.
	 * - The kimchi project-scope gate is updated immediately, and the skill
	 *   palette + system-prompt skill list refresh live on BOTH grant and
	 *   revoke (no session restart): the refresher sweep re-runs
	 *   resources_discover per session, and the per-loader skill-list block
	 *   cache is invalidated so the next prompt rebuild advertises (or
	 *   drops) the project skills.
	 * - "deny" does NOT override an existing persisted grant for the cwd: it
	 *   is meaningful only for a previously-undecided project, keeping this
	 *   connection untrusted while the stored decision (if any) keeps
	 *   governing new sessions. To override a stored grant, the client must
	 *   send "deny_persist".
	 * - Other gated categories (project config, .pi settings) keep applying on
	 *   the next session; the returned `blocked` list tells the client what.
	 */
	private async handleSetProjectTrust(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const sessionId = params.sessionId
		if (typeof sessionId !== "string" || sessionId.length === 0) {
			throw RequestError.invalidParams(undefined, "sessionId must be a non-empty string")
		}
		const record = this.sessions.get(sessionId)
		if (!record) {
			throw RequestError.invalidParams(undefined, `unknown sessionId ${sessionId}`)
		}
		const decision = parseProjectTrustDecision(params.decision)
		const trusted = decision === "trust" || decision === "trust_session" || decision === "trust_parent"
		const cwd = record.cwd

		// The directory whose stored decision governs the requesting session —
		// the cwd for every decision except trust_parent, which grants the
		// parent. Also the subtree of live sessions that must be notified and
		// refreshed: trust is per-directory, not per-session, and the gate
		// lookup walks ancestors, so a parent grant covers sibling sessions
		// under it too.
		let affectedRoot = cwd
		if (decision === "trust_parent") {
			const parent = parentTrustPath(cwd)
			if (parent === undefined) {
				throw RequestError.invalidParams(undefined, "session cwd is at the filesystem root; no parent to trust")
			}
			// Same update shape pi's "Trust parent folder" option writes
			// (getProjectTrustOptions): grant the parent, clear any decision
			// pinned on the cwd so the parent's is the nearest entry.
			new ProjectTrustStore(this.agentDir).setMany([
				{ path: parent, decision: true },
				{ path: cwd, decision: null },
			])
			setProjectScopeTrusted(parent, true)
			affectedRoot = parent
		} else if (decision === "trust") {
			new ProjectTrustStore(this.agentDir).set(cwd, true)
			setProjectScopeTrusted(cwd, true)
		} else if (decision === "deny_persist") {
			new ProjectTrustStore(this.agentDir).set(cwd, false)
			setProjectScopeTrusted(cwd, false)
		} else {
			// "trust_session" / "deny": in-memory only, nothing persisted. Scope
			// caveat: the gate pin is keyed by cwd in the process-wide map
			// (src/project-scope-trust.ts), not by session — so a second session
			// on the SAME cwd shares the decision, and a new session at that cwd
			// re-pins fail-closed at start (createSessionSettings), stomping a
			// prior trust_session grant. Session-granular pins are a known v1
			// limitation; only different-cwd sessions are isolated.
			setProjectScopeTrusted(cwd, trusted)
		}

		// Session start pins a fail-closed decision on the session cwd when the
		// project is undecided — and the ancestor-walking lookup would find that
		// pin BEFORE the decision just recorded on affectedRoot, shadowing it
		// (the in-memory analogue of why pi's "Trust parent folder" clears the
		// cwd's store entry with `decision: null`). The sweep below re-mirrors
		// every live session's pin from the store so the walk resolves through
		// the new decision. Session-scoped decisions (trust_session/deny) live
		// only in this in-memory map — the store has no entry for them — so the
		// requester's own cwd is overridden with the in-memory decision instead
		// of a store lookup. Sessions AT affectedRoot are included: without
		// them a session pinned untrusted at the parent would keep shadowing a
		// trust_parent grant.
		this.refreshTrustAffectedSessions(
			new ProjectTrustStore(this.agentDir),
			affectedRoot,
			trusted,
			decision === "trust_session" || decision === "deny" ? { cwd, trusted } : undefined,
		)

		const update = buildProjectTrustUpdate(sessionId, cwd)
		return { trusted: update.trusted, blocked: [...update.blocked] }
	}

	/**
	 * `_kimchi.dev/get_path_trust` — sessionless resolved trust state for an
	 * arbitrary path (LLM-3628). Runs the store's nearest-wins ancestor walk,
	 * so an inherited ancestor grant reads as trusted with the ancestor as
	 * `decisionSource`; undecided paths report decided:false (fail-closed).
	 * Clients should prefer this over reading trust.json by hand — the store's
	 * canonicalized keys make hand-editing fragile (trailing slashes and
	 * /var-vs-/private/var paths silently never match).
	 */
	private handleGetPathTrust(params: Record<string, unknown>): Record<string, unknown> {
		const path = requireAbsolutePath(params.path)
		return pathTrustResponse(buildPathTrustInfo(new ProjectTrustStore(this.agentDir), path))
	}

	/**
	 * `_kimchi.dev/set_path_trust` — sessionless write for an arbitrary path
	 * (LLM-3628). Persists trust/deny through ProjectTrustStore (which
	 * canonicalizes the key — the supported write path for this file), then
	 * live-refreshes every session under the path: gate update, fail-closed
	 * pin clearing beneath on grant, watcher root re-derivation, refresher
	 * sweep, and a project_trust_update push per affected session. Any path is
	 * accepted, home and filesystem root included — a deliberate power-user
	 * capability; callers own the blast radius.
	 *
	 * Known v1 limitation: no "remove" — a written entry can be flipped but
	 * not forgotten (hand-editing trust.json is the only escape, and fragile).
	 */
	private handleSetPathTrust(params: Record<string, unknown>): Record<string, unknown> {
		const path = requireAbsolutePath(params.path)
		const decision = parsePathTrustDecision(params.decision)
		const trusted = decision === "trust"

		const store = new ProjectTrustStore(this.agentDir)
		store.set(path, trusted)
		setProjectScopeTrusted(path, trusted)

		// Re-resolve every live session under the written path FROM THE STORE.
		// A session pinned at start (from the store state then) can shadow the
		// new entry: its own pin is nearer in the ancestor walk than the path
		// just written, so a later revoke at the root would be invisible to it
		// — and a blind clear would equally break a deeper stored grant. Setting
		// each pin to the store's current nearest-wins resolution for that
		// session's cwd (or clearing it when undecided, so the walk falls
		// through to the written entry) mirrors store semantics exactly.
		this.refreshTrustAffectedSessions(store, path, trusted)

		return pathTrustResponse(buildPathTrustInfo(store, path))
	}

	/**
	 * Shared tail of every trust write (`set_project_trust`, `set_path_trust`):
	 * re-mirror the in-memory gate pins of every live session under `root`
	 * (inclusive) from `store`'s nearest-wins resolution, then notify and
	 * refresh those sessions.
	 *
	 * Pin mirroring is store-backed, not clear-on-grant: session start pins a
	 * fail-closed decision on the session cwd when the project is undecided,
	 * and that pin is NEARER in the ancestor walk than any decision later
	 * recorded on an ancestor — it would shadow a grant at or above the root
	 * (the in-memory analogue of why pi's "Trust parent folder" clears the
	 * cwd's store entry with `decision: null`). A blind clear on grant is
	 * equally wrong: a deeper stored grant must keep winning over a new
	 * ancestor revoke (the set_path_trust e2e caught exactly that stale-pin
	 * bug). Setting each pin to `store.getEntry(session.cwd)?.decision` — or
	 * clearing it when null, so the walk falls through to the new entry —
	 * makes the pins exactly mirror store inheritance. Sessions AT `root`
	 * itself are included.
	 *
	 * `inMemoryOverride` covers session-scoped decisions (trust_session/deny):
	 * they exist only in this in-memory map, the store has no entry for them,
	 * so the session whose cwd matches is pinned to the in-memory decision
	 * instead of a store lookup.
	 *
	 * `commandsRefresher.request()` is load-bearing: a trust decision is not a
	 * filesystem event, so the watcher cannot fire on its own, and the
	 * palette must never advertise skills the gate will now refuse to load.
	 * The sweep's reloadSkillCommandsMap invalidates each session's cached
	 * system-prompt block after its loader reload, so the next prompt rebuild
	 * matches the new gate state. Notifications are pushed per affected
	 * session (grant AND revoke alike) — every connected client showing trust
	 * state needs the fresh push, not just the requester.
	 */
	private refreshTrustAffectedSessions(
		store: ProjectTrustStore,
		root: string,
		grant: boolean,
		inMemoryOverride?: { cwd: string; trusted: boolean },
	): void {
		for (const other of this.sessions.values()) {
			if (!isPathWithin(other.cwd, root)) continue
			if (inMemoryOverride && other.cwd === inMemoryOverride.cwd) {
				setProjectScopeTrusted(other.cwd, inMemoryOverride.trusted)
				continue
			}
			const entry = store.getEntry(other.cwd)
			if (entry === null) clearProjectScopeTrust(other.cwd)
			else setProjectScopeTrusted(other.cwd, entry.decision)
		}
		for (const [id, other] of this.sessions) {
			if (!isPathWithin(other.cwd, root)) continue
			notifyProjectTrustUpdate(this.conn, buildProjectTrustUpdate(id, other.cwd))
		}
		if (grant) {
			// The watcher's root set must be re-derived on grant: while
			// untrusted, the project skills dir was never added to the watch set,
			// so without refresh() post-grant edits to project skills would never
			// re-advertise palettes. (Roots only grow; revoke keeps watching —
			// see skill-watcher's roots-never-removed note.)
			this.skillWatcher.refresh()
		}
		this.commandsRefresher.request()
	}

	private emitUsageUpdate(session: AgentSession, lifetime: TurnUsage): void {
		const ctx = session.getContextUsage()
		// Per the issue doc: skip when getContextUsage() returns undefined or
		// tokens is null (e.g. right after compaction). ACP requires both `used`
		// and `size`, so there is no null-safe emission.
		if (!ctx || ctx.tokens === null) return
		// Piggyback the turn's cumulative lifetime token totals on the
		// notification via _meta — usage_update's used/size only describe the
		// context window, so long-running remote clients would otherwise see no
		// token consumption until the PromptResponse resolves. Cumulative (not
		// per-update) totals keep client-side delta computation idempotent across
		// session/load replays.
		const usageMeta =
			lifetime.messages > 0
				? {
						input: lifetime.input,
						output: lifetime.output,
						cacheRead: lifetime.cacheRead,
						cacheWrite: lifetime.cacheWrite,
					}
				: undefined

		this.send({
			sessionId: session.sessionId,
			...(usageMeta ? { _meta: { [ACP_LIFETIME_USAGE_META_KEY]: usageMeta } } : {}),
			update: {
				sessionUpdate: "usage_update",
				used: ctx.tokens,
				size: ctx.contextWindow,
			},
		})
	}

	// Post-compaction context refresh: on a successful compaction the client's
	// gauge is stale (getContextUsage().tokens stays null until the next LLM
	// response after the boundary) and the turn-boundary path above cannot
	// cover out-of-turn compaction. The compaction_end event carries pi's own
	// post-compaction estimate, so emit straight from it — bare, no _meta.
	// Success ⇔ result present (aborts/failures carry none); cancelled and
	// failed compactions emit nothing. Full contract: docs/acp-compaction.md.
	private emitPostCompactionUsage(
		sessionId: string,
		session: AgentSession,
		event: Extract<AgentSessionEvent, { type: "compaction_end" }>,
	): void {
		const result = event.result
		if (event.aborted || !result) return
		// Prefer the event's estimate; if absent, recompute the same fold over
		// session.messages (the exact list pi measured). The fold always yields
		// a number, so success always emits; estimateMessagesTokens itself is
		// not importable (pi's exports map) — re-verify parity on pi upgrades.
		const used =
			typeof result.estimatedTokensAfter === "number"
				? result.estimatedTokensAfter
				: session.messages.reduce((n, m) => n + estimateTokens(m), 0)
		const contextWindow = session.getContextUsage()?.contextWindow
		if (!contextWindow) {
			// Unreachable for a succeeded compaction (pi requires a model) — log
			// anyway so a future pi change can't strand the gauge silently.
			console.warn(`[acp-usage] skipping post-compaction usage_update for ${sessionId}: context window unknown`)
			return
		}
		this.send({
			sessionId,
			update: {
				sessionUpdate: "usage_update",
				used,
				size: contextWindow,
			},
		})
	}

	/**
	 * Session lookup for the ext-method gating that steering, feedback and
	 * compact share: the session plus whether a run is truly active. A
	 * cancelled turn stays defined until the prompt settles, but cancel() has
	 * already resolved its outcome — it is not "no turn in progress". An
	 * UNSOLICITED run (no prompt owns it — e.g. a completion-notification
	 * wake) also counts as active: steering must inject into it rather than
	 * telling the client to send a prompt that pi would reject mid-run.
	 */
	private getSessionTurnTarget(sessionId: string): SessionTurnTarget | undefined {
		const entry = this.sessions.get(sessionId)
		if (!entry) return undefined
		const turnActive = (entry.turn !== undefined && !entry.turn.cancelled) || entry.unsolicitedTurn !== undefined
		return {
			session: entry.session,
			turnActive,
			skillCommands: entry.skillCommands,
			// Rejects a stale credential snapshot before any model work: a mutation
			// completed after the session was stamped (e.g. a failed post-logout
			// refresh) must never compact with pre-logout runtime auth.
			assertCredentialsFresh: () => {
				if (entry.credentialEpoch !== this.credentialEpoch) throw sessionCredentialEpochStaleError()
			},
			onSteerRewritten: (original, rewritten) => entry.steerEchoRewrites.push({ original, rewritten }),
		}
	}

	/**
	 * Finalize a held plan-review turn, mirroring the outcome rules of the
	 * normal prompt-resolution path: client cancel → "cancelled", terminal
	 * assistant error → JSON-RPC failure (never a silent end_turn), otherwise
	 * a clean end_turn. Invoked from agent_settled (execution drained) and the
	 * plan-review-closed notification (rework / menu dismissal).
	 */
	private finalizeHeldPlanReviewTurn(entry: SessionRecord, turn: TurnContext): void {
		if (turn.cancelled) {
			this.finalizeTurn(entry, "cancelled")
		} else if (turn.lastAssistantError) {
			this.failTurn(entry, toTurnError(turn.lastAssistantError))
		} else {
			this.finalizeTurn(entry, turn.refused ? "refusal" : "end_turn")
		}
	}

	/**
	 * Emit collected turn artifacts as `resource_link` agent_message_chunks —
	 * one chunk per artifact, each carrying
	 * `_meta["kimchi.dev"].type = "artifact"` so clients can tell these open-
	 * file links apart from links the model merely references in text. Live
	 * (finalizeTurn) and replay both route through here so the two paths
	 * can't drift.
	 *
	 * Emission is TURN-scoped (Claude-style trailing artifacts), attached to
	 * the turn's LAST agent_message block id — never a fresh `km.N`: a fresh
	 * id has no persisted counterpart, so replay could not reproduce the
	 * artifacts. A turn with no emitted text block at all (tool-call-only,
	 * thinking-only) has nothing reproducible to attach to, so its artifacts
	 * are dropped.
	 *
	 * The block's emitted model attribution is merged into each chunk's
	 * `_meta`: the client's rule is last-wins on the whole `_meta` blob per
	 * messageId (docs/acp-model-attribution.md), so an artifacts-only payload
	 * would WIPE the attribution that block id just carried (including a
	 * correction emitted moments earlier).
	 */
	private finalizeTurn(entry: SessionRecord, stopReason: PromptResponse["stopReason"]): void {
		const turn = entry.turn
		if (!turn) return
		// This is the original prompt's full run boundary, including tool calls,
		// retries, cancellation, and held plan-review continuations.
		releasePreparedOAuthCredential(loginAuthPath(this.agentDir), entry.session.modelRuntime)
		releaseTurnArtifactSnapshots(turn)
		entry.turn = undefined
		// Non-end_turn terminal outcomes (cancelled, refusal, …) never produce a
		// rated settled response — clear the rating window armed at settle time.
		// An end_turn settle keeps it: that is exactly when ratings are valid.
		if (stopReason !== "end_turn") {
			clearRatingWindow(entry.session.sessionId)
		}
		try {
			// Turn-generated artifacts flush here, before the PromptResponse
			// resolves. A turn with no text block drops its artifacts (no fresh
			// id for replay to reproduce). Must stay inside the try so a sync
			// throw can never prevent turn resolution.
			for (const update of turn.artifactBuffer.flush(entry.emittedModelMeta)) {
				this.send({ sessionId: entry.session.sessionId, update })
			}
			this.emitUsageUpdate(entry.session, turn.usage)
		} finally {
			const response: PromptResponse = { stopReason }
			// usage is v1/experimental-only on PromptResponse (v2 drops it in favor
			// of usage_update session events) and is omitted when the turn produced
			// no usage data (e.g. cancelled before the first assistant message).
			// totalTokens is emitted because the pinned ACP SDK's experimental Usage
			// type marks it required, even though the ticket's v1 field table drops it.
			if (turn.usage.messages > 0) {
				const u = turn.usage
				response.usage = {
					inputTokens: u.input,
					outputTokens: u.output,
					cachedReadTokens: u.cacheRead,
					cachedWriteTokens: u.cacheWrite,
					...(u.sawReasoning ? { thoughtTokens: u.reasoning } : {}),
					totalTokens: u.total,
				}
			}
			turn.resolve(response)
		}
	}

	/**
	 * Convert pi's plain "No API key" prompt rejection into ACP authRequired
	 * (-32000) so clients route to their login UI instead of an opaque generic
	 * error (-32603). Detection consults the registry's credential state rather
	 * than the error message — messages are copy, not contract — so failures on
	 * models whose provider HAS configured auth (network errors, rate limits,
	 * provider outages) propagate unchanged.
	 */
	private toAuthRequiredIfUnauthenticated(session: AgentSession, err: unknown): unknown {
		if (err instanceof RequestError) return err
		const model = session.model
		if (!model) return err
		if (getSessionModelRegistry(session).hasConfiguredAuth(model)) return err
		return modelAuthRequiredError(model)
	}

	private failTurn(entry: SessionRecord, err: unknown): void {
		const turn = entry.turn
		if (!turn) return
		releasePreparedOAuthCredential(loginAuthPath(this.agentDir), entry.session.modelRuntime)
		// A terminally errored run is not a settled response — the armed rating
		// window (agent_settled fires before prompt() resolves) must not survive
		// into a rate call for an error the client saw as a JSON-RPC failure.
		clearRatingWindow(entry.session.sessionId)
		releaseTurnArtifactSnapshots(turn)
		entry.turn = undefined
		turn.reject(err)
	}
}

/**
 * Builds a SessionConfigOption for the permissions mode setting.
 * Exposes the four permission modes (default, plan, auto, yolo) as a select
 * option that ACP clients can read and modify.
 * Exported for testing.
 */
export function buildPermissionsConfigOption(currentMode: PermissionMode): SessionConfigOption {
	// Org policy: only allowed modes are advertised, and the description tracks
	// the advertised set so clients show what can actually be selected. Without
	// a restricting policy the original (non-derived) description is kept.
	const allowed = PERMISSION_MODES_WITH_META.filter(({ mode }) => isModeAllowed(mode))
	return {
		id: "permissions-mode",
		name: "Permissions Mode",
		type: "select",
		category: "mode",

		description: hasOrgPolicyRestrictions()
			? `Control tool execution permissions. Allowed modes: ${allowed.map(({ mode }) => mode).join(", ")}`
			: "Control tool execution permissions: default (prompt for writes), plan (read-only), auto (classifier-gated), yolo (auto-approve; deny rules enforced unless --dangerously-skip-permissions)",
		currentValue: currentMode,
		options: allowed.map(({ mode, label, description }) => ({
			name: label,
			value: mode,
			description,
		})),
	}
}

/**
 * Builds a SessionConfigOption for the model setting.
 * Exported for testing.
 */
type AgentSessionModelConfig = Pick<AgentSession, "model" | "modelRuntime" | "sessionId" | "sessionManager"> & {
	modelRegistry?: ModelRegistry
}

function getSessionModelRegistry(
	session: Pick<AgentSession, "modelRuntime"> & { modelRegistry?: ModelRegistry },
): ModelRegistry {
	return session.modelRegistry ?? new ModelRegistry(session.modelRuntime)
}

/**
 * A routed virtual model's select option.
 *
 * Routed virtual models (`auto`, `auto-beta`) are the rows that are not plain
 * names: they carry a description, and once the backend has picked a concrete
 * model for this session the name becomes `Auto (glm-5.3)` — mirroring the
 * status bar, so a client showing only the selected model still says what the
 * virtual model resolved to. The base name comes from the catalog descriptor
 * (backend display name); the description is the harness's one-liner for what
 * a routed virtual model does.
 */
function autoModelOption(model: Model<Api>, sessionId: string): SessionConfigSelectOption {
	// The backend may ship the description inside the display name; ACP has a
	// dedicated description field, so the pair is split apart here.
	const { name: baseName, description: nameDescription } = splitModelDisplayName(model.name ?? model.id)
	const description = nameDescription ?? AUTO_MODEL_DESCRIPTION
	const state = getAutoRoutingState(sessionId)
	if (state.status === "resolved" && isRoutedModel(model, sessionId)) {
		return {
			value: refFromModel(model),
			name: `${baseName} (${state.model.id})`,
			description,
		}
	}
	return { value: refFromModel(model), name: baseName, description }
}

export function buildModelConfigOption(
	session: AgentSessionModelConfig,
	modelThinking?: ModelThinkingMetadataContext,
): SessionConfigOption {
	const modelRegistry = getSessionModelRegistry(session)
	// Registry descriptions join ACP rows only for the negotiated Thinking level view.
	// Legacy rows keep their previous marker-only presentation byte-for-byte.
	const deprecationMarkers = collectDeprecationMarkers(join(loadKimchiConfig().agentConfigDir, "models.json"))
	const options: SessionConfigSelectOption[] = modelRegistry.getAvailable().map((m) => {
		let option: SessionConfigSelectOption
		if (isAutoRoutedModel(m)) {
			option = autoModelOption(m, session.sessionId)
		} else {
			const modelId = refFromModel(m)
			const marker = deprecationMarkers.get(m.id)
			const configured = modelThinking ? configuredModelDescription(m) : undefined
			const description = modelThinking
				? (getModelDescription(modelId) ?? ([marker, configured].filter(Boolean).join(" ") || undefined))
				: marker
			option = { value: modelId, name: m.name, ...(description ? { description } : {}) }
		}
		return modelThinking ? { ...option, _meta: buildModelThinkingMeta(m, modelThinking) } : option
	})
	options.sort((a, b) => a.value.localeCompare(b.value))
	// biome-ignore lint/style/noNonNullAssertion: we assert model availability before session is created/loaded via assertSessionHasModel.
	const currentValue = refFromModel(session.model!)
	return {
		id: "model",
		name: "Model",
		type: "select",
		category: "model",
		description: "Select the active AI model.",
		currentValue,
		options,
	}
}

/**
 * Builds the SessionConfigOption for the session's thinking level — the
 * control ACP clients render as their Reasoning Effort picker (JetBrains Air
 * binds its native thinkingLevel control to the `reasoning_effort` configId).
 * Selectable values match the TUI's /thinking selector (thinking-selection.ts);
 * a model with nothing selectable gets NO option rather than a dead one-value
 * selector — clients hide what they are not given. currentValue is rank-clamped
 * into the selection so the advertised value is always one of options.
 */
export type AgentSessionThinkingConfig = Pick<AgentSession, "model" | "thinkingLevel">

export function buildThinkingConfigOption(
	session: AgentSessionThinkingConfig,
	category: "model_config" | "thought_level" = "thought_level",
): SessionConfigOption | null {
	if (!session.model) return null
	// thinkingSelection describes a concrete model's reasoning levels, not
	// routing identity. A routed alias can have selectable levels while its
	// concrete model varies per request, so model_config must not offer an
	// alias-owned Thinking level editor. This is a negotiated ACP gate, not a change
	// to shared selection or legacy clients' existing Auto behavior.
	if (category === "model_config" && modelVirtualIdentity(session.model)) return null
	const selection = thinkingSelection(session.model)
	if (selection.mode !== "levels" || selection.selectable.length === 0) return null
	return {
		id: "reasoning_effort",
		name: "Reasoning Effort",
		type: "select",
		category,
		description: "How much the model reasons before answering. Available levels depend on the selected model.",
		currentValue: clampToSelection(session.thinkingLevel, selection),
		options: selection.selectable.map((level) => ({
			value: level,
			name: thinkingLevelName(level),
			description: thinkingLevelDescription(level),
		})),
	}
}

/**
 * The routed virtual rows' composite name within a built option list, or
 * undefined when the catalog has none. The `model` option's `name` is the
 * static section title ("Model") and never changes, so the virtual rows are
 * what we track to decide whether a re-publish is worth sending — any of them
 * resolving a pick (e.g. `Auto` → `Auto (glm-5.3)`) changes the composite.
 */
function autoOptionName(configOptions: SessionConfigOption[]): string | undefined {
	const modelOption = configOptions.find((opt) => opt.id === "model")
	if (modelOption?.type !== "select") return undefined
	const autoNames = (modelOption.options as SessionConfigSelectOption[])
		.filter((opt) => opt.value.startsWith(`${AUTO_MODEL_PROVIDER}/auto`))
		.map((opt) => opt.name)
		.sort()
	return autoNames.length > 0 ? autoNames.join(" · ") : undefined
}

function buildConfigOptions(
	record: SessionRecord,
	defaultMode: PermissionMode,
	includeModelThinking: boolean,
): SessionConfigOption[] {
	const { session } = record
	const mode = getPermissionMode(session.sessionId)?.mode ?? defaultMode
	const modelThinking = includeModelThinking
		? {
				thinkingLevelDefaults: readModelThinkingLevelDefaults(),
				thinkingLevelByModel: record.thinkingLevelByModel,
				currentModel: session.model,
				currentThinkingLevel: session.thinkingLevel,
				settingsManager: session.settingsManager,
			}
		: undefined
	const options = [buildPermissionsConfigOption(mode), buildModelConfigOption(session, modelThinking)]
	const thinking = buildThinkingConfigOption(session, includeModelThinking ? "model_config" : "thought_level")
	if (thinking) options.push(thinking)
	return options
}

// Checks model PRESENCE only — pi resolves a non-null model object even on
// keyless machines, and this check is shared by newSession and loadSession.
// The credential gate for session-create lives in assertSessionModelHasAuth
// (newSession-only); do NOT fold it in here: loadSession re-loads existing
// on-disk sessions, and gating re-load on credentials would retroactively
// break sessions after a logout — their first prompt still surfaces -32000
// via toAuthRequiredIfUnauthenticated.
export function assertSessionHasModel(session: Pick<AgentSession, "model">): void {
	if (!session.model) {
		throw RequestError.authRequired(
			undefined,
			"No model available for ACP session. Configure an API key or models.json first.",
		)
	}
}

/**
 * Surviving terminal failure (stopReason "error" after pi's retries) →
 * JSON-RPC error instead of a silent end_turn: 401-class → authRequired
 * (-32000, login pane), else internalError with the provider's message.
 * Detection keys off error text via isAuthRejectedMessage
 * (credential-staleness.ts) — the key exists by construction (the presence
 * gate passed it), so only text separates dead from missing.
 */
function toTurnError(terminal: { stopReason: "error"; errorMessage?: string }): Error {
	const detail = terminal.errorMessage ?? "the provider returned an error"
	if (isAuthRejectedMessage(terminal.errorMessage)) {
		return RequestError.authRequired(
			{ kind: "auth" },
			`${detail}: auth required. Call session/authenticate to log in again, then retry.`,
		)
	}
	// Structured reason data so clients branch on fields, not message text.
	// JSON-RPC transports carry the data payload untouched; clients that ignore
	// it lose nothing (message keeps the raw provider text).
	// CAVEAT for clients discovering this wire shape: classification is
	// heuristic — classifyLLMGatewayError matches known English provider
	// phrasings, so a novel/garbled provider error yields no `data` at all
	// (bare -32603 with the raw text). A present `kind` is contract; an ABSENT
	// one means "unknown", never "no error of that kind". Clients must keep a
	// message-text fallback path for that case.
	const classification = classifyLLMGatewayError(detail)
	const retryAtMs = classification?.reason === "rate_limit" ? parseRateLimitRetryAt(detail) : undefined
	// Keys appear only when they carry a value, so the wire shape of `data`
	// stays predictable per kind (clients see no key, never `undefined`/`null`).
	const data = classification
		? {
				kind: classification.reason,
				...(classification.httpStatusCode !== undefined ? { httpStatusCode: classification.httpStatusCode } : {}),
				...(typeof retryAtMs === "number" && !Number.isNaN(retryAtMs) ? { retryAtMs } : {}),
			}
		: undefined
	return RequestError.internalError(data, detail)
}

const AUTH_REQUIRED_HINT = "Call session/authenticate to log in, then retry."

function modelAuthRequiredError(model: Model<Api>): RequestError {
	// Pi's placeholder on keyless machines reads as "unknown/unknown" — omit it.
	const ref = refFromModel(model)
	const detail =
		ref === "unknown/unknown" ? "no credentials configured for the selected model" : `model ${ref} is not available`
	return RequestError.authRequired(undefined, `${detail}: auth required. ${AUTH_REQUIRED_HINT}`)
}

/** A credential mutation completed after the requesting session/request captured its
 * credential epoch: the runtime's auth snapshot is pre-mutation and must never be used,
 * so the request rejects through the auth-required path (-32000) and the client
 * re-authenticates / retries. */
function sessionCredentialEpochStaleError(): RequestError {
	return RequestError.authRequired({ kind: "auth" }, `credentials changed: auth required. ${AUTH_REQUIRED_HINT}`)
}

// Keyless machines must surface here, not at prompt time: pi resolves a
// placeholder model without credentials, so assertSessionHasModel can't
// catch it. Earliest authRequired trigger — before any session exists.
// newSession only; loadSession, prompt, model-set have their own paths.
export function assertSessionModelHasAuth(
	session: Pick<AgentSession, "model" | "modelRuntime"> & { modelRegistry?: ModelRegistry },
): void {
	const model = session.model
	if (!model) return
	if (getSessionModelRegistry(session).hasConfiguredAuth(model)) return
	throw modelAuthRequiredError(model)
}

export function initializeHeadlessTheme(settingsManager: Pick<SettingsManager, "getTheme">): void {
	initTheme(settingsManager.getTheme(), false)
}

function registerPermissionFlagController(
	session: AgentSession,
	initialMode: PermissionModeState,
	send: (params: SessionNotification) => void,
	buildOptions: () => SessionConfigOption[],
): SessionPermissionFlagController {
	const permissionFlagController = createSessionPermissionFlagController({
		mode: initialMode,
	})
	// Register with permissions extension so tool gating uses session-scoped mode
	registerSessionPermissionFlagController(session.sessionId, permissionFlagController)
	permissionFlagController.subscribe(({ mode }) => {
		if (mode === undefined) return
		send({
			sessionId: session.sessionId,
			update: {
				sessionUpdate: "config_option_update",
				configOptions: buildOptions(),
			},
		})
	})
	return permissionFlagController
}

const TITLE_MAX = 80

// Title falls back to the truncated first user message when the session has no
// user-defined name. ACP clients render this in the thread-picker UI; we do
// NOT trigger a fresh prompt-summary on listSessions because that would mean
// an LLM call per session and break the 500ms NFR.
export function toAcpSessionInfo(info: PiSessionInfo): AcpSessionInfo {
	// Use truthiness rather than `??` so an empty `name` (migration artifact or
	// hand-edited session-info entry) still falls through to firstMessage —
	// `??` only short-circuits on null/undefined and would otherwise leave the
	// title as the empty string and end up null below.
	const fallback = info.firstMessage ? truncate(info.firstMessage, TITLE_MAX) : ""
	const title = info.name && info.name.length > 0 ? info.name : fallback
	return {
		sessionId: info.id,
		cwd: info.cwd,
		title: title.length > 0 ? title : null,
		updatedAt: info.modified.toISOString(),
	}
}

function defaultSessionLister(options: RunAcpOptions): AcpSessionLister {
	return async (params: ListSessionsRequest) => {
		// Build the set of roots to enumerate: cwd (when present) plus any
		// non-empty additionalDirectories. Dedupe to avoid double-listing when
		// a client sends cwd as one of the additional roots.
		// Compat: SDK 1.9.0 removed `additionalDirectories` from
		// ListSessionsRequest (zod strips it before typed dispatch, so in
		// practice old clients degrade gracefully to cwd-only listing). The
		// cast keeps the merge for paths that still hand us the field.
		const legacyAdditionalDirs = (params as ListSessionsRequest & { additionalDirectories?: string[] })
			.additionalDirectories
		const roots: string[] = []
		if (params.cwd) roots.push(params.cwd)
		for (const dir of legacyAdditionalDirs ?? []) {
			if (!roots.includes(dir)) roots.push(dir)
		}
		if (roots.length === 0) {
			// listAll has no agentDir slot in pi today, so a non-default agentDir
			// won't be honored for the unscoped path. Acceptable v1 limitation:
			// Zed's thread-import always supplies a cwd.
			return SessionManager.listAll()
		}
		const lists = await Promise.all(
			roots.map((root) => SessionManager.list(root, join(options.agentDir, "sessions", encodeCwdDir(root)))),
		)
		return lists.flat()
	}
}

/**
 * Shared session-setup: create settings manager, apply theme + HTTP idle
 * timeout, and load resources. Both the session loader and factory
 * diverge only in how they obtain a SessionManager.
 */
async function createSessionSettings(
	cwd: string,
	options: RunAcpOptions,
	params: SessionMcpOAuthOptions & AcpSetupRequest & { mcpServers?: ReadonlyArray<McpServer> },
	onSubagentSessionCreated?: (event: SubagentSessionCreatedEvent) => void,
	onSubagentSessionFailed?: (event: SubagentSessionFailedEvent) => void,
) {
	// Construct untrusted first: pi's SettingsManager.create defaults
	// projectTrusted to TRUE, which would let an untrusted repo's
	// .pi/settings.json influence HTTP behavior (e.g. disable the idle
	// timeout) — and the defaultProjectTrust read below must be global-scope
	// only so a project cannot grant itself trust. Trust is then resolved the
	// way pi's own no-UI path does and applied in-memory.
	const settingsManager = SettingsManager.create(cwd, options.agentDir, { projectTrusted: false })
	const projectTrusted = resolveHeadlessProjectTrust(cwd, options.agentDir, settingsManager.getDefaultProjectTrust())
	settingsManager.setProjectTrusted(projectTrusted)
	// Sync the same decision onto the kimchi project-scope gate so this
	// session's reads of project-local .kimchi/ and .claude/ resources
	// (config, permissions, hooks, skills) honor it. Keyed by cwd so concurrent
	// ACP sessions in one process stay isolated.
	setProjectScopeTrusted(cwd, projectTrusted)
	initializeHeadlessTheme(settingsManager)
	// Getter form: re-read on every request so mid-session settings edits
	// apply live. The override slot is process-global — with several ACP
	// sessions in one process, the last-configured session's value governs
	// all of them (see setStreamIdleTimeoutOverride).
	configureHttpIdleTimeout(() => settingsManager.getHttpIdleTimeoutMs())
	// Convert the SDK's unstable McpServer union to the MCP adapter's configuration shape.
	const callerServers = convertAcpMcpServers(params.mcpServers ?? [])
	// Only negotiated ACP clients keep the OAuth watcher inside the originating
	// tool/model run. Every other client retains the ordinary follow-up run.
	const mcpExtension = options.mcpExtensionFactory?.({
		cwd,
		callerServers,
		holdOAuthTurn: params.holdOAuthTurn,
	})
	// The main loader carries the LIVE extension set (inline factories + MCP
	// adapter) and is only reloaded on intentional full session reloads. The
	// ACP adapter in front of it serves skills from per-session discovery
	// snapshots that skill refreshes recompute without extension reloads, and
	// computes the append prompt per call so a committed skills snapshot is
	// reflected on the next prompt rebuild (see session-resource-loader.ts).
	const { prompt, resources } = readAcpSessionSetup(params)
	const noContextFiles = options.noContextFiles || resources.noContextFiles
	const skillOptions = {
		noSkills: options.noSkills || resources.noSkills,
		additionalSkillPaths: [
			...(options.explicitSkillPaths ?? []),
			...(options.additionalSkillPaths ?? []),
			...(resources.additionalSkillPaths ?? []),
		],
	}
	const mainLoader = new DefaultResourceLoader({
		cwd,
		agentDir: options.agentDir,
		settingsManager,
		systemPrompt: options.systemPrompt,
		noContextFiles,
		...skillOptions,
		extensionFactories: [
			...(typeof options.extensionFactories === "function"
				? options.extensionFactories({ noSkills: skillOptions.noSkills, noContextFiles })
				: options.extensionFactories),
			...(mcpExtension ? [mcpExtension] : []),
			...(onSubagentSessionCreated
				? [subagentSessionCreatedExtension(onSubagentSessionCreated, onSubagentSessionFailed)]
				: []),
		],
	})
	const resourceLoader = new AcpSessionResourceLoader({
		nativePrompt: prompt,
		mainLoader,
		cwd,
		agentDir: options.agentDir,
		settingsManager,
		skillOptions,
		baseAppend: () => resolveAcpAppendSystemPrompt(params, options) ?? [],
	})
	await resourceLoader.reload()
	return { settingsManager, resourceLoader }
}

function emptySessionInitialOptions(
	sessionManager: SessionManager,
	modelRegistry: ModelRegistry,
): { model?: Model<Api>; thinkingLevel?: ModelThinkingLevel } {
	const branch = sessionManager.getBranch()
	if (branch.some((entry) => entry.type === "message")) return {}

	const modelChange = branch.findLast((entry) => entry.type === "model_change")
	const model = modelChange
		? findModelByRef(modelRegistry, `${modelChange.provider}/${modelChange.modelId}`)
		: undefined
	const thinkingChange = branch.findLast((entry) => entry.type === "thinking_level_change")
	if (!thinkingChange) return { model }

	const selection = thinkingSelection(model)
	const requestedLevel = parseModelThinkingLevel(thinkingChange.thinkingLevel)
	if (selection.mode !== "levels" || !requestedLevel) return { model }
	const level = clampToSelection(requestedLevel, selection)
	return { model, thinkingLevel: parseModelThinkingLevel(level) }
}

/** Exported for tests: the production session loader used by {@link KimchiAcpAgent}. */
export function defaultSessionLoader(
	options: RunAcpOptions,
	onSubagentSessionCreated?: (event: SubagentSessionCreatedEvent) => void,
	onSubagentSessionFailed?: (event: SubagentSessionFailedEvent) => void,
): AcpSessionLoader {
	return async (params: SessionLoaderParams): Promise<AgentSession> => {
		const cwd = params.cwd
		// Mirror defaultSessionLister: encode cwd inline because pi doesn't
		// re-export getDefaultSessionDir from its package index. Threading
		// agentDir explicitly is load-bearing — pi reads PI_CODING_AGENT_DIR,
		// not KIMCHI_CODING_AGENT_DIR, so default lookups would miss kimchi
		// sessions stored under the kimchi agent dir.
		const sessionDir = join(options.agentDir, "sessions", encodeCwdDir(cwd))
		// One SSO-aware runtime for the whole load: pi's createAgentSession
		// otherwise builds a bare runtime and restoreModel/findInitialModel
		// fail hasConfiguredAuth on an SSO-only machine (see the helper).
		const modelRuntime = await createSsoAwareModelRuntime(options.agentDir)
		// pi writes session files as `<isoTimestamp>_<sessionId>.jsonl` (see
		// SessionManager.setSessionFile auto-generation). Looking up by bare
		// `<sessionId>.jsonl` would miss every real session — match the
		// timestamp-prefixed form (and accept the bare form too as a forward-
		// compat hedge if pi ever drops the prefix). Scan the cwd-scoped dir
		// directly rather than calling SessionManager.list, which would parse
		// every JSONL header just to find one file.
		let sessionPath: string | null
		try {
			sessionPath = resolveSessionPathById(sessionDir, params.sessionId)
		} catch (err) {
			// EACCES / EMFILE / etc. — surface the underlying readdir error so
			// Zed can show something more useful than "session not found", but
			// still as invalidParams so it doesn't trip Zed's "server shut down
			// unexpectedly" error path.
			const msg = err instanceof Error ? err.message : String(err)
			throw RequestError.invalidParams(undefined, `failed to read session directory: ${msg}`)
		}
		if (!sessionPath) {
			// Pi intentionally delays writing a new session until its first
			// assistant response. If the ACP process restarts before that, Zed
			// reloads a valid id with no file. Recreate the empty manager with the
			// same id; it remains lazy, so abandoned empty threads leave no files.
			let sessionManager: SessionManager
			try {
				sessionManager = SessionManager.create(cwd, sessionDir, { id: params.sessionId })
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err)
				throw RequestError.invalidParams(undefined, `invalid sessionId: ${msg}`)
			}
			const { settingsManager, resourceLoader } = await createSessionSettings(
				cwd,
				options,
				params,
				onSubagentSessionCreated,
				onSubagentSessionFailed,
			)
			const initialOptions = emptySessionInitialOptions(sessionManager, new ModelRegistry(modelRuntime))
			const { session } = await createAgentSession({
				cwd,
				agentDir: options.agentDir,
				settingsManager,
				resourceLoader,
				sessionManager,
				modelRuntime,
				...initialOptions,
			})
			bindSessionScopedOAuth(session, options.agentDir)
			return session
		}
		let header: Pick<SessionHeader, "id" | "cwd" | "parentSession"> | null
		try {
			header = readSessionHeader(sessionPath)
		} catch (err) {
			// Same invalidParams treatment as SessionManager.open below: the file
			// existed at resolve time but could not be read now (permissions,
			// post-readdir delete, etc.).
			const msg = err instanceof Error ? err.message : String(err)
			throw RequestError.invalidParams(undefined, `failed to read session header: ${msg}`)
		}
		if (!header) {
			throw RequestError.invalidParams(undefined, `session ${params.sessionId} has no valid session header`)
		}
		if (header.id !== params.sessionId) {
			throw RequestError.invalidParams(
				undefined,
				`session header id ${header.id} does not match requested sessionId ${params.sessionId}`,
			)
		}
		// Reject cwd mismatch before opening SessionManager. pi has no
		// close/dispose hook on SessionManager itself; peeking the header avoids
		// constructing a manager for a session this request is not allowed to
		// load.
		if (header.cwd !== cwd) {
			throw RequestError.invalidParams(undefined, `session cwd ${header.cwd} does not match requested cwd ${cwd}`)
		}
		if (header.parentSession && !hasAcpForkProvenance(sessionPath)) {
			throw RequestError.invalidParams(undefined, `subagent session ${params.sessionId} is read-only`)
		}
		let sessionManager: SessionManager
		try {
			// Open WITHOUT cwdOverride so the on-disk header cwd is preserved —
			// pi's open is `cwd = cwdOverride ?? header.cwd ?? process.cwd()`
			// (no comparison), so passing params.cwd upfront would silently

			// re-root a session created elsewhere. We compare below instead.
			sessionManager = SessionManager.open(sessionPath, sessionDir)
		} catch (err) {
			// loadEntriesFromFile silently skips malformed lines, but I/O
			// errors (permissions, post-readdir delete) and migration
			// failures still propagate. Surface as invalidParams with a
			// one-line message instead of crashing the connection (which
			// triggers Zed's "server shut down unexpectedly" toast).
			const msg = err instanceof Error ? err.message : String(err)
			throw RequestError.invalidParams(undefined, `failed to open session: ${msg}`)
		}
		const { settingsManager, resourceLoader } = await createSessionSettings(
			cwd,
			options,
			params,
			onSubagentSessionCreated,
			onSubagentSessionFailed,
		)
		const initialOptions = emptySessionInitialOptions(sessionManager, new ModelRegistry(modelRuntime))
		const { session } = await createAgentSession({
			cwd,
			agentDir: options.agentDir,
			settingsManager,
			resourceLoader,
			sessionManager,
			modelRuntime,
			...initialOptions,
		})
		bindSessionScopedOAuth(session, options.agentDir)
		return session
	}
}

/**
 * Build the model runtime ACP sessions resolve their initial model from.
 *
 * Pi's `createAgentSession` otherwise creates a bare runtime internally and
 * picks the model before the login extension's OAuth registration lands on
 * it: pi's `checkProviderAuth` activates an OAuth credential only when the
 * composed provider declares `auth.oauth` (see
 * extensions/login/flow.ts `installKimchiOAuth`), so an SSO-only machine
 * (LLM-4134) would resolve the `unknown/unknown` placeholder and trip the
 * newSession credential gate — an API key works because models.json declares
 * the api-key auth without any extension.
 */
async function createSsoAwareModelRuntime(agentDir: string) {
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	})
	installKimchiOAuth(modelRuntime, loginAuthPath(agentDir))
	return modelRuntime
}

/**
 * Bind request-time callbacks to the same runtime identity as prompt preflight.
 * The initial runtime install happens before createAgentSession loads the login
 * extension's registrations, so bind again after construction completes.
 */
function bindSessionScopedOAuth(session: AgentSession, agentDir: string): void {
	installKimchiOAuth(session.modelRuntime, loginAuthPath(agentDir), session.modelRuntime)
}

/** Open a recovered child for parent-owned history projection. Unlike a
 * direct child load request this never binds extensions or registers a live
 * ACP session. The caller supplies only a locally persisted association. */
export function defaultSubagentReplayLoader(options: RunAcpOptions): AcpSubagentReplayLoader {
	return async (association: RecoveredSubagent): Promise<AcpSubagentReplayResult> => {
		const header = readSessionHeader(association.sessionFile)
		if (!header || header.id !== association.sessionId || !header.parentSession) {
			throw RequestError.invalidParams(undefined, `invalid recovered subagent session ${association.sessionId}`)
		}
		const cwd = header.cwd
		const modelRuntime = await createSsoAwareModelRuntime(options.agentDir)
		const { settingsManager, resourceLoader } = await createSessionSettings(cwd, options, { mcpServers: [] })
		const sessionManager = SessionManager.open(association.sessionFile)
		const { session, modelFallbackMessage } = await createAgentSession({
			cwd,
			agentDir: options.agentDir,
			settingsManager,
			resourceLoader,
			sessionManager,
			modelRuntime,
		})
		bindSessionScopedOAuth(session, options.agentDir)
		return { session, modelFallbackMessage }
	}
}

/** Exported for tests: the production session factory used by {@link KimchiAcpAgent}. */
export function defaultSessionFactory(
	options: RunAcpOptions,
	onSubagentSessionCreated?: (event: SubagentSessionCreatedEvent) => void,
	onSubagentSessionFailed?: (event: SubagentSessionFailedEvent) => void,
): AcpSessionFactory {
	return async (params: SessionFactoryParams): Promise<AgentSession> => {
		const cwd = params.cwd ?? process.cwd()
		const { settingsManager, resourceLoader } = await createSessionSettings(
			cwd,
			options,
			params,
			onSubagentSessionCreated,
			onSubagentSessionFailed,
		)
		const modelRuntime = await createSsoAwareModelRuntime(options.agentDir)
		const { session } = await createAgentSession({
			cwd,
			agentDir: options.agentDir,
			settingsManager,
			resourceLoader,
			modelRuntime,
		})
		bindSessionScopedOAuth(session, options.agentDir)
		return session
	}
}

export { stripAnsi } from "./transcript-replay.js"

/**
 * Extracts the main content string being streamed for common tool calls
 * (write.content, edit.newText, bash.command). Returns undefined if no
 * content field is recognized yet (model hasn't streamed that key).
 */
function extractStreamContent(args: unknown): string | undefined {
	const a = (args ?? {}) as Record<string, unknown>
	return asString(a.content) ?? asString(a.newText) ?? asString(a.command)
}

// ACP v1 Diff = { path, newText, oldText? }. The v1 adapter maps one
// FileChange to one ToolCallContent with type "diff": add carries
// oldText: null, modify carries both texts, delete omits newText (no tool
// produces deletes today; the branch exists so the adapter is total over
// FileChange and the v2 migration stays a pure adapter swap).
export function fileChangeToDiffContent(change: FileChange): ToolCallContent {
	switch (change.operation) {
		case "add":
			return { type: "diff", path: change.path, newText: change.newText ?? "", oldText: null }
		case "modify":
			return { type: "diff", path: change.path, newText: change.newText ?? "", oldText: change.oldText ?? null }
		case "delete":
			// The SDK's v1 Diff type marks newText required, but the protocol
			// treats it as absent for deletions (oldText is the "None for new
			// files" mirror). Cast keeps the wire shape per the v1 mapping.
			return { type: "diff", path: change.path, oldText: change.oldText ?? null } as ToolCallContent
	}
}

// Reads the pre-write content for a `write` tool call. Returns null when the
// file doesn't exist yet (new-file add). Other read errors are logged — the
// diff still omits oldText rather than breaking the tool_call_update, but a
// swallowed EACCES/ETOOLARGE would otherwise be indistinguishable from
// "file did not exist".
function readPreWriteContent(toolPath: string, cwd: string): string | null {
	try {
		return readFileSync(resolveToolPath(toolPath, cwd), "utf-8")
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			process.stderr.write(`acp per-turn-diff: pre-write read failed for ${toolPath}: ${String(err)}\n`)
		}
		return null
	}
}

// Derives pending file-change entries from a tool's arguments. Only the
// mutation tools (edit, write) produce changes; everything else returns []
// so read-only tools never attach diffs.
function collectFileChanges(
	toolName: string,
	args: unknown,
	cwd: string,
	turn: { preWriteContents: Map<string, string | null> },
	toolCallId: string,
): PendingFileChange[] {
	const a = (args ?? {}) as Record<string, unknown>
	const path = typeof a.path === "string" ? a.path : undefined
	if (toolName === "edit") {
		if (!path) return []
		// pi's edit tool accepts the multi-edit shape {path, edits: [...]} and
		// normalizes a legacy single-edit shape {path, oldText, newText}
		// internally. Mirror that normalization so legacy-shape calls still
		// emit a diff instead of silently producing none.
		const editsInput: unknown[] = Array.isArray(a.edits)
			? a.edits
			: typeof a.oldText === "string" && typeof a.newText === "string"
				? [{ oldText: a.oldText, newText: a.newText }]
				: []
		const changes: FileChange[] = []
		for (const e of editsInput) {
			if (!e || typeof e !== "object") continue
			const edit = e as { oldText?: unknown; newText?: unknown }
			if (typeof edit.oldText !== "string" || typeof edit.newText !== "string") continue
			changes.push({ operation: "modify", path, oldText: edit.oldText, newText: edit.newText })
		}
		return changes
	}
	if (toolName === "write") {
		if (!path || typeof a.content !== "string") return []
		// Capture the pre-existing content now (before the tool overwrites it).
		// The entry is stored with its operation undecided; tool_execution_end
		// resolves add-vs-modify from preWriteContents via resolveFileChange,
		// keeping that map the single source of truth for the write oldText.
		turn.preWriteContents.set(toolCallId, readPreWriteContent(path, cwd))
		return [{ operation: "write", path, newText: a.content }]
	}

	return []
}

// Resolves a captured-at-start entry to a concrete FileChange for the v1
// adapter. "write" entries become "add" when the file didn't exist (or the
// pre-write read failed, or no pre-write content was captured) and "modify"
// with the recorded oldText otherwise.
function resolveFileChange(pending: PendingFileChange, preWrite: string | null | undefined): FileChange {
	if (pending.operation !== "write") return pending
	return preWrite === null || preWrite === undefined
		? { operation: "add", path: pending.path, newText: pending.newText }
		: { operation: "modify", path: pending.path, oldText: preWrite, newText: pending.newText }
}

// UserMessage.content is `string | (TextContent | ImageContent)[]` per pi-ai
// types. Replay only surfaces text — Zed has no UX surface for historical
// image attachments, and the prompt capabilities advertise image: false so a
// future replay path that emits historical images would also need to flip
// that flag.
export function userMessageText(content: unknown): string {
	if (typeof content === "string") return content
	if (!Array.isArray(content)) return ""
	const parts: string[] = []
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text
			if (typeof text === "string") parts.push(text)
		}
	}
	return parts.join("")
}

function toolResultContent(result: unknown): ToolCallContent[] {
	// Tool results carry pi-ai content blocks, typed as (TextContent |
	// ImageContent)[] on pi-ai's ToolResultMessage. Forward both, so a tool that
	// emits an image (e.g. web_fetch, or an MCP image tool whose block survives
	// transformMcpContent) doesn't surface to the client as a completed call with
	// empty content.
	//
	// resource / resource_link / audio blocks never reach here: the MCP bridge
	// (transformMcpContent) already flattens them to text, because pi-ai tool
	// results only model text and image. Forwarding them as native ACP resource
	// blocks would require widening pi-ai's tool-result content type upstream.
	//
	// Externalized tool results carry a compact `[kimchi-ext:tool]` marker in
	// the in-memory message (memory-residency). Resolve it to the mirrored
	// content (or the mirror-gone caption) so the client never receives raw
	// marker text — the same seam withMarkerResolution applies on the TUI side.
	const r = result as { content?: unknown } | null | undefined
	const content = r?.content
	if (!Array.isArray(content)) return []
	const out: ToolCallContent[] = []
	for (const block of content) {
		if (!block || typeof block !== "object") continue
		const b = block as { type?: string; text?: string; data?: string; mimeType?: string }
		if (b.type === "text" && typeof b.text === "string") {
			const text = resolveMarkerForDisplay(b.text) ?? b.text
			out.push({ type: "content", content: { type: "text", text } })
		} else if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
			out.push({ type: "content", content: { type: "image", data: b.data, mimeType: b.mimeType } })
		}
	}
	return out
}

/**
 * A tool result safe to place on the wire as `rawOutput`: content text blocks
 * with externalization markers resolved (see toolResultContent). The MCP
 * adapter's manual-handoff marker is host coordination state, exposed only
 * to clients that opted into mcpOAuthTurn. Unnegotiated live results and
 * replay retain their previous details shape. The in-memory result is never
 * mutated, so host-side handoff handling still sees the original marker.
 */
function wireSafeToolResult(
	toolName: string,
	result: unknown,
	exposeManualHandoff = false,
): Record<string, unknown> | undefined {
	if (!result || typeof result !== "object") return undefined
	let r = result as { content?: unknown; details?: unknown }
	const details = r.details
	if (
		!exposeManualHandoff &&
		details &&
		typeof details === "object" &&
		!Array.isArray(details) &&
		"mode" in details &&
		details.mode === "auth-start" &&
		"handoff" in details &&
		details.handoff === "manual"
	) {
		const { handoff: _manualHandoff, ...visibleDetails } = details
		r = { ...r, details: visibleDetails }
	}
	if (
		toolName === "codemode" &&
		r.details &&
		typeof r.details === "object" &&
		!Array.isArray(r.details) &&
		"contextReduction" in r.details
	) {
		// Codemode's context estimate is part of its `details` (RPC clients get
		// it), but ACP's legacy rawOutput keeps its pre-estimate shape until a
		// reviewed `_meta` projection exists. Other tools' field of the same name stays.
		const { contextReduction: _contextReduction, ...visibleDetails } = r.details as Record<string, unknown>
		const { details: _details, ...withoutDetails } = r
		r = Object.keys(visibleDetails).length === 0 ? withoutDetails : { ...withoutDetails, details: visibleDetails }
	}
	if (!Array.isArray(r.content)) return r as Record<string, unknown>
	let changed = false
	const content = r.content.map((block) => {
		const b = block as { type?: string; text?: string } | null
		if (b && typeof b === "object" && b.type === "text" && typeof b.text === "string") {
			const text = resolveMarkerForDisplay(b.text)
			if (text !== undefined) {
				changed = true
				return { ...b, text }
			}
		}
		return block
	})
	return changed ? ({ ...r, content } as Record<string, unknown>) : (r as Record<string, unknown>)
}

export function registerAcpAgentHandlers(app: ReturnType<typeof agent>, getAgent: () => KimchiAcpAgent): void {
	app
		.onRequest(methods.agent.initialize, ({ params }) => getAgent().initialize(params))
		.onRequest(methods.agent.authenticate, ({ params }) => getAgent().authenticate(params))
		.onRequest(methods.agent.logout, ({ params }) => getAgent().logout(params))
		.onRequest(methods.agent.session.new, ({ params }) => getAgent().newSession(params))
		.onRequest(methods.agent.session.load, ({ params }) => getAgent().loadSession(params))
		.onRequest(methods.agent.session.list, ({ params }) => getAgent().listSessions(params))
		.onRequest(methods.agent.session.resume, ({ params }) => getAgent().resumeSession(params))
		.onRequest(methods.agent.session.fork, ({ params }) => getAgent().forkSession(params))
		.onRequest(methods.agent.session.close, ({ params }) => getAgent().closeSession(params))
		.onRequest(methods.agent.session.setConfigOption, ({ params }) => getAgent().setSessionConfigOption(params))
		.onRequest(methods.agent.session.prompt, ({ params }) => getAgent().prompt(params))
		.onNotification(methods.agent.session.cancel, ({ params }) => getAgent().cancel(params))
		.onRequest("*", ({ method, params }) => getAgent().extMethod(method, params as Record<string, unknown>))
		// Unknown extension notifications were ignored by the legacy connection.
		.onNotification("*", () => {})
}

export async function runAcpMode(options: RunAcpOptions): Promise<void> {
	// stdout is reserved for JSON-RPC frames; redirect stray console output to
	// stderr so a lone `console.log` anywhere in pi-mono/extensions can't corrupt
	// the protocol stream.
	console.log = console.error
	console.info = console.error
	console.warn = console.error
	console.debug = console.error

	const writable = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>
	const readable = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>
	const stream = ndJsonStream(writable, readable)

	let agentInstance: KimchiAcpAgent | undefined
	const getAgent = (): KimchiAcpAgent => {
		if (!agentInstance) throw new Error("ACP agent connection is not initialized")
		return agentInstance
	}
	const app = agent().onConnect((connection) => {
		agentInstance = new KimchiAcpAgent(connection.client, options)
	})
	registerAcpAgentHandlers(app, getAgent)
	const conn = app.connect(stream)

	const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGTERM"] : ["SIGTERM", "SIGHUP", "SIGINT"]
	let shuttingDown = false
	const onSignal = (sig: NodeJS.Signals) => {
		if (shuttingDown) return
		shuttingDown = true
		const code = sig === "SIGHUP" ? 129 : sig === "SIGINT" ? 130 : 143
		agentInstance
			?.shutdown("signal")
			.catch(() => {})
			.finally(() => process.exit(code))
	}
	for (const s of signals) process.on(s, onSignal)

	// A clean shutdown ends when the client closes stdin (conn.closed
	// resolves). If the transport dies on an error instead — a json-stream
	// failure, the pipe killed mid-turn — conn.closed rejects, and the
	// launcher must see a failing exit code rather than a flat success.
	let exitCode = 0
	try {
		await conn.closed
	} catch {
		exitCode = 1
	} finally {
		for (const s of signals) process.off(s, onSignal)
		// A rejecting or hanging shutdown must not swallow process.exit — a
		// stdio agent must leave after stdin closes. Mirror the signal
		// path's .catch, bounded so a wedged dispose can't outlive the pipe.
		await Promise.race([
			agentInstance?.shutdown().catch(() => {}),
			new Promise((resolve) => setTimeout(resolve, 1_000)),
		])
		// The transport is closed and every session is disposed, but stray
		// event-loop holders (extension timers, MCP clients, watchers) would
		// otherwise keep us alive. A stdio agent must exit after stdin closes

		// (stdio-protocol compatibility, and Zed's own lifecycle expectations).
		process.exit(exitCode)
	}
}
