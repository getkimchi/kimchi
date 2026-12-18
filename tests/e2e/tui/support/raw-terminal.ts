import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"

/**
 * Registers an onData listener on the terminal's PTY backend and returns a
 * function that reads all raw PTY data captured since registration.
 *
 * Call before submitting the prompt whose output you want to inspect; normal
 * startup output that arrived earlier is not captured.
 */
export function captureRawTerminalOutput(terminal: Terminal): () => string {
	let buffer = ""
	// _pty is private, but it is the only source of raw output. Keep this cast in this file.
	const pty = (terminal as unknown as { _pty: { onData(cb: (data: string) => void): void } })._pty
	pty.onData((data) => {
		buffer += data
	})
	return () => buffer
}
