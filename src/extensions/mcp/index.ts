import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	ExtensionHandler,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent"

import { createMcpAdapter, MCP_STATUS_EVENT } from "pi-mcp-adapter"
import type { McpAdapterOptions, McpConfig, ServerCacheEntry, ServerEntry } from "pi-mcp-adapter/types"
import { getParsedCliArgs } from "../../cli-args.js"
import { getConfiguredLegacyMcpKeys } from "../../config.js"
import { lookupMcpCall, registerMcpCallLabelLookup, registerMcpCallLookup } from "../../shared/mcp-call-lookup.js"
import {
	applyCooperativeTweak,
	debugToolSurface,
	getCurrentProfile,
	reapplyCurrentProfile,
	registerReadOnlyToolProvider,
} from "../../shared/planning/tool-profile-manager.js"
import { notifyUser } from "../../utils/notify-user.js"
import { isActionBlockedError } from "../deferred-action.js"
import { getPermissionMode } from "../permissions/mode-controller.js"
import { createToolVisibility } from "../prompt-construction/tool-visibility.js"
import { observeToolFiles } from "../work-attribution/file-observations.js"
import { isReadOnlyQualifiedMcpGatewayTool } from "./call-catalog.js"
import { McpCallCatalogStore } from "./call-catalog-store.js"
import { describeMcpCall, parseMcpGatewayInput } from "./call-facts.js"
import {
	DEFAULT_MCP_PROTOCOL_VERSION,
	getSharedMcpConfigPath,
	type KimchiMcpConfigResult,
	loadKimchiMcpConfig,
} from "./config.js"
import { connectorToolLabel } from "./connector-tool-label.js"
import { createGatewayExternalCatalogProvider } from "./external-catalog.js"
import type { BuiltInGatewayServer } from "./gateway.js"
import {
	buildBuiltinGatewayServer,
	configuredGatewayServerNames,
	getGatewayAddresses,
	hasGatewayAddress,
	refreshPersistedGatewayCredentials,
} from "./gateway.js"
import { installKeyringRequireBridge } from "./keyring-require-bridge.js"
import {
	brandMcpAdapterOwnedToolResult,
	brandMcpAdapterText,
	createBrandedMcpContext,
	installMcpOAuthCallbackBranding,
} from "./oauth-callback-branding.js"
import { migrateLegacyOAuthCredentials } from "./oauth-migration.js"
import { installOfflineAccessAuthorizationUrlTransform } from "./oauth-offline-access.js"
import { McpOAuthTurnContinuation } from "./oauth-turn-continuation.js"
import { hasStoredMcpTrustDecline, MCP_PROJECT_TRUST_WARNING, resolveMcpProjectTrust } from "./project-trust.js"
import { collectReadOnlyMcpWireNames } from "./read-only.js"
import { cleanupStrayMcpOAuthEntriesBestEffort } from "./stray-oauth-entry-cleanup.js"

const MCP_PROXY_TOOL = "mcp"
const MCP_CONNECTOR_DISCOVERY =
	"A Kimchi MCP gateway is one MCP server that provides tools from multiple organization connectors, such as Calendar or Slack. Only connectors whose credentials are available to the user appear in its tools. `/mcp` lists the user's organization connectors and provides authentication."
const MCP_SCRIPT_TOOL = "mcpScript"
const MCP_SCRIPT_RECOMMENDATION = "When one request needs several MCP calls with logic between them, use mcpScript. "
const MCP_MANUAL_SETUP = "Add your servers to .mcp.json (project) or ~/.config/mcp/mcp.json (global), then run /reload."
const LAZY_GATEWAY_IDLE_TIMEOUT_MINUTES = 1
const LAZY_GATEWAY_REQUEST_TIMEOUT_MS = 10_000

function legacyMcpConfigWarning(cwd: string): string | undefined {
	const keys = getConfiguredLegacyMcpKeys({ cwd })
	if (keys.length === 0) return undefined
	return `Kimchi MCP config ${keys.join(", ")} no longer controls MCP behavior. The MCP adapter's weighted search and output guard are now authoritative; remove the obsolete key${keys.length === 1 ? "" : "s"}.`
}

/** Where the adapter reads its servers from. The adapter options and the lookup refresh both derive from this. */
type AdapterConfigSource = { kind: "programmatic" } | { kind: "file"; path: string }

function adapterConfigSource(
	selectedResult: KimchiMcpConfigResult,
	callerServers: McpConfig["mcpServers"] | undefined,
): AdapterConfigSource {
	return callerServers || selectedResult.useProgrammaticConfig
		? { kind: "programmatic" }
		: { kind: "file", path: selectedResult.configPath ?? getSharedMcpConfigPath() }
}

function sameAdapterConfigSource(a: AdapterConfigSource, b: AdapterConfigSource): boolean {
	return a.kind === "programmatic" ? b.kind === "programmatic" : b.kind === "file" && a.path === b.path
}

type McpGatewayServer = { name: string; entry: ServerEntry }

interface EffectiveMcpConfigInput {
	cwd: string
	overridePath: string | undefined
	projectTrusted: boolean
	gateway: McpGatewayServer | undefined
	callerServers: McpConfig["mcpServers"] | undefined
	/** Results the caller already loaded to decide trust; reused so the trust decision covers the config used. */
	loaded?: { projectResult: KimchiMcpConfigResult; userResult: KimchiMcpConfigResult }
}

interface EffectiveMcpConfig {
	effectiveConfig: McpConfig
	config: McpConfig
	selectedResult: KimchiMcpConfigResult
	gateway: McpGatewayServer | undefined
	source: AdapterConfigSource
}

/**
 * Loads the config by trust, merges caller servers, and adds the built-in gateway unless a configured server
 * already holds its address or name. The effective config counts the gateway, so an otherwise-empty config
 * does not suppress the proxy tool and strand the gateway's tools.
 */
function resolveEffectiveMcpConfig(input: EffectiveMcpConfigInput): EffectiveMcpConfig {
	const { cwd, overridePath, projectTrusted, callerServers } = input
	const selectedResult =
		(projectTrusted ? input.loaded?.projectResult : input.loaded?.userResult) ??
		(projectTrusted
			? loadKimchiMcpConfig({ cwd, overridePath })
			: loadKimchiMcpConfig({ cwd, includeProjectSources: false }))
	// A user-configured server wins over the built-in gateway: by gateway address, or by holding the
	// built-in's name at any address (the adapter refuses runtime registration for name collisions as well).
	const adjusted = input.gateway
	// A Studio/legacy persisted entry stays authoritative for its settings, but
	// its potentially rotated bearer follows the credential resolved for this cwd.
	const refreshedConfig = refreshPersistedGatewayCredentials(selectedResult.config, adjusted)
	const gateway =
		adjusted === undefined ||
		refreshedConfig.mcpServers[adjusted.name] !== undefined ||
		callerServers?.[adjusted.name] !== undefined ||
		hasGatewayAddress(refreshedConfig, getGatewayAddresses())
			? undefined
			: adjusted
	const config = callerServers
		? { ...selectedResult.config, mcpServers: { ...refreshedConfig.mcpServers, ...callerServers } }
		: { ...selectedResult.config, ...refreshedConfig }
	const effectiveConfig =
		gateway !== undefined ? { ...config, mcpServers: { ...config.mcpServers, [gateway.name]: gateway.entry } } : config
	return {
		effectiveConfig,
		config,
		selectedResult,
		gateway,
		source: adapterConfigSource(selectedResult, callerServers),
	}
}

/** What the first session start decided; later starts refresh the lookup config from it. */
interface FirstStartState {
	projectTrusted: boolean
	overridePath: string | undefined
	cwd: string
	/** The ctx.cwd the adapter reads its config with; options.cwd can differ from it. */
	adapterCwd: string
	gateway: McpGatewayServer | undefined
	source: AdapterConfigSource
}

interface McpToolSurfacePolicy {
	suppressedToolNames: Set<string>
}

/** Static connector guidance; gateway names change only on configuration or runtime registration. */
function connectorDiscoveryDescription(serverNames: ReadonlySet<string>): string {
	if (serverNames.size === 0) return ""
	const names = [...serverNames].sort()
	const lookup = names.map((name) => `mcp({ server: "${name}" })`).join(" or ")
	const firstLookup = names.map((name) => `mcp({ search: "...", server: "${name}" })`).join(" or ")
	return `\n\n${MCP_CONNECTOR_DISCOVERY} Active gateway server name${names.length === 1 ? "" : "s"}: ${names.map((name) => `"${name}"`).join(", ")}. List available connector tools with ${lookup}. Check the gateway before other servers using ${firstLookup}; use another source only when no gateway tool fits or the user explicitly selects it.`
}

function createMcpToolSurfacePolicy(config: McpConfig): McpToolSurfacePolicy {
	return {
		suppressedToolNames: new Set([
			MCP_SCRIPT_TOOL,
			...(Object.keys(config.mcpServers).length === 0 ? [MCP_PROXY_TOOL] : []),
		]),
	}
}

function updateMcpProxyEligibility(policy: McpToolSurfacePolicy, config: McpConfig): void {
	if (Object.keys(config.mcpServers).length === 0) policy.suppressedToolNames.add(MCP_PROXY_TOOL)
	else policy.suppressedToolNames.delete(MCP_PROXY_TOOL)
}

function isPlanningMode(pi: ExtensionAPI, ctx: ExtensionContext, parentSessionId?: string): boolean {
	const profile = getCurrentProfile(pi)
	const sessionId = parentSessionId ?? ctx.sessionManager.getSessionId()
	const permissionMode = getPermissionMode(sessionId)?.mode
	const explicitPlan = getParsedCliArgs().options.plan === true

	if (permissionMode !== undefined) return permissionMode === "plan"

	// Before permission state is initialized, fall back to startup/profile
	// signals. Once initialized, the live mode is authoritative so stale plan
	// state cannot block MCP throughout the subsequent execution phase.
	return explicitPlan || profile === "planning-adhoc"
}

function blockedPlanningResult(toolName: string) {
	const reason =
		toolName === MCP_PROXY_TOOL
			? "This MCP gateway call is unavailable in plan mode. Use status, search, describe, instructions, server list, or a read-only-qualified tool call."
			: `MCP tool "${toolName}" is unavailable in plan mode.`
	return {
		content: [{ type: "text" as const, text: reason }],
		details: { error: "plan_mode_mcp_blocked", tool: toolName, message: reason },
		isError: true,
	}
}

/** The gateway stays visible for discovery and argument-checked reads; script and write-capable tools do not. */
function isHiddenFromPlanning(toolName: string, isReadOnlyTool: (wireName: string) => boolean): boolean {
	return toolName === MCP_SCRIPT_TOOL || (toolName !== MCP_PROXY_TOOL && !isReadOnlyTool(toolName))
}

/** Positive allowlist for every adapter dispatch shape that is read-only in plan mode. */
function isAllowlistedGatewayCall(
	params: unknown,
	isReadOnlyGatewayTool: (toolName: string, server?: string) => boolean,
): boolean {
	// Plan keeps its existing read-only qualifier; the shared parser owns shape validation.
	const call = parseMcpGatewayInput(params)
	if (call.kind === "metadata") return true
	return call.kind === "tool" && isReadOnlyGatewayTool(call.tool, call.server)
}

/** Planning never uses the file-attribution heuristic to authorize gateway state changes. */
function isBlockedInPlanning(
	toolName: string,
	params: unknown,
	getReadOnlyToolNames: (server?: string) => readonly string[],
	isReadOnlyGatewayTool: (toolName: string, server?: string) => boolean,
): boolean {
	if (toolName === MCP_SCRIPT_TOOL) return true
	if (toolName === MCP_PROXY_TOOL) return !isAllowlistedGatewayCall(params, isReadOnlyGatewayTool)
	return canChangeFiles(toolName, params, getReadOnlyToolNames, isReadOnlyGatewayTool)
}

/**
 * Whether a call can change local files. The gateway writes only through an action, such as an install, or a call of
 * a tool that is not read-only-qualified on the server it names; its search, describe and status calls only read.
 */
function canChangeFiles(
	toolName: string,
	params: unknown,
	getReadOnlyToolNames: (server?: string) => readonly string[],
	isReadOnlyGatewayTool: (toolName: string, server?: string) => boolean,
): boolean {
	if (toolName !== MCP_PROXY_TOOL) return !getReadOnlyToolNames().includes(toolName)
	// The adapter's schema makes these strings.
	const { action, tool, server } = params as { action?: string; tool?: string; server?: string }
	return action !== undefined || (tool !== undefined && !isReadOnlyGatewayTool(tool, server))
}

type UpstreamLifecycleHandler = ExtensionHandler<unknown, unknown>
type CapturedUpstreamEvent = "input" | "session_start"
type McpToolVisibilityControls = { syncMcpToolVisibility: () => void }

function withoutBuiltInGateway(config: McpConfig, gateway: BuiltInGatewayServer | undefined): McpConfig {
	if (gateway === undefined || !Object.hasOwn(config.mcpServers, gateway.name)) return config
	const mcpServers = { ...config.mcpServers }
	delete mcpServers[gateway.name]
	return { ...config, mcpServers }
}

function isAdapterOwnedTool(
	pi: ExtensionAPI,
	toolName: string,
	owned: ReadonlyMap<string, ToolDefinition["parameters"]>,
): boolean {
	return pi.getAllTools().some((tool) => tool.name === toolName && tool.parameters === owned.get(toolName))
}

function createUpstreamApi(
	pi: ExtensionAPI,
	policy: McpToolSurfacePolicy,
	registeredToolNames: Set<string>,
	ownedToolParameters: Map<string, ToolDefinition["parameters"]>,
	captureHandler: (event: CapturedUpstreamEvent, handler: UpstreamLifecycleHandler) => void,
	getReadOnlyToolNames: (server?: string) => readonly string[],
	isReadOnlyGatewayTool: (toolName: string, server?: string) => boolean,
	getGatewayServerNames: () => ReadonlySet<string>,
	hasProviderBackedMcpPanel: () => boolean,
	oauthTurnContinuation?: McpOAuthTurnContinuation,
	parentSessionId?: string,
): ExtensionAPI & McpToolVisibilityControls {
	const visibility = createToolVisibility(pi)
	const proxyAvailability = createToolVisibility(pi)
	const adapterActiveNames = new Set<string>()
	const syncMcpToolVisibility = (): void => {
		if (!registeredToolNames.has(MCP_PROXY_TOOL)) return
		if (policy.suppressedToolNames.has(MCP_PROXY_TOOL)) proxyAvailability.disable([MCP_PROXY_TOOL])
		else proxyAvailability.enable([MCP_PROXY_TOOL])
	}
	registerReadOnlyToolProvider(pi, () => {
		const readOnlyNames = new Set(getReadOnlyToolNames())
		return pi
			.getAllTools()
			.map(({ name }) => name)
			.filter(
				(name) =>
					registeredToolNames.has(name) && !isHiddenFromPlanning(name, (candidate) => readOnlyNames.has(candidate)),
			)
	})
	return new Proxy(pi as ExtensionAPI & McpToolVisibilityControls, {
		get(target, property) {
			if (property === "syncMcpToolVisibility") return syncMcpToolVisibility
			if (property === "on") {
				return (event: string, handler: (event: unknown, ctx: unknown) => unknown): void => {
					// Brand every adapter event path, not just slash-command handlers:
					// connect-/change-time notices (built-in MCP disable, sign-in
					// imports, network hints) notify through this ctx and previously
					// bypassed brandMcpAdapterText.
					const branded = (value: unknown, ctx: unknown) =>
						handler(value, createBrandedMcpContext(ctx as ExtensionContext))
					if (event === "session_start" || event === "input") {
						captureHandler(event, branded)
						return
					}
					const on = target.on as (event: string, handler: (event: unknown, ctx: unknown) => unknown) => void
					on(event, branded)
				}
			}
			if (property === "registerTool") {
				return (tool: ToolDefinition): void => {
					if (policy.suppressedToolNames.has(tool.name)) return
					const keepInactive =
						tool.name === MCP_PROXY_TOOL && registeredToolNames.has(tool.name) && !adapterActiveNames.has(tool.name)
					registeredToolNames.add(tool.name)
					ownedToolParameters.set(tool.name, tool.parameters)
					if (!keepInactive) adapterActiveNames.add(tool.name)
					const brandedTool = {
						...tool,
						description:
							tool.name === MCP_PROXY_TOOL
								? brandMcpAdapterText(
										`${tool.description.replace(MCP_SCRIPT_RECOMMENDATION, "").trim()}${connectorDiscoveryDescription(getGatewayServerNames())}`,
									)
								: tool.description,
					}
					const execute = brandedTool.execute.bind(brandedTool)
					target.registerTool({
						...brandedTool,
						execute: async (...args: Parameters<typeof execute>) => {
							if (
								isPlanningMode(target, args[4], parentSessionId) &&
								isBlockedInPlanning(brandedTool.name, args[1], getReadOnlyToolNames, isReadOnlyGatewayTool)
							) {
								return blockedPlanningResult(brandedTool.name)
							}
							const run = () =>
								canChangeFiles(brandedTool.name, args[1], getReadOnlyToolNames, isReadOnlyGatewayTool)
									? observeToolFiles(args[4], args[0], "mcp", () => execute(...args))
									: execute(...args)
							const oauthServer =
								brandedTool.name === MCP_PROXY_TOOL
									? McpOAuthTurnContinuation.serverNameForAuthStart(args[1])
									: undefined
							const result =
								oauthTurnContinuation && oauthServer
									? await oauthTurnContinuation.runAuthStart(oauthServer, args[2], run)
									: await run()
							return brandMcpAdapterOwnedToolResult(result)
						},
					})
					if (!keepInactive) visibility.enable([tool.name])
					if (!reapplyCurrentProfile(target) && keepInactive) {
						target.setActiveTools(target.getActiveTools().filter((name) => name !== tool.name))
					}
				}
			}
			if (property === "registerCommand") {
				return (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]): void => {
					// Kimchi exposes /mcp as its single adapter command: pi-mcp is the
					// legacy alias; mcp-adapter is the v5 canonical alias — identical
					// handler, but it would bypass the preset-setup guard below and
					// relaunch the alias drift this proxy exists to stop. Users who
					// bound `mcp.panel.open` keys get an unknown-command notice; the
					// panel still opens via /mcp.
					if (name === "pi-mcp" || name === "mcp-adapter") return
					const handler = command.handler
					const getArgumentCompletions = command.getArgumentCompletions
					target.registerCommand(name, {
						...command,
						...(name === "mcp" && getArgumentCompletions
							? {
									getArgumentCompletions: async (prefix: string) => {
										const items = (await getArgumentCompletions(prefix))?.filter((item) => item.value !== "setup")
										return items?.length ? items : null
									},
								}
							: {}),
						...(command.description === undefined || (name !== "mcp" && name !== "mcp-auth")
							? {}
							: { description: brandMcpAdapterText(command.description) }),
						handler: async (args, ctx) => {
							// Upstream's setup and empty-status panels offer built-in server
							// presets. Kimchi requires users to configure their own servers.
							if (name === "mcp") {
								const setup = args.trim().split(/\s+/)[0] === "setup"
								if (setup || (policy.suppressedToolNames.has(MCP_PROXY_TOOL) && !hasProviderBackedMcpPanel())) {
									const message = setup ? "Kimchi does not include MCP server presets." : "No MCP servers configured."
									ctx.ui.notify(`${message} ${MCP_MANUAL_SETUP}`, "info")
									return
								}
							}
							await handler(args, createBrandedMcpContext(ctx))
						},
					})
				}
			}
			if (property === "registerFlag") {
				return (name: string, flag: Parameters<ExtensionAPI["registerFlag"]>[1]): void => {
					if (name !== "mcp-config") target.registerFlag(name, flag)
				}
			}
			if (property === "sendMessage" && oauthTurnContinuation) {
				return (...args: Parameters<ExtensionAPI["sendMessage"]>): void => {
					if (oauthTurnContinuation.consumeStatusMessage(args[0])) return
					target.sendMessage(...args)
				}
			}
			if (property === "getActiveTools") {
				// The adapter reconciles removals against its own active surface.
				// A temporary planning profile must not hide that bookkeeping state.
				return (): string[] => [
					...new Set([
						...target.getActiveTools().filter((name) => !registeredToolNames.has(name)),
						...[...adapterActiveNames].filter((name) => !policy.suppressedToolNames.has(name)),
					]),
				]
			}
			if (property === "setActiveTools") {
				return (toolNames: string[]): void => {
					const allowedNames = toolNames.filter((name) => !policy.suppressedToolNames.has(name))
					const allowed = new Set(allowedNames)
					const profile = getCurrentProfile(target)
					const preserveProxy =
						policy.suppressedToolNames.has(MCP_PROXY_TOOL) ||
						getParsedCliArgs().options.plan === true ||
						profile === "planning-adhoc"
					const added: string[] = []
					const removed: string[] = []
					for (const name of registeredToolNames) {
						if (allowed.has(name)) {
							adapterActiveNames.add(name)
							added.push(name)
						} else if (!preserveProxy || name !== MCP_PROXY_TOOL) {
							adapterActiveNames.delete(name)
							removed.push(name)
						}
					}
					visibility.disable(removed)
					visibility.enable(added)
					if (!reapplyCurrentProfile(target)) applyCooperativeTweak(target, allowedNames)
				}
			}

			const value = Reflect.get(target, property, target)
			return typeof value === "function" ? value.bind(target) : value
		},
	})
}

export interface KimchiMcpAdapterExtensionOptions {
	cwd?: string
	callerServers?: Record<string, ServerEntry>
	/** Injected built-in gateway (tests); production builds it from resources + config. */
	builtinGateway?: BuiltInGatewayServer
	/**
	 * Drop warnings instead of surfacing them (UI notify / console fallback).
	 * Used by headless child sessions, where a console warning is stderr noise
	 * in the parent process.
	 */
	suppressWarnings?: boolean
	/**
	 * Connect the built-in gateway lazily (strip its keep-alive lifecycle so
	 * first use is cached metadata, reconnect on first tool call). Used by child
	 * sessions so every subagent spawn does not open an eager gateway connection.
	 */
	lazyGatewayConnect?: boolean
	/** Keep agent-started OAuth watchers inside their existing ACP tool/model run. */
	holdOAuthTurn?: boolean
	/** Main session whose live mode governs a subagent's MCP calls. */
	parentSessionId?: string
}

export function createKimchiMcpAdapterExtension(options: KimchiMcpAdapterExtensionOptions = {}): ExtensionFactory {
	return (pi) => installMcpAdapterExtension(pi, options)
}

function installMcpAdapterExtension(pi: ExtensionAPI, options: KimchiMcpAdapterExtensionOptions): void {
	// Kimchi gates project MCP configuration itself (resolveMcpProjectTrust);
	// the adapter's own interactive per-server approval would double-prompt.
	// The dependency patch honors this flag by standing that layer down.
	process.env.KIMCHI_MANAGES_MCP_PROJECT_TRUST = "1"
	installKeyringRequireBridge()
	cleanupStrayMcpOAuthEntriesBestEffort()
	installMcpOAuthCallbackBranding()
	pi.registerFlag("mcp-config", { description: "Path to MCP config file", type: "string" })
	let policy: McpToolSurfacePolicy | undefined
	let activeGatewayServerNames = new Set<string>()
	// The store owns the private catalogs: only the adapter's current authenticated session may authorize private reads.
	let catalogStore: McpCallCatalogStore | undefined
	let firstStart: FirstStartState | undefined
	let unregisterMcpCallLookup: (() => void) | undefined
	let unregisterMcpCallLabelLookup: (() => void) | undefined
	const registeredToolNames = new Set<string>()
	const ownedToolParameters = new Map<string, ToolDefinition["parameters"]>()
	const upstreamHandlers: Record<CapturedUpstreamEvent, UpstreamLifecycleHandler[]> = {
		input: [],
		session_start: [],
	}
	let warnings: string[] = []
	let syncProxyVisibility = () => {}
	let sessionGeneration = 0
	let baseLookupConfig: McpConfig = { mcpServers: {} }
	let configuredGatewayNames = new Set<string>()
	let providerBackedMcpPanel = false
	const oauthTurnContinuation = options.holdOAuthTurn ? new McpOAuthTurnContinuation() : undefined

	// MCP status events arrive in bursts; one resnapshot after the burst settles
	// avoids re-deriving the active set (and re-setting the snapshot flag) on
	// every transition. Pending resnapshots are dropped on session boundaries:
	// after a replacement the captured pi is stale, and the new session's own
	// startup re-derives the set. registerTool stays synchronous — it is the
	// self-correction path for late registrations.
	const STATUS_RESYNC_DEBOUNCE_MS = 250
	let statusResyncTimer: ReturnType<typeof setTimeout> | undefined
	const clearStatusResync = (): void => {
		if (statusResyncTimer !== undefined) {
			clearTimeout(statusResyncTimer)
			statusResyncTimer = undefined
		}
	}

	// The adapter is installed after trust resolves, but its input readiness hook
	// must exist before extension event dispatch begins. Forward through this
	// eagerly registered handler so cold-cache direct tools are ready for the
	// first model request.
	pi.on("input", async (event, ctx) => {
		for (const handler of upstreamHandlers.input) await handler(event, ctx)
	})

	/**
	 * Re-reads the config the adapter re-reads on every session start. The first start's trust decision is reused,
	 * and nothing here prompts or warns. Any state that no longer matches the first start fails closed with an
	 * empty server config, so every MCP call falls back to the normal approval flow.
	 */
	function refreshLookupConfig(
		store: McpCallCatalogStore,
		saved: FirstStartState,
		cwd: string,
		adapterCwd: string,
	): void {
		// The adapter keeps its first programmatic config, so the lookup keeps it too.
		if (saved.source.kind === "programmatic") return
		const failClosed = (reason: string): void => {
			store.setConfig({ mcpServers: {} })
			activeGatewayServerNames = new Set()
			debugToolSurface(() => `[mcp] call lookup failed closed: ${reason}`)
		}
		if (cwd !== saved.cwd) {
			failClosed(`session cwd changed from ${saved.cwd} to ${cwd}`)
			return
		}
		if (adapterCwd !== saved.adapterCwd) {
			failClosed(`adapter session cwd changed from ${saved.adapterCwd} to ${adapterCwd}`)
			return
		}
		try {
			const {
				effectiveConfig,
				config: mergedConfig,
				source,
				selectedResult,
				gateway: resolvedGateway,
			} = resolveEffectiveMcpConfig({
				cwd: saved.cwd,
				overridePath: saved.overridePath,
				projectTrusted: saved.projectTrusted,
				gateway: saved.gateway,
				callerServers: options.callerServers,
			})
			if (!sameAdapterConfigSource(source, saved.source)) {
				failClosed("adapter config source changed since the first session start")
				return
			}
			// Debug only: the first start's warnings already replay to the user, so the refresh adds no UI warnings.
			for (const warning of selectedResult.warnings) {
				debugToolSurface(() => `[mcp] call lookup refresh warning: ${warning}`)
			}
			activeGatewayServerNames = new Set(
				configuredGatewayServerNames(options.callerServers ? effectiveConfig : mergedConfig, getGatewayAddresses()),
			)
			const nextLookupConfig = withoutBuiltInGateway(effectiveConfig, resolvedGateway)
			providerBackedMcpPanel = resolvedGateway !== undefined
			configuredGatewayNames = new Set(activeGatewayServerNames)
			baseLookupConfig = nextLookupConfig
			if (policy) updateMcpProxyEligibility(policy, nextLookupConfig)
			syncProxyVisibility()
			store.setConfig(nextLookupConfig)
		} catch (error) {
			failClosed(`config refresh failed: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	pi.on("session_start", async (event, ctx) => {
		unregisterMcpCallLookup?.()
		unregisterMcpCallLookup = undefined
		unregisterMcpCallLabelLookup?.()
		unregisterMcpCallLabelLookup = undefined
		sessionGeneration++
		catalogStore?.resetPrivateCatalogs()
		// A replacement path (new/fork/switch/resume) just invalidated the old pi;
		// its pending resnapshot is obsolete.
		clearStatusResync()
		if (!policy) {
			const cliOptions = getParsedCliArgs().options
			const overridePath = cliOptions["mcp-config"]
			const cwd = options.cwd ?? ctx.cwd
			const projectResult = loadKimchiMcpConfig({ cwd, overridePath })
			const userResult = loadKimchiMcpConfig({ cwd, includeProjectSources: false })
			const explicitTrust =
				cliOptions["no-approve"] === true
					? false
					: cliOptions.approve === true || overridePath !== undefined
						? true
						: undefined
			const projectTrusted = await resolveMcpProjectTrust(ctx, {
				projectConfig: projectResult.config,
				userConfig: userResult.config,
				...(explicitTrust === undefined ? {} : { explicitTrust }),
			})
			// The built-in gateway is a user-level server: registered after the
			// trust-based selection, so it is present in untrusted projects too.
			const gatewayServer = options.builtinGateway ?? buildBuiltinGatewayServer(cwd)
			// Children use startup metadata discovery without keep-alive; the
			// discovery connection closes, and first tool use reconnects.
			const adjustedGatewayServer =
				options.lazyGatewayConnect && gatewayServer !== undefined
					? {
							name: gatewayServer.name,
							entry: {
								...gatewayServer.entry,
								lifecycle: undefined,
								directTools: false,
								idleTimeout: gatewayServer.entry.idleTimeout ?? LAZY_GATEWAY_IDLE_TIMEOUT_MINUTES,
							},
						}
					: gatewayServer
			const resolved = resolveEffectiveMcpConfig({
				cwd,
				overridePath,
				projectTrusted,
				gateway: adjustedGatewayServer,
				callerServers: options.callerServers,
				loaded: { projectResult, userResult },
			})
			const { effectiveConfig, config, selectedResult, gateway, source } = resolved
			const startupGatewayNames = configuredGatewayServerNames(config, getGatewayAddresses())
			firstStart = {
				projectTrusted,
				overridePath,
				cwd,
				adapterCwd: ctx.cwd,
				gateway: adjustedGatewayServer,
				source,
			}
			const { warnings: oauthWarnings } = migrateLegacyOAuthCredentials(config, { cwd })
			const legacyConfigWarning = legacyMcpConfigWarning(cwd)
			warnings = [
				...selectedResult.warnings,
				...oauthWarnings,
				...(legacyConfigWarning === undefined ? [] : [legacyConfigWarning]),
				...(projectTrusted || hasStoredMcpTrustDecline(ctx.cwd) ? [] : [MCP_PROJECT_TRUST_WARNING]),
			]
			// Optional candidates join the proxy surface only when their live catalog is usable.
			baseLookupConfig = withoutBuiltInGateway(effectiveConfig, gateway)
			const installedPolicy = createMcpToolSurfacePolicy(baseLookupConfig)
			policy = installedPolicy
			const store = new McpCallCatalogStore(baseLookupConfig, registeredToolNames)
			catalogStore = store
			providerBackedMcpPanel = gateway !== undefined
			configuredGatewayNames = new Set(startupGatewayNames)
			activeGatewayServerNames = new Set(startupGatewayNames)
			const adapterOptions: McpAdapterOptions = {
				externalCatalogs: [
					createGatewayExternalCatalogProvider({
						cwd,
						pi,
						serverNames: () => [
							...new Set([...activeGatewayServerNames, ...(gateway === undefined ? [] : [gateway.name])]),
						],
						hasAvailableTools: () =>
							store.catalog().candidates.some((candidate) => activeGatewayServerNames.has(candidate.serverName)),
					}),
				],
				serverPriority: (serverName: string) => (activeGatewayServerNames.has(serverName) ? 1 : 0),
				createSessionMetadataObserver: () => {
					const generation = sessionGeneration
					return (serverName: string, entry: ServerCacheEntry | null): void => {
						if (generation !== sessionGeneration) return
						if (entry === null) {
							store.deletePrivateCatalog(serverName)
							return
						}
						if (entry.cacheScope === "private") store.setPrivateCatalog(serverName, entry)
						else store.deletePrivateCatalog(serverName)
					}
				},
				...(gateway
					? {
							optionalRuntimeServers: { [gateway.name]: gateway.entry },
							initialRuntimeDiscoveryTimeoutMs: gateway.entry.requestTimeoutMs ?? LAZY_GATEWAY_REQUEST_TIMEOUT_MS,
							createOptionalRuntimeObserver: () => {
								const generation = sessionGeneration
								return (availableServers: Readonly<Record<string, ServerEntry>>): void => {
									if (generation !== sessionGeneration) return
									activeGatewayServerNames = new Set([...configuredGatewayNames, ...Object.keys(availableServers)])
									const nextLookupConfig = {
										...baseLookupConfig,
										mcpServers: { ...baseLookupConfig.mcpServers, ...availableServers },
									}
									updateMcpProxyEligibility(installedPolicy, nextLookupConfig)
									syncProxyVisibility()
									store.setConfig(nextLookupConfig)
								}
							},
						}
					: {}),
				...(startupGatewayNames.length > 0
					? {
							startupDiscovery: {
								serverNames: startupGatewayNames,
								timeoutMs: LAZY_GATEWAY_REQUEST_TIMEOUT_MS,
							},
						}
					: {}),
				...(options.callerServers === undefined && adjustedGatewayServer !== undefined
					? {
							transformConfig: (candidate: McpConfig) =>
								refreshPersistedGatewayCredentials(candidate, adjustedGatewayServer),
						}
					: {}),
				...(source.kind === "programmatic"
					? { config, defaultProtocolVersion: DEFAULT_MCP_PROTOCOL_VERSION }
					: // Default the adapter's global config to the Studio-shared file so
						// adapter write flows (compat imports, Jev settings, write-backs)
						// land where kimchi 1.14 and Studio read them. An explicit
						// `--mcp-config` keeps winning; the trust flow never sees this default.
						// `defaultProtocolVersion` opts unconfigured servers into era
						// negotiation (2026-07-28 with legacy fallback); explicit per-server
						// `protocolVersion` values in mcp.json always win.
						{
							configPath: source.path,
							defaultProtocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
						}),
			}
			// Offline-access request parameters for every OAuth authorize URL; stateless, see
			// oauth-offline-access.ts.
			installOfflineAccessAuthorizationUrlTransform()
			const upstreamApi = createUpstreamApi(
				pi,
				installedPolicy,
				registeredToolNames,
				ownedToolParameters,
				(upstreamEvent, handler) => {
					upstreamHandlers[upstreamEvent].push(handler)
				},
				(server) => collectReadOnlyMcpWireNames(store.catalog().candidates, server),
				(toolName, server) => isReadOnlyQualifiedMcpGatewayTool(store.catalog(), toolName, server),
				() => activeGatewayServerNames,
				() => providerBackedMcpPanel,
				oauthTurnContinuation,
				options.parentSessionId,
			)
			syncProxyVisibility = upstreamApi.syncMcpToolVisibility
			createMcpAdapter(adapterOptions)(upstreamApi)
		} else if (catalogStore !== undefined && firstStart !== undefined) {
			refreshLookupConfig(catalogStore, firstStart, options.cwd ?? ctx.cwd, ctx.cwd)
		}
		if (catalogStore !== undefined) {
			const store = catalogStore
			unregisterMcpCallLabelLookup = registerMcpCallLabelLookup(pi, (toolName, input) => {
				const facts = lookupMcpCall(pi, toolName, input)
				return connectorToolLabel(facts, activeGatewayServerNames)
			})
			unregisterMcpCallLookup = registerMcpCallLookup(pi, (toolName, input) => {
				// Pi keeps the first registration per name, so a shadowed MCP name must not lend its annotation to another extension's tool.
				if (!registeredToolNames.has(toolName) || !isAdapterOwnedTool(pi, toolName, ownedToolParameters)) {
					return { kind: "not_mcp" }
				}
				return describeMcpCall(toolName, input, store.catalog())
			})
		}

		for (const warning of warnings) {
			if (options.suppressWarnings) continue
			if (warning === MCP_PROJECT_TRUST_WARNING && hasStoredMcpTrustDecline(ctx.cwd)) continue
			notifyUser(ctx, warning, "warning")
		}
		for (const handler of upstreamHandlers.session_start) await handler(event, ctx)
	})

	pi.events.on(MCP_STATUS_EVENT, () => {
		if (statusResyncTimer !== undefined) clearTimeout(statusResyncTimer)
		statusResyncTimer = setTimeout(() => {
			statusResyncTimer = undefined
			debugToolSurface(() => "[tool-surface] mcp status burst settled; resnapshotting active profile")
			try {
				reapplyCurrentProfile(pi)
			} catch (error) {
				// The captured pi can be action-blocked when the timer fires: the
				// extension is still loading, or the session was replaced/reloaded
				// after the status event. Dropping is correct — the active session's
				// own startup re-derives the set. Anything else is a real error, but
				// rethrowing inside a timer callback would crash the process, so log it.
				if (isActionBlockedError(error)) {
					const message = error instanceof Error ? error.message : String(error)
					debugToolSurface(() => `[tool-surface] resnapshot dropped: ${message}`)
					return
				}
				console.error("[tool-surface] mcp status resnapshot failed:", error)
			}
		}, STATUS_RESYNC_DEBOUNCE_MS)
	})
	pi.on("session_shutdown", () => {
		unregisterMcpCallLookup?.()
		unregisterMcpCallLookup = undefined
		unregisterMcpCallLabelLookup?.()
		unregisterMcpCallLabelLookup = undefined
		clearStatusResync()
		sessionGeneration++
		catalogStore?.resetPrivateCatalogs()
		oauthTurnContinuation?.shutdown()
	})
}

export default function mcpAdapterExtension(pi: ExtensionAPI): void {
	installMcpAdapterExtension(pi, {})
}
