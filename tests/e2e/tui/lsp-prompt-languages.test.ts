import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { waitForText, waitForTurnToSettle } from "./support/assertions.js"
import type { KimchiFixture } from "./support/kimchi-fixture.js"
import { pinStatusLineElements, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

/** The LSP status segment names the active server (pyright in a Python
 *  project). The system prompt carries no LSP block any more — the guidance
 *  rides on the lsp_* tool descriptions — so the status line is where the
 *  session's active language is visible. */
const ACTIVE_LANGUAGE_LINE = "pyright"

/** The stale hardcoded claim the derived line replaced — must be gone. */
const STALE_LANGUAGE_CLAIM = "currently TypeScript and Go"

/** Returns true if any recorded provider request body contains the phrase. */
function anyRequestContains(fixture: KimchiFixture, phrase: string): boolean {
	for (const request of fixture.fake.requests) {
		const bodyText = JSON.stringify(request.body ?? "")
		if (bodyText.includes(phrase)) return true
	}
	return false
}

test("LSP names the session's active language in a Python project", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "lsp-active-python",
			responses: [{ stream: ["Done."] }],
			env: { KIMCHI_LSP_BINARIES: "pyright-langserver" },
			seedHome: (homeDir, workDir) => {
				// The lsp segment is opt-in (hidden by default): pin it so the
				// active-server status renders in the footer.
				pinStatusLineElements(homeDir, "lsp")
				writeFileSync(join(workDir, "pyproject.toml"), '[project]\nname = "test"\nversion = "0.1.0"\n')
			},
		},
		async (fixture, trace) => {
			trace.step("checking status line for active LSP status")
			// Poll instead of snapshotting: footer statuses are applied
			// asynchronously during session_start, so an immediate read can
			// race the render.
			await waitForText(terminal, ACTIVE_LANGUAGE_LINE, { full: false })

			terminal.submit("hello")
			trace.step("submitted prompt")
			await waitForTurnToSettle(fixture.fake.requests)
			trace.step("settled")

			// The active server is named, and the stale hardcoded claim is
			// gone from every provider request.
			expect(anyRequestContains(fixture, STALE_LANGUAGE_CLAIM)).toBe(false)
			// The LSP tools are advertised and carry the guidance in their
			// descriptions — there is no LSP system-prompt section.
			const chat = fixture.fake.requests.find((request) => request.url.includes("/chat/completions"))
			const body = JSON.stringify(chat?.body ?? "")
			expect(body).toContain("lsp_diagnostics")
			expect(body).toContain("more precise than running the compiler manually")
		},
	)
})
