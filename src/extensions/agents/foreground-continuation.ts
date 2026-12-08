import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { getBackgroundRunsPermitted } from "../bash-background/session-policy.js"
import { backgroundNotificationsReachUser } from "../prompt-construction/session-user-loop.js"
import type { AgentRecord } from "./personas/types.js"

export interface ForegroundJoinGate {
	/** Active non-opted foreground work that still needs its result delivered
	 * in the original prompt. Cancelled generations are excluded. */
	hasPending: () => boolean
	/** May this eligible child's terminal result be delivered in the held prompt?
	 * Deliberately independent of the latest model stop reason. */
	shouldDeliver: (record: AgentRecord) => boolean
	/** Retire automatic continuation for a cancelled or failed prompt, not its children. */
	cancel: () => void
}

// Use the extension contract's actual session-manager type and object identity.
// AgentSession's mutable manager is a subtype of this read-only view.
type ForegroundJoinSessionManager = ExtensionContext["sessionManager"]

// This bridge is internal to the harness. A WeakMap keeps independent ACP
// sessions isolated; none of this state is put on the protocol wire.
const foregroundJoinGates = new WeakMap<ForegroundJoinSessionManager, ForegroundJoinGate>()

export function registerForegroundJoinGate(
	sessionManager: ForegroundJoinSessionManager,
	gate: ForegroundJoinGate,
): void {
	foregroundJoinGates.set(sessionManager, gate)
}

export function getForegroundJoinGate(sessionManager: ForegroundJoinSessionManager): ForegroundJoinGate | undefined {
	return foregroundJoinGates.get(sessionManager)
}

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
