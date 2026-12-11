/**
 * E2E TUI test: the org policy restricts which permission modes exist.
 *
 * The fake platform serves a policy allowing only default + plan (auto/yolo
 * disabled) — delivered over the real path (api-keys:verify + settings:resolve
 * answered by the fake server, fetched at startup, parsed into the holder).
 *
 * Shift+tab cycles default → plan → default: auto and yolo are skipped
 * entirely. With all four modes allowed, two presses would land on auto, so
 * the wrap back to default is only possible under enforcement.
 */

import { existsSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { toolResultText } from "./support/mcp-model-script.js"

test.use(TUI_TEST_CONFIG)

test("shift+tab cycles only the policy-allowed permission modes", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "org-policy-mode-filter",
			policy: { modes: { plan: true, default: true, auto: false, yolo: false } },
			responses: [{ stream: ["Policy filter session ready."] }],
		},
		async (_fixture, trace) => {
			// Stage 1: ready prompt — the session is up under the fetched policy.
			await waitForText(terminal, "ask anything or type / for commands", { timeoutMs: STARTUP_TIMEOUT_MS })
			trace.step("ready prompt visible")

			// Stage 2: the session starts in the config default mode.
			await waitForText(terminal, "default → shift+tab", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("starts in default mode")

			// Stage 3: first cycle — default → plan.
			terminal.write("\x1b[Z")
			await waitForText(terminal, "plan → shift+tab", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("cycled default → plan")

			// Stage 4: second cycle — plan wraps straight back to default. With
			// auto/yolo still in the cycle this press would land on auto instead,
			// so reaching default here proves the modes were filtered.
			terminal.write("\x1b[Z")
			await waitForText(terminal, "default → shift+tab", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("cycled plan → default — auto/yolo were skipped")
		},
	)
})

test("a same-key policy refresh switches an active yolo session to plan and blocks writes", async ({ terminal }) => {
	const writePath = "blocked-by-org-policy.txt"
	const callId = "call_review_policy_blocked_write"
	const policy = { modes: { plan: true, default: false, auto: false, yolo: true } }
	await runKimchiSession(
		terminal,
		{
			artifactName: "org-policy-live-mode-clamp",
			policy,
			providerId: "kimchi-dev/openai",
			models: [{ slug: "basic", displayName: "Fake Basic", contextWindow: 128_000 }],
			responses: [
				{
					toolCalls: [
						{
							id: callId,
							function: { name: "write", arguments: JSON.stringify({ path: writePath, content: "test" }) },
						},
					],
				},
				{ stream: ["The organization policy blocked the write."] },
			],
		},
		async (fixture, trace) => {
			await waitForText(terminal, "yolo → shift+tab", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("started in an allowed yolo mode")

			// Reuse the fixture's key so only the allowed modes change.
			policy.modes.yolo = false
			terminal.submit("/login")
			await waitForText(terminal, "Use a Kimchi API key", { timeoutMs: INPUT_TIMEOUT_MS })
			terminal.keyDown(2)
			terminal.submit("")
			await waitForText(terminal, "Select region:", { timeoutMs: INPUT_TIMEOUT_MS })
			terminal.submit("")
			await waitForText(terminal, "Kimchi API Key:", { timeoutMs: INPUT_TIMEOUT_MS })
			terminal.submit("fake")
			await waitForText(terminal, "Kimchi endpoint", { timeoutMs: INPUT_TIMEOUT_MS })
			terminal.submit(fixture.fake.baseUrl)
			await waitForText(terminal, "Logged in to Kimchi.", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "plan → shift+tab", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("the same session switched to plan mode after sign-in")

			terminal.submit("Check whether the session can write a file")
			await waitForText(terminal, "The organization policy blocked the write.", { timeoutMs: STREAM_TIMEOUT_MS })
			expect(toolResultText(fixture.fake.requests, callId)).toMatch(/Tool write not found|session is in plan mode/)
			expect(existsSync(join(fixture.workDir, writePath))).toBe(false)
		},
	)
})
