import { basename } from "node:path"
import { readGitToken } from "../../../config.js"
import { authenticateWorkspace } from "../../../sandbox/cloud/auth.js"
import { waitForWorkspaceReady } from "../../../sandbox/cloud/readiness.js"
import { RemoteAuthError, type WorkspaceCredentials } from "../../../sandbox/cloud/types.js"
import { getGitRemoteHost } from "../../../sandbox/git-credentials.js"
import { WorkerClient } from "../../../sandbox/worker/client.js"
import { getSideChatHost, missingHarnessMembers } from "../../side-chat/harness.js"
import { SANDBOX_USER } from "../provisioning/constants.js"
import { provisionGitCredential } from "../provisioning/git-provision.js"
import { buildProxyCommand } from "../provisioning/proxy-command.js"
import { buildSshProxyEnv } from "../provisioning/sandbox-ssh.js"
import type { TeleportContext } from "../types.js"
import { type HandoffTui, runChildWithTTYHandoff as runChildWithTTYHandoffImpl } from "../ui/tty-handoff.js"
import { authFailureMessage, info, readyFailureMessage, refuse, status, warn } from "./errors.js"
import { resolveWorkspaceRef } from "./workspace-ref.js"

type RunChildFn = typeof runChildWithTTYHandoffImpl

export interface RunTerminalInternals {
	_runChildWithTTYHandoff?: RunChildFn
	_getTui?: () => HandoffTui | undefined
}

const USAGE_HINT = "Usage: /terminal <workspace>"
const INTERACTIVE_ONLY = "/terminal needs the interactive terminal."
// ssh's own failures (connection, auth, proxy) exit 255; a remote shell's code passes through.
const SSH_ERROR_EXIT = 255

export async function runTerminal(
	rawArgs: string,
	ctx: TeleportContext,
	internals: RunTerminalInternals = {},
): Promise<void> {
	const runChild = internals._runChildWithTTYHandoff ?? runChildWithTTYHandoffImpl

	const tokens = rawArgs.trim().split(/\s+/).filter(Boolean)
	if (tokens.length > 1) {
		refuse(ctx, USAGE_HINT)
	}
	const rawRef = tokens[0]

	// ssh needs the real TTY, which only the interactive TUI can hand over.
	if (ctx.mode !== "tui") {
		refuse(ctx, INTERACTIVE_ONLY)
	}
	const tui = internals._getTui ? internals._getTui() : getSideChatHost()?.ui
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

	status(ctx, "Authenticating SSH…")
	let creds: WorkspaceCredentials
	try {
		creds = await authenticateWorkspace(workspaceId, ctx.credentials, description, { endpoint: ctx.endpoint })
	} catch (err) {
		if (err instanceof RemoteAuthError) {
			refuse(ctx, `Authentication failed for ${workspaceId}: ${err.message}`)
		}
		refuse(ctx, authFailureMessage(err))
	}

	// Auth resumes a hibernated workspace but does not wait for it, and ssh fails until it is up.
	status(ctx, "Waiting for the sandbox…")
	try {
		await waitForWorkspaceReady({
			wsUrl: creds.wsUrl,
			connectToken: creds.connectToken,
			signal: ctx.signal,
			onTick: ({ elapsedMs, lastError }) => {
				if (lastError) status(ctx, `Waking the sandbox… ${Math.round(elapsedMs / 1000)}s`)
			},
		})
	} catch (err) {
		refuse(ctx, readyFailureMessage(err))
	}
	status(ctx, undefined)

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

	info(ctx, `Connecting to ${workspaceId.slice(0, 8)}…`)
	let code = 0
	try {
		code = await runChild({
			cmd: "ssh",
			args: sshArgs,
			env,
			// No abort signal: it belongs to the agent turn, and ending a turn
			// must not close the user's shell.
			tui,
			// ssh prints why it failed on the child screen, which closes when ssh exits.
			holdScreen: (exitCode) =>
				exitCode === SSH_ERROR_EXIT ? "ssh failed. Press any key to return to Kimchi." : undefined,
		})
	} catch (err) {
		refuse(ctx, `Failed to launch ssh: ${err instanceof Error ? err.message : String(err)}`)
	}
	// 130 (SIGINT) and 143 (SIGTERM) are the normal ways to leave an interactive
	// shell (Ctrl-C / Ctrl-D), so don't warn on them — only on genuine failures.
	if (code !== 0 && code !== 130 && code !== 143) {
		warn(ctx, `ssh exited with code ${code}.`)
	}
}
