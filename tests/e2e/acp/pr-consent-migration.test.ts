import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import {
	CONSENT_CONFLICT_WARNING,
	resetPrReportingForMixedVersion,
	writeLegacyOptOut,
} from "../tui/support/pr-consent-fixtures.js"
import { type AcpFixture, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt } from "./support/scenarios.js"

function hasConsentConflictMessage(params: unknown): boolean {
	if (typeof params !== "object" || params === null || !("message" in params)) return false
	const { message } = params
	return typeof message === "string" && message.includes(CONSENT_CONFLICT_WARNING)
}

let fixture: AcpFixture | undefined
afterEach(async () => {
	await fixture?.stop()
})

for (const notifications of [true, false]) {
	it(`preserves reporting privacy after a mixed-version conflict (${notifications ? "opted-in" : "default"} notifications)`, async () => {
		const active = await startAcpFixture({
			artifactName: `pr-consent-conflict-${notifications}`,
			responses: [],
			clientMeta: { "kimchi.dev": { pi_notify: notifications } },
			seedHome: (homeDir) => {
				resetPrReportingForMixedVersion(homeDir)
				writeLegacyOptOut(join(homeDir, ".config", "kimchi", "harness"))
			},
		})
		fixture = active
		const sessionId = await newSession(active, active.workDir)
		expect((await prompt(active, sessionId, "/pr-reporting status")).stopReason).toBe("end_turn")
		const notification = active.client.extNotifications.find(
			(call) => call.method === "_kimchi.dev/pi_notify" && hasConsentConflictMessage(call.params),
		)
		expect(notification?.params).toMatchObject({
			sessionId,
			message: expect.stringContaining(CONSENT_CONFLICT_WARNING),
		})
		expect((await prompt(active, sessionId, "/pr-reporting off")).stopReason).toBe("end_turn")
		const config = JSON.parse(readFileSync(join(active.homeDir, ".config", "kimchi", "config.json"), "utf8"))
		expect(config.prReporting).toBe("off")
		expect(config.prReportingSync.state).toBe("synchronized")
		expect(
			JSON.parse(
				readFileSync(join(active.homeDir, ".config", "kimchi", "harness", "pr-cost-reporting", "state.json"), "utf8"),
			).enabled,
		).toBe(false)
		expect(active.fake.requests.filter((request) => request.url.includes("/chat/completions"))).toHaveLength(0)
	})
}
