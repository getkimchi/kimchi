import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, Key, test } from "@microsoft/tui-test"
import { fullText, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import type { FakeModel } from "./support/fake-openai-server.js"
import {
	launchKimchi,
	runKimchiSession,
	setCollapseWorkMode,
	setQuietWork,
	TUI_TEST_CONFIG,
} from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

// These scenarios pin the collapse-work view without quiet work.
// quiet-work.test.ts covers the quiet view.

const ALPHA = "ALPHA_COLLAPSE_CONTENT"
const BETA = "BETA_COLLAPSE_CONTENT"
const GAMMA = "GAMMA_COLLAPSE_CONTENT"
const DELTA = "DELTA_COLLAPSE_CONTENT"
const INTERIM = "INTERIM_COLLAPSE_MARKER"
const FINAL = "DISPLAY_MODE_COMPLETE"
type DisplayMode = "all" | "tools" | "off"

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
	writeFileSync(join(workDir, "c.txt"), `${GAMMA}\n`)
	writeFileSync(join(workDir, "d.txt"), `${DELTA}\n`)
}

/** Two segments of two reads each, split by commentary, then a final answer. */
function twoSegmentResponses() {
	return [
		{ toolCalls: [read("r-a", 0, "a.txt"), read("r-b", 1, "b.txt")] },
		{ stream: [INTERIM], toolCalls: [read("r-c", 0, "c.txt"), read("r-d", 1, "d.txt")] },
		{ stream: [FINAL] },
	]
}

const workedRows = (text: string) => text.match(/Worked for [^·\n]*· read 2 files/g) ?? []

// One read, commentary, one read: a single read per segment stays classic in
// "tools", while "all" folds the commentary and makes one row of both reads.
function singleReadResponses() {
	return [
		{ toolCalls: [read("read-alpha", 0, "a.txt")] },
		{ stream: [INTERIM], toolCalls: [read("read-beta", 0, "b.txt")] },
		{ stream: [FINAL] },
	]
}

function expectModeView(text: string, mode: DisplayMode, replay: boolean): void {
	expect(text).toContain(FINAL)
	if (mode !== "all") {
		expect(text).toContain("Read a.txt")
		expect(text).toContain("Read b.txt")
		expect(text).toContain(INTERIM)
		expect(text).not.toContain("read 2 files")
		return
	}
	if (replay) expect(text).toContain("read 2 files")
	else expect(text).toMatch(/✓ Worked for .* · read 2 files/)
	expect(text).not.toContain("Read a.txt")
	expect(text).not.toContain("Read b.txt")
	expect(text).not.toContain(INTERIM)
}

for (const mode of ["all", "tools", "off"] as const) {
	test(`collapseWork ${mode}: transcript, expansion, and replay`, async ({ terminal }) => {
		const exitMarker = `COLLAPSE_WORK_${mode.toUpperCase()}_FIRST_EXIT`
		await runKimchiSession(
			terminal,
			{
				artifactName: `collapse-work-${mode}-success`,
				exitMarker,
				seedHome(homeDir, workDir) {
					setCollapseWorkMode(homeDir, mode)
					setQuietWork(homeDir, false)
					seedFiles(workDir)
				},
				responses: singleReadResponses(),
			},
			async (fixture, trace) => {
				terminal.submit("Show how this display mode handles my work")
				await waitForText(terminal, FINAL, { full: false })
				if (mode === "all") await waitForText(terminal, "read 2 files", { full: false })
				else await waitForText(terminal, "Read b.txt", { full: false })
				expectModeView(viewText(terminal), mode, false)
				trace.step(`${mode}: initial transcript matches the display mode`)

				// With a row on screen the first press only opens it.
				if (mode === "all") {
					terminal.keyPress("o", { ctrl: true })
					await waitForText(terminal, "Read b.txt", { full: false })
				}
				terminal.keyPress("o", { ctrl: true })
				await waitForText(terminal, ALPHA, { full: false })
				await waitForText(terminal, BETA, { full: false })
				await waitForText(terminal, INTERIM, { full: false })
				expect(viewText(terminal)).toContain(FINAL)
				trace.step(`${mode}: expansion reveals both results and interim commentary`)

				terminal.submit("/quit")
				await waitForText(terminal, exitMarker, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				launchKimchi(terminal, fixture, ["--continue"])
				await waitForText(terminal, FINAL, { timeoutMs: STARTUP_TIMEOUT_MS, full: true })
				if (mode === "all") await waitForText(terminal, "read 2 files", { full: true })
				else await waitForText(terminal, "Read b.txt", { full: true })
				expectModeView(fullText(terminal), mode, true)
				trace.step(`${mode}: replay preserves the display mode contract`)
			},
		)
	})
}

test("collapseWork tools: two segments give two rows with the commentary between them", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-tools-two-rows",
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "tools")
				setQuietWork(homeDir, false)
				seedFiles(workDir)
			},
			responses: twoSegmentResponses(),
		},
		async (_fixture, trace) => {
			terminal.submit("Read the four files")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, (text) => workedRows(text).length === 2, { full: false })
			const view = viewText(terminal)
			expect(view).toContain(INTERIM)
			expect(view).not.toContain("Read a.txt")
			expect(view).not.toContain("Read d.txt")
			trace.step("two rows, commentary visible between them")
		},
	)
})

test("collapseWork all: one row per turn and only the final answer", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-all-one-row",
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "all")
				setQuietWork(homeDir, false)
				seedFiles(workDir)
			},
			responses: twoSegmentResponses(),
		},
		async (_fixture, trace) => {
			terminal.submit("Read the four files")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, "read 4 files", { full: false })
			const view = viewText(terminal)
			expect(view).not.toContain(INTERIM)
			expect(workedRows(view)).toHaveLength(0)
			trace.step("one row for the turn, commentary folded, answer visible")
		},
	)
})

test("collapseWork tools: thinking inside a segment folds, the first thinking stays", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-tools-thinking",
			initialModel: "reasoner",
			models: REASONING_MODELS,
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "tools")
				setQuietWork(homeDir, false)
				seedFiles(workDir)
			},
			responses: [
				{ thinking: ["Plan the reads."], stream: ["Starting."], toolCalls: [read("r-a", 0, "a.txt")] },
				{ thinking: ["Second thought."], toolCalls: [read("r-b", 0, "b.txt")] },
				{ stream: [FINAL] },
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Think and read")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, "read 2 files", { full: false })
			const thoughts = viewText(terminal).match(/Thought for/g) ?? []
			expect(thoughts).toHaveLength(1)
			trace.step("only the first thinking line shows; the second folded into the row")
		},
	)
})

test("collapseWork: ctrl+o steps through headers, full output, and back", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-ctrl-o-cycle",
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "tools")
				setQuietWork(homeDir, false)
				seedFiles(workDir)
			},
			responses: twoSegmentResponses(),
		},
		async (_fixture, trace) => {
			terminal.submit("Read the four files")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, "to expand)", { full: false })

			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, "Read a.txt", { full: false })
			expect(viewText(terminal)).toContain("for full output)")
			expect(viewText(terminal)).not.toContain(ALPHA)
			trace.step("press 1 shows tool headers without full output")

			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, ALPHA, { full: false })
			await waitForText(terminal, "to collapse)", { full: false })
			trace.step("press 2 shows full output")

			terminal.keyPress("o", { ctrl: true })
			// Full output can push "Read a.txt" off screen, so wait on the hint.
			await waitForText(terminal, (text) => workedRows(text).length === 2 && !text.includes("to collapse)"), {
				full: false,
			})
			expect(viewText(terminal)).not.toContain(ALPHA)
			expect(viewText(terminal)).not.toContain("Read a.txt")
			trace.step("press 3 folds the rows again")
		},
	)
})

test("collapseWork: ctrl+o shows full output at once when the current turn has no row", async ({ terminal }) => {
	const SECOND_FINAL = "SECOND_TURN_COMPLETE"
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-ctrl-o-no-current-row",
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "tools")
				setQuietWork(homeDir, false)
				seedFiles(workDir)
			},
			responses: [...twoSegmentResponses(), { toolCalls: [read("r-solo", 0, "a.txt")] }, { stream: [SECOND_FINAL] }],
		},
		async (_fixture, trace) => {
			terminal.submit("Read the four files")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, "to expand)", { full: false })
			trace.step("the first turn folds into rows")

			terminal.submit("Read a.txt once more")
			await waitForText(terminal, SECOND_FINAL, { full: false })
			await waitForText(terminal, "Read a.txt", { full: false })
			expect(viewText(terminal)).not.toContain(ALPHA)
			trace.step("the second turn has one classic tool and no row")

			terminal.keyPress("o", { ctrl: true })
			await waitForText(terminal, ALPHA, { full: false })
			trace.step("one press shows full output; rows of the earlier turn do not add an open step")
		},
	)
})

// Mouse events reach kimchi only in fullscreen mode.
test("collapseWork: a click opens only the clicked row", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-click",
			sessionTuiMode: "fullscreen",
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "tools")
				setQuietWork(homeDir, false)
				seedFiles(workDir)
			},
			responses: twoSegmentResponses(),
		},
		async (_fixture, trace) => {
			terminal.submit("Read the four files")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, (text) => workedRows(text).length === 2, { full: false })

			const lines = viewText(terminal).split("\n")
			const row = lines.findIndex((line) => /Worked for [^·]*· read 2 files/.test(line))
			expect(row).toBeGreaterThanOrEqual(0)
			terminal.mousePress(lines[row].indexOf("Worked"), row)

			await waitForText(terminal, "Read a.txt", { full: false })
			const view = viewText(terminal)
			expect(view).toContain("Read b.txt")
			expect(view).not.toContain("Read c.txt")
			expect(view).not.toContain(ALPHA)
			trace.step("the first row opened, the second stayed folded")
		},
	)
})

test("collapseWork: a footer click folds a long opened row", async ({ terminal }) => {
	const longReads = Array.from({ length: 22 }, (_, index) => read(`long-${index}`, index, "a.txt"))
	const responses = [
		{ toolCalls: longReads },
		{ stream: [INTERIM], toolCalls: [read("short-c", 0, "c.txt"), read("short-d", 1, "d.txt")] },
		{ stream: [FINAL] },
	]
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-footer-click",
			sessionTuiMode: "fullscreen",
			models: [{ slug: "basic", displayName: "Fake Basic", contextWindow: 200_000, maxTokens: 8192 }],
			env: {
				KIMCHI_DISABLE_GUARD_LOOP: "1",
				KIMCHI_DISABLE_GUARD_EXPLORATION: "1",
				KIMCHI_DISABLE_NUDGE_CONTINUATION: "1",
				KIMCHI_DISABLE_NUDGE_TODO_EARLY: "1",
			},
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "tools")
				setQuietWork(homeDir, false)
				seedFiles(workDir)
			},
			responses: [
				{
					match: (request) => JSON.stringify(request.body).includes("Name the user's actual task"),
					stream: ["Work Row Footer"],
				},
				...responses,
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Read the files in two work rows")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, /Worked for .*read 22 files/, { full: false })

			let lines = viewText(terminal).split("\n")
			const row = lines.findIndex((line) => /Worked for .*read 22 files/.test(line))
			expect(row).toBeGreaterThanOrEqual(0)
			terminal.mousePress(lines[row].indexOf("Worked"), row)
			await waitForText(terminal, "Read a.txt", { full: false })
			trace.step("the long row opened by its header")

			terminal.keyPress(Key.End, { ctrl: true })
			await waitForText(terminal, "click to collapse", { full: false })
			lines = viewText(terminal).split("\n")
			const footer = lines.findIndex((line) => line.includes("click to collapse"))
			expect(footer).toBeGreaterThanOrEqual(0)
			terminal.mousePress(lines[footer].indexOf("click to collapse"), footer)

			await waitForText(
				terminal,
				(view) =>
					/Worked for .*read 22 files/.test(view) &&
					view.includes(FINAL) &&
					!view.includes("click to collapse") &&
					!view.includes("Read a.txt"),
				{ full: false },
			)
			const view = viewText(terminal)
			expect(view).toContain("read 2 files")
			expect(view).not.toContain("Read c.txt")
			trace.step("the footer folded only the long row; the second stayed folded")
		},
	)
})

for (const mode of ["all", "tools"] as const) {
	test(`collapseWork ${mode}: a failed tool shows as a count, details when opened`, async ({ terminal }) => {
		await runKimchiSession(
			terminal,
			{
				artifactName: `collapse-work-${mode}-failure`,
				seedHome(homeDir, workDir) {
					setCollapseWorkMode(homeDir, mode)
					setQuietWork(homeDir, false)
					seedFiles(workDir)
				},
				responses: [
					{
						toolCalls: [
							read("read-success", 0, "a.txt"),
							{
								id: "bash-failure",
								index: 1,
								function: {
									name: "bash",
									arguments: JSON.stringify({ command: "printf 'SENTINEL_TOOL_ERROR\\n'; exit 1" }),
								},
							},
						],
					},
					{ stream: ["FAILURE_DETAILS_AVAILABLE"] },
				],
			},
			async (_fixture, trace) => {
				terminal.submit("Run one successful read and one failing command")
				await waitForText(terminal, "FAILURE_DETAILS_AVAILABLE", { full: false })
				await waitForText(terminal, "1 failed call", { full: false })
				expect(viewText(terminal)).not.toContain("SENTINEL_TOOL_ERROR")
				trace.step("folded row reports one failure without exposing its output")

				terminal.keyPress("o", { ctrl: true })
				await waitForText(terminal, "printf", { full: false })
				trace.step("opening the row shows the failed command")

				terminal.keyPress("o", { ctrl: true })
				await waitForText(terminal, "SENTINEL_TOOL_ERROR", { full: false })
				trace.step("full output shows the error")
			},
		)
	})
}

for (const mode of ["all", "tools"] as const) {
	test(`collapseWork ${mode}: a submitted plan stays readable after a long run`, async ({ terminal }) => {
		const plan = "# Cache plan\n\nPLAN_BODY_VISIBLE: keep the cache interface."
		await runKimchiSession(
			terminal,
			{
				artifactName: `collapse-work-${mode}-plan`,
				extraArgs: ["--plan=true"],
				seedHome(homeDir, workDir) {
					setCollapseWorkMode(homeDir, mode)
					setQuietWork(homeDir, false)
					seedFiles(workDir)
				},
				responses: [
					{ toolCalls: [read("r-a", 0, "a.txt"), read("r-b", 1, "b.txt")] },
					{ stream: ["Notes."], toolCalls: [read("r-c", 0, "c.txt"), read("r-d", 1, "d.txt")] },
					{ toolCalls: [{ id: "plan", function: { name: "submit_plan", arguments: JSON.stringify({ plan }) } }] },
				],
			},
			async (_fixture, trace) => {
				terminal.submit("Plan the cache work")
				await waitForText(terminal, "Execute the plan", { full: false })
				expect(viewText(terminal)).toContain("PLAN_BODY_VISIBLE")
				trace.step("the plan is readable above the approval menu")
			},
		)
	})
}

test("collapseWork all: a questionnaire is never folded", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-questionnaire",
			extraArgs: ["--plan=true"],
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "all")
				setQuietWork(homeDir, false)
				seedFiles(workDir)
			},
			responses: [
				{ toolCalls: [read("r-a", 0, "a.txt"), read("r-b", 1, "b.txt")] },
				{
					stream: ["One question."],
					textDelayMs: 200,
					toolCalls: [
						{
							id: "q",
							function: {
								name: "questionnaire",
								arguments: JSON.stringify({
									questions: [
										{
											id: "choice",
											type: "single",
											prompt: "QUESTION_PROMPT_VISIBLE",
											options: [
												{ id: "a", label: "Option A" },
												{ id: "b", label: "Option B" },
											],
										},
									],
								}),
							},
						},
					],
				},
				{ toolCalls: [read("r-c", 0, "c.txt"), read("r-d", 1, "d.txt")] },
				{ stream: [FINAL] },
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Read, ask me, read again")
			await waitForText(terminal, "QUESTION_PROMPT_VISIBLE", { full: false })
			trace.step("the questionnaire form shows")
			terminal.keyPress(Key.Enter)
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, (text) => (text.match(/read 2 files/g) ?? []).length === 2, { full: false })
			expect(viewText(terminal)).toContain("QUESTION_PROMPT_VISIBLE")
			trace.step("the answered questionnaire stays visible and splits the rows")
		},
	)
})

test("collapseWork tools: --continue shows the same rows", async ({ terminal }) => {
	const exitMarker = "COLLAPSE_WORK_RESUME_EXIT"
	await runKimchiSession(
		terminal,
		{
			artifactName: "collapse-work-resume",
			exitMarker,
			seedHome(homeDir, workDir) {
				setCollapseWorkMode(homeDir, "tools")
				setQuietWork(homeDir, false)
				seedFiles(workDir)
			},
			responses: twoSegmentResponses(),
		},
		async (fixture, trace) => {
			terminal.submit("Read the four files")
			await waitForText(terminal, FINAL, { full: false })
			await waitForText(terminal, (text) => workedRows(text).length === 2, { full: false })
			terminal.submit("/quit")
			await waitForText(terminal, exitMarker, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			launchKimchi(terminal, fixture, ["--continue"])
			await waitForText(terminal, FINAL, { timeoutMs: STARTUP_TIMEOUT_MS, full: true })
			await waitForText(terminal, (text) => (text.match(/· read 2 files/g) ?? []).length >= 2, { full: true })
			const text = fullText(terminal)
			expect(text).toContain(INTERIM)
			// Resumed rows may have no timing: they say "Done", never a made-up 0s.
			expect(text).not.toMatch(/[✓✗] Worked for 0s/)
			trace.step("the resumed transcript folds into the same two rows")
		},
	)
})
