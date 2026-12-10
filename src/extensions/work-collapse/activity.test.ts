import { describe, expect, it } from "vitest"
import { ActivityTracker, verbForTool } from "./activity.js"

describe("verbForTool", () => {
	it("maps each category to its verb", () => {
		expect(verbForTool("read", { path: "a.ts" })).toBe("Reading file")
		expect(verbForTool("grep", { pattern: "x" })).toBe("Searching")
		expect(verbForTool("ls", {})).toBe("Listing files")
		expect(verbForTool("edit", {})).toBe("Editing file")
		expect(verbForTool("write", {})).toBe("Editing file")
		expect(verbForTool("bash", { command: "pnpm test" })).toBe("Running command")
		expect(verbForTool("web_fetch", {})).toBe("Fetching page")
		expect(verbForTool("web_search", {})).toBe("Searching the web")
		expect(verbForTool("subagent", {})).toBe("Running agent")
	})

	it("follows the bash command like the row counts do", () => {
		expect(verbForTool("bash", { command: "rg foo" })).toBe("Searching")
		expect(verbForTool("bash", { command: "cat a.ts" })).toBe("Reading file")
	})

	it("reads Running <name> for unknown tools", () => {
		expect(verbForTool("jira_search", {})).toBe("Running jira_search")
	})
})

describe("ActivityTracker", () => {
	it("starts as Working", () => {
		expect(new ActivityTracker().text(0)).toBe("Working")
	})

	it("hides the timer under 1s and shows whole seconds after", () => {
		const tracker = new ActivityTracker()
		tracker.setPhase("Thinking", 1_000)
		expect(tracker.text(1_999)).toBe("Thinking")
		expect(tracker.text(2_000)).toBe("Thinking  1s")
		expect(tracker.text(5_900)).toBe("Thinking  4s")
	})

	it("shows minutes from one minute on, like the Worked for line", () => {
		const tracker = new ActivityTracker()
		tracker.setPhase("Thinking", 0)
		expect(tracker.text(65_000)).toBe("Thinking  1m 5s")
	})

	it("keeps the start time while the verb stays the same", () => {
		const tracker = new ActivityTracker()
		tracker.setPhase("Thinking", 0)
		tracker.setPhase("Thinking", 3_000)
		expect(tracker.text(4_000)).toBe("Thinking  4s")
	})

	it("resets the timer when the verb changes", () => {
		const tracker = new ActivityTracker()
		tracker.setPhase("Thinking", 0)
		tracker.setPhase("Writing", 3_000)
		expect(tracker.text(3_500)).toBe("Writing")
		expect(tracker.text(5_000)).toBe("Writing  2s")
	})

	it("lets the newest running tool win over the phase", () => {
		const tracker = new ActivityTracker()
		tracker.startTool("a", "Reading file", 0)
		tracker.setPhase("Writing", 500)
		expect(tracker.text(2_000)).toBe("Reading file  2s")
		tracker.startTool("b", "Running command", 2_000)
		expect(tracker.text(3_000)).toBe("Running command  1s")
	})

	it("falls back to the previous running tool, then the phase, when tools end out of order", () => {
		const tracker = new ActivityTracker()
		tracker.setPhase("Working", 0)
		tracker.startTool("a", "Reading file", 0)
		tracker.startTool("b", "Running command", 1_000)
		tracker.endTool("a", 2_000)
		expect(tracker.text(3_000)).toBe("Running command  2s")
		tracker.startTool("c", "Searching", 3_000)
		tracker.endTool("c", 4_000)
		expect(tracker.text(4_000)).toBe("Running command")
		expect(tracker.text(5_000)).toBe("Running command  1s")
		tracker.endTool("b", 6_000)
		expect(tracker.text(6_000)).toBe("Working")
	})

	it("ignores the end of a tool it never saw", () => {
		const tracker = new ActivityTracker()
		tracker.startTool("a", "Reading file", 0)
		tracker.endTool("zzz", 1_000)
		expect(tracker.text(1_000)).toBe("Reading file  1s")
	})

	it("a fresh tracker counts from its first run, not from 1970", () => {
		const tracker = new ActivityTracker()
		tracker.reset(1_800_000_000_000)
		expect(tracker.text(1_800_000_000_200)).toBe("Working")
	})

	it("reset restarts the timer even when the verb stays Working", () => {
		const tracker = new ActivityTracker()
		tracker.reset(0)
		tracker.reset(300_000)
		expect(tracker.text(300_200)).toBe("Working")
		expect(tracker.text(302_000)).toBe("Working  2s")
	})

	it("reset forgets running tools and goes back to Working", () => {
		const tracker = new ActivityTracker()
		tracker.startTool("a", "Reading file", 0)
		tracker.reset(5_000)
		expect(tracker.text(5_000)).toBe("Working")
	})
})
