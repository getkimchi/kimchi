import { expect, test } from "@microsoft/tui-test"
import { fullText, STREAM_TIMEOUT_MS, waitForText, waitForTurnToSettle } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { chatRequests, systemPromptOf, toolDescriptionOf } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

test("interactive TUI sessions carry the task and done rules, and none of the removed sections", async ({
	terminal,
}) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "system-prompt-interactive-sections",
			responses: [{ stream: ["Acknowledged."] }],
		},
		async (fixture, trace) => {
			terminal.submit("hello")
			await waitForText(terminal, "Acknowledged.", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForTurnToSettle(fixture.fake.requests)
			trace.step("first turn settled")

			// The intentionally replaced built-in must not emit Pi's generic
			// extension-conflict warning on every startup.
			expect(fullText(terminal).replace(/\s+/g, " ")).not.toContain("built-in extension `codemode` was not loaded")

			const chat = chatRequests(fixture)
			expect(chat.length).toBeGreaterThan(0)
			const prompt = systemPromptOf(chat[0])

			// The sections that survived: identity, the task rules, the done
			// rules, and the interactive user section.
			expect(prompt).toContain("You are Kimchi")
			expect(prompt).toContain("## Doing the task")
			expect(prompt).toContain("## Done means the task's criteria pass")
			expect(prompt).toContain("## Working with the user")
			expect(prompt).toContain("## Environment")

			// The sections that were removed: every one of them was either
			// replaced by the two rules above or had no runtime dependency.
			for (const removed of [
				"## Consent & Irreversible Actions",
				"## Harness Notes and Approval",
				"## Documents",
				"## Working Practices",
				"## Guidelines",
				"## Factual Accuracy",
				"## Tool Selection",
				"## Output & Truncation",
				"## Available Tools",
				"## Single-Model Mode",
			]) {
				expect(prompt, `removed section present: ${removed}`).not.toContain(removed)
			}

			// Codemode's own guidance reaches the model through the tool
			// description, not through a system-prompt section.
			const codemodeDescription = toolDescriptionOf(chat[0], "codemode")
			expect(codemodeDescription?.split("Use to filter large results before they reach you")).toHaveLength(2)
			expect(codemodeDescription).not.toContain("const hits")
			expect(prompt).not.toContain("Use read to examine files instead of cat or sed.")
			expect(prompt).not.toContain("Use codemode to batch independent tool calls (Promise.allSettled),")

			// The headless replacement never appears in an interactive session.
			expect(prompt).not.toContain("## Autonomous session")
		},
	)
})
