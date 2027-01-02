import { basename } from "node:path"
import { readGitToken } from "../../../config.js"
import { authenticateWorkspace } from "../../../sandbox/cloud/auth.js"
import { waitForWorkspaceReady } from "../../../sandbox/cloud/readiness.js"
import { RemoteAuthError, type WorkspaceCredentials } from "../../../sandbox/cloud/types.js"
import { getGitRemoteHost } from "../../../sandbox/git-credentials.js"
import { WorkerClient } from "../../../sandbox/worker/client.js"
import { sanitizeTerminalDisplayText } from "../../../utils/terminal-text.js"
import { getSideChatHost, missingHarnessMembers } from "../../side-chat/harness.js"
import { SANDBOX_USER } from "../provisioning/constants.js"
import { provisionGitCredential } from "../provisioning/git-provision.js"
import { buildProxyCommand } from "../provisioning/proxy-command.js"
import { buildSshProxyEnv } from "../provisioning/sandbox-ssh.js"
import type { TeleportContext } from "../types.js"
import { createTeleportProgress } from "../ui/progress.js"
import { runChildWithTTYHandoff as runChildWithTTYHandoffImpl } from "../ui/tty-handoff.js"
import { authFailureMessage, info, refuse, warn } from "./errors.js"
import { resolveWorkspaceRef } from "./workspace-ref.js"

type RunChildFn = typeof runChildWithTTYHandoffImpl

export interface RunTerminalInternals {
	_runChildWithTTYHandoff?: RunChildFn
}

export interface RunTerminalOptions extends RunTerminalInternals {
	/** Lets another command keep its own name on the progress overlay. */
	progressTitle?: string
	/** The caller-supplied workspace name, preferred over the resolved name for connecting and closing lines. */
	workspaceName?: string
	/** Called just before ssh takes the terminal. */
	onConnecting?: () => void
}

const USAGE_HINT = "Usage: /terminal <workspace>"
const INTERACTIVE_ONLY = "/terminal needs the interactive terminal."

function cleanWorkspaceLabel(name: string | undefined): string {
	return sanitizeTerminalDisplayText(name ?? "")
		.replace(/\p{Cf}/gu, "")
		.replace(/\s+/g, " ")
		.trim()
}

export async function runTerminal(
	rawArgs: string,
	ctx: TeleportContext,
	options: RunTerminalOptions = {},
): Promise<void> {
	const runChild = options._runChildWithTTYHandoff ?? runChildWithTTYHandoffImpl

	const tokens = rawArgs.trim().split(/\s+/).filter(Boolean)
	if (tokens.length > 1) {
		refuse(ctx, USAGE_HINT)
	}
	const rawRef = tokens[0]

	// ssh needs the real TTY, which only the interactive TUI can hand over.
	if (ctx.mode !== "tui") {
		refuse(ctx, INTERACTIVE_ONLY)
	}
	const tui = getSideChatHost()?.ui
	if (!tui) {
		// The TUI comes from the side-chat harness, so an incompatible pi hides a live TUI.
		const missing = missingHarnessMembers()
		if (missing.length > 0) {
			refuse(
				ctx,
				`/terminal cannot reach the Kimchi screen in this build (missing ${missing.join(", ")}). Update kimchi.`,
			)
		}
		refuse(ctx, INTERACTIVE_ONLY)
	}

	if (!ctx.credentials.token) {
		refuse(ctx, "No credentials configured. Run `kimchi` and sign in (API key or SSO).")
	}

	const workspace = await resolveWorkspaceRef(ctx, rawRef, {
		onEmpty: { kind: "refuse", message: `${USAGE_HINT} — no workspaces available.` },
	})
	const workspaceId = workspace.id

	const description = workspace.name ?? (basename(ctx.cwd) || "kimchi")

	const progress = createTeleportProgress(ctx.ui, {
		title: options.progressTitle ?? "Remote Session",
		activityLabel: "Resuming remote workspace",
	})
	let creds: WorkspaceCredentials
	try {
		progress.step("Authenticating")
		try {
			creds = await authenticateWorkspace(workspaceId, ctx.credentials, description, { endpoint: ctx.endpoint })
		} catch (err) {
			if (err instanceof RemoteAuthError) {
				refuse(ctx, `Authentication failed for ${workspaceId}: ${err.message}`, err)
			}
			refuse(ctx, authFailureMessage(err), err)
		}
		progress.complete("Authenticated")

		// Resume/restore only starts initialization. Wait until the worker is
		// routable before provisioning credentials or starting SSH (which exits
		// with a bare 255 while the pod is still asleep).
		progress.step("Preparing sandbox")
		try {
			await waitForWorkspaceReady({
				wsUrl: creds.wsUrl,
				connectToken: creds.connectToken,
				signal: ctx.signal,
			})
		} catch (err) {
			refuse(ctx, `Sandbox never became ready: ${err instanceof Error ? err.message : String(err)}`, err)
		}
		progress.complete("Sandbox ready")
	} finally {
		// Close the overlay before handing the TTY to SSH, and on every refusal.
		progress.stop()
	}

	const gitHost = await getGitRemoteHost(ctx.cwd)
	if (gitHost) {
		const gitToken = readGitToken(gitHost, ctx.configPath)
		if (gitToken) {
			try {
				await provisionGitCredential(new WorkerClient(creds), { gitHost, gitToken }, ctx.signal)
			} catch (err) {
				warn(ctx, `Could not configure git credentials on sandbox: ${err instanceof Error ? err.message : String(err)}`)
			}
		}
	}

	const proxyCommand = buildProxyCommand()
	const sshArgs = [
		"-o",
		`ProxyCommand=${proxyCommand}`,
		"-o",
		"StrictHostKeyChecking=no",
		"-o",
		"UserKnownHostsFile=/dev/null",
		"-o",
		"LogLevel=ERROR",
		`${SANDBOX_USER}@${creds.host}`,
	]
	const env: NodeJS.ProcessEnv = {
		...process.env,
		...buildSshProxyEnv({ credentials: ctx.credentials }),
	}

	const label =
		cleanWorkspaceLabel(options.workspaceName) || cleanWorkspaceLabel(workspace.name) || workspaceId.slice(0, 8)
	info(ctx, `Connecting to ${label}…`)
	options.onConnecting?.()
	let code = 0
	try {
		code = await runChild({
			cmd: "ssh",
			args: sshArgs,
			env,
			signal: ctx.signal,
			tui,
		})
	} catch (err) {
		refuse(ctx, `Failed to launch ssh: ${err instanceof Error ? err.message : String(err)}`)
	}
	// 130 (SIGINT) and 143 (SIGTERM) are normal ways to leave an interactive shell.
	// The closing line replaces "Connecting to …" as the last line on screen.
	if (code === 0 || code === 130 || code === 143) {
		info(ctx, `Left ${label}.`)
	} else if (code === 255) {
		warn(ctx, `ssh exited with code ${code}.`)
	} else {
		info(ctx, `Left ${label} (exit ${code}).`)
	}
}
