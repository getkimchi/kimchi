import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { getBackgroundRunsPermitted } from "../bash-background/session-policy.js"
import { backgroundNotificationsReachUser } from "../prompt-construction/session-user-loop.js"

/** May a foreground Agent's completion wake its parent after the parent turn
 * yields to queued input? TUI and ACP clients that opted into background runs
 * can both represent that continuation. Every other session must deliver the
 * result before its original prompt completes.
 *
 * The flag is a process-level RPC/ACP permission, not a description of the
 * current session. Keep the mode check so a headless json/print session never
 * inherits it. backgroundNotificationsReachUser covers TUI independently. */
export function canWakeForegroundCompletionAfterTurn(ctx: Pick<ExtensionContext, "mode">): boolean {
	return backgroundNotificationsReachUser(ctx.mode) || (ctx.mode === "rpc" && getBackgroundRunsPermitted())
}
