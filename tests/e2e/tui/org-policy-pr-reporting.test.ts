import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "@microsoft/tui-test"
import { waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

test("Cost to PR FORCE_ON overrides saved PR opt-out without rewriting it", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "org-policy-pr-reporting-force-on",
			responses: [],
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
		},
		async (fixture, trace) => {
			terminal.submit("/pr-reporting status")
			await waitForText(terminal, "PR reporting   Enabled (enforced by organization)")
			const configPath = join(fixture.homeDir, ".config/kimchi/config.json")
			const before = JSON.parse(readFileSync(configPath, "utf8"))
			assert.equal(before.prReporting, "off")
			assert.deepEqual(before.prReportingPolicy, { protocol: 1, enforcement: "on", previous: "off" })
			trace.step("forced reporting is visible and the original opt-out is preserved")

			terminal.submit("/pr-reporting off")
			await waitForText(terminal, "Cost to PR attribution policy")
			assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), before)
			trace.step("the locked command does not rewrite the saved preference")
		},
	)
})
