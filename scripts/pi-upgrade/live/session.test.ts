import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { calledMcp, digestSession } from "./session.ts"

const FIXTURE = join(import.meta.dirname, "__fixtures__", "session.jsonl")

describe("digestSession", () => {
	const d = digestSession(FIXTURE)

	it("reads header, builds, usage and errors", () => {
		expect(d.sessionId).toBe("sess-1")
		expect(d.headerVersion).toBe(3)
		expect(d.builds).toEqual(["1.37.5", "1.38.0-dev"])
		expect(d.usage).toEqual({ input: 105, output: 11 })
		expect(d.assistantErrors).toEqual(["rate limited"])
		expect(d.toolErrors).toBe(1)
		expect(d.lastAssistantText).toBe("done")
		expect(d.models).toEqual(["kimchi-dev/kimi-k3.1-pro"])
	})

	it("collects skills from auto-load entries and skill_view calls", () => {
		expect(d.skillsLoaded.sort()).toEqual(["ticket-triage", "upgrade-changelog"])
	})

	it("normalises every MCP call form and ignores describe-only and failed calls", () => {
		expect(calledMcp(d, "tickets_py2", "lookup_ticket")).toBe(true)
		// mcp__memory call errored
		expect(calledMcp(d, "memory")).toBe(false)
		// proxy call that names only the prefixed tool
		expect(calledMcp(d, "everything_v1", "echo")).toBe(true)
		// mcp__<server> call naming the prefixed tool
		expect(calledMcp(d, "everything_v2", "echo")).toBe(true)
		expect(d.mcpServersCalled).toEqual(["tickets_py2", "everything_v2"])
	})

	it("digests only lines appended after fromLine, keeping the header", () => {
		const tail = digestSession(FIXTURE, 11)
		expect(tail.sessionId).toBe("sess-1")
		expect(tail.builds).toEqual(["1.38.0-dev"])
		expect(tail.toolCalls).toEqual([])
		expect(tail.assistantMessages).toBe(1)
	})
})
