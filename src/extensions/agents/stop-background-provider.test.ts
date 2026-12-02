// The agents provider behind "Stop all": real agents extension, real AgentManager and
// real background-work registry. Only the runners are mocked, so a test controls when
// a stopped run settles.
import { afterEach, expect, it, vi } from "vitest"

const { captured } = vi.hoisted(() => ({ captured: [] as unknown[] }))

vi.mock("./manager/agent-runner.js", async (importOriginal) => ({
	...(await importOriginal<object>()),
	runAgent: vi.fn(),
	resumeAgent: vi.fn(),
}))
vi.mock("./manager/remote-agent-runner.js", () => ({
	runRemoteAgent: vi.fn(),
	continueRemoteAgent: vi.fn(),
	attachRemoteAgent: vi.fn(),
	isRemoteSessionConnected: vi.fn(),
}))
vi.mock("./manager/agent-manager.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./manager/agent-manager.js")>()
	class CapturingAgentManager extends actual.AgentManager {
		constructor(...args: ConstructorParameters<typeof actual.AgentManager>) {
			super(...args)
			captured.push(this)
		}
	}
	return { ...actual, AgentManager: CapturingAgentManager }
})
vi.mock("./telemetry/index.js", async (importOriginal) => ({
	...(await importOriginal<object>()),
	trackSubagentSpawned: vi.fn().mockResolvedValue(undefined),
	trackRemoteExecution: vi.fn(),
}))

import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { listBackgroundWork, stopBackgroundWork } from "../../shared/background-work.js"
import { createContext, createToolContext, sendTerminalInput } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { createStopBackgroundPrompt, formatStopNotice, STOP_ALL, STOPPING_NOTICE } from "../stop-background/prompt.js"
import agentsExtension, { messageSubagent } from "./index.js"
import type { AgentManager } from "./manager/agent-manager.js"
import { resumeAgent, runAgent } from "./manager/agent-runner.js"

const SESSION = "stop-background-provider"
const PLAIN_ESC = { editorWasEmpty: true }
const releases: Array<() => void> = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
	vi.useRealTimers()
	for (const release of releases.splice(0)) release()
	for (const cleanup of cleanups.splice(0)) await cleanup()
	vi.clearAllMocks()
	captured.length = 0
})

// Each run ignores its abort signal until the test releases it.
function wedgeRuns(): void {
	vi.mocked(runAgent).mockImplementation(async () => {
		await new Promise<void>((resolve) => releases.push(resolve))
		return {
			responseText: "late",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: true,
			steered: false,
		}
	})
}

async function setup(options: { select?: () => Promise<string | undefined> } = {}) {
	const harness = createExtensionApi()
	const ctx = createContext({
		sessionManager: { getSessionId: () => SESSION },
		isIdle: vi.fn(() => true),
		ui: { select: vi.fn(options.select ?? (async () => undefined)) },
	})
	agentsExtension(harness.api)
	const manager = captured.at(-1) as AgentManager
	await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
	cleanups.push(async () => {
		manager.abortAll()
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx)
	})
	const spawn = (description: string) =>
		manager.spawn(harness.api, ctx, "Explore", description, { description, isBackground: true })
	return { ctx, harness, manager, spawn }
}

async function isPending(promise: Promise<unknown>): Promise<boolean> {
	let settled = false
	void promise.then(
		() => {
			settled = true
		},
		() => {
			settled = true
		},
	)
	for (let i = 0; i < 20; i++) await Promise.resolve()
	return !settled
}

it("reports an agent as stopped only after its run settles", async () => {
	wedgeRuns()
	const { manager, spawn } = await setup()
	const id = spawn("wedged agent")
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
	const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout")
	const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout")

	const stop = stopBackgroundWork(SESSION, listBackgroundWork(SESSION))
	expect(await isPending(stop)).toBe(true)
	expect(manager.getRecord(id)?.promise).toBeDefined()

	releases.splice(0).forEach((release) => {
		release()
	})
	const result = await stop
	expect(result.stopped.agent).toBe(1)
	expect(result.stillStopping.agent).toBe(0)
	expect(manager.getRecord(id)?.promise).toBeUndefined()
	// The 5 s bound must not outlive the stop.
	const boundTimers = setTimeoutSpy.mock.calls.flatMap(([, delay], index) =>
		delay === 5_000 ? [setTimeoutSpy.mock.results[index]?.value] : [],
	)
	expect(boundTimers).toHaveLength(1)
	expect(clearTimeoutSpy).toHaveBeenCalledWith(boundTimers[0])
})

it("reports an agent that does not settle within 5 s as still stopping", async () => {
	wedgeRuns()
	const { spawn } = await setup()
	spawn("wedged agent")
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

	const stop = stopBackgroundWork(SESSION, listBackgroundWork(SESSION))
	await vi.advanceTimersByTimeAsync(4_999)
	expect(await isPending(stop)).toBe(true)
	await vi.advanceTimersByTimeAsync(1)
	const result = await stop
	expect(result.stillStopping.agent).toBe(1)
	expect(result.stopped.agent).toBe(0)
	expect(formatStopNotice(result)).toEqual({ message: "1 agent is still stopping.", severity: "warning" })
})

it("waits for several agents concurrently", async () => {
	wedgeRuns()
	const { spawn } = await setup()
	spawn("first wedged agent")
	spawn("second wedged agent")
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

	const stop = stopBackgroundWork(SESSION, listBackgroundWork(SESSION))
	await vi.advanceTimersByTimeAsync(5_000)
	const result = await stop
	expect(result.stillStopping.agent).toBe(2)
	expect(formatStopNotice(result).message).toBe("2 agents are still stopping.")
})

it("stops a queued agent without waiting", async () => {
	wedgeRuns()
	const { manager, spawn } = await setup()
	manager.setMaxConcurrent(1)
	spawn("running agent")
	const queuedId = spawn("queued agent")
	expect(manager.getRecord(queuedId)?.status).toBe("queued")
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

	const queuedItem = listBackgroundWork(SESSION).filter((item) => item.label === "queued agent")
	const result = await stopBackgroundWork(SESSION, queuedItem)
	expect(result.stopped.agent).toBe(1)
	expect(result.stillStopping.agent).toBe(0)
	expect(manager.getRecord(queuedId)?.status).toBe("stopped")
})

it("Stop all in the dialog reports the agent as stopped only after its run settles", async () => {
	wedgeRuns()
	const { ctx, manager, spawn } = await setup({ select: async () => STOP_ALL })
	const id = spawn("wedged agent")
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

	const prompt = createStopBackgroundPrompt(
		() => ctx,
		() => false,
	)
	cleanups.push(async () => prompt.dispose())
	prompt.onEscape(PLAIN_ESC)
	await vi.advanceTimersByTimeAsync(1_000)
	expect(ctx.ui.select).toHaveBeenCalledTimes(1)
	expect(manager.getRecord(id)?.status).toBe("stopped")
	// The run still ends, so the user hears only that the stop is in progress.
	expect(vi.mocked(ctx.ui.notify).mock.calls).toEqual([[STOPPING_NOTICE, "info"]])

	releases.splice(0).forEach((release) => {
		release()
	})
	await vi.advanceTimersByTimeAsync(0)
	expect(vi.mocked(ctx.ui.notify).mock.calls).toEqual([
		[STOPPING_NOTICE, "info"],
		["Stopped 1 agent", "info"],
	])
	expect(manager.getRecord(id)?.promise).toBeUndefined()
})

it("shows no result notice after dispose during the wait", async () => {
	wedgeRuns()
	const { ctx, spawn } = await setup({ select: async () => STOP_ALL })
	spawn("wedged agent")
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

	const prompt = createStopBackgroundPrompt(
		() => ctx,
		() => false,
	)
	prompt.onEscape(PLAIN_ESC)
	await vi.advanceTimersByTimeAsync(1_000)
	expect(ctx.ui.select).toHaveBeenCalledTimes(1)
	prompt.dispose()
	await vi.advanceTimersByTimeAsync(5_000)
	// Only the in-progress notice from before the dispose.
	expect(vi.mocked(ctx.ui.notify).mock.calls).toEqual([[STOPPING_NOTICE, "info"]])
})

it("abort wrapper's stopped waits for an active resume", async () => {
	const session = {
		sessionId: "child-session",
		sessionManager: { getHeader: () => undefined },
		dispose: vi.fn(),
	} as unknown as AgentSession
	vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
		opts.onSessionCreated?.(session)
		return { responseText: "first run", session, aborted: false, steered: false }
	})
	let releaseResume!: () => void
	vi.mocked(resumeAgent).mockImplementation(async () => {
		// The resumed run ignores its abort signal until the test releases it.
		await new Promise<void>((resolve) => {
			releaseResume = resolve
			releases.push(resolve)
		})
		return { responseText: "resumed", session, aborted: true, steered: false }
	})
	const { ctx, harness, manager } = await setup()
	const record = await manager.spawnAndWait(harness.api, ctx, "Explore", "work", {
		description: "resumable agent",
	})
	const created = vi
		.mocked(harness.api.events.emit)
		.mock.calls.find(([name]) => name === "subagents:session_created")?.[1] as
		| { abort: () => { accepted: boolean; stopped: Promise<void> } }
		| undefined
	if (!created) throw new Error("no session_created event")

	const resume = manager.resume(record.id, "continue")
	await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalledTimes(1))
	expect(record.promise).toBeUndefined()

	const { accepted, stopped } = created.abort()
	expect(accepted).toBe(true)
	expect(await isPending(stopped)).toBe(true)

	releaseResume()
	await stopped
	await resume
	expect(record.status).toBe("stopped")
})

// ---- A user stop belongs to one attempt (F1, F2) ----

const childSession = () =>
	({
		sessionId: "child-session",
		dispose: vi.fn(),
		sessionManager: { getHeader: () => undefined },
	}) as unknown as AgentSession

function untilAborted(signal: AbortSignal | undefined): Promise<void> {
	return new Promise<void>((resolve) => {
		if (signal?.aborted) resolve()
		signal?.addEventListener("abort", () => resolve(), { once: true })
	})
}

// The first run creates the session and ends only when it is aborted.
function runUntilAborted(session: AgentSession): void {
	vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
		options.onSessionCreated?.(session)
		await untilAborted(options.signal)
		return { responseText: "partial", session, aborted: true, steered: false }
	})
}

function resumeUntilAborted(session: AgentSession, onStart?: (signal: AbortSignal | undefined) => void): void {
	vi.mocked(resumeAgent).mockImplementationOnce(async (_session, _prompt, options) => {
		onStart?.(options?.signal)
		await untilAborted(options?.signal)
		return { responseText: "aborted", session, aborted: true, steered: false }
	})
}

function resumeWith(session: AgentSession, responseText: string): void {
	vi.mocked(resumeAgent).mockResolvedValueOnce({ responseText, session, aborted: false, steered: false })
}

type Harness = Awaited<ReturnType<typeof setup>>["harness"]

function notifications(harness: Harness) {
	return vi.mocked(harness.sendMessage).mock.calls.filter(([message]) => message.customType === "subagent-notification")
}

async function nextNotification(harness: Harness, count: number) {
	await vi.waitFor(() => expect(notifications(harness)).toHaveLength(count))
	return notifications(harness)[count - 1]
}

async function resumeDirectly(harness: Harness, id: string) {
	const tool = harness.getRegisteredTool("resume_subagent")
	return tool.execute(
		"call-resume",
		{ agent_id: id, prompt: "continue please", max_turns: 3, max_duration: 60 },
		undefined,
		undefined,
		createToolContext(),
	)
}

async function stopAgentAndAwaitNotice(harness: Harness, manager: AgentManager, id: string, count: number) {
	await vi.waitFor(() => expect(manager.getRecord(id)?.status).toBe("running"))
	const result = await stopBackgroundWork(SESSION, listBackgroundWork(SESSION))
	expect(result.stopped.agent).toBe(1)
	return nextNotification(harness, count)
}

it("the stopped attempt's own completion does not wake the model", async () => {
	runUntilAborted(childSession())
	const { harness, manager, spawn } = await setup()
	const id = spawn("Index repo")

	const [, options] = await stopAgentAndAwaitNotice(harness, manager, id, 1)

	expect(options?.deliverAs).toBe("followUp")
	expect(options?.triggerTurn).toBe(false)
	const record = manager.getRecord(id)
	expect(record?.status).toBe("stopped")
	expect(record?.userStoppedAttemptId).toBe(record?.currentAttemptId)
})

it("a completion after a later resume wakes the model", async () => {
	const session = childSession()
	runUntilAborted(session)
	const { harness, manager, spawn } = await setup()
	const id = spawn("Index repo")
	await stopAgentAndAwaitNotice(harness, manager, id, 1)

	resumeWith(session, "resumed directly")
	const out = await resumeDirectly(harness, id)
	expect(JSON.stringify(out.content)).toContain("resumed directly")
	expect(manager.getRecord(id)?.status).toBe("completed")
	expect(manager.getRecord(id)?.currentAttemptId).toBe(1)

	resumeWith(session, "answered message")
	expect(await messageSubagent(id, "one more thing")).toContain("resumes in the background")
	const [message, options] = await nextNotification(harness, 2)

	expect(message.content).toEqual(expect.stringContaining("answered message"))
	expect(options?.deliverAs).toBe("followUp")
	expect(options?.triggerTurn).toBe(true)
	const record = manager.getRecord(id)
	expect(record?.status).toBe("completed")
	expect(record?.currentAttemptId).toBe(2)
	// The stop mark stays on the stopped attempt, so later attempts are not suppressed.
	expect(record?.userStoppedAttemptId).toBe(0)
	expect(record?.userStoppedAttemptId).not.toBe(record?.currentAttemptId)
})

it("does not stop an attempt that started after the dialog listed the agent", async () => {
	const session = childSession()
	let releaseFirstRun!: () => void
	vi.mocked(runAgent).mockImplementationOnce(async (_ctx, _type, _prompt, options) => {
		options.onSessionCreated?.(session)
		await new Promise<void>((resolve) => {
			releaseFirstRun = resolve
		})
		return { responseText: "first done", session, aborted: false, steered: false }
	})
	let resumeSignal: AbortSignal | undefined
	resumeUntilAborted(session, (signal) => {
		resumeSignal = signal
	})
	const { manager, spawn } = await setup()
	const id = spawn("Index repo")
	await vi.waitFor(() => expect(manager.getRecord(id)?.status).toBe("running"))

	// The dialog snapshots the list.
	const listed = listBackgroundWork(SESSION)
	expect(listed).toHaveLength(1)

	// While the dialog is open, the listed attempt ends and the model sends the
	// agent a message, which starts a new attempt on the same agent id.
	releaseFirstRun()
	await vi.waitFor(() => expect(manager.getRecord(id)?.status).toBe("completed"))
	expect(await messageSubagent(id, "one more thing")).toContain("resumes in the background")
	await vi.waitFor(() => expect(resumeSignal).toBeDefined())

	const result = await stopBackgroundWork(SESSION, listed)

	expect(result.stopped.agent).toBe(0)
	expect(resumeSignal?.aborted).toBe(false)
	expect(manager.getRecord(id)?.status).toBe("running")
	expect(manager.getRecord(id)?.userStoppedAttemptId).toBeUndefined()
})

it("a second Stop all after a resume suppresses only the new attempt", async () => {
	const session = childSession()
	runUntilAborted(session)
	const { harness, manager, spawn } = await setup()
	const id = spawn("Index repo")
	await stopAgentAndAwaitNotice(harness, manager, id, 1)
	const firstStopped = manager.getRecord(id)?.userStoppedAttemptId

	// Revive it and start a background attempt, then stop that one too.
	resumeWith(session, "resumed directly")
	await resumeDirectly(harness, id)
	resumeUntilAborted(session)
	await messageSubagent(id, "keep going")
	const [, secondOptions] = await stopAgentAndAwaitNotice(harness, manager, id, 2)

	const record = manager.getRecord(id)
	expect(secondOptions?.triggerTurn).toBe(false)
	expect(record?.userStoppedAttemptId).toBe(record?.currentAttemptId)
	expect(record?.userStoppedAttemptId).not.toBe(firstStopped)

	// A later attempt that nobody stopped wakes the model again.
	resumeWith(session, "resumed again")
	await resumeDirectly(harness, id)
	resumeWith(session, "final answer")
	await messageSubagent(id, "last thing")
	const [message, lastOptions] = await nextNotification(harness, 3)
	expect(message.content).toEqual(expect.stringContaining("final answer"))
	expect(lastOptions?.triggerTurn).toBe(true)
})

it("a queued agent keeps its item id when it starts", async () => {
	runUntilAborted(childSession())
	const { manager, spawn } = await setup()
	manager.setMaxConcurrent(1)
	const runningId = spawn("running agent")
	const queuedId = spawn("queued agent")
	expect(manager.getRecord(queuedId)?.status).toBe("queued")

	const listed = listBackgroundWork(SESSION)
	expect(listed).toHaveLength(2)
	const queuedItem = listed.filter((item) => item.label === "queued agent")
	expect(queuedItem).toHaveLength(1)

	manager.abort(runningId)
	await vi.waitFor(() => expect(manager.getRecord(queuedId)?.status).toBe("running"))

	const result = await stopBackgroundWork(SESSION, queuedItem)
	expect(result.stopped.agent).toBe(1)
	expect(manager.getRecord(queuedId)?.status).toBe("stopped")
})

it("a group notice wakes the model unless every member's current attempt was user-stopped", async () => {
	// Each run ends on abort, or with a result when the test releases it.
	const finishes = new Map<string, () => void>()
	vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
		const session = childSession()
		options.onSessionCreated?.(session)
		const finished = await Promise.race([
			untilAborted(options.signal).then(() => false),
			new Promise<boolean>((resolve) => finishes.set(_prompt, () => resolve(true))),
		])
		return { responseText: finished ? "done" : "partial", session, aborted: !finished, steered: false }
	})
	const { harness, manager } = await setup()
	const agentTool = harness.getRegisteredTool("Agent")
	const toolCtx = createToolContext({ sessionManager: { getSessionId: () => SESSION } })
	const spawnGroup = async (prefix: string) => {
		for (const name of ["a", "b"]) {
			await agentTool.execute(
				`call-${prefix}-${name}`,
				{
					prompt: `${prefix}-${name}`,
					description: `${prefix} ${name}`,
					subagent_type: "Explore",
					run_in_background: true,
				},
				undefined,
				undefined,
				toolCtx,
			)
		}
		const ids = manager
			.listAgents()
			.filter((r) => r.description.startsWith(prefix))
			.map((r) => r.id)
		expect(ids).toHaveLength(2)
		// The Agent tool groups the calls of one batch on a 100 ms timer.
		await vi.waitFor(() => expect(manager.getRecord(ids[0])?.groupId).toBeDefined())
		return ids
	}

	// Every member stopped by the user: the group notice stays quiet.
	await spawnGroup("all")
	await stopBackgroundWork(SESSION, listBackgroundWork(SESSION))
	const [allMessage, allOptions] = await nextNotification(harness, 1)
	expect(allMessage.content).toEqual(expect.stringContaining("Background agent group completed"))
	expect(allOptions?.triggerTurn).toBe(false)

	// One member stopped, one finished on its own: the notice wakes the model.
	await spawnGroup("one")
	const items = listBackgroundWork(SESSION)
	expect(items).toHaveLength(2)
	await stopBackgroundWork(
		SESSION,
		items.filter((item) => item.label === "one a"),
	)
	const finishB = [...finishes].find(([prompt]) => prompt.includes("one-b"))?.[1]
	if (!finishB) throw new Error("no run for one-b")
	finishB()
	const [oneMessage, oneOptions] = await nextNotification(harness, 2)
	expect(oneMessage.content).toEqual(expect.stringContaining("Background agent group completed"))
	expect(oneOptions?.triggerTurn).toBe(true)
})

// ---- Ctrl+X is a user stop too ----

const CTRL_X = "\x18"

async function pressCtrlX(harness: Harness, ctx: ExtensionContext): Promise<void> {
	// The agents extension installs its key handlers on the first tool call with a UI.
	await harness.emit("tool_execution_start", { type: "tool_execution_start" }, ctx)
	sendTerminalInput(ctx, CTRL_X)
}

it("Ctrl+X stops a background agent without waking the model", async () => {
	runUntilAborted(childSession())
	const { ctx, harness, manager, spawn } = await setup()
	const id = spawn("Index repo")
	await vi.waitFor(() => expect(manager.getRecord(id)?.status).toBe("running"))

	await pressCtrlX(harness, ctx)

	const [message, options] = await nextNotification(harness, 1)
	expect(options?.triggerTurn).toBe(false)
	// Stop all sends the same note, so it must not name a key.
	expect(message.content).toEqual(expect.stringContaining("The user stopped this agent manually. Do not retry"))
	const record = manager.getRecord(id)
	expect(record?.status).toBe("stopped")
	expect(record?.userStoppedAttemptId).toBe(record?.currentAttemptId)
	expect(ctx.ui.notify).toHaveBeenCalledWith("Stopped Explore agent", "info")
})

it("Ctrl+X clears the stop mark when the abort is refused", async () => {
	runUntilAborted(childSession())
	const { ctx, harness, manager, spawn } = await setup()
	const id = spawn("Index repo")
	await vi.waitFor(() => expect(manager.getRecord(id)?.status).toBe("running"))
	vi.spyOn(manager, "abort").mockReturnValueOnce(false)

	await pressCtrlX(harness, ctx)

	expect(manager.abort).toHaveBeenCalledWith(id)
	expect(manager.getRecord(id)?.userStoppedAttemptId).toBeUndefined()
	expect(manager.getRecord(id)?.status).toBe("running")
	expect(ctx.ui.notify).not.toHaveBeenCalledWith("Stopped Explore agent", "info")
})

it("Ctrl+X skips a newer system agent and stops the agent the user can see", async () => {
	vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
		await untilAborted(options.signal)
		return { responseText: "partial", session: childSession(), aborted: true, steered: false }
	})
	const { ctx, harness, manager, spawn } = await setup()
	const userId = spawn("Index repo")
	await vi.waitFor(() => expect(manager.getRecord(userId)?.status).toBe("running"))
	// listAgents() orders by start time, so let the clock move on.
	await new Promise((resolve) => setTimeout(resolve, 5))
	const graderId = manager.spawn(harness.api, ctx, "Explore", "grade", {
		description: "Ferment grader",
		isBackground: true,
		visibility: "system",
	})
	await vi.waitFor(() => expect(manager.getRecord(graderId)?.status).toBe("running"))
	// Newest first, so without the filter Ctrl+X would pick the grader.
	expect(manager.listAgents()[0]?.id).toBe(graderId)

	await pressCtrlX(harness, ctx)

	await vi.waitFor(() => expect(manager.getRecord(userId)?.status).toBe("stopped"))
	expect(manager.getRecord(graderId)?.status).toBe("running")
})

it("a completion after a resume that follows Ctrl+X wakes the model", async () => {
	const session = childSession()
	runUntilAborted(session)
	const { ctx, harness, manager, spawn } = await setup()
	const id = spawn("Index repo")
	await vi.waitFor(() => expect(manager.getRecord(id)?.status).toBe("running"))
	await pressCtrlX(harness, ctx)
	await nextNotification(harness, 1)

	resumeWith(session, "resumed directly")
	await resumeDirectly(harness, id)
	resumeWith(session, "answered message")
	await messageSubagent(id, "one more thing")
	const [, options] = await nextNotification(harness, 2)

	expect(options?.triggerTurn).toBe(true)
	const record = manager.getRecord(id)
	expect(record?.currentAttemptId).toBe(2)
	expect(record?.userStoppedAttemptId).toBe(0)
})
