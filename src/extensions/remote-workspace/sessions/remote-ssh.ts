/**
 * ssh into a remote workspace through kimchi's proxy tunnel. `exec` runs one
 * command with piped output; `interactiveArgv` builds the argv for a command
 * that takes over the local terminal.
 */

import { type ChildProcess, spawn } from "node:child_process"
import type { BearerCredentials } from "../../../auth/gateway-credentials.js"
import { SANDBOX_USER } from "../../teleport/provisioning/constants.js"
import { buildProxyCommand } from "../../teleport/provisioning/proxy-command.js"
import { buildSshArgv, buildSshProxyEnv, withSshSession } from "../../teleport/provisioning/sandbox-ssh.js"

export interface RemoteTarget {
	workspaceId: string
	workspaceName: string
	host: string
	credentials: BearerCredentials
}

export interface ExecOptions {
	timeoutMs: number
	signal?: AbortSignal
	stdin?: string
}

export interface ExecResult {
	stdout: string
	stderr: string
	code: number
}

export type RemoteSshErrorKind = "timeout" | "aborted" | "spawn"

export class RemoteSshError extends Error {
	readonly kind: RemoteSshErrorKind

	constructor(kind: RemoteSshErrorKind, message: string, options?: { cause?: unknown }) {
		super(message, options)
		this.name = "RemoteSshError"
		this.kind = kind
	}
}

export interface RemoteSsh {
	/** A non-zero exit resolves: tmux uses exit 1 for "no such session". */
	exec(target: RemoteTarget, remoteCommand: string, opts: ExecOptions): Promise<ExecResult>
	interactiveArgv(target: RemoteTarget, remoteCommand: string): { cmd: "ssh"; args: string[]; env: NodeJS.ProcessEnv }
}

export interface RemoteSshDeps {
	spawn?: typeof spawn
	proxyCommand?: string
}

function destination(target: RemoteTarget): string {
	return `${SANDBOX_USER}@${target.host}`
}

// The API key travels only in the env, never on the command line.
function sshEnv(target: RemoteTarget): NodeJS.ProcessEnv {
	return { ...process.env, ...buildSshProxyEnv({ credentials: target.credentials }) }
}

interface RunInput {
	spawner: typeof spawn
	args: string[]
	env: NodeJS.ProcessEnv
	opts: ExecOptions
}

function runSsh({ spawner, args, env, opts }: RunInput): Promise<ExecResult> {
	return new Promise((resolve, reject) => {
		if (opts.signal?.aborted) {
			reject(new RemoteSshError("aborted", "ssh was cancelled"))
			return
		}
		let stdout = ""
		let stderr = ""
		let settled = false
		let child: ChildProcess
		let timer: NodeJS.Timeout | undefined

		const onAbort = () => fail(new RemoteSshError("aborted", "ssh was cancelled"), true)

		function finish(): boolean {
			if (settled) return false
			settled = true
			if (timer) clearTimeout(timer)
			opts.signal?.removeEventListener("abort", onAbort)
			return true
		}

		function fail(err: RemoteSshError, kill: boolean): void {
			if (!finish()) return
			if (kill) child.kill()
			reject(err)
		}

		try {
			child = spawner("ssh", args, {
				env,
				stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
			})
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err)
			reject(new RemoteSshError("spawn", `Could not start ssh: ${message}`, { cause: err }))
			return
		}

		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf-8")
		})
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf-8")
		})
		child.on("error", (err) => {
			fail(new RemoteSshError("spawn", `Could not start ssh: ${err.message}`, { cause: err }), false)
		})
		child.on("close", (code) => {
			if (!finish()) return
			resolve({ stdout, stderr, code: code ?? -1 })
		})

		timer = setTimeout(
			() => fail(new RemoteSshError("timeout", `ssh timed out after ${opts.timeoutMs} ms`), true),
			opts.timeoutMs,
		)
		opts.signal?.addEventListener("abort", onAbort, { once: true })

		if (opts.stdin !== undefined && child.stdin) {
			// ssh may exit before reading all of stdin; the exit code reports that, not EPIPE.
			child.stdin.on("error", () => {})
			child.stdin.end(opts.stdin)
		}
	})
}

export function createRemoteSsh(deps: RemoteSshDeps = {}): RemoteSsh {
	const spawner = deps.spawn ?? spawn
	const proxyCommand = () => deps.proxyCommand ?? buildProxyCommand()

	return {
		exec(target, remoteCommand, opts) {
			return withSshSession(({ knownHostsFile }) =>
				runSsh({
					spawner,
					args: [
						// Callers show the first stderr line as the reason, so ssh's warnings must not come first.
						"-o",
						"LogLevel=ERROR",
						...buildSshArgv({
							proxyCommand: proxyCommand(),
							knownHostsFile,
							destination: destination(target),
							remoteCommand,
						}),
					],
					env: sshEnv(target),
					opts,
				}),
			)
		},

		interactiveArgv(target, remoteCommand) {
			// No temp known_hosts: the file would have to outlive this call. This
			// matches /terminal, and the proxy's TLS carries the identity.
			const args = [
				"-o",
				`ProxyCommand=${proxyCommand()}`,
				"-o",
				"StrictHostKeyChecking=no",
				"-o",
				"UserKnownHostsFile=/dev/null",
				"-o",
				"LogLevel=ERROR",
				"-o",
				"ServerAliveInterval=15",
				"-o",
				"ServerAliveCountMax=3",
				"-t",
				destination(target),
				"--",
				remoteCommand,
			]
			// ssh sends the local TERM, and a workspace has no terminfo for newer terminals
			// like Ghostty. tmux learns what the terminal can do from its -T flag instead.
			return { cmd: "ssh", args, env: { ...sshEnv(target), TERM: "xterm-256color" } }
		},
	}
}
