/**
 * ssh into a remote workspace through kimchi's proxy tunnel. `exec` runs one
 * command with piped output; `interactiveArgv` builds the argv for a command
 * that takes over the local terminal.
 */

import { type ChildProcess, spawn } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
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

export interface ConverseOptions {
	timeoutMs: number
	/** More stdout than this is a failure. */
	maxBytes: number
	signal?: AbortSignal
}

/** Lines to and from a remote command. */
export interface LineIo {
	send(line: string): void
	/** Undefined when the remote side closed its output. */
	next(): Promise<string | undefined>
}

export type RemoteSshErrorKind = "timeout" | "aborted" | "spawn" | "overflow" | "exit"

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
	/** Runs a command that reads and writes lines. Its stdin closes when `talk` settles. */
	converse<T>(
		target: RemoteTarget,
		remoteCommand: string,
		opts: ConverseOptions,
		talk: (io: LineIo) => Promise<T>,
	): Promise<T>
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

/** How long ssh may take to end by itself after its stdin closed. */
const CLOSE_GRACE_MS = 2_000

interface ConverseInput<T> {
	spawner: typeof spawn
	args: string[]
	env: NodeJS.ProcessEnv
	opts: ConverseOptions
	talk: (io: LineIo) => Promise<T>
}

function converseSsh<T>({ spawner, args, env, opts, talk }: ConverseInput<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		if (opts.signal?.aborted) {
			reject(new RemoteSshError("aborted", "ssh was cancelled"))
			return
		}
		let child: ReturnType<typeof spawnPiped>
		try {
			child = spawnPiped(spawner, args, env)
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err)
			reject(new RemoteSshError("spawn", `Could not start ssh: ${message}`, { cause: err }))
			return
		}

		let settled = false
		let ended = false
		let bytes = 0
		let partial = ""
		let stderr = ""
		const decoder = new StringDecoder("utf-8")
		const lines: string[] = []
		const waiting: ((line: string | undefined) => void)[] = []

		const onAbort = () => fail(new RemoteSshError("aborted", "ssh was cancelled"))
		const timer = setTimeout(
			() => fail(new RemoteSshError("timeout", `ssh timed out after ${opts.timeoutMs} ms`)),
			opts.timeoutMs,
		)

		function settle(): boolean {
			if (settled) return false
			settled = true
			clearTimeout(timer)
			opts.signal?.removeEventListener("abort", onAbort)
			return true
		}

		function fail(err: unknown): void {
			if (!settle()) return
			child.kill()
			reject(err)
		}

		function push(line: string): void {
			const text = line.replace(/\r$/, "")
			const waiter = waiting.shift()
			if (waiter) waiter(text)
			else lines.push(text)
		}

		child.stdout.on("data", (chunk: Buffer) => {
			bytes += chunk.length
			if (bytes > opts.maxBytes) {
				fail(new RemoteSshError("overflow", "the workspace sent too much data"))
				return
			}
			const parts = (partial + decoder.write(chunk)).split("\n")
			partial = parts.pop() ?? ""
			for (const line of parts) push(line)
		})
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < 10_000) stderr += chunk.toString("utf-8")
		})
		// ssh may exit before it reads all of stdin; the exit code reports that, not EPIPE.
		child.stdin.on("error", () => {})
		child.on("error", (err) => {
			fail(new RemoteSshError("spawn", `Could not start ssh: ${err.message}`, { cause: err }))
		})
		child.on("close", (code) => {
			if (code !== 0) {
				const reason = stderr
					.split("\n")
					.map((line) => line.trim())
					.find((line) => line.length > 0)
				fail(new RemoteSshError("exit", reason ?? `ssh exited with code ${code ?? -1}`))
				return
			}
			ended = true
			const last = partial + decoder.end()
			if (last) push(last)
			for (const waiter of waiting.splice(0)) waiter(undefined)
		})
		opts.signal?.addEventListener("abort", onAbort, { once: true })

		const io: LineIo = {
			send: (line) => {
				child.stdin.write(`${line}\n`)
			},
			next: () => {
				const line = lines.shift()
				if (line !== undefined) return Promise.resolve(line)
				if (ended) return Promise.resolve(undefined)
				return new Promise((done) => waiting.push(done))
			},
		}
		talk(io).then((value) => {
			if (!settle()) return
			child.stdin.end()
			const grace = setTimeout(() => child.kill(), CLOSE_GRACE_MS)
			child.once("close", () => clearTimeout(grace))
			resolve(value)
		}, fail)
	})
}

function spawnPiped(spawner: typeof spawn, args: string[], env: NodeJS.ProcessEnv) {
	return spawner("ssh", args, { env, stdio: ["pipe", "pipe", "pipe"] })
}

export function createRemoteSsh(deps: RemoteSshDeps = {}): RemoteSsh {
	const spawner = deps.spawn ?? spawn
	const proxyCommand = () => deps.proxyCommand ?? buildProxyCommand()
	const batchArgv = (target: RemoteTarget, remoteCommand: string, knownHostsFile: string) => [
		// Callers show the first stderr line as the reason, so ssh's warnings must not come first.
		"-o",
		"LogLevel=ERROR",
		...buildSshArgv({ proxyCommand: proxyCommand(), knownHostsFile, destination: destination(target), remoteCommand }),
	]

	return {
		exec(target, remoteCommand, opts) {
			return withSshSession(({ knownHostsFile }) =>
				runSsh({ spawner, args: batchArgv(target, remoteCommand, knownHostsFile), env: sshEnv(target), opts }),
			)
		},

		converse(target, remoteCommand, opts, talk) {
			return withSshSession(({ knownHostsFile }) =>
				converseSsh({
					spawner,
					args: batchArgv(target, remoteCommand, knownHostsFile),
					env: sshEnv(target),
					opts,
					talk,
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
