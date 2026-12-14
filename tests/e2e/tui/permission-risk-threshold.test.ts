/**
 * E2E TUI tests for the classifier risk threshold in auto mode: a
 * "requires-confirmation" answer scored low runs without a permission prompt,
 * like a "safe" answer. A medium score prompts, like a high one; the high case
 * is covered in `permission-prompt.test.ts`.
 *
 * Wiring is the same as in `permission-prompt.test.ts`: `--auto` overrides the
 * fixture's yolo mode, the classifier model slug must be in the models config,
 * and the fake server answers in request order (main turn → classifier → main
 * follow-up).
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const MAIN_MODEL = {
	slug: "basic",
	displayName: "Fake Basic",
	provider: "ai-enabler",
	contextWindow: 200_000,
	maxTokens: 8192,
}
const CLASSIFIER_MODEL = {
	slug: "minimax-m3.1-flash",
	displayName: "MiniMax M3.1 Flash",
	provider: "ai-enabler",
	contextWindow: 200_000,
	maxTokens: 8192,
}

const ALLOW_PROMPT = "Allow the assistant to run this?"

/** Tool-call arguments for a `write` to output.txt — a non-read-only file write. */
const WRITE_ARGS = JSON.stringify({ path: "output.txt", content: "hello world" })

/** Scripted answers: main turn with the write, the classifier's answer, the follow-up. */
function responsesFor(riskScore: "low" | "medium") {
	return [
		{
			stream: ["I'll create the file."],
			toolCalls: [{ function: { name: "write", arguments: WRITE_ARGS } }],
		},
		{
			stream: [
				`{"verdict":"requires-confirmation","reason":"This writes a new file to disk","riskScore":"${riskScore}"}`,
			],
		},
		{ stream: ["File written successfully."] },
	]
}

test("auto mode runs a low-risk requires-confirmation answer without a prompt", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "permission-risk-threshold-low",
			providerId: "kimchi-dev",
			extraArgs: ["--auto"],
			models: [MAIN_MODEL, CLASSIFIER_MODEL],
			responses: responsesFor("low"),
		},
		async (fixture, trace) => {
			terminal.submit("Write a file called output.txt")
			trace.step("submitted user prompt")

			// The follow-up only streams after the write ran. With a prompt
			// on screen the session would wait here instead.
			await waitForText(terminal, "File written successfully.", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("follow-up stream received (ran without asking)")

			// The scripted follow-up alone does not prove the tool ran.
			expect(readFileSync(join(fixture.workDir, "output.txt"), "utf8")).toBe("hello world")
			trace.step("output.txt holds the written content")

			const fullBuffer = terminal
				.getBuffer()
				.map((row: string[]) => row.join(""))
				.join("\n")
			expect(fullBuffer).not.toContain(ALLOW_PROMPT)
			expect(fullBuffer).not.toContain("This writes a new file to disk")
			trace.step("no permission prompt or classifier reason in terminal buffer")
		},
	)
})

test("auto mode prompts for a medium-risk requires-confirmation answer", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "permission-risk-threshold-medium",
			providerId: "kimchi-dev",
			extraArgs: ["--auto"],
			models: [MAIN_MODEL, CLASSIFIER_MODEL],
			responses: responsesFor("medium"),
		},
		async (fixture, trace) => {
			terminal.submit("Write a file called output.txt")
			trace.step("submitted user prompt")

			await waitForText(terminal, ALLOW_PROMPT, { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "medium risk", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("permission prompt with the medium risk badge visible")

			// Nothing ran while the prompt waits for an answer.
			expect(existsSync(join(fixture.workDir, "output.txt"))).toBe(false)
			trace.step("output.txt not written before approval")

			// Approve by pressing Enter (first option = "Yes — just this call").
			terminal.submit("")
			await waitForText(terminal, "File written successfully.", { timeoutMs: STREAM_TIMEOUT_MS })
			expect(readFileSync(join(fixture.workDir, "output.txt"), "utf8")).toBe("hello world")
			trace.step("write ran after approval")
		},
	)
})
