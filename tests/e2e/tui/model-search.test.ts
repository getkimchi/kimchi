import { expect, test } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { INPUT_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

function visibleKimiRows(text: string): string[] {
	const ids = text.split("\n").flatMap((line) => {
		// Catalogs can expose one model through several provider instances, and
		// the MODEL cell can include a provider-disambiguating label.
		const id = line.match(/\b(kimi-k3(?:\.1)?)(?:\s+\([^)]*\))?\s+\S+\s+200k\s/)?.[1]
		return id ? [id] : []
	})
	return [...new Set(ids)].sort()
}

async function expectVisibleKimiRows(terminal: Terminal, expected: string[]): Promise<void> {
	await waitForText(
		terminal,
		(text) => {
			const actual = visibleKimiRows(text)
			return actual.length === expected.length && expected.every((id) => actual.includes(id))
		},
		{ timeoutMs: INPUT_TIMEOUT_MS, full: false },
	)
	expect(visibleKimiRows(viewText(terminal))).toEqual(expected)
}

test("/model search prefers an exact Kimi version and restores broader results", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "model-search-exact-version",
			models: [
				{ slug: "kimi-k3", displayName: "Kimi K3", contextWindow: 200_000, maxTokens: 16_384 },
				{ slug: "kimi-k3.1", displayName: "Kimi K3.1", contextWindow: 200_000, maxTokens: 16_384 },
			],
			initialModel: "kimi-k3",
			responses: [],
		},
		async (_fixture, trace) => {
			await waitForText(terminal, PROMPT_READY, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			terminal.submit("/model")
			await waitForText(terminal, "PROVIDER", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			trace.step("model picker open")

			terminal.write("k3")
			await expectVisibleKimiRows(terminal, ["kimi-k3"])
			trace.step("k3 shows only the exact K3 version")

			terminal.keyBackspace(2)
			terminal.write("k3.1")
			await expectVisibleKimiRows(terminal, ["kimi-k3.1"])
			trace.step("k3.1 shows only K3.1")

			terminal.keyBackspace(4)
			terminal.write("kimi")
			await expectVisibleKimiRows(terminal, ["kimi-k3", "kimi-k3.1"])
			trace.step("broader Kimi search restores both versions")
		},
	)
})
