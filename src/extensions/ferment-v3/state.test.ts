import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent"
import { describe, expect, it } from "vitest"
import { FERMENT_RUN_ENTRY, type FermentRun, isFermentRunActive, latestFermentRun, restoreFermentRun } from "./state.js"

function run(overrides?: Partial<FermentRun>): FermentRun {
	return {
		id: "run-1",
		objective: "Build the regular flow",
		trigger: "command",
		startedAt: "2026-12-09T10:00:00.000Z",
		baseline: { head: "abc123", branch: "feat/ferment-v3", root: "/repo", fingerprint: "baseline" },
		phase: "working",
		switchedToAuto: false,
		...overrides,
	}
}

function entry(value: FermentRun, id: string): SessionEntry {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: value.startedAt,
		customType: FERMENT_RUN_ENTRY,
		data: value,
	} satisfies CustomEntry<FermentRun>
}

describe("Ferment V3 run state", () => {
	it("restores the latest run entry and reports working and opening-PR runs active", () => {
		const working = run()
		const opening = run({ id: "run-2", phase: "opening_pr" })
		const entries = [entry(working, "one"), entry(opening, "two")]

		expect(latestFermentRun(entries)).toEqual(opening)
		expect(restoreFermentRun("session-a", entries)).toEqual(opening)
		expect(isFermentRunActive("session-a")).toBe(true)
		expect(isFermentRunActive("session-b")).toBe(false)
	})

	it("treats an ended latest entry as inactive and clears state restored for another session", () => {
		const entries = [entry(run(), "one"), entry(run({ phase: "ended", outcome: "no_changes" }), "two")]

		expect(restoreFermentRun("session-a", entries)?.phase).toBe("ended")
		expect(isFermentRunActive("session-a")).toBe(false)

		restoreFermentRun("session-b", [])
		expect(isFermentRunActive("session-a")).toBe(false)
		expect(isFermentRunActive("session-b")).toBe(false)
	})
})
