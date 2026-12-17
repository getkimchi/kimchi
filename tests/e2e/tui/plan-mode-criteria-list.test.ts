/**
 * E2E TUI test for the planning-mode STEP 3 criteria confirmation on the
 * `questionnaire` surface.
 *
 * The adhoc planning mode (`--plan`) and the plan permission mode both tell the
 * agent to confirm criteria with the `questionnaire` tool. The criteria text
 * arrives in the tool's `header` parameter, which the form renders as its
 * title — so a multi-line criteria list used to render as one bold blob.
 *
 * Regression: the criteria must render as a readable, scrollable list.
 */

import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, STREAM_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const NO_COMPACTION_MODEL = { slug: "basic", displayName: "Fake Basic", contextWindow: 200_000, maxTokens: 8192 }

// Ordered-list markers must be valid ("1. ", "2. ", …). A fabricated
// "3.1" prefix renders as plain paragraph text rather than a list item, so the
// fixture would not exercise the list path it is meant to cover.
const CRITERIA_ITEMS = [
	"The `read` tool returns parsed contents for a nested path.",
	"`pnpm run lint` passes with no new findings.",
	...Array.from({ length: 16 }, (_, i) => `Regression case ${i + 1} stays green.`),
]

const CRITERIA_HEADER = ["I'll consider this done when:", ...CRITERIA_ITEMS.map((item, i) => `${i + 1}. ${item}`)].join(
	"\n",
)

test("planning-mode criteria render as a readable, scrollable list", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "plan-mode-criteria-list",
			gitInit: true,
			extraArgs: ["--plan=true"],
			env: { KIMCHI_PERMISSIONS: "plan" },
			models: [NO_COMPACTION_MODEL],
			responses: [
				{
					stream: ["Let me confirm the criteria."],
					toolCalls: [
						{
							id: "call_questionnaire",
							type: "function",
							function: {
								name: "questionnaire",
								arguments: JSON.stringify({
									header: CRITERIA_HEADER,
									questions: [
										{
											id: "criteria_ok",
											label: "Criteria",
											prompt: "Do these completion criteria look right?",
											type: "single",
											options: [{ id: "yes", label: "Yes, looks good" }],
											allowOther: true,
										},
									],
								}),
							},
						},
					],
				},
				{ stream: ["Great, criteria confirmed."] },
			],
		},
		async (_fixture, trace) => {
			await waitForText(terminal, "ask anything or type / for commands", { timeoutMs: STARTUP_TIMEOUT_MS })
			trace.step("ready prompt visible")
			await waitForText(terminal, "plan → shift+tab", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("plan mode active")

			terminal.submit("Plan out how to add a new feature.")
			trace.step("submitted planning request")

			// The criteria render as a numbered list, not one bold blob.
			await waitForText(terminal, "1. The read tool returns", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "2. pnpm run lint passes", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("criteria render as a numbered list")

			// Inline markdown is rendered, so the backticks are gone.
			const view = viewText(terminal)
			expect(view).not.toContain("`read`")
			expect(view).not.toContain("`pnpm run lint`")

			// The decision options stay visible.
			await waitForText(terminal, "Yes, looks good", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("decision options visible")

			// In a short terminal the list does not fit, so it is windowed and
			// reports its visible range — a hidden tail is never silent.
			terminal.resize(120, 16)
			await waitForText(terminal, /of 19/, { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("criteria list reports its visible range in a short terminal")

			terminal.write("\x1b[1;2B")
			await waitForText(terminal, /2-\d+ of 19/, { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("criteria list scrolled with shift+down")
		},
	)
})
