import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

const prompt = readFileSync(new URL("./audit-session-prompt.md", import.meta.url), "utf8")
const orchestrationRow = prompt.split("\n").find((line) => line.startsWith("| `orchestration` |"))

describe("audit task-class compatibility", () => {
	it("classifies current agent controls and legacy Ferment step tools as orchestration", () => {
		if (!orchestrationRow) throw new Error("Missing orchestration task-classification row")

		for (const toolName of [
			"Agent",
			"resume_subagent",
			"get_subagent_result",
			"start_ferment_step",
			"complete_ferment_step",
		]) {
			expect(orchestrationRow).toContain(`\`${toolName}\``)
		}
	})

	it("keeps resume_subagent present exactly once", () => {
		expect(orchestrationRow?.match(/`resume_subagent`/g)).toHaveLength(1)
	})
})
