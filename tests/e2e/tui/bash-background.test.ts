import { statSync } from "node:fs"
import { expect, test } from "@microsoft/tui-test"
import { STREAM_TIMEOUT_MS, viewText, waitForText, waitForTurnToSettle } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { chatRequests, systemPromptOf, toolDescriptionOf } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

// Deterministic long-running command: prints a line, then sleeps well past
// the initial handoff (2s under the e2e fixture) so the first result yields a background handle,
// and exits on its own shortly after.
// The final echo updates the output log's mtime when the process exits.
const LONG_COMMAND = "echo started && sleep 15 && echo LONG_COMMAND_EXITED"

// Workflow 1: start a slow command, do independent work (read), then block
// with one bounded wait that resolves on the command's natural exit.
test("background bash: slow command + independent read + final outcome via one bounded wait", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "bash-background-concurrent-read-exit",
			responses: [
				// Turn 1: the model starts a long-running background bash command.
				{
					stream: ["Starting a long-running command."],
					toolCalls: [
						{
							id: "call_bash",
							function: {
								name: "bash",
								arguments: JSON.stringify({ command: LONG_COMMAND }),
							},
						},
					],
				},
				// Turn 2: the model does independent work (read) while the
				// process continues — this must NOT be blocked.
				{
					stream: ["Reading a file while the command runs."],
					toolCalls: [
						{
							id: "call_read",
							function: {
								name: "read",
								arguments: JSON.stringify({ path: "README.md" }),
							},
						},
					],
				},
				// Turn 3: nothing else to do — one bounded wait blocks until the
				// command exits (before the 300s default checkpoint).
				{
					stream: ["Nothing more to do; waiting for the command."],
					toolCalls: [
						{
							id: "call_wait",
							function: {
								name: "bash_control",
								arguments: JSON.stringify({ wait: true }),
							},
						},
					],
				},
				// Turn 4: the wait returned with the command's final outcome.
				{ stream: ["The command finished with its output."] },
			],
		},
		async (fixture, trace) => {
			terminal.submit("Run a long command, read a file while it runs, then wait for its outcome")

			// Interim narration folds once the next call runs. Compare the fake
			// provider's read-result timestamp with the process's exit-marker write
			// instead of requiring that narration to remain visible.
			await waitForText(terminal, "The command finished with its output", {
				timeoutMs: STREAM_TIMEOUT_MS * 3,
			})
			const messages = fixture.fake.requests.flatMap(
				(r) => (r.body as { messages?: { role?: string; content?: unknown }[] } | undefined)?.messages ?? [],
			)
			const textOf = (content: unknown): string => (typeof content === "string" ? content : JSON.stringify(content))
			const contains = (needle: string, role?: string) =>
				messages.some((m) => textOf(m.content).includes(needle) && (role === undefined || m.role === role))
			const readResult = fixture.fake.requests.find((request) =>
				JSON.stringify(request.body ?? {}).includes('"call_read"'),
			)
			if (!readResult) throw new Error("Expected the model to submit the independent read result")
			const logReference = messages.find((m) => m.role === "tool" && textOf(m.content).includes(" full log: "))
			const logPath = logReference ? textOf(logReference.content).match(/ full log: ([^\s"]+)/)?.[1] : undefined
			if (!logPath) throw new Error("Expected the background handoff to identify its output log")
			expect(readResult.receivedAt).toBeLessThan(statSync(logPath).mtimeMs)
			trace.step("independent read completed before the background process exited")
			trace.step("wait resolved on exit with the final outcome visible")

			// Channel-aware assertions: the exit arrived INSIDE the wait's
			// tool result (role tool), not as a standalone notification
			// message (role user), and exactly once.
			await waitForTurnToSettle(fixture.fake.requests)
			const systemPrompt = systemPromptOf(chatRequests(fixture)[0])
			// The background-bash rules live in the bash tool's description now,
			// not in the system prompt.
			expect(systemPrompt).not.toContain("harness-owned safety limit")
			expect(systemPrompt).not.toContain("the bash tool's `timeout` parameter")
			expect(systemPrompt).not.toContain("default 60s")
			const bashDescription = toolDescriptionOf(chatRequests(fixture)[0], "bash")
			expect(bashDescription).toContain("harness-owned safety limit")
			expect(bashDescription).not.toContain("the bash tool's `timeout` parameter")
			expect(contains("[Background bash process ended", "tool")).toBe(true)
			expect(contains("[Background bash process ended", "user")).toBe(false)
			// The handoff result names the live log and teaches the watch
			// pattern, so the model can grep instead of polling or re-running.
			expect(contains(" full log: ", "tool")).toBe(true)
			expect(contains("until grep -qE", "tool")).toBe(true)
			// 4 LLM requests: spawn, concurrent read, wait, final.
			expect(fixture.fake.requests.length).toBeGreaterThanOrEqual(4)
		},
	)
})

// Workflow 4: the model attempts to finish with a live background process.
// A user-facing session (the TUI) queues NO forced-disposition reminder —
// the run settles immediately with the process still running, and no
// reminder spin is possible. The unattended rate-limit contract stays
// covered at unit level (bash-control-extension.test.ts) and through the
// headless contract session (agent-session-contract.test.ts).
test("background bash: an unresolved stop settles the run without a forced reminder (user-facing session)", async ({
	terminal,
}) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "bash-background-completion-guard-repeated",
			responses: [
				// Turn 1: the model starts a long-running background bash command.
				{
					stream: ["Starting a long-running command."],
					toolCalls: [
						{
							id: "call_bash",
							function: {
								name: "bash",
								arguments: JSON.stringify({ command: "echo started && sleep 60" }),
							},
						},
					],
				},
				// Turn 2: the model attempts to finish WITHOUT resolving the process —
				// a user-facing session queues no reminder, so the run settles with
				// the process still running.
				{ stream: ["All done!"] },
			],
		},
		async (fixture, trace) => {
			terminal.submit("Run a long command then finish without stopping it")

			// Completion attempt with a tracked process.
			await waitForText(terminal, "All done!", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("completion attempt with a tracked process")

			// The run settles straight away — no continuation, no reminder spin.
			await waitForText(terminal, "ask anything or type", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("run settled with the process still running (no reminder)")

			// No reminder was ever queued for the provider.
			await waitForTurnToSettle(fixture.fake.requests)
			// The last request may be a title-generation side request (no
			// conversation history): count in the last AGENT request.
			const agentRequests = fixture.fake.requests.filter((r) =>
				JSON.stringify((r.body as { messages?: unknown[] } | undefined)?.messages ?? []).includes(
					"Run a long command then finish without stopping it",
				),
			)
			const lastMessages = (agentRequests.at(-1)?.body as { messages?: unknown[] } | undefined)?.messages ?? []
			const lastHistory = JSON.stringify(lastMessages)
			expect(
				lastHistory.split("Task completion requires a disposition for unresolved background bash processes").length - 1,
			).toBe(0)
			// No reminder spin: only the scripted agent turns (spawn,
			// unresolved stop) hit the main queue. Side traffic (title, catalog,
			// classifiers) is excluded because it carries no tools.
			const mainRequests = fixture.fake.requests.filter((r) =>
				Array.isArray(((r as { body?: { tools?: unknown[] } }).body ?? (r as { tools?: unknown[] }))?.tools),
			)
			expect(mainRequests.length).toBeLessThanOrEqual(3)
		},
	)
})

// Cohort workflows (multi-command staggering, streaming-safe exit delivery,
// bounded checkpoints, wait cancellation) live in ./bash-background-cohort.test.ts.

// Workflow: the footer shows a running-shell count while a managed command
// runs in the background, and the segment disappears once it is stopped.
test("background bash: the footer shows '1 shell' while a command runs and hides it once stopped", async ({
	terminal,
}) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "bash-background-footer-shell-count",
			responses: [
				// Turn 1: start a long command; the turn settles while it runs.
				{
					stream: ["Started the command."],
					toolCalls: [
						{
							id: "call_bash",
							function: { name: "bash", arguments: JSON.stringify({ command: "echo alive && sleep 90" }) },
						},
					],
				},
				{ stream: ["It keeps running in the background."] },
				// Turn 2 (user asks to stop): stop it.
				{
					stream: ["Stopping it."],
					toolCalls: [
						{
							id: "call_stop",
							function: {
								name: "bash_control",
								arguments: JSON.stringify({ stop_handles: ["__BASH_HANDLE__"] }),
							},
						},
					],
				},
				{ stream: ["The command is stopped."] },
			],
		},
		async (_fixture, trace) => {
			// The footer is the bottom of the visible screen.
			const footer = () => viewText(terminal).trimEnd().split("\n").slice(-2).join("\n")

			terminal.submit("Start a long command in the background")
			await waitForText(terminal, "It keeps running in the background", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, () => /\b1 shell\b/.test(footer()), { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("footer shows the running shell")

			terminal.submit("Stop the command")
			await waitForText(terminal, "The command is stopped", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, () => !/\bshells?\b/.test(footer()), { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("footer segment hidden once no command runs")
		},
	)
})
