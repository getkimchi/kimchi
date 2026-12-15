/**
 * Shared mode gate for interactive-only tools.
 *
 * `--print` / `-p` runs (headless benchmarks, scripted automations) have no
 * TUI, so interactive-only tools are dead surface. Upstream pi-mono owns
 * `--print` parsing; this module is the bridge: `cli.ts` calls
 * `setPrintGate(hasPrintFlag(originalArgs))` once at startup and extensions
 * read the gate at their tool-registration seams.
 *
 * Scope: print mode only. `--mode acp|json|rpc` are protocol modes with real
 * clients and `--export` is orthogonal, so neither is gated here.
 *
 * Module-level singleton by design — the flag is a process-launch decision,
 * not session state. Subagent sessions share the process and inherit it.
 */
let printMode = false

export function setPrintGate(print: boolean): void {
	printMode = print
}

/** Raw `--print` / `-p` detection result. */
export function isPrintModeEnabled(): boolean {
	return printMode
}

/** Suppress TUI-only tools? (questionnaire, remote dispatch, plan review) */
export function shouldSuppressInteractiveTools(): boolean {
	return printMode
}

/**
 * TEST-ONLY helper: run `fn` with the gate set, then restore the previous
 * value — even when `fn` throws. Prefer this over bare `setPrintGate` in
 * tests so a failed assertion cannot leak state into the next test.
 */
export async function withPrintGate<T>(flags: { print: boolean }, fn: () => T | Promise<T>): Promise<T> {
	const previousPrint = printMode
	printMode = flags.print
	try {
		return await fn()
	} finally {
		printMode = previousPrint
	}
}
