import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import {
	fullText,
	STREAM_TIMEOUT_MS,
	viewText,
	waitForRequest,
	waitForText,
	waitForTurnToSettle,
} from "./support/assertions.js"
import { COOKING_PHRASE } from "./support/collapse-work-scenario.js"
import { type FakeModel, latestAgentChatRequest } from "./support/fake-openai-server.js"
import {
	type KimchiFixture,
	runKimchiSession,
	setCollapseWorkMode,
	setCompaction,
	setQuietWork,
	TUI_TEST_CONFIG,
} from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

// Quiet work is on by default whenever collapse work is "tools" or "all".

const ALPHA = "ALPHA_QUIET_CONTENT"
const BETA = "BETA_QUIET_CONTENT"
const NOTE = "QUIET_NOTE_MARKER"
const INTERIM = "QUIET_INTERIM_MARKER"
const FINAL = "QUIET_WORK_COMPLETE"
const SECRET = "SECRET_THINKING_WORD"
const BEFORE_CLOSURE_ANSWER = "BEFORE_CLOSURE_ANSWER_STAYS_VISIBLE"

const REASONING_MODELS: FakeModel[] = [
	{
		slug: "reasoner",
		displayName: "Fake Reasoner",
		provider: "ai-enabler",
		reasoning: true,
		input: ["text"],
		contextWindow: 128_000,
		maxTokens: 8_192,
	},
]

const read = (id: string, index: number, path: string) => ({
	id,
	index,
	function: { name: "read", arguments: JSON.stringify({ path }) },
})

function seedFiles(workDir: string): void {
	writeFileSync(join(workDir, "a.txt"), `${ALPHA}\n`)
	writeFileSync(join(workDir, "b.txt"), `${BETA}\n`)
}

/**
 * Waits for the request the scripted `<done></done>` answers (the first one
 * carrying `toolCallId`'s result), lets the turn settle, and checks that no
 * agent request followed it.
 */
async function settleAfterDoneMarker(fixture: KimchiFixture, toolCallId: string): Promise<void> {
	const markerRequest = await waitForRequest(
		fixture.fake.requests,
		(request) =>
			request.method === "POST" &&
			request.url.endsWith("/chat/completions") &&
			JSON.stringify(request.body).includes(toolCallId),
		`the request answered by the done marker (after ${toolCallId})`,
	)
	await waitForTurnToSettle(fixture.fake.requests)
	// A re-nudge would add a later agent request.
	expect(latestAgentChatRequest(fixture.fake.requests)).toBe(markerRequest)
}

/** Neither half of a done marker reached the terminal. */
function expectNoDoneMarker(text: string): void {
	expect(text).not.toContain("<done>")
	expect(text).not.toContain("</done>")
}

/** Finished rows only: the bottom line's "✻ Worked for" does not count. */
const finishedRows = (text: string) => text.match(/✓ (Worked for|Done)[^\n]*/g) ?? []

/** Row header lines in any state: running, finished or failed. */
const rowLines = (text: string) => text.match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✓✗] (Working for|Worked for|Done)[^\n]*/g) ?? []

/** Think, note, one read; think, interim note, one read; final answer. */
function twoStepResponses() {
	return [
		{ thinking: ["Plan the first read."], stream: [NOTE], toolCalls: [read("r-a", 0, "a.txt")] },
		{ thinking: ["Plan the second read."], stream: [INTERIM], toolCalls: [read("r-b", 0, "b.txt")] },
		{ stream: [FINAL] },
	]
}

test("quiet work all: the turn reads prompt, one row, answer", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-all",
			initialModel: "reasoner",
			models: REASONING_MODELS,
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "all")
				seedFiles(workDir)
			},
			// A slow answer keeps the turn running after the second read.
			responses: [...twoStepResponses().slice(0, 2), { stream: [FINAL], textDelayMs: 3_000 }],
		},
		async (_fixture, trace) => {
			terminal.submit("Read both files")
			await waitForText(
				terminal,
				(text) => /read 2 files/.test(text) && text.includes(INTERIM) && !text.includes(FINAL),
				{ full: false, timeoutMs: STREAM_TIMEOUT_MS },
			)
			const running = viewText(terminal)
			expect(rowLines(running)).toHaveLength(1)
			// No tool runs now, but the turn is not over.
			expect(rowLines(running)[0]).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Working for /)
			expect(running).not.toContain(NOTE)
			expect(running.indexOf(rowLines(running)[0] ?? "")).toBeLessThan(running.indexOf(INTERIM))
			trace.step("while the turn runs, one row and the newest note under it")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, (text) => finishedRows(text).length === 1 && !text.includes(INTERIM), {
				full: false,
			})
			const view = viewText(terminal)
			expect(rowLines(view)).toHaveLength(1)
			expect(finishedRows(view)[0]).toMatch(/thought[^,]*, read 2 files/)
			expect(view).not.toContain("Thought for")
			expect(view).not.toContain(NOTE)
			expect(view).not.toContain(INTERIM)
			expect(view).not.toContain("Read a.txt")
			trace.step("one row with thought and both reads, then the answer")
		},
	)
})

test("quiet work all: the row says Working while the model thinks between tools", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-all-between-tools",
			initialModel: "reasoner",
			models: REASONING_MODELS,
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "all")
				seedFiles(workDir)
			},
			responses: [
				{ toolCalls: [read("r-a", 0, "a.txt")] },
				{ thinking: ["one ", "two ", "three"], thinkingDelayMs: 1_000, toolCalls: [read("r-b", 0, "b.txt")] },
				{ stream: [FINAL] },
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Read both files")
			await waitForText(terminal, "read 1 file", { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			let samples = 0
			for (let view = viewText(terminal); /read 1 file/.test(view); view = viewText(terminal)) {
				// A repaint can be caught half done, so a view without the row is not a sample.
				const rows = rowLines(view)
				if (view.includes(FINAL)) break
				for (const row of rows) expect(row).toContain("Working")
				samples += rows.length
				await new Promise((resolve) => setTimeout(resolve, 200))
			}
			expect(samples).toBeGreaterThan(5)
			trace.step("the row never says Worked while the model thinks")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, (text) => finishedRows(text).length === 1, { full: false })
			expect(rowLines(viewText(terminal))).toHaveLength(1)
			trace.step("the row finishes after the answer")
		},
	)
})

test("quiet work all: a failed call that the agent recovers from ends with a check mark", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-all-recovered",
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "all")
				seedFiles(workDir)
			},
			responses: [
				{ toolCalls: [read("r-missing", 0, "missing.txt")] },
				{ toolCalls: [read("r-a", 0, "a.txt")] },
				{ stream: [FINAL] },
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Read a file")
			await waitForText(terminal, FINAL, { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, (text) => finishedRows(text).length === 1, { full: false })
			const view = viewText(terminal)
			expect(rowLines(view)).toHaveLength(1)
			expect(rowLines(view)[0]).toMatch(/^✓ Worked for .*1 failed call/)
			trace.step("one finished row with a check mark and the failed count")
		},
	)
})

test("quiet work all: a turn where every call failed ends with a cross", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-all-failed",
			seedHome(homeDir) {
				setCollapseWorkMode(homeDir, "all")
			},
			responses: [{ toolCalls: [read("r-missing", 0, "missing.txt")] }, { stream: [FINAL] }],
		},
		async (_fixture, trace) => {
			terminal.submit("Read a file")
			await waitForText(terminal, FINAL, { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, /✗ Worked for [^\n]*1 failed call/, { full: false })
			expect(rowLines(viewText(terminal))).toHaveLength(1)
			trace.step("one row with a cross")
		},
	)
})

test("quiet work all: Esc during a command keeps one row and the last note under it", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-all-esc",
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "all")
				seedFiles(workDir)
			},
			responses: [
				{ stream: [NOTE], toolCalls: [read("r-a", 0, "a.txt")] },
				{
					stream: [INTERIM],
					toolCalls: [
						{
							id: "call_bash",
							function: { name: "bash", arguments: JSON.stringify({ command: "sleep 30 && echo done" }) },
						},
					],
				},
				{ stream: [FINAL] },
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Run the slow command")
			await waitForText(terminal, "running 1 command", { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			const running = viewText(terminal)
			expect(rowLines(running)).toHaveLength(1)
			expect(running).toContain(INTERIM)
			expect(running).not.toContain(NOTE)
			trace.step("one row and the newest note while the command runs")
			terminal.keyEscape()
			// Esc aborts the command, so it gets a failed result.
			await waitForText(terminal, "Operation aborted", { full: false })
			await waitForText(terminal, "1 failed call", { full: false })
			const view = viewText(terminal)
			const rows = rowLines(view)
			expect(rows).toHaveLength(1)
			expect(rows[0]).toContain("read 1 file")
			expect(view.indexOf(rows[0] ?? "")).toBeLessThan(view.indexOf(INTERIM))
			expect(view).not.toContain(NOTE)
			expect(view).not.toContain(FINAL)
			trace.step("after Esc one row stays, with the last note under it")
		},
	)
})

test("quiet work all: the answer before an agent-started completion run stays visible", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-run-end-answer",
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "all")
				seedFiles(workDir)
			},
			responses: [
				{
					toolCalls: [
						{
							id: "create-todo",
							function: {
								name: "create_todos",
								arguments: JSON.stringify({
									scope: { kind: "global" },
									todos: [{ content: "Keep this item open", status: "pending" }],
								}),
							},
						},
					],
				},
				{ stream: ["One pending item recorded."] },
				{ stream: [BEFORE_CLOSURE_ANSWER] },
				// The unfinished global list starts a completion run. Its tool
				// work must not swallow the preceding run's distinct answer.
				{ toolCalls: [read("read-a", 0, "a.txt")] },
				{ stream: ["Completion run finished."] },
			],
		},
		async (fixture, trace) => {
			terminal.submit("Create one pending global todo")
			await waitForText(terminal, "One pending item recorded.")
			await waitForTurnToSettle(fixture.fake.requests)
			trace.step("an unfinished global todo is ready")

			terminal.submit("any blockers?")
			await waitForText(terminal, "Completion run finished.", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForTurnToSettle(fixture.fake.requests)
			await waitForText(terminal, "read 1 file", { full: false })
			expect(viewText(terminal)).toContain(BEFORE_CLOSURE_ANSWER)
			trace.step("the response remains visible after the completion run settles")

			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, "Read a.txt", { full: false })
			expect(viewText(terminal)).toContain(BEFORE_CLOSURE_ANSWER)
			trace.step("ctrl+o expands the row without hiding the response")
		},
	)
})

test("quiet work tools: thinking folds into rows, the notes between them stay", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-tools",
			initialModel: "reasoner",
			models: REASONING_MODELS,
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "tools")
				seedFiles(workDir)
			},
			responses: twoStepResponses(),
		},
		async (_fixture, trace) => {
			terminal.submit("Read both files")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, (text) => finishedRows(text).length === 2, { full: false })
			const view = viewText(terminal)
			// Thinking right after a row's tools belongs to that row, so the
			// first row holds both thoughts.
			const [first, second] = finishedRows(view)
			expect(first).toMatch(/thought[^,]*, read 1 file/)
			expect(second).toContain("read 1 file")
			expect(second).not.toContain("thought")
			expect(view).toContain(NOTE)
			expect(view).toContain(INTERIM)
			expect(view).not.toContain("Thought for")
			trace.step("each row carries its thinking, notes stay visible")
		},
	)
})

test("quiet work: no thinking text is on screen while the model thinks", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-thinking-hidden",
			initialModel: "reasoner",
			models: REASONING_MODELS,
			seedHome(homeDir) {
				setCollapseWorkMode(homeDir, "all")
			},
			responses: [
				{
					thinking: [`${SECRET} one. `, `${SECRET} two. `, `${SECRET} three. `, `${SECRET} four.`],
					thinkingDelayMs: 700,
					stream: [FINAL],
				},
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Think about it")
			await waitForText(terminal, COOKING_PHRASE, { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("the status line shows a cooking phrase")
			for (let sample = 0; sample < 10; sample++) {
				const view = viewText(terminal)
				if (view.includes(FINAL)) break
				expect(view).not.toContain(SECRET)
				await new Promise((resolve) => setTimeout(resolve, 200))
			}
			trace.step("no thinking text while it streams")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, "Thought for", { full: false })
			expect(viewText(terminal)).not.toContain(SECRET)
			trace.step("a turn without tools keeps one Thought line")
		},
	)
})

test("quiet work: a slow command shows a cooking phrase and folds into a row", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-slow-command",
			seedHome(homeDir) {
				setCollapseWorkMode(homeDir, "tools")
			},
			responses: [
				{
					toolCalls: [
						{
							id: "call_bash",
							function: { name: "bash", arguments: JSON.stringify({ command: "sleep 3 && echo done" }) },
						},
					],
				},
				{ stream: [FINAL] },
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Run the slow command")
			await waitForText(terminal, COOKING_PHRASE, { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("the status line shows a cooking phrase")
			await waitForText(terminal, "running 1 command", { full: false })
			const running = viewText(terminal)
			expect(running).not.toContain("sleep 3")
			expect(running).not.toContain("No output yet")
			expect(running).not.toMatch(/Running command/)
			trace.step("while it runs, the row shows progress and the command's block stays hidden")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, (text) => finishedRows(text).length === 1, { full: false })
			expect(finishedRows(viewText(terminal))[0]).toContain("ran 1 command")
			trace.step("the single command folds into a row")
		},
	)
})

test("quiet work: ctrl+o shows a running command's block", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-running-ctrl-o",
			seedHome(homeDir) {
				setCollapseWorkMode(homeDir, "tools")
			},
			responses: [
				{
					toolCalls: [
						{
							id: "call_bash",
							function: { name: "bash", arguments: JSON.stringify({ command: "sleep 6 && echo done" }) },
						},
					],
				},
				{ stream: [FINAL] },
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Run the slow command")
			await waitForText(terminal, "running 1 command", { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			expect(viewText(terminal)).not.toContain("sleep 6")
			trace.step("the running command is a row only")
			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, "sleep 6", { full: false })
			expect(viewText(terminal)).not.toContain(FINAL)
			trace.step("ctrl+o opens the row and shows the running block")
		},
	)
})

test("quiet work: think, one tool, answer is one row", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-single-tool",
			initialModel: "reasoner",
			models: REASONING_MODELS,
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "tools")
				seedFiles(workDir)
			},
			responses: [{ thinking: ["Read it."], toolCalls: [read("r-a", 0, "a.txt")] }, { stream: [FINAL] }],
		},
		async (_fixture, trace) => {
			terminal.submit("Read a file")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, (text) => finishedRows(text).length === 1, { full: false })
			const view = viewText(terminal)
			expect(finishedRows(view)[0]).toMatch(/thought[^,]*, read 1 file/)
			expect(view).not.toContain("Read a.txt")
			expect(view).not.toContain("Thought for")
			trace.step("one row, no classic tool block, no Thought line")
		},
	)
})

test("quiet work: a single operation expands to its result before and after compaction", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-single-operation-result",
			seedHome(homeDir) {
				setCollapseWorkMode(homeDir, "tools")
				setCompaction(homeDir, { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1 })
			},
			responses: [
				{
					toolCalls: [
						{
							id: "call_confirm_todos",
							function: {
								name: "confirm_todos",
								arguments: JSON.stringify({ inputRevision: 1, expected: [] }),
							},
						},
					],
					usage: { prompt_tokens: 100, completion_tokens: 20 },
				},
				{
					stream: ["The todo list is confirmed. Let me know if you want anything else."],
					usage: { prompt_tokens: 100, completion_tokens: 20 },
				},
				{
					match: (request) => JSON.stringify(request.body).includes("context summarization assistant"),
					stream: ["POST_COMPRESSION_SUMMARY"],
				},
				{
					toolCalls: [
						{
							id: "call_confirm_todos_after_compaction",
							function: {
								name: "confirm_todos",
								arguments: JSON.stringify({ inputRevision: 2, expected: [] }),
							},
						},
					],
					usage: { prompt_tokens: 100, completion_tokens: 20 },
				},
				{ stream: ["<done></done>"], usage: { prompt_tokens: 100, completion_tokens: 20 } },
			],
		},
		async (fixture, trace) => {
			terminal.submit("Confirm the empty todo list")
			await waitForText(terminal, "ran 1 operation", { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			expect(viewText(terminal)).not.toContain("Confirmed 0 todos in global")
			trace.step("the generic operation folds into one row")

			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, "for full output", { full: false })
			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, "Confirmed 0 todos in global", { full: false })
			trace.step("ordinary Ctrl+O full output includes the operation result")

			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, "to expand)", { full: false })
			terminal.submit("/compact")
			await waitForText(terminal, "Compacted from", { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("the ordinary row folds again and real compaction completes")

			terminal.submit("Confirm the empty todo list after compaction")
			await waitForText(
				terminal,
				(text) => (text.match(/(?:Worked for|Done)[^\n]*ran 1 operation/g) ?? []).length === 2,
				{ full: false, timeoutMs: STREAM_TIMEOUT_MS },
			)
			await settleAfterDoneMarker(fixture, "call_confirm_todos_after_compaction")
			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, "for full output", { full: false })
			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, "Confirmed 0 todos in global", { full: false })
			expectNoDoneMarker(fullText(terminal))
			trace.step("post-compaction full output includes the result and hides the done marker")
		},
	)
})

test("quiet work all: a suppressed done marker preserves the final explanation", async ({ terminal }) => {
	const explanation = "Instead, I made a premature comparison."
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-done-preserves-explanation",
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "all")
				seedFiles(workDir)
			},
			responses: [
				{ toolCalls: [read("read-before-answer", 0, "a.txt")], usage: { prompt_tokens: 100, completion_tokens: 20 } },
				{
					stream: [explanation],
					toolCalls: [
						{
							id: "confirm-after-explanation",
							function: {
								name: "confirm_todos",
								arguments: JSON.stringify({ inputRevision: 1, expected: [] }),
							},
						},
					],
					usage: { prompt_tokens: 100, completion_tokens: 20 },
				},
				{ stream: ["<done></done>"], usage: { prompt_tokens: 100, completion_tokens: 20 } },
			],
		},
		async (fixture, trace) => {
			terminal.submit("Give me the final explanation")
			await waitForText(terminal, "read 1 file, ran 1 operation", { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			await settleAfterDoneMarker(fixture, "confirm-after-explanation")
			expect(viewText(terminal)).toContain(explanation)
			expectNoDoneMarker(fullText(terminal))
			trace.step("the final explanation stays visible instead of the protocol marker")
		},
	)
})

test("quiet work: ctrl+t shows thinking text again", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-ctrl-t",
			initialModel: "reasoner",
			models: REASONING_MODELS,
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "tools")
				seedFiles(workDir)
			},
			responses: [{ thinking: [`${SECRET} plan.`], toolCalls: [read("r-a", 0, "a.txt")] }, { stream: [FINAL] }],
		},
		async (_fixture, trace) => {
			terminal.submit("Read a file")
			await waitForText(terminal, FINAL, { full: false })
			expect(viewText(terminal)).not.toContain(SECRET)
			terminal.keyPress("t", { ctrl: true })
			await waitForText(terminal, SECRET, { full: false })
			trace.step("ctrl+t brings the thinking text back")
		},
	)
})

test("quiet work off: the Thought line and the classic single tool come back", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-off",
			initialModel: "reasoner",
			models: REASONING_MODELS,
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "tools")
				setQuietWork(homeDir, false)
				seedFiles(workDir)
			},
			responses: [{ thinking: ["Read it."], toolCalls: [read("r-a", 0, "a.txt")] }, { stream: [FINAL] }],
		},
		async (_fixture, trace) => {
			terminal.submit("Read a file")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, "Thought for", { full: false })
			const view = viewText(terminal)
			expect(view).toContain("Read a.txt")
			expect(finishedRows(view)).toHaveLength(0)
			trace.step("the view is collapse work without quiet work")
		},
	)
})

test("collapse work off is unchanged with quiet work on", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "quiet-work-collapse-off",
			initialModel: "reasoner",
			models: REASONING_MODELS,
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "off")
				setQuietWork(homeDir, true)
				seedFiles(workDir)
			},
			responses: [
				{ thinking: ["Read it."], toolCalls: [read("r-a", 0, "a.txt"), read("r-b", 1, "b.txt")] },
				{ stream: [FINAL] },
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Read both files")
			await waitForText(terminal, FINAL, { full: false })
			const view = viewText(terminal)
			expect(view).toContain("Thought for")
			expect(view).toContain("Read a.txt")
			expect(view).toContain("Read b.txt")
			expect(finishedRows(view)).toHaveLength(0)
			trace.step("classic view: Thought line and both tool blocks")
		},
	)
})
