// ACP v2 protocol adapter over the shared Kimchi core.
//
// A connection that negotiates `protocolVersion: 2` (see runAcpMode's
// agentProtocolRouter) gets one KimchiAcpV2Agent. It owns everything whose
// semantics changed in v2 — initialize/capability shapes, auth/login,
// session/resume replay, and above all the prompt lifecycle (insertion
// acknowledgement, held prompts, state_update) — and delegates the work
// itself to the same KimchiAcpAgent the v1 surface uses. The core keeps
// speaking v1 to a context shim; its outbound updates are projected by
// ./translate.ts, its outbound requests reshaped here.
//
// Spec: https://agentclientprotocol.com/protocol/v2/migration

import { randomUUID } from "node:crypto"
import { isAbsolute } from "node:path"
import * as acp from "@agentclientprotocol/sdk/experimental/v2/unstable"
import type * as V1 from "@agentclientprotocol/sdk/unstable"
import type { KimchiAcpAgent } from "../server.js"
import { fromV2Method, inboundMeta, outboundMeta, toV2Method } from "./meta.js"
import {
	toV2AuthMethod,
	toV2AvailableCommand,
	toV2ConfigOption,
	toV2ToolCallUpdate,
	userMessageIdForTimestamp,
	V2UpdateTranslator,
} from "./translate.js"

const BACKGROUND_RUN_START = "_kimchi.dev/background_run_start"
const BACKGROUND_RUN_END = "_kimchi.dev/background_run_end"

/** v1-only wire methods the shared core still serves through its ext fallback; not part of v2. */
const V1_ONLY_FALLBACK_METHODS = new Set(["session/set_model"])

/** Idempotency keys remembered per session (oldest evicted first). */
const MAX_IDEMPOTENCY_KEYS = 1024

function requireAbsolutePath(name: string, path: string): void {
	if (!isAbsolute(path)) throw acp.RequestError.invalidParams({ [name]: path }, `${name} must be an absolute path`)
}

type ForegroundState = "idle" | "running" | "requires_action"

/** Stop reasons v2 defines for an idle update (v1's plus `error`). */
type KnownStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled"

type IdleEnd = { stopReason?: KnownStopReason } | { stopReason: "error"; error?: acp.Error }

function stateUpdate(state: ForegroundState): acp.SessionUpdate {
	switch (state) {
		case "idle":
			return { sessionUpdate: "state_update", state: "idle" }
		case "running":
			return { sessionUpdate: "state_update", state: "running" }
		case "requires_action":
			return { sessionUpdate: "state_update", state: "requires_action" }
	}
}

function idleUpdate(end: IdleEnd): acp.SessionUpdate {
	if (end.stopReason === "error") {
		const error = "error" in end ? end.error : undefined
		return { sessionUpdate: "state_update", state: "idle", stopReason: "error", ...(error ? { error } : {}) }
	}
	switch (end.stopReason) {
		case "end_turn":
			return { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }
		case "max_tokens":
			return { sessionUpdate: "state_update", state: "idle", stopReason: "max_tokens" }
		case "max_turn_requests":
			return { sessionUpdate: "state_update", state: "idle", stopReason: "max_turn_requests" }
		case "refusal":
			return { sessionUpdate: "state_update", state: "idle", stopReason: "refusal" }
		case "cancelled":
			return { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" }
		case undefined:
			return { sessionUpdate: "state_update", state: "idle" }
	}
}

function toIdleEnd(stopReason: unknown): IdleEnd {
	switch (stopReason) {
		case "end_turn":
		case "max_tokens":
		case "max_turn_requests":
		case "refusal":
		case "cancelled":
			return { stopReason }
		case "error":
			return { stopReason: "error" }
		default:
			return {}
	}
}

interface HeldPrompt {
	params: acp.PromptRequest
	resolve: (response: acp.PromptResponse) => void
	reject: (error: unknown) => void
}

interface ActivePrompt {
	held: HeldPrompt
	/** Set once pi inserted the user message (the response was sent). */
	messageId?: string
	done: Promise<void>
}

interface SessionLifecycle {
	state: ForegroundState
	/** Prompts received while another runs, not yet inserted (FIFO). */
	queue: HeldPrompt[]
	active?: ActivePrompt
	/** An agent-initiated run (a wake no prompt owns) is active. */
	agentRun: boolean
	/** Outstanding permission/elicitation requests blocking foreground work. */
	pendingActions: number
	/** Prompts by `idempotencyKey`: a retry gets the original's outcome instead of a second insertion. */
	keys: Map<string, { fingerprint: string; result: Promise<acp.PromptResponse> }>
}

/** Builds the shared core for this connection around the v1-shaped context shim. */
export type CoreFactory = (conn: V1.AgentContext) => KimchiAcpAgent

export class KimchiAcpV2Agent {
	readonly core: KimchiAcpAgent
	private readonly translator = new V2UpdateTranslator()
	private readonly lifecycles = new Map<string, SessionLifecycle>()
	/**
	 * Sessions whose setup response (carrying configOptions/availableCommands) has been sent. Until then
	 * the core's own list notifications are dropped: the lists ride on the response, not before it.
	 */
	private readonly setupAcknowledged = new Set<string>()
	private mcpCapabilities: acp.McpCapabilities = { stdio: {} }
	private supportsImages = false

	constructor(
		private readonly client: acp.AgentContext,
		coreFactory: CoreFactory,
	) {
		this.core = coreFactory(this.createV1Context())
		this.core.setObserver({
			userMessageInserted: (sessionId, timestamp) => this.onUserMessageInserted(sessionId, timestamp),
		})
	}

	// ─── Initialization & auth ───

	async initialize(params: acp.InitializeRequest): Promise<acp.InitializeResponse> {
		const response = await this.core.initialize({
			protocolVersion: 1,
			clientInfo: params.info,
			clientCapabilities: toV1ClientCapabilities(params.capabilities),
			...(params._meta ? { _meta: params._meta } : {}),
		})
		const caps = response.agentCapabilities
		this.supportsImages = caps?.promptCapabilities?.image === true
		this.mcpCapabilities = { stdio: {}, ...(caps?.mcpCapabilities?.http ? { http: {} } : {}) }
		const systemPrompt = caps?.sessionCapabilities?.systemPrompt
		const forking = caps?.sessionCapabilities?.fork != null
		return {
			protocolVersion: acp.PROTOCOL_VERSION,
			info: response.agentInfo ?? { name: "kimchi", version: "unknown" },
			capabilities: {
				// Advertising `session` commits to the v2 baseline: new, list,
				// resume, close, prompt, cancel, update — all registered below.
				session: {
					prompt: this.supportsImages ? { image: {} } : {},
					mcp: this.mcpCapabilities,
					...(systemPrompt ? { systemPrompt } : {}),
					// Advertising `fork` commits to session/fork (handler below).
					...(forking ? { fork: {} } : {}),
				},
				...(caps?._meta ? { _meta: caps._meta } : {}),
			},
			// Non-empty authMethods commits to auth/login + auth/logout.
			authMethods: (response.authMethods ?? []).map(toV2AuthMethod),
		}
	}

	async login(params: acp.LoginAuthRequest): Promise<acp.LoginAuthResponse> {
		await this.core.authenticate({ methodId: params.methodId, ...(params._meta ? { _meta: params._meta } : {}) })
		return {}
	}

	async logout(_params: acp.LogoutAuthRequest): Promise<acp.LogoutAuthResponse> {
		await this.core.logout({})
		return {}
	}

	// ─── Session setup ───

	async newSession(params: acp.NewSessionRequest): Promise<acp.NewSessionResponse> {
		requireAbsolutePath("cwd", params.cwd)
		acp.assertSupportedMcpServers(params.mcpServers, this.mcpCapabilities)
		const response = await this.core.newSession({
			cwd: params.cwd,
			mcpServers: toV1McpServers(params.mcpServers),
			...(params.additionalDirectories ? { additionalDirectories: params.additionalDirectories } : {}),
			...(params.systemPrompt ? { systemPrompt: params.systemPrompt as V1.SystemPrompt } : {}),
			...(params._meta ? { _meta: params._meta } : {}),
		})
		this.acknowledgeSetupAfterResponse(response.sessionId)
		return {
			sessionId: response.sessionId,
			...this.setupLists(response.sessionId, response.configOptions),
			...(response._meta ? { _meta: response._meta } : {}),
		}
	}

	async listSessions(params: acp.ListSessionsRequest): Promise<acp.ListSessionsResponse> {
		// The core returns every session in one page and never issues a cursor,
		// so any cursor a client sends is invalid.
		if (params.cursor != null) throw acp.RequestError.invalidParams({ cursor: params.cursor }, "unknown cursor")
		if (params.cwd != null) requireAbsolutePath("cwd", params.cwd)
		const response = await this.core.listSessions({
			...(params.cwd != null ? { cwd: params.cwd } : {}),
			...(params._meta ? { _meta: params._meta } : {}),
		})
		return { sessions: response.sessions, nextCursor: null }
	}

	async resumeSession(params: acp.ResumeSessionRequest): Promise<acp.ResumeSessionResponse> {
		this.rejectChildSession(params.sessionId)
		requireAbsolutePath("cwd", params.cwd)
		acp.assertSupportedMcpServers(params.mcpServers, this.mcpCapabilities)
		const replayFrom = params.replayFrom
		if (replayFrom != null && replayFrom.type !== "start") {
			throw acp.RequestError.invalidParams({ replayFrom }, "unsupported replayFrom cursor")
		}
		// The core re-creates a never-persisted session as an empty one (its v1 behavior); v2 resume of an
		// id nobody knows is -32002.
		if (!this.core.hasSession(params.sessionId) && !this.core.hasPersistedSession(params.sessionId, params.cwd)) {
			throw acp.RequestError.sessionNotFound(params.sessionId)
		}
		this.setupAcknowledged.delete(params.sessionId)
		const v1Params = {
			sessionId: params.sessionId,
			cwd: params.cwd,
			mcpServers: toV1McpServers(params.mcpServers),
			...(params.additionalDirectories ? { additionalDirectories: params.additionalDirectories } : {}),
			...(params.systemPrompt ? { systemPrompt: params.systemPrompt as V1.SystemPrompt } : {}),
			...(params._meta ? { _meta: params._meta } : {}),
		}
		let configOptions: V1.SessionConfigOption[] | null | undefined
		let replayedChildren: string[] = []
		if (replayFrom) {
			// The core replays history synchronously before resolving; everything
			// the translator sees in between is history.
			this.translator.beginReplay(params.sessionId)
			try {
				configOptions = (await this.core.loadSession(v1Params)).configOptions
			} finally {
				replayedChildren = this.translator.endReplay(params.sessionId)
			}
			// Each session the replay carried has its own marker; none waits for another.
			for (const child of replayedChildren) {
				this.sendUpdate({ sessionId: child, update: { sessionUpdate: "replay_complete" } })
			}
			this.sendUpdate({ sessionId: params.sessionId, update: { sessionUpdate: "replay_complete" } })
		} else {
			configOptions = (await this.core.resumeSession(v1Params)).configOptions
		}
		// Every successful resume is preceded by a current-state snapshot.
		const lifecycle = this.lifecycle(params.sessionId)
		this.sendUpdate({ sessionId: params.sessionId, update: stateUpdate(lifecycle.state) })
		await this.sendSessionInfo(params.sessionId, params.cwd)
		this.acknowledgeSetupAfterResponse(params.sessionId)
		return this.setupLists(params.sessionId, configOptions)
	}

	async forkSession(params: acp.ForkSessionRequest): Promise<acp.ForkSessionResponse> {
		this.rejectChildSession(params.sessionId)
		requireAbsolutePath("cwd", params.cwd)
		const mcpServers = params.mcpServers ?? []
		acp.assertSupportedMcpServers(mcpServers, this.mcpCapabilities)
		// The core locates the source session by id under `cwd`'s session directory.
		if (!this.core.hasSession(params.sessionId) && !this.core.hasPersistedSession(params.sessionId, params.cwd)) {
			throw acp.RequestError.sessionNotFound(params.sessionId)
		}
		// Cursor forks and initial config options are refused by the core with -32602: this agent
		// advertises neither `session.options` nor fork cursors.
		const response = await this.core.forkSession({
			sessionId: params.sessionId,
			cwd: params.cwd,
			mcpServers: toV1McpServers(mcpServers),
			...(params.cursorId != null ? { cursorId: params.cursorId } : {}),
			...(params.additionalDirectories ? { additionalDirectories: params.additionalDirectories } : {}),
			...(params.systemPrompt ? { systemPrompt: params.systemPrompt as V1.SystemPrompt } : {}),
			...(params.configOptions?.length
				? { configOptions: params.configOptions as V1.InitialSessionConfigOption[] }
				: {}),
			...(params._meta ? { _meta: params._meta } : {}),
		})
		this.acknowledgeSetupAfterResponse(response.sessionId)
		return {
			sessionId: response.sessionId,
			...this.setupLists(response.sessionId, response.configOptions),
			...(response._meta ? { _meta: response._meta } : {}),
		}
	}

	async closeSession(params: acp.CloseSessionRequest): Promise<acp.CloseSessionResponse> {
		this.rejectChildSession(params.sessionId)
		// Closing is idempotent: an unknown or already-closed session succeeds with the empty result.
		if (!this.core.hasSession(params.sessionId)) return {}
		const lifecycle = this.lifecycle(params.sessionId)
		this.rejectHeldPrompts(lifecycle)
		const active = lifecycle.active
		if (active) {
			// Final updates and the idle `cancelled` state precede the response.
			await this.core.cancel({ sessionId: params.sessionId })
			await active.done
		}
		await this.core.closeSession({ sessionId: params.sessionId })
		this.lifecycles.delete(params.sessionId)
		this.setupAcknowledged.delete(params.sessionId)
		this.translator.forget(params.sessionId)
		return {}
	}

	async setSessionConfigOption(params: acp.SetSessionConfigOptionRequest): Promise<acp.SetSessionConfigOptionResponse> {
		this.rejectChildSession(params.sessionId)
		this.requireSession(params.sessionId)
		let v1Params: V1.SetSessionConfigOptionRequest
		if (params.type === "id" && typeof params.value === "string") {
			v1Params = { sessionId: params.sessionId, configId: params.configId, value: params.value }
		} else if (params.type === "boolean" && typeof params.value === "boolean") {
			v1Params = { sessionId: params.sessionId, configId: params.configId, type: "boolean", value: params.value }
		} else {
			throw acp.RequestError.invalidParams({ type: params.type }, "unsupported config option value type")
		}
		const response = await this.core.setSessionConfigOption(v1Params)
		return { configOptions: response.configOptions.map(toV2ConfigOption) }
	}

	// ─── Prompt lifecycle ───

	prompt(params: acp.PromptRequest): Promise<acp.PromptResponse> {
		this.rejectChildSession(params.sessionId)
		this.requireSession(params.sessionId)
		for (const block of params.prompt) {
			const supported =
				block.type === "text" || block.type === "resource_link" || (block.type === "image" && this.supportsImages)
			// Rejected before insertion: no user-message update for this submission.
			if (!supported) throw acp.RequestError.invalidParams({ type: block.type }, "unsupported content block type")
		}
		const lifecycle = this.lifecycle(params.sessionId)
		const key = params.idempotencyKey
		const fingerprint = JSON.stringify(params.prompt)
		if (key != null) {
			const seen = lifecycle.keys.get(key)
			if (seen) {
				// A retry never inserts again; the same key with another prompt is a client error.
				if (seen.fingerprint !== fingerprint) {
					throw acp.RequestError.invalidParams(
						{ idempotencyKey: key },
						"idempotencyKey was used with a different prompt",
					)
				}
				return seen.result
			}
		}
		const result = new Promise<acp.PromptResponse>((resolve, reject) => {
			// v2 never rejects a prompt because work is active: hold it, in order.
			lifecycle.queue.push({ params, resolve, reject })
			this.pump(params.sessionId, lifecycle)
		})
		if (key != null) {
			if (lifecycle.keys.size >= MAX_IDEMPOTENCY_KEYS) {
				const oldest = lifecycle.keys.keys().next()
				if (!oldest.done) lifecycle.keys.delete(oldest.value)
			}
			lifecycle.keys.set(key, { fingerprint, result })
			// A prompt that never got inserted leaves its key unrecorded, so a retry runs normally.
			result.catch(() => {
				if (lifecycle.keys.get(key)?.result === result) lifecycle.keys.delete(key)
			})
		}
		return result
	}

	async cancel(params: acp.CancelSessionNotification): Promise<void> {
		const lifecycle = this.lifecycles.get(params.sessionId)
		if (lifecycle) this.rejectHeldPrompts(lifecycle)
		await this.core.cancel({ sessionId: params.sessionId })
	}

	async extMethod(method: string, params: unknown): Promise<unknown> {
		// Only `_`-prefixed names are extensions in v2; every other unknown
		// method (including the v1 compat set_model and removed v1 methods
		// such as session/load) is not implemented on this connection.
		if (!method.startsWith("_") || V1_ONLY_FALLBACK_METHODS.has(method)) {
			throw acp.RequestError.methodNotFound(method)
		}
		const record = params && typeof params === "object" && !Array.isArray(params) ? params : {}
		// `_dev.kimchi/x` (reverse-DNS) and the legacy `_kimchi.dev/x` both reach the same core method.
		return this.core.extMethod(fromV2Method(method), record as Record<string, unknown>)
	}

	shutdown(cause?: "signal" | "disconnect"): Promise<void> {
		return this.core.shutdown(cause)
	}

	private pump(sessionId: string, lifecycle: SessionLifecycle): void {
		if (lifecycle.active) return
		const held = lifecycle.queue.shift()
		if (!held) return
		const active: ActivePrompt = { held, done: Promise.resolve() }
		lifecycle.active = active
		active.done = this.runPrompt(sessionId, lifecycle, active).finally(() => {
			if (lifecycle.active === active) lifecycle.active = undefined
			this.pump(sessionId, lifecycle)
		})
	}

	private async runPrompt(sessionId: string, lifecycle: SessionLifecycle, active: ActivePrompt): Promise<void> {
		const { params } = active.held
		// Active state may precede insertion (skill parsing, waiting out a wake).
		this.setActiveState(sessionId, lifecycle)
		let outcome: { stopReason: V1.StopReason } | { error: unknown }
		try {
			const response = await this.core.prompt({
				sessionId,
				prompt: params.prompt as V1.ContentBlock[],
				...(params._meta ? { _meta: params._meta } : {}),
			})
			outcome = { stopReason: response.stopReason }
		} catch (error) {
			outcome = { error }
		}
		if (active.messageId === undefined) {
			if ("error" in outcome) {
				// Never inserted: the error response is the outcome.
				active.held.reject(outcome.error)
				this.endForeground(sessionId, lifecycle, {})
				return
			}
			if (outcome.stopReason === "cancelled") {
				active.held.reject(acp.RequestError.requestCancelled(undefined, "prompt cancelled before insertion"))
				this.endForeground(sessionId, lifecycle, { stopReason: "cancelled" })
				return
			}
			// Handled locally without a pi user message (/compact, PR watch,
			// vision refusal, empty prompt): still reported live, not retained.
			this.insert(sessionId, active, `km.user.local.${randomUUID()}`)
		}
		if ("error" in outcome) {
			this.endForeground(sessionId, lifecycle, { stopReason: "error", error: toRpcError(outcome.error) })
		} else {
			this.endForeground(sessionId, lifecycle, toIdleEnd(outcome.stopReason))
		}
	}

	private onUserMessageInserted(sessionId: string, timestamp: number): void {
		const active = this.lifecycles.get(sessionId)?.active
		// Steers and follow-ups insert user messages too; only the first
		// insertion after a prompt started belongs to it.
		if (!active || active.messageId !== undefined) return
		this.insert(sessionId, active, userMessageIdForTimestamp(timestamp))
	}

	private insert(sessionId: string, active: ActivePrompt, messageId: string): void {
		active.messageId = messageId
		this.sendUpdate({
			sessionId,
			update: { sessionUpdate: "user_message", messageId, content: active.held.params.prompt },
		})
		active.held.resolve({ messageId })
	}

	private rejectHeldPrompts(lifecycle: SessionLifecycle): void {
		for (const held of lifecycle.queue.splice(0)) {
			held.reject(acp.RequestError.requestCancelled(undefined, "prompt cancelled before insertion"))
		}
	}

	// ─── Foreground state ───

	private setActiveState(sessionId: string, lifecycle: SessionLifecycle): void {
		const next: ForegroundState = lifecycle.pendingActions > 0 ? "requires_action" : "running"
		if (lifecycle.state === next) return
		lifecycle.state = next
		this.sendUpdate({ sessionId, update: stateUpdate(next) })
	}

	/** Report idle for ended work; immediately consecutive work still gets its own idle boundary. */
	private endForeground(sessionId: string, lifecycle: SessionLifecycle, end: IdleEnd): void {
		lifecycle.state = "idle"
		lifecycle.pendingActions = 0
		this.sendUpdate({ sessionId, update: idleUpdate(end) })
		if (lifecycle.agentRun || lifecycle.queue.length > 0) this.setActiveState(sessionId, lifecycle)
	}

	private onAgentRunStart(sessionId: string): void {
		const lifecycle = this.lifecycle(sessionId)
		lifecycle.agentRun = true
		this.setActiveState(sessionId, lifecycle)
	}

	private onAgentRunEnd(sessionId: string, stopReason: unknown): void {
		const lifecycle = this.lifecycle(sessionId)
		if (!lifecycle.agentRun) return
		lifecycle.agentRun = false
		this.endForeground(sessionId, lifecycle, toIdleEnd(stopReason))
		// A prompt waiting out the wake is still foreground work.
		if (lifecycle.active) this.setActiveState(sessionId, lifecycle)
	}

	/** Wrap a request that blocks foreground work on the user (permission, elicitation). */
	private async withRequiredAction<T>(sessionId: string | undefined, request: () => Promise<T>): Promise<T> {
		const lifecycle = sessionId ? this.lifecycles.get(sessionId) : undefined
		const blocking = lifecycle !== undefined && lifecycle.state !== "idle"
		if (blocking && sessionId) {
			lifecycle.pendingActions++
			this.setActiveState(sessionId, lifecycle)
		}
		try {
			return await request()
		} finally {
			if (blocking && sessionId && lifecycle.state !== "idle") {
				lifecycle.pendingActions = Math.max(0, lifecycle.pendingActions - 1)
				this.setActiveState(sessionId, lifecycle)
			}
		}
	}

	// ─── Core connection shim ───

	/**
	 * The v1-shaped peer context the core talks to. The core only uses
	 * `notify` and `request` (see AcpContext usage in src/modes/acp), so the
	 * shim implements exactly those and reshapes v1 payloads for the v2 peer.
	 */
	private createV1Context(): V1.AgentContext {
		const shim = {
			notify: async (method: string, params?: unknown): Promise<void> => {
				if (method === "session/update") {
					// Hand every projected update to the SDK's ordered write queue now:
					// awaiting between them would let an update the adapter sends
					// directly (replay_complete, state_update) overtake the rest.
					const sends = this.translator
						.translate(params as V1.SessionNotification)
						.filter((notification) => this.mayNotify(notification))
						.map((notification) => this.client.notify(acp.methods.client.session.update, outboundMeta(notification)))
					await Promise.all(sends)
					return
				}
				const sessionId = sessionIdOf(params)
				// Agent-initiated runs are foreground work in v2: the v1 bridge
				// notifications become native state updates.
				if (method === BACKGROUND_RUN_START && sessionId) return this.onAgentRunStart(sessionId)
				if (method === BACKGROUND_RUN_END && sessionId) {
					return this.onAgentRunEnd(sessionId, (params as { stopReason?: unknown }).stopReason)
				}
				await this.client.notify(toV2Method(method) as `_${string}`, outboundMeta(params))
			},
			request: async (method: string, params?: unknown, options?: acp.SendRequestOptions): Promise<unknown> => {
				if (method === "session/request_permission") {
					const v1 = params as V1.RequestPermissionRequest
					return this.withRequiredAction(v1.sessionId, async () =>
						inboundMeta(
							await this.client.request(
								acp.methods.client.session.requestPermission,
								outboundMeta(toV2PermissionRequest(v1)),
								options,
							),
						),
					)
				}
				if (method === "elicitation/create") {
					return this.withRequiredAction(sessionIdOf(params), async () =>
						inboundMeta(
							await this.client.request(
								acp.methods.client.elicitation.create,
								outboundMeta(stripStringPatterns(params) as acp.CreateElicitationRequest),
								options,
							),
						),
					)
				}
				return inboundMeta(await this.client.request(toV2Method(method) as `_${string}`, outboundMeta(params), options))
			},
		}
		// The core is typed against the v1 context class (private constructor);
		// the shim covers the members it calls.
		return shim as unknown as V1.AgentContext
	}

	private sendUpdate(notification: acp.UpdateSessionNotification): void {
		this.client.notify(acp.methods.client.session.update, notification).catch((err: unknown) => {
			process.stderr.write(`acp v2 sessionUpdate failed: ${String(err)}\n`)
		})
	}

	/** The setup response carries the lists; hold the core's own list updates back until it is out. */
	private mayNotify(notification: acp.UpdateSessionNotification): boolean {
		const kind = notification.update.sessionUpdate
		if (kind !== "config_option_update" && kind !== "available_commands_update") return true
		return this.setupAcknowledged.has(notification.sessionId)
	}

	/** Lists sent after the response is written are real changes; mark only once the SDK has queued it. */
	private acknowledgeSetupAfterResponse(sessionId: string): void {
		setImmediate(() => this.setupAcknowledged.add(sessionId))
	}

	/** Resume re-announces the session's title and activity time before its response. */
	private async sendSessionInfo(sessionId: string, cwd: string): Promise<void> {
		const { sessions } = await this.core.listSessions({ cwd })
		const info = sessions.find((session) => session.sessionId === sessionId)
		this.sendUpdate({
			sessionId,
			update: {
				sessionUpdate: "session_info_update",
				...(info?.title != null ? { title: info.title } : {}),
				...(info?.updatedAt != null ? { updatedAt: info.updatedAt } : {}),
			},
		})
	}

	private setupLists(
		sessionId: string,
		configOptions: V1.SessionConfigOption[] | null | undefined,
	): Pick<acp.NewSessionResponse, "configOptions" | "availableCommands"> {
		// Setup responses replace the lists the client holds, so both ride on them.
		const commands = this.core.availableCommandsFor(sessionId)
		return {
			...(configOptions ? { configOptions: configOptions.map(toV2ConfigOption) } : {}),
			...(commands ? { availableCommands: commands.map(toV2AvailableCommand) } : {}),
		}
	}

	/** A client may observe a child and cancel it where advertised; every other request for it is refused. */
	private rejectChildSession(sessionId: string): void {
		if (this.translator.isChild(sessionId)) {
			throw acp.RequestError.invalidParams({ sessionId }, "request not permitted for a subagent session")
		}
	}

	private requireSession(sessionId: string): void {
		if (!this.core.hasSession(sessionId)) throw acp.RequestError.sessionNotFound(sessionId)
	}

	private lifecycle(sessionId: string): SessionLifecycle {
		let lifecycle = this.lifecycles.get(sessionId)
		if (!lifecycle) {
			lifecycle = { state: "idle", queue: [], agentRun: false, pendingActions: 0, keys: new Map() }
			this.lifecycles.set(sessionId, lifecycle)
		}
		return lifecycle
	}
}

/** Requests cross the v2 boundary with reverse-DNS `_meta` keys (see ./meta.ts): fold them in, unfold the result. */
async function viaV2Meta<P, R>(params: P, handle: (params: P) => Promise<R>): Promise<R> {
	return outboundMeta(await handle(inboundMeta(params)))
}

export function registerAcpV2AgentHandlers(app: acp.AgentApp, getAgent: () => KimchiAcpV2Agent): void {
	app
		.onRequest(acp.methods.agent.initialize, ({ params }) => viaV2Meta(params, (p) => getAgent().initialize(p)))
		.onRequest(acp.methods.agent.auth.login, ({ params }) => viaV2Meta(params, (p) => getAgent().login(p)))
		.onRequest(acp.methods.agent.auth.logout, ({ params }) => viaV2Meta(params, (p) => getAgent().logout(p)))
		.onRequest(acp.methods.agent.session.new, ({ params }) => viaV2Meta(params, (p) => getAgent().newSession(p)))
		.onRequest(acp.methods.agent.session.list, ({ params }) => viaV2Meta(params, (p) => getAgent().listSessions(p)))
		.onRequest(acp.methods.agent.session.resume, ({ params }) => viaV2Meta(params, (p) => getAgent().resumeSession(p)))
		.onRequest(acp.methods.agent.session.close, ({ params }) => viaV2Meta(params, (p) => getAgent().closeSession(p)))
		.onRequest(acp.methods.agent.session.fork, ({ params }) => viaV2Meta(params, (p) => getAgent().forkSession(p)))
		.onRequest(acp.methods.agent.session.setConfigOption, ({ params }) =>
			viaV2Meta(params, (p) => getAgent().setSessionConfigOption(p)),
		)
		.onRequest(acp.methods.agent.session.prompt, ({ params }) => viaV2Meta(params, (p) => getAgent().prompt(p)))
		.onNotification(acp.methods.agent.session.cancel, ({ params }) => getAgent().cancel(inboundMeta(params)))
		.onRequest("*", ({ method, params }) => viaV2Meta(params, (p) => getAgent().extMethod(method, p)))
		.onNotification("*", () => {})
}

function toV1ClientCapabilities(capabilities: acp.ClientCapabilities | undefined): V1.ClientCapabilities {
	// Subagents need no capability in v2: every v2 client must understand `subagent_update`, so the core's
	// v1 opt-in is always on for this connection.
	const subagents = { subagents: {} }
	return {
		...subagents,
		...(capabilities?.auth?.terminal != null ? { auth: { terminal: true } } : {}),
		...(capabilities?.elicitation ? { elicitation: capabilities.elicitation } : {}),
		// Compaction updates are baseline in v2 (no client capability).
		session: { compaction: {} },
		// Kimchi's `_meta["kimchi.dev"]` opt-ins keep their meaning on v2.
		...(capabilities?._meta ? { _meta: capabilities._meta } : {}),
	}
}

function toV1McpServers(servers: acp.McpServer[] | undefined): V1.McpServer[] {
	// assertSupportedMcpServers already rejected anything but stdio/http.
	return (servers ?? []).flatMap((server): V1.McpServer[] => {
		if (server.type === "http") {
			const { type: _type, headers, ...rest } = server as acp.McpServerHttp & { type: "http" }
			return [{ ...rest, type: "http", headers: headers ?? [] }]
		}
		if (server.type === "stdio") {
			const { type: _type, args, env, ...rest } = server as acp.McpServerStdio & { type: "stdio" }
			return [{ ...rest, args: args ?? [], env: env ?? [] }]
		}
		return []
	})
}

function toV2PermissionRequest(request: V1.RequestPermissionRequest): acp.RequestPermissionRequest {
	const toolCall = toV2ToolCallUpdate(request.toolCall)
	return {
		sessionId: request.sessionId,
		// v1 prompts carried their copy in the tool call title.
		title: request.toolCall.title ?? "Permission required",
		subject: { type: "tool_call", toolCall },
		options: request.options,
		...(request._meta ? { _meta: request._meta } : {}),
	}
}

/** v2 string properties have no `pattern` (the agent validates submitted values itself). */
function stripStringPatterns(params: unknown): unknown {
	if (!params || typeof params !== "object") return params
	const request = params as { requestedSchema?: { properties?: Record<string, unknown> } }
	const properties = request.requestedSchema?.properties
	if (!properties) return params
	const stripped = Object.fromEntries(
		Object.entries(properties).map(([key, value]) => {
			if (value && typeof value === "object" && "pattern" in value) {
				const { pattern: _pattern, ...rest } = value as Record<string, unknown>
				return [key, rest]
			}
			return [key, value]
		}),
	)
	return { ...request, requestedSchema: { ...request.requestedSchema, properties: stripped } }
}

function sessionIdOf(params: unknown): string | undefined {
	if (!params || typeof params !== "object") return undefined
	const sessionId = (params as { sessionId?: unknown }).sessionId
	return typeof sessionId === "string" ? sessionId : undefined
}

function toRpcError(error: unknown): acp.Error {
	if (error instanceof acp.RequestError) {
		return { code: error.code, message: error.message, ...(error.data !== undefined ? { data: error.data } : {}) }
	}
	return { code: -32603, message: error instanceof Error ? error.message : String(error) }
}
