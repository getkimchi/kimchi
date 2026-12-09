import { describe, expect, it } from "vitest"
import { type FermentRun, setCurrentFermentRun } from "../ferment-v3/state.js"
import { getSessionType } from "./session-type.js"

function run(phase: FermentRun["phase"]): FermentRun {
	return {
		id: "run-1",
		objective: "Implement V3",
		trigger: "command",
		startedAt: new Date().toISOString(),
		baseline: { head: "before", branch: "main", root: "/repo", fingerprint: "baseline" },
		phase,
		switchedToAuto: true,
	}
}

describe("V3 telemetry session type", () => {
	it("is ferment only for the session with an active V3 run", () => {
		setCurrentFermentRun("session-a", run("working"))
		try {
			expect(getSessionType(undefined, "session-a")).toBe("ferment")
			expect(getSessionType(undefined, "session-b")).toBe("coding")
			setCurrentFermentRun("session-a", run("ended"))
			expect(getSessionType(undefined, "session-a")).toBe("coding")
		} finally {
			setCurrentFermentRun("session-a", undefined)
			setCurrentFermentRun("session-b", undefined)
		}
	})
})
