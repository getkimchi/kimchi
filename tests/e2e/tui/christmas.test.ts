import { expect, test } from "@microsoft/tui-test"
import { fullText, STARTUP_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

test("christmas mode decorates the header with a santa hat and snow", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "christmas-header",
			providerId: "kimchi-dev/openai",
			models: [{ slug: "ci-model", displayName: "CI model", provider: "openai" }],
			initialModel: "ci-model",
			responses: [{ stream: ["Wrapping up."] }],
			env: { KIMCHI_XMAS: "on" },
		},
		async (_fixture, trace) => {
			await waitForText(terminal, PROMPT_READY, { full: true, timeout: STARTUP_TIMEOUT_MS })

			// The Santa hat sits on the pepper: the red cone row is visible.
			await waitForText(terminal, "▄▄█████▀▀", { full: true })
			trace.step("santa hat renders above the pepper")

			// Snow drifts through the header's blank cells. The glyph set is
			// fixed per flake (not per frame), so assert on the union of
			// snow-only glyphs — `·` also appears as a content separator.
			const text = fullText(terminal)
			expect(text).toMatch(/[❄❅]/)
			trace.step("snowflakes render in the header")

			// The normal header content is untouched beneath the decoration.
			expect(text).toContain("Kimchi's")
			expect(text).toContain("special:")
			trace.step("header tips intact")
		},
	)
})

test("christmas mode off keeps the plain header", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "christmas-header-off",
			providerId: "kimchi-dev/openai",
			models: [{ slug: "ci-model", displayName: "CI model", provider: "openai" }],
			initialModel: "ci-model",
			responses: [{ stream: ["Plain old December."] }],
			env: { KIMCHI_XMAS: "off" },
		},
		async (_fixture, trace) => {
			await waitForText(terminal, PROMPT_READY, { full: true, timeout: STARTUP_TIMEOUT_MS })

			const text = fullText(terminal)
			expect(text).toContain("Kimchi's")
			expect(text).toContain("special:")
			expect(text).not.toContain("▄▄█████▀▀")
			trace.step("plain header without the hat")
		},
	)
})
