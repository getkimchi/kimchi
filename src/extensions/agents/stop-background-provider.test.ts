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

import type { AgentSession } from "@earendil-works/pi-coding-agent"
import { listBackgroundWork, stopBackgroundWork } from "../../shared/background-work.js"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { createStopBackgroundPrompt, formatStopNotice, STOP_ALL } from "../stop-background/prompt.js"
import agentsExtension from "./index.js"
import type { AgentManager } from "./manager/agent-manager.js"
import { resumeAgent, runAgent } from "./manager/agent-runner.js"

const SESSION = "stop-background-provider"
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

	const queuedItem = listBackgroundWork(SESSION).filter((item) => item.id === queuedId)
	const result = await stopBackgroundWork(SESSION, queuedItem)
	expect(result.stopped.agent).toBe(1)
	expect(result.stillStopping.agent).toBe(0)
	expect(manager.getRecord(queuedId)?.status).toBe("stopped")
})

it("shows no notice after dispose during the wait", async () => {
	wedgeRuns()
	const { ctx, spawn } = await setup({ select: async () => STOP_ALL })
	spawn("wedged agent")
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

	const prompt = createStopBackgroundPrompt(() => ctx)
	prompt.onEscape()
	await vi.advanceTimersByTimeAsync(1_000)
	expect(ctx.ui.select).toHaveBeenCalledTimes(1)
	prompt.dispose()
	await vi.advanceTimersByTimeAsync(5_000)
	expect(ctx.ui.notify).not.toHaveBeenCalled()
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
