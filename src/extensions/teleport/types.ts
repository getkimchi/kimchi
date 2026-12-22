import type { ContextUsage, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import type { BearerCredentials } from "../../auth/gateway-credentials.js"
import type { PermissionMode } from "../permissions/types.js"

export const STATUS_KEY = "teleport"

export interface TeleportContext {
	/** Bearer plus SSO org; the org header picks the org for SSO users. */
	credentials: BearerCredentials
	endpoint?: string
	cwd: string
	configPath?: string
	signal?: AbortSignal
	/** Run mode; only "tui" owns a terminal that a command can hand to a child. */
	mode: ExtensionCommandContext["mode"]
	ui: ExtensionCommandContext["ui"]
	/** Path to the local harness session.jsonl, if a session is active. */
	sessionFile?: string
	/**
	 * Live context-usage probe for the active session (same data as the footer).
	 * `tokens` is null right after compaction, until the next LLM response.
	 */
	getContextUsage?: () => ContextUsage | undefined
	/** Permission mode in effect in the local session now. A function, because the user can change it. */
	getPermissionMode?: () => PermissionMode | undefined
	/** Model of the local session now. A function, because the user can change it. */
	getModel?: () => string | undefined
}
