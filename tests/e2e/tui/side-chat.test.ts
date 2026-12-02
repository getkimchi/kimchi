import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, Key, test } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { poll } from "@microsoft/tui-test/lib/utils/poll.js"
import { viewText, waitForText } from "./support/assertions.js"
import type { FakeResponseRequest } from "./support/fake-openai-server.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

/** xterm encoding of ctrl+alt+arrows (modifier 7 = 1 + alt 2 + ctrl 4), as terminals send them without Option-as-Meta. */
const CTRL_ALT_LEFT = "\x1b[1;7D"
const CTRL_ALT_RIGHT = "\x1b[1;7C"

/** Side-session requests carry the side chat's system-prompt block. */
const isSideRequest = (request: FakeResponseRequest) => JSON.stringify(request.body).includes("<side_chat>")
/** `/wrap` drafts in its own session, marked by the wrap-up system prompt. */
const isWrapUpRequest = (request: FakeResponseRequest) => JSON.stringify(request.body).includes("<side_chat_wrap_up>")
const isMainRequest = (request: FakeResponseRequest) => !isSideRequest(request) && !isWrapUpRequest(request)

function enableSideChat(homeDir: string): void {
	const path = join(homeDir, ".config", "kimchi", "harness", "settings.json")
	const settings = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>
	writeFileSync(
		path,
		JSON.stringify({ ...settings, tuiMode: "fullscreen", resources: { "extensions.side-chat-pill": true } }),
		"utf-8",
	)
}

/** Strip the fixture's hermetic pill opt-out: /btw needs no resource at all, only fullscreen mode. */
function sideChatNoOverrides(homeDir: string): void {
	const path = join(homeDir, ".config", "kimchi", "harness", "settings.json")
	const settings = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>
	const resources = settings.resources as Record<string, unknown> | undefined
	// JSON.stringify drops undefined-valued keys, so the opt-out is stripped.
	if (resources) resources["extensions.side-chat-pill"] = undefined
	writeFileSync(path, JSON.stringify({ ...settings, tuiMode: "fullscreen" }), "utf-8")
}

/** Side chat transcripts kept next to the main sessions: `side-chats/<main session id>/<side chat id>.jsonl`. */
function sideChatFiles(homeDir: string): string[] {
	return readdirSync(homeDir, { recursive: true, encoding: "utf-8" })
		.filter((path) => /(^|[/\\])side-chats[/\\][^/\\]+[/\\][^/\\]+\.jsonl$/.test(path))
		.map((path) => join(homeDir, path))
}

/** Click the first on-screen occurrence of `text` (`offset` cells into it). */
function clickText(terminal: Terminal, text: string, offset = 0): void {
	const lines = viewText(terminal).split("\n")
	const row = lines.findIndex((line) => line.includes(text))
	expect(row).toBeGreaterThanOrEqual(0)
	terminal.mousePress(lines[row].indexOf(text) + offset, row)
}

/** Drag-select the first on-screen line containing `text` (character granularity, settled by the release). */
async function selectText(terminal: Terminal, text: string): Promise<void> {
	const lines = viewText(terminal).split("\n")
	const row = lines.findIndex((line) => line.includes(text))
	expect(row).toBeGreaterThanOrEqual(0)
	const col = lines[row].indexOf(text)
	terminal.mouseDown(col, row)
	terminal.mouseTo(col + text.length - 1, row)
	// Let the app process the press+drag before the release, as a real drag would.
	await new Promise((resolve) => setTimeout(resolve, 100))
	terminal.mouseUp(col + text.length - 1, row)
}

/** SGR wheel events inside the transcript (`64` up, `65` down); the row is anchored to the streamed report. */
function wheel(terminal: Terminal, code: 64 | 65, ticks: number): void {
	const lines = viewText(terminal).split("\n")
	const row = lines.findIndex((line) => line.includes("Report line"))
	const y = row >= 0 ? row + 1 : 10 // SGR cells are 1-based
	for (let i = 0; i < ticks; i++) terminal.write(`\x1b[<${code};20;${y}M`)
}

test("the add-to-chat pill follows the selection and hides when it scrolls out of view", async ({ terminal }) => {
	const lines = Array.from({ length: 40 }, (_, i) => `Report line ${i + 1} of the investigation.`)
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-pill-scroll",
			extraArgs: ["--plan=false"],
			seedHome: enableSideChat,
			responses: [{ match: isMainRequest, stream: [lines.join("\n")] }],
		},
		async (_fixture, trace) => {
			terminal.submit("Write me a long report.")
			// The output may finish a few rows above the latest message under
			// parallel runners. Anchor the scroll assertion at the known endpoint.
			terminal.keyPress(Key.End, { ctrl: true })
			await waitForText(terminal, "Report line 40", { full: false })
			trace.step("long assistant report streamed, viewport pinned at its end")

			await selectText(terminal, "Report line 38")
			await waitForText(terminal, "+ Add to side chat", { full: false })
			trace.step("pill appeared under the settled selection")

			wheel(terminal, 64, 20)
			await poll(() => !viewText(terminal).includes("+ Add to side chat"), 100, 5_000).then((hidden) => {
				expect(hidden).toBe(true)
			})
			expect(viewText(terminal)).not.toContain("Report line 38")
			trace.step("selection scrolled out above the viewport — the pill hid instead of floating")

			// Wheel velocity and rendering timing can leave a burst short of the latest
			// message. Keep the wheel interaction, but advance one tick per render poll
			// and assert the rendered destination rather than assuming a tick count.
			await waitForText(
				terminal,
				(text) => {
					if (text.includes("Report line 40")) return true
					wheel(terminal, 65, 1)
					return false
				},
				{ full: false },
			)
			await waitForText(terminal, "Report line 40", { full: false })
			await waitForText(terminal, "+ Add to side chat", { full: false })
			trace.step("scrolled back down — the pill returned under the still-settled selection")
		},
	)
})

test("a fresh settings.json gets /btw by default", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-default-on",
			extraArgs: ["--plan=false"],
			seedHome: sideChatNoOverrides,
			responses: [{ match: isSideRequest, stream: ["Use the LRU cache."] }],
		},
		async (_fixture, trace) => {
			terminal.submit("/btw Which cache?")
			await waitForText(terminal, "Use the LRU cache.", { full: false })
			expect(viewText(terminal)).toContain("Side chat · Which cache?")
			trace.step("/btw is always registered — no resource opt-in — and opens the docked side chat")
		},
	)
})

test("the retired /btw new prefix is a question in a branched side chat", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-retired-new-prefix",
			extraArgs: ["--plan=false"],
			seedHome: enableSideChat,
			responses: [
				{ match: isMainRequest, stream: ["Noted."] },
				{ match: isSideRequest, stream: ["The main codeword is PAPAYA-42."] },
			],
		},
		async (fixture, trace) => {
			terminal.submit("The main-only codeword is PAPAYA-42.")
			await waitForText(terminal, "Noted.", { full: false })

			terminal.submit("/btw new Which cache?")
			await waitForText(terminal, "The main codeword is PAPAYA-42.", { full: false })

			expect(viewText(terminal)).toContain("Side chat · new Which cache?")
			expect(viewText(terminal)).toContain("Branched from the main session")
			expect(viewText(terminal)).not.toContain("Fresh side chat")
			const sideRequest = fixture.fake.requests
				.filter((request) => request.url === "/openai/v1/chat/completions")
				.find(isSideRequest)
			expect(JSON.stringify(sideRequest?.body)).toContain("PAPAYA-42")
			expect(JSON.stringify(sideRequest?.body)).toContain("new Which cache?")
			trace.step("the retired prefix stays in the question and the side request inherits main context")
		},
	)
})

test("side chat answers next to the session and wraps up into a steer for the main agent", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-wrap-up",
			extraArgs: ["--plan=false"],
			seedHome: enableSideChat,
			responses: [
				{ match: isMainRequest, stream: ["Noted."] },
				{ match: isSideRequest, stream: ["Use the LRU cache."] },
				{ match: isWrapUpRequest, stream: ["Switch to the LRU cache."] },
				{ match: isMainRequest, stream: ["Main switched caches."] },
			],
		},
		async (fixture, trace) => {
			const chatRequests = () =>
				fixture.fake.requests.filter((request) => request.url === "/openai/v1/chat/completions")

			terminal.submit("The codeword is PAPAYA-42.")
			await waitForText(terminal, "Noted.", { full: false })

			terminal.submit("/btw Which cache?")
			await waitForText(terminal, "Use the LRU cache.", { full: false })
			expect(viewText(terminal)).toContain("Side chat · Which cache?")
			expect(JSON.stringify(chatRequests().find(isSideRequest)?.body)).toContain("PAPAYA-42")
			trace.step("/btw opens a docked side chat, branched with the main context, that answers the first question")

			terminal.submit("/wrap")
			await waitForText(terminal, "Steering prompt for main session", { full: false })
			expect(viewText(terminal)).toContain("Switch to the LRU cache.")
			const wrapUpBody = JSON.stringify(chatRequests().find(isWrapUpRequest)?.body)
			expect(wrapUpBody).toContain("[User]: Which cache?")
			expect(wrapUpBody).toContain("[Assistant]: Use the LRU cache.")
			expect(wrapUpBody).not.toContain("PAPAYA-42")
			expect(wrapUpBody).not.toContain("<side_chat>")
			trace.step("/wrap drafts a steering prompt from the side thread only, for review in the side editor")

			terminal.write("\r")
			await waitForText(terminal, "Main switched caches.", { full: false })
			expect(viewText(terminal)).not.toContain("Side chat · Which cache?")
			const mainRequest = chatRequests().filter(isMainRequest).at(-1)
			expect(JSON.stringify(mainRequest?.body)).toContain("Switch to the LRU cache.")
			expect(await poll(() => chatRequests().length === 4, 100, 5_000)).toBe(true)
			trace.step("enter sends the draft to the main agent and closes the side chat")
		},
	)
})

test("the side editor hints only the slash commands the side chat can run", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-slash-hints",
			extraArgs: ["--plan=false"],
			seedHome: enableSideChat,
			responses: [{ match: isSideRequest, stream: ["Use the LRU cache."] }],
		},
		async (_fixture, trace) => {
			terminal.submit("/btw Which cache?")
			await waitForText(terminal, "Use the LRU cache.", { full: false })
			trace.step("side chat open with the side editor focused")

			terminal.write("/")
			// The narrow pane shows labels only (descriptions don't fit the dropdown).
			await waitForText(terminal, "→ wrap", { full: false })
			const view = viewText(terminal)
			expect(view).toContain("close")
			// Main-session commands (e.g. /btw) are not runnable here, so they are not hinted.
			expect(view).not.toContain("btw")
			trace.step("/ hints wrap and close, nothing from the main session")
		},
	)
})

test("a side chat keeps saving and wraps its full thread after automatic compaction", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-compaction-history",
			extraArgs: ["--plan=false"],
			models: [{ slug: "basic", displayName: "Fake Basic", contextWindow: 100_000, maxTokens: 4096 }],
			seedHome(homeDir) {
				enableSideChat(homeDir)
				const path = join(homeDir, ".config", "kimchi", "harness", "settings.json")
				const settings = JSON.parse(readFileSync(path, "utf-8"))
				writeFileSync(path, JSON.stringify({ ...settings, compaction: { reserveTokens: 5000, keepRecentTokens: 1 } }))
			},
			responses: [
				{ match: isMainRequest, stream: ["Main context noted."] },
				{ match: isMainRequest, stream: ["Main context expanded."] },
				{
					match: isSideRequest,
					stream: ["Use the LRU cache."],
					usage: { prompt_tokens: 96_000, completion_tokens: 10 },
				},
				{
					match: (request) => JSON.stringify(request.body).includes("context summarization assistant"),
					stream: ["The main context and cache discussion were condensed."],
				},
				{ match: isSideRequest, stream: ["Set its capacity to 256."] },
				{ match: isWrapUpRequest, stream: ["Use an LRU cache with capacity 256."] },
			],
		},
		async (fixture, trace) => {
			const chatRequests = () =>
				fixture.fake.requests.filter((request) => request.url === "/openai/v1/chat/completions")
			terminal.submit("The main-only codeword is PAPAYA-42.")
			await waitForText(terminal, "Main context noted.", { full: false })
			terminal.submit("Keep that main context.")
			await waitForText(terminal, "Main context expanded.", { full: false })
			terminal.submit("/btw Which cache?")
			await waitForText(terminal, "Use the LRU cache.", { full: false })
			expect(
				await poll(
					() =>
						chatRequests().some((request) => JSON.stringify(request.body).includes("context summarization assistant")),
					100,
					5_000,
				),
			).toBe(true)
			trace.step("the side session automatically compacts its inherited main context and first turn")

			terminal.submit("What capacity?")
			await waitForText(terminal, "Set its capacity to 256.", { full: false })
			expect(
				await poll(
					() => {
						const file = sideChatFiles(fixture.homeDir)[0]
						return file !== undefined && readFileSync(file, "utf-8").includes("Set its capacity to 256.")
					},
					100,
					5_000,
				),
			).toBe(true)
			const transcript = readFileSync(sideChatFiles(fixture.homeDir)[0], "utf-8")
			for (const text of ["Which cache?", "Use the LRU cache.", "What capacity?", "Set its capacity to 256."])
				expect(transcript).toContain(text)
			expect(transcript).not.toContain("PAPAYA-42")
			trace.step("both turns are saved without inherited main messages after compaction")

			terminal.submit("/wrap")
			await waitForText(terminal, "Steering prompt for main session", { full: false })
			const wrap = JSON.stringify(chatRequests().find(isWrapUpRequest)?.body)
			expect(wrap).toContain("[User]: Which cache?")
			expect(wrap).toContain("[Assistant]: Use the LRU cache.")
			expect(wrap).toContain("[User]: What capacity?")
			expect(wrap).toContain("[Assistant]: Set its capacity to 256.")
			expect(wrap).not.toContain("PAPAYA-42")
			trace.step("/wrap receives the full side thread after compaction")
		},
	)
})

test("closing a side chat mid-reply persists it as aborted and shows it interrupted on reopen", async ({
	terminal,
}) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-close-mid-reply",
			extraArgs: ["--plan=false"],
			seedHome: enableSideChat,
			responses: [
				{
					match: isSideRequest,
					rawDeltas: [{ delta: { content: "Partial reply…" } }, { delta: { content: " the rest" }, delayMs: 30_000 }],
				},
			],
		},
		async (fixture, trace) => {
			terminal.submit("/btw Which cache?")
			await waitForText(terminal, "Partial reply…", { full: false })
			expect(viewText(terminal)).not.toContain(" the rest")
			trace.step("the side reply is still streaming when the chat is closed")

			clickText(terminal, "✕")
			expect(await poll(() => !viewText(terminal).includes("Side chat ·"), 100, 5_000)).toBe(true)
			expect(await poll(() => sideChatFiles(fixture.homeDir).length === 1, 100, 5_000)).toBe(true)
			const transcript = readFileSync(sideChatFiles(fixture.homeDir)[0], "utf-8")
			expect(transcript).toContain("Partial reply…")
			expect(transcript).toContain('"stopReason":"aborted"')
			expect(transcript).not.toContain(" the rest")
			trace.step("closing mid-reply saves the partial turn with stopReason aborted")

			terminal.write(CTRL_ALT_RIGHT)
			await waitForText(terminal, "Side chat · New side chat", { full: false })
			clickText(terminal, "≡")
			await waitForText(terminal, "Which cache?  (1 question)", { full: false })
			clickText(terminal, "Which cache?  (1 question)")
			await waitForText(terminal, "Operation aborted", { full: false })
			expect(viewText(terminal)).toContain("Partial reply…")
			trace.step("reopening from history shows the partial reply as interrupted")
		},
	)
})

test("side chat header closes it, lists past chats to reopen, and ctrl+alt+arrows move focus", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "side-chat-header-history",
			extraArgs: ["--plan=false"],
			seedHome: enableSideChat,
			responses: [{ match: isSideRequest, stream: ["Use the LRU cache."] }],
		},
		async (fixture, trace) => {
			terminal.submit("/btw Which cache?")
			await waitForText(terminal, "Use the LRU cache.", { full: false })
			expect(await poll(() => sideChatFiles(fixture.homeDir).length === 1, 100, 5_000)).toBe(true)
			expect(readFileSync(sideChatFiles(fixture.homeDir)[0], "utf-8")).toContain("Use the LRU cache.")
			trace.step("the side thread is saved to its own file after the reply")

			clickText(terminal, "✕")
			expect(await poll(() => !viewText(terminal).includes("Side chat ·"), 100, 5_000)).toBe(true)
			expect(viewText(terminal)).not.toContain("Use the LRU cache.")
			trace.step("✕ closes the side chat")

			terminal.write(CTRL_ALT_RIGHT)
			await waitForText(terminal, "Side chat · New side chat", { full: false })
			trace.step("ctrl+alt+right opens a blank side chat when none is open")

			clickText(terminal, "≡")
			await waitForText(terminal, "Which cache?  (1 question)", { full: false })
			clickText(terminal, "Which cache?  (1 question)")
			await waitForText(terminal, "Use the LRU cache.", { full: false })
			expect(viewText(terminal)).toContain("Side chat · Which cache?")
			trace.step("≡ lists the session's side chats and a click reopens one")

			terminal.write(CTRL_ALT_LEFT)
			await waitForText(terminal, "○ Side chat", { full: false })
			terminal.write(CTRL_ALT_RIGHT)
			await waitForText(terminal, "● Side chat", { full: false })
			trace.step("ctrl+alt+left focuses the main session and ctrl+alt+right the side chat")
		},
	)
})
