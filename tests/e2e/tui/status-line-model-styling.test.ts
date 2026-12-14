import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import type { Terminal } from "@microsoft/tui-test/lib/terminal/term.js"
import { INPUT_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const MODEL_ID = "claude-opus-4-6"
const MODEL = { slug: MODEL_ID, displayName: "Claude Opus", input: ["text"] as ("text" | "image")[] }

async function modelCells(terminal: Terminal, modelId = MODEL_ID) {
	const cells = await terminal.getByText(modelId).resolve(INPUT_TIMEOUT_MS)
	expect(cells).toHaveLength(modelId.length)
	return cells ?? []
}

function capture(name: string, terminal: Terminal): void {
	const directory = process.env.KIMCHI_QA_CAPTURE_DIR
	if (!directory) return
	mkdirSync(directory, { recursive: true })
	writeFileSync(join(directory, `${name}.txt`), `${viewText(terminal)}\n`)
}

test("the footer model is dim and compact resizing preserves its content", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "status-line-model-styling",
			models: [MODEL],
			initialModel: MODEL_ID,
			responses: [],
		},
		async (_fixture, trace) => {
			await waitForText(terminal, `${MODEL_ID} → ctrl+p`, { full: false })
			const wideModel = await modelCells(terminal)
			for (const cell of wideModel) expect(cell.termCell?.isDim()).toBeTruthy()

			const hint = await terminal.getByText("→ ctrl+p").resolve(INPUT_TIMEOUT_MS)
			expect(hint?.every((cell) => Boolean(cell.termCell?.isDim()))).toBe(true)
			for (let index = 0; index < wideModel.length; index++) {
				expect(wideModel[index]?.termCell?.getFgColorMode()).toBe(hint?.[0]?.termCell?.getFgColorMode())
				expect(wideModel[index]?.termCell?.getFgColor()).toBe(hint?.[0]?.termCell?.getFgColor())
			}
			capture("status-line-model-wide", terminal)
			trace.step("wide footer shows a dim model matching the dim shortcut")

			terminal.resize(60, TUI_TEST_CONFIG.rows)
			await waitForText(
				terminal,
				(text) => {
					const row = text.split("\n").find((line) => line.includes(MODEL_ID))
					return row !== undefined && !row.includes("ctrl+p")
				},
				{ full: false },
			)
			expect(viewText(terminal)).toContain(MODEL_ID)
			const compactModel = await modelCells(terminal)
			for (const cell of compactModel) expect(cell.termCell?.isDim()).toBeTruthy()
			capture("status-line-model-compact", terminal)
			trace.step("compact footer keeps the dim model and strips only its shortcut")
		},
	)
})

test("the custom-script controls line also dims the model", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "status-line-model-script-controls",
			models: [MODEL],
			initialModel: MODEL_ID,
			responses: [],
			seedHome: (homeDir, workDir) => {
				const scriptPath = join(workDir, "status-line.sh")
				writeFileSync(scriptPath, "#!/bin/sh\nprintf 'QA custom status\\n'\n")
				chmodSync(scriptPath, 0o755)
				const settingsPath = join(homeDir, ".config", "kimchi", "harness", "settings.json")
				const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>
				writeFileSync(settingsPath, JSON.stringify({ ...settings, statusLine: { pinned: [], command: scriptPath } }))
			},
		},
		async (_fixture, trace) => {
			await waitForText(terminal, "QA custom status", { full: false })
			await waitForText(terminal, `${MODEL_ID} → ctrl+p`, { full: false })
			for (const cell of await modelCells(terminal)) expect(cell.termCell?.isDim()).toBeTruthy()
			capture("status-line-model-script-controls", terminal)
			trace.step("script footer and its dim model controls are visible")
		},
	)
})
