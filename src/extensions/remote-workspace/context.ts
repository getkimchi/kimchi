import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import { type BearerCredentials, resolveGatewayCredentials } from "../../auth/gateway-credentials.js"
import { loadConfig } from "../../config.js"
import { refFromModel } from "../../shared/model-ref.js"
import { getPermissionMode } from "../permissions/mode-controller.js"
import type { TeleportContext } from "../teleport/types.js"

export function freshCredentials(): BearerCredentials {
	return resolveGatewayCredentials(loadConfig())
}

/**
 * The teleport helpers take a TeleportContext. Its `credentials` is a getter
 * here: the command can stay open for a long time, and each read must see a
 * token the main session refreshed meanwhile.
 */
export function buildContext(ctx: ExtensionCommandContext): TeleportContext {
	return {
		get credentials() {
			return freshCredentials()
		},
		endpoint: process.env.KIMCHI_REMOTE_ENDPOINT,
		cwd: ctx.cwd,
		signal: ctx.signal,
		mode: ctx.mode,
		ui: ctx.ui,
		sessionFile: ctx.sessionManager.getSessionFile(),
		getContextUsage: () => ctx.getContextUsage(),
		getPermissionMode: () => getPermissionMode(ctx.sessionManager.getSessionId())?.mode,
		getModel: () => (ctx.model ? refFromModel(ctx.model) : undefined),
	}
}
