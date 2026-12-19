/**
 * Opens a session in the interactive TUI (no prompt is sent, so no model call) and reports
 * whether it rendered and exited cleanly. Print-mode runs never render the TUI; in the 1.6
 * upgrade a render-hook bug crashed only `/resume`d sessions in the TUI, so the continuity check
 * opens the release-written session in the candidate's TUI too, then `/resume`s it in place.
 */
import { existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { spawn } from "node-pty"
import { childEnv, type LiveEnv } from "./env.ts"

export interface TuiOpenResult {
	rendered: boolean
	crashed: boolean
	crashExcerpt: string
	/** Render glitches seen on screen, e.g. a decoration applied twice (`❯  ❯`). */
	anomalies: string[]
	/** Visible text of the screen (ANSI stripped), for asserting the transcript showed up. */
	screen: string
}

const stripAnsi = (s: string) =>
	s
		.split(String.fromCharCode(27))
		// biome-ignore lint/suspicious/noControlCharactersInRegex: OSC terminator BEL is intentional in this ANSI parser.
		.map((part, i) => (i === 0 ? part : part.replace(/^(\[[0-9;?]*[a-zA-Z]|\][^\u0007]*\u0007|[()][A-Z0-9]|.)/, "")))
		.join("")

export function openSessionInTui(
	binary: string,
	env: LiveEnv,
	sessionFile: string,
	opts: { expectText: string; cols?: number; rows?: number; timeoutMs?: number },
): Promise<TuiOpenResult> {
	const crashLog = join(env.agentDir, "pi-tui-crash.log")
	rmSync(crashLog, { force: true })
	const p = spawn(binary, ["--model", env.model, "--session", sessionFile], {
		cols: opts.cols ?? 120,
		rows: opts.rows ?? 40,
		cwd: env.project,
		env: { ...childEnv(env), TERM: "xterm-256color" } as Record<string, string>,
	})
	let out = ""
	p.onData((d) => {
		out += d
	})
	return new Promise((resolve) => {
		const started = Date.now()
		const finish = () => {
			clearInterval(timer)
			try {
				p.kill()
			} catch {}
			const screen = stripAnsi(out)
			const crashed = existsSync(crashLog) || /exceeds terminal width|uncaughtException/.test(screen)
			const anomalies: string[] = []
			// A prompt glyph applied twice: the signature of a render hook decorating a cached array.
			if (/❯ {1,3}❯/.test(screen)) anomalies.push("user message prompt glyph rendered twice (❯ ❯)")
			resolve({
				anomalies,
				rendered: phase === "resume" && screen.includes(opts.expectText),
				crashed,
				crashExcerpt: existsSync(crashLog) ? readFileSync(crashLog, "utf8").slice(0, 400) : "",
				screen: screen.slice(-4000),
			})
		}
		let trustAnswered = false
		let phase: "open" | "resume" = "open"
		const timer = setInterval(() => {
			const screen = stripAnsi(out)
			// The interactive TUI asks about project trust first; answer for this session only.
			if (!trustAnswered && screen.includes("Trust project folder?")) {
				trustAnswered = true
				p.write("\x1b[B\x1b[B\r")
				return
			}
			if (/exceeds terminal width/.test(screen)) {
				clearInterval(timer)
				setTimeout(finish, 1000)
			} else if (phase === "open" && screen.includes(opts.expectText)) {
				// Re-open the same session through /resume: it re-renders the existing transcript
				// components, which is where cached-render bugs show (a fresh open renders once).
				phase = "resume"
				p.write("/resume")
				setTimeout(() => p.write("\r"), 500)
				setTimeout(() => p.write("\r"), 3000)
				setTimeout(finish, 8000)
				clearInterval(timer)
			} else if (Date.now() - started > (opts.timeoutMs ?? 60_000)) finish()
		}, 250)
	})
}
