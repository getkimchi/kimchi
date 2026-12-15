import type { CustomEntry, SessionManager } from "@earendil-works/pi-coding-agent"
import { PARENT_SESSION_ID_ENV_KEY } from "../agents/manager/constants.js"
import type { LoadedConfig } from "./config.js"
import { PERMISSIONS_ENV_KEY } from "./constants.js"
import { PERMISSION_MODE_SESSION_ENTRY_TYPE, parseModeString, resolveMode } from "./mode.js"
import {
	getSessionPermissionFlagController,
	registerSessionPermissionFlagController,
	unregisterSessionPermissionFlagController,
} from "./mode-controller-registry.js"
import { clampMode, isModeAllowed } from "./policy.js"
import type { SessionRestoreOrigin } from "./session-restore-origin.js"
import type {
	PermissionMode,
	PermissionModeState,
	SessionPermissionFlagChanges,
	SessionPermissionFlagController,
} from "./types.js"

export interface InitialPermissionModeResolution {
	state: PermissionModeState
	requested: PermissionMode
	/** True only for an allowed CLI/env/config/persisted/user-runtime request. */
	explicit: boolean
	foreignYoloDowngraded: boolean
}

export interface InitialPermissionModeRegistration {
	sessionId: string
	resolution: InitialPermissionModeResolution
}

// MULTI-OWNER slots: concurrent same-id attaches must not displace or evict
// each other's records. Registrations push; removals require the exact object.
const initialPermissionModes = new Map<string, InitialPermissionModeRegistration[]>()

export function recordInitialPermissionMode(
	sessionId: string,
	resolution: InitialPermissionModeResolution,
): InitialPermissionModeRegistration {
	const registration = { sessionId, resolution }
	const registrations = initialPermissionModes.get(sessionId) ?? []
	registrations.push(registration)
	initialPermissionModes.set(sessionId, registrations)
	return registration
}

export function getInitialPermissionMode(sessionId: string): InitialPermissionModeResolution | undefined {
	const registrations = initialPermissionModes.get(sessionId)
	return registrations?.[registrations.length - 1]?.resolution
}

export function clearInitialPermissionMode(sessionId: string, expected: InitialPermissionModeRegistration): void {
	const registrations = initialPermissionModes.get(sessionId)
	if (!registrations) return
	const index = registrations.lastIndexOf(expected)
	if (index < 0) return
	registrations.splice(index, 1)
	if (registrations.length === 0) initialPermissionModes.delete(sessionId)
}

/**
 * Create a session-scoped permission mode controller.
 * Each agent/subagent session gets its own controller, isolating mode changes
 * from other sessions while still respecting initial CLI flag/env values.
 */
export function createSessionPermissionFlagController(initialFlags: {
	mode: PermissionModeState
}): SessionPermissionFlagController {
	let mode = initialFlags.mode
	const listeners = new Set<(changes: SessionPermissionFlagChanges) => void>()

	return {
		getMode: () => mode,
		setMode: (newMode, skipNotify) => {
			// Policy backstop: a disallowed mode is never applied to a session.
			if (!isModeAllowed(newMode.mode)) return
			mode = newMode
			if (!skipNotify) {
				for (const _l of listeners) _l({ mode })
			}
		},
		subscribe: (listener) => {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
	}
}

export function getPermissionModeEnvKey(sessionId: string): string {
	return `${PERMISSIONS_ENV_KEY}_${sessionId}`
}

function setPermissionModeEnv(sessionId: string, mode: PermissionMode): void {
	process.env[getPermissionModeEnvKey(sessionId)] = mode
}

export function clearPermissionModeEnv(sessionId: string): void {
	Reflect.deleteProperty(process.env, getPermissionModeEnvKey(sessionId))
}

export function setPermissionMode(sessionId: string, mode: PermissionModeState, skipNotify?: boolean): void {
	// Org-policy clamp: the env/controller record the nearest allowed mode.
	const effective = isModeAllowed(mode.mode) ? mode : { ...mode, mode: clampMode(mode.mode) }
	const sessionController = getSessionPermissionFlagController(sessionId)
	if (sessionController) {
		sessionController.setMode(effective, skipNotify)
	} else {
		const controller = createSessionPermissionFlagController({ mode: effective })
		registerSessionPermissionFlagController(sessionId, controller)
	}
	setPermissionModeEnv(sessionId, effective.mode)
}

/**
 * Returns the current permission mode for the given sessionId.
 * Returns undefined if no persisted mode is found for the session.
 */
export function getPermissionMode(sessionId: string): PermissionModeState | undefined {
	const sessionController = getSessionPermissionFlagController(sessionId)
	if (sessionController) {
		return sessionController.getMode()
	}
	const envKey = getPermissionModeEnvKey(sessionId)
	const mode = parseModeString(process.env[envKey])
	if (mode) {
		// Runtime because this env is keyed by session id which is a runtime setting
		const state: PermissionModeState = { mode, initiatedBy: "user", source: "runtime" }
		setPermissionMode(sessionId, state)
		return state
	}
	return undefined
}

// Session files can share an ID, for example a shared copy that was sent back.
const liveModeFiles = new WeakMap<SessionPermissionFlagController, string | undefined>()

/** Record which session file the live mode of this session ID was set for. */
export function bindPermissionModeToFile(sessionId: string, sessionFile: string | undefined): void {
	const controller = getSessionPermissionFlagController(sessionId)
	if (controller) liveModeFiles.set(controller, sessionFile)
}

/** Drop a live mode that was set for another session file with the same ID. */
export function dropPermissionModeOfOtherFile(sessionId: string, sessionFile: string | undefined): void {
	const controller = getSessionPermissionFlagController(sessionId)
	if (!controller || !liveModeFiles.has(controller) || liveModeFiles.get(controller) === sessionFile) return
	unregisterSessionPermissionFlagController(sessionId)
	clearPermissionModeEnv(sessionId)
}

/**
 * Read the last persisted permission_mode entry from session entries.
 * Returns undefined if no entry is found.
 */
export function getPersistedPermissionMode(
	sessionManager: Pick<SessionManager, "getEntries">,
	filterBy?: (state: PermissionModeState) => boolean,
): PermissionModeState | undefined {
	const entries = sessionManager.getEntries()
	for (let i = entries.length - 1; i >= 0; i--) {
		const item = entries[i]
		if (item.type !== "custom" || item.customType !== PERMISSION_MODE_SESSION_ENTRY_TYPE) continue
		const data = (item as CustomEntry<PermissionModeState>).data
		if (!data || (filterBy && !filterBy(data))) continue
		return data
	}
	return undefined
}

/**
 * Append a permission_mode custom entry if its mode or owner differs from the
 * last logged value, including entries written by older harness versions.
 * Comparing only the mode would swallow a user override that changes ownership
 * without changing the effective mode.
 * Returns true when a new entry was written.
 */
export function persistPermissionModeIfChanged(
	sessionManager: Pick<SessionManager, "getEntries">,
	appendEntry: (customType: string, data: PermissionModeState) => void,
	mode: PermissionModeState,
	reason?: PermissionModeState["reason"],
): boolean {
	const lastLogged = getPersistedPermissionMode(sessionManager)
	if (lastLogged?.mode === mode.mode && lastLogged.initiatedBy === mode.initiatedBy) return false
	appendEntry(PERMISSION_MODE_SESSION_ENTRY_TYPE, reason ? { ...mode, reason } : mode)
	return true
}

/**
 * Resolve the initial permission mode for a session using the full precedence
 * chain: runtime controller (including inherited parent mode) > CLI flag >
 * env var > persisted session log > config default > built-in default. ACP
 * has no CLI flag input, so callers there always pass `undefined` for it.
 *
 * Subagents/delegated sessions inherit the parent session's current mode via
 * the parent's per-session env key; that inherited value is treated as runtime
 * state so it outranks the child session's own log.
 */
export function resolveInitialPermissionMode(
	sessionManager: Pick<SessionManager, "getSessionId" | "getEntries">,
	permissionsEnvFlag: string | undefined,
	cliFlag: PermissionMode | undefined,
	config: LoadedConfig,
	origin: SessionRestoreOrigin = "kimchi-owned",
): PermissionModeState {
	return resolveInitialPermissionModeDetailed(sessionManager, permissionsEnvFlag, cliFlag, config, origin).state
}

/**
 * Same resolution as resolveInitialPermissionMode, plus the pre-clamp mode so
 * callers can tell the user when the org policy silently downgraded their
 * requested startup mode (CLI flag, env, persisted entry, config default).
 */
export function resolveInitialPermissionModeDetailed(
	sessionManager: Pick<SessionManager, "getSessionId" | "getEntries">,
	permissionsEnvFlag: string | undefined,
	cliFlag: PermissionMode | undefined,
	config: LoadedConfig,
	origin: SessionRestoreOrigin = "kimchi-owned",
): InitialPermissionModeResolution {
	const sessionId = sessionManager.getSessionId()
	const runtimeMode = getPermissionMode(sessionId)

	// Subagents inherit the parent session's current mode via the parent's
	// per-session env key. Treat that inherited value as runtime state so it
	// outranks the subagent's own session log.
	const parentSessionId = process.env[PARENT_SESSION_ID_ENV_KEY]
	const inheritedMode = parentSessionId
		? parseModeString(process.env[getPermissionModeEnvKey(parentSessionId)])
		: undefined
	const effectiveRuntime =
		runtimeMode ?? (inheritedMode ? { mode: inheritedMode, source: "runtime", initiatedBy: "user" } : undefined)

	// Historical V1 elevations are inert on replay; the previous user-owned
	// mode, if any, is the only persisted mode that may initialize a session.
	const persistedMode = getPersistedPermissionMode(sessionManager, (state) => state.initiatedBy === "user")
	const omitForeignYolo = origin === "foreign" && persistedMode?.mode === "yolo"
	const resolved = resolveMode({
		runtime: effectiveRuntime,
		flag: cliFlag,
		env: permissionsEnvFlag,
		persisted: omitForeignYolo ? undefined : persistedMode,
		config: config.config.defaultMode,
	})
	// Org-policy clamp: a disallowed initial mode (CLI flag, env, persisted entry,
	// config default) starts clamped to the nearest allowed mode. A clamped result
	// is not an explicit choice of that effective mode.
	const effectiveMode = clampMode(resolved.mode)
	const requestedByUser =
		resolved.source === "flag" ||
		resolved.source === "env" ||
		(resolved.source === "runtime" && resolved.initiatedBy === "user") ||
		(resolved.source === "config" && config.defaultModeConfigured === true)
	return {
		state: { ...resolved, mode: effectiveMode, initiatedBy: "user" },
		requested: resolved.mode,
		explicit: requestedByUser && resolved.mode === effectiveMode,
		foreignYoloDowngraded: omitForeignYolo && resolved.source === "config" && effectiveMode !== "yolo",
	}
}
