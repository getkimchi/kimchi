import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent"
import { beforeEach, describe, expect, it } from "vitest"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import {
	appendFermentRun,
	currentFermentRun,
	endFermentRun,
	FERMENT_RUN_ENTRY,
	type FermentRun,
	isFermentRunActive,
	latestFermentRun,
	restoreFermentRun,
	setCurrentFermentRun,
} from "./state.js"

function run(overrides?: Partial<FermentRun>): FermentRun {
	return {
		id: "run-1",
		objective: "Build the regular flow",
		trigger: "command",
		startedAt: "2026-12-09T10:00:00.000Z",
		startHead: "abc123",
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
	beforeEach(() => {
		setCurrentFermentRun("session-a", undefined)
		setCurrentFermentRun("session-b", undefined)
	})

	it("appends a run and makes it the session's active run", () => {
		const harness = createExtensionApi()
		const active = run()

		appendFermentRun(harness.api, "session-a", active)

		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)).toEqual([active])
		expect(currentFermentRun("session-a")).toEqual(active)
		expect(isFermentRunActive("session-a")).toBe(true)
		expect(isFermentRunActive("session-b")).toBe(false)
	})

	it("replaces the active run when a new entry is appended", () => {
		const harness = createExtensionApi()
		appendFermentRun(harness.api, "session-a", run())
		const replacement = run({ id: "run-2", objective: "Replace it" })

		appendFermentRun(harness.api, "session-a", replacement)

		expect(currentFermentRun("session-a")).toEqual(replacement)
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)).toHaveLength(2)
	})

	it("ends a run with an outcome and clears only that session's active state", () => {
		const harness = createExtensionApi()
		appendFermentRun(harness.api, "session-a", run())
		appendFermentRun(harness.api, "session-b", run({ id: "other" }))

		const ended = endFermentRun(harness.api, "session-a", run(), "stopped")

		expect(ended).toEqual({ ...run(), outcome: "stopped" })
		expect(currentFermentRun("session-a")).toBeUndefined()
		expect(currentFermentRun("session-b")?.id).toBe("other")
	})

	it("replays the latest active run without changing other sessions", () => {
		const active = run({ id: "run-2" })
		const entries = [entry(run(), "one"), entry(active, "two")]

		expect(latestFermentRun(entries)).toEqual(active)
		expect(restoreFermentRun("session-a", entries)).toEqual(active)
		expect(currentFermentRun("session-a")).toEqual(active)
		expect(currentFermentRun("session-b")).toBeUndefined()
	})

	it("replays an ended latest run as inactive", () => {
		const ended = run({ outcome: "pr_opened", pullRequestUrl: "https://example.test/pr/1" })
		setCurrentFermentRun("session-a", run())

		expect(restoreFermentRun("session-a", [entry(run(), "one"), entry(ended, "two")])).toEqual(ended)
		expect(isFermentRunActive("session-a")).toBe(false)
	})

	it("clears restored state when a later replay has no entries", () => {
		restoreFermentRun("session-a", [entry(run(), "one")])

		expect(restoreFermentRun("session-a", [])).toBeUndefined()
		expect(isFermentRunActive("session-a")).toBe(false)
	})

	it.each([
		["missing startHead", { startHead: undefined }],
		["an invalid startHead", { startHead: 42 }],
		["an invalid outcome", { outcome: "failed" }],
	])("ignores an entry with %s", (_name, override) => {
		const broken = { ...run(), ...override } as unknown as FermentRun

		expect(latestFermentRun([entry(broken, "one")])).toBeUndefined()
	})

	it("restores a run whose startHead could not be read", () => {
		const unreadable = run({ startHead: null })

		expect(restoreFermentRun("session-a", [entry(unreadable, "one")])).toEqual(unreadable)
		expect(isFermentRunActive("session-a")).toBe(true)
	})
})
