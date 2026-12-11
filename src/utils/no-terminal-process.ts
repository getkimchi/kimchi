import type { NonSharedBuffer } from "node:buffer"
import {
	type ChildProcess,
	type ExecFileException,
	type ExecFileOptions,
	type ExecFileOptionsWithBufferEncoding,
	type ExecFileOptionsWithStringEncoding,
	type ExecFileSyncOptions,
	type ExecFileSyncOptionsWithBufferEncoding,
	type ExecFileSyncOptionsWithStringEncoding,
	type SpawnOptions,
	type SpawnSyncOptions,
	spawn,
	spawnSync,
} from "node:child_process"
import { join } from "node:path"

function environment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return { ...env, GIT_TERMINAL_PROMPT: "0" }
}

function killProcessTree(pid: number): void {
	if (process.platform === "win32") {
		const systemRoot = process.env.SystemRoot ?? "C:\\Windows"
		spawn(join(systemRoot, "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)], {
			stdio: "ignore",
			detached: true,
			windowsHide: true,
		}).once("error", () => {})
		return
	}
	try {
		process.kill(-pid, "SIGKILL")
	} catch {
		try {
			process.kill(pid, "SIGKILL")
		} catch {
			// The process exited between the timeout/abort and cleanup.
		}
	}
}

function abortError(signal: AbortSignal): ExecFileException {
	return Object.assign(new Error("The operation was aborted", { cause: signal.reason }), {
		name: "AbortError",
		code: "ABORT_ERR",
	})
}

interface ExecFileNoTerminal {
	(
		file: string,
		args: readonly string[],
		options: ExecFileOptionsWithBufferEncoding,
		callback: (error: ExecFileException | null, stdout: NonSharedBuffer, stderr: NonSharedBuffer) => void,
	): ChildProcess
	(
		file: string,
		args: readonly string[],
		options: ExecFileOptionsWithStringEncoding,
		callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
	): ChildProcess
}

function execFileNoTerminalImpl(
	file: string,
	args: readonly string[] | undefined | null,
	options: ExecFileOptions | undefined | null,
	callback:
		| ((error: ExecFileException | null, stdout: string | NonSharedBuffer, stderr: string | NonSharedBuffer) => void)
		| null
		| undefined,
): ChildProcess {
	const execOptions = options ?? {}
	const { signal: abortSignal, timeout = 0, ...spawnOptions } = execOptions
	const commandArgs = args ?? []
	const child = spawn(file, commandArgs, {
		...spawnOptions,
		env: environment(spawnOptions.env),
		detached: process.platform !== "win32",
		stdio: ["pipe", "pipe", "pipe"],
	})
	const stdout: Buffer[] = []
	const stderr: Buffer[] = []
	let failure: ExecFileException | undefined
	let timedOut = false
	const stop = () => {
		if (child.pid !== undefined) killProcessTree(child.pid)
	}
	if (abortSignal?.aborted) stop()
	else abortSignal?.addEventListener("abort", stop, { once: true })
	const timer =
		timeout > 0
			? setTimeout(() => {
					timedOut = true
					stop()
				}, timeout)
			: undefined
	const collect = (chunks: Buffer[], stream: "stdout" | "stderr") => {
		let bytes = 0
		return (chunk: Buffer) => {
			chunks.push(chunk)
			bytes += chunk.byteLength
			if (bytes <= (execOptions.maxBuffer ?? 1024 * 1024) || failure) return
			failure = Object.assign(new Error(`${stream} maxBuffer length exceeded`), {
				code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
			})
			stop()
		}
	}
	child.stdout?.on("data", collect(stdout, "stdout"))
	child.stderr?.on("data", collect(stderr, "stderr"))
	child.once("error", (error) => {
		failure ??= error as ExecFileException
	})
	child.once("close", (code, signal) => {
		if (timer) clearTimeout(timer)
		abortSignal?.removeEventListener("abort", stop)
		if (abortSignal?.aborted) {
			failure = abortError(abortSignal)
		} else if (timedOut) {
			failure ??= new Error(`Command timed out after ${timeout}ms`) as ExecFileException
			failure.killed = true
		} else if (!failure && (code !== 0 || signal !== null)) {
			const stderrText = Buffer.concat(stderr).toString("utf8")
			// The helper kills the child only on timeout, abort or maxBuffer, and each of those sets
			// `failure` before close — so a signal here came from outside (OOM killer, operator
			// SIGTERM). Native execFile reports those as killed: false; review-targets reads
			// `killed` as a helper-initiated timeout.
			failure = Object.assign(new Error(`Command failed: ${file} ${commandArgs.join(" ")}\n${stderrText}`), {
				cmd: `${file} ${commandArgs.join(" ")}`,
				code,
				killed: false,
				signal,
			}) as ExecFileException // Node returns null for ordinary exits; ExecFileException omits null from signal.
		}
		const decode = (chunks: Buffer[]): string | NonSharedBuffer => {
			const output = Buffer.concat(chunks)
			return execOptions.encoding === "buffer" || execOptions.encoding === null
				? output
				: output.toString((execOptions.encoding ?? "utf8") as BufferEncoding)
		}
		callback?.(failure ?? null, decode(stdout), decode(stderr))
	})
	return child
}

export const execFileNoTerminal = execFileNoTerminalImpl as ExecFileNoTerminal

interface ExecFileSyncNoTerminal {
	(file: string, args: readonly string[], options: ExecFileSyncOptionsWithStringEncoding): string
	(file: string, args: readonly string[], options: ExecFileSyncOptionsWithBufferEncoding): NonSharedBuffer
}

function execFileSyncNoTerminalImpl(
	file: string,
	args: readonly string[],
	options: ExecFileSyncOptions & Pick<SpawnSyncOptions, "signal">,
): string | NonSharedBuffer {
	const spawnOptions: SpawnSyncOptions & Pick<SpawnOptions, "detached"> = {
		...options,
		env: environment(options.env),
		detached: process.platform !== "win32",
	}
	const result = spawnSync(file, args, spawnOptions)
	const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code
	if (options.signal?.aborted || errorCode === "ETIMEDOUT") killProcessTree(result.pid)
	if (result.error || result.status !== 0) {
		const failure = result.error ?? new Error(`Command failed: ${file} ${args.join(" ")}\n${result.stderr}`)
		Object.assign(failure, {
			pid: result.pid,
			output: result.output,
			stdout: result.stdout,
			stderr: result.stderr,
			status: result.status,
			signal: result.signal,
		})
		throw failure
	}
	return result.stdout
}

export const execFileSyncNoTerminal = execFileSyncNoTerminalImpl as ExecFileSyncNoTerminal
