import { LIVE_WORKSPACE_STATUSES, listWorkspaces } from "../../../sandbox/cloud/workspaces.js"
import { resolveSshConfigPaths } from "../ssh-config/paths.js"
import { ensureIncludeDirective, syncSshConfig } from "../ssh-config/sync.js"
import type { TeleportContext } from "../types.js"
import { info, refuse, status } from "./errors.js"

export async function runSshConfig(_args: string, ctx: TeleportContext): Promise<void> {
	if (!ctx.credentials.token) {
		refuse(ctx, "No credentials configured. Run `kimchi` and sign in (API key or SSO).")
	}

	status(ctx, "Refreshing ssh_config…")
	try {
		// A deleted workspace cannot be reached, so an alias for it would only fail.
		const workspaces = await listWorkspaces(ctx.credentials, {
			endpoint: ctx.endpoint,
			signal: ctx.signal,
			statuses: LIVE_WORKSPACE_STATUSES,
		})
		await ensureIncludeDirective(ctx)
		await syncSshConfig(workspaces, ctx)
		const paths = resolveSshConfigPaths()
		const provisioned = workspaces.filter((w) => typeof w.host === "string" && w.host.length > 0).length
		info(ctx, `Wrote ${provisioned} host entr${provisioned === 1 ? "y" : "ies"} to ${paths.managedFile}`)
	} catch (err) {
		refuse(ctx, `Could not refresh ssh_config: ${err instanceof Error ? err.message : String(err)}`)
	} finally {
		status(ctx, undefined)
	}
}
