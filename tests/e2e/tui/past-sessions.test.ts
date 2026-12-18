import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, Key, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { PROMPT_PREFIX, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { chatRequests } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

const SEEDED_ID = "01950000-0000-7000-8000-000000abcdef"
const encodeCwdDir = (cwd: string) => `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`

async function typeKeys(terminal: { write(data: string): void }, text: string): Promise<void> {
	for (const ch of text) {
		terminal.write(ch)
		await new Promise((resolve) => setTimeout(resolve, 15))
	}
}

function seedClosedSession(homeDir: string, workDir: string, name: string, answer: string): string {
	const dir = join(homeDir, ".config", "kimchi", "harness", "sessions", encodeCwdDir(workDir))
	mkdirSync(dir, { recursive: true })
	const ts = "2026-12-01T10:00:00.000Z"
	const filePath = join(dir, `2026-12-01T10-00-00-000Z_${SEEDED_ID}.jsonl`)
	const entries = [
		{ type: "session", version: 3, id: SEEDED_ID, timestamp: ts, cwd: workDir },
		{ type: "session_info", id: "e0", parentId: null, timestamp: ts, name },
		{
			type: "message",
			id: "e1",
			parentId: "e0",
			timestamp: ts,
			message: { role: "user", content: "Investigate the bug", timestamp: 1_764_583_200_000 },
		},
		{
			type: "message",
			id: "e2",
			parentId: "e1",
			timestamp: ts,
			message: { role: "assistant", content: [{ type: "text", text: answer }], timestamp: 1_764_583_205_000 },
		},
	]
	writeFileSync(filePath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8")
	return filePath
}

test("autocompletes a closed session with closed badge on an undecided profile and reads it via read_session", async ({
	terminal,
}) => {
	let seededPath = ""
	let seededContent = ""

	await runKimchiSession(
		terminal,
		{
			artifactName: "past-sessions-tui-undecided",
			gitInit: true,
			seedHome: (homeDir, workDir) => {
				seededPath = seedClosedSession(homeDir, workDir, "Checkout rounding", "Fixed decimal rounding in cart.ts.")
				seededContent = readFileSync(seededPath, "utf8")
			},
			responses: [
				{
					toolCalls: [
						{
							function: {
								name: "read_session",
								arguments: JSON.stringify({ session: "@checkout-rounding" }),
							},
						},
					],
				},
				{ stream: ["Cart decimal rounding was fixed."] },
			],
		},
		async (fixture, trace) => {
			await typeKeys(terminal, "@checkout")
			await waitForText(
				terminal,
				(text) =>
					text.includes("@checkout-rounding") && text.includes('"Checkout rounding"') && text.includes("closed"),
				{ timeoutMs: INPUT_TIMEOUT_MS, full: false },
			)
			trace.step("closed session autocomplete visible with closed badge")

			terminal.keyPress(Key.Tab)
			await waitForText(terminal, "@checkout-rounding ", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			terminal.submit("what did it fix?")

			await waitForText(terminal, "Cart decimal rounding was fixed.")
			trace.step("agent read closed session without session-messages prompt")

			expect(viewText(terminal)).not.toContain("Message @checkout-rounding?")
			const requests = chatRequests(fixture).map((r) => JSON.stringify(r.body))
			expect(requests).toHaveLength(2)
			expect(requests[0]).toContain("@checkout-rounding what did it fix?")
			expect(requests[1]).toContain("<past-session-transcript")
			expect(requests[1]).toContain("Fixed decimal rounding in cart.ts.")
			expect(readFileSync(seededPath, "utf8")).toBe(seededContent)
		},
	)
})

test("still offers closed sessions above files in @ autocomplete when session-messages is disabled", async ({
	terminal,
}) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "past-sessions-tui-disabled-profile",
			// Deliberately omit gitInit as well to exercise non-git macOS /var <-> /private/var cwd canonicalization.
			seedHome: (homeDir, workDir) => {
				writeFileSync(join(homeDir, ".config", "kimchi", "harness", "session-messages.json"), '{"enabled":false}')
				writeFileSync(join(workDir, "billing-notes.md"), "# Billing\n", "utf8")
				seedClosedSession(homeDir, workDir, "Billing retry", "Added jittered exponential backoff.")
			},
			responses: [],
		},
		async (_fixture, trace) => {
			await typeKeys(terminal, "@billing")
			await waitForText(
				terminal,
				(text) =>
					text.includes("@billing-retry") &&
					text.includes("closed") &&
					text.includes("billing-notes.md") &&
					text.indexOf("@billing-retry") < text.indexOf("billing-notes.md"),
				{ timeoutMs: INPUT_TIMEOUT_MS, full: false },
			)
			trace.step("closed session shown above matching file with session-messages disabled")

			terminal.keyDown()
			// Tab in the same burst accepts the selected file before the debounced refresh.
			terminal.write("-n\t")
			await waitForText(terminal, `${PROMPT_PREFIX}@billing-notes.md`, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			trace.step("accepted file replaces the entire typed reference")
		},
	)
})

test("puts files above closed sessions for path queries and Tab inserts the file", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "past-sessions-tui-path-files-first",
			seedHome: (homeDir, workDir) => {
				mkdirSync(join(workDir, "internal", "migration"), { recursive: true })
				writeFileSync(join(workDir, "internal", "migration", "001_init.sql"), "select 1;\n", "utf8")
				seedClosedSession(homeDir, workDir, "Fix internal/migration/ rollback", "Fixed rollback handling.")
			},
			responses: [],
		},
		async (_fixture, trace) => {
			await typeKeys(terminal, "@migration/")
			await waitForText(
				terminal,
				(text) => {
					const file = text.indexOf("001_init.sql")
					const session = text.indexOf("@fix-internal-migration")
					return file >= 0 && session >= 0 && file < session
				},
				{ timeoutMs: INPUT_TIMEOUT_MS, full: false },
			)
			trace.step("path file shown above closed session")

			terminal.keyPress(Key.Tab)
			await waitForText(terminal, `${PROMPT_PREFIX}@internal/migration/001_init.sql`, {
				timeoutMs: INPUT_TIMEOUT_MS,
				full: false,
			})
			trace.step("Tab inserted path file")
		},
	)
})
