import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STREAM_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

/**
 * Widget shows the strip header (`▼ Todos · Global · done/total · ▶ N in progress (F7)`)
 * and todo items when the model writes todos with no explicit scope (default =
 * global). Also verifies the pending status symbol (○) and the static
 * in-progress indicator once the agent run has ended.
 */
test("todo widget renders global scope with status symbols", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "todo-widget-global",
			responses: [
				{
					stream: ["I'll", " add", " a", " todo."],
					toolCalls: [
						{
							function: {
								name: "update_todos",
								arguments: JSON.stringify({
									todos: [
										{ content: "implement widget rendering", status: "in_progress" },
										{ content: "write e2e tests", status: "pending" },
									],
								}),
							},
						},
					],
				},
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Add a todo")
			trace.step("submitted prompt")

			await waitForText(terminal, "Todos · Global · 0/2 ·", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("one-line header visible")

			await waitForText(terminal, "implement widget rendering", { timeoutMs: INPUT_TIMEOUT_MS })
			await waitForText(terminal, "write e2e tests", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("todo items visible")

			// Status: the scripted run ends after the write, so the in_progress
			// item renders statically ("▶ N in progress", no spinner); ○ for
			// pending rows.
			await waitForText(terminal, "1 in progress", { timeoutMs: INPUT_TIMEOUT_MS })
			const text = terminal
				.getViewableBuffer()
				.map((r) => r.join(""))
				.join("\n")
			expect(text).not.toContain("1 running")
			expect(text).toContain("○")
		},
	)
})

/**
 * The widget's one-line header shows counts, active, blocked suffix, and F7 for
 * mixed-status todos.
 */
test("todo widget summary reflects mixed-status counts", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "todo-widget-mixed-status",
			responses: [
				{
					stream: ["Adding", " mixed", " todos."],
					toolCalls: [
						{
							function: {
								name: "update_todos",
								arguments: JSON.stringify({
									todos: [
										{ content: "pending item", status: "pending" },
										{ content: "active item", status: "in_progress" },
										{ content: "blocked item", status: "blocked" },
										{ content: "done item", status: "completed" },
									],
								}),
							},
						},
					],
				},
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Add mixed todos")
			trace.step("submitted prompt")

			await waitForText(terminal, "Todos · Global · 1/4 ·", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "1 blocked", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("header count and blocked suffix visible")

			// The 3-row viewport shows pending/in_progress/blocked; the completed
			// item rolls out of the window (window stays around the active row).
			await waitForText(terminal, "pending item", { timeoutMs: INPUT_TIMEOUT_MS })
			await waitForText(terminal, "active item", { timeoutMs: INPUT_TIMEOUT_MS })
			await waitForText(terminal, "blocked item", { timeoutMs: INPUT_TIMEOUT_MS })
			await waitForText(terminal, "↓ 1 more", { timeoutMs: INPUT_TIMEOUT_MS })
			expect(
				terminal
					.getViewableBuffer()
					.map((r) => r.join(""))
					.join("\n"),
			).not.toContain("done item")
			trace.step("active items visible; completed item rolled out")
		},
	)
})

test("todo widget shows long lists as a scrollable viewport and collapses on toggle", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "todo-widget-rolling-window",
			responses: [
				{
					stream: ["Rolled", " todos."],
					toolCalls: [
						{
							function: {
								name: "update_todos",
								arguments: JSON.stringify({
									todos: Array.from({ length: 19 }, (_, index) => ({
										content: `task ${index + 1}`,
										status: index < 9 ? "completed" : index === 9 ? "in_progress" : "pending",
									})),
								}),
							},
						},
					],
				},
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Create rolling todos")

			// Long lists stay expanded ambiently: a 3-row viewport around the
			// active work, with scroll markers for the rest.
			await waitForText(terminal, "▼ Todos · Global · 9/19 ·", { timeoutMs: STREAM_TIMEOUT_MS, full: false })
			await waitForText(terminal, "↑ 7 more", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			await waitForText(terminal, "  ✓ task 8", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			await waitForText(terminal, "  ✓ task 9", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			// in_progress rows render a static ▶ once the run ends — match the text only.
			await waitForText(terminal, " task 10", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			await waitForText(terminal, "↓ 9 more", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			trace.step("ambient scrollable viewport visible")

			let text = viewText(terminal)
			// Anchor with newline: "  ✓ task 1" alone is a prefix of "  ✓ task 11" etc.
			expect(text).not.toContain("  ✓ task 1\n")
			expect(text).not.toContain("  ○ task 19")

			// Bare `/todos` toggles like F7: the strip collapses to its one-line
			// header. It exactly matches an autocomplete entry, so the first Enter
			// can be swallowed by the completion popup; submit twice (the second
			// submit is a no-op on an already-cleared editor).
			terminal.write("/todos")
			await waitForText(terminal, "/todos", { timeoutMs: INPUT_TIMEOUT_MS })
			terminal.submit("")
			await new Promise((resolve) => setTimeout(resolve, 300))
			terminal.submit("")

			await waitForText(terminal, "● Todos · Global · 9/19 ·", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			text = viewText(terminal)
			expect(text).not.toContain("↓ 9 more")
			trace.step("toggle collapses the strip to its header")
		},
	)
})

test("todo widget anchors completed overflow at the end", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "todo-widget-completed-end",
			responses: [
				{
					stream: ["All", " completed."],
					toolCalls: [
						{
							function: {
								name: "update_todos",
								arguments: JSON.stringify({
									todos: Array.from({ length: 19 }, (_, index) => ({
										content: `task ${index + 1}`,
										status: "completed",
									})),
								}),
							},
						},
					],
				},
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Create completed todos")
			await waitForText(terminal, "All completed.", { timeoutMs: STREAM_TIMEOUT_MS, full: false })

			// An all-completed list auto-hides; `/todos expand` brings it back as
			// the end-anchored viewport. The command exactly matches an
			// autocomplete entry, so the first Enter can be swallowed by the
			// completion popup; submit twice (the second submit is a no-op on an
			// already-cleared editor).
			terminal.write("/todos expand")
			await waitForText(terminal, "/todos expand", { timeoutMs: INPUT_TIMEOUT_MS })
			terminal.submit("")
			await new Promise((resolve) => setTimeout(resolve, 300))
			terminal.submit("")

			await waitForText(terminal, "▼ Todos · Global · 19/19", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			await waitForText(terminal, "↑ 16 more", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			await waitForText(terminal, "  ✓ task 17", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			await waitForText(terminal, "  ✓ task 19", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			trace.step("completed end window visible")

			const text = viewText(terminal)
			// Anchor with newline: "  ✓ task 1" alone is a prefix of "  ✓ task 11" etc.
			expect(text).not.toContain("  ✓ task 1\n")
			expect(text).not.toContain("↓ ")
		},
	)
})
