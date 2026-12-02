import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import { resolveGatewayCredentials } from "../../auth/gateway-credentials.js"
import { loadConfig } from "../../config.js"
import { notifyUser } from "../../utils/notify-user.js"
import { isWindows } from "../../utils/os-metadata.js"
import { isInSandboxCluster } from "../../utils/sandbox.js"
import { getTeleportArgumentCompletions } from "./commands/args.js"
import { TeleportRefusal } from "./commands/errors.js"
import { runRemoteSessions } from "./commands/remote-sessions.js"
import { runSshConfig } from "./commands/ssh-config.js"
import { runSync } from "./commands/sync.js"
import { runTeleport } from "./commands/teleport.js"
import { runTerminal } from "./commands/terminal.js"
import type { TeleportContext } from "./types.js"

type CommandFn = (args: string, ctx: TeleportContext) => Promise<void>

function makeHandler(run: CommandFn) {
	return async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
		// Same credential resolution as every other harness caller: configured
		// key first, then the SSO credential in auth.json. The whole credential
		// travels on, because the SSO org header picks the org verifyKey reports.
		const tctx: TeleportContext = {
			credentials: resolveGatewayCredentials(loadConfig()),
			endpoint: process.env.KIMCHI_REMOTE_ENDPOINT,
			cwd: ctx.cwd,
			signal: ctx.signal,
			mode: ctx.mode,
			hasUI: ctx.hasUI,
			ui: ctx.ui,
			sessionFile: ctx.sessionManager.getSessionFile(),
			getContextUsage: () => ctx.getContextUsage(),
		}
		try {
			await run(args, tctx)
		} catch (err) {
			if (err instanceof TeleportRefusal) return
			const message = err instanceof Error ? err.message : String(err)
			notifyUser(ctx, message, "error")
		}
	}
}

export default function teleportExtension(pi: ExtensionAPI): void {
	// Teleport spawns/connects into sandbox workspaces from a local machine; it has
	// no meaning inside a sandbox worker, so disable it there.
	if (isInSandboxCluster() || isWindows()) {
		return
	}
	pi.registerCommand("teleport", {
		description:
			"Teleport to a remote workspace: /teleport [name], /teleport --allow-dirty, /teleport --force, /teleport --workspace <id>, /teleport --git-repo <url> --branch <branch>, /teleport --fast",
		getArgumentCompletions: (prefix) => getTeleportArgumentCompletions(prefix),
		handler: makeHandler(runTeleport),
	})
	pi.registerCommand("terminal", {
		description: "Open a raw SSH shell into a sandbox workspace",
		handler: makeHandler(runTerminal),
	})
	pi.registerCommand("sync", {
		description: "Sync files between local and sandbox workspace",
		handler: makeHandler(runSync),
	})
	pi.registerCommand("remote-sessions", {
		description: "Browse workspaces and their kimchi sessions",
		handler: makeHandler(runRemoteSessions),
	})
	pi.registerCommand("ssh-config", {
		description: "Refresh ~/.config/kimchi/ssh_config from your workspaces",
		handler: makeHandler(runSshConfig),
	})
}
