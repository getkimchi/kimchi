import type { TeleportContext } from "../../teleport/types.js"
import { consoleWorkspacesUrl } from "../console-urls.js"
import { openUrlWithFallback } from "../open-url.js"
import type { RemoteWorkspaceService, WorkspaceTarget } from "../service.js"

export type CreateWizardOutcome =
	| { kind: "cancelled" }
	/** The console was opened; nothing was created here. */
	| { kind: "handed-off" }
	| { kind: "created"; workspace: WorkspaceTarget; next: "session" | "shell" | "done" }

/**
 * Seam for creating a workspace. For now it hands off to the console; the
 * in-terminal wizard replaces this body and keeps the signature.
 */
export async function openCreateWizard(
	ctx: TeleportContext,
	service: RemoteWorkspaceService,
	opts: { firstWorkspace: boolean },
): Promise<CreateWizardOutcome> {
	const { orgId } = await service.identity()
	await openUrlWithFallback(ctx.ui, consoleWorkspacesUrl(orgId), {
		what: "the Kimchi console",
		lead: opts.firstWorkspace ? "You have no remote workspaces yet." : undefined,
		next: "Create the workspace in the console, then run /remote-workspace again.",
	})
	return { kind: "handed-off" }
}
