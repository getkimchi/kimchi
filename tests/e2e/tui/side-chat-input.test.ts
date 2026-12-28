import { expect, Key, test } from "@microsoft/tui-test"
import { poll } from "@microsoft/tui-test/lib/utils/poll.js"
import { viewText, waitForText, waitForTurnToSettle } from "./support/assertions.js"
import type { FakeResponseRequest } from "./support/fake-openai-server.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const isSideRequest = (request: FakeResponseRequest) => JSON.stringify(request.body ?? null).includes("<side_chat>")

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
			sessionTuiMode: "fullscreen",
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
			await waitForText(terminal, "Steering: Cancelled first", { full: false })
			expect(sideEditorShows(terminal, "Cancelled first")).toBe(false)
			terminal.write("Cancelled second")
			terminal.keyPress(Key.Enter, { alt: true })
			await waitForText(terminal, "Follow-up: Cancelled second", { full: false })
			trace.step("one steering message and one follow-up are queued behind the active side reply")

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

test("side chat lists steering and follow-up queues above an empty editor", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-queue-display",
			extraArgs: ["--plan=false"],
			sessionTuiMode: "fullscreen",
			responses: [
				{
					match: isSideRequest,
					rawDeltas: [{ delta: { content: "Partial reply…" } }, { delta: { content: " finished" }, delayMs: 3_000 }],
				},
			],
		},
		async (_fixture, trace) => {
			terminal.submit("/btw First question")
			await waitForText(terminal, "Partial reply…", { full: false })
			terminal.submit("Steer queued")
			await waitForText(terminal, "Steering: Steer queued", { full: false })
			expect(sideEditorShows(terminal, "Steer queued")).toBe(false)

			terminal.write("Follow queued")
			terminal.keyPress(Key.Enter, { alt: true })
			await waitForText(terminal, "Follow-up: Follow queued", { full: false })
			await waitForText(terminal, "edit all queued messages", { full: false })
			expect(sideEditorShows(terminal, "Steer queued")).toBe(false)
			expect(sideEditorShows(terminal, "Follow queued")).toBe(false)
			trace.step("both queue types are listed above the side editor, which stays empty after each submit")
		},
	)
})

test("queued side inputs are delivered, answered, and removed from the pending display", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-queue-delivery",
			extraArgs: ["--plan=false"],
			sessionTuiMode: "fullscreen",
			responses: [
				{
					match: isSideRequest,
					rawDeltas: [{ delta: { content: "Partial reply…" } }, { delta: { content: " finished" }, delayMs: 3_000 }],
				},
				{ match: isSideRequest, stream: ["Steering answer."] },
				{ match: isSideRequest, stream: ["Follow-up answer."] },
			],
		},
		async (fixture, trace) => {
			terminal.submit("/btw First question")
			await waitForText(terminal, "Partial reply…", { full: false })
			terminal.submit("Deliver steering")
			await waitForText(terminal, "Steering: Deliver steering", { full: false })
			terminal.write("Deliver follow-up")
			terminal.keyPress(Key.Enter, { alt: true })
			await waitForText(terminal, "Follow-up: Deliver follow-up", { full: false })

			await waitForText(terminal, "Steering answer.", { full: false })
			await waitForText(terminal, "Follow-up answer.", { full: false })
			await waitForTurnToSettle(fixture.fake.requests)
			const wireText = JSON.stringify(fixture.fake.requests.filter(isSideRequest).map((request) => request.body))
			expect(wireText).toContain("Deliver steering")
			expect(wireText).toContain("Deliver follow-up")
			const rendered = viewText(terminal)
			expect(rendered).toContain("Steering answer.")
			expect(rendered).toContain("Follow-up answer.")
			expect(rendered).not.toContain("Steering:")
			expect(rendered).not.toContain("Follow-up:")
			expect(rendered).not.toContain("edit all queued messages")
			trace.step("both queue types reached the side session and were answered, and their pending lines cleared")
		},
	)
})

test("Alt+Up restores every queued side message into the editor", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-edit-queued-input",
			extraArgs: ["--plan=false"],
			sessionTuiMode: "fullscreen",
			responses: [
				{
					match: isSideRequest,
					rawDeltas: [{ delta: { content: "Partial reply…" } }, { delta: { content: " finished" }, delayMs: 3_000 }],
				},
			],
		},
		async (_fixture, trace) => {
			terminal.submit("/btw First question")
			await waitForText(terminal, "Partial reply…", { full: false })
			terminal.submit("Restore steering")
			await waitForText(terminal, "Steering: Restore steering", { full: false })
			terminal.write("Restore follow-up")
			terminal.keyPress(Key.Enter, { alt: true })
			await waitForText(terminal, "Follow-up: Restore follow-up", { full: false })

			terminal.write("\x1b[1;3A")
			expect(await awaitSideEditor(terminal, "Restore follow-up")).toBe(true)
			const restoredInput = sideEditorLines(terminal).join("\n")
			expect(restoredInput.match(/Restore steering/g)).toHaveLength(1)
			expect(restoredInput.match(/Restore follow-up/g)).toHaveLength(1)
			expect(viewText(terminal)).not.toContain("Steering: Restore steering")
			expect(viewText(terminal)).not.toContain("Follow-up: Restore follow-up")
			trace.step("edit-queued restores both queue types exactly once and clears their pending display")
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
			sessionTuiMode: "fullscreen",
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
