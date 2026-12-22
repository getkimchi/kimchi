import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { notifyUser } from "../../utils/notify-user.js"
import { TeleportRefusal } from "../teleport/commands/errors.js"
import { ensureIncludeDirective, syncSshConfig } from "../teleport/ssh-config/sync.js"
import { isRemoteWorkspaceAvailable } from "./availability.js"
import { buildContext } from "./context.js"
import { runRemoteWorkspace } from "./flow.js"
import { createRemoteWorkspaceService } from "./service.js"

export const COMMAND_DESCRIPTION = "Access remote workspaces and their kimchi sessions"
export const NOT_TUI_MESSAGE = "/remote-workspaces needs the interactive terminal."
export const NO_CREDENTIALS_MESSAGE = "Sign in first: run /login."

/** TUI only: ACP does not advertise this command (its command list is fixed). */
export default function remoteWorkspaceExtension(pi: ExtensionAPI): void {
	if (!isRemoteWorkspaceAvailable()) return
	pi.registerCommand("remote-workspaces", {
		description: COMMAND_DESCRIPTION,
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				notifyUser(ctx, NOT_TUI_MESSAGE, "error")
				return
			}
			const tctx = buildContext(ctx)
			if (!tctx.credentials.token) {
				ctx.ui.notify(NO_CREDENTIALS_MESSAGE, "error")
				return
			}
			const service = createRemoteWorkspaceService({
				credentials: () => tctx.credentials,
				endpoint: tctx.endpoint,
				// Users may `ssh <alias>` into a workspace, so keep the aliases current.
				onListed: async (workspaces) => {
					await ensureIncludeDirective(tctx, { quiet: true })
					await syncSshConfig(workspaces, tctx, { quiet: true })
				},
			})
			try {
				await runRemoteWorkspace(tctx, service, (channel, payload) => pi.events.emit(channel, payload))
			} catch (err) {
				// A refusal was already shown to the user.
				if (err instanceof TeleportRefusal) return
				ctx.ui.notify(err instanceof Error ? err.message : String(err), "error")
			}
		},
	})
}
