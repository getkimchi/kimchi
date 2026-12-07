import { readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import {
	chatAuthorization,
	EXPIRING_ACCESS_TOKEN,
	expireSeededOAuthCredential,
	REFRESH_CONTINUED_REPLY,
	REPLACEMENT_ACCESS_TOKEN,
	seedExpiringOAuthCredential,
	seedOAuthStage,
	startFakeOAuthRefreshServer,
} from "./support/oauth-refresh.js"

test.use(TUI_TEST_CONFIG)

for (const [replacementExpiresInSeconds, explicit] of [
	[3600, false],
	[60, false],
	[3600, true],
] as const) {
	const directory = explicit ? "explicit agent dir" : "default agent dir"
	test(`an active prompt reuses a ${replacementExpiresInSeconds}s replacement without a second grant (${directory})`, async ({
		terminal,
	}) => {
		const oauth = await startFakeOAuthRefreshServer({ expiresInSeconds: replacementExpiresInSeconds })
		let authPath = ""
		try {
			await runKimchiSession(
				terminal,
				{
					artifactName: `oauth-prompt-refresh-${replacementExpiresInSeconds}-${explicit ? "stage" : "home"}`,
					providerId: "kimchi-dev/openai",
					responses: [
						{
							match: (request) => request.headers.authorization === `Bearer ${EXPIRING_ACCESS_TOKEN}`,
							status: 401,
							body: { error: "Expired fake token" },
						},
						{
							match: (request) => request.headers.authorization === `Bearer ${REPLACEMENT_ACCESS_TOKEN}`,
							stream: [REFRESH_CONTINUED_REPLY],
						},
						{
							match: (request) => request.headers.authorization === `Bearer ${REPLACEMENT_ACCESS_TOKEN}`,
							stream: ["Refreshed follow-up continued."],
						},
					],
					seedHome: (homeDir) => {
						authPath = seedExpiringOAuthCredential(homeDir, oauth.tokenUrl)
						if (explicit) return { env: { KIMCHI_CODING_AGENT_DIR: seedOAuthStage(homeDir) } }
					},
				},
				async (fixture, trace) => {
					expireSeededOAuthCredential(authPath)
					terminal.submit("Continue with the refreshed credential")
					await expect(terminal.getByText(REFRESH_CONTINUED_REPLY, { full: true })).toBeVisible()

					expect(oauth.grants).toEqual([{ grantType: "refresh_token", refreshToken: "e2e-original-refresh" }])
					const stored = JSON.parse(readFileSync(authPath, "utf-8")) as Record<
						string,
						{ access?: string; refresh?: string; expires?: number }
					>
					for (const providerId of ["kimchi-dev", "kimchi-dev/openai"]) {
						expect(stored[providerId]?.access).toBe(REPLACEMENT_ACCESS_TOKEN)
						expect(stored[providerId]?.refresh).toBe("e2e-rotated-refresh")
						expect(stored[providerId]?.expires).toBe(stored["kimchi-dev"]?.expires)
					}

					trace.step("refreshed continuation persisted on canonical and active providers")

					terminal.submit("Continue again with the persisted credential")
					await expect(terminal.getByText("Refreshed follow-up continued.", { full: true })).toBeVisible()

					const authorizations = fixture.fake.requests.map(chatAuthorization).filter((value) => value !== undefined)
					expect(authorizations).toEqual([`Bearer ${REPLACEMENT_ACCESS_TOKEN}`, `Bearer ${REPLACEMENT_ACCESS_TOKEN}`])
					expect(oauth.grants).toHaveLength(replacementExpiresInSeconds === 60 ? 2 : 1)
					if (explicit) {
						expect(JSON.parse(readFileSync(join(fixture.homeDir, "stage-agent", "auth.json"), "utf8"))).toEqual({
							other: { type: "api_key", key: "stage-only" },
						})
					}
					const afterFollowUp = JSON.parse(readFileSync(authPath, "utf-8")) as Record<string, Record<string, unknown>>
					for (const field of ["access", "refresh", "expires"]) {
						expect(afterFollowUp["kimchi-dev/openai"]?.[field]).toBe(afterFollowUp["kimchi-dev"]?.[field])
					}
					await expect(terminal.getByText("Sign in", { full: false })).not.toBeVisible()
					await expect(terminal.getByText("auth required", { full: false })).not.toBeVisible()
					trace.step("persisted follow-up completed without another same-prompt grant or sign-in")
				},
			)
		} finally {
			await oauth.close()
		}
	})
}

test("reuses a short-lived replacement through a tool continuation within one prompt", async ({ terminal }) => {
	const oauth = await startFakeOAuthRefreshServer({ expiresInSeconds: 60 })
	let authPath = ""
	const command = "printf 'oauth-continuation-done\\n'"
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "oauth-prompt-refresh-tool-continuation",
				providerId: "kimchi-dev/openai",
				responses: [
					{
						match: (request) => request.headers.authorization === `Bearer ${REPLACEMENT_ACCESS_TOKEN}`,
						toolCalls: [
							{
								function: {
									name: "bash",
									arguments: JSON.stringify({ command, description: "Check OAuth tool continuation" }),
								},
							},
						],
					},
					{
						match: (request) => request.headers.authorization === `Bearer ${REPLACEMENT_ACCESS_TOKEN}`,
						stream: [REFRESH_CONTINUED_REPLY],
					},
					{
						match: (request) => request.headers.authorization === `Bearer ${REPLACEMENT_ACCESS_TOKEN}`,
						stream: ["Refreshed follow-up continued."],
					},
				],
				seedHome: (homeDir) => {
					authPath = seedExpiringOAuthCredential(homeDir, oauth.tokenUrl)
				},
			},
			async (fixture, trace) => {
				expireSeededOAuthCredential(authPath)
				terminal.submit("Use a tool, then continue with the refreshed credential")
				await expect(terminal.getByText(REFRESH_CONTINUED_REPLY, { full: true })).toBeVisible()
				await waitForText(terminal, PROMPT_READY, { timeoutMs: STREAM_TIMEOUT_MS })

				expect(oauth.grants).toHaveLength(1)
				expect(fixture.fake.requests.map(chatAuthorization).filter((value) => value !== undefined)).toEqual([
					`Bearer ${REPLACEMENT_ACCESS_TOKEN}`,
					`Bearer ${REPLACEMENT_ACCESS_TOKEN}`,
				])
				trace.step("tool call and continuation shared one prompt-scoped refreshed credential")

				terminal.submit("Continue in a separate prompt")
				await expect(terminal.getByText("Refreshed follow-up continued.", { full: true })).toBeVisible()
				expect(oauth.grants).toHaveLength(2)
				const stored = JSON.parse(readFileSync(authPath, "utf-8")) as Record<string, Record<string, unknown>>
				for (const field of ["access", "refresh", "expires"]) {
					expect(stored["kimchi-dev/openai"]?.[field]).toBe(stored["kimchi-dev"]?.[field])
				}
				trace.step("prompt cleanup allowed the next prompt to rotate normally")
			},
		)
	} finally {
		await oauth.close()
	}
})

test("a revoked grant exposes the existing sign-in action without crashing the session", async ({ terminal }) => {
	const oauth = await startFakeOAuthRefreshServer()
	let authPath = ""
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "oauth-prompt-refresh-revoked",
				providerId: "kimchi-dev/openai",
				responses: [],
				seedHome: (homeDir) => {
					authPath = seedExpiringOAuthCredential(homeDir, oauth.tokenUrl)
				},
			},
			async (_fixture, trace) => {
				expireSeededOAuthCredential(authPath)
				oauth.revokeGrants()
				terminal.submit("Use the revoked credential")
				await waitForText(terminal, "Run /login to sign in again", { timeoutMs: STREAM_TIMEOUT_MS })
				await waitForText(terminal, PROMPT_READY, { timeoutMs: STREAM_TIMEOUT_MS })
				trace.step("revoked grant exposed the sign-in action and returned to a ready prompt")
			},
		)
	} finally {
		await oauth.close()
	}
})
