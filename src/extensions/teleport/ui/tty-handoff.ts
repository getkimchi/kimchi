import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process"
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui"
import { getSideChatHost } from "../../side-chat/harness.js"

export type SpawnLike = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

export type HandoffTui = Pick<TUI, "stop" | "start" | "renderNow">

export interface RunChildOptions {
	cmd: string
	args: string[]
	env?: NodeJS.ProcessEnv
	signal?: AbortSignal
	tui: HandoffTui
	/**
	 * One line shown on the child's screen until the child draws. ssh can take
	 * seconds to connect, and the screen would stay blank meanwhile.
	 */
	banner?: string
	_spawn?: SpawnLike
}

// Separate screen for the child. In pi-tui 1.3.0, stop({ preserveScreen: true })
// leaves the fullscreen TUI's alt screen, and the regular TUI never uses one.
// Without this screen, ssh output would land in the shell scrollback or on the
// transcript.
const ENTER_CHILD_SCREEN = "\x1b[?1049h\x1b[?25h\x1b[0m\x1b[H"
const LEAVE_CHILD_SCREEN = "\x1b[?1049l"

/**
 * Hand off the controlling terminal to a child process and resume the kimchi
 * TUI when it exits.
 *
 * The TUI's own stop()/start() undo and redo every terminal mode it set
 * (mouse, alt screen, bracketed paste, keyboard protocol, raw mode). Upstream
 * uses the same pair around the external editor. Writing these modes by hand
 * drifts from what the live renderer actually enabled.
 *
 * Returns the child's exit code (128 if killed by a signal). Rejects without
 * starting the child if the TUI cannot stop, because the TUI would still read
 * the terminal. The TUI is then restarted best-effort: pi-tui does not say how
 * far a failed stop() got.
 */
export async function runChildWithTTYHandoff(opts: RunChildOptions): Promise<number> {
	const spawner: SpawnLike = opts._spawn ?? (spawn as unknown as SpawnLike)

	try {
		// preserveScreen leaves the fullscreen alt screen without dumping the transcript to scrollback.
		opts.tui.stop({ preserveScreen: true })
	} catch (err) {
		resumeTui(opts.tui)
		throw new Error(`Could not pause the Kimchi screen: ${err instanceof Error ? err.message : String(err)}`, {
			cause: err,
		})
	}
	try {
		process.stdout.write(ENTER_CHILD_SCREEN)
		// The banner may hold remote names, and a control sequence there would drive the terminal.
		const banner = opts.banner && stripTerminalSequences(opts.banner).replace(/\p{Cc}/gu, "")
		if (banner) process.stdout.write(`${banner}\r\n`)
	} catch {
		// best-effort
	}

	let child: ChildProcess | undefined
	const onAbort = () => {
		try {
			child?.kill("SIGTERM")
		} catch {
			// ignore
		}
	}
	opts.signal?.addEventListener("abort", onAbort, { once: true })

	// A stopped TUI no longer renders, but notifications and logs can still
	// write. The child's inherited stdio goes to the fd directly, so a no-op
	// here only silences the parent.
	const realStdoutWrite = process.stdout.write.bind(process.stdout)
	const realStderrWrite = process.stderr.write.bind(process.stderr)
	const noopWrite: typeof process.stdout.write = ((..._args: unknown[]) => true) as typeof process.stdout.write
	try {
		;(process.stdout as { write: typeof process.stdout.write }).write = noopWrite
		;(process.stderr as { write: typeof process.stderr.write }).write = noopWrite
	} catch {
		// best-effort
	}

	try {
		return await new Promise<number>((resolve, reject) => {
			child = spawner(opts.cmd, opts.args, {
				stdio: "inherit",
				env: opts.env ?? process.env,
			})
			child.on("exit", (code, signal) => resolve(code ?? (signal ? 128 : 0)))
			child.on("error", reject)
		})
	} finally {
		opts.signal?.removeEventListener("abort", onAbort)
		try {
			;(process.stdout as { write: typeof process.stdout.write }).write = realStdoutWrite
			;(process.stderr as { write: typeof process.stderr.write }).write = realStderrWrite
		} catch {
			// best-effort
		}
		try {
			process.stdout.write(LEAVE_CHILD_SCREEN)
		} catch {
			// best-effort
		}
		resumeTui(opts.tui)
		// The child may have set the terminal title, and nothing else resets it.
		try {
			getSideChatHost()?.restoreTerminalTitle()
		} catch {
			// best-effort
		}
	}
}

function resumeTui(tui: HandoffTui): void {
	try {
		tui.start()
	} catch {
		// best-effort
	}
	// A render requested while stopped leaves a flag that makes start()'s own
	// request a no-op, so render now. A forced render would reset the
	// main-screen renderer and clear the scrollback.
	try {
		tui.renderNow()
	} catch {
		// best-effort
	}
}
