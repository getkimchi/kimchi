/**
 * V3 uses ordinary runtime permission-mode changes: switch to auto when the
 * organization allows it, keep default with a notice otherwise, and refuse
 * to start while Plan mode is active.
 */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { fullText, STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { git } from "./support/pr-watch-targets.js"
import { chatRequests } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

function seedRepository(_homeDir: string, workDir: string): void {
	git(workDir, "config", "user.name", "Ferment V3 fixture")
	git(workDir, "config", "user.email", "ferment-v3@example.invalid")
	git(workDir, "config", "commit.gpgSign", "false")
	writeFileSync(join(workDir, "answer.txt"), "before\n")
	git(workDir, "add", "answer.txt")
	git(workDir, "commit", "-m", "Initial fixture")
}

test("an allowed /ferment switches default mode directly to auto", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "org-policy-ferment-v3-auto",
			gitInit: true,
			seedHome: seedRepository,
			policy: { modes: { plan: true, default: true, auto: true, yolo: false } },
			env: { KIMCHI_PERMISSIONS: "default" },
			responses: [{ stream: ["No changes needed."] }],
		},
		async (_fixture, trace) => {
			terminal.submit("/ferment inspect the existing answer file")
			await waitForText(terminal, "No changes needed.", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, /^auto(?: → shift\+tab)? ·/m, { full: false })
			expect(fullText(terminal)).not.toContain("Elevate for unattended execution?")
			trace.step("V3 switched to auto without V1's scoping and elevation dialogs")
		},
	)
})

test("a disallowed auto mode stays in default and explains the approval fallback", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "org-policy-ferment-v3-default",
			gitInit: true,
			seedHome: seedRepository,
			policy: { modes: { plan: true, default: true, auto: false, yolo: false } },
			env: { KIMCHI_PERMISSIONS: "default" },
			responses: [{ stream: ["No changes needed."] }],
		},
		async (_fixture, trace) => {
			terminal.submit("/ferment inspect the existing answer file")
			await waitForText(terminal, "No changes needed.", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "/ferment will ask before pushing")
			expect(fullText(terminal)).toContain("policy doesn't allow auto mode")
			expect(fullText(terminal)).not.toContain("Elevate for unattended execution?")
			trace.step("V3 retained default mode and showed the PR authorization fallback")
		},
	)
})

test("Plan mode refuses /ferment before a model prompt is sent", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "org-policy-ferment-v3-plan",
			gitInit: true,
			seedHome: seedRepository,
			env: { KIMCHI_PERMISSIONS: "plan" },
			responses: [],
		},
		async (fixture, trace) => {
			terminal.submit("/ferment implement a change")
			await waitForText(terminal, "Leave Plan mode to start a /ferment run.")
			expect(chatRequests(fixture)).toEqual([])
			trace.step("the V3 guard ran before the ordinary user message")
		},
	)
})
