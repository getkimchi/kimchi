import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, Shell, test } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { INPUT_TIMEOUT_MS, STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import type { FakeModel } from "./support/fake-openai-server.js"
import { harnessSettingsPath, REPO_ROOT, readHarnessSettings, runKimchiSession } from "./support/kimchi-fixture.js"

const MODELS: FakeModel[] = [
	{ slug: "kimi-k2.6", displayName: "Kimi K2.6", provider: "openai" },
	{
		slug: "auto",
		displayName: "Auto — Picks the best model for your tasks automatically.",
		provider: "openai",
	},
]

function footerRow(terminal: Terminal): string {
	const row = terminal
		.getViewableBuffer()
		.map((cells) => cells.join(""))
		.find((line) => line.includes("→ ctrl+p") && line.includes("/ for commands"))
	if (!row) {
		throw new Error(
			`footer missing from:\n${terminal
				.getViewableBuffer()
				.map((cells) => cells.join(""))
				.join("\n")}`,
		)
	}
	return row
}

async function expectModelFooter(terminal: Terminal, label: string): Promise<string> {
	await waitForText(terminal, `${label} → ctrl+p`, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
	const row = footerRow(terminal)
	expect(row).toContain(`${label} → ctrl+p`)
	expect(row.endsWith("/ for commands")).toBe(true)
	return row
}

function seedTheme(theme: string) {
	return (homeDir: string) => {
		const settings = readHarnessSettings(homeDir)
		writeFileSync(harnessSettingsPath(homeDir), JSON.stringify({ ...settings, theme }))
	}
}

function contrastRatio(foreground: string, background: string): number {
	const luminance = (hex: string) => {
		const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
		const linear = channels.map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
		return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
	}
	const [high, low] = [luminance(foreground), luminance(background)].sort((a, b) => b - a)
	return (high + 0.05) / (low + 0.05)
}

for (const themeName of ["kimchi", "kimchi-minimal"]) {
	test.describe(`${themeName} model footer`, () => {
		test.use({ shell: Shell.Bash, rows: 40, columns: 140 })

		test("display name stays ordered in the core footer", async ({ terminal }) => {
			await runKimchiSession(
				terminal,
				{
					artifactName: `status-line-model-display-${themeName}-qa`,
					models: MODELS,
					initialModel: "kimi-k2.6",
					responses: [{ stream: ["CONTEXT_READY_QA"] }],
					seedHome: seedTheme(themeName),
				},
				async (_fixture, trace) => {
					terminal.submit("Populate the context indicator")
					await waitForText(terminal, "CONTEXT_READY_QA", { timeoutMs: STREAM_TIMEOUT_MS })
					const named = await expectModelFooter(terminal, "Kimi K2.6")
					expect(named).not.toContain("kimi-k2.6")
					const context = /\d+% ctx/.exec(named)?.[0]
					expect(context).toBeDefined()
					const ordered = ["yolo → shift+tab", "Kimi K2.6", context ?? ""]
					for (const segment of ["yolo → shift+tab", "Kimi K2.6 → ctrl+p", context]) {
						expect(named).toContain(segment)
					}
					expect(ordered.map((segment) => named.indexOf(segment))).toEqual(
						[...ordered.map((segment) => named.indexOf(segment))].sort((a, b) => a - b),
					)
					expect(named).toContain(" · ")
					expect(named).not.toContain("  ·  ")
					trace.step("named model, permissions and context share one ordered footer")

					const theme = JSON.parse(readFileSync(join(REPO_ROOT, "themes", `${themeName}.json`), "utf8")) as {
						vars: Record<string, string>
						colors: Record<string, string>
						export: { pageBg: string; cardBg: string }
					}
					const accent = theme.vars[theme.colors.accent]
					for (const background of [theme.export.pageBg, theme.export.cardBg, "#000000"]) {
						expect(contrastRatio(accent, background)).toBeGreaterThanOrEqual(4.5)
					}
					trace.step("accent contrast is readable against both theme surfaces and terminal black")
				},
			)
		})
	})
}

test.describe("narrow Auto model footer", () => {
	test.use({ shell: Shell.Bash, rows: 30, columns: 60 })

	test("description-bearing Auto compacts without overflow or losing the right hint", async ({ terminal }) => {
		await runKimchiSession(
			terminal,
			{
				artifactName: "status-line-model-display-narrow-qa",
				models: MODELS,
				initialModel: "auto",
				responses: [{ stream: ["ROUTE_RESOLVED_QA"], responseModel: "kimi-k2.6" }],
				seedHome: (homeDir) => {
					const settings = readHarnessSettings(homeDir)
					writeFileSync(harnessSettingsPath(homeDir), JSON.stringify({ ...settings, theme: "kimchi" }))
				},
			},
			async (_fixture, trace) => {
				const row = await expectModelFooter(terminal, "Auto")
				expect(row).toHaveLength(60)
				expect(row).toContain("0% ctx")
				expect(row).not.toContain("Picks the best model")
				expect(row.split("Auto → ctrl+p")).toHaveLength(2)
				trace.step("60-column footer retains Auto, context and right-aligned command hint")

				terminal.submit("Resolve the route")
				await waitForText(terminal, "ROUTE_RESOLVED_QA", { timeoutMs: STREAM_TIMEOUT_MS })
				const routed = await expectModelFooter(terminal, "Auto")
				expect(routed).not.toContain("kimi-k2.6")
				expect(routed).toHaveLength(60)
				trace.step("Auto remains visible after a concrete response model arrives")
			},
		)
	})
})
