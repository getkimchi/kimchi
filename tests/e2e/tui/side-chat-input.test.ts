import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, Key, test } from "@microsoft/tui-test"
import { poll } from "@microsoft/tui-test/lib/utils/poll.js"
import { viewText, waitForText, waitForTurnToSettle } from "./support/assertions.js"
import type { FakeResponseRequest } from "./support/fake-openai-server.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const isSideRequest = (request: FakeResponseRequest) => JSON.stringify(request.body ?? null).includes("<side_chat>")

function enableSideChat(homeDir: string): void {
	const path = join(homeDir, ".config", "kimchi", "harness", "settings.json")
	const settings = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>
	writeFileSync(path, JSON.stringify({ ...settings, tuiMode: "fullscreen" }), "utf-8")
}

const CTRL_ALT_LEFT = "\x1b[1;7D"
function sideEditorLines(terminal: Parameters<typeof viewText>[0]): string[] {
	const lines = viewText(terminal).split("\n")
	const border = lines.findLastIndex((line) => line.includes("● side chat"))
	return border >= 0 ? lines.slice(border + 1) : []
}

function sideEditorShows(terminal: Parameters<typeof viewText>[0], needle: string): boolean {
	return sideEditorLines(terminal).some((line) => line.includes(needle))
}

function awaitSideEditor(terminal: Parameters<typeof viewText>[0], needle: string): Promise<boolean> {
	return poll(() => sideEditorShows(terminal, needle), 50, 1_000)
}

test("Escape cancels queued side follow-ups without delivering them after a new prompt", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-abort-queued-input",
			extraArgs: ["--plan=false"],
			seedHome: enableSideChat,
			responses: [
				{
					match: isSideRequest,
					rawDeltas: [{ delta: { content: "Partial reply…" } }, { delta: { content: " finished" }, delayMs: 3_000 }],
				},
				{ match: isSideRequest, stream: ["Fresh answer."] },
				{ match: isSideRequest, stream: ["Unexpected cancelled answer."] },
			],
		},
		async (fixture, trace) => {
			terminal.submit("/btw First question")
			await waitForText(terminal, "Partial reply…", { full: false })
			terminal.submit("Cancelled first")
			expect(await awaitSideEditor(terminal, "Cancelled first")).toBe(true)
			terminal.keyPress("u", { ctrl: true })
			terminal.submit("Cancelled second")
			trace.step("two follow-ups are queued behind the active side reply")

			terminal.keyPress(Key.Escape)
			expect(
				await poll(() => fixture.fake.requests.some((request) => isSideRequest(request) && request.aborted), 50, 2_000),
			).toBe(true)
			expect(await awaitSideEditor(terminal, "Cancelled second")).toBe(true)
			const restoredInput = sideEditorLines(terminal).join("\n")
			expect(restoredInput.match(/Cancelled first/g)).toHaveLength(1)
			expect(restoredInput.match(/Cancelled second/g)).toHaveLength(1)
			trace.step("Escape aborts the request and restores both queued inputs exactly once")

			terminal.write(CTRL_ALT_LEFT)
			terminal.submit("/btw Fresh question")
			await waitForText(terminal, "Fresh answer.", { full: false })
			await waitForTurnToSettle(fixture.fake.requests)
			const cancelledWireText = JSON.stringify(
				fixture.fake.requests.filter(isSideRequest).map((request) => request.body),
			)
			expect(cancelledWireText).not.toContain("Cancelled first")
			expect(cancelledWireText).not.toContain("Cancelled second")
			expect(viewText(terminal)).not.toContain("Unexpected cancelled answer.")
			trace.step("cancelled follow-ups were cleared instead of delivered after the fresh prompt")
		},
	)
})

test("acknowledging a side follow-up preserves an independently retyped same-text draft", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-same-text-draft",
			extraArgs: ["--plan=false"],
			seedHome: enableSideChat,
			responses: [
				{
					match: isSideRequest,
					rawDeltas: [{ delta: { content: "Initial reply…" } }, { delta: { content: " finished" }, delayMs: 1_000 }],
				},
				{
					match: isSideRequest,
					rawDeltas: [{ delta: { content: "Follow-up reply…" } }, { delta: { content: " finished" }, delayMs: 3_000 }],
				},
			],
		},
		async (_fixture, trace) => {
			terminal.submit("/btw First question")
			await waitForText(terminal, "Initial reply…", { full: false })
			terminal.submit("continue")
			terminal.keyPress("u", { ctrl: true })
			terminal.write("continue")
			expect(await awaitSideEditor(terminal, "continue")).toBe(true)
			trace.step("the queued submission is replaced by an independently typed draft with identical text")

			await waitForText(terminal, "Follow-up reply…", { full: false })
			expect(sideEditorShows(terminal, "continue")).toBe(true)
			trace.step("the user-message acknowledgment clears only the queued input, not the new draft")
		},
	)
})

test("the first of two identical side submissions cannot hide the later pending input", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-identical-submissions",
			extraArgs: ["--plan=false"],
			seedHome: enableSideChat,
			responses: [
				{
					match: isSideRequest,
					rawDeltas: [{ delta: { content: "Initial reply…" } }, { delta: { content: " finished" }, delayMs: 3_000 }],
				},
				{
					match: isSideRequest,
					rawDeltas: [
						{ delta: { content: "First follow-up reply…" } },
						{ delta: { content: " finished" }, delayMs: 10_000 },
					],
				},
			],
		},
		async (_fixture, trace) => {
			terminal.submit("/btw First question")
			await waitForText(terminal, "Initial reply…", { full: false })
			terminal.submit("continue")
			expect(await awaitSideEditor(terminal, "continue")).toBe(true)
			terminal.keyPress("u", { ctrl: true })
			terminal.submit("continue")
			expect(await awaitSideEditor(terminal, "continue")).toBe(true)
			trace.step("two identical follow-ups are queued independently")

			await waitForText(terminal, "First follow-up reply…", { full: false })
			expect(sideEditorShows(terminal, "continue")).toBe(true)
			trace.step("the first acknowledgment leaves the second identical follow-up visible while its own reply waits")
		},
	)
})

test("a follow-up submitted during a side reply stays visible as pending input", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-pending-input",
			extraArgs: ["--plan=false"],
			seedHome: enableSideChat,
			responses: [
				{
					match: isSideRequest,
					rawDeltas: [{ delta: { content: "Partial reply…" } }, { delta: { content: " finished" }, delayMs: 3_000 }],
				},
				{ match: isSideRequest, stream: ["Follow-up answer."] },
			],
		},
		async (_fixture, trace) => {
			terminal.submit("/btw First question")
			await waitForText(terminal, "Partial reply…", { full: false })
			trace.step("the first side reply is still streaming")

			terminal.submit("Follow-up while busy")
			expect(await poll(() => viewText(terminal).includes("Follow-up while busy"), 50, 1_000)).toBe(true)
			trace.step("the submitted follow-up remains visible while the first reply continues")

			await waitForText(terminal, "Follow-up answer.", { full: false })
			terminal.write("Draft after follow-up")
			await waitForText(terminal, "Draft after follow-up", { full: false })
			const draftLine = viewText(terminal)
				.split("\n")
				.find((line) => line.includes("Draft after follow-up"))
			expect(draftLine).not.toContain("Follow-up while busy")
			trace.step("the queued follow-up runs and its acknowledged text leaves the editor")
		},
	)
})

test("Page Up and Page Down scroll whichever chat has focus", async ({ terminal }) => {
	const mainLines = Array.from({ length: 60 }, (_, index) => `Main line ${index + 1} of 60.`)
	const sideLines = Array.from({ length: 80 }, (_, index) => `Side line ${index + 1} of 80.`)
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-paging-focus",
			extraArgs: ["--plan=false"],
			seedHome: enableSideChat,
			responses: [
				{ match: (request) => !isSideRequest(request), stream: [mainLines.join("\n")] },
				{ match: isSideRequest, stream: [sideLines.join("\n")] },
			],
		},
		async (_fixture, trace) => {
			terminal.submit("Write the main report.")
			await waitForText(terminal, "Main line 60 of 60.", { full: false })
			terminal.submit("/btw Write the side report.")
			await waitForText(terminal, "Side line 80 of 80.", { full: false })
			expect(viewText(terminal)).toContain("Main line 60 of 60.")
			trace.step("both transcripts start pinned to their latest lines with side chat focused")

			const showsEnds = (main: boolean, side: boolean) => {
				const text = viewText(terminal)
				return text.includes("Main line 60 of 60.") === main && text.includes("Side line 80 of 80.") === side
			}

			terminal.keyPress(Key.PageUp)
			expect(await poll(() => showsEnds(true, false), 50, 1_000)).toBe(true)
			trace.step("side-focused Page Up scrolls only the side transcript")

			terminal.keyPress(Key.PageDown)
			expect(await poll(() => showsEnds(true, true), 50, 1_000)).toBe(true)
			trace.step("side-focused Page Down returns only the side transcript to its end")

			terminal.write(CTRL_ALT_LEFT)
			await waitForText(terminal, "○ Side chat", { full: false })
			terminal.keyPress(Key.PageUp)
			expect(await poll(() => showsEnds(false, true), 50, 1_000)).toBe(true)
			trace.step("main-focused Page Up preserves the existing main-chat scrolling path")

			terminal.keyPress(Key.PageDown)
			expect(await poll(() => showsEnds(true, true), 50, 1_000)).toBe(true)
			trace.step("main-focused Page Down returns the main transcript to its end")
		},
	)
})
