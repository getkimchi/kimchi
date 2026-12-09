import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent"
import { describe, expect, it, vi } from "vitest"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import {
	currentFermentRun,
	endFermentRun,
	FERMENT_RUN_ENTRY,
	type FermentRun,
	isFermentRunActive,
	latestFermentRun,
	moveFermentRun,
	restoreFermentRun,
	setCurrentFermentRun,
	stageFermentRun,
} from "./state.js"

function run(overrides?: Partial<FermentRun>): FermentRun {
	return {
		id: "run-1",
		objective: "Build the regular flow",
		trigger: "command",
		startedAt: "2026-12-09T10:00:00.000Z",
		baseline: { head: "abc123", branch: "feat/ferment-v3", root: "/repo" },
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

	it("moves a run between phases by persisting it and keeping it current", () => {
		const harness = createExtensionApi()
		setCurrentFermentRun("session-m", run())

		const moved = moveFermentRun(harness.api, "session-m", run(), "opening_pr")

		expect(currentFermentRun("session-m")).toEqual(moved)
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)).toEqual([
			expect.objectContaining({ phase: "opening_pr" }),
		])
	})

	it("ends a run exactly once: one entry, one telemetry event, no longer current", () => {
		const harness = createExtensionApi()
		setCurrentFermentRun("session-e", run())

		endFermentRun(harness.api, "session-e", run(), "pr_failed")

		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)).toEqual([
			expect.objectContaining({ phase: "ended", outcome: "pr_failed" }),
		])
		const ended = harness.emitEvent.mock.calls.filter(
			([, event]) => (event as { name?: string }).name === "ferment.run.ended",
		)
		expect(ended).toHaveLength(1)
		expect(isFermentRunActive("session-e")).toBe(false)
	})

	it("emits the end event even when persisting the entry fails", () => {
		const harness = createExtensionApi()
		harness.api.appendEntry = vi.fn(() => {
			throw new Error("closed")
		})

		expect(() => endFermentRun(harness.api, "session-f", run(), "session_ended")).toThrow("closed")
		expect(harness.emitEvent).toHaveBeenCalledWith(
			"ferment-v3:telemetry",
			expect.objectContaining({ name: "ferment.run.ended" }),
		)
	})

	it("stages a phase change in memory without persisting it", () => {
		const harness = createExtensionApi()
		setCurrentFermentRun("session-s", run())

		const staged = stageFermentRun("session-s", run(), "opening_pr")

		expect(currentFermentRun("session-s")).toEqual(staged)
		expect(harness.getAppendedEntries(FERMENT_RUN_ENTRY)).toEqual([])
	})
})

describe("Ferment V3 run state without a baseline", () => {
	it("restores a run that started with no baseline", () => {
		const unbased = run({ baseline: null })

		expect(latestFermentRun([entry(unbased, "one")])).toEqual(unbased)
		expect(restoreFermentRun("session-n", [entry(unbased, "one")])?.baseline).toBeNull()
	})

	it("still restores a run persisted with a baseline", () => {
		const based = run()

		expect(latestFermentRun([entry(based, "one")])).toEqual(based)
	})

	it.each([
		["a missing baseline", undefined],
		["a partial baseline", { head: "abc" }],
	])("ignores an entry with %s", (_name, baseline) => {
		const broken = { ...run(), baseline } as unknown as FermentRun

		expect(latestFermentRun([entry(broken, "one")])).toBeUndefined()
	})
})

describe("Ferment V3 run state from older session files", () => {
	it("restores a run whose baseline still carries the retired fingerprint", () => {
		const legacy = run({
			baseline: { head: "abc", branch: null, root: "/repo", fingerprint: "old" } as unknown as FermentRun["baseline"],
		})

		expect(latestFermentRun([entry(legacy, "one")])).toEqual(legacy)
	})
})
