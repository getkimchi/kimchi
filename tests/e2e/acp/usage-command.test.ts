import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { type AcpFixture, PROMPT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { commandNames, newSession, prompt, waitFor } from "./support/scenarios.js"

function chatRequests(fixture: AcpFixture) {
	return fixture.fake.requests.filter((request) => request.url.includes("chat/completions"))
}

describe("ACP usage command", () => {
	let fixture: AcpFixture

	beforeEach(async () => {
		fixture = await startAcpFixture({
			artifactName: "usage-command",
			responses: [
				{ stream: ["Hello from the fake model."], usage: { prompt_tokens: 1200, completion_tokens: 20 } },
				{ stream: ["Fix review complete."], usage: { prompt_tokens: 1400, completion_tokens: 20 } },
			],
			clientMeta: { "kimchi.dev": { pi_notify: true } },
			seedHome: (_homeDir, workDir) => {
				writeFileSync(
					join(workDir, "AGENTS.md"),
					"Review the surrounding code before changing behavior and keep every change focused.\n".repeat(120),
				)
			},
		})
	}, STARTUP_TIMEOUT_MS)

	afterEach(async () => {
		await fixture.stop()
	})

	it("shows the breakdown locally without advertising the command or making another model call", async () => {
		const sessionId = await newSession(fixture, fixture.workDir)
		await expect.poll(() => commandNames(fixture, sessionId), { timeout: STARTUP_TIMEOUT_MS }).toContain("bug")
		expect(commandNames(fixture, sessionId)).not.toContain("usage")

		expect((await prompt(fixture, sessionId, "hello")).stopReason).toBe("end_turn")
		expect(chatRequests(fixture)).toHaveLength(1)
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

		expect(chatRequests(fixture)).toHaveLength(1)
	})

	it("starts a fix turn with the reported findings", async () => {
		const sessionId = await newSession(fixture, fixture.workDir)
		expect((await prompt(fixture, sessionId, "hello")).stopReason).toBe("end_turn")
		expect(chatRequests(fixture)).toHaveLength(1)

		expect((await prompt(fixture, sessionId, "/usage fix")).stopReason).toBe("end_turn")

		await waitFor(
			() => chatRequests(fixture).length,
			(count) => count >= 2,
			PROMPT_TIMEOUT_MS,
		)
		expect(JSON.stringify(chatRequests(fixture)[1].body)).toContain("The /usage report of this session flagged")
		await waitFor(
			() => fixture.client.agentTextBySession().get(sessionId) ?? "",
			(text) => text.includes("Fix review complete."),
			PROMPT_TIMEOUT_MS,
		)
	})
})

describe("ACP usage report tool", () => {
	let fixture: AcpFixture

	beforeEach(async () => {
		fixture = await startAcpFixture({
			artifactName: "usage-report-tool",
			responses: [
				{ stream: ["First answer."], usage: { prompt_tokens: 1200, completion_tokens: 20 } },
				{ toolCalls: [{ function: { name: "get_usage_report", arguments: "{}" } }] },
				{ stream: ["Final answer."] },
			],
		})
	}, STARTUP_TIMEOUT_MS)

	afterEach(async () => {
		await fixture.stop()
	})

	it("completes get_usage_report and returns its report to the model", async () => {
		const sessionId = await newSession(fixture, fixture.workDir)
		expect((await prompt(fixture, sessionId, "Start with a plain answer")).stopReason).toBe("end_turn")
		const updateStart = fixture.client.sessionUpdates.length

		expect((await prompt(fixture, sessionId, "Show the session usage")).stopReason).toBe("end_turn")

		const updates = fixture.client.sessionUpdates.slice(updateStart)
		const call = updates.find(
			(entry) =>
				entry.sessionId === sessionId &&
				entry.update.sessionUpdate === "tool_call" &&
				entry.update.title === "get_usage_report",
		)
		expect(call).toBeDefined()
		if (call?.update.sessionUpdate !== "tool_call") throw new Error("Missing get_usage_report tool call")
		expect(
			updates.some(
				(entry) =>
					entry.sessionId === sessionId &&
					entry.update.sessionUpdate === "tool_call_update" &&
					entry.update.toolCallId === call.update.toolCallId &&
					entry.update.status === "completed",
			),
		).toBe(true)
		expect(
			chatRequests(fixture).some((request) => JSON.stringify(request.body).includes("Estimated tokens by category")),
		).toBe(true)
	})
})
