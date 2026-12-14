import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { STARTUP_TIMEOUT_MS, viewText, waitForText, waitForTurnToSettle } from "./support/assertions.js"
import type { KimchiFixture } from "./support/kimchi-fixture.js"
import { PROMPT_READY, pinStatusLineElements, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

/** Phrase from LSP_SYSTEM_PROMPT that appears in provider requests when the
 *  lsp-tools prompt block is active (i.e. at least one server binary on PATH). */
const LSP_PROMPT_PHRASE = "more precise than running the compiler manually"

/** Status-line text for degraded LSP: marker present, binary missing. */
const LSP_DEGRADED_STATUS_LINE = "gopls not installed"

/** Status-line text for active LSP: binary on PATH and marker present. */
const LSP_ACTIVE_STATUS_LINE = "typescript-language-server"

/** Returns true if any recorded provider request body contains the phrase. */
function anyRequestContains(fixture: KimchiFixture, phrase: string): boolean {
	for (const request of fixture.fake.requests) {
		const bodyText = JSON.stringify(request.body ?? "")
		if (bodyText.includes(phrase)) return true
	}
	return false
}

// =============================================================================
// Scenario 1: Go project with go.mod but gopls NOT on PATH → degraded state
// =============================================================================

test("LSP degraded state shows status-bar segment and omits prompt in a Go project without gopls", async ({
	terminal,
}) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "lsp-degraded-go",
			responses: [{ stream: ["Done."] }],
			env: { KIMCHI_LSP_BINARIES: "" },
			seedHome: (homeDir, workDir) => {
				// The lsp segment is opt-in (hidden by default): pin it so the
				// degraded status text renders in the footer.
				pinStatusLineElements(homeDir, "lsp")
				writeFileSync(join(workDir, "go.mod"), "module example.com/test\n\ngo 1.22\n")
			},
		},
		async (fixture, trace) => {
			// Wait for the status line to render the degraded LSP segment. The
			// footer statuses are applied asynchronously during session_start, so
			// poll instead of snapshotting.
			trace.step("checking status line for degraded LSP status")
			await waitForText(terminal, LSP_DEGRADED_STATUS_LINE, { full: false })

			// Submit a prompt to trigger before_agent_start (which fires the
			// one-time warning) and settle the turn.
			terminal.submit("hello")
			trace.step("submitted prompt")
			await waitForTurnToSettle(fixture.fake.requests)
			trace.step("settled")

			// The LSP system prompt block must NOT appear in any request —
			// no server is active so render() returned undefined.
			expect(anyRequestContains(fixture, LSP_PROMPT_PHRASE)).toBe(false)
		},
	)
})

// =============================================================================
// Scenario 2: No project markers → no LSP segment at all
// =============================================================================

test("LSP segment absent when no project markers are present", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "lsp-no-markers",
			responses: [{ stream: ["Done."] }],
			env: { KIMCHI_LSP_BINARIES: "typescript-language-server,gopls" },
		},
		async (fixture, trace) => {
			// Snapshotting immediately would race the asynchronously-applied
			// footer statuses (a negative assertion passes trivially if checked
			// before they land). Settle a turn first, then assert absence.
			terminal.submit("hello")
			trace.step("submitted prompt")
			await waitForTurnToSettle(fixture.fake.requests)
			trace.step("settled")

			trace.step("checking status line for absence of LSP segment")
			expect(viewText(terminal)).not.toContain("LSP:")

			// No markers → no server active → prompt block omitted.
			expect(anyRequestContains(fixture, LSP_PROMPT_PHRASE)).toBe(false)
		},
	)
})

// =============================================================================
// Scenario 3: TS project with package.json and typescript-language-server on PATH
//             → active LSP, prompt block present, no degraded warning
// =============================================================================

test("LSP active state shows status-bar segment and includes prompt in a TS project", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "lsp-active-ts",
			responses: [{ stream: ["Done."] }],
			env: { KIMCHI_LSP_BINARIES: "typescript-language-server" },
			seedHome: (homeDir, workDir) => {
				// The lsp segment is opt-in (hidden by default): pin it so the
				// active status text renders in the footer.
				pinStatusLineElements(homeDir, "lsp")
				writeFileSync(join(workDir, "package.json"), '{"name":"test","version":"1.0.0"}\n')
			},
		},
		async (fixture, trace) => {
			trace.step("checking status line for active LSP status")
			// Poll instead of snapshotting: the LSP (and any other extension)
			// footer statuses are applied asynchronously during session_start,
			// so an immediate read can race the render.
			await waitForText(terminal, LSP_ACTIVE_STATUS_LINE, { full: false })

			terminal.submit("hello")
			trace.step("submitted prompt")
			await waitForTurnToSettle(fixture.fake.requests)
			trace.step("settled")

			// LSP system prompt MUST appear in requests — server is active.
			expect(anyRequestContains(fixture, LSP_PROMPT_PHRASE)).toBe(true)
		},
	)
})

// =============================================================================
// Scenario 4: Untrusted TypeScript keeps its own status through a narrow resize
// =============================================================================

test("LSP trust-blocked status renders through existing truncation at narrow widths", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "lsp-trust-blocked-narrow",
			trustWorkDir: false,
			responses: [{ stream: ["Done."] }],
			env: { KIMCHI_LSP_BINARIES: "" },
			beforeReady: async (t) => {
				await waitForText(t, "Trust project folder?", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				for (let i = 0; i < 3; i++) {
					t.keyDown()
					await new Promise((resolve) => setTimeout(resolve, 50))
				}
				t.submit("")
			},
			seedHome: (homeDir, workDir) => {
				pinStatusLineElements(homeDir, "lsp")
				writeFileSync(join(workDir, "package.json"), '{"name":"untrusted-ts","version":"1.0.0"}\n')
			},
		},
		async (_fixture, trace) => {
			await waitForText(terminal, "LSP: TypeScript disabled (project not trusted)", { full: false })
			terminal.resize(44, TUI_TEST_CONFIG.rows)
			await waitForText(terminal, "LSP: TypeScript disabled", { full: false })
			expect(viewText(terminal)).toContain(PROMPT_READY)
			expect(viewText(terminal)).not.toContain("not installed")
			expect(viewText(terminal)).not.toContain("failed to start")
			trace.step("narrow footer retained the blocked status prefix and a usable prompt")
		},
	)
})
