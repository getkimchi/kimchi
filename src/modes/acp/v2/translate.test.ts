import type * as V1 from "@agentclientprotocol/sdk/unstable"
import { describe, expect, it } from "vitest"
import {
	gitPatch,
	KIMCHI_PLAN_ID,
	toV2AuthMethod,
	toV2AvailableCommand,
	toV2ConfigOption,
	userMessageIdForTimestamp,
	V2UpdateTranslator,
} from "./translate.js"

const S = "session-1"

function updatesOf(translator: V2UpdateTranslator, update: V1.SessionUpdate) {
	return translator.translate({ sessionId: S, update }).map((n) => n.update)
}

describe("V2UpdateTranslator message ids", () => {
	it("keeps the core's message id on chunks that carry one", () => {
		const t = new V2UpdateTranslator()
		expect(
			updatesOf(t, { sessionUpdate: "agent_message_chunk", messageId: "km.3", content: { type: "text", text: "hi" } }),
		).toEqual([{ sessionUpdate: "agent_message_chunk", messageId: "km.3", content: { type: "text", text: "hi" } }])
	})

	it("derives a user message id from the source timestamp, matching live insertion", () => {
		const t = new V2UpdateTranslator()
		const ts = Date.UTC(2026, 0, 2, 3, 4, 5, 678)
		const [update] = updatesOf(t, {
			sessionUpdate: "user_message_chunk",
			content: { type: "text", text: "hello" },
			_meta: { "kimchi.dev": { sourceTimestamp: new Date(ts).toISOString() } },
		})
		expect(update).toMatchObject({ sessionUpdate: "user_message_chunk", messageId: userMessageIdForTimestamp(ts) })
	})

	it("gives consecutive id-less chunks of one kind one id, and a new id after any other update", () => {
		const t = new V2UpdateTranslator()
		const thought = (text: string): V1.SessionUpdate => ({
			sessionUpdate: "agent_thought_chunk",
			content: { type: "text", text },
		})
		const [a] = updatesOf(t, thought("a"))
		const [b] = updatesOf(t, thought("b"))
		updatesOf(t, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read" })
		const [c] = updatesOf(t, thought("c"))
		const id = (u: unknown) => (u as { messageId: string }).messageId
		expect(id(a)).toBe(id(b))
		expect(id(c)).not.toBe(id(a))
	})
})

describe("V2UpdateTranslator replay", () => {
	it("empties each replayed message before its first chunk, once", () => {
		const t = new V2UpdateTranslator()
		t.beginReplay(S)
		const chunk: V1.SessionUpdate = {
			sessionUpdate: "agent_message_chunk",
			messageId: "km.1",
			content: { type: "text", text: "x" },
		}
		expect(updatesOf(t, chunk).map((u) => u.sessionUpdate)).toEqual(["agent_message", "agent_message_chunk"])
		expect(updatesOf(t, chunk)[0]).toMatchObject({ sessionUpdate: "agent_message_chunk" })
		expect(t.translate({ sessionId: S, update: chunk })).toHaveLength(1)
		t.endReplay(S)
		expect(updatesOf(t, { ...chunk, messageId: "km.2" })).toHaveLength(1)
	})

	it("empties a replayed compaction summary before its chunks", () => {
		const t = new V2UpdateTranslator()
		t.beginReplay(S)
		expect(
			updatesOf(t, {
				sessionUpdate: "compaction_summary_chunk",
				compactionId: "c1",
				content: { type: "text", text: "s" },
			}),
		).toEqual([
			{ sessionUpdate: "compaction_update", compactionId: "c1", summary: [] },
			{ sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "s" } },
		])
	})
})

describe("V2UpdateTranslator variants", () => {
	it("turns tool_call into a creating tool_call_update with pending status", () => {
		const t = new V2UpdateTranslator()
		expect(
			updatesOf(t, {
				sessionUpdate: "tool_call",
				toolCallId: "t1",
				title: "Read a.ts",
				kind: "read",
				locations: [{ path: "/w/a.ts", line: 0 }],
			}),
		).toEqual([
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "t1",
				title: "Read a.ts",
				kind: "read",
				status: "pending",
				// v2 lines start at 1, so v1's 0 is dropped.
				locations: [{ path: "/w/a.ts" }],
			},
		])
	})

	it("turns whole-file diffs into structured changes with a git patch", () => {
		const t = new V2UpdateTranslator()
		const [update] = updatesOf(t, {
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			content: [{ type: "diff", path: "/w/a.txt", oldText: "one\ntwo\n", newText: "one\nthree\n" }],
		})
		expect(update).toEqual({
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			content: [
				{
					type: "diff",
					changes: [{ operation: "modify", path: "/w/a.txt", fileType: "text" }],
					patch: {
						format: "git_patch",
						text: [
							"diff --git /w/a.txt /w/a.txt",
							"--- /w/a.txt",
							"+++ /w/a.txt",
							"@@ -1,2 +1,2 @@",
							" one",
							"-two",
							"+three",
							"",
						].join("\n"),
					},
				},
			],
		})
	})

	it("maps the legacy plan checklist to Kimchi's single plan id", () => {
		const t = new V2UpdateTranslator()
		const entries: V1.PlanEntry[] = [{ content: "do it", priority: "high", status: "pending" }]
		expect(updatesOf(t, { sessionUpdate: "plan", entries })).toEqual([
			{ sessionUpdate: "plan_update", plan: { type: "items", planId: KIMCHI_PLAN_ID, entries } },
		])
	})

	it("remembers the last command list for setup responses", () => {
		const t = new V2UpdateTranslator()
		updatesOf(t, {
			sessionUpdate: "available_commands_update",
			availableCommands: [{ name: "compact", description: "Compact", input: { hint: "instructions" } }],
		})
		expect(t.availableCommands(S)).toEqual([
			{ type: "command", name: "compact", description: "Compact", input: { type: "text", hint: "instructions" } },
		])
	})

	it("drops v1-only variants", () => {
		const t = new V2UpdateTranslator()
		expect(updatesOf(t, { sessionUpdate: "current_mode_update", currentModeId: "ask" })).toEqual([])
	})
})

describe("gitPatch", () => {
	it("writes an added file against /dev/null with absolute paths", () => {
		expect(gitPatch("/w/new.txt", "add", "", "hi\n")).toBe(
			[
				"diff --git /w/new.txt /w/new.txt",
				"new file mode 100644",
				"--- /dev/null",
				"+++ /w/new.txt",
				"@@ -0,0 +1,1 @@",
				"+hi",
				"",
			].join("\n"),
		)
	})

	it("omits the patch when a modify changed nothing", () => {
		expect(gitPatch("/w/a.txt", "modify", "same\n", "same\n")).toBeUndefined()
	})
})

describe("shape conversions", () => {
	it("renames config option and group ids", () => {
		expect(
			toV2ConfigOption({
				type: "select",
				id: "model",
				name: "Model",
				currentValue: "a",
				options: [{ group: "g1", name: "Group", options: [{ value: "a", name: "A" }] }],
			}),
		).toEqual({
			type: "select",
			configId: "model",
			name: "Model",
			currentValue: "a",
			options: [{ groupId: "g1", name: "Group", options: [{ value: "a", name: "A" }] }],
		})
	})

	it("gives auth methods a methodId and type, and terminal env as name/value entries", () => {
		expect(toV2AuthMethod({ id: "kimchi-agent", name: "Kimchi Login" })).toEqual({
			methodId: "kimchi-agent",
			name: "Kimchi Login",
			type: "agent",
		})
		expect(
			toV2AuthMethod({ id: "kimchi-terminal", name: "Terminal", type: "terminal", args: ["login"], env: { A: "1" } }),
		).toEqual({
			methodId: "kimchi-terminal",
			name: "Terminal",
			type: "terminal",
			args: ["login"],
			env: [{ name: "A", value: "1" }],
		})
	})

	it("tags commands without input", () => {
		expect(toV2AvailableCommand({ name: "x", description: "y" })).toEqual({
			type: "command",
			name: "x",
			description: "y",
		})
	})
})

describe("V2UpdateTranslator subagents", () => {
	const announcement = (state?: { state: string; stopReason?: string }): V1.SessionNotification => ({
		sessionId: "parent",
		update: {
			sessionUpdate: "subagent_update",
			sessionId: "child",
			title: "Worker",
			capabilities: { cancel: {} },
			...(state ? { state } : {}),
		} as V1.SessionUpdate,
	})

	it("passes the announcement through, then reports the child's own state_update", () => {
		const translator = new V2UpdateTranslator()

		const out = translator.translate(announcement({ state: "idle", stopReason: "end_turn" }))

		expect(out.map((n) => [n.sessionId, n.update.sessionUpdate])).toEqual([
			["parent", "subagent_update"],
			["child", "state_update"],
		])
		expect(out[1]?.update).toEqual({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" })
		expect(translator.isChild("child")).toBe(true)
		expect(translator.isChild("parent")).toBe(false)
	})

	it("sends no state_update for an announcement without a state", () => {
		const out = new V2UpdateTranslator().translate(announcement())

		expect(out.map((n) => n.update.sessionUpdate)).toEqual(["subagent_update"])
	})

	it("never replays a child state, and primes each replayed child for its own replay_complete", () => {
		const translator = new V2UpdateTranslator()
		translator.beginReplay("parent")

		const replayedAnnouncement = translator.translate(announcement({ state: "unknown" }))
		const childChunk = translator.translate({
			sessionId: "child",
			update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "hi" } },
		})
		const replayedChildren = translator.endReplay("parent")

		expect(replayedAnnouncement.map((n) => n.update.sessionUpdate)).toEqual(["subagent_update"])
		// An emptying primer precedes the first chunk of a replayed entity, exactly as for the root.
		expect(childChunk.map((n) => n.update.sessionUpdate)).toEqual(["agent_message", "agent_message_chunk"])
		expect(replayedChildren).toEqual(["child"])
	})

	it("forgets a closed session's children", () => {
		const translator = new V2UpdateTranslator()
		translator.translate(announcement())

		translator.forget("parent")

		expect(translator.isChild("child")).toBe(false)
	})
})
