import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { viewText, waitForText } from "./support/assertions.js"
import { readHarnessSettings, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

const MODEL_ID = "qa-model-llm-5345"
const CASES = [
	{ name: "standard footer with kimchi", theme: "kimchi", dimColor: "#474747", customScript: false },
	{ name: "standard footer with kimchi-minimal", theme: "kimchi-minimal", dimColor: "#666666", customScript: false },
	{ name: "custom-script controls with kimchi", theme: "kimchi", dimColor: "#474747", customScript: true },
] as const

test.use(TUI_TEST_CONFIG)

for (const { name, theme, dimColor, customScript } of CASES) {
	test(`model metadata is dim in the ${name}`, async ({ terminal }) => {
		await runKimchiSession(
			terminal,
			{
				artifactName: `status-line-model-${theme}-${customScript ? "script" : "standard"}`,
				initialModel: MODEL_ID,
				models: [{ slug: MODEL_ID, displayName: MODEL_ID }],
				responses: [],
				seedHome: (homeDir) => {
					const scriptPath = join(homeDir, "qa-status-line.sh")
					if (customScript) {
						writeFileSync(scriptPath, "#!/bin/sh\nprintf 'QA_CUSTOM_STATUS\\n'\n")
						chmodSync(scriptPath, 0o755)
					}
					const settings = readHarnessSettings(homeDir)
					settings.theme = theme
					if (customScript) settings.statusLine = { ...settings.statusLine, command: scriptPath }
					writeFileSync(
						join(homeDir, ".config", "kimchi", "harness", "settings.json"),
						JSON.stringify(settings, null, "\t"),
					)
				},
			},
			async (_fixture, trace) => {
				const model = terminal.getByText(MODEL_ID)
				await expect(model).toBeVisible()
				await expect(model).toHaveFgColor(dimColor)
				await expect(model).not.toHaveFgColor("#F4572E")
				await expect(terminal.getByText("→ ctrl+p")).toHaveFgColor(dimColor)
				if (customScript) {
					await expect(terminal.getByText("QA_CUSTOM_STATUS")).toBeVisible()
				} else {
					await expect(terminal.getByText("/ for commands", { strict: false })).toBeVisible()
				}
				trace.step("model ID and shortcut use the theme dim role, not accent")

				const wide = viewText(terminal)
				expect(wide).toContain(MODEL_ID)
				expect(wide).toContain("→ ctrl+p")
				if (!customScript) expect(wide).toContain("ctx")

				terminal.resize(customScript ? 42 : 52, TUI_TEST_CONFIG.rows)
				await waitForText(terminal, (text) => text.includes(MODEL_ID) && !text.includes("→ ctrl+p"), {
					full: false,
				})
				await expect(model).toHaveFgColor(dimColor)
				const narrow = viewText(terminal)
				expect(narrow).toContain(MODEL_ID)
				expect(narrow).not.toContain("→ ctrl+p")
				trace.step("shortcut compaction preserves the dim model ID")

				if (process.env.KIMCHI_QA_CAPTURE_DIR) {
					mkdirSync(process.env.KIMCHI_QA_CAPTURE_DIR, { recursive: true })
					writeFileSync(
						join(process.env.KIMCHI_QA_CAPTURE_DIR, `${theme}-${customScript ? "script" : "standard"}.txt`),
						`Theme: ${theme}\nFooter: ${customScript ? "custom-script controls" : "standard"}\nExpected dim: ${dimColor}\n\n--- Wide ---\n${wide}\n\n--- Narrow ---\n${narrow}\n`,
					)
				}
			},
		)
	})
}
