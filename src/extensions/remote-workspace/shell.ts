import { runTerminal } from "../teleport/commands/terminal.js"
import type { TeleportContext } from "../teleport/types.js"
import { PROGRESS_TITLE } from "./new-session.js"
import type { WorkspaceTarget } from "./service.js"

/** runTerminal already wakes the workspace, waits until it is ready and shows progress. */
export async function openShell(
	ctx: TeleportContext,
	target: WorkspaceTarget,
	onConnecting?: () => void,
): Promise<void> {
	await runTerminal(target.id, ctx, { progressTitle: PROGRESS_TITLE, workspaceName: target.name, onConnecting })
}
