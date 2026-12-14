/**
 * Remote PR completion: consent-gated push and browser-review approval. These
 * workflows are independent of Ferment commands and use deterministic local
 * completion seams without contacting a remote provider.
 */
import { test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

/**
 * The completion dropdown + consent gates end to end: the
 * KIMCHI_E2E_FAKE_REMOTE_COMPLETION seam fires a deterministic PR-intent
 * completion after session start, driving the REAL completion machinery —
 * collect + verify, the dropdown, consent gates and push orchestration —
 * with KIMCHI_E2E_FAKE_SANDBOX_GIT answering all sandbox git commands (no
 * ssh, no worker — and, unlike session-resume seeding, deterministic across
 * hosts). Declining consent must invoke NO push; the consent-accept path
 * pushes (canned) then fails honestly on the LOCAL pull — the seeded workdir
 * has no reachable origin.
 */
test("PR completion dropdown: push is consent-gated and the local pull fails honestly", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "remote-pr-flow-completion",
			gitInit: true,
			env: {
				KIMCHI_REMOTE_RUN: "1",
				KIMCHI_REMOTE_ENDPOINT: "http://127.0.0.1:1",
				KIMCHI_E2E_FAKE_REMOTE_COMPLETION: "1",
				KIMCHI_E2E_FAKE_SANDBOX_GIT: "1",
			},
			models: [{ slug: "basic", displayName: "Fake Basic", contextWindow: 200_000, maxTokens: 8192 }],
			responses: [{ stream: ["Standing by."] }],
		},
		async (_fixture, trace) => {
			// The env-seamed completion fires the dropdown shortly after boot.
			await waitForText(terminal, "Remote branch kimchi/e2e-fix-login is ready", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})
			trace.step("PR completion dropdown visible")

			// Exactly the four PR-intent entries, user-visible. (The fifth —
			// "Review the diff in browser" — is only offered when plannotator
			// is installed; this fixture has no plannotator, and the
			// KIMCHI_E2E_FAKE_BROWSER_REVIEW seam is not set for this test.)
			await waitForText(terminal, "Request changes (steer the remote agent)", { timeoutMs: INPUT_TIMEOUT_MS })
			await waitForText(terminal, "Push remote changes, pull and continue locally", { timeoutMs: INPUT_TIMEOUT_MS })
			await waitForText(terminal, "Pull the changes to my machine and finish", { timeoutMs: INPUT_TIMEOUT_MS })
			await waitForText(terminal, "Done", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("all four dropdown entries visible")

			// Declining push consent: choose Push (index 2, after IDE) → consent
			// prompt → Cancel → back at the dropdown. No push, no session deletion.
			terminal.keyDown() // → Open in IDE (1)
			terminal.keyDown() // → Push remote changes, pull and continue locally (2)
			terminal.submit("")
			await waitForText(terminal, "Push kimchi/e2e-fix-login to origin and pull it locally?", {
				timeoutMs: INPUT_TIMEOUT_MS,
			})
			trace.step("push consent prompt visible")
			terminal.keyDown() // → Custom instructions (1 of 3)
			terminal.keyDown() // → Cancel (consent is a three-option gate: push, custom, Cancel)
			terminal.submit("")
			trace.step("declined push consent")
			await waitForText(terminal, "Remote branch kimchi/e2e-fix-login is ready", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("back at the dropdown — nothing was pushed")

			// Accepting consent: sandbox push (canned) succeeds, then the LOCAL
			// pull fails honestly (the seeded workdir has no reachable origin) →
			// error notify with the exact manual commands.
			terminal.keyDown()
			terminal.keyDown()
			terminal.submit("")
			await waitForText(terminal, "Push kimchi/e2e-fix-login to origin and pull it locally?", {
				timeoutMs: INPUT_TIMEOUT_MS,
			})
			terminal.submit("") // consent confirm (first option)
			await waitForText(terminal, "local pull failed", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("honest local-pull failure notified")
			await waitForText(terminal, "Do it manually:", { timeoutMs: INPUT_TIMEOUT_MS })
			await waitForText(terminal, "git fetch origin kimchi/e2e-fix-login", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("exact manual commands visible")
		},
	)
})

/**
 * The browser Review surface end to end at the seam level: choosing
 * "Review the diff in browser (comment & decide)" with
 * KIMCHI_E2E_FAKE_BROWSER_REVIEW=approve MUST route through the same
 * consent-gated push as the menu's "Push remote changes, pull and continue locally" —
 * the browser is a decision surface, not an authority bypass. (The seam also
 * makes the review entry visible at all: without plannotator or the seam
 * the menu hides it.)
 * (The real plannotator/browser round-trip is unit-tested in
 * plannotator-review.test.ts; a browser cannot be driven from this TUI rig.)
 */
test("browser review approval flows into the consent-gated push", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "remote-pr-flow-browser-review",
			gitInit: true,
			env: {
				KIMCHI_REMOTE_RUN: "1",
				KIMCHI_REMOTE_ENDPOINT: "http://127.0.0.1:1",
				KIMCHI_E2E_FAKE_REMOTE_COMPLETION: "1",
				KIMCHI_E2E_FAKE_SANDBOX_GIT: "1",
				KIMCHI_E2E_FAKE_BROWSER_REVIEW: "approve",
			},
			models: [{ slug: "basic", displayName: "Fake Basic", contextWindow: 200_000, maxTokens: 8192 }],
			responses: [{ stream: ["Standing by."] }],
		},
		async (_fixture, trace) => {
			await waitForText(terminal, "Remote branch kimchi/e2e-fix-login is ready", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})

			// Menu → Review in browser (index 0) → canned approve → consent gate.
			terminal.submit("")
			trace.step("browser review chosen, canned approval posted")

			await waitForText(terminal, "Push kimchi/e2e-fix-login to origin and pull it locally?", {
				timeoutMs: INPUT_TIMEOUT_MS,
			})
			trace.step("push consent prompt visible — approval did NOT skip consent")

			// Accept: push (canned) succeeds; the local pull fails honestly (no
			// reachable origin in the seeded workdir) → manual-commands notify.
			terminal.submit("")
			await waitForText(terminal, "local pull failed", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})
			await waitForText(terminal, "Do it manually:", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("push done — browser approval ended in the honest local-pull failure")
		},
	)
})
