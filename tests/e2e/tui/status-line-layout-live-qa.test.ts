import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, Shell, test } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { INPUT_TIMEOUT_MS, STREAM_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import type { FakeModel } from "./support/fake-openai-server.js"
import { harnessSettingsPath, REPO_ROOT, readHarnessSettings, runKimchiSession } from "./support/kimchi-fixture.js"

const MODELS: FakeModel[] = [
	{ slug: "qa-model-slug", displayName: "QA Model Display", provider: "openai" },
	{ slug: "auto", displayName: "Auto — selects a concrete backend", provider: "openai" },
]
const MEMORY_PROBE = join(REPO_ROOT, "tests/e2e/tui/support/status-line-memory-probe.ts")

function rows(terminal: Terminal): string[] {
	return terminal.getViewableBuffer().map((row) => row.join(""))
}

function footer(terminal: Terminal): string {
	const matches = rows(terminal).filter((row) => row.endsWith("/ for commands") && !row.includes("ask anything"))
	expect(matches).toHaveLength(1)
	return matches[0]
}

function capture(terminal: Terminal, name: string): void {
	const path = `/tmp/llm5343-${name}.txt`
	writeFileSync(path, `${rows(terminal).join("\n")}\n`)
}

function luminance(hex: string): number {
	const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
	const linear = channels.map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
	return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
}

function contrast(foreground: string, background: string): number {
	const [high, low] = [luminance(foreground), luminance(background)].sort((a, b) => b - a)
	return (high + 0.05) / (low + 0.05)
}

type ColorShift = {
	fgColorMode?: number
	fgColor?: number
	bgColorMode?: number
	bgColor?: number
	invisible?: number
}

const COLOR_MODE = { default: 0, palette16: 1 << 24, palette256: 1 << 25, rgb: 1 << 26 }

function ansiPaletteHex(index: number): string {
	const base = [
		"#000000",
		"#cd0000",
		"#00cd00",
		"#cdcd00",
		"#0000ee",
		"#cd00cd",
		"#00cdcd",
		"#e5e5e5",
		"#7f7f7f",
		"#ff0000",
		"#00ff00",
		"#ffff00",
		"#5c5cff",
		"#ff00ff",
		"#00ffff",
		"#ffffff",
	]
	if (index < 16) return base[index]
	if (index < 232) {
		const value = index - 16
		const channels = [Math.floor(value / 36), Math.floor(value / 6) % 6, value % 6].map((channel) =>
			channel === 0 ? 0 : 55 + channel * 40,
		)
		return `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`
	}
	const grey = 8 + (index - 232) * 10
	return `#${grey.toString(16).padStart(2, "0").repeat(3)}`
}

function cellColorHex(mode: number, color: number): string {
	if (mode === COLOR_MODE.default) return "#000000"
	if (mode === COLOR_MODE.rgb) return `#${color.toString(16).padStart(6, "0")}`
	return ansiPaletteHex(color)
}

/** Read colors from xterm's rendered cells, not merely from the theme JSON. */
function renderedModelColors(terminal: Terminal, label: string): { foreground: string; background: string } {
	const snapshot = terminal.serialize()
	const shifts = snapshot.shifts as Map<string, ColorShift>
	const boxed = snapshot.view.split("\n")
	const boxedRow = boxed.findIndex((line) => line.includes(`${label} → ctrl+p`) && line.includes("/ for commands"))
	expect(boxedRow).toBeGreaterThan(0)
	const content = boxed[boxedRow].slice(1, -1)
	const targetX = content.indexOf(label)
	expect(targetX).toBeGreaterThanOrEqual(0)
	const baseY = terminal.getCursor().baseY
	const targetY = baseY + boxedRow - 1
	let fgMode = 0
	let fgColor = 0
	let bgMode = 0
	let bgColor = 0
	let invisible = 0
	for (let y = baseY; y <= targetY; y++) {
		for (let x = 0; x < content.length; x++) {
			const shift = shifts.get(`${x},${y}`)
			if (!shift) continue
			fgMode = shift.fgColorMode ?? fgMode
			fgColor = shift.fgColor ?? fgColor
			bgMode = shift.bgColorMode ?? bgMode
			bgColor = shift.bgColor ?? bgColor
			invisible = shift.invisible ?? invisible
			if (y === targetY && x === targetX) {
				expect(invisible).not.toBe(1)
				expect([COLOR_MODE.palette256, COLOR_MODE.rgb]).toContain(fgMode)
				return {
					foreground: cellColorHex(fgMode, fgColor),
					background: cellColorHex(bgMode, bgColor),
				}
			}
		}
	}
	throw new Error("model cell was not reached while replaying terminal color shifts")
}

function seedSettings(patch: Record<string, unknown>, extraStatusLine: Record<string, unknown> = {}) {
	return (homeDir: string) => {
		const settings = readHarnessSettings(homeDir)
		writeFileSync(
			harnessSettingsPath(homeDir),
			JSON.stringify({
				...settings,
				...patch,
				statusLine: { ...((settings.statusLine ?? {}) as Record<string, unknown>), ...extraStatusLine },
			}),
		)
	}
}

function budgetResponse() {
	return {
		period: { startTime: "2026-07-01T00:00:00Z", endTime: "2026-08-01T00:00:00Z" },
		budgets: [
			{
				scope: "USER",
				scopeId: "qa-user",
				budgetType: "BUDGET_TYPE_PER_USER",
				budgetLimitUsd: "2000.000000",
				totalSpendUsd: "274.594050",
				providerBudgets: [],
			},
		],
	}
}

test.describe("fully populated footer and responsive layout", () => {
	test.use({ shell: Shell.Bash, rows: 40, columns: 200 })

	test("keeps segment order and separators, then compacts without overflowing on resize", async ({ terminal }) => {
		await runKimchiSession(
			terminal,
			{
				artifactName: "llm5343-layout-wide-and-narrow",
				models: MODELS,
				initialModel: "qa-model-slug",
				extraArgs: ["--extension", MEMORY_PROBE],
				creditsResponses: [
					{
						serverless: true,
						tier: "coder",
						is_paid_tier: true,
						billing_status: "ok",
						has_credits: true,
						remaining: "18.4",
					},
				],
				budgetResponses: [budgetResponse()],
				responses: [{ stream: ["LAYOUT_CONTEXT_READY"] }],
				seedHome: seedSettings({}, { pinned: ["credits", "budget", "context", "memory"] }),
			},
			async (_fixture, trace) => {
				await waitForText(terminal, "Credits: $18.40", { full: false })
				await waitForText(terminal, "Budget: 13.73% ($274.59/$2k)", { full: false })
				await waitForText(terminal, "memory: 2 recalled · 1 saved", { full: false })
				terminal.submit("Populate context for the footer")
				await waitForText(terminal, "LAYOUT_CONTEXT_READY", { timeoutMs: STREAM_TIMEOUT_MS })
				await waitForText(terminal, /[1-9]\d*% ctx/, { full: false })

				const wide = footer(terminal)
				const context = /\d+% ctx/.exec(wide)?.[0]
				expect(context).toBeDefined()
				const expected = [
					"yolo → shift+tab",
					"QA Model Display → ctrl+p",
					"Credits: $18.40",
					"Budget: 13.73% ($274.59/$2k)",
					context ?? "",
					"memory: 2 recalled · 1 saved",
				]
				for (const segment of expected) expect(wide).toContain(segment)
				const positions = expected.map((segment) => wide.indexOf(segment))
				expect(positions).toEqual([...positions].sort((a, b) => a - b))
				expect(wide).not.toContain("  ·  ")
				expect(wide.endsWith("/ for commands")).toBe(true)
				expect(wide).toHaveLength(200)
				expect(wide).not.toContain("qa-model-slug")
				capture(terminal, "wide-layout")
				trace.step("200-column footer contains every segment once, in order, with right-aligned hint")

				for (const width of [140, 100, 80, 60]) {
					terminal.resize(width, 40)
					await waitForText(terminal, "/ for commands", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
					await new Promise((resolve) => setTimeout(resolve, 500))
					const fitted = footer(terminal)
					expect(fitted).toHaveLength(width)
					expect(fitted.endsWith("/ for commands")).toBe(true)
					capture(terminal, `layout-${width}`)
				}
				trace.step("140/100/80/60-column footers stay on one row with no overflow and retain the right hint")
			},
		)
	})
})

test.describe("model label edge cases", () => {
	test.use({ shell: Shell.Bash, rows: 30, columns: 120 })

	test("Auto remains the router identity before and after routing", async ({ terminal }) => {
		await runKimchiSession(
			terminal,
			{
				artifactName: "llm5343-auto-before-after-route",
				models: MODELS,
				initialModel: "auto",
				responses: [{ stream: ["QA_ROUTE_RESOLVED"], responseModel: "qa-model-slug" }],
			},
			async (_fixture, trace) => {
				await waitForText(terminal, "Auto → ctrl+p", { full: false })
				expect(footer(terminal)).not.toContain("selects a concrete backend")
				terminal.submit("Resolve this route")
				await waitForText(terminal, "QA_ROUTE_RESOLVED", { timeoutMs: STREAM_TIMEOUT_MS })
				const routed = footer(terminal)
				expect(routed).toContain("Auto → ctrl+p")
				expect(routed).not.toContain("qa-model-slug")
				expect(routed).not.toContain("QA Model Display")
				capture(terminal, "auto-routed")
				trace.step("Auto remains the visible router identity before and after a concrete response model")
			},
		)
	})

	test("an unnamed model falls back to its id", async ({ terminal }) => {
		await runKimchiSession(
			terminal,
			{
				artifactName: "llm5343-unnamed-model-fallback",
				models: [{ slug: "only-a-raw-id", displayName: undefined as unknown as string, provider: "openai" }],
				initialModel: "only-a-raw-id",
				responses: [],
			},
			async (_fixture, trace) => {
				await waitForText(terminal, "only-a-raw-id → ctrl+p", { full: false })
				expect(viewText(terminal)).toContain("only-a-raw-id → ctrl+p")
				capture(terminal, "raw-id-fallback")
				trace.step("missing catalog display name falls back to the raw id")
			},
		)
	})

	test("custom status command controls use the display name too", async ({ terminal }) => {
		await runKimchiSession(
			terminal,
			{
				artifactName: "llm5343-custom-script-controls",
				models: MODELS,
				initialModel: "qa-model-slug",
				responses: [],
				seedHome: (homeDir) => {
					const scriptPath = join(homeDir, "status-script.sh")
					writeFileSync(scriptPath, "#!/bin/sh\nprintf 'SCRIPT_FOOTER_QA\\n'\n", { mode: 0o755 })
					seedSettings({}, { command: scriptPath, pinned: [] })(homeDir)
				},
			},
			async (_fixture, trace) => {
				await waitForText(terminal, "SCRIPT_FOOTER_QA", { full: false })
				await waitForText(terminal, "QA Model Display → ctrl+p", { full: false })
				const controls = rows(terminal).find((row) => row.includes("QA Model Display → ctrl+p"))
				expect(controls).toBeDefined()
				expect(controls).not.toContain("qa-model-slug")
				capture(terminal, "custom-script")
				trace.step("the shared custom-script controls line resolves the same display label")
			},
		)
	})
})

for (const themeName of ["kimchi", "kimchi-minimal"]) {
	test.describe(`${themeName} rendered model colors`, () => {
		test.use({ shell: Shell.Bash, rows: 30, columns: 120 })

		test("model text uses the unchanged accent with at least 4.5 to 1 cell contrast", async ({ terminal }) => {
			await runKimchiSession(
				terminal,
				{
					artifactName: `llm5343-rendered-colors-${themeName}`,
					models: MODELS,
					initialModel: "qa-model-slug",
					responses: [],
					seedHome: seedSettings({ theme: themeName }),
				},
				async (_fixture, trace) => {
					await waitForText(terminal, "QA Model Display → ctrl+p", { full: false })
					const colors = renderedModelColors(terminal, "QA Model Display")
					const theme = JSON.parse(readFileSync(join(REPO_ROOT, "themes", `${themeName}.json`), "utf8")) as {
						vars: Record<string, string>
						colors: Record<string, string>
					}
					const expectedAccent = theme.vars[theme.colors.accent].toLowerCase()
					// The CLI uses the theme's truecolor hex under COLORTERM and its established xterm-256 orange otherwise.
					expect([expectedAccent, "#ff5f00"]).toContain(colors.foreground.toLowerCase())
					expect(contrast(colors.foreground, colors.background)).toBeGreaterThanOrEqual(4.5)
					writeFileSync(
						`/tmp/llm5343-colors-${themeName}.json`,
						JSON.stringify({ ...colors, ratio: contrast(colors.foreground, colors.background) }, null, 2),
					)
					capture(terminal, `colors-${themeName}`)
					trace.step(
						`rendered ${themeName} model cells have ${contrast(colors.foreground, colors.background).toFixed(2)}:1 contrast`,
					)
				},
			)
		})
	})
}
