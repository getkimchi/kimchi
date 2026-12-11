import { stripVTControlCharacters } from "node:util"
import { expect, it } from "vitest"
import { factoryRuns } from "../__mocks__/factory-runs.js"
import { testTheme } from "../__mocks__/theme.js"
import { checkLines, confirmation, historyLines } from "./views.js"

it("shows the reviewed stage once and keeps wrapped check links indented", () => {
	const [run] = factoryRuns()
	const uri = "https://example.test/quality/1234567890123456789"
	const detail = {
		...run,
		pending_approval: {
			id: "review",
			stage: run.stage,
			head_sha: "abcdf012345678",
			checks: { complete: true, items: [{ name: "types", state: "passed", uri }] },
		},
	}
	const [name, ...link] = checkLines(testTheme, detail, 23).map(stripVTControlCharacters)
	expect(name).toBe("types · passed")
	expect(link.length).toBeGreaterThan(1)
	expect(link.every((l) => l.startsWith("  "))).toBe(true)
	expect(link.map((l) => l.trim()).join("")).toBe(uri)
	const result = confirmation(testTheme, detail, "approve", "", undefined, 70, 40, (lines) => ({ lines, atEnd: true }))
	expect(result.visible).toBe(true)
	const screen = result.lines.map(stripVTControlCharacters)
	expect(screen.filter((l) => l.includes(detail.stage))).toEqual([
		`Stage  ${detail.stage}     Status  ● needs approval`,
	])
	expect(screen).toContain("Commit  abcdf012   ·   1 passed")
})

it("attributes history stop explanations neutrally for system failures and to Author for human stops", () => {
	const [run] = factoryRuns()
	const lines = historyLines({
		...run,
		history: [
			{
				sentence: "Run finished. Stage failed.",
				stop: {
					stage: "verify",
					result_enum: "FACTORY_STOP_RESULT_STAGE_FAILED",
					reason: "Stage failed.",
					explanation: "exit code 2: push failed",
				},
			},
			{
				sentence: "Run finished. Declined by a person.",
				stop: {
					stage: "review",
					result_enum: "FACTORY_STOP_RESULT_DECLINED_BY_A_PERSON",
					reason: "Declined by a person.",
					explanation: "Split this change.",
				},
			},
		],
	})
	expect(lines).toContain("Detail  exit code 2: push failed")
	expect(lines).not.toContain("Author  “exit code 2: push failed”")
	expect(lines).toContain("Author  “Split this change.”")
})
