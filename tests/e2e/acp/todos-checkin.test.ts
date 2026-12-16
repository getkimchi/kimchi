// ACP integration — todo closure check and check-in gate parity.
//
// Mirrors the TUI workflows in tests/e2e/tui/todos-dangling-active.test.ts
// on the protocol surface: a request answered without work tools still gets
// the bounded once-per-request cleanup continuation for dangling todos, a
// real reconciliation followed by a text-only answer suppresses it, and the
// check-in gate releases work tools after a confirmation that writes
// nothing — with the gate state published under plan `_meta["kimchi.dev"]`.

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { Plan } from "@agentclientprotocol/sdk/unstable"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { type AcpFixture, PROMPT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt } from "./support/scenarios.js"

const CLOSURE_PHRASE = "The turn ended with unfinished todos"

function providerBodies(fixture: AcpFixture): string[] {
	return fixture.fake.requests
		.filter((request) => request.method === "POST" && request.url.startsWith("/openai/v1/chat/completions"))
		.map((request) => JSON.stringify(request.body ?? ""))
}

function planUpdates(fixture: AcpFixture, sessionId: string): Plan[] {
	return fixture.client.sessionUpdates
		.filter((u) => u.sessionId === sessionId && u.update.sessionUpdate === "plan")
		.map((u) => u.update as Plan)
}

function todoCheckinMeta(plan: Plan): { inputRevision: number; pendingScopes: unknown[] } | undefined {
	const meta = (
		plan._meta as { "kimchi.dev"?: { todoCheckin?: { inputRevision: number; pendingScopes: unknown[] } } }
	)?.["kimchi.dev"]
	return meta?.todoCheckin
}

describe("ACP integration — todo closure and check-in gate", () => {
	let fixture: AcpFixture

	beforeEach(async () => {
		fixture = await startAcpFixture({
			artifactName: "acp-todos-checkin",
			responses: [
				// Prompt 1: plan only. The todos write reconciles, so the
				// text-only answer needs no cleanup continuation.
				{
					toolCalls: [
						{
							function: {
								name: "todos",
								arguments: JSON.stringify({
									todos: [{ content: "Publish after approval", status: "pending" }],
								}),
							},
						},
					],
				},
				{ stream: ["Publishing is deferred."] },
				// Prompt 2: answered without any work tools — the bounded
				// closure check fires once for the old unfinished todo.
				{ stream: ["The total is 42."] },
				{
					toolCalls: [
						{
							function: {
								name: "todos",
								arguments: JSON.stringify({
									todos: [
										{ id: 1, content: "Publish after approval", status: "pending", note: "Deferred until approval" },
									],
								}),
							},
						},
					],
				},
				{ stream: ["Cleanup check finished."] },
				{ stream: ["<done>"] },
				// Prompt 3: the plan still fits — confirm the unchanged list
				// (input revision 3) and then work.
				{
					toolCalls: [
						{
							function: {
								name: "todos",
								arguments: JSON.stringify({ confirm: 3 }),
							},
						},
					],
				},
				{
					toolCalls: [{ function: { name: "bash", arguments: JSON.stringify({ command: "printf '42\\n'" }) } }],
				},
				{ stream: ["Verified 42. Publishing still waits for approval."] },
				// Work completed after the confirmation, so the bounded terminal
				// closure check stays eligible: one cleanup continuation.
				{
					toolCalls: [
						{
							function: {
								name: "todos",
								arguments: JSON.stringify({
									todos: [{ id: 1, content: "Publish after approval", status: "pending", note: "Still deferred" }],
								}),
							},
						},
					],
				},
				{ stream: ["Cleanup check finished."] },
			],
		})
	}, STARTUP_TIMEOUT_MS)

	afterEach(async () => {
		await fixture.stop()
	})

	it("runs the bounded cleanup without work tools, then releases the gate on confirmation", async () => {
		const sessionId = await newSession(fixture, fixture.workDir)

		// Prompt 1: create + plan. The write reconciles the list for this
		// input, so the text-only settle needs no cleanup continuation.
		let result = await Promise.race([
			fixture.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "Create a pending todo to publish after approval. Do no task work." }],
			}),
			delay(PROMPT_TIMEOUT_MS).then(() => ({ stopReason: "TIMEOUT" as const })),
		])
		expect(result.stopReason).toBe("end_turn")
		let bodies = providerBodies(fixture)
		expect(bodies).toHaveLength(2)
		expect(bodies.some((body) => body.includes(CLOSURE_PHRASE))).toBe(false)

		// Prompt 2: no work tools anywhere in the request — the once-per-request
		// cleanup continuation still fires for the dangling deferred todo.
		result = await Promise.race([
			fixture.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "Just repeat the total; do not call tools or publish." }],
			}),
			delay(PROMPT_TIMEOUT_MS).then(() => ({ stopReason: "TIMEOUT" as const })),
		])
		expect(result.stopReason).toBe("end_turn")
		bodies = providerBodies(fixture)
		// Text answer, cleanup continuation (mark), final answer, and the
		// general continuation-nudge acknowledgement for the tool-less run.
		expect(bodies).toHaveLength(6)
		// The closure steer rode the continuation after the text-only answer;
		// it persists in history afterwards, so assert on its arrival turn.
		expect(bodies[2]).not.toContain(CLOSURE_PHRASE)
		expect(bodies[3]).toContain(CLOSURE_PHRASE)

		// The check-in gate opened with the second prompt (unfinished list,
		// new input) and surfaced in the plan metadata as a pending scope.
		const plans = planUpdates(fixture, sessionId)
		expect(plans.length).toBeGreaterThan(0)
		expect(
			plans.some((plan) => {
				const checkin = todoCheckinMeta(plan)
				return checkin?.pendingScopes?.some((scope) => (scope as { kind?: string }).kind === "global")
			}),
			"pending check-in scope published under plan _meta",
		).toBe(true)

		// Prompt 3: the plan is unchanged — the model confirms without a store
		// write (the gate releases), then works, then answers. The reconciled
		// list needs no extra cleanup continuation.
		result = await Promise.race([
			fixture.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "Check the total with printf; the publishing plan is unchanged." }],
			}),
			delay(PROMPT_TIMEOUT_MS).then(() => ({ stopReason: "TIMEOUT" as const })),
		])
		expect(result.stopReason).toBe("end_turn")
		bodies = providerBodies(fixture)
		// The gate arms silently at receipt: the prompt's first request
		// carries the user's direction with no harness reminder riding it;
		// the scripted confirm (no store write) releases the work tools.
		// The earlier closure steer persists in history, so assert on the
		// arrival turn of this request's own closure check.
		expect(bodies).toHaveLength(11)
		const confirmTurn = bodies[6]
		expect(confirmTurn.includes("the publishing plan is unchanged")).toBe(true)
		expect(confirmTurn.includes("Todo check-in")).toBe(false)
		expect(bodies[9]).toContain(CLOSURE_PHRASE)

		// The gate closed after the confirmation: the last plan metadata
		// carries explicit empty pendingScopes, and the deferred entry
		// survives in the displayed entries.
		const lastPlan = plans.at(-1)
		expect(todoCheckinMeta(lastPlan ?? ({} as Plan))?.pendingScopes).toEqual([])
		expect(JSON.stringify(lastPlan?.entries)).toContain("Publish after approval")
	})
})

describe("ACP integration — gated-input revision supersession", () => {
	let fixture: AcpFixture

	beforeEach(async () => {
		fixture = await startAcpFixture({
			artifactName: "acp-todos-checkin-superseded",
			responses: [
				// Prompt 1: create the list, then answer.
				{
					toolCalls: [
						{
							function: {
								name: "todos",
								arguments: JSON.stringify({ todos: [{ content: "Verify the input", status: "pending" }] }),
							},
						},
					],
				},
				{ stream: ["Tracking the task now."] },
				// Prompt 2 (input revision 2 — changed direction): work tools are
				// blocked while the check is pending; a repeated attempt returns the
				// current instructions.
				{
					toolCalls: [
						{ function: { name: "bash", arguments: JSON.stringify({ command: "printf 'first attempt\\n'" }) } },
					],
				},
				{
					toolCalls: [
						{ function: { name: "bash", arguments: JSON.stringify({ command: "printf 'second attempt\\n'" }) } },
					],
				},
				// A question to the user ends the turn — awaiting an answer, so
				// neither the closure check nor the continuation nudge fires.
				{ stream: ["Both attempts are blocked by the check-in. Should I proceed with the current direction?"] },
				// Prompt 3 (input revision 3 — the latest direction): the model
				// still holds revision 2 from the block reason, so its confirmation
				// is stale — rejected with the current revision.
				{
					toolCalls: [
						{
							function: {
								name: "todos",
								arguments: JSON.stringify({ confirm: 2 }),
							},
						},
					],
				},
				// Reconciling against the latest direction is what unlocks work.
				{
					toolCalls: [
						{
							function: {
								name: "todos",
								arguments: JSON.stringify({ confirm: 3 }),
							},
						},
					],
				},
				{ toolCalls: [{ function: { name: "bash", arguments: JSON.stringify({ command: "printf 'resumed\\n'" }) } }] },
				{ stream: ["All done with the new direction."] },
				{ stream: ["<done>"] },
			],
		})
	}, STARTUP_TIMEOUT_MS)

	afterEach(async () => {
		await fixture.stop()
	})

	it("requires reconciliation against the latest direction while gated", async () => {
		const sessionId = await newSession(fixture, fixture.workDir)

		let result = await Promise.race([
			fixture.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "Verify the input and keep the list accurate." }],
			}),
			delay(PROMPT_TIMEOUT_MS).then(() => ({ stopReason: "TIMEOUT" as const })),
		])
		expect(result.stopReason).toBe("end_turn")

		result = await Promise.race([
			fixture.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "Now do it differently." }],
			}),
			delay(PROMPT_TIMEOUT_MS).then(() => ({ stopReason: "TIMEOUT" as const })),
		])
		expect(result.stopReason).toBe("end_turn")
		const bodies = providerBodies(fixture)
		// The gate blocked work against revision 2 and carried its instructions.
		expect(bodies.some((body) => body.includes("check-in pending (input revision 2)"))).toBe(true)

		result = await Promise.race([
			fixture.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "Actually, redo it the new way instead." }],
			}),
			delay(PROMPT_TIMEOUT_MS).then(() => ({ stopReason: "TIMEOUT" as const })),
		])
		expect(result.stopReason).toBe("end_turn")

		// The newer direction superseded the pending check: the revision-2
		// confirmation was rejected as stale, only revision 3 released work,
		// no block ever carried revision 3, and the work ran.
		const history = JSON.stringify(providerBodies(fixture))
		expect(history).toContain("The accepted input revision is now 3 (you confirmed 2)")
		expect(history).toContain("Confirmed 1 todos")
		expect(history).not.toContain("check-in pending (input revision 3)")
		expect(history).toContain("resumed")
	})
})

describe("ACP integration — staleness escalation", () => {
	let fixture: AcpFixture

	const workCall = (index: number) => ({
		toolCalls: [
			{ function: { name: "bash", arguments: JSON.stringify({ command: `printf 'work ${index} done\\n'` }) } },
		],
	})

	beforeEach(async () => {
		fixture = await startAcpFixture({
			artifactName: "acp-todos-checkin-escalation",
			responses: [
				// Prompt 1: create the list, then fifty work calls — reminders
				// recur at every boundary of ten with no ceiling.
				{
					toolCalls: [
						{
							function: {
								name: "todos",
								arguments: JSON.stringify({ todos: [{ content: "Long task", status: "in_progress" }] }),
							},
						},
					],
				},
				...Array.from({ length: 50 }, (_, index) => workCall(index)),
				// The 51st work call is blocked: the list aged past 50 while
				// ignoring delivered boundary-30+ reminders, so the gate opened.
				workCall(50),
				// A wrong-revision confirmation is rejected with the actual state…
				{
					toolCalls: [
						{
							function: {
								name: "todos",
								arguments: JSON.stringify({ confirm: 7 }),
							},
						},
					],
				},
				// …and the pending revision resumes work.
				{
					toolCalls: [
						{
							function: {
								name: "todos",
								arguments: JSON.stringify({ confirm: 1 }),
							},
						},
					],
				},
				workCall(51),
				{ stream: ["All checked in and verified."] },
				{ stream: ["<done>"] },
			],
		})
	}, STARTUP_TIMEOUT_MS)

	afterEach(async () => {
		await fixture.stop()
	})

	it("escalates after ignored reminders, rejects a wrong confirm, resumes on the right one", async () => {
		const sessionId = await newSession(fixture, fixture.workDir)

		const result = await Promise.race([
			fixture.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "Do the long task. Keep the todo list accurate as you go." }],
			}),
			delay(PROMPT_TIMEOUT_MS).then(() => ({ stopReason: "TIMEOUT" as const })),
		])
		expect(result.stopReason).toBe("end_turn")

		const history = JSON.stringify(providerBodies(fixture))
		// Reminders recurred at every boundary of ten, scope-labelled.
		expect(history).toContain("10 changes since the global todo list was last updated")
		expect(history).toContain("50 changes since the global todo list was last updated")
		// The gate blocked the 51st work call with the check-in reason.
		expect(history).toContain("check-in pending (input revision 1)")
		// The wrong-revision confirmation was rejected with the actual state…
		expect(history).toContain("accepted input revision is now 1")
		expect(history).toContain("[in_progress] #1 Long task")
		// …the right one resumed work.
		expect(history).toContain("Confirmed 1 todos")
		expect(history).toContain("work 51 done")

		// The gate opened and closed on the plan metadata surface.
		const plans = planUpdates(fixture, sessionId)
		expect(
			plans.some((plan) => {
				const checkin = todoCheckinMeta(plan)
				return checkin?.pendingScopes?.some((scope) => (scope as { kind?: string }).kind === "global")
			}),
			"pending check-in scope published under plan _meta",
		).toBe(true)
		expect(todoCheckinMeta(plans.at(-1) ?? ({} as Plan))?.pendingScopes).toEqual([])
	})
})

const EXPENSIVE_CONTENT = "expensive write payload\n".repeat(50)
const DEFERRED_REMINDER = "This expensive tool call was admitted"
const LEGACY_GATE_COPY = "Every non-todo tool is gated"

function expensiveWriteResponses() {
	return [
		{
			toolCalls: [
				{
					function: {
						name: "todos",
						arguments: JSON.stringify({ todos: [{ content: "Write the payload", status: "pending" }] }),
					},
				},
			],
		},
		{ stream: ["Pending work is recorded."] },
		{
			toolCalls: [
				{
					function: {
						name: "write",
						arguments: JSON.stringify({ path: "expensive.txt", content: EXPENSIVE_CONTENT }),
					},
				},
			],
		},
		{
			toolCalls: [
				{
					function: {
						name: "todos",
						arguments: JSON.stringify({ confirm: 2 }),
					},
				},
			],
		},
		{
			toolCalls: [
				{
					function: {
						name: "write",
						arguments: JSON.stringify({ path: "expensive.txt", content: EXPENSIVE_CONTENT }),
					},
				},
			],
		},
		{ stream: ["Write completed."] },
	]
}

function expensiveWriteCallIds(fixture: AcpFixture, sessionId: string): string[] {
	return fixture.client.sessionUpdates.flatMap((update) => {
		if (update.sessionId !== sessionId || update.update.sessionUpdate !== "tool_call") return []
		const rawInput = update.update.rawInput as Record<string, unknown> | undefined
		if (rawInput?.path !== "expensive.txt" || rawInput.content !== EXPENSIVE_CONTENT) return []
		return [update.update.toolCallId]
	})
}

function terminalRawOutput(
	fixture: AcpFixture,
	sessionId: string,
	toolCallId: string,
	status: "completed" | "failed" = "completed",
): string {
	const terminal = fixture.client.sessionUpdates.find(
		(update) =>
			update.sessionId === sessionId &&
			update.update.sessionUpdate === "tool_call_update" &&
			update.update.toolCallId === toolCallId &&
			update.update.status === status,
	)
	if (terminal?.update.sessionUpdate !== "tool_call_update") throw new Error(`Missing ${status} write`)
	return JSON.stringify(terminal.update.rawOutput ?? {})
}

async function replaySince(fixture: AcpFixture, sessionId: string, updateCount: number): Promise<string> {
	await fixture.conn.request("session/load", { sessionId, cwd: fixture.workDir, mcpServers: [] })
	return JSON.stringify(fixture.client.sessionUpdates.slice(updateCount))
}

const CREATE_CODEMODE_TODO_SCRIPT = [
	"// @description: Create the unfinished todo used to open the check-in gate",
	'return await tools.todos({ todos: [{ content: "Verify nested reconciliation", status: "pending" }] });',
].join("\n")

const RECONCILE_CODEMODE_TODO_SCRIPT = [
	"// @description: Block work before confirmation, then reconcile and complete the task",
	'await tools.bash({ command: "printf \'must not execute\\n\' > before-confirmation.txt" }).catch(() => "blocked");',
	"await tools.todos({ confirm: 2 });",
	"const work = await tools.bash({ command: \"printf 'nested work ran\\n'\" });",
	'await tools.todos({ todos: [{ id: 1, content: "Verify nested reconciliation", status: "completed" }] });',
	'return { work, recovery: "complete" };',
].join("\n")

describe("ACP integration — codemode-only check-in reconciliation", () => {
	it(
		"preserves blocked-work reminders after swallowed nested attempts, live and on replay",
		async () => {
			const fixture = await startAcpFixture({
				artifactName: "todo-checkin-codemode-only",
				extraArgs: ["--yolo"],
				settings: { codemode: { mode: "only" } },
				responses: [
					{
						toolCalls: [
							{
								function: {
									name: "codemode",
									arguments: JSON.stringify({ code: CREATE_CODEMODE_TODO_SCRIPT }),
								},
							},
						],
					},
					{ stream: ["Todo created."] },
					// The outer codemode call counts as work, so the terminal cleanup
					// continuation fires once; leave the unfinished todo intact.
					{ stream: ["<done>"] },
					{
						toolCalls: [
							{
								function: {
									name: "codemode",
									arguments: JSON.stringify({ code: RECONCILE_CODEMODE_TODO_SCRIPT }),
								},
							},
						],
					},
					{ stream: ["Nested reconciliation and work completed."] },
				],
			})
			try {
				const sessionId = await newSession(fixture, fixture.workDir)
				expect((await prompt(fixture, sessionId, "Create the pending verification todo")).stopReason).toBe("end_turn")
				expect((await prompt(fixture, sessionId, "Confirm the todo and run the verification")).stopReason).toBe(
					"end_turn",
				)

				const outerCall = fixture.client.sessionUpdates.find(
					(update) =>
						update.sessionId === sessionId &&
						update.update.sessionUpdate === "tool_call" &&
						(update.update.rawInput as { code?: string } | undefined)?.code === RECONCILE_CODEMODE_TODO_SCRIPT,
				)
				if (outerCall?.update.sessionUpdate !== "tool_call") throw new Error("Missing reconciliation codemode call")
				const output = JSON.parse(terminalRawOutput(fixture, sessionId, outerCall.update.toolCallId)) as {
					details?: { calls?: Array<{ name: string; status: string }> }
				}
				expect(output.details?.calls).toEqual([
					expect.objectContaining({ name: "bash", status: "error" }),
					expect.objectContaining({ name: "todos", status: "ok" }),
					expect.objectContaining({ name: "bash", status: "ok" }),
					expect.objectContaining({ name: "todos", status: "ok" }),
				])
				expect(existsSync(join(fixture.workDir, "before-confirmation.txt"))).toBe(false)
				const serialized = JSON.stringify(output)
				expect(serialized).toContain("nested work ran")
				expect(serialized).toContain("1 tool call was blocked by this check-in before it closed")
				expect(serialized).toContain(
					"If this script did not already do so, re-issue it (or its updated equivalent) now",
				)
				expect(
					serialized.split("If this script did not already do so, re-issue it (or its updated equivalent) now").length -
						1,
				).toBe(1)

				const replayStart = fixture.client.sessionUpdates.length
				await fixture.conn.request("session/load", { sessionId, cwd: fixture.workDir, mcpServers: [] })
				const replayCall = fixture.client.sessionUpdates
					.slice(replayStart)
					.find(
						(update) =>
							update.sessionId === sessionId &&
							update.update.sessionUpdate === "tool_call" &&
							(update.update.rawInput as { code?: string } | undefined)?.code === RECONCILE_CODEMODE_TODO_SCRIPT,
					)
				if (replayCall?.update.sessionUpdate !== "tool_call") throw new Error("Missing replayed codemode call")
				const replaySerialized = terminalRawOutput(fixture, sessionId, replayCall.update.toolCallId)
				expect(replaySerialized).toContain("nested work ran")
				expect(replaySerialized).toContain("1 tool call was blocked by this check-in before it closed")
				expect(replaySerialized).toContain(
					"If this script did not already do so, re-issue it (or its updated equivalent) now",
				)
				expect(
					replaySerialized.split("If this script did not already do so, re-issue it (or its updated equivalent) now")
						.length - 1,
				).toBe(1)
			} finally {
				await fixture.stop()
			}
		},
		PROMPT_TIMEOUT_MS * 2,
	)
})

describe("ACP integration — legacy large-write check-in behavior", () => {
	it("keeps large writes gated in every ACP client and preserves the result on replay", async () => {
		const fixture = await startAcpFixture({
			artifactName: "todo-checkin-expensive-legacy",
			extraArgs: ["--yolo"],
			responses: expensiveWriteResponses(),
		})
		try {
			const sessionId = await newSession(fixture, fixture.workDir)
			await prompt(fixture, sessionId, "Create the pending work list")
			const result = await prompt(fixture, sessionId, "Write the long payload and then reconcile the list")
			expect(result.stopReason).toBe("end_turn")
			expect(readFileSync(join(fixture.workDir, "expensive.txt"), "utf8")).toBe(EXPENSIVE_CONTENT)

			const calls = expensiveWriteCallIds(fixture, sessionId)
			expect(calls).toHaveLength(2)
			expect(terminalRawOutput(fixture, sessionId, calls[0], "failed")).toContain("Todo check-in pending")
			expect(terminalRawOutput(fixture, sessionId, calls[0], "failed")).toContain(LEGACY_GATE_COPY)
			expect(terminalRawOutput(fixture, sessionId, calls[0], "failed")).toContain(
				"confirm it with todos, passing {confirm: 2}",
			)
			expect(terminalRawOutput(fixture, sessionId, calls[0], "failed")).not.toContain("confirm_todos")
			expect(terminalRawOutput(fixture, sessionId, calls[1])).toContain("Successfully wrote")
			expect(terminalRawOutput(fixture, sessionId, calls[1])).not.toContain(DEFERRED_REMINDER)

			const replay = await replaySince(fixture, sessionId, fixture.client.sessionUpdates.length)
			expect(replay).toContain("Todo check-in pending")
			expect(replay).toContain(LEGACY_GATE_COPY)
			expect(replay).toContain("Successfully wrote")
			expect(replay).not.toContain(DEFERRED_REMINDER)
		} finally {
			await fixture.stop()
		}
	})
})
