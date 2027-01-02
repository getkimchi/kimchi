import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { fullText, INPUT_TIMEOUT_MS, STREAM_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import {
	createKimchiFixture,
	createKimchiSessionController,
	harnessSettingsPath,
	PROMPT_READY,
	REPO_ROOT,
	TUI_TEST_CONFIG,
} from "./support/kimchi-fixture.js"

const galaxy = JSON.parse(readFileSync(join(REPO_ROOT, "themes", "galaxy.json"), "utf-8")) as {
	vars: Record<string, string>
}

test.use(TUI_TEST_CONFIG)

interface CellSnapshot {
	char: string
	fgMode?: number
	fg?: number
	bgMode?: number
	bg?: number
	bold?: number
	dim?: number
}

interface StyledCell extends CellSnapshot {
	getChars(): string
	getFgColorMode(): number
	getFgColor(): number
	getBgColorMode(): number
	getBgColor(): number
	isBold(): number
	isDim(): number
}

interface StyledLine {
	getCell(x: number): StyledCell | undefined
}

function styledRows(terminal: Terminal): Array<{ row: number; text: string; cells: CellSnapshot[] }> {
	const internals = terminal as unknown as {
		_term: {
			cols: number
			buffer: { active: { length: number; getLine(y: number): StyledLine | undefined } }
		}
	}
	const active = internals._term.buffer.active
	const rows = []
	for (let y = 0; y < active.length; y++) {
		const line = active.getLine(y)
		let text = ""
		const cells: CellSnapshot[] = []
		for (let x = 0; x < internals._term.cols; x++) {
			const cell = line?.getCell(x)
			const char = cell?.getChars() || " "
			text += char
			if (char.trim()) {
				cells.push({
					char,
					fgMode: cell?.getFgColorMode(),
					fg: cell?.getFgColor(),
					bgMode: cell?.getBgColorMode(),
					bg: cell?.getBgColor(),
					bold: cell?.isBold(),
					dim: cell?.isDim(),
				})
			}
		}
		rows.push({ row: y, text: text.trimEnd(), cells })
	}
	return rows
}

function capture(terminal: Terminal, name: string): void {
	const artifactDir = process.env.KIMCHI_QA_ARTIFACT_DIR
	if (!artifactDir) return
	mkdirSync(artifactDir, { recursive: true })
	writeFileSync(join(artifactDir, `${name}.txt`), viewText(terminal), "utf-8")
	writeFileSync(join(artifactDir, `${name}.json`), JSON.stringify(styledRows(terminal), null, 2), "utf-8")
}

type Rgb = [number, number, number]

function paletteColor(index: number): Rgb {
	const base: Rgb[] = [
		[0, 0, 0],
		[128, 0, 0],
		[0, 128, 0],
		[128, 128, 0],
		[0, 0, 128],
		[128, 0, 128],
		[0, 128, 128],
		[192, 192, 192],
		[128, 128, 128],
		[255, 0, 0],
		[0, 255, 0],
		[255, 255, 0],
		[0, 0, 255],
		[255, 0, 255],
		[0, 255, 255],
		[255, 255, 255],
	]
	if (index < 16) return base[index]
	if (index >= 232) {
		const value = 8 + (index - 232) * 10
		return [value, value, value]
	}
	const cube = index - 16
	const levels = [0, 95, 135, 175, 215, 255]
	return [levels[Math.floor(cube / 36)], levels[Math.floor((cube % 36) / 6)], levels[cube % 6]]
}

function hexColor(hex: string): Rgb {
	return [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16)) as Rgb
}

function luminance(rgb: Rgb): number {
	const [red, green, blue] = rgb.map((channel) => {
		const value = channel / 255
		return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
	})
	return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function contrast(foreground: Rgb, background: Rgb): number {
	const foregroundLuminance = luminance(foreground)
	const backgroundLuminance = luminance(background)
	return (
		(Math.max(foregroundLuminance, backgroundLuminance) + 0.05) /
		(Math.min(foregroundLuminance, backgroundLuminance) + 0.05)
	)
}

function cellContrast(cell: CellSnapshot): number {
	const foreground =
		cell.fgMode === 0x2000000 && cell.fg !== undefined ? paletteColor(cell.fg) : hexColor(galaxy.vars["fg-primary"])
	const background =
		cell.bgMode === 0x2000000 && cell.bg !== undefined ? paletteColor(cell.bg) : hexColor(galaxy.vars["bg-primary"])
	return contrast(foreground, background)
}

test("galaxy renders readable markdown and tool output with its actual terminal palette", async ({ terminal }) => {
	const fixture = await createKimchiFixture({
		seedHome(homeDir) {
			const path = harnessSettingsPath(homeDir)
			const settings = JSON.parse(readFileSync(path, "utf-8"))
			writeFileSync(path, JSON.stringify({ ...settings, theme: "galaxy" }, null, "\t"), "utf-8")
		},
		responses: [
			{
				stream: [
					"# Stellar heading\n\nOrdinary text remains readable with `inline code` and [Nebula link](https://example.com).\n\n",
				],
				toolCalls: [
					{
						id: "call_galaxy_bash",
						function: { name: "bash", arguments: JSON.stringify({ command: "printf 'galaxy tool output\\n'" }) },
					},
				],
			},
			{
				stream: ["```ts\nconst answer = 42\n```\n\n> A readable quote\n\nGalaxy render complete."],
			},
		],
	})
	const session = createKimchiSessionController(terminal, fixture)
	try {
		await session.start()
		expect(JSON.parse(readFileSync(harnessSettingsPath(fixture.homeDir), "utf-8")).theme).toBe("galaxy")
		await expect(terminal.getByText("Error")).not.toBeVisible()
		capture(terminal, "galaxy-startup")

		terminal.submit("Render Galaxy samples")
		await waitForText(terminal, "Galaxy render complete.", { timeoutMs: STREAM_TIMEOUT_MS })
		await waitForText(terminal, "galaxy tool output", { timeoutMs: STREAM_TIMEOUT_MS })
		await expect(terminal.getByText("Error")).not.toBeVisible()
		capture(terminal, "galaxy-render")

		const rows = styledRows(terminal)
		const samplePattern =
			/Render Galaxy samples|Stellar heading|Ordinary text remains|galaxy tool output|const answer|A readable quote|Galaxy render complete/
		const textRatios = rows
			.filter((row) => samplePattern.test(row.text))
			.flatMap((row) => row.cells.filter((cell) => /[\p{L}\p{N}]/u.test(cell.char)).map(cellContrast))
		const borderRatios = rows
			.filter((row) => /^─+$/.test(row.text.trim()))
			.flatMap((row) => row.cells.map(cellContrast))
		const minimumTextContrast = Math.min(...textRatios)
		const minimumBorderContrast = Math.min(...borderRatios)
		expect(minimumTextContrast).toBeGreaterThanOrEqual(4.5)
		expect(minimumBorderContrast).toBeGreaterThanOrEqual(3)

		const artifactDir = process.env.KIMCHI_QA_ARTIFACT_DIR
		if (artifactDir) {
			writeFileSync(join(artifactDir, "galaxy-full-buffer.txt"), fullText(terminal), "utf-8")
			writeFileSync(
				join(artifactDir, "galaxy-contrast.json"),
				JSON.stringify(
					{
						minimumTextContrast,
						minimumBorderContrast,
						textSamples: textRatios.length,
						borderSamples: borderRatios.length,
					},
					null,
					2,
				),
				"utf-8",
			)
		}
	} finally {
		await session.quit().catch(() => {})
		await fixture.stop()
	}
})

test("galaxy preview can be cancelled without changing the saved theme", async ({ terminal }) => {
	const fixture = await createKimchiFixture({ responses: [] })
	const session = createKimchiSessionController(terminal, fixture)
	const settingsPath = harnessSettingsPath(fixture.homeDir)
	try {
		await session.start()
		const originalTheme = JSON.parse(readFileSync(settingsPath, "utf-8")).theme
		expect(originalTheme).not.toBe("galaxy")

		terminal.write("/theme")
		await waitForText(terminal, "/theme", { timeoutMs: INPUT_TIMEOUT_MS })
		terminal.submit("")
		await waitForText(terminal, "catppuccin-macchiato", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
		capture(terminal, "galaxy-selector-open")
		terminal.keyDown(4)
		await waitForText(terminal, "→ galaxy", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
		capture(terminal, "galaxy-preview")
		terminal.keyEscape()
		await waitForText(terminal, PROMPT_READY, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
		await expect(terminal.getByText("Error")).not.toBeVisible()
		expect(JSON.parse(readFileSync(settingsPath, "utf-8")).theme).toBe(originalTheme)
		capture(terminal, "galaxy-preview-cancelled")
	} finally {
		await session.quit().catch(() => {})
		await fixture.stop()
	}
})
