import { runTerminal } from "../teleport/commands/terminal.js"
import type { TeleportContext } from "../teleport/types.js"
import type { WorkspaceTarget } from "./service.js"

/** runTerminal already wakes the workspace, waits until it is ready and shows progress. */
export async function openShell(ctx: TeleportContext, target: WorkspaceTarget): Promise<void> {
	await runTerminal(target.id, ctx)
}
