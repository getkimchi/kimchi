import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import { createAssistantEntry } from "../__mocks__/session-entries.js"
import { decideCompletion, readGitDelta } from "./completion.js"

function assistant(text: string): AssistantMessage {
	const entry = createAssistantEntry([{ type: "text", text }])
	if (entry.message.role !== "assistant") throw new Error("Expected an assistant fixture")
	return entry.message
}

const changed = { headMoved: false, dirty: true }
const stopped = assistant("Implemented the requested change.")

function decision(overrides?: Partial<Parameters<typeof decideCompletion>[0]>) {
	return decideCompletion({
		outcome: "completed",
		lastAssistant: stopped,
		planMode: false,
		pendingInput: false,
		delta: changed,
		...overrides,
	})
}

describe("decideCompletion", () => {
	it("opens the PR only for an ordinary completed run with changes", () => {
		expect(decision()).toEqual({ kind: "complete" })
		expect(decision({ delta: { headMoved: true, dirty: false } })).toEqual({ kind: "complete" })
	})

	it("ends without a PR when neither HEAD nor the working tree changed", () => {
		expect(decision({ delta: { headMoved: false, dirty: false } })).toEqual({ kind: "no_changes" })
	})

	it.each([
		["error", { outcome: "error" as const }, "not_completed"],
		["aborted", { outcome: "aborted" as const }, "not_completed"],
		["a missing assistant response", { lastAssistant: undefined }, "awaiting_user"],
		[
			"an unfinished assistant response",
			{ lastAssistant: { ...stopped, stopReason: "length" as const } },
			"awaiting_user",
		],
		["queued input", { pendingInput: true }, "pending_input"],
		["Plan mode", { planMode: true }, "plan_mode"],
	])("skips for %s", (_name, input, reason) => {
		expect(decision(input)).toEqual({ kind: "skip", reason })
	})

	it("skips a response that waits on the user, then permits one retry at the next settle", () => {
		const question = assistant("Changed the parser. Does that cover it?")

		expect(decision({ lastAssistant: question })).toEqual({ kind: "skip", reason: "awaiting_user" })
		expect(decision({ lastAssistant: question, retryAwaitingUser: true })).toEqual({ kind: "complete" })
	})

	it.each([
		"Completed https://example.test/pr/42?checks=passed without awaiting an answer.",
		"Handled `response.ok ? continue : stop` and completed the diff. Let me know if you want another pass.",
		"```ts\nconst state = needsWork ? build : skip\n```\nThe implementation is complete.",
	])("does not mistake summary punctuation or an offer for a blocking question: %s", (text) => {
		expect(decision({ lastAssistant: assistant(text) })).toEqual({ kind: "complete" })
	})

	it.each([
		"Which option should I choose?",
		"I'm waiting for your decision.",
	])("keeps genuine user waits: %s", (text) => {
		expect(decision({ lastAssistant: assistant(text) })).toEqual({ kind: "skip", reason: "awaiting_user" })
	})
})

describe("readGitDelta", () => {
	it("reports HEAD movement and dirty files independently of the session cwd", async () => {
		const repo = await mkdtemp(join(tmpdir(), "ferment-v3-completion-"))
		try {
			execFileSync("git", ["init", "-q"], { cwd: repo })
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo })
			execFileSync("git", ["config", "user.name", "Test"], { cwd: repo })
			await writeFile(join(repo, "file.txt"), "before\n")
			execFileSync("git", ["add", "file.txt"], { cwd: repo })
			execFileSync("git", ["commit", "-qm", "initial"], { cwd: repo })
			const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim()
			const baseline = { head, branch: "main" }

			expect(await readGitDelta(repo, baseline, new AbortController().signal)).toEqual({
				headMoved: false,
				dirty: false,
			})
			await writeFile(join(repo, "file.txt"), "after\n")
			expect(await readGitDelta(repo, baseline, new AbortController().signal)).toEqual({
				headMoved: false,
				dirty: true,
			})
			execFileSync("git", ["add", "file.txt"], { cwd: repo })
			execFileSync("git", ["commit", "-qm", "change"], { cwd: repo })
			expect(await readGitDelta(repo, baseline, new AbortController().signal)).toEqual({
				headMoved: true,
				dirty: false,
			})
		} finally {
			await rm(repo, { recursive: true, force: true })
		}
	})
})
