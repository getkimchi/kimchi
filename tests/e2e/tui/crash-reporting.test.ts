import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

const CRASH_SEED = "privateE2eCrashSeed-23b815"
const CRASH_EXTENSION_SOURCE = `export default (pi) => {
	pi.on("input", () => {
		setTimeout(() => Promise.reject(new Error("${CRASH_SEED}")), 0)
	})
}
`

test.use(TUI_TEST_CONFIG)

for (const withSink of [true, false]) {
	test(`a rejected extension restores the terminal ${withSink ? "and saves one crash report" : "in a dark build"}`, async ({
		terminal,
	}) => {
		await runKimchiSession(
			terminal,
			{
				artifactName: `tui-crash-reporting-rejection-${withSink ? "sink" : "dark"}`,
				responses: [],
				policy: { modes: undefined, usageReporting: "USER_CHOICE" },
				exitMarker: "KIMCHI_TUI_CRASH_EXIT",
				clearOnExit: false,
				seedHome(homeDir, workDir) {
					const extensionDir = join(homeDir, ".config", "kimchi", "harness", "extensions")
					mkdirSync(extensionDir, { recursive: true })
					writeFileSync(join(extensionDir, "crash-reporting.js"), CRASH_EXTENSION_SOURCE)
					return {
						env: {
							KIMCHI_TEST_HARNESS: "1",
							...(withSink
								? {
										KIMCHI_E2E_REPORT_SINK: join(workDir, "reports.ndjson"),
										KIMCHI_E2E_REPORT_SENDER: "off",
									}
								: {}),
							KIMCHI_E2E_CRASH_MODE: "rejection",
							KIMCHI_TELEMETRY_ENABLED: "true",
						},
					}
				},
			},
			async (fixture) => {
				terminal.submit("trigger a rejected extension")
				await waitForText(terminal, "exiting due to uncaughtException:")
				await waitForText(terminal, CRASH_SEED)
				await waitForText(terminal, "KIMCHI_TUI_CRASH_EXIT")
				terminal.submit("printf 'KIMCHI_SHELL_AFTER_CRASH\\n'")
				await waitForText(terminal, "KIMCHI_SHELL_AFTER_CRASH")

				const pendingDir = join(fixture.agentDir, "pending-reports")
				if (!withSink) {
					expect(existsSync(pendingDir)).toBe(false)
					return
				}
				const files = readdirSync(pendingDir)
				expect(files).toHaveLength(1)
				const raw = readFileSync(join(pendingDir, files[0]), "utf8")
				const pending = JSON.parse(raw) as { reports: Array<{ report: Record<string, unknown> }> }
				expect(pending.reports).toHaveLength(1)
				expect(pending.reports[0].report).toMatchObject({
					site: "crash",
					reason: "unhandled_rejection",
					class: "issue",
				})
				expect(raw).not.toContain(CRASH_SEED)
			},
		)
	})
}
