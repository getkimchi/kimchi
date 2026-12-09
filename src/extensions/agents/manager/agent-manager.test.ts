import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("./agent-runner.js", () => ({
	runAgent: vi.fn(),
	resumeAgent: vi.fn(),
	MIN_TOKEN_BUDGET: 1024,
	MIN_FINALIZE_TOKEN_BUDGET: 256,
}))

vi.mock("../../../config.js", () => ({
	loadConfig: vi.fn().mockReturnValue({ apiKey: "test-key" }),
	readGitToken: vi.fn().mockReturnValue(undefined),
	writeGitToken: vi.fn(),
}))

vi.mock("../../../sandbox/cloud/workspaces.js", () => ({
	listWorkspaces: vi.fn().mockResolvedValue([]),
}))

const { loadWorkspaceFileMock } = vi.hoisted(() => ({ loadWorkspaceFileMock: vi.fn() }))

// resources.js stays real (pure validator); the loader is stubbed, but the
// real WorkspaceFileError class stays (importOriginal) so behavior matches reality.
vi.mock("../../../sandbox/cloud/workspace-file.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../sandbox/cloud/workspace-file.js")>()),
	loadWorkspaceFile: loadWorkspaceFileMock,
}))

vi.mock("../../teleport/provisioning/clone-plan.js", () => ({
	resolveClonePlan: vi.fn(),
}))

vi.mock("../../teleport/provisioning/paths.js", () => ({
	repoBasename: vi.fn().mockReturnValue("repo"),
}))

vi.mock("./remote-agent-runner.js", () => ({
	runRemoteAgent: vi.fn(),
	continueRemoteAgent: vi.fn(),
	attachRemoteAgent: vi.fn(),
	isRemoteSessionConnected: vi.fn(),
	discardLiveKeptAcpClient: vi.fn(),
	deleteRemoteSession: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../teleport/ui/git-token-prompt.js", () => ({
	GitTokenPromptComponent: vi.fn(),
}))

vi.mock("../../teleport/provisioning/git-token.js", () => ({
	resolveGitToken: vi.fn(),
}))

vi.mock("../../remote-run/sandbox-git.js", async (importActual) => ({
	...(await importActual<typeof import("../../remote-run/sandbox-git.js")>()),
	resolveSandboxGitConnection: vi.fn(),
	captureBaseline: vi.fn(),
}))

import type { AgentSession, ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { loadWorkspaceFile, WorkspaceFileError } from "../../../sandbox/cloud/workspace-file.js"
import { listWorkspaces } from "../../../sandbox/cloud/workspaces.js"
import { SESSION_TAG_PARENT_SESSION_ID } from "../../../sandbox/worker/types.js"
import { createContext, createLiveContext } from "../../__mocks__/context.js"
import { createExtensionApi } from "../../__mocks__/extension-api.js"
import { isAgentWorker } from "../../agent-worker-context.js"
import { captureBaseline, resolveSandboxGitConnection, SandboxGitError } from "../../remote-run/sandbox-git.js"
import { resolveClonePlan } from "../../teleport/provisioning/clone-plan.js"
import { resolveGitToken } from "../../teleport/provisioning/git-token.js"
import { flushWorkSummaries } from "../../work-attribution/summary.js"
import type { AgentRecord } from "../personas/types.js"
import type { PersistedGitWorkflow, RemoteRunState } from "../remote-run-persistence.js"
import { AgentManager, buildAgentOutcome } from "./agent-manager.js"
import { resumeAgent, runAgent } from "./agent-runner.js"
import { GroupJoinManager } from "./group-join.js"
import {
	attachRemoteAgent,
	continueRemoteAgent,
	deleteRemoteSession,
	discardLiveKeptAcpClient,
	isRemoteSessionConnected,
	type RemoteSessionMeta,
	runRemoteAgent,
} from "./remote-agent-runner.js"

const mockRunAgent = vi.mocked(runAgent)
const mockResumeAgent = vi.mocked(resumeAgent)
const mockResolveClonePlan = vi.mocked(resolveClonePlan)
const mockResolveGitToken = vi.mocked(resolveGitToken)
const mockRunRemoteAgent = vi.mocked(runRemoteAgent)
const mockContinueRemoteAgent = vi.mocked(continueRemoteAgent)
const mockAttachRemoteAgent = vi.mocked(attachRemoteAgent)
const mockIsRemoteSessionConnected = vi.mocked(isRemoteSessionConnected)
const mockListWorkspaces = vi.mocked(listWorkspaces)
const mockLoadWorkspaceFile = vi.mocked(loadWorkspaceFile)
const mockResolveSandboxGitConnection = vi.mocked(resolveSandboxGitConnection)
const mockCaptureBaseline = vi.mocked(captureBaseline)

afterEach(async () => {
	await flushWorkSummaries()
})

function fakePi(): ExtensionAPI {
	return createExtensionApi().api
}

function fakeCtx(): ExtensionContext {
	return createContext()
}

describe("AgentManager", () => {
	let manager: AgentManager | undefined

	afterEach(() => {
		manager?.dispose()
		manager = undefined
		vi.clearAllMocks()
	})

	it.each([
		false,
		true,
	])("publishes assigned local session metadata before activity callbacks (background=%s)", async (isBackground) => {
		const session = {
			sessionId: "child-native-session",
			sessionManager: { getHeader: () => ({ cwd: "/work/child" }) },
			steer: vi.fn().mockResolvedValue(undefined),
			dispose: vi.fn(),
		} as unknown as AgentSession
		const calls: string[] = []
		let hookedRecord: AgentRecord | undefined
		mockRunAgent.mockImplementationOnce(async (_ctx, _type, _prompt, options) => {
			options.onSessionCreated?.(session)
			return { responseText: "done", session, aborted: false, steered: false }
		})
		manager = new AgentManager(undefined, undefined, undefined, undefined, (record, created) => {
			calls.push("manager")
			expect(record.session).toBe(created)
			hookedRecord = record
		})
		const ctx = fakeCtx()
		Object.defineProperty(ctx, "cwd", { value: "/work/parent" })
		Object.defineProperty(ctx.sessionManager, "getSessionId", { value: () => "parent-native-session" })
		Object.defineProperty(ctx.sessionManager, "getSessionFile", { value: () => "/work/parent/session.jsonl" })

		const id = manager.spawn(fakePi(), ctx, "Explore", "full delegated prompt", {
			description: "short description",
			isBackground,
			toolCallId: "tool-call-123",
			onSessionCreated: () => calls.push("activity"),
		})
		const record = manager.getRecord(id)
		expect(record).toMatchObject({
			toolCallId: "tool-call-123",
			prompt: "full delegated prompt",
			parentSessionId: "parent-native-session",
			parentSessionFile: "/work/parent/session.jsonl",
			sessionId: "child-native-session",
			cwd: "/work/child",
		})
		expect(hookedRecord).toBe(record)
		expect(calls).toEqual(["manager", "activity"])
		await record?.promise
	})

	it("reports a stopped queued agent through onComplete and abortAll through onQueuedAbort", () => {
		const onQueuedAbort = vi.fn()
		const onComplete = vi.fn()
		manager = new AgentManager(onComplete, 0, undefined, undefined, undefined, undefined, onQueuedAbort)
		const first = manager.spawn(fakePi(), fakeCtx(), "Explore", "first", {
			description: "first",
			isBackground: true,
		})
		expect(manager.abort(first)).toBe(true)
		expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ id: first, status: "stopped" }))
		expect(onQueuedAbort).not.toHaveBeenCalled()

		const second = manager.spawn(fakePi(), fakeCtx(), "Explore", "second", {
			description: "second",
			isBackground: true,
		})
		expect(manager.abortAll()).toBe(1)
		expect(onQueuedAbort).toHaveBeenCalledTimes(1)
		expect(onQueuedAbort).toHaveBeenCalledWith(expect.objectContaining({ id: second, status: "stopped" }))
		expect(onComplete).toHaveBeenCalledTimes(1)
	})

	it("falls back to onQueuedAbort for a stopped queued agent when there is no onComplete", () => {
		const onQueuedAbort = vi.fn()
		manager = new AgentManager(undefined, 0, undefined, undefined, undefined, undefined, onQueuedAbort)
		const id = manager.spawn(fakePi(), fakeCtx(), "Explore", "first", { description: "first", isBackground: true })
		expect(manager.abort(id)).toBe(true)
		expect(onQueuedAbort).toHaveBeenCalledWith(expect.objectContaining({ id, status: "stopped" }))
	})

	describe("abort with a failing completion report", () => {
		// clearAllMocks in the outer afterEach does not undo spyOn, so restore the console spies here.
		afterEach(() => {
			vi.restoreAllMocks()
		})

		const spawnQueued = (name: string, extra: Record<string, unknown> = {}) =>
			(manager as AgentManager).spawn(fakePi(), fakeCtx(), "Explore", name, {
				description: name,
				isBackground: true,
				...extra,
			})

		it("abort still stops a queued agent and returns true when onComplete throws", () => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			const onComplete = vi.fn(() => {
				throw new Error("transcript disk full")
			})
			manager = new AgentManager(onComplete, 0)
			const id = spawnQueued("first")
			expect(manager.abort(id)).toBe(true)
			expect(manager.getRecord(id)?.status).toBe("stopped")
			expect(onComplete).toHaveBeenCalledTimes(1)
			expect(String(warn.mock.calls[0])).toContain("transcript disk full")
		})

		it("abort still stops a queued agent when onQueuedAbort throws", () => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			const onQueuedAbort = vi.fn(() => {
				throw new Error("queued abort boom")
			})
			manager = new AgentManager(undefined, 0, undefined, undefined, undefined, undefined, onQueuedAbort)
			const id = spawnQueued("first")
			expect(manager.abort(id)).toBe(true)
			expect(manager.getRecord(id)?.status).toBe("stopped")
			expect(String(warn.mock.calls[0])).toContain("queued abort boom")
		})

		it("a throwing onComplete does not block the next queued abort", () => {
			vi.spyOn(console, "warn").mockImplementation(() => {})
			const onComplete = vi.fn(() => {
				throw new Error("transcript disk full")
			})
			manager = new AgentManager(onComplete, 0)
			const first = spawnQueued("first")
			const second = spawnQueued("second")
			expect(manager.abort(first)).toBe(true)
			expect(manager.abort(second)).toBe(true)
			expect(manager.getRecord(first)?.status).toBe("stopped")
			expect(manager.getRecord(second)?.status).toBe("stopped")
			expect(onComplete).toHaveBeenCalledTimes(2)
			expect(manager.listAgents().some((r) => r.status === "queued")).toBe(false)
		})

		it("spawn with an already aborted signal stops the run without a completion report", () => {
			vi.spyOn(console, "warn").mockImplementation(() => {})
			const onComplete = vi.fn(() => {
				throw new Error("transcript disk full")
			})
			manager = new AgentManager(onComplete, 1)
			// Never settles: the settle-time report is a separate path from abort().
			mockRunAgent.mockReturnValueOnce(new Promise(() => {}))
			const controller = new AbortController()
			controller.abort()
			let id = ""
			expect(() => {
				id = spawnQueued("x", { signal: controller.signal })
			}).not.toThrow()
			expect(manager.getRecord(id)?.status).toBe("stopped")
			expect(onComplete).not.toHaveBeenCalled()
		})
	})

	it("marks a run as aborted when runAgent reports an abort", async () => {
		mockRunAgent.mockResolvedValueOnce({
			responseText: "partial output",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: true,
			abortReason: "token_budget",
			steered: false,
		})
		manager = new AgentManager()

		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
		})

		expect(record.status).toBe("aborted")
		expect(record.abortReason).toBe("token_budget")
		expect(record.result).toBe("partial output")
		expect(record.latestOutcome).toMatchObject({
			agent_id: record.id,
			status: "aborted",
			outcome: "budget_exhausted",
			reason: "token_budget",
			resumable: true,
		})
		expect(record.latestOutcome?.recovery_guidance).toContain("Do not assume that steps_completed is correct")
		expect(record.latestOutcome?.recovery_guidance).toContain("remaining_steps is necessary")
		expect(record.latestOutcome?.recovery_guidance).toContain("fresh, bounded budget")
		expect(record.latestOutcome?.recovery_guidance).toContain("explicit new instructions")
		expect(record.latestOutcome?.recovery_guidance).toContain("separate, narrower task")
		expect(record.latestOutcome?.recovery_guidance).toContain("going in the wrong direction")
		expect(record.latestOutcome?.recovery_guidance).toContain("resume_subagent with purpose finalize_report")
	})

	it("invokes completion for a yielded foreground record without converting it to background", async () => {
		const run = deferred<Awaited<ReturnType<typeof runAgent>>>()
		mockRunAgent.mockReturnValueOnce(run.promise)
		const onComplete = vi.fn()
		manager = new AgentManager(onComplete)
		const id = manager.spawn(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			isBackground: false,
		})
		const record = manager.getRecord(id)
		if (!record) throw new Error("record missing")
		record.foregroundCompletionPending = true

		run.resolve({
			responseText: "partial",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: true,
			abortReason: "token_budget",
			steered: false,
		})
		await record.promise

		expect(onComplete).toHaveBeenCalledTimes(1)
		expect(onComplete).toHaveBeenCalledWith(record)
		expect(record.isBackground).toBe(false)
	})

	it("threads task_ref and max_turns into the structured outcome", async () => {
		mockRunAgent.mockResolvedValueOnce({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
			turnsUsed: 3,
			maxTurns: 5,
		})
		manager = new AgentManager()

		const taskRef = { kind: "ferment_step" as const, ferment_id: "f1", phase_id: "phase-1", step_id: "step-1" }
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			maxTurns: 5,
			taskRef,
		})

		expect(record.latestOutcome).toMatchObject({
			outcome: "completed",
			turns_used: 3,
			max_turns: 5,
			task_ref: taskRef,
		})
		expect(mockRunAgent).toHaveBeenCalledWith(
			expect.anything(),
			"Explore",
			expect.not.stringContaining("Report token:"),
			expect.anything(),
		)
		expect(mockRunAgent).toHaveBeenCalledWith(
			expect.anything(),
			"Explore",
			expect.stringContaining("Call submit_agent_report alone as your final action"),
			expect.anything(),
		)
		expect(mockRunAgent.mock.calls[0]?.[3].workerReport).toBeDefined()
	})

	it("enforces the selected worker tier on the initial linked run", async () => {
		mockRunAgent.mockResolvedValueOnce({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		manager = new AgentManager()

		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			maxTurns: 999,
			maxDuration: 999,
			tokenBudget: 999_999,
			taskRef: {
				kind: "ferment_step",
				ferment_id: "f1",
				phase_id: "p1",
				step_id: "s1",
				budget_tier: "narrow",
			},
		})

		expect(record.maxTurns).toBe(10)
		expect(mockRunAgent).toHaveBeenCalledWith(
			expect.anything(),
			"Explore",
			expect.any(String),
			expect.objectContaining({ maxTurns: 10, maxDuration: 180, tokenBudget: 50_000 }),
		)
	})

	it("stores submitted reports on the structured outcome", async () => {
		mockRunAgent.mockResolvedValueOnce({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		manager = new AgentManager()
		const taskRef = { kind: "ferment_step" as const, ferment_id: "f1", phase_id: "phase-1", step_id: "step-1" }
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			taskRef,
		})

		manager.submitReport(record.id, {
			status: "completed",
			summary: "implemented step",
			steps_completed: ["implemented"],
			remaining_steps: [],
		})

		expect(record.latestOutcome).toMatchObject({
			report: {
				status: "completed",
				summary: "implemented step",
				remaining_steps: [],
			},
		})
		expect(record.latestOutcome?.summary).toBeUndefined()
	})

	it("does not resume a worker whose current attempt has an accepted completed report", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({ responseText: "done", session, aborted: false, steered: false })
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			taskRef: { kind: "ferment_step", ferment_id: "f1", phase_id: "p1", step_id: "s1" },
		})
		manager.submitReport(record.id, {
			status: "completed",
			summary: "implemented step",
			steps_completed: ["implemented"],
			remaining_steps: [],
		})
		const snapshot = structuredClone({
			status: record.status,
			result: record.result,
			error: record.error,
			completedAt: record.completedAt,
			currentAttemptId: record.currentAttemptId,
			agentReport: record.agentReport,
			latestOutcome: record.latestOutcome,
			resumeAttempts: record.resumeAttempts,
		})

		const resumed = await manager.resume(record.id, "continue", { maxTurns: 1 })

		expect(mockResumeAgent).not.toHaveBeenCalled()
		expect(resumed).toBe(record)
		expect({
			status: record.status,
			result: record.result,
			error: record.error,
			completedAt: record.completedAt,
			currentAttemptId: record.currentAttemptId,
			agentReport: record.agentReport,
			latestOutcome: record.latestOutcome,
			resumeAttempts: record.resumeAttempts,
		}).toEqual(snapshot)
	})

	it("resumes the same session with a fresh max_turns window and records budget exhaustion", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({
			responseText: "checkpoint",
			session,
			aborted: true,
			abortReason: "max_turns",
			steered: false,
			turnsUsed: 2,
			maxTurns: 2,
		})
		mockResumeAgent.mockResolvedValueOnce({
			responseText: "still partial",
			session,
			aborted: true,
			abortReason: "max_turns",
			steered: false,
			turnsUsed: 1,
			maxTurns: 1,
		})
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			maxTurns: 2,
		})

		const resumed = await manager.resume(record.id, "finish", { maxTurns: 1, tokenBudget: 2048 })

		expect(resumed?.session).toBe(session)
		expect(mockResumeAgent).toHaveBeenCalledWith(session, "finish", expect.objectContaining({ maxTurns: 1 }))
		expect(resumed?.resumeAttempts).toHaveLength(1)
		expect(resumed?.latestOutcome).toMatchObject({
			outcome: "budget_exhausted",
			reason: "max_turns",
			turns_used: 1,
			max_turns: 1,
		})
	})

	it("does not apply the Ferment resume cap to ordinary agents", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({
			responseText: "checkpoint",
			session,
			aborted: false,
			steered: false,
		})
		mockResumeAgent.mockResolvedValueOnce({
			responseText: "continued",
			session,
			aborted: false,
			steered: false,
			turnsUsed: 1,
			maxTurns: 1,
		})
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
		})
		record.resumeAttempts = [
			{ attempt_id: 1, purpose: "continuation", startedAt: 1 },
			{ attempt_id: 2, purpose: "continuation", startedAt: 2 },
		]

		const resumed = await manager.resume(record.id, "continue", { maxTurns: 1 })

		expect(mockResumeAgent).toHaveBeenCalled()
		expect(resumed?.status).toBe("completed")
	})

	it("does not run report finalization for an ordinary agent", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({ responseText: "done", session, aborted: false, steered: false })
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
		})

		const result = await manager.resume(record.id, undefined, { purpose: "finalize_report" })

		expect(mockResumeAgent).not.toHaveBeenCalled()
		expect(result).toBe(record)
		expect(manager.getResumeBlockReason(record.id, "finalize_report")).toContain("not a Ferment-linked worker")
	})

	it("non-Ferment agent resumed 2+ times still has resumable === true in latestOutcome", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({
			responseText: "checkpoint",
			session,
			aborted: true,
			abortReason: "max_turns",
			steered: false,
			turnsUsed: 2,
			maxTurns: 2,
		})
		mockResumeAgent
			.mockResolvedValueOnce({
				responseText: "partial-1",
				session,
				aborted: true,
				abortReason: "max_turns",
				steered: false,
				turnsUsed: 1,
				maxTurns: 1,
			})
			.mockResolvedValueOnce({
				responseText: "partial-2",
				session,
				aborted: true,
				abortReason: "max_turns",
				steered: false,
				turnsUsed: 1,
				maxTurns: 1,
			})
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			maxTurns: 2,
		})

		await manager.resume(record.id, "continue-1", { maxTurns: 1 })
		const resumed = await manager.resume(record.id, "continue-2", { maxTurns: 1 })

		expect(resumed?.resumeAttempts).toHaveLength(2)
		expect(resumed?.latestOutcome?.resumable).toBe(true)
	})

	it("caps Ferment-linked worker resumes", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({
			responseText: "checkpoint",
			session,
			aborted: false,
			steered: false,
		})
		manager = new AgentManager()
		const taskRef = { kind: "ferment_step" as const, ferment_id: "f1", phase_id: "phase-1", step_id: "step-1" }
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			taskRef,
		})
		record.resumeAttempts = [
			{ attempt_id: 1, purpose: "continuation", startedAt: 1 },
			{ attempt_id: 2, purpose: "continuation", startedAt: 2 },
		]
		const previousStatus = record.status
		const previousOutcome = record.latestOutcome
		const previousCompletedAt = record.completedAt

		const resumed = await manager.resume(record.id, "continue", { maxTurns: 1 })

		expect(mockResumeAgent).not.toHaveBeenCalled()
		expect(resumed?.status).toBe(previousStatus)
		expect(resumed?.latestOutcome).toBe(previousOutcome)
		expect(resumed?.completedAt).toBe(previousCompletedAt)
		expect(resumed?.error).toBeUndefined()
	})

	it("preserves worker state when its tier cumulative output budget rejects a resume", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({ responseText: "checkpoint", session, aborted: false, steered: false })
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			taskRef: {
				kind: "ferment_step",
				ferment_id: "f1",
				phase_id: "p1",
				step_id: "s1",
				budget_tier: "narrow",
			},
		})
		record.lifetimeUsage.output = 100_000
		const previousOutcome = record.latestOutcome

		const resumed = await manager.resume(record.id, "continue", { maxTurns: 1 })

		expect(mockResumeAgent).not.toHaveBeenCalled()
		expect(resumed?.status).toBe("completed")
		expect(resumed?.latestOutcome).toBe(previousOutcome)
		expect(resumed?.error).toBeUndefined()
	})

	it("enforces the selected worker tier on continuation attempts", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({ responseText: "checkpoint", session, aborted: false, steered: false })
		mockResumeAgent.mockResolvedValueOnce({
			responseText: "continued",
			session,
			aborted: false,
			steered: false,
			maxTurns: 10,
		})
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			taskRef: {
				kind: "ferment_step",
				ferment_id: "f1",
				phase_id: "p1",
				step_id: "s1",
				budget_tier: "narrow",
			},
		})

		await manager.resume(record.id, "continue", {
			maxTurns: 999,
			maxDuration: 999,
			tokenBudget: 999_999,
		})

		expect(mockResumeAgent).toHaveBeenCalledWith(
			session,
			expect.any(String),
			expect.objectContaining({ maxTurns: 10, maxDuration: 180, tokenBudget: 50_000 }),
		)
	})

	it("does not resume a Ferment worker when remaining cumulative budget is below the runner floor", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({
			responseText: "checkpoint",
			session,
			aborted: true,
			abortReason: "token_budget",
			steered: false,
		})
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			taskRef: {
				kind: "ferment_step",
				ferment_id: "f1",
				phase_id: "p1",
				step_id: "s1",
				budget_tier: "narrow",
			},
		})
		record.lifetimeUsage.output = 99_500

		const resumed = await manager.resume(record.id, "continue", { tokenBudget: 999_999 })

		expect(resumed).toBe(record)
		expect(mockResumeAgent).not.toHaveBeenCalled()
		expect(record.resumeAttempts).toHaveLength(0)
	})

	it("allows finalize_report when remaining budget is below the continuation floor but above the finalize floor", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({ responseText: "checkpoint", session, aborted: false, steered: false })
		mockResumeAgent.mockResolvedValueOnce({ responseText: "reported", session, aborted: false, steered: false })
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			taskRef: {
				kind: "ferment_step",
				ferment_id: "f1",
				phase_id: "p1",
				step_id: "s1",
				budget_tier: "narrow",
			},
		})
		// Narrow tier has a 100k cumulative budget. 99_700 used → 300 remaining:
		// below the continuation floor (1024) but above the finalize floor (256).
		record.lifetimeUsage.output = 99_700

		const resumed = await manager.resume(record.id, undefined, { purpose: "finalize_report" })

		expect(resumed).toBe(record)
		expect(mockResumeAgent).toHaveBeenCalledOnce()
		expect(mockResumeAgent.mock.calls[0]?.[2]).toEqual(
			expect.objectContaining({ minTokenBudget: 256, tokenBudget: 300 }),
		)
	})

	it("publishes only the original continuation prompt for a Ferment worker", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({ responseText: "checkpoint", session, aborted: false, steered: false })
		mockResumeAgent.mockResolvedValueOnce({ responseText: "continued", session, aborted: false, steered: false })
		const observed: Array<{ session: AgentSession; prompt: string }> = []
		manager = new AgentManager(undefined, undefined, undefined, undefined, undefined, (_record, native, prompt) => {
			observed.push({ session: native, prompt })
		})
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			taskRef: { kind: "ferment_step", ferment_id: "f1", phase_id: "p1", step_id: "s1" },
		})

		await manager.resume(record.id, "Continue exactly this request.")

		expect(observed).toEqual([{ session, prompt: "Continue exactly this request." }])
		expect(mockResumeAgent.mock.calls[0]?.[1]).not.toBe("Continue exactly this request.")
	})

	it("blocks finalize_report when remaining budget is below the finalize floor", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({ responseText: "checkpoint", session, aborted: false, steered: false })
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			taskRef: {
				kind: "ferment_step",
				ferment_id: "f1",
				phase_id: "p1",
				step_id: "s1",
				budget_tier: "narrow",
			},
		})
		// 99_900 used → 100 remaining: below the finalize floor (256).
		record.lifetimeUsage.output = 99_900

		const resumed = await manager.resume(record.id, undefined, { purpose: "finalize_report" })

		expect(resumed).toBe(record)
		expect(mockResumeAgent).not.toHaveBeenCalled()
		expect(record.resumeAttempts).toHaveLength(0)
		expect(manager.getResumeBlockReason(record.id, "finalize_report")).toContain("report-finalization budget")
	})

	it("does not charge report finalization against the continuation resume quota", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({ responseText: "done", session, aborted: false, steered: false })
		mockResumeAgent.mockResolvedValueOnce({ responseText: "reported", session, aborted: false, steered: false })
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			taskRef: { kind: "ferment_step", ferment_id: "f1", phase_id: "p1", step_id: "s1" },
		})
		record.resumeAttempts = [
			{ attempt_id: 1, purpose: "continuation", startedAt: 1 },
			{ attempt_id: 2, purpose: "continuation", startedAt: 2 },
		]

		const resumed = await manager.resume(record.id, undefined, { purpose: "finalize_report" })

		expect(mockResumeAgent).toHaveBeenCalledOnce()
		expect(mockResumeAgent).toHaveBeenCalledWith(
			session,
			expect.stringContaining("Do not perform more task work"),
			expect.objectContaining({ maxTurns: 2, maxDuration: 30, tokenBudget: 8192 }),
		)
		expect(resumed?.status).toBe("completed")
		expect(resumed?.resumeAttempts?.at(-1)?.purpose).toBe("finalize_report")
		expect(resumed?.resumeAttempts?.at(-1)).toMatchObject({ maxTurns: 2, tokenBudget: 8192 })
	})

	it("clears stale reports when a new execution attempt starts", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({ responseText: "done", session, aborted: false, steered: false })
		mockResumeAgent.mockResolvedValueOnce({ responseText: "continued", session, aborted: false, steered: false })
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			taskRef: { kind: "ferment_step", ferment_id: "f1", phase_id: "p1", step_id: "s1" },
		})
		// NB: status must be "partial" (not "completed") so this report doesn't trigger
		// the "accepted completed report" resume guard added alongside tiered budgets.
		manager.submitReport(record.id, {
			status: "partial",
			summary: "old attempt",
			steps_completed: ["old work"],
			remaining_steps: [],
		})

		const resumed = await manager.resume(record.id, "continue", { maxTurns: 1, maxDuration: 30 })

		expect(resumed?.currentAttemptId).toBe(1)
		expect(resumed?.agentReport).toBeUndefined()
		expect(resumed?.latestOutcome?.report).toBeUndefined()
	})

	it("stops a resumed worker through its fresh attempt controller", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({ responseText: "checkpoint", session, aborted: false, steered: false })
		mockResumeAgent.mockImplementationOnce(async (_session, _prompt, options) => {
			const attemptSignal = options?.signal
			if (!attemptSignal) throw new Error("expected resume abort signal")
			await new Promise<void>((resolve) => attemptSignal.addEventListener("abort", () => resolve(), { once: true }))
			return { responseText: "stopped", session, aborted: false, steered: false }
		})
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", { description: "inspect" })

		const resumePromise = manager.resume(record.id, "continue", { maxTurns: 2, maxDuration: 30 })
		await vi.waitFor(() => expect(mockResumeAgent).toHaveBeenCalledOnce())
		expect(manager.abort(record.id)).toBe(true)
		const resumed = await resumePromise

		expect(resumed?.status).toBe("stopped")
	})

	it("keeps a resumed worker stopped when the resume prompt rejects after manual abort", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({ responseText: "checkpoint", session, aborted: false, steered: false })
		mockResumeAgent.mockImplementationOnce(async (_session, _prompt, options) => {
			const attemptSignal = options?.signal
			if (!attemptSignal) throw new Error("expected resume abort signal")
			await new Promise<void>((resolve) => attemptSignal.addEventListener("abort", () => resolve(), { once: true }))
			throw new Error("prompt aborted")
		})
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", { description: "inspect" })

		const resumePromise = manager.resume(record.id, "continue", { maxTurns: 2, maxDuration: 30 })
		await vi.waitFor(() => expect(mockResumeAgent).toHaveBeenCalledOnce())
		expect(manager.abort(record.id)).toBe(true)
		const resumed = await resumePromise

		expect(resumed?.status).toBe("stopped")
		expect(resumed?.error).toBeUndefined()
	})

	describe("submitReport", () => {
		it("returns undefined for unknown agent ID", async () => {
			manager = new AgentManager()

			const result = manager.submitReport("nonexistent-id", {
				status: "completed",
				summary: "done",
				steps_completed: ["step1"],
				remaining_steps: [],
			})

			expect(result).toBeUndefined()
		})

		it("returns undefined for system-visibility agents", async () => {
			mockRunAgent.mockResolvedValueOnce({
				responseText: "done",
				session: { dispose: vi.fn() } as unknown as AgentSession,
				aborted: false,
				steered: false,
			})
			manager = new AgentManager()
			const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
				description: "system agent",
				visibility: "system",
			})

			const result = manager.submitReport(record.id, {
				status: "completed",
				summary: "done",
				steps_completed: ["step1"],
				remaining_steps: [],
			})

			expect(result).toBeUndefined()
			expect(record.agentReport).toBeUndefined()
		})

		it("stores report on record and returns the record", async () => {
			mockRunAgent.mockResolvedValueOnce({
				responseText: "done",
				session: { dispose: vi.fn() } as unknown as AgentSession,
				aborted: false,
				steered: false,
			})
			manager = new AgentManager()
			const taskRef = { kind: "ferment_step" as const, ferment_id: "f1", phase_id: "p1", step_id: "s1" }
			const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
				description: "inspect",
				taskRef,
			})

			const report = {
				status: "completed" as const,
				summary: "implemented feature",
				steps_completed: ["wrote code", "ran tests"],
				remaining_steps: [],
			}
			const result = manager.submitReport(record.id, report)

			expect(result).toBe(record)
			expect(record.agentReport).toMatchObject({ ...report, attempt_id: 0 })
			expect(record.latestOutcome?.report).toMatchObject({ ...report, attempt_id: 0 })
			expect(record.latestOutcome?.summary).toBeUndefined()
		})

		it("second submission overwrites the first report", async () => {
			mockRunAgent.mockResolvedValueOnce({
				responseText: "done",
				session: { dispose: vi.fn() } as unknown as AgentSession,
				aborted: false,
				steered: false,
			})
			manager = new AgentManager()
			const taskRef = { kind: "ferment_step" as const, ferment_id: "f1", phase_id: "p1", step_id: "s1" }
			const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
				description: "inspect",
				taskRef,
			})

			const firstReport = {
				status: "partial" as const,
				summary: "halfway there",
				steps_completed: ["step1"],
				remaining_steps: ["step2"],
			}
			const secondReport = {
				status: "completed" as const,
				summary: "all done",
				steps_completed: ["step1", "step2"],
				remaining_steps: [],
			}

			manager.submitReport(record.id, firstReport)
			const result = manager.submitReport(record.id, secondReport)

			expect(result).toBe(record)
			expect(record.agentReport).toMatchObject({ ...secondReport, attempt_id: 0 })
			expect(record.latestOutcome?.report).toMatchObject({ ...secondReport, attempt_id: 0 })
			expect(record.agentReport?.status).toBe("completed")
			expect(record.agentReport?.summary).toBe("all done")
		})
	})

	it("describes max_duration failures as stalled work instead of budget exhaustion", () => {
		const outcome = buildAgentOutcome({
			id: "agent-1",
			type: "Explore",
			description: "inspect",
			visibility: "user",
			status: "aborted",
			abortReason: "max_duration",
			startedAt: 1,
			completedAt: 2,
			result: "partial checkpoint",
			toolUses: 0,
			lifetimeUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			compactionCount: 0,
			resumeAttempts: [],
			currentAttemptId: 0,
		})

		expect(outcome.outcome).toBe("failed")
		expect(outcome.reason).toBe("max_duration")
		expect(outcome.recovery_guidance).toContain("stalled operation")
		expect(outcome.recovery_guidance).toContain("narrower linked replacement")
	})

	it("waits for aborted subagent promises to settle so runner cleanup can run", async () => {
		const releaseRun = deferred<void>()
		const runnerCleanup = vi.fn()
		mockRunAgent.mockImplementationOnce((_ctx, _type, _prompt, options) => {
			const result = deferred<Awaited<ReturnType<typeof runAgent>>>()
			options.signal?.addEventListener(
				"abort",
				() => {
					// In the real runner, aborting the session does not clear timers by itself.
					// The inactivity interval is cleared only when runAgent reaches its finally block.
					void releaseRun.promise.then(() => {
						runnerCleanup()
						result.resolve({
							responseText: "partial",
							session: { dispose: vi.fn() } as unknown as AgentSession,
							aborted: true,
							abortReason: "token_budget",
							steered: false,
						})
					})
				},
				{ once: true },
			)
			return result.promise
		})
		manager = new AgentManager()
		manager.spawn(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			isBackground: true,
		})

		manager.abortAll()
		const wait = manager.waitForAll()

		try {
			// waitForAll must keep waiting for the aborted runAgent promise, because
			// that promise settling is what lets the runner's timer cleanup execute.
			await expectStillPending(wait)

			releaseRun.resolve()
			await wait

			expect(runnerCleanup).toHaveBeenCalledTimes(1)
		} finally {
			releaseRun.resolve()
			await wait.catch(() => {})
		}
	})

	it("threads the run's identity into the fresh run options", async () => {
		mockRunAgent.mockResolvedValueOnce({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		manager = new AgentManager()
		const spawningCtx = fakeCtx()
		const record = await manager.spawnAndWait(fakePi(), spawningCtx, "Explore", "inspect the config", {
			description: "inspect the config",
		})
		expect(mockRunAgent).toHaveBeenCalledWith(
			expect.anything(),
			"Explore",
			expect.anything(),
			expect.objectContaining({ agentId: record.id, description: "inspect the config" }),
		)
	})

	it("resumes inside a fresh worker run context for its watchdog hold", async () => {
		mockRunAgent.mockResolvedValueOnce({
			responseText: "checkpoint",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: true,
			abortReason: "token_budget",
			steered: false,
		})
		let seenWorker: boolean | undefined
		mockResumeAgent.mockImplementationOnce(async () => {
			seenWorker = isAgentWorker()
			return {
				responseText: "resumed",
				session: { dispose: vi.fn() } as unknown as AgentSession,
				aborted: false,
				steered: false,
			}
		})
		manager = new AgentManager()
		const spawningCtx = fakeCtx()
		const record = await manager.spawnAndWait(fakePi(), spawningCtx, "Explore", "inspect the config", {
			description: "inspect the config",
		})
		const resumed = await manager.resume(record.id, "continue")
		expect(resumed?.status).toBe("completed")
		expect(seenWorker).toBe(true)
		expect(isAgentWorker()).toBe(false)
	})

	it("waits for active resume promises to settle so resume runner cleanup can run", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({
			responseText: "checkpoint",
			session,
			aborted: true,
			abortReason: "token_budget",
			steered: false,
		})
		const releaseResume = deferred<void>()
		const runnerCleanup = vi.fn()
		mockResumeAgent.mockImplementationOnce((_session, _prompt, options) => {
			const result = deferred<Awaited<ReturnType<typeof resumeAgent>>>()
			options?.signal?.addEventListener(
				"abort",
				() => {
					void releaseResume.promise.then(() => {
						runnerCleanup()
						result.resolve({
							responseText: "resumed partial",
							session,
							aborted: true,
							abortReason: "token_budget",
							steered: false,
						})
					})
				},
				{ once: true },
			)
			return result.promise
		})
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
		})

		const resume = manager.resume(record.id, "continue", { tokenBudget: 2048 })
		await vi.waitFor(() => expect(mockResumeAgent).toHaveBeenCalledTimes(1))
		manager.abortAll()
		const wait = manager.waitForAll()

		try {
			await expectStillPending(wait)

			releaseResume.resolve()
			await wait
			await resume

			expect(runnerCleanup).toHaveBeenCalledTimes(1)
		} finally {
			releaseResume.resolve()
			await wait.catch(() => {})
			await resume.catch(() => {})
		}
	})

	it("whenSettled resolves after an aborted run settles", async () => {
		const run = deferred<Awaited<ReturnType<typeof runAgent>>>()
		// The run ignores the abort signal until the test releases it.
		mockRunAgent.mockImplementationOnce(() => run.promise)
		manager = new AgentManager()
		const id = manager.spawn(fakePi(), fakeCtx(), "Explore", "inspect", { description: "inspect", isBackground: true })

		expect(manager.abort(id)).toBe(true)
		const settled = manager.whenSettled(id)
		await expectStillPending(settled)

		run.resolve({
			responseText: "late",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: true,
			steered: false,
		})
		await settled
		expect(manager.getRecord(id)?.promise).toBeUndefined()
	})

	it("whenSettled waits for an active resume", async () => {
		const session = { dispose: vi.fn() } as unknown as AgentSession
		mockRunAgent.mockResolvedValueOnce({ responseText: "checkpoint", session, aborted: false, steered: false })
		const resumeResult = deferred<Awaited<ReturnType<typeof resumeAgent>>>()
		mockResumeAgent.mockImplementationOnce(() => resumeResult.promise)
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "inspect", { description: "inspect" })

		const resume = manager.resume(record.id, "continue")
		await vi.waitFor(() => expect(mockResumeAgent).toHaveBeenCalledTimes(1))
		manager.abort(record.id)
		const settled = manager.whenSettled(record.id)
		await expectStillPending(settled)

		// A rejected resume still counts as settled: whenSettled never rejects.
		resumeResult.reject(new Error("resume failed"))
		await expect(settled).resolves.toBeUndefined()
		await resume
	})

	it("whenSettled resolves at once for queued and unknown ids", async () => {
		const run = deferred<Awaited<ReturnType<typeof runAgent>>>()
		mockRunAgent.mockImplementationOnce(() => run.promise)
		manager = new AgentManager(undefined, 1)
		const running = manager.spawn(fakePi(), fakeCtx(), "Explore", "one", { description: "one", isBackground: true })
		const queued = manager.spawn(fakePi(), fakeCtx(), "Explore", "two", { description: "two", isBackground: true })
		expect(manager.getRecord(queued)?.status).toBe("queued")

		let queuedSettled = false
		let unknownSettled = false
		void manager.whenSettled(queued).then(() => {
			queuedSettled = true
		})
		void manager.whenSettled("no-such-agent").then(() => {
			unknownSettled = true
		})
		await Promise.resolve()
		await Promise.resolve()
		expect({ queuedSettled, unknownSettled }).toEqual({ queuedSettled: true, unknownSettled: true })

		manager.abort(queued)
		manager.abort(running)
		run.resolve({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: true,
			steered: false,
		})
		await manager.whenSettled(running)
	})

	it("clears registered runner inactivity cleanup during dispose as a hard fallback", () => {
		const runnerCleanup = vi.fn()
		mockRunAgent.mockImplementationOnce((_ctx, _type, _prompt, options) => {
			options.onRuntimeCleanupRegistered?.(runnerCleanup)
			return new Promise<never>(() => {})
		})
		manager = new AgentManager()
		manager.spawn(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			isBackground: true,
		})

		manager.dispose()

		expect(runnerCleanup).toHaveBeenCalledTimes(1)
		manager = undefined
	})
})

describe("AgentManager visibility", () => {
	it("stores system visibility on queued records", () => {
		const manager = new AgentManager(undefined, 0)
		try {
			const first = manager.spawn(fakePi(), fakeCtx(), "General-Purpose", "one", {
				description: "visible agent",
				isBackground: true,
			})
			const second = manager.spawn(fakePi(), fakeCtx(), "General-Purpose", "two", {
				description: "system agent",
				isBackground: true,
				visibility: "system",
			})

			expect(manager.getRecord(first)?.visibility).toBe("user")
			expect(manager.getRecord(second)?.visibility).toBe("system")
			expect(manager.getRecord(second)?.status).toBe("queued")
		} finally {
			manager.dispose()
		}
	})
})

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } {
	let resolve!: (value: T) => void
	let reject!: (reason?: unknown) => void
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

async function expectStillPending(promise: Promise<unknown>): Promise<void> {
	let settled = false
	promise.then(() => {
		settled = true
	})
	await Promise.resolve()
	expect(settled).toBe(false)
}

describe("AgentManager abort of queued work", () => {
	afterEach(() => {
		vi.clearAllMocks()
	})

	const runUntilAborted = () =>
		mockRunAgent.mockImplementation(async (_ctx, _type, _prompt, options) => {
			const signal = options?.signal
			if (!signal) throw new Error("expected abort signal")
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
			return {
				responseText: "stopped",
				session: { dispose: vi.fn() } as unknown as AgentSession,
				aborted: false,
				steered: false,
			}
		})

	it("reports completion once for a stopped queued agent", async () => {
		runUntilAborted()
		const onComplete = vi.fn()
		const manager = new AgentManager(onComplete, 1)
		try {
			const running = manager.spawn(fakePi(), fakeCtx(), "Explore", "one", { description: "one", isBackground: true })
			const queued = manager.spawn(fakePi(), fakeCtx(), "Explore", "two", { description: "two", isBackground: true })
			expect(manager.getRecord(queued)?.status).toBe("queued")

			expect(manager.abort(queued)).toBe(true)
			expect(onComplete).toHaveBeenCalledTimes(1)
			expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ id: queued, status: "stopped" }))

			// Freeing the slot must not start the stopped record or report it again.
			manager.abort(running)
			await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(2))
			expect(mockRunAgent).toHaveBeenCalledTimes(1)
			expect(onComplete.mock.calls.map(([r]) => r.id)).toEqual([queued, running])
		} finally {
			manager.dispose()
		}
	})

	it("closes a smart-join group with a full notice when its queued member is stopped", async () => {
		runUntilAborted()
		const deliver = vi.fn()
		const groupJoin = new GroupJoinManager(deliver, 30_000)
		const manager = new AgentManager((record) => groupJoin.onAgentComplete(record), 2)
		try {
			const ids = ["a", "b", "c"].map((d) =>
				manager.spawn(fakePi(), fakeCtx(), "Explore", d, { description: d, isBackground: true }),
			)
			expect(manager.getRecord(ids[2])?.status).toBe("queued")
			groupJoin.registerGroup("batch-1", ids)

			for (const id of ids) manager.abort(id)

			await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1))
			const [records, partial] = deliver.mock.calls[0]
			expect(partial).toBe(false)
			expect(records.map((r: AgentRecord) => r.id).sort()).toEqual([...ids].sort())
		} finally {
			manager.dispose()
		}
	})
})

describe("AgentManager detachToBackground", () => {
	it("returns true and marks agent as background when detachResolver is set", () => {
		mockRunAgent.mockImplementationOnce(() => new Promise<never>(() => {}))
		const manager = new AgentManager()
		const id = manager.spawn(fakePi(), fakeCtx(), "Explore", "test", {
			description: "test",
			isBackground: false,
		})
		const record = manager.getRecord(id)
		expect(record).toBeDefined()
		if (!record) {
			manager.dispose()
			return
		}
		expect(record.isBackground).toBe(false)

		// Set detachResolver (as spawnRemoteAgentFn / Agent tool does)
		let detached = false
		record.detachResolver = () => {
			detached = true
		}

		const result = manager.detachToBackground(id)
		expect(result).toBe(true)
		expect(detached).toBe(true)
		expect(record.isBackground).toBe(true)
		expect(record.detachResolver).toBeUndefined()

		manager.dispose()
	})

	it("returns false when detachResolver is not set", () => {
		mockRunAgent.mockImplementationOnce(() => new Promise<never>(() => {}))
		const manager = new AgentManager()
		const id = manager.spawn(fakePi(), fakeCtx(), "Explore", "test", {
			description: "test",
			isBackground: false,
		})

		expect(manager.detachToBackground(id)).toBe(false)

		manager.dispose()
	})

	it("returns false for a non-running agent", async () => {
		mockRunAgent.mockResolvedValueOnce({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		const manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "test", {
			description: "test",
		})

		// Agent has completed — detach should fail
		expect(manager.detachToBackground(record.id)).toBe(false)
	})
})

describe("AgentManager remote git credential resolution", () => {
	let manager: AgentManager | undefined

	afterEach(() => {
		manager?.dispose()
		manager = undefined
		vi.clearAllMocks()
	})

	function fakeRemoteCtx(mode: "tui" | "rpc" = "tui"): ExtensionContext {
		return createContext({
			cwd: "/work/myrepo",
			mode,
			ui: { custom: vi.fn() },
			sessionManager: { getSessionId: () => "parent-test-session" },
		})
	}

	beforeEach(() => {
		// Default mocks for remote path
		mockResolveClonePlan.mockResolvedValue({
			url: "git@gitlab.com:team/repo.git",
			httpsUrl: "https://gitlab.com/team/repo.git",
			branch: "main",
		})
		mockResolveGitToken.mockResolvedValue(undefined)
		mockListWorkspaces.mockResolvedValue([])
		mockLoadWorkspaceFile.mockReturnValue(undefined)
		mockRunRemoteAgent.mockResolvedValue({
			responseText: "done",
			stopReason: "end_turn",
			remoteSession: {
				workspaceId: "ws-1",
				sessionName: "acp-test",
				wsUrl: "wss://worker.example.com",
				host: "worker.example.com",
				cwd: "/home/sandbox/acp-test",
			},
		})
	})

	it("resolves git credential from cached token without prompting", async () => {
		mockResolveGitToken.mockResolvedValue("glpat-cached-token")
		manager = new AgentManager()

		const record = await manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "test", {
			description: "test",
			remote: true,
		})

		expect(record.status).toBe("completed")
		// resolveGitToken was called with the host extracted from httpsUrl
		expect(mockResolveGitToken).toHaveBeenCalledWith("gitlab.com", expect.any(Function), expect.any(Function))
		// gitCredential was forwarded to runRemoteAgent
		expect(mockRunRemoteAgent).toHaveBeenCalledWith(
			expect.anything(),
			expect.any(String),
			expect.objectContaining({
				gitCredential: { host: "gitlab.com", token: "glpat-cached-token" },
			}),
		)
	})

	it("forwards the kimchi_workspace.yaml spec to runRemoteAgent when minting a workspace", async () => {
		mockLoadWorkspaceFile.mockReturnValue({
			resources: { cpu: " 500m ", pvcSize: "20Gi" },
			dependencies: ["jq"],
			egressPolicy: { denyByDefault: false },
		})
		manager = new AgentManager()

		await manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "test", {
			description: "test",
			remote: true,
		})

		// No name-matched workspace (listWorkspaces → []) → mint → spec rides.
		// Outer whitespace trimmed by the real validator; other sections verbatim.
		expect(mockRunRemoteAgent).toHaveBeenCalledWith(
			expect.anything(),
			expect.any(String),
			expect.objectContaining({
				spec: {
					resources: { cpu: "500m", pvcSize: "20Gi" },
					dependencies: ["jq"],
					egressPolicy: { denyByDefault: false },
				},
			}),
		)
		expect(mockRunRemoteAgent.mock.calls[0][2]).not.toHaveProperty("resources")
	})

	it("tags the remote session with the parent (local) session id for sandbox log correlation", async () => {
		manager = new AgentManager()

		await manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "test", {
			description: "test",
			remote: true,
		})

		expect(mockRunRemoteAgent).toHaveBeenCalledWith(
			expect.anything(),
			expect.any(String),
			expect.objectContaining({ tags: { [SESSION_TAG_PARENT_SESSION_ID]: "parent-test-session" } }),
		)
	})

	it("broken kimchi_workspace.yaml surfaces as an agent error and never starts a remote run", async () => {
		mockLoadWorkspaceFile.mockImplementation(() => {
			throw new WorkspaceFileError(
				"Could not parse /work/myrepo/kimchi_workspace.yaml: bad indentation",
				"/work/myrepo/kimchi_workspace.yaml",
			)
		})
		manager = new AgentManager()

		const record = await manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "test", {
			description: "test",
			remote: true,
		})

		expect(record.status).toBe("error")
		expect(record.error).toContain("Could not parse /work/myrepo/kimchi_workspace.yaml")
		expect(mockRunRemoteAgent).not.toHaveBeenCalled()
	})

	it("does not forward a spec when a name-matched workspace is reused", async () => {
		mockLoadWorkspaceFile.mockReturnValue({ resources: { cpu: "500m" } })
		mockListWorkspaces.mockResolvedValue([
			{ id: "ws-existing", name: "myrepo", createdAt: new Date(), lastActivityAt: new Date(), status: "active" },
		])
		manager = new AgentManager()

		const record = await manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "test", {
			description: "test",
			remote: true,
		})

		expect(record.status).toBe("completed")
		expect(mockLoadWorkspaceFile).not.toHaveBeenCalled()
		expect(mockRunRemoteAgent.mock.calls[0][2]).not.toHaveProperty("spec")
	})

	it("passes undefined gitCredential when no token is resolved (non-interactive mode)", async () => {
		mockResolveGitToken.mockResolvedValue(undefined)
		manager = new AgentManager()

		await manager.spawnAndWait(fakePi(), fakeRemoteCtx("rpc"), "Explore", "test", {
			description: "test",
			remote: true,
		})

		// gitCredential should be undefined (no cached token, non-interactive)
		expect(mockRunRemoteAgent).toHaveBeenCalledWith(
			expect.anything(),
			expect.any(String),
			expect.objectContaining({
				gitCredential: undefined,
			}),
		)
	})

	it("proceeds without gitDetails when resolveClonePlan throws", async () => {
		mockResolveClonePlan.mockRejectedValue(new Error("not a git repo"))
		manager = new AgentManager()

		await manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "test", {
			description: "test",
			remote: true,
		})

		expect(mockResolveGitToken).not.toHaveBeenCalled()
		expect(mockRunRemoteAgent).toHaveBeenCalledWith(
			expect.anything(),
			expect.any(String),
			expect.objectContaining({
				gitDetails: undefined,
				gitCredential: undefined,
			}),
		)
	})

	it("preserves gitDetails but sets gitCredential undefined when resolveGitCredential throws", async () => {
		mockResolveGitToken.mockRejectedValue(new Error("prompt rejected"))
		manager = new AgentManager()

		await manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "test", {
			description: "test",
			remote: true,
		})

		// gitDetails is preserved — the clone plan is not lost
		expect(mockRunRemoteAgent).toHaveBeenCalledWith(
			expect.anything(),
			expect.any(String),
			expect.objectContaining({
				gitDetails: expect.objectContaining({ repo: "https://gitlab.com/team/repo.git" }),
				gitCredential: undefined,
			}),
		)
	})
})

describe("AgentManager remote stale-session resilience", () => {
	let manager: AgentManager | undefined

	afterEach(() => {
		manager?.dispose()
		manager = undefined
		vi.clearAllMocks()
	})

	beforeEach(() => {
		// Default mocks for the remote path (mirrors the git-credential describe)
		mockResolveClonePlan.mockResolvedValue({
			url: "git@gitlab.com:team/repo.git",
			httpsUrl: "https://gitlab.com/team/repo.git",
			branch: "main",
		})
		mockResolveGitToken.mockResolvedValue(undefined)
		mockListWorkspaces.mockResolvedValue([])
		mockLoadWorkspaceFile.mockReturnValue(undefined)
		mockRunRemoteAgent.mockResolvedValue({
			responseText: "done",
			stopReason: "end_turn",
			remoteSession: {
				workspaceId: "ws-1",
				sessionName: "acp-test",
				wsUrl: "wss://worker.example.com",
				host: "worker.example.com",
				cwd: "/home/sandbox/acp-test",
			},
		})
	})

	it("retires a foreground plain remote session after reading its result", async () => {
		manager = new AgentManager()
		const record = await manager.spawnAndWait(fakePi(), fakeCtx(), "Explore", "test", {
			description: "test",
			remote: true,
		})
		expect(record.status).toBe("completed")
		expect(deleteRemoteSession).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ token: "test-key" }),
			expect.anything(),
		)
	})

	it("completes with the captured session facts when the ctx goes stale mid workspace lookup", async () => {
		// Suspend the workspace lookup so the remote run is in flight when the
		// session is replaced: every post-lookup ctx read (cwd, session id, ui,
		// mode) must come from the entry-time captures taken while the runtime
		// was fresh, or the live run dies on a stale read.
		let releaseWorkspaces!: (list: Awaited<ReturnType<typeof listWorkspaces>>) => void
		const workspacesGate = new Promise<Awaited<ReturnType<typeof listWorkspaces>>>((resolve) => {
			releaseWorkspaces = resolve
		})
		mockListWorkspaces.mockReturnValueOnce(workspacesGate)

		const live = createLiveContext({
			cwd: "/work/myrepo",
			mode: "tui",
			sessionManager: { getSessionId: () => "parent-test-session" },
		})
		expect(live.ctx.sessionManager.getSessionFile()).toBeUndefined()
		manager = new AgentManager()

		const runPromise = manager.spawnAndWait(fakePi(), live.ctx, "Explore", "test", {
			description: "test",
			remote: true,
		})

		// Session replaced/forked while the lookup pends — every later ctx
		// property read throws (Pi's assertActive, simulated by the live mock).
		live.invalidate()
		releaseWorkspaces([])

		const record = await runPromise
		// The run completes instead of erroring on a stale ctx read.
		expect(record.status).toBe("completed")
		expect(record.error).toBeUndefined()
		// runRemoteAgent received the entry-time captures, not a live read.
		expect(mockRunRemoteAgent).toHaveBeenCalledWith(
			expect.anything(),
			expect.any(String),
			expect.objectContaining({
				localPath: "/work/myrepo",
				workspaceName: "myrepo",
				tags: { [SESSION_TAG_PARENT_SESSION_ID]: "parent-test-session" },
			}),
		)
	})
})

describe("AgentManager remote stopReason mapping", () => {
	let manager: AgentManager | undefined

	afterEach(() => {
		manager?.dispose()
		manager = undefined
		vi.clearAllMocks()
	})

	function fakeRemoteCtx(): ExtensionContext {
		return createContext({
			cwd: "/work/myrepo",
			sessionManager: { getSessionId: () => "parent-test-session" },
		})
	}

	const remoteSession = {
		workspaceId: "ws-1",
		sessionName: "acp-test",
		wsUrl: "wss://worker.example.com",
		host: "worker.example.com",
		cwd: "/home/sandbox/acp-test",
	}

	beforeEach(() => {
		// Skip git clone planning — not relevant to stopReason mapping.
		mockResolveClonePlan.mockRejectedValue(new Error("not a git repo"))
	})

	it("marks a failed recovery as an error — no completion dropdown on an unknown result", async () => {
		// Regression: the run finished during a disconnect and the replay could
		// not recover the result. Previously "recovery_failed" read as
		// "completed", showing the Review/Sync dropdown on an unknown result.
		mockRunRemoteAgent.mockResolvedValue({
			responseText: "(remote agent completed during disconnect; the result could not be recovered — …)",
			stopReason: "recovery_failed",
			remoteSession,
			recoveryNote: "Recovery failed: the replayed session contained no final assistant message.",
		})
		manager = new AgentManager()

		const record = await manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "test", {
			description: "test",
			remote: true,
		})

		expect(record.status).toBe("error")
		expect(record.error).toContain("could not be recovered")
		// The recovery note is preserved for the failure UX / steer message.
		expect(record.recoveryNote).toContain("Recovery failed")
	})

	it("marks non-whitelisted stop reasons as errors, not completions", async () => {
		// ACP can resolve a prompt with "refusal", "max_tokens",
		// "max_turn_requests", or a custom "error" — none of these mean the
		// plan was executed. Previously anything but "cancelled" read as
		// "completed" and triggered the completion dropdown.
		for (const stopReason of ["refusal", "max_tokens", "max_turn_requests", "error"]) {
			mockRunRemoteAgent.mockResolvedValue({
				responseText: "irrelevant",
				stopReason,
				remoteSession,
			})
			manager?.dispose()
			manager = new AgentManager()

			const record = await manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "test", {
				description: "test",
				remote: true,
			})

			expect(record.status, `stopReason ${stopReason}`).toBe("error")
			expect(record.error, `stopReason ${stopReason}`).toContain(stopReason)
		}
	})

	it("still treats end_turn and recovered as completed (reconnect flow unaffected)", async () => {
		for (const stopReason of ["end_turn", "recovered"]) {
			mockRunRemoteAgent.mockResolvedValue({
				responseText: "the result",
				stopReason,
				remoteSession,
			})
			manager?.dispose()
			manager = new AgentManager()

			const record = await manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "test", {
				description: "test",
				remote: true,
			})

			expect(record.status, `stopReason ${stopReason}`).toBe("completed")
			expect(record.result).toBe("the result")
		}
	})

	it("maps a cancelled remote turn to aborted", async () => {
		mockRunRemoteAgent.mockResolvedValue({
			responseText: "",
			stopReason: "cancelled",
			remoteSession,
		})
		manager = new AgentManager()

		const record = await manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "test", {
			description: "test",
			remote: true,
		})

		expect(record.status).toBe("aborted")
	})
})

describe("AgentManager reconnecting lifecycle", () => {
	let manager: AgentManager | undefined

	afterEach(() => {
		manager?.dispose()
		manager = undefined
		vi.clearAllMocks()
	})

	function fakeRemoteCtx(): ExtensionContext {
		return createContext({
			cwd: "/work/myrepo",
			sessionManager: { getSessionId: () => "parent-test-session" },
		})
	}

	const remoteResult = {
		responseText: "done",
		stopReason: "end_turn",
		remoteSession: {
			workspaceId: "ws-1",
			sessionName: "acp-test",
			wsUrl: "wss://worker.example.com",
			host: "worker.example.com",
			cwd: "/home/sandbox/acp-test",
		},
	} satisfies Awaited<ReturnType<typeof runRemoteAgent>>

	/** Spawn a remote agent whose runner is parked until resolveRun fires; options captured for reconnecting signals. */
	async function spawnParkedRemote() {
		type RemoteOpts = Parameters<typeof runRemoteAgent>[2]
		let opts: RemoteOpts | undefined
		let resolveRun: (v: Awaited<ReturnType<typeof runRemoteAgent>>) => void = () => {}
		mockResolveClonePlan.mockRejectedValue(new Error("no repo"))
		mockRunRemoteAgent.mockImplementation(
			(_workspaceId, _prompt, options) =>
				new Promise((resolve) => {
					opts = options
					resolveRun = resolve
				}),
		)
		manager = new AgentManager()
		const done = manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "test", {
			description: "test",
			remote: true,
		})
		await vi.waitFor(() => expect(manager?.listAgents().length).toBe(1))
		await vi.waitFor(() => expect(opts).toBeDefined())
		return { opts: opts as RemoteOpts, resolveRun, done }
	}

	it("keeps a reconnecting agent counted and unpurged until the reattach resolves", async () => {
		const { opts, resolveRun, done } = await spawnParkedRemote()
		const record = manager?.listAgents()[0]
		expect(record?.status).toBe("running")

		opts.onReconnecting?.(true)
		expect(record?.status).toBe("reconnecting")

		// Status line: reconnecting agents are still live work, not "0 agents".
		expect(manager?.getRunningCount()).toBe(1)
		expect(manager?.hasRunning()).toBe(true)

		// Regression: the 60s cleanup sweep deleted reconnecting records (and
		// disposed their session) mid-reattach, making the agent vanish from the
		// widget while the runner kept polling silently.
		;(manager as unknown as { cleanup(): void }).cleanup()
		expect(manager?.listAgents()).toContain(record)
		manager?.clearCompleted()
		expect(manager?.listAgents()).toContain(record)

		opts.onReconnecting?.(false)
		resolveRun(remoteResult)
		expect((await done).status).toBe("completed")
	})

	it("abortAll stops reconnecting agents", async () => {
		const { resolveRun, done } = await spawnParkedRemote()
		const record = manager?.listAgents()[0]
		if (!record?.abortController) throw new Error("record not spawned with abortController")
		const abortSpy = vi.spyOn(record.abortController, "abort")

		record.status = "reconnecting"
		const aborted = manager?.abortAll()

		expect(aborted).toBe(1)
		expect(record?.status).toBe("stopped")
		expect(abortSpy).toHaveBeenCalled()

		// Let the parked runner settle so dispose doesn't see a mid-flight record.
		resolveRun(remoteResult)
		await done.catch(() => {})
	})

	it("honors a parent signal that is already aborted before starting child initialization", () => {
		const manager = new AgentManager()
		const controller = new AbortController()
		controller.abort()
		mockRunAgent.mockImplementationOnce(() => new Promise<never>(() => {}))
		const id = manager.spawn(fakePi(), fakeCtx(), "Explore", "work", {
			description: "already aborted parent",
			signal: controller.signal,
		})
		const record = manager.getRecord(id)
		expect(record?.status).toBe("stopped")
		expect(record?.abortController?.signal.aborted).toBe(true)
		manager.dispose()
	})

	it("abort (single-record path, used by Ctrl+X) stops a reconnecting agent", async () => {
		const { opts, resolveRun, done } = await spawnParkedRemote()
		const record = manager?.listAgents()[0]
		if (!record) throw new Error("record not spawned")

		opts.onReconnecting?.(true)
		expect(record.status).toBe("reconnecting")

		// Previously abort() only accepted "running" — a reconnecting cloud
		// agent (transport reattach in flight) could never be stopped by the
		// user via the single-record kill path.
		expect(manager?.abort(record.id)).toBe(true)
		expect(record.status).toBe("stopped")

		resolveRun(remoteResult)
		await done.catch(() => {})
	})

	it("a late onReconnecting callback never resurrects a stopped record", async () => {
		const { opts, resolveRun, done } = await spawnParkedRemote()
		const record = manager?.listAgents()[0]

		opts.onReconnecting?.(true)
		expect(record?.status).toBe("reconnecting")

		// User aborts while the runner is mid-recovery, and the runner's
		// reattach callback fires afterwards — it must not flip the record
		// back to "running".
		manager?.abortAll()
		expect(record?.status).toBe("stopped")

		opts.onReconnecting?.(false)
		expect(record?.status).toBe("stopped")

		resolveRun(remoteResult)
		await done.catch(() => {})
	})

	it("buildAgentOutcome does not classify a reconnecting record as an error", () => {
		const outcome = buildAgentOutcome({
			status: "reconnecting",
			startedAt: Date.now(),
		} as unknown as AgentRecord)
		// Reconnecting is live, recoverable work — not a failure.
		expect(outcome.reason).not.toBe("error")
		expect(outcome.reason).toBeUndefined()
	})
})

describe("AgentManager git-intent baseline capture", () => {
	let manager: AgentManager | undefined

	afterEach(() => {
		manager?.dispose()
		manager = undefined
		vi.clearAllMocks()
	})

	let uiNotify: ReturnType<typeof vi.fn<ExtensionUIContext["notify"]>> | undefined
	function fakeRemoteCtx(): ExtensionContext {
		uiNotify = vi.fn()
		return createContext({
			cwd: "/work/myrepo",
			ui: { custom: vi.fn(), notify: uiNotify },
			sessionManager: { getSessionId: () => "parent-test-session" },
		})
	}

	const SHA = "11223344556677889900aabbccddee1122334455"
	const META: RemoteSessionMeta = {
		workspaceId: "ws-1",
		sessionName: "acp-test",
		wsUrl: "wss://worker.example.com",
		host: "worker.example.com",
		cwd: "/home/sandbox/acp-test",
	}
	const remoteResult = {
		responseText: "done",
		stopReason: "end_turn",
		remoteSession: META,
	} satisfies Awaited<ReturnType<typeof runRemoteAgent>>

	type RemoteOpts = Parameters<typeof runRemoteAgent>[2]
	type FakeClient = Parameters<NonNullable<RemoteOpts["onReady"]>>[0]
	const fakeAcpClient = { sessionId: "acp-1" } as unknown as FakeClient

	/** Spawn a remote record with the runner parked at runRemoteAgent.
	 *  record.gitWorkflow is planted synchronously by spawn from SpawnOptions,
	 *  so branch override and baseline capture are deterministic without
	 *  sleeping. */
	async function spawnControlledRemote(opts?: { captureError?: boolean; gitWorkflow?: PersistedGitWorkflow }) {
		let capturedOpts: RemoteOpts | undefined
		let resolveRun: (v: Awaited<ReturnType<typeof runRemoteAgent>>) => void = () => {}
		mockResolveClonePlan.mockResolvedValue({
			url: "git@gitlab.com:team/repo.git",
			httpsUrl: "https://gitlab.com/team/repo.git",
			branch: "main",
		})
		mockResolveGitToken.mockResolvedValue(undefined)
		mockListWorkspaces.mockResolvedValue([])
		mockLoadWorkspaceFile.mockReturnValue(undefined)
		mockResolveSandboxGitConnection.mockResolvedValue({
			host: META.host,
			remoteUser: "sandbox",
			cwd: META.cwd,
			credentials: { token: "tok" },
		})
		if (opts?.captureError) {
			mockCaptureBaseline.mockRejectedValue(new Error("ssh unreachable"))
		} else {
			mockCaptureBaseline.mockResolvedValue({ baseSha: SHA, dirtyFiles: ["dirty.ts"] })
		}
		mockRunRemoteAgent.mockImplementation(
			(_workspaceId, _prompt, options) =>
				new Promise((resolve) => {
					capturedOpts = options
					resolveRun = resolve
				}),
		)
		manager = new AgentManager()
		const done = manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "test", {
			description: "test",
			remote: true,
			gitWorkflow: opts?.gitWorkflow,
		})
		await vi.waitFor(() => expect(capturedOpts).toBeDefined())
		const record = manager?.listAgents()[0]
		if (!record) throw new Error("record not registered")
		return { record, opts: capturedOpts as RemoteOpts, resolveRun, done }
	}

	it("overrides the clone branch with the intent branch for git-intent runs", async () => {
		const h = await spawnControlledRemote({ gitWorkflow: { branch: "kimchi/pr-1", baseBranch: "main" } })

		expect(h.opts.gitDetails?.branch).toBe("kimchi/pr-1")

		h.resolveRun(remoteResult)
		await h.done
	})

	it("captures the baseline over SSH at onReady and attaches it to the record", async () => {
		const h = await spawnControlledRemote({ gitWorkflow: { branch: "kimchi/pr-1", baseBranch: "main" } })

		await h.opts.onReady?.(fakeAcpClient, META)

		expect(mockResolveSandboxGitConnection).toHaveBeenCalledWith(
			META,
			expect.objectContaining({ token: "test-key" }),
			expect.objectContaining({ endpoint: undefined }),
		)
		expect(mockCaptureBaseline).toHaveBeenCalledTimes(1)
		expect(h.record.gitWorkflow?.baseSha).toBe(SHA)
		expect(h.record.gitWorkflow?.dirtyFiles).toEqual(["dirty.ts"])
		// The bounded ssh window must be named while it runs (no silent stall)
		// — and the capture gets an explicit per-command timeout.
		expect(uiNotify).toHaveBeenCalledWith(expect.stringContaining("Capturing the pre-run git baseline"), "info")
		expect(mockCaptureBaseline).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ timeoutMs: 45_000 }))

		h.resolveRun(remoteResult)
		await h.done
	})

	it("retries capture once on a ssh-layer 255 (transient proxy stall), then succeeds", async () => {
		// Only SandboxGitError with exitCode 255 triggers the one retry — the
		// classification is typed, not message-matched.
		const h = await spawnControlledRemote({ gitWorkflow: { branch: "kimchi/pr-1", baseBranch: "main" } })
		mockCaptureBaseline.mockRejectedValueOnce(new SandboxGitError(255, "kex_exchange_identification: Connection reset"))

		await h.opts.onReady?.(fakeAcpClient, META)

		expect(mockCaptureBaseline).toHaveBeenCalledTimes(2)
		expect(h.record.gitWorkflow?.baseSha).toBe(SHA)
		h.resolveRun(remoteResult)
		await h.done
	})

	it("does not retry non-ssh-layer failures", async () => {
		const h = await spawnControlledRemote({ gitWorkflow: { branch: "kimchi/pr-1", baseBranch: "main" } })
		mockCaptureBaseline.mockReset().mockRejectedValue(new SandboxGitError(128, "fatal: not a git repository"))

		await h.opts.onReady?.(fakeAcpClient, META)

		expect(mockCaptureBaseline).toHaveBeenCalledTimes(1)
		expect(h.record.gitWorkflow?.baseSha).toBeUndefined()
		h.resolveRun(remoteResult)
		await h.done
	})

	it("skips re-capture on reattach — a post-commit HEAD would poison the diff range", async () => {
		const h = await spawnControlledRemote({ gitWorkflow: { branch: "kimchi/pr-1", baseBranch: "main" } })

		await h.opts.onReady?.(fakeAcpClient, META)
		await h.opts.onReady?.(fakeAcpClient, META)

		expect(mockCaptureBaseline).toHaveBeenCalledTimes(1)

		h.resolveRun(remoteResult)
		await h.done
	})

	it("captures no baseline and keeps the clone branch for plain runs", async () => {
		const h = await spawnControlledRemote()

		await h.opts.onReady?.(fakeAcpClient, META)

		expect(h.opts.gitDetails?.branch).toBe("main")
		expect(mockResolveSandboxGitConnection).not.toHaveBeenCalled()
		expect(mockCaptureBaseline).not.toHaveBeenCalled()

		h.resolveRun(remoteResult)
		await h.done
	})

	it("degrades to a clean completion when baseline capture fails", async () => {
		const h = await spawnControlledRemote({
			captureError: true,
			gitWorkflow: { branch: "kimchi/pr-1", baseBranch: "main" },
		})

		await h.opts.onReady?.(fakeAcpClient, META)
		expect(h.record.gitWorkflow?.baseSha).toBeUndefined()

		h.resolveRun(remoteResult)
		const record = await h.done
		expect(record.status).toBe("completed")
	})
})

describe("AgentManager steer continuation", () => {
	let manager: AgentManager | undefined

	afterEach(() => {
		manager?.dispose()
		manager = undefined
		vi.clearAllMocks()
	})

	function fakeRemoteCtx(): ExtensionContext {
		return createContext({ cwd: "/work/myrepo", ui: { custom: vi.fn() } })
	}

	const CONTINUE_META: RemoteSessionMeta = {
		workspaceId: "ws-123",
		sessionName: "acp-pr0001",
		wsUrl: "wss://worker.example.com",
		host: "worker.example.com",
		cwd: "/home/sandbox/acp-pr0001",
	}

	it("throws when continuation is set without remote: true", () => {
		manager = new AgentManager()
		// The steer prompt assumes sandbox context — defaulting to a LOCAL run
		// would execute it on the user's machine, so spawn must fail fast.
		expect(() =>
			manager?.spawn(fakePi(), fakeRemoteCtx(), "Explore", "steer prompt text", {
				description: "steer without remote",
				continuation: { remoteSession: CONTINUE_META, acpSessionId: "acp-9" },
			}),
		).toThrow(/requires remote: true/)
	})

	it("attaches to the kept session — no workspace listing, no clone, no fresh session", async () => {
		mockContinueRemoteAgent.mockImplementation(async (opts) => {
			await opts.onReady?.({ sessionId: "acp-9" } as never, CONTINUE_META)
			return { responseText: "steered result", stopReason: "end_turn", usage: undefined, remoteSession: CONTINUE_META }
		})
		manager = new AgentManager()

		const record = await manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "steer prompt text", {
			description: "steer: kimchi/fix-login",
			remote: true,
			continuation: { remoteSession: CONTINUE_META, acpSessionId: "acp-9" },
		})

		expect(record.status).toBe("completed")
		expect(record.result).toBe("steered result")
		expect(mockContinueRemoteAgent).toHaveBeenCalledTimes(1)
		expect(mockContinueRemoteAgent.mock.calls[0]?.[0]).toMatchObject({
			credentials: expect.objectContaining({ token: "test-key" }),
			prompt: "steer prompt text",
			acpSessionId: "acp-9",
			remoteSession: CONTINUE_META,
		})
		// The continuation budget: provisioning machinery never runs.
		expect(mockListWorkspaces).not.toHaveBeenCalled()
		expect(mockResolveClonePlan).not.toHaveBeenCalled()
		expect(mockRunRemoteAgent).not.toHaveBeenCalled()
		expect(mockCaptureBaseline).not.toHaveBeenCalled()
		// The record picked up the persisted handles for persistRemoteRunState.
		expect(record.acpSessionId).toBe("acp-9")
		expect(record.remoteSession?.sessionName).toBe("acp-pr0001")
	})

	it("fires onRemoteReady so a new remote_run:state entry gets persisted", async () => {
		let readyInfo: { meta: RemoteSessionMeta; acpSessionId: string } | undefined
		mockContinueRemoteAgent.mockImplementation(async (opts) => {
			await opts.onReady?.({ sessionId: "acp-9" } as never, CONTINUE_META)
			return { responseText: "ok", stopReason: "end_turn", usage: undefined, remoteSession: CONTINUE_META }
		})
		manager = new AgentManager()

		await manager.spawnAndWait(fakePi(), fakeRemoteCtx(), "Explore", "steer", {
			description: "steer",
			remote: true,
			continuation: { remoteSession: CONTINUE_META, acpSessionId: "acp-9" },
			onRemoteReady: (info) => {
				readyInfo = info
			},
		})

		expect(readyInfo).toEqual({ meta: CONTINUE_META, acpSessionId: "acp-9" })
	})
})

describe("AgentManager resumeRemoteRecord", () => {
	let manager: AgentManager | undefined

	beforeEach(() => {
		// Default: no other owner — the resume proceeds to the attach.
		mockIsRemoteSessionConnected.mockResolvedValue(false)
	})

	afterEach(() => {
		manager?.dispose()
		manager = undefined
		vi.clearAllMocks()
	})

	function fakeResumeCtx(): ExtensionContext {
		return createContext({ cwd: "/work/myrepo", ui: { custom: vi.fn() } })
	}

	const state: RemoteRunState = {
		id: "resumed-1",
		description: "cloud: test plan",
		remoteSession: {
			workspaceId: "ws-1",
			sessionName: "acp-resume01",
			wsUrl: "wss://worker.example.com",
			host: "worker.example.com",
			cwd: "/home/sandbox/acp-resume01",
		},
		acpSessionId: "remote-acp-1",
		remoteOrigin: "plan",
		startedAt: 1_000,
		status: "running",
	}

	it("restores a persisted completion in the resumed session without contacting the worker", async () => {
		mockIsRemoteSessionConnected.mockResolvedValue(true)
		const onComplete = vi.fn()
		manager = new AgentManager(onComplete)
		const ctx = createContext()
		expect(
			await manager.resumeRemoteRecord(
				{ ...state, status: "completed", completionPending: true, result: "saved result" },
				ctx,
			),
		).toBe("completed")
		expect(onComplete).toHaveBeenCalledWith(
			expect.objectContaining({ result: "saved result", spawnCtx: ctx, triggersRemoteCompletion: true }),
		)
		expect(mockIsRemoteSessionConnected).not.toHaveBeenCalled()
		expect(mockAttachRemoteAgent).not.toHaveBeenCalled()
	})

	it("completes a resumed remote run through the normal completion path", async () => {
		mockAttachRemoteAgent.mockResolvedValue({
			responseText: "recovered result",
			stopReason: "recovered",
			usage: undefined,
			remoteSession: state.remoteSession,
			recoveryNote: "recovery note",
		})
		manager = new AgentManager()

		await manager.resumeRemoteRecord(state, fakeResumeCtx())
		await manager.getRecord(state.id)?.promise

		const record = manager.getRecord(state.id)
		expect(record?.status).toBe("completed")
		// The cloud display name ("Cloud Agent") comes from the type — a resumed
		// remote run must match a fresh one.
		expect(record?.type).toBe("Remote-Runner")
		expect(record?.result).toBe("recovered result")
		expect(record?.recoveryNote).toBe("recovery note")
		// The record is terminal — the manager is idle again.
		expect(manager.getRunningCount()).toBe(0)
		// The attach used the persisted handles (session/load attaches by id).
		expect(mockAttachRemoteAgent).toHaveBeenCalledWith(expect.objectContaining({ acpSessionId: "remote-acp-1" }))
	})

	it("marks a resolved recovery_failed resume as an error — no completion on an unknown result", async () => {
		// Regression: the engine RESOLVES recovery_failed when the replay held
		// no final message; the resume wiring must route it to an error record
		// (same contract as _runRemote's stopReason whitelist), not completed.
		mockAttachRemoteAgent.mockResolvedValue({
			responseText: "(the remote run finished while kimchi was closed; ...)",
			stopReason: "recovery_failed",
			usage: undefined,
			remoteSession: state.remoteSession,
			recoveryNote: "Recovery failed: no final assistant message.",
		})
		manager = new AgentManager()

		await manager.resumeRemoteRecord(state, fakeResumeCtx())
		await manager.getRecord(state.id)?.promise

		const record = manager.getRecord(state.id)
		expect(record?.status).toBe("error")
		expect(record?.error).toContain("could not be recovered")
		expect(record?.recoveryNote).toContain("Recovery failed")
	})

	it("marks a thrown attach failure (reaped session) as an error", async () => {
		mockAttachRemoteAgent.mockRejectedValue(new Error("remote session no longer exists — result unknown"))
		manager = new AgentManager()

		await manager.resumeRemoteRecord(state, fakeResumeCtx())
		await manager.getRecord(state.id)?.promise

		const record = manager.getRecord(state.id)
		expect(record?.status).toBe("error")
		expect(record?.error).toContain("no longer exists")
	})

	it("detaches remote observation on disposal without cancelling worker work or delivering completion", async () => {
		let finish!: (value: Awaited<ReturnType<typeof attachRemoteAgent>>) => void
		mockAttachRemoteAgent.mockReturnValueOnce(
			new Promise((resolve) => {
				finish = resolve
			}),
		)
		const onComplete = vi.fn()
		manager = new AgentManager(onComplete)
		const live = createLiveContext({ mode: "tui" })
		await manager.resumeRemoteRecord(state, live.ctx)
		const record = manager.getRecord(state.id)
		const pending = record?.promise
		const signal = mockAttachRemoteAgent.mock.calls.at(-1)?.[0].signal
		if (!record?.abortController || !pending || !signal) throw new Error("Expected a remote observation")
		manager.abortAll({ skipRemote: true })
		manager.dispose()
		live.invalidate()

		expect(signal.aborted).toBe(true)
		expect(signal.reason.name).toBe("AcpSessionDetachedError")
		expect(record.abortController.signal.aborted).toBe(false)
		finish({ responseText: "finished after replacement", stopReason: "recovered", remoteSession: state.remoteSession })
		await pending
		expect(onComplete).not.toHaveBeenCalled()
	})

	it("spares remote records in abortAll({skipRemote: true}) but stops them on a plain abortAll", async () => {
		// The attach never settles — the resumed run stays "running".
		mockAttachRemoteAgent.mockReturnValue(new Promise(() => {}))
		manager = new AgentManager()
		await manager.resumeRemoteRecord(state, fakeResumeCtx())
		const record = manager.getRecord(state.id)
		expect(record?.status).toBe("running")

		// Process shutdown: the remote run keeps going on the worker.
		expect(manager.abortAll({ skipRemote: true })).toBe(0)
		expect(record?.status).toBe("running")

		// An explicit kill still stops it.
		expect(manager.abortAll()).toBe(1)
		expect(record?.status).toBe("stopped")
	})

	it("skips the attach when another kimchi session already holds the remote session", async () => {
		mockIsRemoteSessionConnected.mockResolvedValue(true)
		manager = new AgentManager()

		const outcome = await manager.resumeRemoteRecord(state, fakeResumeCtx())

		expect(outcome).toBe("already-watched")
		// No attach, no record, no background slot consumed.
		expect(mockAttachRemoteAgent).not.toHaveBeenCalled()
		expect(manager.getRecord(state.id)).toBeUndefined()
		expect(manager.getRunningCount()).toBe(0)
	})

	it("disconnects a completed run removed before session shutdown", async () => {
		manager = new AgentManager()
		await manager.resumeRemoteRecord(
			{ ...state, status: "completed", completionPending: true, result: "done" },
			createContext(),
		)
		manager.clearCompleted()
		expect(discardLiveKeptAcpClient).toHaveBeenCalledWith(state.remoteSession)
		expect(manager.listAgents()).toEqual([])
	})

	it("restores the persisted gitWorkflow onto the resumed record", async () => {
		mockAttachRemoteAgent.mockResolvedValue({
			responseText: "recovered result",
			stopReason: "recovered",
			usage: undefined,
			remoteSession: state.remoteSession,
			recoveryNote: undefined,
		})
		manager = new AgentManager()
		const prState: RemoteRunState = {
			...state,
			gitWorkflow: { branch: "kimchi/pr-1", baseBranch: "main", baseSha: "a".repeat(40), dirtyFiles: ["a.ts"] },
		}

		await manager.resumeRemoteRecord(prState, fakeResumeCtx())
		await manager.getRecord(prState.id)?.promise

		expect(manager.getRecord(prState.id)?.gitWorkflow?.branch).toBe("kimchi/pr-1")
		expect(manager.getRecord(prState.id)?.gitWorkflow?.baseSha).toBe("a".repeat(40))
	})
})

describe("AgentManager session hand-off", () => {
	// Sibling of the "AgentManager" describe — its afterEach does not apply here.
	afterEach(() => {
		vi.clearAllMocks()
	})

	it("moves a running background agent A→B: completion lands in B, ids unchanged", async () => {
		const runResult = deferred<Awaited<ReturnType<typeof runAgent>>>()
		mockRunAgent.mockImplementationOnce(() => runResult.promise)

		let completionsInB = 0
		const a = new AgentManager()
		const id = a.spawn(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			isBackground: true,
		})
		const recordA = a.getRecord(id)

		const { records, queued } = a.extractRunningLocal()
		a.dispose()
		expect(queued).toEqual([])
		expect(records).toHaveLength(1)
		expect(records[0]).toBe(recordA)
		// extraction removes the record without aborting it — and dispose()
		// afterwards must not have killed its (mock) session
		expect(a.getRecord(id)).toBeUndefined()

		const b = new AgentManager(() => {
			completionsInB++
		})
		b.adoptRecords(records, queued, new Set(), fakePi(), fakeCtx())
		expect(b.getRecord(id)).toBe(recordA)
		expect(b.getRunningCount()).toBe(1)

		runResult.resolve({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		await vi.waitFor(() => expect(completionsInB).toBe(1))
		expect(b.getRecord(id)?.status).toBe("completed")
		expect(b.getRecord(id)?.result).toBe("done")
		expect(b.getRunningCount()).toBe(0)

		// exactly one completion — the outgoing manager's settle chain (disposed)
		// must not produce a second one
		await new Promise((r) => setTimeout(r, 20))
		expect(completionsInB).toBe(1)
		b.dispose()
	})

	it("re-queues a queued agent under the adopting manager and starts it when a slot frees", async () => {
		const firstRun = deferred<Awaited<ReturnType<typeof runAgent>>>()
		let call = 0
		mockRunAgent.mockImplementation(() =>
			call++ === 0
				? firstRun.promise
				: Promise.resolve({
						responseText: "second",
						session: { dispose: vi.fn() } as unknown as AgentSession,
						aborted: false,
						steered: false,
					}),
		)

		const a = new AgentManager(undefined, 1)
		const id1 = a.spawn(fakePi(), fakeCtx(), "Explore", "one", { description: "one", isBackground: true })
		const id2 = a.spawn(fakePi(), fakeCtx(), "Explore", "two", { description: "two", isBackground: true })
		expect(a.getRecord(id1)?.status).toBe("running")
		expect(a.getRecord(id2)?.status).toBe("queued")

		const { records, queued } = a.extractRunningLocal()
		a.dispose()
		expect(records.map((r) => r.id).sort()).toEqual([id1, id2].sort())
		expect(queued).toHaveLength(1)
		expect(queued[0]?.id).toBe(id2)
		expect(queued[0]?.prompt).toBe("two")

		let completions = 0
		const b = new AgentManager(() => {
			completions++
		}, 1)
		const ctxB = fakeCtx()
		b.adoptRecords(records, queued, new Set(), fakePi(), ctxB)
		// cap 1: the queued agent must not start while the adopted run holds the slot
		expect(b.getRecord(id2)?.status).toBe("queued")
		expect(mockRunAgent).toHaveBeenCalledTimes(1)

		firstRun.resolve({
			responseText: "first done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		await vi.waitFor(() => expect(completions).toBe(2))
		expect(b.getRecord(id1)?.status).toBe("completed")
		expect(b.getRecord(id2)?.status).toBe("completed")
		// the queued agent re-spawned against a pinned copy of B's ctx (not B's raw ctx)
		expect(mockRunAgent.mock.calls[1]?.[0]).not.toBe(ctxB)
		b.dispose()
	})

	it("extracts only running local work: terminal, transient, and remote records stay behind", () => {
		const a = new AgentManager()
		const transientId = a.registerTransient("preparing workspace")

		const runResult = deferred<Awaited<ReturnType<typeof runAgent>>>()
		mockRunAgent.mockImplementation(() => runResult.promise)
		const runningId = a.spawn(fakePi(), fakeCtx(), "Explore", "running", {
			description: "running",
			isBackground: true,
		})
		// A remote-looking running record: remote runs survive session
		// replacement via remote_run:state persistence instead of the hand-off.
		const remoteId = a.spawn(fakePi(), fakeCtx(), "Explore", "remote", {
			description: "remote",
			isBackground: true,
		})
		const remoteRecord = a.getRecord(remoteId)
		if (!remoteRecord) throw new Error("remote record missing")
		remoteRecord.remote = true

		const { records, queued } = a.extractRunningLocal()
		expect(records.map((r) => r.id)).toEqual([runningId])
		expect(queued).toEqual([])
		// non-extracted records stay owned by the outgoing manager until it disposes
		expect(a.getRecord(transientId)).toBeDefined()
		expect(a.getRecord(remoteId)).toBeDefined()
		runResult.resolve({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		a.dispose()
	})

	it("delivers the completion of a run that settles between extract and adoption", async () => {
		const runResult = deferred<Awaited<ReturnType<typeof runAgent>>>()
		mockRunAgent.mockImplementationOnce(() => runResult.promise)

		const a = new AgentManager()
		const id = a.spawn(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			isBackground: true,
		})
		const { records, queued } = a.extractRunningLocal()
		a.dispose()

		// The run settles in the staging gap: the outgoing manager's chain
		// suppresses its completion (disposed) and its finally clears
		// record.promise, so there is nothing to re-wrap at adoption.
		runResult.resolve({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		await new Promise((r) => setTimeout(r, 20))
		expect(records[0]?.status).toBe("completed")
		expect(records[0]?.promise).toBeUndefined()

		let completionsInB = 0
		const b = new AgentManager(() => {
			completionsInB++
		})
		b.adoptRecords(records, queued, new Set(), fakePi(), fakeCtx())

		// the adoption-side settle fires exactly once
		expect(completionsInB).toBe(1)
		expect(b.getRecord(id)?.status).toBe("completed")
		await new Promise((r) => setTimeout(r, 20))
		expect(completionsInB).toBe(1)
		b.dispose()
	})

	it.each([
		false,
		true,
	])("finalizes a yielded foreground run in the adopting manager (settleGap=%s)", async (settleInGap) => {
		const runResult = deferred<Awaited<ReturnType<typeof runAgent>>>()
		mockRunAgent.mockImplementationOnce(() => runResult.promise)
		const a = new AgentManager()
		const id = a.spawn(fakePi(), fakeCtx(), "Explore", "inspect", { description: "inspect" })
		const record = a.getRecord(id)
		if (!record) throw new Error("record missing")
		record.foregroundCompletionPending = true

		const { records, queued } = a.extractRunningLocal()
		a.dispose()
		if (settleInGap) {
			runResult.resolve({
				responseText: "done",
				session: { dispose: vi.fn() } as unknown as AgentSession,
				aborted: false,
				steered: false,
			})
			await vi.waitFor(() => expect(record.promise).toBeUndefined())
		}

		const onComplete = vi.fn()
		const b = new AgentManager(onComplete)
		b.adoptRecords(records, queued, new Set(), fakePi(), fakeCtx())
		if (!settleInGap) {
			runResult.resolve({
				responseText: "done",
				session: { dispose: vi.fn() } as unknown as AgentSession,
				aborted: false,
				steered: false,
			})
		}

		await vi.waitFor(() => expect(onComplete).toHaveBeenCalledWith(record))
		expect(onComplete).toHaveBeenCalledTimes(1)
		expect(record.isBackground).toBe(false)
		expect(record.foregroundCompletionPending).toBe(false)
		b.dispose()
	})

	it("does not notify for a mid-resume record that settles in the gap (resume never fires onComplete)", async () => {
		const runResult = deferred<Awaited<ReturnType<typeof runAgent>>>()
		mockRunAgent.mockImplementationOnce(() => runResult.promise)

		const a = new AgentManager()
		const id = a.spawn(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			isBackground: true,
		})
		// Simulate resume-in-flight at extract time: the record carries the
		// isBackground flag but its delivery surface is the continuation's
		// record mutation, not a completion notification.
		const { records, queued, midResumeIds } = a.extractRunningLocal()
		midResumeIds.add(id)
		a.dispose()

		runResult.resolve({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		await new Promise((r) => setTimeout(r, 20))
		expect(records[0]?.status).toBe("completed")

		let completionsInB = 0
		const b = new AgentManager(() => {
			completionsInB++
		})
		b.adoptRecords(records, queued, midResumeIds, fakePi(), fakeCtx())

		expect(completionsInB).toBe(0)
		expect(b.getRecord(id)?.status).toBe("completed")
		b.dispose()
	})

	it("wires foreground adopted records so a later detach cannot wedge the slot (bug-hunt F1 probe)", async () => {
		const runResult = deferred<Awaited<ReturnType<typeof runAgent>>>()
		mockRunAgent.mockImplementationOnce(() => runResult.promise)

		let completionsInB = 0
		const a = new AgentManager()
		// Foreground run alive at extract time (the Agent tool's wait path sets
		// detachResolver on the shared record — it survives the hand-off).
		const id = a.spawn(fakePi(), fakeCtx(), "Explore", "inspect", { description: "inspect" })
		const record = a.getRecord(id)
		if (!record) throw new Error("record missing")
		record.detachResolver = () => {}

		const { records, queued } = a.extractRunningLocal()
		a.dispose()

		const b = new AgentManager(() => {
			completionsInB++
		}, 1)
		b.adoptRecords(records, queued, new Set(), fakePi(), fakeCtx())

		// Ctrl+B in the branched session: detachToBackground flips isBackground
		// and occupies the (cap 1) slot.
		expect(b.detachToBackground(id)).toBe(true)

		runResult.resolve({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		await vi.waitFor(() => expect(completionsInB).toBe(1))

		// Slot accounting must be balanced: a fresh background spawn starts
		// immediately instead of queueing behind a leaked slot.
		const run2 = deferred<Awaited<ReturnType<typeof runAgent>>>()
		mockRunAgent.mockImplementationOnce(() => run2.promise)
		const id2 = b.spawn(fakePi(), fakeCtx(), "Explore", "second", {
			description: "second",
			isBackground: true,
		})
		expect(b.getRecord(id2)?.status).toBe("running")

		run2.resolve({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		await vi.waitFor(() => expect(completionsInB).toBe(2))
		b.dispose()
	})

	it("accepts a Ferment worker report after adoption (review C1: submit closure outlives the manager)", async () => {
		const runResult = deferred<Awaited<ReturnType<typeof runAgent>>>()
		mockRunAgent.mockImplementationOnce(() => runResult.promise)

		const a = new AgentManager()
		const id = a.spawn(fakePi(), fakeCtx(), "Builder", "do the step", {
			description: "ferment step",
			isBackground: true,
			taskRef: { kind: "ferment_step", ferment_id: "f", phase_id: "p", step_id: "s" } as never,
		})
		// The closure runAgent received at spawn (holds the record directly).
		const workerReport = (
			mockRunAgent.mock.calls[0]?.[3] as {
				workerReport?: { submit: (report: unknown) => { accepted: boolean }; isAccepted: () => boolean }
			}
		)?.workerReport
		expect(workerReport).toBeDefined()

		// Session replacement: the OLD manager no longer holds the record.
		const { records, queued, midResumeIds } = a.extractRunningLocal()
		a.dispose()
		const b = new AgentManager()
		b.adoptRecords(records, queued, midResumeIds, fakePi(), fakeCtx())

		const res = (workerReport as NonNullable<typeof workerReport>).submit({
			status: "completed",
			summary: "step finished",
			steps_completed: ["one"],
			remaining_steps: [],
		})
		expect(res.accepted).toBe(true) // the pre-fix blocker: false (record gone from old manager)
		expect(b.getRecord(id)?.agentReport).toMatchObject({ attempt_id: 0, submitted_at: expect.any(Number) })
		const reported = workerReport as NonNullable<typeof workerReport>
		expect(reported.isAccepted()).toBe(true)
		runResult.resolve({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		await new Promise((r) => setTimeout(r, 20))
		b.dispose()
	})

	it("mid-resume record in the wrap branch: settles without notifying but frees the slot (C2)", async () => {
		const runResult = deferred<Awaited<ReturnType<typeof runAgent>>>()
		mockRunAgent.mockImplementationOnce(() => runResult.promise)

		const a = new AgentManager()
		const id = a.spawn(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			isBackground: true,
		})
		const { records, queued } = a.extractRunningLocal()
		// The abort→resume race the reviewer traced: original run promise is
		// STILL live while resubmission has already flipped status to running.
		const midResumeIds = new Set([id])
		a.dispose()

		let completionsInB = 0
		const b = new AgentManager(() => {
			completionsInB++
		}, 1)
		b.adoptRecords(records, queued, midResumeIds, fakePi(), fakeCtx())

		runResult.resolve({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		await new Promise((r) => setTimeout(r, 20))
		expect(b.getRecord(id)?.status).toBe("completed")
		expect(completionsInB).toBe(0) // resume() semantics survive replacement: no notification

		// The slot was nevertheless freed — cap 1 must admit a new spawn.
		const run2 = deferred<Awaited<ReturnType<typeof runAgent>>>()
		mockRunAgent.mockImplementationOnce(() => run2.promise)
		const id2 = b.spawn(fakePi(), fakeCtx(), "Explore", "second", {
			description: "second",
			isBackground: true,
		})
		expect(b.getRecord(id2)?.status).toBe("running")
		run2.resolve({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		await new Promise((r) => setTimeout(r, 20))
		b.dispose()
	})

	it("countAbortableBackground counts exactly what abortAll would abort (C3)", () => {
		const m = new AgentManager(() => {}, 1)
		const stay = () => new Promise<never>(() => {})
		mockRunAgent.mockImplementation(stay as never)

		// 1 running local background (occupies the only slot)
		const running = m.spawn(fakePi(), fakeCtx(), "Explore", "one", {
			description: "one",
			isBackground: true,
		})
		// 1 queued background (cap 1, isBackground not yet set on the record)
		const queued = m.spawn(fakePi(), fakeCtx(), "Explore", "two", {
			description: "two",
			isBackground: true,
		})
		expect(m.getRecord(queued)?.status).toBe("queued")
		expect(m.getRecord(queued)?.isBackground).toBeUndefined()

		// A spared remote background run must not count... ; a foreground run must not either.
		const remote = m.getRecord(running)
		expect(m.countAbortableBackground()).toBe(2)
		;(remote as NonNullable<typeof remote>).remote = true
		expect(m.countAbortableBackground()).toBe(1)
		m.spawn(fakePi(), fakeCtx(), "Explore", "three", { description: "three" })
		expect(m.countAbortableBackground()).toBe(1)
		m.dispose()
	})

	it("ignores adoption into a disposed manager", async () => {
		const runResult = deferred<Awaited<ReturnType<typeof runAgent>>>()
		mockRunAgent.mockImplementationOnce(() => runResult.promise)
		const a = new AgentManager()
		const id = a.spawn(fakePi(), fakeCtx(), "Explore", "inspect", {
			description: "inspect",
			isBackground: true,
		})
		const { records, queued } = a.extractRunningLocal()
		a.dispose()

		const b = new AgentManager()
		b.dispose()
		b.adoptRecords(records, queued, new Set(), fakePi(), fakeCtx())
		expect(b.getRecord(id)).toBeUndefined()

		runResult.resolve({
			responseText: "done",
			session: { dispose: vi.fn() } as unknown as AgentSession,
			aborted: false,
			steered: false,
		})
		await new Promise((r) => setTimeout(r, 20))
	})
})
