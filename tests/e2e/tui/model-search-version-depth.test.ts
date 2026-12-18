import { expect, test } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { INPUT_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

function visibleVersionRows(text: string): string[] {
	const ids = text.split("\n").flatMap((line) => {
		const id = line.match(/\b(kimi-k3\.1(?:\.1)?)(?:\s+\([^)]*\))?\s+\S+\s+200k\s/)?.[1]
		return id ? [id] : []
	})
	return [...new Set(ids)].sort()
}

async function expectVisibleVersionRows(terminal: Terminal, expected: string[], query: string): Promise<void> {
	await waitForText(
		terminal,
		(text) => {
			const actual = visibleVersionRows(text)
			const queryVisible = query ? text.includes(`> ${query}`) : /(^|\n)>\s*(\n|$)/.test(text)
			return queryVisible && actual.length === expected.length && expected.every((id) => actual.includes(id))
		},
		{ timeoutMs: INPUT_TIMEOUT_MS, full: false },
	)
	expect(visibleVersionRows(viewText(terminal))).toEqual(expected)
}

test("/model exact version filtering keeps fallback and clearing behavior", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "model-search-version-depth",
			models: [
				{ slug: "kimi-k3.1", displayName: "Kimi K3.1", contextWindow: 200_000, maxTokens: 16_384 },
				{ slug: "kimi-k3.1.1", displayName: "Kimi K3.1.1", contextWindow: 200_000, maxTokens: 16_384 },
			],
			initialModel: "kimi-k3.1",
			responses: [],
		},
		async (_fixture, trace) => {
			await waitForText(terminal, PROMPT_READY, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			terminal.submit("/model")
			await waitForText(terminal, "PROVIDER", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			trace.step("model picker open")

			terminal.write("k3")
			await expectVisibleVersionRows(terminal, ["kimi-k3.1", "kimi-k3.1.1"], "k3")
			trace.step("k3 without an exact version keeps fuzzy matches")

			terminal.keyBackspace(2)
			terminal.write("k3.1")
			await expectVisibleVersionRows(terminal, ["kimi-k3.1"], "k3.1")
			trace.step("k3.1 excludes the longer k3.1.1 version")

			terminal.keyBackspace(4)
			terminal.write("kimi")
			await expectVisibleVersionRows(terminal, ["kimi-k3.1", "kimi-k3.1.1"], "kimi")
			trace.step("broader model search restores both versions")

			terminal.keyBackspace(4)
			terminal.write("fake")
			await expectVisibleVersionRows(terminal, ["kimi-k3.1", "kimi-k3.1.1"], "fake")
			trace.step("provider-only search remains available")

			terminal.keyBackspace(4)
			terminal.write("fake/kimi")
			await expectVisibleVersionRows(terminal, ["kimi-k3.1", "kimi-k3.1.1"], "fake/kimi")
			trace.step("qualified provider and model search remains available")

			terminal.keyBackspace(9)
			terminal.write("zzzz")
			await waitForText(terminal, "zzzz", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			expect(visibleVersionRows(viewText(terminal))).toEqual([])
			trace.step("unmatched query shows no model rows")

			terminal.keyBackspace(4)
			await waitForText(terminal, /(^|\n)>\s*(\n|$)/, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			await expectVisibleVersionRows(terminal, ["kimi-k3.1", "kimi-k3.1.1"], "")
			trace.step("clearing the query restores the full model list")
		},
	)
})
