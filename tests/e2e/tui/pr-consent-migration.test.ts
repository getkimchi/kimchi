import { readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { fullText, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import {
	CONSENT_CONFLICT_WARNING,
	resetPrReportingForMixedVersion,
	writeLegacyOptOut,
} from "./support/pr-consent-fixtures.js"

test.use(TUI_TEST_CONFIG)

test("pauses when mixed-version consent conflicts until the user chooses explicitly", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "pr-consent-mixed-version",
			responses: [],
			seedHome(homeDir) {
				resetPrReportingForMixedVersion(homeDir)
				writeLegacyOptOut(join(homeDir, ".config", "kimchi", "harness"))
			},
		},
		async (fixture, trace) => {
			terminal.submit("/pr-reporting status")
			await waitForText(terminal, CONSENT_CONFLICT_WARNING)
			expect(fullText(terminal)).toContain("PR reporting   Disabled")
			trace.step("legacy off and stale config on lead to a visible, disabled conflict")
			terminal.submit("/pr-reporting off")
			await waitForText(terminal, "Pending uploads are paused")
			const config = JSON.parse(readFileSync(join(fixture.homeDir, ".config", "kimchi", "config.json"), "utf8"))
			expect(config.prReporting).toBe("off")
			expect(config.prReportingSync.state).toBe("synchronized")
			expect(JSON.parse(readFileSync(join(fixture.agentDir, "pr-cost-reporting", "state.json"), "utf8")).enabled).toBe(
				false,
			)
			expect(fixture.fake.requests.filter((request) => request.url.includes("/chat/completions"))).toHaveLength(0)
			trace.step("explicit off establishes a new synchronized choice and sends no model requests")
		},
	)
})
