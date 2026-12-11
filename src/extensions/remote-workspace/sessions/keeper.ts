/**
 * How a remote session stays alive between connections. tmux keeps kimchi
 * running after the user leaves; plain ssh is the fallback when the
 * workspace has no usable tmux, and its session ends on disconnect.
 */

import type { RemoteSsh, RemoteTarget } from "./remote-ssh.js"
import {
	attachCommand,
	type ClientFeatures,
	createCommand,
	existsCommand,
	isUsableTmux,
	listCommand,
	parseListOutput,
	plainAttachCommand,
	type RunningSession,
	type StartSpec,
	stopCommand,
	type TmuxVersion,
} from "./tmux.js"

export type KeeperKind = "tmux" | "plain"

export interface SessionKeeper {
	readonly kind: KeeperKind
	create(target: RemoteTarget, spec: StartSpec, signal?: AbortSignal): Promise<void>
	/** `notice` is shown to the user inside the session, after attach. */
	attachCommand(spec: StartSpec, features: ClientFeatures, notice?: string): string
	list(target: RemoteTarget, signal?: AbortSignal): Promise<RunningSession[]>
	exists(target: RemoteTarget, name: string, signal?: AbortSignal): Promise<boolean | undefined>
	stop(target: RemoteTarget, name: string, signal?: AbortSignal): Promise<void>
}

export class KeeperError extends Error {
	readonly stderr: string
	readonly code: number

	constructor(message: string, stderr: string, code: number) {
		super(message)
		this.name = "KeeperError"
		this.stderr = stderr
		this.code = code
	}
}

const CREATE_TIMEOUT_MS = 20_000
const LIST_TIMEOUT_MS = 8_000
const EXISTS_TIMEOUT_MS = 8_000
const STOP_TIMEOUT_MS = 8_000

function firstLine(text: string): string {
	return (
		text
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.length > 0) ?? ""
	)
}

function failureMessage(action: string, stderr: string, code: number): string {
	const detail = firstLine(stderr)
	return detail ? `${action}: ${detail}` : `${action} (exit code ${code})`
}

// Both mean the session is already gone, which is what stop wants.
const ALREADY_GONE_RE = /can't find session|no server running/

export class TmuxKeeper implements SessionKeeper {
	readonly kind = "tmux"

	constructor(private readonly ssh: RemoteSsh) {}

	async create(target: RemoteTarget, spec: StartSpec, signal?: AbortSignal): Promise<void> {
		const result = await this.ssh.exec(target, createCommand(spec), { timeoutMs: CREATE_TIMEOUT_MS, signal })
		if (result.code !== 0) {
			throw new KeeperError(
				failureMessage(`Could not start session ${spec.name}`, result.stderr, result.code),
				result.stderr,
				result.code,
			)
		}
	}

	attachCommand(spec: StartSpec, features: ClientFeatures, notice?: string): string {
		return attachCommand(spec, features, notice)
	}

	async list(target: RemoteTarget, signal?: AbortSignal): Promise<RunningSession[]> {
		const result = await this.ssh.exec(target, listCommand(), { timeoutMs: LIST_TIMEOUT_MS, signal })
		if (result.code !== 0) {
			throw new KeeperError(
				failureMessage("Could not list sessions", result.stderr, result.code),
				result.stderr,
				result.code,
			)
		}
		return parseListOutput(result.stdout).sessions
	}

	async exists(target: RemoteTarget, name: string, signal?: AbortSignal): Promise<boolean | undefined> {
		const result = await this.ssh.exec(target, existsCommand(name), { timeoutMs: EXISTS_TIMEOUT_MS, signal })
		if (result.code === 0) return true
		if (result.code === 1) return false
		return undefined
	}

	async stop(target: RemoteTarget, name: string, signal?: AbortSignal): Promise<void> {
		const result = await this.ssh.exec(target, stopCommand(name), { timeoutMs: STOP_TIMEOUT_MS, signal })
		if (result.code === 0 || ALREADY_GONE_RE.test(result.stderr)) return
		throw new KeeperError(
			failureMessage(`Could not stop session ${name}`, result.stderr, result.code),
			result.stderr,
			result.code,
		)
	}
}

export class PlainKeeper implements SessionKeeper {
	readonly kind = "plain"

	async create(): Promise<void> {}

	attachCommand(spec: StartSpec, _features: ClientFeatures, notice?: string): string {
		return plainAttachCommand(spec, notice)
	}

	async list(): Promise<RunningSession[]> {
		return []
	}

	async exists(): Promise<boolean | undefined> {
		return undefined
	}

	async stop(): Promise<void> {
		throw new Error("Plain ssh sessions cannot be stopped from here")
	}
}

export function selectKeeper(tmux: TmuxVersion | undefined, ssh: RemoteSsh): SessionKeeper {
	return isUsableTmux(tmux) ? new TmuxKeeper(ssh) : new PlainKeeper()
}
