/**
 * Org-managed resources (the platform's kimchi_resources policy): resources
 * locked by the organization show as locked in the /resources UI and cannot
 * be toggled there, and a FORCE_OFF'd tool is actually unavailable to the
 * model.
 *
 * Seeding: the fixture writes apiKey "fake" into the isolated home's
 * ~/.config/kimchi/config.json, and initOrgPolicy keys its cache by the
 * sha256 of that key. Under fetch-first delivery the startup fetch 404s
 * against the fake server (a fast, local no-access), and the session falls
 * back to this key's cached policy — so writing org-policy.json with the
 * matching fingerprint deterministically puts the session under the seeded
 * policy.
 *
 * Enforcement note: tool resources are restart-gated — FORCE_OFF filters the
 * extension factory out at session load, so the tool is never registered and
 * the model's tool list lacks it (the runtime tool-blocker is the backstop
 * for sessions started before a policy change). The e2e asserts both the
 * visible refusal when the model insists on calling it and its absence from
 * the recorded tool list.
 */
import { createHash } from "node:crypto"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { STREAM_TIMEOUT_MS, viewText, waitForRequest, waitForText, waitForTurnToSettle } from "./support/assertions.js"
import { loginInSeparateProcess } from "./support/cli-login.js"
import { harnessSettingsPath, PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import {
	POLICY_PACKAGE_TOOL,
	packageLockSettings,
	policyPackageToolLists,
	seedPolicyPackage,
} from "./support/org-policy-package.js"

test.use(TUI_TEST_CONFIG)

const FIXTURE_API_KEY = "fake"

function webSearchToolCall() {
	return { function: { name: "web_search", arguments: JSON.stringify({ query: "kimchi" }) } }
}

test("org-locked resources show as locked in /resources and a FORCE_OFF tool is blocked", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "org-resource-policy",
			responses: [
				{ stream: ["Searching."], toolCalls: [webSearchToolCall()] },
				{ stream: ["Handled the blocked search."] },
			],
			seedHome(homeDir, _workDir, fakeBaseUrl) {
				const fingerprint = createHash("sha256").update(FIXTURE_API_KEY).digest("hex")
				writeFileSync(
					join(homeDir, ".config", "kimchi", "org-policy.json"),
					`${JSON.stringify({
						version: 1,
						credentialKind: "api-key",
						endpoint: fakeBaseUrl,
						keyFingerprint: fingerprint,
						orgId: "org-e2e",
						fetchedAt: Date.now(),
						policy: {
							resources: {
								"tools.web_search": "FORCE_OFF",
								"extensions.workflows": "FORCE_ON",
							},
						},
					})}\n`,
				)
			},
		},
		async (fixture, trace) => {
			terminal.submit("/resources")
			await waitForText(terminal, "Kimchi resources", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("resources overlay open")

			// The summary counts BOTH FORCE_* rows as org-locked, and locked rows
			// carry the lock marker. (A FORCE_ON row counting here proves locks
			// are not only rendered for disabled resources.)
			expect(viewText(terminal)).toContain("2 org-locked")
			expect(viewText(terminal)).toContain("org-locked)")
			trace.step("locked rows visible")

			// Selection starts on the first row; step down to tools.web_search
			// (skills.pptx, skills.pdf, skills.docx, skills.xlsx, hooks.bash,
			// then tools.web_search) and read its org-policy note.
			terminal.keyDown()
			terminal.keyDown()
			terminal.keyDown()
			terminal.keyDown()
			terminal.keyDown()
			await waitForText(terminal, "locked off", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("locked-off row selected, policy note visible")

			// The toggle is inert: Enter/Space does not change the locked row's
			// state — the policy note stays on screen and no override is written
			// (proven by the unavailable-tool assertions below, which need
			// FORCE_OFF intact).
			terminal.submit("")
			expect(viewText(terminal)).toContain("locked off")
			trace.step("toggle on the locked row is a no-op")

			terminal.keyEscape()
			await waitForText(terminal, PROMPT_READY, { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("overlay closed")

			// The org's FORCE_OFF is not just UI: the tool is not registered in
			// this session, so the model's scripted search attempt is refused and
			// the session continues on the error result.
			terminal.submit("Search the web for kimchi")
			await waitForText(terminal, "Tool web_search not found", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("web_search unavailable under org policy")
			await waitForText(terminal, "Handled the blocked search.", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("session continued after the refusal")

			// Wire-level proof: the model's tool list never contained web_search.
			const chatRequests = fixture.fake.requests.filter((request) =>
				request.url.includes("/openai/v1/chat/completions"),
			)
			expect(chatRequests.length).toBeGreaterThan(0)
			for (const request of chatRequests) {
				const tools = (request.body as { tools?: Array<{ function?: { name?: string } }> }).tools ?? []
				expect(tools.some((tool) => tool.function?.name === "web_search")).toBe(false)
			}
			trace.step("web_search absent from the model tool list")
		},
	)
})

test("signing in again with the same key removes a newly org-disabled package", async ({ terminal }) => {
	let lockPackage = false
	await runKimchiSession(
		terminal,
		{
			artifactName: "org-policy-package-rebind",
			models: [{ slug: "basic", displayName: "Fake Basic", contextWindow: 128_000 }],
			responses: [{ stream: ["Package initially available."] }, { stream: ["Continued under the updated policy."] }],
			seedHome(homeDir) {
				seedPolicyPackage(harnessSettingsPath(homeDir))
			},
			httpHandler(req, res) {
				let body: object
				if (req.url?.endsWith("/api-keys:verify")) body = { organizationId: "org-e2e" }
				else if (req.url?.endsWith("/settings:resolve")) body = packageLockSettings(lockPackage)
				else return false
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body))
				return true
			},
		},
		async (fixture, trace) => {
			const modelTools = () => policyPackageToolLists(fixture.fake.requests)
			terminal.submit("Show that the session is ready")
			await waitForText(terminal, "Package initially available.", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForTurnToSettle(fixture.fake.requests)
			expect(modelTools()[0]).toContain(POLICY_PACKAGE_TOOL)
			trace.step("initial session offers the package tool")

			lockPackage = true
			terminal.submit("/login")
			await waitForText(terminal, "Use a Kimchi API key", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.keyDown(2)
			terminal.submit("")
			await waitForText(terminal, "Select region:", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.submit("")
			await waitForText(terminal, "Kimchi API Key:", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.submit(FIXTURE_API_KEY)
			await waitForText(terminal, "Kimchi endpoint", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.submit(fixture.fake.baseUrl)
			await waitForText(terminal, "Reloaded", { timeoutMs: STREAM_TIMEOUT_MS })
			trace.step("same-key login reloaded the session under the package lock")

			terminal.submit("Continue after the policy change")
			await waitForText(terminal, "Continued under the updated policy.", { timeoutMs: STREAM_TIMEOUT_MS })
			expect(modelTools()).toHaveLength(2)
			expect(modelTools()[1]).not.toContain(POLICY_PACKAGE_TOOL)
		},
	)
})

test("a stale idle TUI records a background exit without starting inference", async ({ terminal }) => {
	const replacement = "tui-wake-policy-replacement"
	const completion = "TUI-POLICY-WAKE-RESULT"
	await runKimchiSession(
		terminal,
		{
			artifactName: "org-policy-stale-tui-wake",
			responses: [
				{
					toolCalls: [
						{
							id: "stale-tui-wake-spawn",
							function: {
								name: "bash",
								arguments: JSON.stringify({
									command: `for ((i=0;i<260;i++)); do if [ -f release-wake ]; then echo '${completion}'; exit; fi; sleep 0.1; done; exit 1`,
								}),
							},
						},
					],
				},
				{ stream: ["Watcher running in background."] },
				{ stream: ["Continued after the next prompt."] },
			],
			httpHandler(req, res) {
				let body: object
				if (req.url?.endsWith("/api-keys:verify")) {
					const newKey = req.headers.authorization === `Bearer ${replacement}`
					body = { organizationId: newKey ? "tui-wake-new-org" : "tui-wake-old-org" }
				} else if (req.url?.endsWith("/settings:resolve")) body = { settings: {} }
				else return false
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body))
				return true
			},
		},
		async (fixture, trace) => {
			terminal.submit("Start a background watcher")
			await waitForText(terminal, "Watcher running in background.")
			await waitForTurnToSettle(fixture.fake.requests)
			await loginInSeparateProcess(fixture, replacement)
			const beforeExit = fixture.fake.requests.length
			writeFileSync(join(fixture.workDir, "release-wake"), "")
			await waitForRequest(
				fixture.fake.requests,
				(req) =>
					fixture.fake.requests.indexOf(req) >= beforeExit && req.url.endsWith("/tui-wake-new-org/settings:resolve"),
				"the idle wake's policy lookup",
			)
			const sessions = join(fixture.agentDir, "sessions")
			const deadline = Date.now() + STREAM_TIMEOUT_MS
			let recorded = false
			while (!recorded && Date.now() < deadline) {
				const paths = readdirSync(sessions, { recursive: true, encoding: "utf8" })
				recorded = paths.some(
					(path) =>
						path.endsWith(".jsonl") &&
						readFileSync(join(sessions, path), "utf8")
							.split("\n")
							.some((line) => line.includes('"customType":"bash-background-exit"') && line.includes(completion)),
				)
				if (!recorded) await new Promise((resolve) => setTimeout(resolve, 100))
			}
			expect(recorded).toBe(true)
			await waitForTurnToSettle(fixture.fake.requests)
			expect(
				fixture.fake.requests.slice(beforeExit).some((req) => JSON.stringify(req.body ?? null).includes(completion)),
			).toBe(false)
			trace.step("exit persisted without a model request from the stale session")

			terminal.submit("Continue after the organization change")
			await waitForText(terminal, "Continued after the next prompt.")
		},
	)
})

test("an external login changes the same TUI's available tools before its next prompt", async ({ terminal }) => {
	const token = "new-profile-key"
	await runKimchiSession(
		terminal,
		{
			artifactName: "org-policy-external-login",
			responses: [{ stream: ["New organization work completed."] }],
			httpHandler(req, res) {
				const isNew = req.headers.authorization === `Bearer ${token}`
				let body: object
				if (req.url?.endsWith("api-keys:verify")) body = { organizationId: isNew ? "new-org" : "old-org" }
				else if (req.url?.endsWith("/settings:resolve"))
					body = {
						settings: isNew
							? {
									kimchiAllowedPermissionModes: { defaultMode: true },
									kimchiResources: { "tools.web_search": "KIMCHI_RESOURCE_POLICY_FORCE_OFF" },
								}
							: {},
					}
				else return false
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify(body))
				return true
			},
		},
		async (fixture, trace) => {
			await loginInSeparateProcess(fixture, token)
			trace.step("separate CLI process signed in to the new org")
			terminal.submit("Start work under the new organization")
			await waitForText(terminal, "New organization work completed.", { timeoutMs: STREAM_TIMEOUT_MS })
			const prompt = fixture.fake.requests.find((r) => r.url.includes("/chat/completions"))
			expect(prompt !== undefined).toBe(true)
			const tools = (prompt?.body as { tools?: Array<{ function?: { name?: string } }> })?.tools ?? []
			expect(tools.some((tool) => tool.function?.name === "web_search")).toBe(false)
			trace.step("next model request did not offer the org-disabled tool")
		},
	)
})
