import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"

/** Named timeouts, tunable in one place. */
export const STARTUP_TIMEOUT_MS = 10_000
export const STREAM_TIMEOUT_MS = 15_000
export const INPUT_TIMEOUT_MS = 5_000

function render(rows: string[][]): string {
	return rows.map((row) => row.join("").trimEnd()).join("\n")
}

export function viewText(terminal: Terminal): string {
	return render(terminal.getViewableBuffer())
}

export function fullText(terminal: Terminal): string {
	return render(terminal.getBuffer())
}

/** Inner width of the first `╭──╮` image preview frame in `text`. */
export function previewInnerWidth(text: string): number {
	return /╭(─+)╮/.exec(text)?.[1]?.length ?? 0
}

export async function waitForText(
	terminal: Terminal,
	pattern: string | RegExp | ((text: string) => boolean),
	options: { timeoutMs?: number; full?: boolean } = {},
): Promise<void> {
	const { timeoutMs = 15_000, full = true } = options
	const read = () => (full ? fullText(terminal) : viewText(terminal))
	const matches = (text: string) => {
		if (typeof pattern === "string") return text.includes(pattern)
		if (typeof pattern === "function") return pattern(text)
		// Reset lastIndex so a global/sticky regex doesn't skip matches across polls.
		pattern.lastIndex = 0
		return pattern.test(text)
	}
	const startedAt = Date.now()
	let text = read()
	while (Date.now() - startedAt < timeoutMs) {
		if (matches(text)) return
		await new Promise((resolve) => setTimeout(resolve, 100))
		text = read()
	}
	const expected = typeof pattern === "function" ? `text matching ${pattern.name || "a check"}` : String(pattern)
	throw new Error(`Timed out waiting for ${expected}.\n\nTerminal:\n${text}`)
}

/**
 * Poll for a ferment artifact with the expected status in .kimchi/ferments/.
 * Returns the parsed artifact or undefined if not found before the deadline.
 */
export async function findFermentArtifact(
	workDir: string,
	expectedStatus: string,
	timeoutMs = STREAM_TIMEOUT_MS,
): Promise<Record<string, unknown> | undefined> {
	const fermentsDir = join(workDir, ".kimchi", "ferments")
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		try {
			const files = readdirSync(fermentsDir).filter((f) => f.endsWith(".json"))
			for (const f of files) {
				const content = JSON.parse(readFileSync(join(fermentsDir, f), "utf-8"))
				if (content.status === expectedStatus) return content
			}
		} catch {
			// dir doesn't exist yet or unreadable
		}
		await new Promise((r) => setTimeout(r, 250))
	}
	return undefined
}

/**
 * Poll a recorded-request list (fixture.fake.requests) until a request matches
 * the predicate — for assertions on traffic that races orchestrator UI events
 * (e.g. a background subagent's first request can land AFTER the orchestrator's
 * follow-up turn renders, so asserting immediately after a waitForText sees
 * zero child requests). Throws with the URLs seen so far on timeout.
 */
export async function waitForRequest<T extends { url: string }>(
	requests: T[],
	predicate: (request: T) => boolean,
	description: string,
	timeoutMs = STREAM_TIMEOUT_MS,
): Promise<T> {
	const startedAt = Date.now()
	while (Date.now() - startedAt < timeoutMs) {
		const found = requests.find(predicate)
		if (found) return found
		await new Promise((resolve) => setTimeout(resolve, 100))
	}
	const recent = requests.slice(-20).map((r) => r.url)
	const seen = recent.join(", ") || "none"
	const omitted = requests.length - recent.length
	const suffix = omitted > 0 ? ` (…and ${omitted} earlier)` : ""
	throw new Error(`Timed out waiting for ${description}.\n\nRequests seen: ${seen}${suffix}`)
}

/**
 * Waits for the harness to finish processing the main agent turn AND any
 * follow-up completions. Polls request count until stable for settleForMs.
 * Shared across TUI E2E tests that need to wait for the agent to fully settle.
 */
export async function waitForTurnToSettle(requests: { length: number }): Promise<void> {
	const settleForMs = 1_200
	const timeoutMs = 30_000
	const startedAt = Date.now()
	let lastCount = requests.length
	let stableSince = Date.now()
	while (Date.now() - startedAt < timeoutMs) {
		await new Promise((resolve) => setTimeout(resolve, 100))
		const currentCount = requests.length
		if (currentCount !== lastCount) {
			lastCount = currentCount
			stableSince = Date.now()
		} else if (Date.now() - stableSince >= settleForMs) {
			return
		}
	}
}
