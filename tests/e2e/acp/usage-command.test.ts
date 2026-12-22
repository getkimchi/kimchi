import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { type AcpFixture, PROMPT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { commandNames, newSession, prompt, waitFor } from "./support/scenarios.js"

describe("ACP usage command", () => {
	let fixture: AcpFixture

	beforeEach(async () => {
		fixture = await startAcpFixture({
			artifactName: "usage-command",
			responses: [{ stream: ["Hello from the fake model."], usage: { prompt_tokens: 1200, completion_tokens: 20 } }],
			clientMeta: { "kimchi.dev": { pi_notify: true } },
		})
	}, STARTUP_TIMEOUT_MS)

	afterEach(async () => {
		await fixture.stop()
	})

	it("shows the breakdown locally without advertising the command or making another model call", async () => {
		const chatRequests = () => fixture.fake.requests.filter((request) => request.url.includes("chat/completions"))
		const sessionId = await newSession(fixture, fixture.workDir)
		await expect.poll(() => commandNames(fixture, sessionId), { timeout: STARTUP_TIMEOUT_MS }).toContain("bug")
		expect(commandNames(fixture, sessionId)).not.toContain("usage")

		expect((await prompt(fixture, sessionId, "hello")).stopReason).toBe("end_turn")
		expect(chatRequests()).toHaveLength(1)
		expect((await prompt(fixture, sessionId, "/usage")).stopReason).toBe("end_turn")

		await waitFor(
			() =>
				fixture.client.extNotifications.find((notification) => {
					if (
						notification.method !== "_kimchi.dev/pi_notify" ||
						typeof notification.params !== "object" ||
						notification.params === null
					) {
						return false
					}
					const fields: Record<string, unknown> = { ...notification.params }
					return (
						fields.sessionId === sessionId &&
						fields.method === "notify" &&
						typeof fields.message === "string" &&
						fields.message.includes("Estimated tokens by category") &&
						fields.message.includes("Session so far: 1 model call")
					)
				}),
			(notification) => notification !== undefined,
			PROMPT_TIMEOUT_MS,
		)

		expect(chatRequests()).toHaveLength(1)
	})
})
