import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { type AcpFixture, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt } from "./support/scenarios.js"

let fixture: AcpFixture | undefined
afterEach(async () => {
	await fixture?.stop()
})

it("exposes organization-forced PR reporting without changing the saved opt-out", async () => {
	const active = await startAcpFixture({
		artifactName: "org-policy-pr-reporting-force-on",
		responses: [],
		clientMeta: { "kimchi.dev": { pi_notify: true } },
		policy: {
			modes: undefined,
			usageReporting: "FORCE_OFF",
			resources: { "extensions.cost-per-pr": "FORCE_ON" },
		},
		seedHome(homeDir) {
			const configPath = join(homeDir, ".config/kimchi/config.json")
			const config = JSON.parse(readFileSync(configPath, "utf8"))
			config.prReporting = "off"
			config.prReportingSync = {
				protocol: 1,
				state: "synchronized",
				config: "off",
				legacy: "off",
				legacyVersion: 0,
			}
			writeFileSync(configPath, JSON.stringify(config))
			const statePath = join(homeDir, ".config/kimchi/harness/pr-cost-reporting/state.json")
			mkdirSync(dirname(statePath), { recursive: true })
			writeFileSync(
				statePath,
				JSON.stringify({
					version: 1,
					enabled: false,
					producerId: "44444444-4444-4444-8444-444444444444",
					entries: {},
				}),
			)
			writeFileSync(join(dirname(statePath), "state.version"), "0")
		},
	})
	fixture = active
	const sessionId = await newSession(active, active.workDir)
	expect((await prompt(active, sessionId, "/pr-reporting status")).stopReason).toBe("end_turn")
	await expect
		.poll(() =>
			active.client.extNotifications.some((notification) =>
				JSON.stringify(notification.params).includes("PR reporting   Enabled (enforced by organization)"),
			),
		)
		.toBe(true)
	const config = JSON.parse(readFileSync(join(active.homeDir, ".config/kimchi/config.json"), "utf8"))
	expect(config.prReporting).toBe("off")
	expect(config.prReportingPolicy).toMatchObject({ enforcement: "on", previous: "off" })
	expect(active.fake.requests.filter((request) => request.url.includes("/chat/completions"))).toHaveLength(0)
})
