import { basename } from "node:path"
import { isKeyRelease, Key, matchesKey } from "@earendil-works/pi-tui"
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
import { mountInlineProgress } from "../ui/progress-row.js"
import { type HandoffTui, runChildWithTTYHandoff as runChildWithTTYHandoffImpl } from "../ui/tty-handoff.js"
import { authFailureMessage, info, readyFailureMessage, refuse, warn } from "./errors.js"
import { resolveWorkspaceRef } from "./workspace-ref.js"

type RunChildFn = typeof runChildWithTTYHandoffImpl

export interface RunTerminalInternals {
	_runChildWithTTYHandoff?: RunChildFn
	_getTui?: () => HandoffTui | undefined
}

const USAGE_HINT = "Usage: /terminal <workspace>"
const INTERACTIVE_ONLY = "/terminal needs the interactive terminal."
const ALREADY_OPEN = "/terminal is already open or starting."
const CANCEL_HINT = "· Esc to cancel"
const PROGRESS_WIDGET_KEY = "kimchi-terminal-progress"
const CANCELLED = "/terminal cancelled."
// ssh's own failures (connection, auth, proxy) exit 255; a remote shell's code passes through.
const SSH_ERROR_EXIT = 255

// pi runs commands one at a time while idle, but at once during an agent turn,
// so a second /terminal can start while the first one waits or runs.
let terminalBusy = false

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

	if (terminalBusy) {
		refuse(ctx, ALREADY_OPEN)
	}
	terminalBusy = true
	try {
		await openTerminal(rawRef, ctx, tui, runChild)
	} finally {
		terminalBusy = false
	}
}

async function openTerminal(
	rawRef: string | undefined,
	ctx: TeleportContext,
	tui: HandoffTui,
	runChild: RunChildFn,
): Promise<void> {
	if (!ctx.credentials.token) {
		refuse(ctx, "No credentials configured. Run `kimchi` and sign in (API key or SSO).")
	}

	const workspace = await resolveWorkspaceRef(ctx, rawRef, {
		onEmpty: { kind: "refuse", message: `${USAGE_HINT} — no workspaces available.` },
	})
	const workspaceId = workspace.id

	const description = workspace.name ?? (basename(ctx.cwd) || "kimchi")

	const creds = await prepareWorkspace(workspaceId, description, ctx)
	if (!creds) return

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
			tui,
			// ssh prints why it failed on the child screen, which closes when ssh exits.
			holdScreen: (exitCode) =>
				exitCode === SSH_ERROR_EXIT
					? `ssh exited with code ${SSH_ERROR_EXIT}. Press any key to return to Kimchi.`
					: undefined,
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

/** Gets the workspace ready for ssh. Returns undefined when the user cancels. */
async function prepareWorkspace(
	workspaceId: string,
	description: string,
	ctx: TeleportContext,
): Promise<WorkspaceCredentials | undefined> {
	// The status line does not show teleport status, so progress gets its own row.
	const progress = mountInlineProgress(ctx.ui, PROGRESS_WIDGET_KEY)
	try {
		progress.setPhase("Authenticating…")
		let creds: WorkspaceCredentials
		try {
			creds = await authenticateWorkspace(workspaceId, ctx.credentials, description, { endpoint: ctx.endpoint })
		} catch (err) {
			if (err instanceof RemoteAuthError) {
				refuse(ctx, `Authentication failed for ${workspaceId}: ${err.message}`)
			}
			refuse(ctx, authFailureMessage(err))
		}

		// ctx.signal is never passed on: it belongs to the agent turn that may be
		// running, and ending that turn must not cancel /terminal or close its shell.
		// The user cancels the wait with its own key instead.

		// Auth resumes a hibernated workspace but does not wait for it, and ssh fails until it is up.
		progress.setPhase(`Waiting for the sandbox… ${CANCEL_HINT}`)
		const cancel = new AbortController()
		const stopListening = listenForCancel(ctx, cancel)
		try {
			await waitForWorkspaceReady({
				wsUrl: creds.wsUrl,
				connectToken: creds.connectToken,
				signal: cancel.signal,
				onTick: ({ elapsedMs, lastError }) => {
					if (lastError) progress.setPhase(`Waking the sandbox… ${Math.round(elapsedMs / 1000)}s ${CANCEL_HINT}`)
				},
			})
		} catch (err) {
			if (cancel.signal.aborted) {
				info(ctx, CANCELLED)
				return undefined
			}
			refuse(ctx, readyFailureMessage(err))
		} finally {
			stopListening()
		}

		const gitHost = await getGitRemoteHost(ctx.cwd)
		const gitToken = gitHost ? readGitToken(gitHost, ctx.configPath) : undefined
		if (gitHost && gitToken) {
			progress.setPhase("Setting up git credentials…")
			try {
				await provisionGitCredential(new WorkerClient(creds), { gitHost, gitToken })
			} catch (err) {
				warn(ctx, `Could not configure git credentials on sandbox: ${err instanceof Error ? err.message : String(err)}`)
			}
		}
		return creds
	} finally {
		progress.stop()
	}
}

// Esc or Ctrl-C while the wait runs cancels /terminal. The key is consumed, so
// it does not also reach the editor or interrupt an agent turn.
function listenForCancel(ctx: TeleportContext, cancel: AbortController): () => void {
	return ctx.ui.onTerminalInput((data) => {
		if (isKeyRelease(data) || (!matchesKey(data, Key.escape) && !matchesKey(data, Key.ctrl("c")))) {
			return undefined
		}
		cancel.abort()
		return { consume: true }
	})
}
