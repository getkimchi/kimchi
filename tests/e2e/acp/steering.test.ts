// ACP integration — steering queue reconciliation.
//
// Kimchi's ACP server tracks pi-mono's steering queue via queue_update
// events: enqueued steers stay invisible to the client until pi actually
// injects them (detected by the FIFO diff in reconcileQueue), at which point
// the server echoes them as `user_message_chunk` session updates so the
// client's transcript matches the agent's session history. Steers that are
// still queued when the turn is cancelled never entered history — those go
// out on the `_kimchi.dev/queue_dropped` extension notification
// instead of as user messages.

import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { ContentChunk } from "@agentclientprotocol/sdk/unstable"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { type AcpFixture, PROMPT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, waitFor, waitForSessionUpdate } from "./support/scenarios.js"

const STEER_METHOD = "_kimchi.dev/steering"
const DROPPED_NOTIFICATION = "_kimchi.dev/queue_dropped"

function bodyText(request: { body: unknown }): string {
	return JSON.stringify(request.body ?? {})
}

function modelBodies(fixture: AcpFixture): string[] {
	return fixture.fake.requests
		.filter((request) => request.url.endsWith("/chat/completions"))
		.map((request) => bodyText(request))
}

function userMessageTexts(fixture: AcpFixture, sessionId: string): string[] {
	return fixture.client.sessionUpdates
		.filter((u) => u.sessionId === sessionId && u.update.sessionUpdate === "user_message_chunk")
		.map((u) => ((u.update as ContentChunk).content as { type: "text"; text: string }).text)
}

async function waitForExtNotification(
	fixture: AcpFixture,
	method: string,
	timeoutMs = PROMPT_TIMEOUT_MS,
): Promise<{ method: string; params: unknown }> {
	const start = Date.now()
	while (Date.now() - start < timeoutMs) {
		const hit = fixture.client.extNotifications.find((n) => n.method === method)
		if (hit) return hit
		await delay(50)
	}
	throw new Error(`waitForExtNotification(${method}) timed out after ${timeoutMs}ms`)
}

async function startYieldedPrompt(fixture: AcpFixture, childTask: string, steer: string) {
	const sessionId = await newSession(fixture, fixture.workDir)
	const promptPromise = fixture.conn.request("session/prompt", {
		sessionId,
		prompt: [{ type: "text", text: "Run the foreground child and report its result." }],
	})
	await waitFor(
		() => modelBodies(fixture),
		(bodies) => bodies.some((body) => body.includes(childTask)),
	)
	const result = (await fixture.conn.request(STEER_METHOD, { sessionId, prompt: steer })) as { status: string }
	expect(result.status).toBe("injected")
	return { sessionId, promptPromise }
}

describe("ACP integration — injected steer echo", () => {
	let fixture: AcpFixture

	beforeEach(async () => {
		// First response: a slow text preamble plus an allowed tool call. The
		// per-chunk delay keeps the turn streaming long enough for the steer to
		// be enqueued *while the turn is live*, and the tool call guarantees a
		// turn boundary where pi injects the queued steer. `echo` is in the
		// read-only bash allowlist, so no permission round-trip is needed.
		fixture = await startAcpFixture({
			artifactName: "steering-injected",
			responses: [
				{
					stream: ["Working ", "on ", "it. "],
					delayMs: 150,
					toolCalls: [{ function: { name: "bash", arguments: JSON.stringify({ command: "echo hi" }) } }],
				},
				{ stream: ["Done."] },
			],
		})
	}, STARTUP_TIMEOUT_MS)

	afterEach(async () => {
		await fixture.stop()
	})

	it("echoes an injected steer to the client as a user_message_chunk", async () => {
		const sessionId = await newSession(fixture, fixture.workDir)
		const promptPromise = fixture.conn.request("session/prompt", {
			sessionId,
			prompt: [{ type: "text", text: "run echo" }],
		})

		// Turn is live: first text chunk has arrived.
		await waitForSessionUpdate(fixture, sessionId, (u) => u.sessionUpdate === "agent_message_chunk")

		// Enqueue a steer mid-turn via the extension method, then wait for pi to
		// inject it (queue shrinks → user_message_chunk echo appears).
		const steerResult = (await fixture.conn.request(STEER_METHOD, {
			sessionId,
			prompt: "Actually, skip the rest and wrap up.",
		})) as { status: string }
		expect(steerResult.status).toBe("injected")

		await waitForSessionUpdate(
			fixture,
			sessionId,
			(u) =>
				u.sessionUpdate === "user_message_chunk" &&
				u.content.type === "text" &&
				u.content.text === "Actually, skip the rest and wrap up.",
		)

		const result = await Promise.race([
			promptPromise,
			delay(PROMPT_TIMEOUT_MS).then(() => ({ stopReason: "TIMEOUT" as const })),
		])
		expect(result.stopReason, "turn stop reason").toBe("end_turn")
		expect(userMessageTexts(fixture, sessionId)).toContain("Actually, skip the rest and wrap up.")
		// The steer reached the model: the continuation request(s) after the
		// tool result include it in the transcript the fake backend saw.
		expect(fixture.fake.requests.length, "continuation request after injection").toBeGreaterThanOrEqual(2)
	})
})

describe("ACP integration — steering releases a foreground subagent wait", () => {
	let fixture: AcpFixture
	const childTask = "CHILD-TASK-HELD-UNTIL-AFTER-THE-STEER"
	const steer = "Answer this message before the subagent finishes."
	let releaseChild: (() => void) | undefined

	beforeEach(async () => {
		const childHold = new Promise<void>((resolve) => {
			releaseChild = resolve
		})
		fixture = await startAcpFixture({
			artifactName: "steering-releases-subagent-wait",
			responses: [
				{
					toolCalls: [
						{
							function: {
								name: "Agent",
								arguments: JSON.stringify({
									prompt: childTask,
									description: "Held child",
									subagent_type: "general-purpose",
									run_in_background: false,
								}),
							},
						},
					],
				},
				{ forSubagent: true, holdUntil: childHold, stream: ["Child finished only after release."] },
				{ stream: ["The queued steer was handled while the child was still running."] },
			],
		})
	}, STARTUP_TIMEOUT_MS)

	afterEach(async () => {
		releaseChild?.()
		await fixture.stop()
	})

	it("injects the steer before the held child completes", async () => {
		const sessionId = await newSession(fixture, fixture.workDir)
		const promptPromise = fixture.conn.request("session/prompt", {
			sessionId,
			prompt: [{ type: "text", text: "Delegate the held task and wait for it." }],
		})

		// One fake child request is now parked on holdUntil: the parent is
		// blocked in Agent, not in a streaming model response.
		await waitFor(
			() => fixture.fake.requests,
			(requests) => requests.some((request) => JSON.stringify(request.body ?? {}).includes(childTask)),
		)
		const steerResult = (await fixture.conn.request(STEER_METHOD, { sessionId, prompt: steer })) as { status: string }
		expect(steerResult.status).toBe("injected")

		await waitForSessionUpdate(
			fixture,
			sessionId,
			(u) => u.sessionUpdate === "user_message_chunk" && u.content.type === "text" && u.content.text === steer,
		)
		const result = await promptPromise
		expect(result.stopReason).toBe("end_turn")

		const continuation = fixture.fake.requests.find((request) => JSON.stringify(request.body ?? {}).includes(steer))
		expect(continuation, "steer reached a parent model request").toBeDefined()
		expect(JSON.stringify(continuation?.body)).toContain("Wait released for queued user input")
		expect(
			fixture.fake.requests.filter(
				(request) => request.body && JSON.stringify(request.body).includes("Child finished only after release"),
			),
			"the child was never released, so its completion cannot have unblocked the parent",
		).toHaveLength(0)
	})
})

describe("ACP integration — yielded foreground completion policies", () => {
	let fixture!: AcpFixture
	let releaseChild: (() => void) | undefined
	const childTask = "CHILD-TASK-ACP-COMPLETION-CAPABILITY"
	const childResult = "CHILD-RESULT-AFTER-STEER"
	const steeredResponse = "The steer was handled before child completion."
	const guardResponse = "The parent is trying to finish without joining the child."
	const finalResponse = "The parent received the foreground child result."

	function foregroundChildResponses(childHold: Promise<void>, task = childTask) {
		return [
			{
				toolCalls: [
					{
						function: {
							name: "Agent",
							arguments: JSON.stringify({
								prompt: task,
								description: "Held foreground child",
								subagent_type: "general-purpose",
								run_in_background: false,
							}),
						},
					},
				],
			},
			{ forSubagent: true as const, holdUntil: childHold, stream: [childResult] },
		]
	}

	async function expectInPromptCompletion(
		fixture: AcpFixture,
		sessionId: string,
		promptPromise: Awaited<ReturnType<typeof startYieldedPrompt>>["promptPromise"],
		timeoutMs = PROMPT_TIMEOUT_MS,
	) {
		releaseChild?.()
		await waitFor(
			() => modelBodies(fixture),
			(bodies) => bodies.some((body) => body.includes(childResult)),
			timeoutMs,
		)
		await waitForSessionUpdate(
			fixture,
			sessionId,
			(update) =>
				update.sessionUpdate === "agent_message_chunk" &&
				update.content.type === "text" &&
				update.content.text.includes(finalResponse),
			timeoutMs,
		)
		expect((await promptPromise).stopReason).toBe("end_turn")
		expect(
			fixture.client.extNotifications.filter((notification) => notification.method.includes("background_run_")),
		).toEqual([])
	}

	afterEach(async () => {
		releaseChild?.()
		await fixture?.stop()
	})

	it.each([true, false])(
		"delivers after yielding when backgroundRuns=%s",
		async (backgroundRuns) => {
			const childHold = new Promise<void>((resolve) => {
				releaseChild = resolve
			})
			fixture = await startAcpFixture({
				artifactName: `steering-foreground-completion-${backgroundRuns}`,
				clientMeta: { "kimchi.dev": { backgroundRuns } },
				responses: [
					{
						toolCalls: [
							{
								function: {
									name: "Agent",
									arguments: JSON.stringify({
										prompt: childTask,
										description: "Held foreground child",
										subagent_type: "general-purpose",
										run_in_background: false,
									}),
								},
							},
						],
					},
					{ forSubagent: true, holdUntil: childHold, stream: [childResult] },
					{ stream: [steeredResponse] },
					// A non-opted client gets one guard-driven continuation before the
					// child completes. Reserve the final response for a provider request
					// that actually includes the child result, not merely another guard.
					{
						match: backgroundRuns
							? undefined
							: (request) => JSON.stringify(request.body ?? {}).includes("Foreground subagent(s)"),
						stream: [backgroundRuns ? finalResponse : guardResponse],
					},
					{ match: (request) => JSON.stringify(request.body ?? {}).includes(childResult), stream: [finalResponse] },
				],
			})
			const sessionId = await newSession(fixture, fixture.workDir)
			const promptPromise = fixture.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "Run the foreground child and report its result." }],
			})
			const requestLog = fixture.fake.requests
			await waitFor(
				() => requestLog,
				(requests) => requests.some((request) => JSON.stringify(request.body ?? {}).includes(childTask)),
			)

			const steer = "Handle this message while the foreground child runs."
			const steerResult = (await fixture.conn.request(STEER_METHOD, { sessionId, prompt: steer })) as { status: string }
			expect(steerResult.status).toBe("injected")
			await waitForSessionUpdate(fixture, sessionId, (u) => u.sessionUpdate === "user_message_chunk")
			await waitForSessionUpdate(
				fixture,
				sessionId,
				(u) =>
					u.sessionUpdate === "agent_message_chunk" &&
					u.content.type === "text" &&
					u.content.text.includes(steeredResponse),
			)

			if (backgroundRuns) {
				// The original client prompt completes without waiting for the held
				// child; a later agent-initiated run owns result delivery.
				const originalPrompt = await promptPromise
				expect(originalPrompt.stopReason).toBe("end_turn")
			} else {
				// The model ignores the join instruction and never calls the tool.
				// The harness must keep this request alive regardless.
				await waitFor(
					() => requestLog,
					(requests) =>
						requests.some((request) => {
							const body = JSON.stringify(request.body ?? {})
							return body.includes("Wait released for queued user input") && body.includes("Foreground subagent(s)")
						}),
				)
				await waitForSessionUpdate(
					fixture,
					sessionId,
					(u) =>
						u.sessionUpdate === "agent_message_chunk" &&
						u.content.type === "text" &&
						u.content.text.includes(guardResponse),
				)
				let settled = false
				void promptPromise.finally(() => {
					settled = true
				})
				await delay(250)
				expect(settled, "prompt may not resolve while its foreground child is held").toBe(false)
				const joinsBeforeRelease = fixture.fake.requests.flatMap((request) => {
					const body = request.body as
						| { messages?: Array<{ tool_calls?: Array<{ function?: { name?: string } }> }> }
						| undefined
					return (body?.messages ?? []).flatMap((message) =>
						(message.tool_calls ?? []).filter((call) => call.function?.name === "get_subagent_result"),
					)
				})
				expect(joinsBeforeRelease, "the parent must not have cooperated by calling the join tool").toEqual([])
			}

			const requestsBeforeRelease = fixture.fake.requests.length
			releaseChild?.()
			await waitFor(
				() => requestLog,
				(requests) => requests.some((request) => JSON.stringify(request.body ?? {}).includes(childResult)),
				PROMPT_TIMEOUT_MS,
			)
			await waitForSessionUpdate(
				fixture,
				sessionId,
				(u) =>
					u.sessionUpdate === "agent_message_chunk" &&
					u.content.type === "text" &&
					u.content.text.includes(finalResponse),
				PROMPT_TIMEOUT_MS,
			)
			const result = await promptPromise
			expect(result.stopReason).toBe("end_turn")
			expect(fixture.fake.requests.length).toBeGreaterThan(requestsBeforeRelease)
			expect(
				fixture.fake.requests.some((request) => JSON.stringify(request.body ?? {}).includes(childResult)),
				"the actual child result reaches the parent after release",
			).toBe(true)

			if (backgroundRuns) {
				// Settlement flushes usage and artifacts after the final streamed
				// output, then emits the run boundary. Wait before taking a snapshot.
				await waitForExtNotification(fixture, "_kimchi.dev/background_run_end")
			}
			const boundaries = fixture.client.extNotifications.filter(
				(notification) =>
					notification.method === "_kimchi.dev/background_run_start" ||
					notification.method === "_kimchi.dev/background_run_end",
			)
			if (backgroundRuns) {
				expect(boundaries.map((notification) => notification.method)).toEqual([
					"_kimchi.dev/background_run_start",
					"_kimchi.dev/background_run_end",
				])
			} else {
				expect(boundaries).toEqual([])
			}
		},
		STARTUP_TIMEOUT_MS + PROMPT_TIMEOUT_MS,
	)

	it(
		"does not duplicate a result during a manual non-opted foreground join",
		async () => {
			const childHold = new Promise<void>((resolve) => {
				releaseChild = resolve
			})
			const steer = "Handle this message, then join the foreground child explicitly."
			let joinAgentId: string | undefined
			fixture = await startAcpFixture({
				artifactName: "steering-foreground-manual-join",
				clientMeta: { "kimchi.dev": { backgroundRuns: false } },
				responses: [
					...foregroundChildResponses(childHold),
					{ match: (request) => bodyText(request).includes(steer), stream: [steeredResponse] },
					{
						match: (request) => {
							const body = bodyText(request)
							if (body.includes(childResult) || !body.includes("Foreground subagent(s)")) return false
							joinAgentId = body.match(/Foreground subagent\(s\) ([0-9a-f-]+)/)?.[1]
							return joinAgentId !== undefined
						},
						toolCalls: [
							{
								function: {
									name: "get_subagent_result",
									get arguments() {
										if (!joinAgentId) throw new Error("foreground join agent ID was not captured")
										return JSON.stringify({ agent_id: joinAgentId, wait: true })
									},
								},
							},
						],
					},
					{ match: (request) => bodyText(request).includes(childResult), stream: [finalResponse] },
				],
			})
			const { sessionId, promptPromise } = await startYieldedPrompt(fixture, childTask, steer)
			await waitForSessionUpdate(
				fixture,
				sessionId,
				(update) =>
					update.sessionUpdate === "agent_message_chunk" &&
					update.content.type === "text" &&
					update.content.text.includes(steeredResponse),
			)
			// The model has accepted the guard and issued the explicit blocking join.
			// Release the child while that join owns the tool result.
			await waitForSessionUpdate(fixture, sessionId, (update) => {
				if (
					(update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") ||
					update.title !== "get_subagent_result" ||
					update.status !== "in_progress"
				) {
					return false
				}
				const input = update.rawInput as { agent_id?: string; wait?: boolean } | undefined
				return input?.agent_id === joinAgentId && input?.wait === true
			})
			releaseChild?.()
			await waitForSessionUpdate(
				fixture,
				sessionId,
				(update) =>
					update.sessionUpdate === "agent_message_chunk" &&
					update.content.type === "text" &&
					update.content.text.includes(finalResponse),
			)
			expect((await promptPromise).stopReason).toBe("end_turn")
			const resultBody = modelBodies(fixture).find((body) => body.includes(childResult))
			expect(resultBody).toBeDefined()
			expect(resultBody, "the explicit tool result is sufficient; do not add an automatic notification").not.toContain(
				"<task-notification>",
			)
			expect(
				fixture.client.extNotifications.filter((notification) => notification.method.includes("background_run_")),
			).toEqual([])
		},
		STARTUP_TIMEOUT_MS + PROMPT_TIMEOUT_MS,
	)

	it(
		"drains a non-opted model chain after one join reminder",
		async () => {
			const childHold = new Promise<void>((resolve) => {
				releaseChild = resolve
			})
			const steer = "Handle this message while the foreground child runs."
			fixture = await startAcpFixture({
				artifactName: "steering-foreground-completion-drained-chain",
				clientMeta: { "kimchi.dev": { backgroundRuns: false } },
				responses: [
					...foregroundChildResponses(childHold),
					{ stream: [steeredResponse] },
					{
						match: (request) => bodyText(request).includes("Foreground subagent(s)"),
						stream: [guardResponse],
					},
					// This unrelated no-tool-turn reminder may add one legitimate
					// continuation. Script it so the chain drains without fallback replies.
					{
						match: (request) => bodyText(request).includes("Exploration guard: 3 consecutive turns"),
						stream: ["The independent exploration reminder was handled."],
					},
					{ match: (request) => bodyText(request).includes(childResult), stream: [finalResponse] },
				],
			})
			const { sessionId, promptPromise } = await startYieldedPrompt(fixture, childTask, steer)
			await waitFor(
				() => modelBodies(fixture),
				(bodies) => bodies.some((body) => body.includes(steer) && body.includes("Foreground subagent(s)")),
			)
			await waitForSessionUpdate(
				fixture,
				sessionId,
				(update) =>
					update.sessionUpdate === "agent_message_chunk" &&
					update.content.type === "text" &&
					update.content.text.includes(guardResponse),
			)
			let settled = false
			void promptPromise.then(
				() => {
					settled = true
				},
				() => {
					settled = true
				},
			)
			// The guard response must not create another foreground reminder.
			// The independent exploration response is also allowed to settle.
			await waitForSessionUpdate(
				fixture,
				sessionId,
				(update) =>
					update.sessionUpdate === "agent_message_chunk" &&
					update.content.type === "text" &&
					update.content.text.includes("The independent exploration reminder was handled."),
			)
			await delay(250)
			expect(settled).toBe(false)
			const latestGuardBody = modelBodies(fixture)
				.filter((body) => body.includes("Foreground subagent(s)"))
				.at(-1)
			expect(latestGuardBody?.match(/Foreground subagent\(s\)/g)).toHaveLength(1)
			await expectInPromptCompletion(fixture, sessionId, promptPromise)
			expect(modelBodies(fixture).filter((body) => body.includes('"fake response"'))).toEqual([])
		},
		STARTUP_TIMEOUT_MS + PROMPT_TIMEOUT_MS,
	)

	it(
		"delivers a non-opted child result after a length-terminated turn",
		async () => {
			const childHold = new Promise<void>((resolve) => {
				releaseChild = resolve
			})
			const steer = "Handle this message even if the parent answer hits its output limit."
			fixture = await startAcpFixture({
				artifactName: "steering-foreground-completion-length-turn",
				clientMeta: { "kimchi.dev": { backgroundRuns: false } },
				responses: [
					...foregroundChildResponses(childHold),
					{
						match: (request) => bodyText(request).includes(steer),
						stream: [steeredResponse],
						finishReason: "length",
					},
					{ match: (request) => bodyText(request).includes(childResult), stream: [finalResponse] },
				],
			})
			const { sessionId, promptPromise } = await startYieldedPrompt(fixture, childTask, steer)
			await waitForSessionUpdate(
				fixture,
				sessionId,
				(update) =>
					update.sessionUpdate === "agent_message_chunk" &&
					update.content.type === "text" &&
					update.content.text.includes(steeredResponse),
			)
			let settled = false
			void promptPromise.then(
				() => {
					settled = true
				},
				() => {
					settled = true
				},
			)
			await delay(100)
			expect(settled, "the engine holds the drained prompt independently of stop reason").toBe(false)
			// The previous implementation never delivered in this state. Keep
			// the broken-path probe short while allowing ample local I/O time.
			await expectInPromptCompletion(fixture, sessionId, promptPromise, 2_500)
		},
		STARTUP_TIMEOUT_MS + PROMPT_TIMEOUT_MS,
	)

	it(
		"keeps a non-opted foreground continuation through a retried provider error",
		async () => {
			const childHold = new Promise<void>((resolve) => {
				releaseChild = resolve
			})
			const steer = "Handle this message through a transient provider retry."
			fixture = await startAcpFixture({
				artifactName: "steering-foreground-completion-provider-retry",
				clientMeta: { "kimchi.dev": { backgroundRuns: false } },
				responses: [
					...foregroundChildResponses(childHold),
					{ match: (request) => bodyText(request).includes(steer), status: 500 },
					{ match: (request) => bodyText(request).includes(steer), stream: [steeredResponse] },
					{
						match: (request) => bodyText(request).includes("Foreground subagent(s)"),
						stream: [guardResponse],
					},
					{ match: (request) => bodyText(request).includes(childResult), stream: [finalResponse] },
				],
			})
			const { sessionId, promptPromise } = await startYieldedPrompt(fixture, childTask, steer)
			const phase = await Promise.race([
				promptPromise.then((result) => ({ kind: "settled" as const, result })),
				waitFor(
					() => modelBodies(fixture),
					(bodies) => bodies.some((body) => body.includes(steer) && body.includes("Foreground subagent(s)")),
					10_000,
				).then(() => ({ kind: "guard" as const })),
			])
			expect(phase, "one retryable error must not return end_turn and retire the child").toMatchObject({
				kind: "guard",
			})
			await expectInPromptCompletion(fixture, sessionId, promptPromise)
		},
		STARTUP_TIMEOUT_MS + PROMPT_TIMEOUT_MS,
	)

	it(
		"retires a cancelled foreground continuation before an unrelated prompt",
		async () => {
			const cancelledChildTask = "CHILD-TASK-CANCELLED-PARENT-PROMPT"
			const unrelatedPrompt = "Answer with UNRELATED-PARENT-RESPONSE only."
			const childHold = new Promise<void>((resolve) => {
				releaseChild = resolve
			})
			fixture = await startAcpFixture({
				artifactName: "steering-cancelled-foreground-completion",
				clientMeta: { "kimchi.dev": { backgroundRuns: false } },
				responses: [
					{
						toolCalls: [
							{
								function: {
									name: "Agent",
									arguments: JSON.stringify({
										prompt: cancelledChildTask,
										description: "Child retained after parent cancellation",
										subagent_type: "general-purpose",
										run_in_background: false,
									}),
								},
							},
						],
					},
					{ forSubagent: true, holdUntil: childHold, stream: [childResult] },
					{ stream: [steeredResponse] },
					{
						match: (request) => JSON.stringify(request.body ?? {}).includes("Foreground subagent(s)"),
						stream: [guardResponse],
					},
					{
						match: (request) => JSON.stringify(request.body ?? {}).includes(unrelatedPrompt),
						stream: ["Unrelated response complete."],
					},
				],
			})
			const sessionId = await newSession(fixture, fixture.workDir)
			const originalPrompt = fixture.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: "Run a foreground child, then cancel this parent prompt." }],
			})
			const requestLog = fixture.fake.requests
			const providerRequests = () => requestLog.filter((request) => request.url.endsWith("/chat/completions"))
			await waitFor(
				() => requestLog,
				(requests) => requests.some((request) => JSON.stringify(request.body ?? {}).includes(cancelledChildTask)),
			)
			const steerResult = (await fixture.conn.request(STEER_METHOD, {
				sessionId,
				prompt: "Handle this steer before I cancel the prompt.",
			})) as { status: string }
			expect(steerResult.status).toBe("injected")

			await waitFor(
				() => requestLog,
				(requests) =>
					requests.some((request) => {
						const body = JSON.stringify(request.body ?? {})
						return body.includes("Wait released for queued user input") && body.includes("Foreground subagent(s)")
					}),
			)
			await waitForSessionUpdate(
				fixture,
				sessionId,
				(update) =>
					update.sessionUpdate === "agent_message_chunk" &&
					update.content.type === "text" &&
					update.content.text.includes(guardResponse),
			)
			let originalSettled = false
			void originalPrompt.finally(() => {
				originalSettled = true
			})
			await delay(250)
			expect(originalSettled, "the join guard is holding the first prompt before cancellation").toBe(false)

			await fixture.conn.notify("session/cancel", { sessionId })
			expect((await originalPrompt).stopReason).toBe("cancelled")

			const requestCountBeforeRelease = providerRequests().length
			releaseChild?.()
			await delay(250)
			const postCancellationRequests = providerRequests()
				.slice(requestCountBeforeRelease)
				.map((request) => {
					const body = JSON.stringify(request.body ?? {})
					return {
						childTask: body.includes(cancelledChildTask),
						joinGuard: body.includes("Foreground subagent(s)"),
						childResult: body.includes(childResult),
						finalPart: body.slice(-500),
					}
				})
			expect(postCancellationRequests, "cancellation itself must not start a result continuation").toEqual([])

			const requestCountBeforeNextPrompt = providerRequests().length
			const nextPrompt = await fixture.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: unrelatedPrompt }],
			})
			expect(nextPrompt.stopReason).toBe("end_turn")
			const nextPromptRequests = providerRequests().slice(requestCountBeforeNextPrompt)
			expect(nextPromptRequests, "no extra guard or cancelled-result continuation").toHaveLength(1)
			expect(JSON.stringify(nextPromptRequests[0]?.body ?? {})).toContain(unrelatedPrompt)
			expect(JSON.stringify(nextPromptRequests[0]?.body ?? {})).not.toContain(childResult)
			expect(
				fixture.client.extNotifications.filter(
					(notification) =>
						notification.method === "_kimchi.dev/background_run_start" ||
						notification.method === "_kimchi.dev/background_run_end",
				),
			).toEqual([])
		},
		STARTUP_TIMEOUT_MS + PROMPT_TIMEOUT_MS,
	)
})

describe("ACP integration — /skill: steer echo", () => {
	let fixture: AcpFixture

	beforeEach(async () => {
		fixture = await startAcpFixture({
			artifactName: "steering-skill-echo",
			pretrustWorkDir: true,
			responses: [
				{
					stream: ["Working ", "on ", "it. "],
					delayMs: 150,
					toolCalls: [{ function: { name: "bash", arguments: JSON.stringify({ command: "echo hi" }) } }],
				},
				{ stream: ["Done."] },
			],
		})
	}, STARTUP_TIMEOUT_MS)

	afterEach(async () => {
		await fixture.stop()
	})

	it("echoes the client's original text while the model sees the expanded skill", async () => {
		const projectSkills = join(fixture.workDir, ".kimchi", "skills")
		mkdirSync(projectSkills, { recursive: true })
		writeFileSync(
			join(projectSkills, "e2e-steer-skill.md"),
			"---\nname: e2e-steer-skill\ndescription: E2E steer skill\n---\nSkill body marker.\n",
		)

		const sessionId = await newSession(fixture, fixture.workDir)
		const promptPromise = fixture.conn.request("session/prompt", {
			sessionId,
			prompt: [{ type: "text", text: "run echo" }],
		})
		await waitForSessionUpdate(fixture, sessionId, (u) => u.sessionUpdate === "agent_message_chunk")

		const steerResult = (await fixture.conn.request(STEER_METHOD, {
			sessionId,
			prompt: "/skill:e2e-steer-skill wrap up now",
		})) as { status: string }
		expect(steerResult.status).toBe("injected")

		// Pending-steer acknowledgement matches the submitted text exactly, so
		// the server must echo the ORIGINAL submission, not the expanded skill
		// prompt that pi-mono would otherwise queue and echo back.
		await waitForSessionUpdate(
			fixture,
			sessionId,
			(u) =>
				u.sessionUpdate === "user_message_chunk" &&
				u.content.type === "text" &&
				u.content.text === "/skill:e2e-steer-skill wrap up now",
		)

		const result = await Promise.race([
			promptPromise,
			delay(PROMPT_TIMEOUT_MS).then(() => ({ stopReason: "TIMEOUT" as const })),
		])
		expect(result.stopReason, "turn stop reason").toBe("end_turn")

		// The model side of the turn, though, must carry the expanded skill
		// content — the steer informed the agent, not just the transcript.
		// Scan every request rather than just the last: pipelined requests
		// can out-of-order which one is at(-1) at assertion time.
		const transcripts = fixture.fake.requests.map((r) =>
			JSON.stringify((r.body as { messages?: Array<{ content?: unknown }> } | undefined)?.messages ?? []),
		)
		const sawExpandedSkill = transcripts.some(
			(t) => t.includes("Skill body marker.") && t.includes("Invoking skill: e2e-steer-skill"),
		)
		expect(sawExpandedSkill, "model transcript must contain the expanded skill content").toBe(true)
		const sawBaseDirectory = transcripts.some(
			(t) =>
				t.includes(`Skill directory: ${projectSkills}`) && t.includes(`References are relative to ${projectSkills}.`),
		)
		expect(sawBaseDirectory, "model transcript must contain the loose skill's base directory").toBe(true)

		// The echoed user message must be the original text only — no expanded
		// skill block leaking into the client transcript.
		expect(userMessageTexts(fixture, sessionId).some((t) => t.includes("Skill body marker."))).toBe(false)
	})
})

describe("ACP integration — cancel drops queued steers", () => {
	let fixture: AcpFixture

	beforeEach(async () => {
		// Single slow response with NO tool call: no turn boundary, so the
		// steer stays queued when cancel arrives and must be reported as
		// dropped rather than echoed as a user message.
		fixture = await startAcpFixture({
			artifactName: "steering-cancel-drop",
			responses: [{ stream: ["Slow ", "stream ", "in ", "progress. "], delayMs: 500 }],
		})
	}, STARTUP_TIMEOUT_MS)

	afterEach(async () => {
		await fixture.stop()
	})

	it("notifies queue_dropped and emits no phantom user message chunks", async () => {
		const sessionId = await newSession(fixture, fixture.workDir)
		const promptPromise = fixture.conn.request("session/prompt", {
			sessionId,
			prompt: [{ type: "text", text: "go" }],
		})

		await waitForSessionUpdate(fixture, sessionId, (u) => u.sessionUpdate === "agent_message_chunk")

		await fixture.conn.request(STEER_METHOD, { sessionId, prompt: "never injected" })
		// Give the queue_update a beat to be processed server-side.
		await delay(100)

		await fixture.conn.notify("session/cancel", { sessionId })

		const result = await Promise.race([
			promptPromise,
			delay(PROMPT_TIMEOUT_MS).then(() => ({ stopReason: "TIMEOUT" as const })),
		])
		expect(result.stopReason, "stop reason after cancel").toBe("cancelled")

		const dropped = await waitForExtNotification(fixture, DROPPED_NOTIFICATION)
		expect(dropped.params).toMatchObject({
			sessionId,
			reason: "cancelled",
			steering: ["never injected"],
		})

		// The dropped steer must never have surfaced as a user message.
		expect(userMessageTexts(fixture, sessionId)).not.toContain("never injected")
	})
})
