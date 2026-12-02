import { execFile as execFileCallback } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import type {
	ContextEvent,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { setOrgPolicyForTests } from "../../org-policy.test-utils.js"
import { resetProjectScopeTrustForTests, setProjectScopeTrusted } from "../../project-scope-trust.js"
import { isInCommandReplyScope } from "../../shared/command-reply-scope.js"
import { getToolsForProfile } from "../../shared/planning/tool-catalog.js"
import { discardPendingSession, markSessionPending, markSessionReady } from "../../shared/session-ready.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { createMiniEventBus } from "../__mocks__/mini-event-bus.js"
import { runAsAgentWorker } from "../agent-worker-context.js"
import { clearPermissionModeEnv, getPermissionMode, setPermissionMode } from "../permissions/mode-controller.js"
import { unregisterSessionPermissionFlagController } from "../permissions/mode-controller-registry.js"
import { PERMISSION_EVENTS } from "../permissions/permissions-events.js"
import { markHarnessSteer } from "../steer-marker.js"
import { registerTodosCommand } from "../todos/command.js"
import { TODO_CUSTOM_ENTRY_TYPE } from "../todos/constants.js"
import { __resetTodoStore, applyWriteTodos, GLOBAL_TODO_SCOPE, getTodosForScope } from "../todos/store.js"
import { MARK_TODO_TOOL_NAME, TODO_TOOL_NAMES, UPDATE_TODOS_TOOL_NAME } from "../todos/tool.js"
import { TODO_TOOL_RESULT_SCHEMA_VERSION, type TodoItem } from "../todos/types.js"
import { isFermentV2LoadedAndEnabled, resetFermentV2LoadedForTests } from "./availability.js"
import {
	FERMENT_V2_CONTEXT_MESSAGE_TYPE,
	FERMENT_V2_CONTROL_MESSAGE_TYPE,
	FERMENT_V2_CUSTOM_ENTRY_TYPE,
	FERMENT_V2_PLAN_ONLY_MESSAGE,
	FERMENT_V2_TOOL_NAMES,
	GET_FERMENT_V2_TOOL_NAME,
	RESPOND_TO_FERMENT_V2_FINDING_TOOL_NAME,
	UPDATE_FERMENT_V2_TOOL_NAME,
} from "./constants.js"
import { FERMENT_V2_EVENTS } from "./domain-events.js"
import { evaluateFermentV2 } from "./evaluator.js"
import fermentV2Extension from "./index.js"
import { objectiveFilePath, saveObjectiveFile } from "./objective-file.js"
import { buildApprovedPlanObjective, getFermentV2PlanExecutor } from "./plan-executor.js"
import { DEFAULT_FERMENT_V2_SETTINGS, getFermentV2Settings } from "./settings.js"
import {
	FERMENT_V2_STATUS,
	type FermentV2CompletionConfidence,
	type FermentV2JournalEntry,
	type SessionFermentV2,
} from "./types.js"
import { snapshotWorkspace } from "./workspace.js"

vi.mock("./evaluator.js", () => ({ evaluateFermentV2: vi.fn() }))
vi.mock("./settings.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./settings.js")>()
	return { ...actual, getFermentV2Settings: vi.fn() }
})
vi.mock("./workspace.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./workspace.js")>()
	// Only the baseline snapshot is controllable; every other export stays
	// real so baseline capture and worktree pruning behave as in production.
	return { ...actual, snapshotWorkspace: vi.fn(actual.snapshotWorkspace) }
})

const evaluateFermentV2Mock = vi.mocked(evaluateFermentV2)
const fermentV2SettingsMock = vi.mocked(getFermentV2Settings)
const snapshotWorkspaceMock = vi.mocked(snapshotWorkspace)
const TEST_SESSION_ID = "session-a"
const EVALUATOR_USAGE = {
	input: 10,
	output: 5,
	cacheRead: 2,
	cacheWrite: 1,
	totalTokens: 18,
	costUsd: 0.33,
}
const EVALUATOR_DIAGNOSTICS = {
	durationMs: 123,
	timeoutMs: 600_000,
	providerRequestCount: 1,
	timeoutCount: 0,
	correctionCount: 0,
}

type ExtensionHandler = (event: never, ctx: ExtensionContext) => unknown | Promise<unknown>
type CommandConfig = {
	handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>
	getArgumentCompletions?: (prefix: string) => Array<{ value: string }> | null
}
type ToolConfig = {
	name: string
	description?: string
	promptSnippet?: string
	promptGuidelines?: string[]
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal,
		onUpdate: () => void,
		ctx: ExtensionContext,
	) => Promise<{
		content: Array<{ type: string; text: string }>
		details: Record<string, unknown>
		terminate?: boolean
	}>
}

describe("Ferment V2 loaded marker", () => {
	let agentDir: string
	const savedAgentDir = process.env.KIMCHI_CODING_AGENT_DIR

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "ferment-v2-extension-loaded-"))
		process.env.KIMCHI_CODING_AGENT_DIR = agentDir
		resetFermentV2LoadedForTests()
		resetOrgPolicyForTests()
	})

	afterEach(() => {
		resetFermentV2LoadedForTests()
		resetOrgPolicyForTests()
		if (savedAgentDir === undefined) Reflect.deleteProperty(process.env, "KIMCHI_CODING_AGENT_DIR")
		else process.env.KIMCHI_CODING_AGENT_DIR = savedAgentDir
		rmSync(agentDir, { recursive: true, force: true })
	})

	it("marks Ferment as loaded when the extension runs", () => {
		const harness = createExtensionApi()
		fermentV2Extension(harness.api)
		expect(isFermentV2LoadedAndEnabled()).toBe(true)
	})

	it("does not mark Ferment as loaded in an agent worker", async () => {
		const harness = createExtensionApi()
		await runAsAgentWorker(async () => fermentV2Extension(harness.api))
		expect(isFermentV2LoadedAndEnabled()).toBe(false)
	})
})

describe("Ferment V2 extension", () => {
	let harness: ReturnType<typeof createHarness>
	let cwd: string

	beforeEach(async () => {
		resetFermentV2LoadedForTests()
		__resetTodoStore()
		evaluateFermentV2Mock.mockReset().mockResolvedValue({
			verdict: "continue",
			reason: "More work is required.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		fermentV2SettingsMock.mockReset().mockReturnValue({ ...DEFAULT_FERMENT_V2_SETTINGS })
		cwd = realpathSync(mkdtempSync(join(tmpdir(), "kimchi-v2-edit-")))
		// The harness writes and reads .kimchi/plans objective files in cwd —
		// project-scoped, so trusted for these tests.
		setProjectScopeTrusted(cwd, true)
		harness = createHarness({ cwd })
		await harness.fire("session_start", { type: "session_start", reason: "new" })
	})

	afterEach(async () => {
		resetProjectScopeTrustForTests()
		await harness.fire("session_shutdown", { type: "session_shutdown" })
		resetFermentV2LoadedForTests()
		clearPermissionModeEnv(TEST_SESSION_ID)
		unregisterSessionPermissionFlagController(TEST_SESSION_ID)
		__resetTodoStore()
		vi.restoreAllMocks()
		rmSync(cwd, { recursive: true, force: true })
	})

	it("registers the commands, completions, tools, and empty-state behavior", async () => {
		expect([...harness.commands.keys()]).toEqual(["ferment"])
		expect([...harness.tools.keys()]).toEqual([...FERMENT_V2_TOOL_NAMES])
		expect(harness.tools.get(UPDATE_FERMENT_V2_TOOL_NAME)?.promptGuidelines).toContain(
			"Claim complete only after current evidence proves every requirement is met. Report blocked only when the objective cannot be completed without user or external action after trying viable alternatives; one unavailable preferred tool or check is not a blockage.",
		)
		const updateTool = harness.tools.get(UPDATE_FERMENT_V2_TOOL_NAME)
		expect(
			[updateTool?.description, updateTool?.promptSnippet, ...(updateTool?.promptGuidelines ?? [])].join("\n"),
		).not.toMatch(/\bevaluator\b|independent completion|separate check|after the final todo mutation|only tool call/i)
		expect(
			harness.commands
				.get("ferment")
				?.getArgumentCompletions?.("re")
				?.map((entry) => entry.value),
		).toEqual(["resume"])
		expect(harness.commands.get("ferment")?.getArgumentCompletions?.("ed")?.[0]).toMatchObject({
			value: "edit ",
			label: "edit",
		})

		await harness.command("")
		expect(harness.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("No Ferment is currently set"), "info")

		const result = await harness.tool(GET_FERMENT_V2_TOOL_NAME, {})
		expect(result.details.fermentV2).toBeNull()
	})

	// Regression: `/ferment list` used to create a run with the objective "list".
	it("shows a hint and creates no run for a bare legacy word", async () => {
		await harness.command("  LIST ")

		expect(harness.currentFermentV2()).toBeUndefined()
		expect(harness.appendEntry).not.toHaveBeenCalled()
		expect(harness.sendMessage).not.toHaveBeenCalled()
		expect(harness.ui.confirm).not.toHaveBeenCalled()
		expect(harness.ui.notify).toHaveBeenLastCalledWith(
			expect.stringContaining("/ferment list is a legacy Ferment command. Use /ferment-legacy list."),
			"warning",
		)
	})

	it("sends command replies inside a reply scope for its own session only", async () => {
		const sessionId = harness.ctx.sessionManager.getSessionId()
		const scopes: Array<{ own: boolean; other: boolean }> = []
		harness.ui.notify.mockImplementation(() => {
			scopes.push({ own: isInCommandReplyScope(sessionId), other: isInCommandReplyScope("other-session") })
		})

		await harness.command("")
		await harness.command("pause")
		await harness.command("list")
		await harness.command("do it --tokens")

		expect(harness.ui.notify).toHaveBeenLastCalledWith(
			"Token budget must be a positive number, optionally suffixed with k or m.",
			"warning",
		)
		expect(scopes).toEqual(Array.from({ length: 4 }, () => ({ own: true, other: false })))
		expect(isInCommandReplyScope(sessionId)).toBe(false)
	})

	it("prints the legacy hint in print mode", async () => {
		const headless = createHarness({ hasUI: false })
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		try {
			await headless.command("list")
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("Use /ferment-legacy list."))
			expect(headless.currentFermentV2()).toBeUndefined()
			expect(headless.sendMessage).not.toHaveBeenCalled()
		} finally {
			warn.mockRestore()
		}
	})

	it("shows the hint and starts no run for delete old-auth", async () => {
		const modeBefore = getPermissionMode(TEST_SESSION_ID)
		await harness.command("delete old-auth")

		expect(harness.currentFermentV2()).toBeUndefined()
		expect(harness.sendMessage).not.toHaveBeenCalled()
		expect(getPermissionMode(TEST_SESSION_ID)).toEqual(modeBefore)
		expect(harness.ui.notify).toHaveBeenLastCalledWith(
			expect.stringContaining("Use /ferment-legacy delete old-auth."),
			"warning",
		)
	})

	it("keeps the current run and asks nothing when a legacy word is typed during a run", async () => {
		await harness.command("ship feature A")
		const first = harness.currentFermentV2()
		harness.ui.confirm.mockClear()

		await harness.command("exit")

		expect(harness.ui.confirm).not.toHaveBeenCalled()
		expect(harness.currentFermentV2()).toMatchObject({ id: first?.id, objective: "ship feature A" })
		expect(harness.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("Use /ferment-legacy exit."), "warning")
	})

	it("starts a run when a legacy word is followed by more text", async () => {
		await harness.command("list all todos in the repo")
		expect(harness.currentFermentV2()).toMatchObject({ objective: "list all todos in the repo", status: "active" })
	})

	it("creates a Ferment V2, persists it, and confirms unfinished replacement", async () => {
		await harness.command("ship feature A")
		const first = harness.currentFermentV2()

		expect(first).toMatchObject({ revision: 1, objective: "ship feature A", status: "active" })
		expect(harness.events.emit).toHaveBeenCalledWith(
			FERMENT_V2_EVENTS.STARTED,
			expect.objectContaining({ fermentV2Id: first?.id, revision: 1, status: "active" }),
		)
		expect(harness.events.emit.mock.lastCall?.[1]).not.toHaveProperty("objective")
		expect(harness.appendEntry).toHaveBeenCalledWith(
			FERMENT_V2_CUSTOM_ENTRY_TYPE,
			expect.objectContaining({ op: "put", fermentV2: expect.objectContaining({ id: first?.id }) }),
		)
		expect(harness.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ display: false, details: expect.objectContaining({ revision: 1 }) }),
			{ triggerTurn: true, deliverAs: "steer" },
		)
		expect(harness.sendMessage.mock.lastCall?.[0].content).toContain("leave the settled list visible")
		expect(harness.sendMessage.mock.lastCall?.[0].content).not.toContain("Before other tools")

		harness.ui.confirm.mockResolvedValueOnce(false)
		await harness.command("ship feature B")
		expect(harness.currentFermentV2()?.id).toBe(first?.id)

		harness.ui.confirm.mockResolvedValueOnce(true)
		await harness.command("ship feature B")
		const replacement = harness.currentFermentV2()
		expect(replacement).toMatchObject({ revision: 1, objective: "ship feature B", status: "active" })
		expect(replacement?.id).not.toBe(first?.id)
		const emitted = harness.events.emit.mock.calls.map(([name, payload]) => ({ name, payload }))
		const replacedIndex = emitted.findIndex(
			(call) =>
				call.name === FERMENT_V2_EVENTS.REPLACED &&
				(call.payload as { fermentV2Id?: string }).fermentV2Id === first?.id,
		)
		const startedIndex = emitted.findIndex(
			(call) =>
				call.name === FERMENT_V2_EVENTS.STARTED &&
				(call.payload as { fermentV2Id?: string }).fermentV2Id === replacement?.id,
		)
		expect(replacedIndex).toBeGreaterThanOrEqual(0)
		expect(startedIndex).toBeGreaterThan(replacedIndex)
		expect(emitted[replacedIndex]?.payload).toMatchObject({
			fermentV2Id: first?.id,
			replacementFermentV2Id: replacement?.id,
		})
	})

	it("captures a baseline snapshot of the working tree when a ferment is created in a git repository", async () => {
		await gitForTests(cwd, ["init", "-q"])
		await gitForTests(cwd, ["config", "user.email", "test@example.com"])
		await gitForTests(cwd, ["config", "user.name", "Test"])
		writeFileSync(join(cwd, "tracked.txt"), "tracked\n")
		await gitForTests(cwd, ["add", "-A"])
		await gitForTests(cwd, ["commit", "-q", "-m", "initial"])
		writeFileSync(join(cwd, "untracked.txt"), "untracked\n")

		await harness.command("ship feature A")

		const ferment = harness.currentFermentV2()
		expect(ferment?.baseline?.commit).toMatch(/^[0-9a-f]{40}$/)
		expect(ferment?.baseline?.capturedAt).toBeTruthy()
		// The baseline carries files that were untracked at capture time, and the
		// snapshot left the real index and refs alone.
		const listing = await gitForTests(cwd, ["ls-tree", "-r", "--name-only", ferment?.baseline?.commit ?? ""])
		expect(listing).toContain("untracked.txt")
		expect(await gitForTests(cwd, ["status", "--porcelain=v1"])).toContain("?? untracked.txt")
	})

	it("does not overwrite the replayed session when the baseline capture spans a session switch", async () => {
		await harness.command("session A objective")
		expect(harness.currentFermentV2()).toMatchObject({ objective: "session A objective" })
		harness.appendEntry.mockClear()

		// Hold the replacement command's baseline capture mid-flight: the
		// snapshot is pending while the session underneath it switches.
		let releaseCapture!: () => void
		const captureHeld = new Promise<void>((resolve) => {
			releaseCapture = resolve
		})
		snapshotWorkspaceMock.mockImplementationOnce(async () => {
			await captureHeld
			return undefined
		})
		const commandPromise = harness.command("session B objective")
		await new Promise((resolve) => setTimeout(resolve, 0))

		// A new session starts while the capture is in flight: replaySession
		// switches the extension to that session's (empty) state.
		harness.setSession("session-b", [])
		await harness.fire("session_start", { type: "session_start", reason: "new" })

		releaseCapture()
		await commandPromise

		// The replayed session's state survives: no ferment was journaled into
		// it, no replacement was committed, and the user is told to retry.
		expect(harness.currentFermentV2()).toBeUndefined()
		expect(harness.appendEntry).not.toHaveBeenCalled()
		expect(harness.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/active session changed/i), "warning")
	})

	it("waits for a headless Ferment V2 turn before resolving the command", async () => {
		const headlessHarness = createHarness({ hasUI: false })

		let resolved = false
		const command = headlessHarness.command("ship feature A").then(() => {
			resolved = true
		})
		await vi.waitFor(() => expect(headlessHarness.sendMessage).toHaveBeenCalledOnce())
		expect(resolved).toBe(false)
		expect(headlessHarness.waitForIdle).not.toHaveBeenCalled()

		await headlessHarness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await settleFermentV2(headlessHarness, "unavailable")
		await command
		expect(resolved).toBe(true)
	})

	it("keeps a blocked headless command pending until the accounted turn settles", async () => {
		const headlessHarness = createHarness({ hasUI: false })
		let resolved = false
		const command = headlessHarness.command("ship feature A").then(() => {
			resolved = true
		})
		await vi.waitFor(() => expect(headlessHarness.sendMessage).toHaveBeenCalledOnce())

		await headlessHarness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const result = await headlessHarness.tool(UPDATE_FERMENT_V2_TOOL_NAME, {
			status: "blocked",
			reason: "needs user input",
		})
		expect(result.terminate).toBe(true)
		expect(headlessHarness.currentFermentV2()).toMatchObject({ status: "blocked", tokensUsed: 0 })
		expect(resolved).toBe(false)

		await headlessHarness.fire("turn_end", terminalTurn("stop", { input: 7, output: 3 }))
		expect(resolved).toBe(false)
		expect(headlessHarness.currentFermentV2()).toMatchObject({ status: "blocked", tokensUsed: 10 })
		expect(headlessHarness.branch.at(-1)?.type).toBe("custom")
		expect((headlessHarness.branch.at(-1) as { data: FermentV2JournalEntry }).data).toMatchObject({
			op: "put",
			fermentV2: { status: "blocked", tokensUsed: 10 },
		})

		await headlessHarness.fire("agent_end", { type: "agent_end", messages: [] })
		await headlessHarness.fire("agent_settled", { type: "agent_settled" })
		await command
		expect(resolved).toBe(true)
	})

	it("rejects Ferment V2 creation when required Ferment V2 or Todo tools are unavailable", async () => {
		const headlessHarness = createHarness({ hasUI: false })
		headlessHarness.setActiveTools([])

		await headlessHarness.command("ship feature A")
		expect(headlessHarness.sendMessage).not.toHaveBeenCalled()
		expect(headlessHarness.currentFermentV2()).toBeUndefined()
		expect(headlessHarness.ui.notify).toHaveBeenCalledWith(
			"Ferment requires the Ferment and Todo tools to be enabled before it can run.",
			"warning",
		)
	})

	it("leaves Plan mode before starting from the planning-adhoc tool profile", async () => {
		const planTools = getToolsForProfile("planning-adhoc").map((tool) => tool.name)
		harness.setActiveTools(planTools)
		setPermissionMode(TEST_SESSION_ID, { mode: "plan", initiatedBy: "user", source: "runtime" })

		await harness.command("ship feature A")

		expect(harness.ui.notify).not.toHaveBeenCalledWith(
			"Ferment requires the Ferment and Todo tools to be enabled before it can run.",
			"warning",
		)
		expect(getPermissionMode(TEST_SESSION_ID)).toEqual({ mode: "auto", initiatedBy: "user", source: "runtime" })
		expect(harness.currentFermentV2()).toMatchObject({ objective: "ship feature A", status: "active" })
		expect(harness.sendMessage).toHaveBeenCalled()
	})

	it("pauses an active run when Plan mode becomes active", async () => {
		await harness.command("ship feature A")
		harness.sendMessage.mockClear()
		setPermissionMode(TEST_SESSION_ID, { mode: "plan", initiatedBy: "user", source: "runtime" })
		harness.events.emit(PERMISSION_EVENTS.MODE_CHANGED, {
			from: { mode: "default", initiatedBy: "user", source: "runtime" },
			to: { mode: "plan", initiatedBy: "user", source: "runtime" },
			reason: "user_shift_tab",
		})

		expect(harness.currentFermentV2()).toMatchObject({ objective: "ship feature A", status: "paused" })
		expect(harness.events.emit).toHaveBeenCalledWith(
			FERMENT_V2_EVENTS.PAUSED,
			expect.objectContaining({ status: "paused", reason: "user" }),
		)
		expect(harness.ui.notify).toHaveBeenLastCalledWith(
			"Ferment paused because Plan mode is read-only. Resume it to continue in Auto mode.",
			"info",
		)
		expect(harness.sendMessage).not.toHaveBeenCalled()
	})

	describe("plan-only org policy", () => {
		const PLAN_ONLY = { allowedPermissionModes: { plan: true, default: false, auto: false, yolo: false } }

		afterEach(() => {
			resetOrgPolicyForTests()
		})

		it("refuses to start a run and leaves the mode alone", async () => {
			setPermissionMode(TEST_SESSION_ID, { mode: "plan", initiatedBy: "user", source: "runtime" })
			await setOrgPolicyForTests(PLAN_ONLY)

			await harness.command("build a cache")

			expect(harness.currentFermentV2()).toBeUndefined()
			expect(harness.sendMessage).not.toHaveBeenCalled()
			expect(harness.ui.confirm).not.toHaveBeenCalled()
			expect(harness.ui.notify).toHaveBeenLastCalledWith(FERMENT_V2_PLAN_ONLY_MESSAGE, "warning")
			expect(getPermissionMode(TEST_SESSION_ID)).toEqual({ mode: "plan", initiatedBy: "user", source: "runtime" })
		})

		it("refuses to resume a paused run", async () => {
			await harness.command("ship feature A")
			await harness.command("pause")
			expect(harness.currentFermentV2()?.status).toBe("paused")
			harness.sendMessage.mockClear()
			await setOrgPolicyForTests(PLAN_ONLY)

			await harness.command("resume")

			expect(harness.currentFermentV2()?.status).toBe("paused")
			expect(harness.ui.notify).toHaveBeenLastCalledWith(FERMENT_V2_PLAN_ONLY_MESSAGE, "warning")
			expect(harness.sendMessage).not.toHaveBeenCalled()
		})

		it("shows the policy message on resume for a run that was active when the policy changed", async () => {
			await harness.command("ship feature A")
			expect(harness.currentFermentV2()?.status).toBe("active")
			harness.sendMessage.mockClear()
			await setOrgPolicyForTests(PLAN_ONLY)
			// The org switch clamps the session to plan mode, which pauses the run on bind.
			setPermissionMode(TEST_SESSION_ID, { mode: "plan", initiatedBy: "user", source: "runtime" })

			await harness.command("resume")

			expect(harness.currentFermentV2()?.status).toBe("paused")
			expect(harness.ui.notify).toHaveBeenLastCalledWith(FERMENT_V2_PLAN_ONLY_MESSAGE, "warning")
			expect(harness.sendMessage).not.toHaveBeenCalled()
			await harness.command("resume")
			expect(harness.ui.notify).toHaveBeenLastCalledWith(FERMENT_V2_PLAN_ONLY_MESSAGE, "warning")
		})

		it("does not ask to replace a run", async () => {
			await harness.command("ship feature A")
			const first = harness.currentFermentV2()
			await setOrgPolicyForTests(PLAN_ONLY)

			await harness.command("other goal")

			expect(harness.ui.confirm).not.toHaveBeenCalled()
			expect(harness.currentFermentV2()?.id).toBe(first?.id)
			expect(harness.ui.notify).toHaveBeenLastCalledWith(FERMENT_V2_PLAN_ONLY_MESSAGE, "warning")
		})

		it("does not notify for an approved plan", async () => {
			await setOrgPolicyForTests(PLAN_ONLY)
			const executor = getFermentV2PlanExecutor(harness.pi)
			if (!executor) throw new Error("expected approved-plan executor")

			// The executor wrapper turns a plan-only "unavailable" into a rejection.
			await expect(
				executor(
					{ objective: "Read the plan.", title: "Cache plan", planText: "# Cache plan", planPath: "/tmp/plan.md" },
					harness.ctx,
				),
			).rejects.toThrow("The org policy does not allow Ferment runs in this session.")
			expect(harness.ui.notify).not.toHaveBeenCalled()
			expect(harness.currentFermentV2()).toBeUndefined()
		})
	})

	it("registers an approved-plan executor that starts through the Ferment V2 mutation path", async () => {
		const executor = getFermentV2PlanExecutor(harness.pi)
		if (!executor) throw new Error("expected approved-plan executor")

		const result = await executor(
			{
				objective: 'Read the approved plan at "/tmp/plan.md" before continuing.',
				title: "Cache plan",
				planText: "# Cache plan\n\n## Goal\nShip it.",
				planPath: "/tmp/plan.md",
			},
			harness.ctx,
		)

		expect(result).toBe("started")
		expect(harness.currentFermentV2()).toMatchObject({
			objective: 'Read the approved plan at "/tmp/plan.md" before continuing.',
			presentation: { kind: "approved-plan", title: "Cache plan", planPath: "/tmp/plan.md" },
			status: "active",
		})
		expect(harness.sendMessage.mock.lastCall?.[0]).toMatchObject({
			customType: FERMENT_V2_CONTROL_MESSAGE_TYPE,
			details: expect.objectContaining({ source: "approved_plan" }),
		})
		expect(harness.ui.notify).toHaveBeenLastCalledWith("Plan execution started.", "info")
		expect(JSON.stringify(harness.ui.notify.mock.calls)).not.toMatch(/ferment[- ]v2/i)
		expect(JSON.stringify(harness.ui.confirm.mock.calls)).not.toMatch(/ferment[- ]v2/i)
		expect(harness.ui.setStatus).toHaveBeenLastCalledWith("ferment-v2", "◈ Plan execution: running · Cache plan")
	})

	it.each(["pause", "replace"] as const)("retains a cancelled invocation after Plan mode %s", async (action) => {
		await harness.command("original private objective")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const original = harness.currentFermentV2()
		const { release, settled, signal } = await holdEvaluation(harness)
		harness.events.emit.mockClear()
		if (action === "pause") {
			setPermissionMode(TEST_SESSION_ID, { mode: "plan", initiatedBy: "user", source: "runtime" })
			harness.events.emit(PERMISSION_EVENTS.MODE_CHANGED, { to: { mode: "plan" } })
		} else {
			const executor = getFermentV2PlanExecutor(harness.pi)
			if (!executor) throw new Error("expected approved-plan executor")
			await executor(
				{
					objective: "private replacement objective",
					title: "Private plan title",
					planText: "Private plan contents",
					planPath: "/tmp/private-plan.md",
				},
				harness.ctx,
			)
		}
		expect(signal?.aborted).toBe(true)
		release({
			verdict: "met",
			reason: "private evaluator explanation",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await settled
		const events = harness.events.emit.mock.calls.filter(([name]) => name.startsWith("ferment-v2:"))
		const lifecycle = events.filter(([name]) => name !== FERMENT_V2_EVENTS.CONTEXT_CHANGED)
		expect(lifecycle.map(([name]) => name)).toEqual(
			action === "pause"
				? [FERMENT_V2_EVENTS.PAUSED, FERMENT_V2_EVENTS.EVALUATED]
				: [FERMENT_V2_EVENTS.REPLACED, FERMENT_V2_EVENTS.STARTED, FERMENT_V2_EVENTS.EVALUATED],
		)
		expect(lifecycle.at(-1)?.[1]).toMatchObject({
			sessionId: TEST_SESSION_ID,
			fermentV2Id: original?.id,
			revision: original?.revision,
			status: "active",
			verdict: "unavailable",
			failureType: "cancelled",
			count: 1,
			usage: EVALUATOR_USAGE,
		})
		const current = harness.currentFermentV2()
		expect(current?.evaluationCount).toBeUndefined()
		expect(current?.status).toBe(action === "pause" ? "paused" : "active")
		expect(events.filter(([name]) => name === FERMENT_V2_EVENTS.CONTEXT_CHANGED).at(-1)?.[1]).toEqual({
			fermentV2Id: current?.id,
			revision: current?.revision,
			status: current?.status,
		})
		if (action === "replace") {
			expect(current?.id).not.toBe(original?.id)
			expect(lifecycle[0]?.[1]).toMatchObject({
				fermentV2Id: original?.id,
				replacementFermentV2Id: current?.id,
			})
			expect(lifecycle[1]?.[1]).toMatchObject({ fermentV2Id: current?.id })
		}
		expect(JSON.stringify(events)).not.toMatch(/private|Private/)
	})

	it("returns tools-unavailable for an approved plan when its required tools are off, without starting or notifying", async () => {
		const executor = getFermentV2PlanExecutor(harness.pi)
		if (!executor) throw new Error("expected approved-plan executor")
		harness.setActiveTools([])

		await expect(
			executor(
				{
					objective: 'Read the approved plan at "/tmp/plan.md" before continuing.',
					title: "Cache plan",
					planText: "# Cache plan",
					planPath: "/tmp/plan.md",
				},
				harness.ctx,
			),
		).resolves.toBe("tools-unavailable")
		expect(harness.currentFermentV2()).toBeUndefined()
		expect(harness.ui.notify).not.toHaveBeenCalled()
	})

	it("restores and clears the run status across state and session-tree changes", async () => {
		const executor = getFermentV2PlanExecutor(harness.pi)
		if (!executor) throw new Error("expected approved-plan executor")
		await executor(
			{
				objective: 'Read the approved plan at "/tmp/plan.md" before continuing.',
				title: "Cache plan",
				planText: "# Cache plan",
				planPath: "/tmp/plan.md",
			},
			harness.ctx,
		)

		harness.ui.setStatus.mockClear()
		await harness.fire("session_tree", { type: "session_tree" })
		expect(harness.ui.setStatus).toHaveBeenLastCalledWith("ferment-v2", "◈ Plan execution: running · Cache plan")

		harness.setBranch([])
		await harness.fire("session_tree", { type: "session_tree" })
		expect(harness.ui.setStatus).toHaveBeenLastCalledWith("ferment-v2", undefined)

		await harness.fire("session_shutdown", { type: "session_shutdown" })
		expect(harness.ui.setStatus).toHaveBeenLastCalledWith("ferment-v2", undefined)
	})

	it("keeps the existing Ferment V2 when approved-plan replacement is declined", async () => {
		await harness.command("original")
		const first = harness.currentFermentV2()
		harness.sendMessage.mockClear()
		harness.ui.confirm.mockResolvedValueOnce(false)
		const executor = getFermentV2PlanExecutor(harness.pi)
		if (!executor) throw new Error("expected approved-plan executor")

		const result = await executor(
			{
				objective: "replacement",
				title: "Replacement plan",
				planText: "# Replacement plan",
			},
			harness.ctx,
		)

		expect(result).toBe("kept-existing")
		expect(harness.currentFermentV2()?.id).toBe(first?.id)
		expect(harness.sendMessage).not.toHaveBeenCalled()
		expect(harness.ui.confirm).toHaveBeenLastCalledWith(
			"Replace current run?",
			"Replace current run revision 1? This starts the approved plan.",
		)
		expect(harness.ui.notify).toHaveBeenLastCalledWith("Current run kept.", "info")
		expect(JSON.stringify(harness.ui.notify.mock.calls.slice(1))).not.toMatch(/ferment[- ]v2/i)
		expect(JSON.stringify(harness.ui.confirm.mock.calls)).not.toMatch(/ferment[- ]v2/i)

		harness.ui.confirm.mockResolvedValueOnce(true)
		await executor({ objective: "replacement", title: "Replacement plan", planText: "# Replacement plan" }, harness.ctx)
		expect(harness.ui.notify).toHaveBeenLastCalledWith("Plan execution replaced.", "info")
	})

	it.each([true, false])("lets an explicit edit replace the approved plan objective (saved=%s)", async (saved) => {
		const executor = getFermentV2PlanExecutor(harness.pi)
		if (!executor) throw new Error("expected approved-plan executor")
		await executor(
			{
				objective: "Execute every requirement in the original plan",
				title: "Original plan",
				planText: "# Original plan",
				...(saved ? { planPath: "/tmp/plan.md" } : {}),
			},
			harness.ctx,
		)
		await harness.command("pause")
		await harness.command("edit Only verify the new requirement.")
		expect(harness.currentFermentV2()).toMatchObject({
			objective: expect.stringMatching(/^Read the Kimchi objective file at /),
			status: "paused",
			revision: 2,
		})
		const reference = harness.currentFermentV2()?.objective ?? ""
		const path = JSON.parse(reference.slice("Read the Kimchi objective file at ".length, -" before continuing.".length))
		expect(readFileSync(path, "utf8")).toBe("Only verify the new requirement.")
		expect(harness.currentFermentV2()).not.toHaveProperty("presentation")
		expect(harness.ui.setStatus).toHaveBeenLastCalledWith(
			"ferment-v2",
			"◈ Ferment: paused · Only verify the new requirement. · /ferment resume",
		)
		const before = harness.sendMessage.mock.calls.length
		await harness.fire("session_tree", { type: "session_tree" })
		expect(harness.sendMessage).toHaveBeenCalledTimes(before)
		await harness.command("resume")
		expect(harness.currentFermentV2()).toMatchObject({
			status: "active",
			objective: reference,
		})
	})

	it("re-edits managed content into a new file without changing the approved snapshot or prior file", async () => {
		const original = buildApprovedPlanObjective(join(cwd, "original.md"), "# Approved snapshot\nOriginal requirement.")
		const executor = getFermentV2PlanExecutor(harness.pi)
		if (!executor) throw new Error("expected approved-plan executor")
		await executor({ objective: original, title: "Approved snapshot", planText: "unused saved metadata" }, harness.ctx)
		await harness.command("pause")
		const editedText = `${original}\n\n# Revised requirement\n${"Detail. ".repeat(700)}`
		harness.ui.editor.mockImplementationOnce(async (_title, value) => {
			expect(value).toBe(original)
			return editedText
		})
		await harness.command("edit")
		const revisionTwo = harness.currentFermentV2()
		expect(revisionTwo?.objective).toMatch(/^Read the Kimchi objective file at /)
		expect(revisionTwo?.objective.length).toBeLessThan(500)
		expect(revisionTwo).not.toHaveProperty("presentation")
		const filesBefore = readdirSync(join(cwd, ".kimchi/plans"))
		expect(filesBefore).toHaveLength(1)
		expect(readFileSync(join(cwd, ".kimchi/plans", filesBefore[0]), "utf8")).toBe(editedText)
		await harness.fire("session_tree", { type: "session_tree" })
		harness.ui.editor.mockImplementationOnce(async (_title, value) => {
			expect(value).toBe(editedText)
			return "# Replacement requirement\nOnly do the new task."
		})
		await harness.command("edit")
		expect(harness.currentFermentV2()).toMatchObject({ revision: 3, name: "Replacement requirement", status: "paused" })
		expect(harness.currentFermentV2()?.objective).not.toBe(revisionTwo?.objective)
		expect(readdirSync(join(cwd, ".kimchi/plans"))).toHaveLength(2)
		expect(readFileSync(join(cwd, ".kimchi/plans", filesBefore[0]), "utf8")).toBe(editedText)
		expect(
			harness.branch.some(
				(entry) => entry.type === "custom" && JSON.stringify(entry.data).includes(JSON.stringify(original)),
			),
		).toBe(true)
	})

	it("materializes an already-edited approved snapshot only on a new explicit edit", async () => {
		const snapshot = `${buildApprovedPlanObjective(undefined, "# Original plan\nDo original work.")}\n\nAdded requirement.`
		await harness.command("original manual objective")
		harness.ui.editor.mockResolvedValueOnce(snapshot)
		await harness.command("edit")
		await harness.command("pause")
		expect(harness.currentFermentV2()?.revision).toBe(2)
		expect(harness.currentFermentV2()).not.toHaveProperty("presentation")
		await harness.fire("session_tree", { type: "session_tree" })
		expect(harness.currentFermentV2()?.objective).toBe(snapshot)
		expect(existsSync(join(cwd, ".kimchi/plans"))).toBe(false)
		harness.ui.editor.mockResolvedValueOnce("# Changed plan\nNew requirement.")
		await harness.command("edit")
		expect(harness.currentFermentV2()?.objective).toMatch(/^Read the Kimchi objective file at /)
		expect(harness.currentFermentV2()?.revision).toBe(3)
		expect(harness.currentFermentV2()?.name).toBe("Changed plan")
	})

	it.each([
		"# Manual plan\n<approved_plan>\nDo work.\n</approved_plan>",
		"Read the approved plan at /tmp/manual.md",
	])("keeps an ordinary manual objective inline when edited: %s", async (objective) => {
		await harness.command(objective)
		harness.ui.editor.mockResolvedValueOnce("# Manual replacement\nNew requirement.")
		await harness.command("edit")
		expect(harness.currentFermentV2()?.objective).toBe("# Manual replacement\nNew requirement.")
		expect(existsSync(join(cwd, ".kimchi/plans"))).toBe(false)
	})

	it("keeps the current state and sends no work when saving an edited snapshot fails", async () => {
		await harness.command(buildApprovedPlanObjective(undefined, "# Initial plan"))
		await harness.command("pause")
		const before = harness.currentFermentV2()
		mkdirSync(join(cwd, ".kimchi"))
		writeFileSync(join(cwd, ".kimchi/plans"), "not a directory")
		harness.sendMessage.mockClear()
		await harness.command("edit replacement")
		expect(harness.currentFermentV2()).toEqual(before)
		expect(harness.sendMessage).not.toHaveBeenCalled()
		expect(harness.ui.notify).toHaveBeenLastCalledWith(expect.stringMatching(/objective file/i), "warning")
	})

	it.each([undefined, " \n\t"])("does not create a file for cancelled or blank snapshot edits", async (answer) => {
		await harness.command(buildApprovedPlanObjective(undefined, "# Initial plan"))
		const before = harness.currentFermentV2()
		harness.ui.editor.mockResolvedValueOnce(answer)
		harness.sendMessage.mockClear()
		await harness.command("edit")
		expect(harness.currentFermentV2()).toEqual(before)
		expect(existsSync(join(cwd, ".kimchi/plans"))).toBe(false)
		expect(harness.sendMessage).not.toHaveBeenCalled()
	})

	it("does not save a stale editor draft after another edit creates a managed revision", async () => {
		await harness.command(buildApprovedPlanObjective(undefined, "# Initial plan"))
		await harness.command("pause")
		harness.ui.editor.mockImplementationOnce(async () => {
			await harness.command("edit concurrent replacement")
			return "stale editor text"
		})
		await harness.command("edit")
		expect(harness.currentFermentV2()?.revision).toBe(2)
		const files = readdirSync(join(cwd, ".kimchi/plans"))
		expect(files).toHaveLength(1)
		expect(readFileSync(join(cwd, ".kimchi/plans", files[0]), "utf8")).toBe("concurrent replacement")
		expect(harness.ui.notify).toHaveBeenLastCalledWith(
			expect.stringContaining("changed while the editor was open"),
			"warning",
		)
	})

	it("rejects an unreadable managed edit without reopening the short reference as plain text", async () => {
		const reference = saveObjectiveFile("full objective", cwd)
		await harness.command(reference)
		await harness.command("pause")
		const path = objectiveFilePath(reference, cwd)
		if (!path) throw new Error("expected managed path")
		rmSync(path)
		const before = harness.currentFermentV2()
		harness.ui.editor.mockClear()
		await harness.command("edit")
		expect(harness.ui.editor).not.toHaveBeenCalled()
		expect(harness.currentFermentV2()).toEqual(before)
		expect(harness.ui.notify).toHaveBeenLastCalledWith(
			expect.stringMatching(/Could not read Kimchi objective file/),
			"warning",
		)
	})

	it("retains a successfully saved objective when journal persistence rejects the edit", async () => {
		await harness.command(buildApprovedPlanObjective(undefined, "# Initial plan"))
		await harness.command("pause")
		const before = harness.currentFermentV2()
		harness.sendMessage.mockClear()
		harness.appendEntry.mockImplementationOnce(() => {
			throw new Error("journal failed")
		})
		await harness.command("edit replacement requiring a retained file")
		expect(harness.currentFermentV2()).toEqual(before)
		expect(harness.sendMessage).not.toHaveBeenCalled()
		const files = readdirSync(join(cwd, ".kimchi/plans"))
		expect(files).toHaveLength(1)
		expect(readFileSync(join(cwd, ".kimchi/plans", files[0]), "utf8")).toBe("replacement requiring a retained file")
		expect(harness.ui.notify).toHaveBeenLastCalledWith("journal failed", "warning")
	})

	it("reopens an edited completed goal as paused and permits explicit resume", async () => {
		await harness.command("old objective")
		const completed = { ...harness.currentFermentV2(), status: "complete" as const }
		harness.setBranch([
			customEntry(FERMENT_V2_CUSTOM_ENTRY_TYPE, { schemaVersion: 1, op: "put", fermentV2: completed }),
		])
		await harness.fire("session_tree", { type: "session_tree" })
		harness.sendMessage.mockClear()
		await harness.command("edit new objective")
		expect(harness.currentFermentV2()).toMatchObject({ status: "paused", revision: 2, objective: "new objective" })
		expect(harness.sendMessage).not.toHaveBeenCalled()
		await harness.command("resume")
		expect(harness.currentFermentV2()?.status).toBe("active")
		expect(harness.sendMessage).toHaveBeenCalledOnce()
	})

	it("rejects Ferment V2 replacement before asking when required tools are unavailable", async () => {
		await harness.command("ship feature A")
		const first = harness.currentFermentV2()
		harness.ui.confirm.mockClear()
		harness.setActiveTools([])

		await harness.command("ship feature B")

		expect(harness.ui.confirm).not.toHaveBeenCalled()
		expect(harness.currentFermentV2()?.id).toBe(first?.id)
		expect(harness.ui.notify).toHaveBeenCalledWith(
			"Ferment requires the Ferment and Todo tools to be enabled before it can run.",
			"warning",
		)
	})

	it("resolves a headless waiter when the Ferment V2 tools go away mid-evaluation", async () => {
		const headless = createHarness({ hasUI: false })

		let resolved = false
		const command = headless.command("ship feature A").then(() => {
			resolved = true
		})
		await vi.waitFor(() => expect(headless.sendMessage).toHaveBeenCalledOnce())
		expect(resolved).toBe(false)

		await headless.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const { release, settled } = await holdEvaluation(headless)
		expect(resolved).toBe(false)

		headless.setActiveTools([])
		release({
			verdict: "continue",
			reason: "More work is required.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await settled

		const TIMED_OUT = Symbol("timed out")
		let timer: ReturnType<typeof setTimeout> | undefined
		const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
			timer = setTimeout(() => resolve(TIMED_OUT), 300)
		})
		const winner = await Promise.race([command, timeout])
		if (timer) clearTimeout(timer)

		expect(winner).not.toBe(TIMED_OUT)
		expect(resolved).toBe(true)
	})

	it("does not create a separate working widget while evaluation is pending", async () => {
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.ui.setWidget.mockClear()

		const { release, settled } = await holdEvaluation(harness)
		await new Promise((resolve) => setTimeout(resolve, 10))
		expect(harness.ui.setWidget).not.toHaveBeenCalled()

		release({
			verdict: "continue",
			reason: "More work is required.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await settled
	})

	it("hides completion prose without removing the thinking block", async () => {
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const message = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "meta completion reasoning", thinkingSignature: "opaque" },
				{ type: "thinking", thinking: "unsigned reasoning" },
				{ type: "text", text: "unverified completion candidate" },
				{
					type: "toolCall",
					id: "claim-hide-completion-prose",
					name: UPDATE_FERMENT_V2_TOOL_NAME,
					arguments: { status: "complete", completion_confidence: "proven" },
				},
			],
			stopReason: "toolUse",
			usage: { input: 0, output: 0 },
			timestamp: Date.now(),
		}

		await harness.fire("message_start", { type: "message_start", message })
		await completeVisibleTodo(harness)
		await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, { status: "complete", completion_confidence: "proven" })
		const update = {
			type: "message_update",
			message,
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: " leaked candidate" },
		}
		await harness.fire("message_update", update)
		const ended = await harness.fire("message_end", { type: "message_end", message })

		expect(message.content).toEqual([
			{ type: "thinking", thinking: "meta completion reasoning", thinkingSignature: "opaque" },
			{ type: "thinking", thinking: "unsigned reasoning" },
			{ type: "text", text: "" },
			{
				type: "toolCall",
				id: "claim-hide-completion-prose",
				name: UPDATE_FERMENT_V2_TOOL_NAME,
				arguments: { status: "complete", completion_confidence: "proven" },
			},
		])
		expect(update.assistantMessageEvent.delta).toBe(" leaked candidate")
		expect(ended).toEqual({
			message: expect.objectContaining({
				content: [
					{ type: "thinking", thinking: "meta completion reasoning", thinkingSignature: "opaque" },
					{ type: "thinking", thinking: "unsigned reasoning" },
					expect.objectContaining({ type: "toolCall", name: UPDATE_FERMENT_V2_TOOL_NAME }),
				],
			}),
		})
		const providerContext = JSON.stringify(
			await harness.fire("context", {
				type: "context",
				messages: [(ended as { message: unknown }).message],
			}),
		)
		expect(providerContext).toContain('"thinkingSignature":"opaque"')
		expect(providerContext).toContain("meta completion reasoning")
		expect(providerContext).not.toContain('"thinking":"","redacted":true')
	})

	it("withholds trailing text after the current run reaches its token budget", async () => {
		await harness.command("--tokens 100 ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const claim = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "claim-before-budget",
					name: UPDATE_FERMENT_V2_TOOL_NAME,
					arguments: { status: "complete", completion_confidence: "proven" },
				},
			],
			stopReason: "toolUse",
			usage: { input: 80, output: 20 },
			timestamp: Date.now(),
		}
		await harness.fire("message_start", { type: "message_start", message: claim })
		await harness.fire("message_end", { type: "message_end", message: claim })
		await harness.fire("turn_end", terminalTurn("stop", { input: 80, output: 20 }))
		expect(harness.currentFermentV2()?.status).toBe("budget_limited")

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		const trailing = assistantTextMessage("unverified post-budget output")
		await harness.fire("message_start", { type: "message_start", message: trailing })
		const ended = await harness.fire("message_end", { type: "message_end", message: trailing })

		expect(trailing.content).toEqual([{ type: "text", text: "" }])
		expect(ended).toEqual({ message: expect.objectContaining({ content: [] }) })
	})

	it("continues without evaluation when the active turn emits only thinking", async () => {
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.sendMessage.mockClear()
		const message = {
			role: "assistant",
			content: [{ type: "thinking", thinking: "I think this is done" }],
			stopReason: "stop",
			usage: { input: 0, output: 0 },
			timestamp: Date.now(),
		}

		await harness.fire("message_start", { type: "message_start", message })
		const ended = await harness.fire("message_end", { type: "message_end", message })
		harness.setBranch([...harness.branch, messageEntry((ended as { message: typeof message }).message, null)])
		await harness.fire("agent_end", { type: "agent_end", messages: [message] })
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
		expect(harness.sendMessage.mock.lastCall?.[0]).toMatchObject({
			details: expect.objectContaining({ source: "missing_final_answer_text" }),
		})
		expect(harness.sendMessage.mock.lastCall?.[0].content).toContain("visible answer text")
	})

	it("keeps progress visible when a completed Todo is reopened", async () => {
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		const message = {
			role: "assistant",
			content: [
				{ type: "text", text: "Reopening tactical work." },
				{
					type: "toolCall",
					id: "reopen-todo",
					name: MARK_TODO_TOOL_NAME,
					arguments: { id: 1, status: "in_progress" },
				},
			],
			stopReason: "toolUse",
			usage: { input: 0, output: 0 },
			timestamp: Date.now(),
		}

		await harness.fire("message_start", { type: "message_start", message })
		const ended = await harness.fire("message_end", { type: "message_end", message })
		await harness.fire("agent_end", { type: "agent_end", messages: [] })

		expect(ended).toEqual({
			message: expect.objectContaining({
				content: expect.arrayContaining([{ type: "text", text: "Reopening tactical work." }]),
			}),
		})
		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
	})

	it("restores every streamed progress chunk without duplicating the message_start seed", async () => {
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const message = assistantTextMessage("Still working on it.")

		await harness.fire("message_start", { type: "message_start", message })
		await harness.fire("message_update", {
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Still working on it." },
		})
		await harness.fire("message_update", {
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " Finished." },
		})
		await harness.fire("message_update", {
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_end", contentIndex: 0, content: " Finished." },
		})
		const ended = await harness.fire("message_end", { type: "message_end", message })

		expect(ended).toEqual({
			message: expect.objectContaining({ content: [{ type: "text", text: "Still working on it. Finished." }] }),
		})
	})

	it("records a cancelled completion-candidate evaluation exactly once", async () => {
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const active = harness.currentFermentV2()
		const message = completionClaimTextMessage("finishing now")
		await harness.fire("message_start", { type: "message_start", message })
		await completeVisibleTodo(harness)
		await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, { status: "complete", completion_confidence: "proven" })
		await harness.fire("message_end", { type: "message_end", message })
		let release!: (result: Awaited<ReturnType<typeof evaluateFermentV2>>) => void
		evaluateFermentV2Mock.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = resolve
				}),
		)
		const ended = harness.fire("agent_end", { type: "agent_end", messages: [] })
		await vi.waitFor(() => expect(evaluateFermentV2Mock).toHaveBeenCalledOnce())
		const pause = harness.command("pause")
		await vi.waitFor(() => expect(evaluateFermentV2Mock.mock.calls[0]?.[0].signal?.aborted).toBe(true))
		release({
			verdict: "continue",
			reason: "private evaluator explanation",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await Promise.all([ended, pause])
		await harness.fire("agent_settled", { type: "agent_settled" })
		const events = harness.events.emit.mock.calls.filter(([name]) => name === FERMENT_V2_EVENTS.EVALUATED)
		expect(events).toHaveLength(1)
		expect(events[0]?.[1]).toMatchObject({
			sessionId: "session-a",
			fermentV2Id: active?.id,
			revision: active?.revision,
			status: "active",
			verdict: "unavailable",
			failureType: "cancelled",
			usage: EVALUATOR_USAGE,
		})
		expect(JSON.stringify(events)).not.toContain("private evaluator explanation")
	})

	it("records an evaluation once when required tools disappear before application", async () => {
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const { release, settled } = await holdEvaluation(harness)
		harness.setActiveTools([])
		release({
			verdict: "continue",
			reason: "more",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await settled
		const events = harness.events.emit.mock.calls.filter(([name]) => name === FERMENT_V2_EVENTS.EVALUATED)
		expect(events).toHaveLength(1)
		expect(events[0]?.[1]).toMatchObject({ verdict: "continue", count: 1, usage: EVALUATOR_USAGE })
		expect(harness.currentFermentV2()?.evaluationCount).toBeUndefined()
	})

	it("warns once per ferment when the evaluator model is the implementer's own", async () => {
		fermentV2SettingsMock.mockReturnValue({ ...DEFAULT_FERMENT_V2_SETTINGS, evaluatorModels: ["test/session"] })
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const first = await holdEvaluation(harness)
		first.release({
			verdict: "continue",
			reason: "More work is required.",
			model: "test/session",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
			sameModelAsImplementer: true,
		})
		await first.settled

		expect(harness.ui.notify).toHaveBeenCalledWith(expect.stringContaining("only one model configured"), "warning")
		expect(harness.currentFermentV2()).toMatchObject({
			evaluationCount: 1,
			evaluatorModelWarned: true,
			lastEvaluation: { model: "test/session", sameModelAsImplementer: true },
		})

		const second = await holdEvaluation(harness)
		second.release({
			verdict: "continue",
			reason: "Still more work.",
			model: "test/session",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
			sameModelAsImplementer: true,
		})
		await second.settled

		const modelWarnings = harness.ui.notify.mock.calls.filter(([message]) =>
			String(message).includes("only one model configured"),
		)
		expect(modelWarnings).toHaveLength(1)
	})

	it("notifies once per ferment when the verifier ran without the integrity guard", async () => {
		const unenforced = { violated: false, restored: [], removed: [], headMoved: false, unenforced: true }
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		for (const reason of ["More work is required.", "Still more work."]) {
			const run = await holdEvaluation(harness)
			run.release({
				verdict: "continue",
				reason,
				model: "test/evaluator",
				usage: EVALUATOR_USAGE,
				diagnostics: EVALUATOR_DIAGNOSTICS,
				integrity: unenforced,
			})
			await run.settled
		}

		const notices = harness.ui.notify.mock.calls.filter(([message]) =>
			String(message).includes("ran without the integrity guard"),
		)
		expect(notices).toEqual([[expect.stringContaining("files it changes are not reverted"), "warning"]])
	})

	it("warns with the no-usable-independent-model cause when configured independent refs are unusable", async () => {
		fermentV2SettingsMock.mockReturnValue({
			...DEFAULT_FERMENT_V2_SETTINGS,
			evaluatorModels: ["test/session", "test/judge"],
		})
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const { release, settled } = await holdEvaluation(harness)
		release({
			verdict: "continue",
			reason: "More work is required.",
			model: "test/session",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
			sameModelAsImplementer: true,
			unusableEvaluatorRefs: ["test/judge"],
		})
		await settled

		expect(harness.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("no usable independent model is available"),
			"warning",
		)
		expect(
			harness.ui.notify.mock.calls.filter(([message]) =>
				String(message).includes("no usable independent model is available"),
			),
		).toHaveLength(1)
		expect(harness.ui.notify).toHaveBeenCalledWith(expect.stringContaining("test/judge"), "warning")
	})

	it("warns once with the fallback cause and reports model-diversity telemetry", async () => {
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const { release, settled } = await holdEvaluation(harness)
		release({
			verdict: "continue",
			reason: "More work is required.",
			model: "test/session",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
			sameModelAsImplementer: true,
			modelFallback: "session",
		})
		await settled

		expect(harness.ui.notify).toHaveBeenCalledWith(expect.stringContaining("no configured model available"), "warning")
		expect(
			harness.ui.notify.mock.calls.filter(([message]) => String(message).includes("no configured model available")),
		).toHaveLength(1)
		const events = harness.events.emit.mock.calls.filter(([name]) => name === FERMENT_V2_EVENTS.EVALUATED)
		expect(events).toHaveLength(1)
		expect(events[0]?.[1]).toMatchObject({
			verdict: "continue",
			model: "test/session",
			sameModelAsImplementer: true,
			modelFallback: "session",
		})
	})

	it("omits model-diversity telemetry and warning when the evaluator model differs from the implementer", async () => {
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const { release, settled } = await holdEvaluation(harness)
		release({
			verdict: "continue",
			reason: "More work is required.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await settled

		const events = harness.events.emit.mock.calls.filter(([name]) => name === FERMENT_V2_EVENTS.EVALUATED)
		expect(events).toHaveLength(1)
		expect(events[0]?.[1]).not.toHaveProperty("sameModelAsImplementer")
		expect(events[0]?.[1]).not.toHaveProperty("modelFallback")
		expect(
			harness.ui.notify.mock.calls.filter(([message]) => String(message).includes("Ferment evaluator")),
		).toHaveLength(0)
	})

	it("records a completion-candidate evaluation once across agent_end and agent_settled", async () => {
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const message = completionClaimTextMessage("finishing now")
		await harness.fire("message_start", { type: "message_start", message })
		await completeVisibleTodo(harness)
		await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, { status: "complete", completion_confidence: "proven" })
		evaluateFermentV2Mock.mockResolvedValueOnce({
			verdict: "continue",
			reason: "More work is required.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})

		await harness.fire("message_end", { type: "message_end", message })
		await harness.fire("agent_end", { type: "agent_end", messages: [] })

		expect(evaluateFermentV2Mock).toHaveBeenCalledOnce()
		expect(harness.events.emit.mock.calls.filter(([name]) => name === FERMENT_V2_EVENTS.EVALUATED)).toHaveLength(1)
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(harness.events.emit.mock.calls.filter(([name]) => name === FERMENT_V2_EVENTS.EVALUATED)).toHaveLength(1)
	})

	it.each([
		{
			toolName: MARK_TODO_TOOL_NAME,
			arguments: { id: 1, status: "completed" },
		},
		{
			toolName: UPDATE_TODOS_TOOL_NAME,
			arguments: { todos: [{ id: 1, content: "Finish the Ferment V2", status: "completed" }] },
		},
	])("keeps prose from the $toolName write visible and verifies only the later claim", async (todoCall) => {
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await modelTodoResult(harness, [{ id: 1, content: "Finish the Ferment V2", status: "in_progress" }])
		const candidate = {
			role: "assistant" as const,
			content: [
				{ type: "text" as const, text: "Accepted answer." },
				{
					type: "toolCall" as const,
					id: "complete-final-todo",
					name: todoCall.toolName,
					arguments: todoCall.arguments,
				},
			],
			stopReason: "toolUse" as const,
			usage: { input: 0, output: 0 },
			timestamp: Date.now(),
		}

		await harness.fire("message_start", { type: "message_start", message: candidate })
		const candidateEnded = (await harness.fire("message_end", {
			type: "message_end",
			message: candidate,
		})) as { message: typeof candidate }
		// No completion claim yet, so the prose stays visible and no evaluation runs.
		expect(candidateEnded.message.content).toEqual([{ type: "text", text: "Accepted answer." }, candidate.content[1]])
		const proseEntry = messageEntry(candidateEnded.message, null)
		harness.setBranch([...harness.branch, proseEntry])

		await modelTodoResult(harness, [{ id: 1, content: "Finish the Ferment V2", status: "completed" }], {
			toolName: todoCall.toolName,
		})
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		const claim = {
			role: "assistant" as const,
			content: [
				{
					type: "toolCall" as const,
					id: "claim-complete",
					name: UPDATE_FERMENT_V2_TOOL_NAME,
					arguments: { status: "complete", completion_confidence: "tested" },
				},
			],
			stopReason: "toolUse" as const,
			usage: { input: 0, output: 0 },
			timestamp: Date.now(),
		}
		await harness.fire("message_start", { type: "message_start", message: claim })
		const claimEnded = (await harness.fire("message_end", { type: "message_end", message: claim })) as {
			message: typeof claim
		}
		harness.setBranch([...harness.branch, messageEntry(claimEnded.message, proseEntry.id)])
		await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, {
			status: "complete",
			completion_confidence: "tested",
		})
		evaluateFermentV2Mock.mockResolvedValueOnce({
			verdict: "met",
			reason: "All requirements are evidenced.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
			acceptedFinalAnswer: "Accepted answer.",
		})

		await harness.fire("agent_end", { type: "agent_end", messages: [claimEnded.message] })
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(JSON.stringify(evaluateFermentV2Mock.mock.calls[0]?.[0].messages)).toContain("Accepted answer.")
		expect(harness.sendMessage.mock.lastCall?.[0]).toMatchObject({
			details: expect.objectContaining({ source: "evaluation_accepted" }),
		})
		await finishFinalAnswerTurn(harness, "Accepted answer.")
		expect(harness.currentFermentV2()).toMatchObject({ status: "complete" })
	})

	it("does not evaluate a stale hidden candidate after a later active assistant message", async () => {
		await harness.command("ship feature A")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		const hiddenMessage = completionClaimTextMessage("stale hidden candidate")
		await harness.fire("message_start", { type: "message_start", message: hiddenMessage })
		await harness.fire("message_end", { type: "message_end", message: hiddenMessage })
		// The claim executed and stays pending, but its candidate is dropped once a
		// later assistant message without a claim supersedes it.
		await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, { status: "complete" })
		await modelTodoResult(
			harness,
			[
				{ id: 1, content: "Finish the Ferment V2", status: "completed" },
				{ id: 2, content: "Address evaluator feedback", status: "in_progress" },
			],
			{ toolName: "add_todo", updatedAt: "2026-08-03T00:00:03.000Z" },
		)
		const currentMessage = assistantTextMessage("current visible progress")
		await harness.fire("message_start", { type: "message_start", message: currentMessage })
		const ended = await harness.fire("message_end", { type: "message_end", message: currentMessage })
		const restoredMessage = (ended as { message?: typeof currentMessage } | undefined)?.message ?? currentMessage
		harness.setBranch([...harness.branch, messageEntry(restoredMessage, null)])

		await harness.fire("agent_end", { type: "agent_end", messages: [restoredMessage] })
		await harness.fire("agent_settled", { type: "agent_settled" })

		const evaluatedMessages = JSON.stringify(evaluateFermentV2Mock.mock.calls.at(-1)?.[0].messages)
		expect(evaluatedMessages).toContain("current visible progress")
		expect(evaluatedMessages).not.toContain("stale hidden candidate")
	})

	it("starts replacement accounting with its own turn", async () => {
		const dateNow = vi.spyOn(Date, "now").mockReturnValue(1_000)
		await harness.command("first")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: 1_000 })

		dateNow.mockReturnValue(61_000)
		await harness.command("second")
		expect(harness.currentFermentV2()).toMatchObject({ objective: "second", timeUsedMs: 0 })

		dateNow.mockReturnValue(121_000)
		await harness.fire("turn_end", terminalTurn())
		expect(harness.currentFermentV2()).toMatchObject({ timeUsedMs: 0 })

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: 121_000 })
		dateNow.mockReturnValue(181_000)
		await harness.fire("turn_end", terminalTurn())
		expect(harness.currentFermentV2()).toMatchObject({ timeUsedMs: 60_000 })
	})

	it("replaces a complete Ferment V2 without confirmation", async () => {
		await harness.command("first")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, {
			status: "complete",
			completion_confidence: "tested",
		})
		await settleFermentV2(harness, "met")
		harness.ui.confirm.mockClear()

		await harness.command("second")

		expect(harness.ui.confirm).not.toHaveBeenCalled()
		expect(harness.currentFermentV2()).toMatchObject({ objective: "second", revision: 1, status: "active" })
	})

	it("reports final elapsed time and tokens", async () => {
		const dateNow = vi.spyOn(Date, "now").mockReturnValue(1_000)
		await harness.command("ship it")
		expect(harness.ui.setWidget).not.toHaveBeenCalled()

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: 1_000 })
		dateNow.mockReturnValue(3_500)
		await harness.fire("turn_end", terminalTurn("stop", { input: 1_200, output: 300 }))
		expect(harness.currentFermentV2()).toMatchObject({ tokensUsed: 1_500, timeUsedMs: 2_500 })

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: 3_500 })
		dateNow.mockReturnValue(4_500)
		await completeVisibleTodo(harness)
		const fermentV2 = requireFermentV2(harness.currentFermentV2())
		await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, {
			fermentV2Id: fermentV2.id,
			revision: fermentV2.revision,
			status: "complete",
			completion_confidence: "proven",
		})
		await harness.fire("turn_end", terminalTurn("stop", { input: 200, output: 50 }))
		await settleFermentV2(harness, "met", false)

		expect(harness.currentFermentV2()).toMatchObject({
			status: "active",
			lastEvaluation: { verdict: "met" },
			// 1_500 turn tokens + 18 verifier tokens; 2_500ms turns + 123ms verifier run.
			tokensUsed: 1_768,
			timeUsedMs: 3_623,
		})
		expect(harness.ui.notify).not.toHaveBeenCalledWith("Ferment complete.", "info")
		await finishFinalAnswerTurn(harness, "Delivered final answer.", "stop", { input: 40, output: 10 })
		expect(harness.currentFermentV2()).toMatchObject({
			status: "complete",
			completionConfidence: "proven",
			tokensUsed: 1_768,
			timeUsedMs: 3_623,
		})
		expect(harness.ui.notify).toHaveBeenCalledWith("Ferment complete.", "info")
	})

	it.each([
		"aborted",
		"error",
	] as const)("pauses instead of completing when the final answer turn ends with %s", async (stopReason) => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		await settleFermentV2(harness, "met", false)
		harness.ui.notify.mockClear()

		await finishFinalAnswerTurn(harness, "Partial final answer.", stopReason)

		expect(harness.currentFermentV2()).toMatchObject({ status: "paused", lastEvaluation: { verdict: "met" } })
		expect(harness.ui.notify).not.toHaveBeenCalledWith("Ferment complete.", "info")
		expect(harness.ui.notify).toHaveBeenCalledWith(
			"Ferment paused because its final answer could not be delivered.",
			"warning",
		)
	})

	it("pauses instead of completing when the final answer is empty", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		await settleFermentV2(harness, "met", false)
		harness.ui.notify.mockClear()

		await finishFinalAnswerTurn(harness, "   ")

		expect(harness.currentFermentV2()).toMatchObject({ status: "paused", lastEvaluation: { verdict: "met" } })
		expect(harness.ui.notify).not.toHaveBeenCalledWith("Ferment complete.", "info")
	})

	it("buffers accepted final output and removes only its outer whitespace", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		await settleFermentV2(harness, "met", false)
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		const message = assistantTextMessage("\n\nAccepted answer.\n")

		await harness.fire("message_start", { type: "message_start", message })
		const ended = await harness.fire("message_end", { type: "message_end", message })

		expect(message.content).toEqual([{ type: "text", text: "" }])
		expect(ended).toEqual({
			message: expect.objectContaining({ content: [{ type: "text", text: "Accepted answer." }] }),
		})
	})

	it("passes the evaluated draft verbatim to the delivery turn", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		const message = completionClaimTextMessage("Accepted answer.")
		await harness.fire("message_start", { type: "message_start", message })
		const ended = await harness.fire("message_end", { type: "message_end", message })
		const withheld = (ended as { message: typeof message }).message
		harness.setBranch([...harness.branch, messageEntry(withheld, null)])
		await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, { status: "complete", completion_confidence: "proven" })
		evaluateFermentV2Mock.mockResolvedValueOnce({
			verdict: "met",
			reason: "All requirements are evidenced.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
			acceptedFinalAnswer: "Accepted answer.",
		})

		await harness.fire("agent_end", {
			type: "agent_end",
			messages: [withheld],
		})
		await harness.fire("agent_settled", { type: "agent_settled" })
		await vi.waitFor(() =>
			expect(harness.sendMessage.mock.calls.some(([sent]) => sent?.details?.source === "evaluation_accepted")).toBe(
				true,
			),
		)

		const delivery = harness.sendMessage.mock.calls.find(
			([sent]) => sent?.details?.source === "evaluation_accepted",
		)?.[0]
		expect(delivery?.content).toContain('Return this evaluated draft verbatim: "Accepted answer."')
	})

	it("delivers the accepted draft after status-only Todo settlement without another evaluation", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await modelTodoResult(harness, [{ id: 1, content: "Finish the Ferment V2", status: "in_progress" }], {
			toolName: "create_todos",
		})
		const message = completionClaimTextMessage("Accepted answer.")
		await harness.fire("message_start", { type: "message_start", message })
		const ended = (await harness.fire("message_end", { type: "message_end", message })) as { message: typeof message }

		harness.setBranch([...harness.branch, messageEntry(ended.message, null)])
		await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, { status: "complete" })
		evaluateFermentV2Mock.mockResolvedValueOnce({
			verdict: "met",
			reason: "All requirements are evidenced.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
			acceptedFinalAnswer: "Accepted answer.",
		})
		await harness.fire("agent_end", { type: "agent_end", messages: [ended.message] })
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(harness.currentFermentV2()).toMatchObject({
			status: "active",
			lastEvaluation: { verdict: "met" },
		})
		expect(harness.sendMessage.mock.lastCall?.[0].content).toContain("Keep a visible, fully completed Todo list")

		harness.sendMessage.mockClear()
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		const bookkeeping = {
			role: "assistant",
			content: [{ type: "thinking", thinking: "Marking the final Todo done." }],
			stopReason: "stop",
			usage: { input: 0, output: 0 },
			timestamp: Date.now(),
		}
		await harness.fire("message_start", { type: "message_start", message: bookkeeping })
		const bookkeepingEnded = (await harness.fire("message_end", { type: "message_end", message: bookkeeping })) as {
			message: typeof bookkeeping
		}
		harness.setBranch([...harness.branch, messageEntry(bookkeepingEnded.message, null)])
		await harness.fire("turn_end", { ...terminalTurn(), message: bookkeepingEnded.message })
		await harness.fire("agent_end", { type: "agent_end", messages: [bookkeepingEnded.message] })
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(evaluateFermentV2Mock).toHaveBeenCalledTimes(1)
		expect(harness.currentFermentV2()).toMatchObject({ status: "active" })
		expect(harness.sendMessage).toHaveBeenCalledTimes(1)
		expect(harness.sendMessage.mock.lastCall?.[0]).toMatchObject({
			details: expect.objectContaining({ source: "evaluation_accepted" }),
		})
		await finishFinalAnswerTurn(harness, "Accepted answer.")
		expect(harness.currentFermentV2()).toMatchObject({ status: "complete" })
	})

	it("completes a retained visible accepted draft after status-only Todo settlement without another evaluation", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await modelTodoResult(harness, [
			{
				id: 1,
				content: "Finish the Ferment V2",
				status: "in_progress",
				activeForm: "Finishing",
				note: "Evidence: started",
			},
			{ id: 2, content: "Verify the Ferment V2", status: "pending", activeForm: "Verifying" },
		])
		harness.setBranch([
			...harness.branch,
			customEntry(TODO_CUSTOM_ENTRY_TYPE, {
				schemaVersion: TODO_TOOL_RESULT_SCHEMA_VERSION,
				scope: { kind: "global" },
				todos: [
					{
						id: 1,
						content: "Finish the Ferment V2",
						status: "in_progress",
						activeForm: "Finishing",
						note: "Evidence: started",
					},
					{ id: 2, content: "Verify the Ferment V2", status: "pending", activeForm: "Verifying" },
				],
				updatedAt: "2026-08-03T00:00:02.000Z",
			}),
		])
		const message = assistantTextMessage("Accepted answer.")
		await harness.fire("message_start", { type: "message_start", message })
		const ended = (await harness.fire("message_end", { type: "message_end", message })) as { message: typeof message }
		harness.setBranch([...harness.branch, messageEntry(ended.message, null)])
		await settleFermentV2(harness, "met", false, undefined, "Accepted answer.")
		expect(evaluateFermentV2Mock).toHaveBeenCalledTimes(1)

		harness.sendMessage.mockClear()
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await modelTodoResult(harness, [
			{ id: 2, content: "Verify the Ferment V2", status: "completed", activeForm: "Verifying" },
			{
				id: 1,
				content: "Finish the Ferment V2",
				status: "completed",
				activeForm: "Finishing",
				note: "Evidence: started",
			},
		])
		const thinkingOnly = {
			role: "assistant",
			content: [{ type: "thinking", thinking: "settled bookkeeping" }],
			stopReason: "stop",
			usage: { input: 0, output: 0 },
			timestamp: Date.now(),
		}
		await harness.fire("message_start", { type: "message_start", message: thinkingOnly })
		await harness.fire("message_end", { type: "message_end", message: thinkingOnly })
		await harness.fire("turn_end", { ...terminalTurn(), message: thinkingOnly })
		await harness.fire("agent_end", { type: "agent_end", messages: [thinkingOnly] })
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(evaluateFermentV2Mock).toHaveBeenCalledTimes(1)
		expect(harness.currentFermentV2()).toMatchObject({ status: "complete" })
		expect(harness.sendMessage).not.toHaveBeenCalled()
	})

	it("invalidates a retained accepted draft after substantive tool use", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await modelTodoResult(harness, [{ id: 1, content: "Finish the Ferment V2", status: "in_progress" }])
		const message = assistantTextMessage("Accepted answer before extra work.")
		await harness.fire("message_start", { type: "message_start", message })
		const ended = (await harness.fire("message_end", { type: "message_end", message })) as { message: typeof message }
		harness.setBranch([...harness.branch, messageEntry(ended.message, null)])
		await settleFermentV2(harness, "met", false, undefined, "Accepted answer before extra work.")

		await harness.fire("tool_execution_end", {
			type: "tool_execution_end",
			toolName: "bash",
			isError: false,
			result: { content: [{ type: "text", text: "extra work changed the answer basis" }] },
		})
		expect(harness.currentFermentV2()).not.toHaveProperty("lastEvaluation")

		harness.sendMessage.mockClear()
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await modelTodoResult(harness, [{ id: 1, content: "Finish the Ferment V2", status: "completed" }])
		const thinkingOnly = {
			role: "assistant",
			content: [{ type: "thinking", thinking: "settled bookkeeping" }],
			stopReason: "stop",
			usage: { input: 0, output: 0 },
			timestamp: Date.now(),
		}
		await harness.fire("message_start", { type: "message_start", message: thinkingOnly })
		await harness.fire("message_end", { type: "message_end", message: thinkingOnly })
		await harness.fire("agent_end", { type: "agent_end", messages: [thinkingOnly] })
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(evaluateFermentV2Mock).toHaveBeenCalledTimes(1)
		expect(harness.sendMessage.mock.lastCall?.[0]?.details?.source).not.toBe("evaluation_accepted")
	})

	it("does not retain a met verdict after Todo reopen", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await modelTodoResult(harness, [{ id: 1, content: "Finish the Ferment V2", status: "in_progress" }])
		const message = assistantTextMessage("Accepted answer.")
		await harness.fire("message_start", { type: "message_start", message })
		const ended = (await harness.fire("message_end", { type: "message_end", message })) as { message: typeof message }
		harness.setBranch([...harness.branch, messageEntry(ended.message, null)])
		await settleFermentV2(harness, "met", false, undefined, "Accepted answer.")

		harness.sendMessage.mockClear()
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await modelTodoResult(harness, [{ id: 1, content: "Finish the Ferment V2", status: "completed" }])
		await modelTodoResult(harness, [{ id: 1, content: "Finish the Ferment V2", status: "in_progress" }])

		expect(harness.currentFermentV2()).not.toHaveProperty("lastEvaluation")
		expect(harness.sendMessage.mock.lastCall?.[0]?.details?.source).not.toBe("evaluation_accepted")
	})

	// A session saved while Ferment or Todos was off restores without their tools.
	it("turns the Ferment and Todo tools back on and resumes after such a reload", async () => {
		await harness.command("ship it")
		const capturedBranch = [...harness.branch]

		const resumed = createHarness()
		resumed.setSession("session-a", capturedBranch)
		resumed.deactivateTools([...FERMENT_V2_TOOL_NAMES, ...TODO_TOOL_NAMES])
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })

		await vi.waitFor(() => expect(resumed.sendMessage).toHaveBeenCalled())
		expect(resumed.activeTools()).toEqual(expect.arrayContaining([...FERMENT_V2_TOOL_NAMES, ...TODO_TOOL_NAMES]))
		expect(resumed.currentFermentV2()).toMatchObject({ status: "active" })
	})

	describe("resume kick and an ACP host that is still loading the session", () => {
		const resumeKicks = (h: ReturnType<typeof createHarness>) =>
			h.sendMessage.mock.calls.filter(([sent]) => sent?.details?.source === "session_start_resume")

		async function startResumedSession(): Promise<ReturnType<typeof createHarness>> {
			await harness.command("ship it")
			const resumed = createHarness()
			resumed.setSession("session-a", [...harness.branch])
			return resumed
		}

		async function startUnderFakeTimers(resumed: ReturnType<typeof createHarness>): Promise<void> {
			const started = resumed.fire("session_start", { type: "session_start", reason: "resume" })
			await vi.runAllTimersAsync()
			await started
		}

		afterEach(() => {
			discardPendingSession("session-a")
			vi.useRealTimers()
		})

		it("waits until the host marks the session ready, then resumes once", async () => {
			const resumed = await startResumedSession()
			markSessionPending("session-a")
			vi.useFakeTimers()

			await startUnderFakeTimers(resumed)
			expect(resumeKicks(resumed)).toHaveLength(0)

			markSessionReady("session-a")
			await vi.runAllTimersAsync()
			expect(resumeKicks(resumed)).toHaveLength(1)
			expect(resumed.currentFermentV2()).toMatchObject({ status: "active" })
		})

		it("never resumes when the host discards the session because the load failed", async () => {
			const resumed = await startResumedSession()
			markSessionPending("session-a")
			vi.useFakeTimers()

			await startUnderFakeTimers(resumed)
			discardPendingSession("session-a")
			markSessionReady("session-a")
			await vi.runAllTimersAsync()

			expect(resumeKicks(resumed)).toHaveLength(0)
		})

		it("resumes without waiting when no host marked the session pending (TUI)", async () => {
			const resumed = await startResumedSession()
			vi.useFakeTimers()

			await startUnderFakeTimers(resumed)

			expect(resumeKicks(resumed)).toHaveLength(1)
		})

		it("skips the kick when the objective status changed while the host was loading", async () => {
			const resumed = await startResumedSession()
			markSessionPending("session-a")
			vi.useFakeTimers()

			await startUnderFakeTimers(resumed)
			const paused = resumed.command("pause")
			await vi.runAllTimersAsync()
			await paused
			markSessionReady("session-a")
			await vi.runAllTimersAsync()

			expect(resumeKicks(resumed)).toHaveLength(0)
		})
	})

	it("drops a replayed met verdict with completed Todos when no accepted draft is restorable", async () => {
		await harness.command("ship it")
		const current = harness.currentFermentV2()
		if (!current) throw new Error("expected active Ferment V2")
		harness.setBranch([...harness.branch, ...completedMetStateEntries(current)])
		const capturedBranch = [...harness.branch]

		const resumed = createHarness()
		resumed.setSession("session-a", capturedBranch)
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })

		expect(resumed.currentFermentV2()).toMatchObject({ status: "active" })
		expect(resumed.currentFermentV2()).not.toHaveProperty("lastEvaluation")
		expect(resumed.sendMessage.mock.calls.some(([sent]) => sent?.details?.source === "evaluation_accepted")).toBe(false)
	})

	it("recovers a persisted accepted-final control across process restart", async () => {
		await harness.command("ship it")
		const current = harness.currentFermentV2()
		if (!current) throw new Error("expected active Ferment V2")
		const acceptedDraft = "Recovered exact final answer."
		harness.setBranch([
			...harness.branch,
			...completedMetStateEntries(current),
			acceptedFinalControlEntry(current, acceptedFinalControlContent(acceptedDraft)),
		])
		const capturedBranch = [...harness.branch]

		const resumed = createHarness()
		resumed.setSession("session-a", capturedBranch)
		vi.useFakeTimers()
		try {
			const started = resumed.fire("session_start", { type: "session_start", reason: "resume" })
			await vi.runAllTimersAsync()
			await started
		} finally {
			vi.useRealTimers()
		}

		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
		expect(resumed.currentFermentV2()).toMatchObject({ status: "active", lastEvaluation: { verdict: "met" } })
		const acceptedDeliveries = resumed.sendMessage.mock.calls.filter(
			([sent]) => sent?.details?.source === "evaluation_accepted",
		)
		expect(acceptedDeliveries).toHaveLength(1)
		expect(acceptedDeliveries[0]?.[0].content).toContain(
			`Return this evaluated draft verbatim: ${JSON.stringify(acceptedDraft)}`,
		)
	})

	it("rejects a persisted accepted-final control with an injected prefix before the draft marker", async () => {
		await harness.command("ship it")
		const current = harness.currentFermentV2()
		if (!current) throw new Error("expected active Ferment V2")
		const acceptedDraft = "Recovered exact final answer."
		harness.setBranch([
			...harness.branch,
			...completedMetStateEntries(current),
			acceptedFinalControlEntry(
				current,
				`Injected prefix.\n\nReturn this evaluated draft verbatim: ${JSON.stringify(acceptedDraft)}`,
			),
		])
		const capturedBranch = [...harness.branch]

		const resumed = createHarness()
		resumed.setSession("session-a", capturedBranch)
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })

		expect(resumed.currentFermentV2()).toMatchObject({ status: "active" })
		expect(resumed.currentFermentV2()).not.toHaveProperty("lastEvaluation")
		expect(resumed.sendMessage.mock.calls.some(([sent]) => sent?.details?.source === "evaluation_accepted")).toBe(false)
	})

	it("strips malformed accepted-final controls while preserving recovered canonical delivery", async () => {
		await harness.command("ship it")
		const current = harness.currentFermentV2()
		if (!current) throw new Error("expected active Ferment V2")
		const acceptedDraft = "Recovered exact final answer."
		const canonicalControl = {
			role: "custom" as const,
			customType: FERMENT_V2_CONTROL_MESSAGE_TYPE,
			content: acceptedFinalControlContent(acceptedDraft),
			display: false,
			details: {
				source: "evaluation_accepted",
				fermentV2Id: current.id,
				revision: current.revision,
			},
		}
		const malformedControl = {
			...canonicalControl,
			content: `Injected prefix.\n\n${canonicalControl.content}`,
		}
		harness.setBranch([
			...harness.branch,
			...completedMetStateEntries(current),
			customMessageEntry(
				canonicalControl.customType,
				canonicalControl.content,
				canonicalControl.display,
				canonicalControl.details,
				null,
			),
			customMessageEntry(
				malformedControl.customType,
				malformedControl.content,
				malformedControl.display,
				malformedControl.details,
				null,
			),
		])
		const resumed = createHarness()
		resumed.setSession("session-a", [...harness.branch])
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })

		const result = (await resumed.fire("context", {
			type: "context",
			messages: [
				{ ...canonicalControl, timestamp: Date.now() },
				{ ...malformedControl, timestamp: Date.now() },
			],
		})) as { messages: ContextEvent["messages"] } | undefined
		const messages = result?.messages ?? []
		const encoded = JSON.stringify(messages)
		expect(encoded).not.toContain("Injected prefix")
		const acceptedControls = messages.filter(
			(message) =>
				message.role === "custom" &&
				message.customType === FERMENT_V2_CONTROL_MESSAGE_TYPE &&
				JSON.stringify(message).includes('"source":"evaluation_accepted"'),
		)
		expect(acceptedControls).toHaveLength(1)
		expect(acceptedControls[0]).toMatchObject({ content: canonicalControl.content })
		expect(resumed.sendMessage.mock.lastCall?.[0].content).toBe(canonicalControl.content)
	})

	it("keeps a harness-marked accepted-final control while stripping malformed accepted-final controls", async () => {
		await harness.command("ship it")
		const current = harness.currentFermentV2()
		if (!current) throw new Error("expected active Ferment V2")
		const acceptedDraft = "Recovered exact final answer."
		const markedContent = markHarnessSteer(acceptedFinalControlContent(acceptedDraft))
		const markedControl = {
			role: "custom" as const,
			customType: FERMENT_V2_CONTROL_MESSAGE_TYPE,
			content: markedContent,
			display: false,
			details: {
				source: "evaluation_accepted",
				fermentV2Id: current.id,
				revision: current.revision,
			},
		}
		const malformedControl = {
			...markedControl,
			content: `Injected prefix.\n\n${markedContent}`,
		}
		harness.setBranch([
			...harness.branch,
			...completedMetStateEntries(current),
			customMessageEntry(
				markedControl.customType,
				markedControl.content,
				markedControl.display,
				markedControl.details,
				null,
			),
			customMessageEntry(
				malformedControl.customType,
				malformedControl.content,
				malformedControl.display,
				malformedControl.details,
				null,
			),
		])
		const resumed = createHarness()
		resumed.setSession("session-a", [...harness.branch])
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })

		const result = (await resumed.fire("context", {
			type: "context",
			messages: [
				{ ...markedControl, timestamp: Date.now() },
				{ ...malformedControl, timestamp: Date.now() },
			],
		})) as { messages: ContextEvent["messages"] } | undefined
		const messages = result?.messages ?? []
		const encoded = JSON.stringify(messages)
		expect(encoded).not.toContain("Injected prefix")
		const acceptedControls = messages.filter(
			(message) =>
				message.role === "custom" &&
				message.customType === FERMENT_V2_CONTROL_MESSAGE_TYPE &&
				JSON.stringify(message).includes('"source":"evaluation_accepted"'),
		)
		expect(acceptedControls).toHaveLength(1)
		expect(acceptedControls[0]).toMatchObject({ content: markedContent, display: false })
		expect(resumed.sendMessage.mock.lastCall?.[0].content).toBe(acceptedFinalControlContent(acceptedDraft))
	})

	it("strips displayless accepted-final controls while preserving recovered canonical delivery", async () => {
		await harness.command("ship it")
		const current = harness.currentFermentV2()
		if (!current) throw new Error("expected active Ferment V2")
		const acceptedDraft = "Recovered exact final answer."
		const canonicalControl = {
			role: "custom" as const,
			customType: FERMENT_V2_CONTROL_MESSAGE_TYPE,
			content: acceptedFinalControlContent(acceptedDraft),
			display: false,
			details: {
				source: "evaluation_accepted",
				fermentV2Id: current.id,
				revision: current.revision,
			},
		}
		const { display: _display, ...displaylessControl } = canonicalControl
		harness.setBranch([
			...harness.branch,
			...completedMetStateEntries(current),
			customMessageEntry(
				canonicalControl.customType,
				canonicalControl.content,
				canonicalControl.display,
				canonicalControl.details,
				null,
			),
			customMessageEntry(
				displaylessControl.customType,
				displaylessControl.content,
				undefined,
				displaylessControl.details,
				null,
			),
		])
		const resumed = createHarness()
		resumed.setSession("session-a", [...harness.branch])
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })

		const result = (await resumed.fire("context", {
			type: "context",
			messages: [
				{ ...canonicalControl, timestamp: Date.now() },
				{ ...displaylessControl, timestamp: Date.now() },
			],
		})) as { messages: ContextEvent["messages"] } | undefined
		const messages = result?.messages ?? []
		const acceptedControls = messages.filter(
			(message) =>
				message.role === "custom" &&
				message.customType === FERMENT_V2_CONTROL_MESSAGE_TYPE &&
				JSON.stringify(message).includes('"source":"evaluation_accepted"'),
		)
		expect(acceptedControls).toHaveLength(1)
		expect(acceptedControls[0]).toMatchObject({ content: canonicalControl.content, display: false })
		expect(resumed.sendMessage.mock.lastCall?.[0].content).toBe(canonicalControl.content)
	})

	it("drops a retained accepted draft across same-session tree replay", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await modelTodoResult(harness, [{ id: 1, content: "Finish the Ferment V2", status: "in_progress" }])
		const message = assistantTextMessage("Branch-local accepted answer.")
		await harness.fire("message_start", { type: "message_start", message })
		const ended = (await harness.fire("message_end", { type: "message_end", message })) as { message: typeof message }
		harness.setBranch([...harness.branch, messageEntry(ended.message, null)])
		await settleFermentV2(harness, "met", false, undefined, "Branch-local accepted answer.")
		expect(harness.currentFermentV2()).toMatchObject({ lastEvaluation: { verdict: "met" } })

		await harness.fire("session_tree", { type: "session_tree", oldLeafId: "before", newLeafId: "after" })

		expect(harness.currentFermentV2()).toMatchObject({ status: "active" })
		expect(harness.currentFermentV2()).not.toHaveProperty("lastEvaluation")
	})

	it.each([
		{
			name: "adds a Todo",
			todos: [
				{ id: 1, content: "Finish the Ferment V2", status: "completed" },
				{ id: 2, content: "Verify the Ferment V2", status: "completed" },
			],
		},
		{ name: "removes a Todo", todos: [] },
		{
			name: "changes content",
			todos: [{ id: 1, content: "Finish the Ferment V2 plus new requirement", status: "completed" }],
		},
		{
			name: "changes activeForm",
			todos: [{ id: 1, content: "Finish the Ferment V2", status: "completed", activeForm: "New active form" }],
		},
		{
			name: "changes note",
			todos: [{ id: 1, content: "Finish the Ferment V2", status: "completed", note: "Evidence: new note" }],
		},
		{
			name: "duplicates a Todo id",
			previousTodos: [
				{ id: 1, content: "Finish the Ferment V2", status: "in_progress" },
				{ id: 2, content: "Verify the Ferment V2", status: "in_progress" },
			],
			todos: [
				{ id: 1, content: "Finish the Ferment V2", status: "completed" },
				{ id: 1, content: "Finish the Ferment V2", status: "completed" },
			],
		},
	] satisfies Array<{
		name: string
		previousTodos?: TodoItem[]
		todos: TodoItem[]
	}>)("invalidates a retained accepted draft when a model Todo result $name", async ({ todos, previousTodos }) => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await modelTodoResult(
			harness,
			previousTodos ?? [{ id: 1, content: "Finish the Ferment V2", status: "in_progress" }],
		)
		const message = assistantTextMessage("Accepted answer.")
		await harness.fire("message_start", { type: "message_start", message })
		const ended = (await harness.fire("message_end", { type: "message_end", message })) as { message: typeof message }
		harness.setBranch([...harness.branch, messageEntry(ended.message, null)])
		await settleFermentV2(harness, "met", false, undefined, "Accepted answer.")

		harness.sendMessage.mockClear()
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await modelTodoResult(harness, todos)

		expect(harness.currentFermentV2()).not.toHaveProperty("lastEvaluation")
		expect(harness.sendMessage.mock.lastCall?.[0]?.details?.source).not.toBe("evaluation_accepted")
	})

	it("retries accepted final-answer delivery after pause and resume", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		await settleFermentV2(harness, "met", false)

		await harness.command("pause")
		harness.sendMessage.mockClear()
		await harness.command("resume")

		expect(harness.sendMessage.mock.lastCall?.[0]).toMatchObject({
			details: expect.objectContaining({ source: "evaluation_accepted" }),
		})
		await finishFinalAnswerTurn(harness, "Delivered after retry.")
		expect(harness.currentFermentV2()).toMatchObject({ status: "complete" })
	})

	it("retries final-answer delivery after a failed delivery turn", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		const message = assistantTextMessage("Accepted answer before failed delivery.")
		await harness.fire("message_start", { type: "message_start", message })
		const ended = (await harness.fire("message_end", { type: "message_end", message })) as { message: typeof message }
		harness.setBranch([...harness.branch, messageEntry(ended.message, null)])
		await settleFermentV2(harness, "met", false, undefined, "Accepted answer before failed delivery.")
		expect(harness.sendMessage.mock.lastCall?.[0].content).toContain(
			'Return this evaluated draft verbatim: "Accepted answer before failed delivery."',
		)
		await finishFinalAnswerTurn(harness, "Partial answer.", "error")
		expect(harness.currentFermentV2()).toMatchObject({ status: "paused", lastEvaluation: { verdict: "met" } })

		harness.sendMessage.mockClear()
		await harness.command("resume")
		expect(harness.sendMessage.mock.lastCall?.[0]).toMatchObject({
			details: expect.objectContaining({ source: "evaluation_accepted" }),
		})
		expect(harness.sendMessage.mock.lastCall?.[0].content).toContain(
			'Return this evaluated draft verbatim: "Accepted answer before failed delivery."',
		)
		await finishFinalAnswerTurn(harness, "Accepted answer before failed delivery.")
		expect(harness.currentFermentV2()).toMatchObject({ status: "complete" })
	})

	it("pauses when final-answer delivery rewrites the accepted draft", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		const message = assistantTextMessage("Accepted answer.")
		await harness.fire("message_start", { type: "message_start", message })
		const ended = (await harness.fire("message_end", { type: "message_end", message })) as { message: typeof message }
		harness.setBranch([...harness.branch, messageEntry(ended.message, null)])
		await settleFermentV2(harness, "met", false, undefined, "Accepted answer.")

		await finishFinalAnswerTurn(harness, "Accepted answer with extra text.")

		expect(harness.currentFermentV2()).toMatchObject({ status: "paused", lastEvaluation: { verdict: "met" } })
	})

	it("preserves an accepted final answer split across text blocks", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		const message = assistantTextMessage(["Hello ", "world"])
		await harness.fire("message_start", { type: "message_start", message })
		const ended = (await harness.fire("message_end", { type: "message_end", message })) as { message: typeof message }
		harness.setBranch([...harness.branch, messageEntry(ended.message, null)])
		await settleFermentV2(harness, "met", false, undefined, "Hello world")

		await finishFinalAnswerTurn(harness, ["Hello ", "world"])

		expect(harness.currentFermentV2()).toMatchObject({ status: "complete" })
	})

	it("drops a paused met verdict after replay loses the accepted draft", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		const message = assistantTextMessage("Accepted answer before failed delivery.")
		await harness.fire("message_start", { type: "message_start", message })
		const ended = (await harness.fire("message_end", { type: "message_end", message })) as { message: typeof message }
		harness.setBranch([...harness.branch, messageEntry(ended.message, null)])
		await settleFermentV2(harness, "met", false, undefined, "Accepted answer before failed delivery.")
		await finishFinalAnswerTurn(harness, "Partial answer.", "error")
		expect(harness.currentFermentV2()).toMatchObject({ status: "paused", lastEvaluation: { verdict: "met" } })
		const capturedBranch = [...harness.branch]

		const resumed = createHarness()
		resumed.setSession("session-a", capturedBranch)
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })

		expect(resumed.currentFermentV2()).toMatchObject({ status: "paused" })
		expect(resumed.currentFermentV2()).not.toHaveProperty("lastEvaluation")

		await resumed.command("resume")

		expect(resumed.currentFermentV2()).toMatchObject({ status: "active" })
		expect(resumed.sendMessage.mock.calls.some(([sent]) => sent?.details?.source === "evaluation_accepted")).toBe(false)
	})

	it("blocks tools while delivering an accepted final answer", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		await settleFermentV2(harness, "met", false)
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })

		expect(await harness.fire("tool_call", { type: "tool_call", toolName: "bash", input: {} })).toMatchObject({
			block: true,
			reason: expect.stringContaining("final answer"),
		})
		await finishFinalAnswerTurn(harness, "Delivered without tools.")
		expect(harness.currentFermentV2()).toMatchObject({ status: "complete" })
	})

	it("invalidates accepted final-answer delivery when the user changes Todos", async () => {
		registerTodosCommand(harness.pi)
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		await settleFermentV2(harness, "met", false)
		expect(harness.currentFermentV2()).toMatchObject({ lastEvaluation: { verdict: "met" } })

		await harness.runCommand("todos", "add Verify the changed result")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })

		expect(harness.currentFermentV2()).not.toHaveProperty("lastEvaluation")
		expect(await harness.fire("tool_call", { type: "tool_call", toolName: "bash", input: {} })).toBeUndefined()
	})

	it.each([
		"queued",
		"active",
	] as const)("preserves %s final-answer delivery across same-session replay", async (phase) => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		harness.setBranch([
			...harness.branch,
			customEntry(TODO_CUSTOM_ENTRY_TYPE, {
				schemaVersion: TODO_TOOL_RESULT_SCHEMA_VERSION,
				scope: { kind: "global" },
				todos: [{ id: 1, content: "Finish the Ferment V2", status: "completed" }],
				updatedAt: "2026-08-03T00:00:02.000Z",
			}),
		])
		await settleFermentV2(harness, "met", false)
		if (phase === "active") {
			await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		}

		await harness.fire("session_tree", { type: "session_tree", oldLeafId: "before", newLeafId: "after" })
		if (phase === "queued") {
			await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		}

		expect(await harness.fire("tool_call", { type: "tool_call", toolName: "bash", input: {} })).toMatchObject({
			block: true,
			reason: expect.stringContaining("final answer"),
		})
	})

	it.each([
		"pause",
		"edit",
		"clear",
	] as const)("removes an already queued final-answer control after %s", async (action) => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		await settleFermentV2(harness, "met", false)
		const finalControl = harness.sendMessage.mock.calls.find(
			([message]) => message?.details?.source === "evaluation_accepted",
		)?.[0]
		if (!finalControl) throw new Error("expected queued final-answer control")

		await harness.command(action === "edit" ? "edit revised objective" : action)
		const originalMessages: ContextEvent["messages"] = [{ role: "custom", ...finalControl, timestamp: Date.now() }]
		const result = (await harness.fire("context", {
			type: "context",
			messages: originalMessages,
		})) as { messages: ContextEvent["messages"] } | undefined

		expect(JSON.stringify(result?.messages ?? originalMessages)).not.toContain(
			"The objective is complete and ready for user delivery",
		)
	})

	it("treats missing usage fields as zero", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })

		await harness.fire("turn_end", terminalTurn("stop", { input: 25 }))

		expect(harness.currentFermentV2()?.tokensUsed).toBe(25)
	})

	it("allows work tools but requires visible settled todos before ending every Ferment V2 revision", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() })

		expect(await harness.fire("tool_call", { type: "tool_call", toolName: "bash", input: {} })).toBeUndefined()
		expect(
			await harness.fire("tool_call", { type: "tool_call", toolName: GET_FERMENT_V2_TOOL_NAME, input: {} }),
		).toBeUndefined()
		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "blocked", reason: "needs user input" },
			}),
		).toBeUndefined()
		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete" },
			}),
		).toMatchObject({ block: true, reason: expect.stringContaining("visible tactical todo") })

		await modelTodoResult(harness, [{ id: 1, content: "Implement the Ferment V2", status: "in_progress" }], {
			toolName: "create_todos",
			updatedAt: "2026-08-03T00:00:01.000Z",
		})
		expect(await harness.fire("tool_call", { type: "tool_call", toolName: "bash", input: {} })).toBeUndefined()
		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete" },
			}),
		).toMatchObject({ block: true, reason: expect.stringContaining("settle every item") })

		await modelTodoResult(harness, [{ id: 1, content: "Implement the Ferment V2", status: "completed" }], {
			toolName: "mark_todo",
		})
		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete" },
			}),
		).toBeUndefined()
		await modelTodoResult(harness, [], {
			toolName: "clear_todos",
			updatedAt: "2026-08-03T00:00:03.000Z",
		})
		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete" },
			}),
		).toMatchObject({ block: true, reason: expect.stringContaining("without clearing") })

		harness.setSession("session-b", [])
		await harness.fire("session_start", { type: "session_start", reason: "new" })
		await harness.command("another session Ferment V2")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() })
		expect(await harness.fire("tool_call", { type: "tool_call", toolName: "bash", input: {} })).toBeUndefined()
		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete" },
			}),
		).toMatchObject({ block: true })

		await harness.command("edit changed objective")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete" },
			}),
		).toMatchObject({ block: true })
	})

	it("ignores todo results from a non-visible scope", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() })
		await harness.fire("tool_execution_end", {
			type: "tool_execution_end",
			toolName: "create_todos",
			isError: false,
			result: {
				details: {
					scope: { kind: "ferment-step", phaseId: "phase-a", stepId: "step-a" },
					todos: [{ content: "Hidden work", status: "in_progress" }],
				},
			},
		})

		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete" },
			}),
		).toMatchObject({ block: true })
	})

	it("ignores malformed todo result scopes", async () => {
		await harness.command("ship it")

		await expect(
			harness.fire("tool_execution_end", {
				type: "tool_execution_end",
				toolName: "create_todos",
				isError: false,
				result: { details: { scope: { kind: "unknown" }, todos: [] } },
			}),
		).resolves.toBeUndefined()
		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete" },
			}),
		).toMatchObject({ block: true })
	})

	it("prefills the editor and rejects a concurrent edit conflict", async () => {
		await harness.command("original")
		harness.ui.editor.mockImplementationOnce(async (_title, prefilled) => {
			expect(prefilled).toBe("original")
			await harness.command("edit concurrent")
			return "stale editor value"
		})

		await harness.command("edit")

		expect(harness.currentFermentV2()).toMatchObject({ objective: "concurrent", revision: 2 })
		expect(harness.ui.notify).toHaveBeenCalledWith(
			"The Ferment changed while the editor was open. Reopen /ferment edit to edit the current revision.",
			"warning",
		)
	})

	it("updates the active revision without cancelling the current turn", async () => {
		await harness.command("original")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.setIdle(false)
		harness.sendMessage.mockClear()
		harness.waitForIdle.mockImplementationOnce(() => new Promise<void>(() => undefined))

		await harness.command("edit revised")

		expect(harness.abort).not.toHaveBeenCalled()
		expect(harness.waitForIdle).not.toHaveBeenCalled()
		expect(harness.currentFermentV2()).toMatchObject({ objective: "revised", revision: 2, status: "active" })
		expect(harness.sendMessage).not.toHaveBeenCalled()

		await harness.fire("turn_end", terminalTurn("stop"))
		harness.setIdle(true)
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(harness.sendMessage).toHaveBeenCalledOnce()
		expect(harness.sendMessage.mock.lastCall?.[0]?.details).toMatchObject({ source: "edit", revision: 2 })

		expect(harness.currentFermentV2()).toMatchObject({ objective: "revised", revision: 2, status: "active" })
		expect(harness.ui.notify).not.toHaveBeenCalledWith(
			"Ferment paused because the agent turn was cancelled.",
			"warning",
		)
	})

	it("finishes and accounts a superseded turn without evaluating it as the edited revision", async () => {
		await harness.command("--tokens 100 original")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		const message = assistantTextMessage("Revision one finished its running operation.")
		await harness.fire("message_start", { type: "message_start", message })

		await harness.command("edit revised")
		const ended = await harness.fire("message_end", { type: "message_end", message })
		await harness.fire("turn_end", terminalTurn("stop", { input: 60, output: 39 }))
		evaluateFermentV2Mock.mockClear()
		await harness.fire("agent_end", { type: "agent_end", messages: [message] })
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(ended).toMatchObject({ message: { content: [] } })
		expect(harness.currentFermentV2()).toMatchObject({
			objective: "revised",
			revision: 2,
			status: "active",
			tokensUsed: 99,
		})
		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
	})

	it("waits before a user Todo mutation and resumes from the updated list", async () => {
		registerTodosCommand(harness.pi)
		await harness.command("ship it")
		const details = applyWriteTodos(
			{ todos: [{ content: "Keep until the user clears it", status: "in_progress" }] },
			"session-a",
		)
		harness.appendEntry(TODO_CUSTOM_ENTRY_TYPE, details)
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.setIdle(false)
		harness.sendMessage.mockClear()
		await harness.runCommand("todos", "collapse")
		expect(harness.waitForIdle).not.toHaveBeenCalled()
		let releaseIdle: () => void = () => undefined
		harness.waitForIdle.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					releaseIdle = resolve
				}),
		)

		const clear = harness.runCommand("todos", "clear")
		await vi.waitFor(() => expect(harness.waitForIdle).toHaveBeenCalledOnce())
		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session-a")).toHaveLength(1)
		harness.setIdle(true)
		releaseIdle()
		await clear

		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session-a")).toEqual([])
		expect(harness.abort).not.toHaveBeenCalled()
		expect(harness.sendMessage).toHaveBeenCalledTimes(2)
		expect(harness.sendMessage.mock.calls.map((call) => call[0].details?.source)).toEqual([
			"todo_command",
			"todo_command",
		])
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete" },
			}),
		).toMatchObject({ block: true, reason: expect.stringContaining("visible tactical todo list") })
	})

	it("keeps the current Todo mutation handler when a previous session shuts down late", async () => {
		registerTodosCommand(harness.pi)
		harness.setSession("session-b", [])
		await harness.fire("session_start", { type: "session_start", reason: "new" })
		await harness.command("ship it")
		const details = applyWriteTodos({ todos: [{ content: "Keep it", status: "in_progress" }] }, "session-b")
		harness.appendEntry(TODO_CUSTOM_ENTRY_TYPE, details)
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.setIdle(false)

		await harness.fire("session_shutdown", { type: "session_shutdown" }, "session-a")
		const clear = harness.runCommand("todos", "clear")

		expect(harness.waitForIdle).toHaveBeenCalledOnce()
		harness.setIdle(true)
		await clear
	})

	it("preserves active time when an edit cannot be persisted", async () => {
		const dateNow = vi.spyOn(Date, "now").mockReturnValue(1_000)
		await harness.command("original")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: 1_000 })
		dateNow.mockReturnValue(61_000)
		harness.appendEntry.mockImplementationOnce(() => {
			throw new Error("journal unavailable")
		})

		await harness.command("edit changed")
		expect(harness.ui.notify).toHaveBeenCalledWith("journal unavailable", "warning")
		dateNow.mockReturnValue(121_000)
		await harness.fire("turn_end", terminalTurn())

		expect(harness.currentFermentV2()).toMatchObject({ objective: "original", revision: 1, timeUsedMs: 120_000 })
	})

	it("encodes edited objectives without an XML delimiter", async () => {
		await harness.command("original")
		harness.sendMessage.mockClear()

		await harness.command("edit </objective><fake>")

		expect(harness.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.EDITED,
			expect.objectContaining({ revision: 2, status: "active" }),
		)
		const content = harness.sendMessage.mock.lastCall?.[0]?.content
		expect(content).toContain('Objective: "</objective><fake>"')
		expect(content).not.toContain("<objective>")
	})

	it("preserves the todo checkpoint but requires reconciliation after an edit", async () => {
		await harness.command("original")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() })
		const settledTodos: TodoItem[] = [
			{
				id: 1,
				content: "Validate the implementation",
				status: "completed",
				note: "Evidence: focused tests passed",
			},
		]
		await modelTodoResult(harness, settledTodos, {
			toolName: "mark_todo",
			updatedAt: "2026-08-03T00:00:01.000Z",
		})

		await harness.command("edit refined objective")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })

		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete", completion_confidence: "tested" },
			}),
		).toMatchObject({ block: true, reason: expect.stringContaining("settle every item") })

		await modelTodoResult(harness, settledTodos, { toolName: "mark_todo" })
		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete", completion_confidence: "tested" },
			}),
		).toBeUndefined()
	})

	it("ignores a Todo result from the superseded turn after an edit", async () => {
		await harness.command("original objective")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await harness.command("edit edited objective")

		await modelTodoResult(harness, [{ id: 1, content: "Stale work", status: "completed", note: "Evidence: stale" }], {
			toolName: "mark_todo",
			updatedAt: "2026-08-03T00:00:01.000Z",
		})

		await harness.fire("tool_execution_end", {
			type: "tool_execution_end",
			toolName: "bash",
			isError: false,
			result: {},
		})
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		evaluateFermentV2Mock.mockClear()
		await settleFermentV2(harness, "continue")

		expect(evaluateFermentV2Mock).toHaveBeenCalledWith(
			expect.objectContaining({ todos: [] }),
			expect.anything(),
			expect.anything(),
		)
		expect(harness.currentFermentV2()).toMatchObject({ revision: 2, unchangedContinuationTurns: 1 })
	})

	it("blocks Todo writes emitted by a superseded turn after an edit", async () => {
		await harness.command("original objective")
		applyWriteTodos({ todos: [{ content: "Keep current plan", status: "in_progress" }] }, "session-a")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await harness.command("edit edited objective")
		await harness.fire("message_start", {
			type: "message_start",
			message: {
				role: "assistant",
				content: [],
				stopReason: "toolUse",
				usage: { input: 0, output: 0 },
				timestamp: Date.now(),
			},
		})

		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: "create_todos",
				input: { todos: [{ content: "Stale revision-one work", status: "in_progress" }] },
			}),
		).toMatchObject({
			block: true,
			reason: expect.stringContaining("objective changed"),
		})
		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session-a")).toMatchObject([
			{ content: "Keep current plan", status: "in_progress" },
		])
		expect(harness.abort).not.toHaveBeenCalled()

		await harness.fire("turn_end", terminalTurn())
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await harness.fire("message_start", {
			type: "message_start",
			message: {
				role: "assistant",
				content: [],
				stopReason: "toolUse",
				usage: { input: 0, output: 0 },
				timestamp: Date.now(),
			},
		})
		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: "create_todos",
				input: { todos: [{ content: "Current revision work", status: "in_progress" }] },
			}),
		).toBeUndefined()
	})

	it("accounts a superseded turn without applying its interruption to the edited revision", async () => {
		const dateNow = vi.spyOn(Date, "now").mockReturnValue(1_000)
		await harness.command("original objective")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: 1_000 })

		dateNow.mockReturnValue(2_000)
		await harness.command("edit edited objective")
		expect(harness.currentFermentV2()).toMatchObject({
			revision: 2,
			status: "active",
			tokensUsed: 0,
			timeUsedMs: 1_000,
		})

		dateNow.mockReturnValue(5_000)
		await harness.fire("turn_end", terminalTurn("aborted", { input: 80, output: 20 }))
		expect(harness.currentFermentV2()).toMatchObject({
			revision: 2,
			status: "active",
			tokensUsed: 100,
			timeUsedMs: 4_000,
		})

		evaluateFermentV2Mock.mockClear()
		await settleFermentV2(harness, "continue")
		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
		expect(harness.currentFermentV2()).toMatchObject({ revision: 2, status: "active" })
		expect(harness.currentFermentV2()?.consecutiveErrorTurns).toBeUndefined()
	})

	it("pauses, resumes, clears, and restores the clear tombstone", async () => {
		await harness.command("ship it")
		harness.setIdle(false)
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.sendMessage.mockClear()

		await harness.command("pause")
		expect(harness.currentFermentV2()?.status).toBe("paused")
		expect(harness.sendMessage).toHaveBeenCalledOnce()
		expect(harness.sendMessage.mock.lastCall?.[0]).toMatchObject({
			content: expect.stringContaining("Finish the operation already running, then stop"),
			details: expect.objectContaining({ source: "pause" }),
		})
		expect(harness.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.PAUSED,
			expect.objectContaining({ reason: "user", status: "paused" }),
		)
		const sentAfterPause = harness.sendMessage.mock.calls.length
		await harness.fire("turn_end", terminalTurn())
		expect(harness.sendMessage).toHaveBeenCalledTimes(sentAfterPause)
		harness.setIdle(true)

		await harness.command("resume")
		expect(harness.currentFermentV2()?.status).toBe("active")
		expect(harness.sendMessage.mock.lastCall?.[0]).toMatchObject({
			details: expect.objectContaining({ source: "resume" }),
		})

		harness.sendMessage.mockClear()
		await harness.command("clear")
		expect(harness.currentFermentV2()).toBeUndefined()
		expect(harness.sendMessage).not.toHaveBeenCalled()
		expect(harness.latestJournal()).toMatchObject({ op: "clear" })

		await harness.fire("session_start", { type: "session_start", reason: "resume" })
		expect(harness.currentFermentV2()).toBeUndefined()
		expect((await harness.tool(GET_FERMENT_V2_TOOL_NAME, {})).details.fermentV2).toBeNull()
	})

	it("does not compete with the incoming prompt when a headless session resumes", async () => {
		await harness.command("ship it")
		const capturedBranch = [...harness.branch]

		const resumed = createHarness({ hasUI: false })
		resumed.setSession("session-a", capturedBranch)
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })

		expect(resumed.currentFermentV2()?.status).toBe("active")
		expect(resumed.sendMessage).not.toHaveBeenCalled()
	})

	it("does not double-queue a continuation across repeated resume session_start events", async () => {
		await harness.command("ship it")
		const capturedBranch = [...harness.branch]

		const resumed = createHarness()
		resumed.setSession("session-a", capturedBranch)
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })
		expect(resumed.sendMessage).toHaveBeenCalledTimes(1)

		await resumed.fire("session_start", { type: "session_start", reason: "resume" })
		expect(resumed.sendMessage).toHaveBeenCalledTimes(1)
	})

	it("does not schedule a continuation turn when resuming a non-active Ferment V2", async () => {
		await harness.command("ship it")
		harness.setIdle(false)
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await harness.command("pause")
		expect(harness.currentFermentV2()?.status).toBe("paused")
		const capturedBranch = [...harness.branch]

		const resumed = createHarness()
		resumed.setSession("session-a", capturedBranch)
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })

		expect(resumed.currentFermentV2()?.status).toBe("paused")
		expect(resumed.sendMessage).not.toHaveBeenCalled()
	})

	it("does not schedule a continuation turn on resume when a user message is already pending", async () => {
		await harness.command("ship it")
		const capturedBranch = [...harness.branch]

		const resumed = createHarness()
		resumed.setSession("session-a", capturedBranch)
		resumed.setPending(true)
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })

		expect(resumed.currentFermentV2()?.status).toBe("active")
		expect(resumed.sendMessage).not.toHaveBeenCalled()
	})

	it("does not schedule a continuation turn on resume when the session is already busy", async () => {
		await harness.command("ship it")
		const capturedBranch = [...harness.branch]

		const resumed = createHarness()
		resumed.setSession("session-a", capturedBranch)
		resumed.setIdle(false)
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })

		expect(resumed.currentFermentV2()?.status).toBe("active")
		expect(resumed.sendMessage).not.toHaveBeenCalled()
	})

	it("does not send the resume kick synchronously during session_start dispatch", async () => {
		await harness.command("ship it")
		const capturedBranch = [...harness.branch]

		const resumed = createHarness()
		resumed.setSession("session-a", capturedBranch)

		vi.useFakeTimers()
		try {
			const firePromise = resumed.fire("session_start", { type: "session_start", reason: "resume" })
			expect(resumed.sendMessage).not.toHaveBeenCalled()

			await vi.runAllTimersAsync()
			await firePromise

			expect(resumed.sendMessage).toHaveBeenCalledWith(
				expect.objectContaining({ customType: FERMENT_V2_CONTROL_MESSAGE_TYPE }),
				expect.objectContaining({ triggerTurn: true }),
			)
		} finally {
			vi.useRealTimers()
		}
	})

	it("uses the active turn revision internally for model updates", async () => {
		await harness.command("finish without copying protocol metadata")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() })
		await completeVisibleTodo(harness)

		const result = await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, {
			status: "complete",
			completion_confidence: "tested",
		})

		expect(result.content[0].text).toBe("Recorded. Stop here.")
		expect(result.terminate).toBe(true)
		expect(harness.currentFermentV2()?.status).toBe("active")
		await settleFermentV2(harness, "met")
		expect(harness.currentFermentV2()?.status).toBe("complete")
		expect(harness.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.COMPLETED,
			expect.objectContaining({ completionConfidence: "tested", status: "complete" }),
		)
	})

	it("accepts a completion claim without self-reported confidence", async () => {
		await harness.command("prove it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() })
		await completeVisibleTodo(harness)

		const missing = await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, { status: "complete" })
		expect(missing.terminate).toBe(true)
		expect(harness.currentFermentV2()?.status).toBe("active")
		await settleFermentV2(harness, "met")
		expect(harness.currentFermentV2()?.status).toBe("complete")
		expect(harness.currentFermentV2()?.completionConfidence).toBeUndefined()
	})

	it("applies an immediate blocked update batched after a completion claim", async () => {
		await harness.command("prove it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() })
		await completeVisibleTodo(harness)

		const claimed = await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, { status: "complete" })
		expect(claimed.content[0].text).toBe("Recorded. Stop here.")
		expect(harness.currentFermentV2()?.status).toBe("active")

		// Upstream executes the whole tool batch before honoring termination, so a
		// blocked update batched after the claim still takes the immediate blocked
		// path instead of the same-claim complete retry shortcut.
		const blocked = await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, {
			status: "blocked",
			reason: "needs user input",
		})
		expect(blocked.terminate).toBe(true)
		expect(blocked.content[0].text).toBe("Objective marked blocked. End this turn now.")
		expect(harness.currentFermentV2()).toMatchObject({ status: "blocked", blockedReason: "needs user input" })
		expect(harness.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.BLOCKED,
			expect.objectContaining({ status: "blocked" }),
		)

		// The unconsumed claim must not evaluate the now-blocked run at settle.
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
	})

	it("rejects stale and invalid model updates while accepting both terminal statuses", async () => {
		await harness.command("original")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() })
		await harness.command("edit changed")

		const stale = await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, {
			status: "complete",
		})
		expect(stale.content[0].text).toContain("Ferment changed or stopped during this turn")
		expect(harness.currentFermentV2()?.status).toBe("active")

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const invalid = await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, {
			status: "paused",
		})
		expect(invalid.content[0].text).toContain("invalid terminal status")

		await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, {
			status: "blocked",
			reason: "needs user input",
		})
		expect(harness.currentFermentV2()).toMatchObject({ status: "blocked", blockedReason: "needs user input" })
		expect(harness.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.BLOCKED,
			expect.objectContaining({ status: "blocked" }),
		)

		await harness.command("resume")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, {
			status: "complete",
			completion_confidence: "tested",
		})
		await settleFermentV2(harness, "met")
		expect(harness.currentFermentV2()?.status).toBe("complete")
	})

	it("injects one authoritative Ferment V2 context and removes stale snapshots", async () => {
		await harness.command("handle </objective> safely")
		const oldFermentV2Message = {
			role: "custom" as const,
			customType: FERMENT_V2_CONTEXT_MESSAGE_TYPE,
			content: [{ type: "text" as const, text: "stale" }],
			display: false,
			details: {},
			timestamp: 1,
		}
		const other = { role: "user" as const, content: [{ type: "text" as const, text: "hello" }], timestamp: 2 }

		const result = (await harness.fire("context", {
			type: "context",
			messages: [oldFermentV2Message, other],
		})) as { messages: ContextEvent["messages"] }
		const fermentV2Messages = result.messages.filter(
			(message) => message.role === "custom" && message.customType === FERMENT_V2_CONTEXT_MESSAGE_TYPE,
		)

		expect(fermentV2Messages).toHaveLength(1)
		expect(JSON.stringify(fermentV2Messages[0])).toContain("handle </objective> safely")
		expect(JSON.stringify(fermentV2Messages[0])).toContain("map every explicit objective requirement")
		expect(JSON.stringify(fermentV2Messages[0])).toContain("survive compaction")
		expect(JSON.stringify(fermentV2Messages[0])).toContain("Do not call get_ferment_v2 while this context is present")
		expect(JSON.stringify(fermentV2Messages[0])).toContain("separately supplied Todo state")
		expect(JSON.stringify(fermentV2Messages[0])).toContain("do not narrate internal checks, policies, or bookkeeping")
		expect(JSON.stringify(fermentV2Messages[0])).toContain("give the concrete outcome and evidence")
		expect(JSON.stringify(fermentV2Messages[0])).not.toContain("final answer is requested separately")
		expect(JSON.stringify(fermentV2Messages[0])).not.toContain('\\"todos\\"')
		expect(JSON.stringify(fermentV2Messages[0])).not.toContain("tokensUsed")
		expect(JSON.stringify(fermentV2Messages[0])).not.toContain("timeUsedMs")
		expect(result.messages[0]).toBe(fermentV2Messages[0])
		expect(result.messages).toContain(other)
	})

	it.each([false, true])("stops injecting completed objectives into later requests (replay: %s)", async (replay) => {
		await harness.command("finish this objective")
		const activeContext = (await harness.fire("context", { type: "context", messages: [] })) as ContextEvent
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		await settleFermentV2(harness, "met")
		expect(harness.currentFermentV2()?.status).toBe(FERMENT_V2_STATUS.COMPLETE)
		if (replay) await harness.fire("session_start", { type: "session_start", reason: "resume" })

		const user = { role: "user" as const, content: "Now work on something else", timestamp: Date.now() }
		const assistant = assistantTextMessage("Finished the requested task.")
		const history = [assistant, user]
		const result = (await harness.fire("context", {
			type: "context",
			messages: [...activeContext.messages, ...history],
		})) as ContextEvent
		expect(result.messages).toEqual(history)
		expect(result.messages[0]).toBe(assistant)
		expect(result.messages[1]).toBe(user)
		expect(await harness.fire("context", { type: "context", messages: history })).toBeUndefined()
		expect(
			await harness.fire("before_agent_start", {
				type: "before_agent_start",
				prompt: user.content,
				systemPrompt: "base",
			}),
		).toBeUndefined()
		expect((await harness.tool(GET_FERMENT_V2_TOOL_NAME, {})).details.fermentV2).toMatchObject({
			status: FERMENT_V2_STATUS.COMPLETE,
			objective: "finish this objective",
		})
	})

	it("keeps the Ferment V2 context stable while only accounting changes", async () => {
		vi.spyOn(Date, "now").mockReturnValue(1_000)
		await harness.command("keep the handoff stable")
		const userMessage = { role: "user" as const, content: [{ type: "text" as const, text: "start" }], timestamp: 1 }
		const first = (await harness.fire("context", {
			type: "context",
			messages: [userMessage],
		})) as { messages: ContextEvent["messages"] }
		const firstFermentV2Index = first.messages.findIndex(
			(message) => message.role === "custom" && message.customType === FERMENT_V2_CONTEXT_MESSAGE_TYPE,
		)

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: 1_000 })
		vi.mocked(Date.now).mockReturnValue(61_000)
		await harness.fire("turn_end", terminalTurn("stop", { input: 100, output: 20 }))
		const nextUserMessage = {
			role: "user" as const,
			content: [{ type: "text" as const, text: "continue" }],
			timestamp: 2,
		}
		const second = (await harness.fire("context", {
			type: "context",
			messages: [...first.messages, nextUserMessage],
		})) as { messages: ContextEvent["messages"] }

		expect(second.messages[firstFermentV2Index]).toEqual(first.messages[firstFermentV2Index])
		expect(second.messages).toContain(nextUserMessage)
	})

	it("does not mutate the system prompt", async () => {
		expect(
			await harness.fire("before_agent_start", {
				type: "before_agent_start",
				prompt: "go",
				systemPrompt: "base",
				systemPromptOptions: {},
			}),
		).toBeUndefined()
	})

	it("evaluates at the drained boundary and defers to pending user input", async () => {
		await harness.command("keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.sendMessage.mockClear()

		await claimCompletion(harness)
		await harness.fire("turn_end", terminalTurn())
		expect(harness.sendMessage).not.toHaveBeenCalled()
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(continuations(harness)).toHaveLength(1)
		expect(harness.sendMessage.mock.lastCall?.[0]).toMatchObject({
			details: expect.objectContaining({ source: "evaluation", revision: 1 }),
		})
		expect(harness.sendMessage.mock.lastCall?.[1]).toMatchObject({ deliverAs: "followUp" })

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		harness.setPending(true)
		harness.sendMessage.mockClear()
		evaluateFermentV2Mock.mockClear()
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
		expect(harness.sendMessage).not.toHaveBeenCalled()
	})

	it("queues a deterministic continuation without evaluating when the agent stops without a claim", async () => {
		await harness.command("keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		harness.sendMessage.mockClear()
		harness.appendEntry.mockClear()

		await harness.fire("turn_end", terminalTurn())
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
		expect(harness.events.emit.mock.calls.filter(([name]) => name === FERMENT_V2_EVENTS.EVALUATED)).toHaveLength(0)
		expect(harness.currentFermentV2()?.evaluationCount).toBeUndefined()
		expect(harness.currentFermentV2()?.lastEvaluation).toBeUndefined()
		expect(harness.currentFermentV2()?.status).toBe("active")
		expect(continuations(harness)).toHaveLength(1)
		expect(harness.sendMessage.mock.lastCall?.[0]).toMatchObject({
			details: expect.objectContaining({ source: "no_completion_claim", revision: 1 }),
		})
		const continuation = continuations(harness)[0]?.content ?? ""
		expect(continuation).toContain("Continue working on the active objective.")
		expect(continuation).toContain("submit the objective with update_ferment_v2")
	})

	it("stalls a no-claim stop loop that never does substantive work", async () => {
		await harness.command("keep going")
		harness.sendMessage.mockClear()

		for (let turnIndex = 1; turnIndex <= 3; turnIndex += 1) {
			await harness.fire("turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() })
			await harness.fire("turn_end", terminalTurn())
			await harness.fire("agent_end", { type: "agent_end", messages: [] })
			await harness.fire("agent_settled", { type: "agent_settled" })
			if (turnIndex < 3) expect(harness.currentFermentV2()?.status).toBe("active")
		}

		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
		expect(harness.currentFermentV2()?.status).toBe("paused")
		expect(harness.currentFermentV2()?.unchangedContinuationTurns).toBe(3)
		expect(harness.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.STALLED,
			expect.objectContaining({ reason: "no_progress", continuationCount: 3, status: "paused" }),
		)
	})

	it("counts Todo progress from an earlier turn of the same run instead of stalling", async () => {
		await harness.command("keep going")
		// SDK turn 1: the agent settles a visible Todo (not substantive tool use).
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		await harness.fire("turn_end", {
			type: "turn_end",
			turnIndex: 1,
			message: assistantTextMessage("settling the todo list", "toolUse"),
			toolResults: [],
		})
		// SDK turn 2: a separate text-only stop without a completion claim.
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		harness.sendMessage.mockClear()
		await harness.fire("turn_end", terminalTurn())
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
		expect(harness.currentFermentV2()?.status).toBe("active")
		expect(harness.currentFermentV2()?.unchangedContinuationTurns).toBeUndefined()
		expect(continuations(harness)).toHaveLength(1)
		expect(continuations(harness)[0]?.content).toContain("Continue working on the active objective.")

		// The re-armed checkpoint baseline makes the next no-progress stop count.
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 3, timestamp: Date.now() })
		await harness.fire("turn_end", terminalTurn())
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(harness.currentFermentV2()?.status).toBe("active")
		expect(harness.currentFermentV2()?.unchangedContinuationTurns).toBe(1)
	})

	it("calls the evaluator with the current inputs only after an explicit completion claim", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		await harness.fire("tool_execution_end", {
			type: "tool_execution_end",
			toolName: "bash",
			isError: false,
			result: { content: [{ type: "text", text: "evidence output" }] },
		})
		const message = completionClaimTextMessage("All requirements are done.")
		await harness.fire("message_start", { type: "message_start", message })
		const ended = (await harness.fire("message_end", { type: "message_end", message })) as {
			message: typeof message
		}
		harness.setBranch([...harness.branch, messageEntry(ended.message, null)])
		await claimCompletion(harness)

		await harness.fire("agent_end", { type: "agent_end", messages: [message] })
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(evaluateFermentV2Mock).toHaveBeenCalledTimes(1)
		expect(evaluateFermentV2Mock.mock.calls[0]?.[0]).toMatchObject({
			objective: "ship it",
			todos: [expect.objectContaining({ status: "completed" })],
		})
		expect(JSON.stringify(evaluateFermentV2Mock.mock.calls[0]?.[0].messages)).toContain("All requirements are done.")
	})

	it("carries open findings to the next review, with the implementer's responses", async () => {
		await harness.command("ship it")
		const finding = {
			id: "F1",
			attempt: 1,
			clause: "Ship the release",
			evidence: ["e1"],
			observed: "no tag",
			expected: "a tag",
			why: "the objective asks",
			status: "active" as const,
		}
		evaluateFermentV2Mock.mockResolvedValueOnce({
			verdict: "continue",
			reason: "F1 Ship the release: expected a tag; observed no tag.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
			findings: [finding],
		})
		const review = async (turnIndex: number) => {
			await harness.fire("turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() })
			await completeVisibleTodo(harness)
			const message = completionClaimTextMessage("Done.")
			await harness.fire("message_start", { type: "message_start", message })
			const ended = (await harness.fire("message_end", { type: "message_end", message })) as { message: typeof message }
			harness.setBranch([...harness.branch, messageEntry(ended.message, null)])
			await claimCompletion(harness)
			await harness.fire("agent_end", { type: "agent_end", messages: [message] })
			await harness.fire("agent_settled", { type: "agent_settled" })
		}
		await review(1)
		await vi.waitFor(() => expect(harness.currentFermentV2()?.openFindings?.map((open) => open.id)).toEqual(["F1"]))

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		const unknown = await harness.tool(RESPOND_TO_FERMENT_V2_FINDING_TOOL_NAME, {
			id: "F7",
			status: "fixed",
			evidence: "x",
		})
		expect(unknown.content[0]?.text).toContain("Finding response rejected: No open finding F7")
		const answered = await harness.tool(RESPOND_TO_FERMENT_V2_FINDING_TOOL_NAME, {
			id: "F1",
			status: "disputed",
			evidence: "The objective only asks to publish the build; tags are not mentioned.",
		})
		expect(answered.content[0]?.text).toContain("Recorded disputed for F1. Every open finding has a response.")

		evaluateFermentV2Mock.mockResolvedValueOnce({
			verdict: "met",
			reason: "Verified.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
			findings: [],
			resolutions: [
				{ id: "F1", resolution: "dispute_accepted", evidence: [], reason: "the objective never asks for a tag" },
			],
		})
		await review(3)
		await vi.waitFor(() => expect(evaluateFermentV2Mock).toHaveBeenCalledTimes(2))
		expect(evaluateFermentV2Mock.mock.calls[1]?.[0]).toMatchObject({
			openFindings: [
				{ id: "F1", response: { status: "disputed", evidence: expect.stringContaining("tags are not mentioned") } },
			],
		})
		await vi.waitFor(() => expect(harness.currentFermentV2()).not.toHaveProperty("openFindings"))
	})

	it("continues after automatic compaction between agent_end and agent_settled", async () => {
		await harness.command("keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.sendMessage.mockClear()

		await claimCompletion(harness)
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		const compaction = compactionEntry("compacted work")
		harness.setBranch([...harness.branch, compaction])
		await harness.fire("session_compact", {
			type: "session_compact",
			compactionEntry: compaction,
			fromExtension: false,
			reason: "threshold",
			willRetry: false,
		})
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(harness.currentFermentV2()).toMatchObject({ status: "active", evaluationCount: 1 })
		expect(harness.sendMessage.mock.lastCall?.[0]).toMatchObject({
			details: expect.objectContaining({ source: "evaluation", revision: 1 }),
		})
	})

	it("defers a settled continuation until an interactive prompt can claim the gap", async () => {
		await harness.command("keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.sendMessage.mockClear()

		const { release, settled } = await holdEvaluation(harness)
		queueMicrotask(() => harness.setIdle(false))
		release({
			verdict: "continue",
			reason: "More work is required.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await settled
		await new Promise<void>((resolve) => setTimeout(resolve, 0))

		expect(harness.sendMessage).not.toHaveBeenCalled()
	})

	it("evaluates the selected session branch instead of only the latest AgentEnd messages", async () => {
		await harness.command("prove the objective")
		const root = harness.branch.at(-1)
		if (!root) throw new Error("expected Ferment V2 journal root")
		const priorEvidence = messageEntry(
			{
				role: "toolResult",
				toolCallId: "old-tool",
				toolName: "bash",
				content: [{ type: "text", text: "retained evidence from an earlier turn" }],
				isError: false,
				timestamp: Date.now(),
			},
			root.id,
		)
		const latestMessage = messageEntry(
			assistantTextMessage("latest turn", "stop", { input: 1, output: 1 }),
			priorEvidence.id,
		)
		harness.setBranch([...harness.branch, priorEvidence, latestMessage])
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await claimCompletion(harness)
		evaluateFermentV2Mock.mockClear()

		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(evaluateFermentV2Mock).toHaveBeenCalledWith(
			expect.objectContaining({
				messages: expect.arrayContaining([
					expect.objectContaining({
						role: "toolResult",
						content: [{ type: "text", text: "retained evidence from an earlier turn" }],
					}),
				]),
			}),
			expect.anything(),
			expect.anything(),
		)
	})

	it("does not continue when user input arrives during evaluation", async () => {
		await harness.command("keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.sendMessage.mockClear()
		harness.appendEntry.mockClear()

		const { release, settled } = await holdEvaluation(harness)
		harness.setPending(true)
		release({
			verdict: "continue",
			reason: "More work is required.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await settled

		expect(harness.sendMessage).not.toHaveBeenCalled()
		// The verdict is inapplicable, but the verifier usage it already consumed
		// is still settled against the Ferment V2 before the validity gates.
		expect(harness.appendEntry).toHaveBeenCalledOnce()
		expect(harness.appendEntry.mock.calls[0]?.[1]).toMatchObject({
			fermentV2: expect.objectContaining({
				tokensUsed: 18,
				verifierUsage: expect.objectContaining({ totalTokens: 18, runs: 1 }),
			}),
		})
		expect(harness.currentFermentV2()?.evaluationCount).toBeUndefined()
	})

	it("settles verifier usage even when a pause during verification cancels the verdict", async () => {
		await harness.command("keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.appendEntry.mockClear()

		const { release, settled, signal } = await holdEvaluation(harness)
		setPermissionMode(TEST_SESSION_ID, { mode: "plan", initiatedBy: "user", source: "runtime" })
		harness.events.emit(PERMISSION_EVENTS.MODE_CHANGED, { to: { mode: "plan" } })
		expect(signal?.aborted).toBe(true)
		release({
			verdict: "met",
			reason: "all good",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await settled

		expect(harness.currentFermentV2()).toMatchObject({
			status: "paused",
			tokensUsed: 18,
			verifierUsage: expect.objectContaining({ totalTokens: 18, runs: 1 }),
		})
	})

	it("emits budget_limited and schedules no further work when verifier usage crosses the token budget", async () => {
		await harness.command("--tokens 10 keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await claimCompletion(harness)
		evaluateFermentV2Mock.mockResolvedValueOnce({
			verdict: "met",
			reason: "All requirements are evidenced.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		harness.sendMessage.mockClear()
		harness.appendEntry.mockClear()
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(harness.currentFermentV2()).toMatchObject({
			status: "budget_limited",
			tokenBudget: 10,
			tokensUsed: 18,
			verifierUsage: expect.objectContaining({ totalTokens: 18, runs: 1 }),
		})
		expect(harness.events.emit).toHaveBeenCalledWith(
			FERMENT_V2_EVENTS.BUDGET_LIMITED,
			expect.objectContaining({ reason: "token_budget", status: "budget_limited" }),
		)
		expect(harness.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("stopped after reaching its 10 token budget."),
			"warning",
		)
		// The budget outcome stopped the ferment: no evaluation record, no final-answer
		// delivery, and no continuation turn are scheduled after it.
		expect(harness.currentFermentV2()?.evaluationCount).toBeUndefined()
		expect(harness.sendMessage).not.toHaveBeenCalled()
	})

	it("keeps evaluator met active until the current revision has a completed visible Todo", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.sendMessage.mockClear()

		await settleFermentV2(harness, "met")
		expect(harness.currentFermentV2()).toMatchObject({
			status: "active",
			evaluationCount: 1,
			lastEvaluation: { verdict: "met" },
		})
		expect(harness.sendMessage.mock.lastCall?.[0].content).toContain("Create a visible Todo list now")

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		harness.appendEntry.mockClear()
		await settleFermentV2(harness, "met")
		expect(harness.currentFermentV2()).toMatchObject({ status: "complete", evaluationCount: 2 })
		expect(harness.appendEntry).toHaveBeenCalledTimes(3)
		// Verifier usage settles first, before the verdict is recorded.
		expect(harness.appendEntry.mock.calls[0]?.[1]).toMatchObject({
			fermentV2: expect.objectContaining({
				tokensUsed: 36,
				verifierUsage: expect.objectContaining({ totalTokens: 36, runs: 2 }),
			}),
		})
		expect(harness.appendEntry.mock.calls[1]?.[1]).toMatchObject({
			fermentV2: { status: "active", lastEvaluation: { verdict: "met" } },
		})
		expect(harness.appendEntry.mock.calls[2]?.[1]).toMatchObject({ fermentV2: { status: "complete" } })
	})

	it("does not require an invisible Todo list for evidenced headless completion", async () => {
		const headless = createHarness({ hasUI: false })
		const command = headless.command("ship it")
		await vi.waitFor(() => expect(headless.sendMessage).toHaveBeenCalledOnce())
		await headless.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })

		await settleFermentV2(headless, "met")

		expect(headless.currentFermentV2()).toMatchObject({ status: "complete", evaluationCount: 1 })
		await command
	})

	it.each(["continue", "met"] as const)("queues resumed headless %s before agent_end returns", async (verdict) => {
		await harness.command("ship it")
		const headless = createHarness({ hasUI: false })
		headless.setSession("session-a", [...harness.branch])
		await headless.fire("session_start", { type: "session_start", reason: "resume" })
		headless.setIdle(false)
		await headless.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await claimCompletion(headless)
		evaluateFermentV2Mock.mockResolvedValueOnce({
			verdict,
			reason: verdict === "met" ? "All requirements are evidenced." : "More work is required.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})

		await headless.fire("agent_end", { type: "agent_end", messages: [] })

		expect(headless.sendMessage).toHaveBeenCalledOnce()
		expect(headless.sendMessage.mock.lastCall?.[0].details?.source).toBe(
			verdict === "met" ? "evaluation_accepted" : "evaluation",
		)
		expect(headless.sendMessage.mock.lastCall?.[1]).toMatchObject({ triggerTurn: true, deliverAs: "followUp" })
	})

	it("bounds repeated completion checks when the visible Todo list stays empty", async () => {
		await harness.command("ship it")
		harness.sendMessage.mockClear()

		const verdicts: Array<"met" | "continue"> = ["met", "continue", "met"]
		for (const [index, verdict] of verdicts.entries()) {
			await harness.fire("turn_start", { type: "turn_start", turnIndex: index + 1, timestamp: Date.now() })
			await settleFermentV2(harness, verdict)
		}

		expect(evaluateFermentV2Mock).toHaveBeenCalledTimes(3)
		expect(harness.currentFermentV2()).toMatchObject({
			status: "paused",
			evaluationCount: 3,
			unchangedContinuationTurns: 3,
		})
		expect(continuations(harness)).toHaveLength(2)
		expect(continuations(harness)[0]?.content).toContain("Create a visible Todo list now")
	})

	it("blocks on impossible and preserves the evaluator reason without telemetering it", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await claimCompletion(harness)
		evaluateFermentV2Mock.mockResolvedValueOnce({
			verdict: "impossible",
			reason: "Needs a user-owned credential.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		harness.appendEntry.mockClear()
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(harness.currentFermentV2()).toMatchObject({
			status: "blocked",
			blockedReason: "Needs a user-owned credential.",
			lastEvaluation: { verdict: "impossible", reason: "Needs a user-owned credential." },
		})
		expect(harness.events.emit).toHaveBeenCalledWith(
			FERMENT_V2_EVENTS.EVALUATED,
			expect.not.objectContaining({ reason: expect.anything() }),
		)
		expect(harness.appendEntry).toHaveBeenCalledTimes(2)
		// Verifier usage settles before the blocked verdict is committed.
		expect(harness.appendEntry.mock.calls[0]?.[1]).toMatchObject({
			fermentV2: expect.objectContaining({
				tokensUsed: 18,
				verifierUsage: expect.objectContaining({ totalTokens: 18, runs: 1 }),
			}),
		})
		expect(harness.appendEntry.mock.calls[1]?.[1]).toMatchObject({
			fermentV2: { status: "blocked" },
		})

		await harness.command("resume")
		expect(harness.currentFermentV2()).toMatchObject({ status: "active" })
		expect(harness.currentFermentV2()).not.toHaveProperty("blockedReason")
	})

	it("pauses resumably when the evaluator is unavailable", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.appendEntry.mockClear()
		await settleFermentV2(harness, "unavailable")

		expect(harness.currentFermentV2()).toMatchObject({
			status: "paused",
			evaluationCount: 1,
			lastEvaluation: { verdict: "unavailable", reason: "No evaluator model is available." },
		})
		expect(harness.events.emit).toHaveBeenCalledWith(
			FERMENT_V2_EVENTS.EVALUATED,
			expect.objectContaining({ verdict: "unavailable", failureType: "no_model" }),
		)
		expect(harness.ui.notify).toHaveBeenCalledWith("Ferment paused: No evaluator model is available.", "warning")
		expect(harness.appendEntry).toHaveBeenCalledTimes(1)
	})

	it("keeps evaluation details out of the transcript", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.sendMessage.mockClear()

		await settleFermentV2(harness, "continue")
		expect(harness.sendMessage).toHaveBeenCalledTimes(1)
		expect(continuations(harness)).toHaveLength(1)
		expect(continuations(harness)[0]?.content).toContain("Remaining task gap: More work is required.")
		expect(continuations(harness)[0]?.content).not.toMatch(/\bevaluator\b|independent completion check/i)

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		harness.sendMessage.mockClear()
		await settleFermentV2(harness, "impossible")
		expect(harness.sendMessage).not.toHaveBeenCalled()
	})

	it("counts substantive tool use only while the Ferment V2 is active", async () => {
		await harness.command("ship it")
		await harness.command("pause")

		await harness.fire("tool_execution_end", {
			type: "tool_execution_end",
			toolName: "bash",
			toolCallId: "call-while-paused",
			isError: false,
			result: {},
		})

		await harness.command("resume")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await settleFermentV2(harness, "continue")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await settleFermentV2(harness, "continue")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 3, timestamp: Date.now() })
		await settleFermentV2(harness, "continue")

		expect(harness.currentFermentV2()?.status).toBe("paused")
		expect(harness.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.STALLED,
			expect.objectContaining({ reason: "no_progress" }),
		)
	})

	it("stalls an agent that keeps claiming completion without new work", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() })
		await completeVisibleTodo(harness)

		for (let turnIndex = 1; turnIndex <= 3; turnIndex++) {
			await harness.fire("turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() })
			await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, { status: "complete", completion_confidence: "proven" })
			await settleFermentV2(harness, "continue")
		}

		expect(harness.currentFermentV2()?.status).toBe("paused")
		expect(harness.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.STALLED,
			expect.objectContaining({ reason: "no_progress" }),
		)
	})

	it("reports each evaluation's own usage", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await settleFermentV2(harness, "continue")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await settleFermentV2(harness, "continue")

		const evaluated = harness.events.emit.mock.calls.filter(([name]) => name === FERMENT_V2_EVENTS.EVALUATED)
		expect(evaluated).toHaveLength(2)
		for (const [, payload] of evaluated) expect(payload).toMatchObject({ usage: EVALUATOR_USAGE })
		expect(evaluated.map(([, payload]) => payload.count)).toEqual([1, 2])
	})

	it("does not label an agent error as an evaluator verdict", async () => {
		await harness.command("keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.sendMessage.mockClear()

		await harness.fire("turn_end", terminalTurn("error"))
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_settled", { type: "agent_settled" })

		const content = harness.sendMessage.mock.lastCall?.[0].content
		expect(content).toContain("ended with an error")
		expect(content).not.toContain("Independent completion check")
	})

	it("blocks a headless edit until the Ferment V2 reaches a terminal state", async () => {
		const headless = createHarness({ hasUI: false })
		const create = headless.command("ship it")
		await vi.waitFor(() => expect(headless.sendMessage).toHaveBeenCalledOnce())

		let editResolved = false
		const edit = headless.command("edit ship it properly").then(() => {
			editResolved = true
		})
		await vi.waitFor(() => expect(headless.currentFermentV2()?.revision).toBe(2))
		expect(editResolved).toBe(false)

		await headless.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await settleFermentV2(headless, "unavailable")
		await Promise.all([create, edit])
		expect(editResolved).toBe(true)
	})

	it.each(["pause", "clear"])("does not hand a busy edit to Pi before %s invalidates it", async (action) => {
		await harness.command("first objective")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.setIdle(false)
		harness.sendMessage.mockClear()
		await harness.command("edit second objective")
		expect(harness.sendMessage).not.toHaveBeenCalled()
		await harness.command(action)
		expect(harness.sendMessage).toHaveBeenCalledOnce()
		expect(harness.sendMessage.mock.lastCall?.[0]).toMatchObject({
			content: expect.stringContaining("Finish the operation already running, then stop"),
			details: expect.objectContaining({ source: action }),
		})
		harness.setIdle(true)
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(harness.sendMessage).toHaveBeenCalledOnce()
		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
	})

	it("dispatches only the latest busy edit after settlement and preserves pending user input", async () => {
		await harness.command("first objective")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.setIdle(false)
		harness.sendMessage.mockClear()
		await harness.command("edit second objective")
		await harness.command("edit third objective")
		expect(harness.sendMessage).not.toHaveBeenCalled()
		harness.setIdle(true)
		harness.setPending(true)
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(harness.sendMessage).not.toHaveBeenCalled()
		expect(harness.ctx.hasPendingMessages()).toBe(true)
		harness.setPending(false)
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(harness.sendMessage).toHaveBeenCalledOnce()
		expect(harness.sendMessage.mock.lastCall?.[0]).toMatchObject({
			content: expect.stringContaining("third objective"),
			details: { source: "edit", revision: 3 },
		})
	})

	it("rechecks required tools before dispatching a deferred edit", async () => {
		await harness.command("first objective")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.setIdle(false)
		harness.sendMessage.mockClear()
		await harness.command("edit second objective")
		harness.setActiveTools([...TODO_TOOL_NAMES])
		harness.setIdle(true)
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(harness.sendMessage).not.toHaveBeenCalled()
		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
	})

	it.each(["pause", "clear"])("drops the old deferred edit after %s and a new start", async (action) => {
		await harness.command("first objective")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.setIdle(false)
		harness.sendMessage.mockClear()
		await harness.command("edit obsolete queued edit")
		const editedId = harness.currentFermentV2()?.id
		await harness.command(action)
		await harness.command(action === "pause" ? "resume" : "replacement objective")
		expect(harness.sendMessage).toHaveBeenCalledOnce()
		expect(harness.sendMessage.mock.lastCall?.[0].details.source).toBe(action)
		harness.setIdle(true)
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(harness.sendMessage).toHaveBeenCalledTimes(2)
		expect(harness.sendMessage.mock.lastCall?.[0].details).toMatchObject({
			source: action === "pause" ? "resume" : "command",
		})
		expect(harness.sendMessage.mock.lastCall?.[0].content).not.toContain("obsolete queued edit")
		if (action === "clear") expect(harness.currentFermentV2()?.id).not.toBe(editedId)
		expect(harness.abort).not.toHaveBeenCalled()
	})

	it.each([
		"pause",
		"clear",
		"edit replacement objective",
	])("removes stale V2 controls from context after %s without removing user or background messages", async (action) => {
		await harness.command("first objective")
		const control = { ...harness.sendMessage.mock.lastCall?.[0], role: "custom", timestamp: Date.now() }
		const user = { role: "user", content: "Keep my pending request", timestamp: Date.now() }
		const background = {
			role: "custom",
			customType: "bash-background-exit",
			content: "An unrelated process exited",
			timestamp: Date.now(),
		}
		await harness.command(action)
		const result = (await harness.fire("context", {
			type: "context",
			messages: [control, user, background],
		})) as ContextEvent
		expect(result.messages).not.toContain(control)
		expect(result.messages).toContain(user)
		expect(result.messages).toContain(background)
	})

	it.each([
		"pause",
		"clear",
		"edit replacement objective",
	])("discards a delayed met verdict after %s", async (action) => {
		await harness.command("first objective")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.sendMessage.mockClear()
		const { release, settled, signal } = await holdEvaluation(harness)
		const mutation = harness.command(action)
		await vi.waitFor(() => expect(signal?.aborted).toBe(true))
		release({
			verdict: "met",
			reason: "late success",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
			acceptedFinalAnswer: "STALE_FINAL_MUST_NOT_APPEAR",
		})
		await Promise.all([mutation, settled])
		expect(harness.currentFermentV2()?.evaluationCount).toBeUndefined()
		expect(harness.sendMessage.mock.calls.some(([message]) => message.details.source === "evaluation_accepted")).toBe(
			false,
		)
		expect(harness.events.emit.mock.calls.some(([name]) => name === FERMENT_V2_EVENTS.COMPLETED)).toBe(false)
	})

	it("does not start a coding-agent turn when paused while only the evaluator is deciding", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const active = harness.currentFermentV2()
		harness.sendMessage.mockClear()
		harness.setIdle(true)

		const { release, settled, signal } = await holdEvaluation(harness)

		const pause = harness.command("pause")
		await vi.waitFor(() => expect(signal?.aborted).toBe(true))
		expect(harness.sendMessage).not.toHaveBeenCalled()

		release({
			verdict: "continue",
			reason: "More work is required.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await Promise.all([pause, settled])
		expect(harness.currentFermentV2()?.status).toBe("paused")
		const evaluated = harness.events.emit.mock.calls.filter(([name]) => name === FERMENT_V2_EVENTS.EVALUATED)
		expect(evaluated).toHaveLength(1)
		expect(evaluated[0]?.[1]).toMatchObject({
			fermentV2Id: active?.id,
			revision: active?.revision,
			status: "active",
			verdict: "unavailable",
			failureType: "cancelled",
		})
	})

	it("does not start a coding-agent turn when cleared while only the evaluator is deciding", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const active = harness.currentFermentV2()
		harness.sendMessage.mockClear()
		harness.setIdle(true)

		const { release, settled, signal } = await holdEvaluation(harness)

		const clear = harness.command("clear")
		await vi.waitFor(() => expect(signal?.aborted).toBe(true))
		expect(harness.sendMessage).not.toHaveBeenCalled()

		release({
			verdict: "continue",
			reason: "More work is required.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await Promise.all([clear, settled])
		expect(harness.currentFermentV2()).toBeUndefined()
		expect(
			harness.events.emit.mock.calls
				.map(([name]) => name)
				.filter((name) => name === FERMENT_V2_EVENTS.EVALUATED || name === FERMENT_V2_EVENTS.CLEARED),
		).toEqual([FERMENT_V2_EVENTS.EVALUATED, FERMENT_V2_EVENTS.CLEARED])
		const evaluated = harness.events.emit.mock.calls.filter(([name]) => name === FERMENT_V2_EVENTS.EVALUATED)
		expect(evaluated).toHaveLength(1)
		expect(evaluated[0]?.[1]).toMatchObject({
			fermentV2Id: active?.id,
			revision: active?.revision,
			status: "active",
			verdict: "unavailable",
			failureType: "cancelled",
		})
	})

	it("drops a late evaluator result after pause and resume", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.setIdle(true)
		const { release, settled, signal } = await holdEvaluation(harness)

		const pause = harness.command("pause")
		await vi.waitFor(() => expect(signal?.aborted).toBe(true))
		release({
			verdict: "continue",
			reason: "late result",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await Promise.all([pause, settled])
		expect(signal?.aborted).toBe(true)
		await harness.command("resume")
		expect(harness.currentFermentV2()).toMatchObject({ status: "active" })
		expect(harness.currentFermentV2()?.evaluationCount).toBeUndefined()
	})

	it("refuses to resume when required Ferment V2 or Todo tools are unavailable", async () => {
		await harness.command("ship it")
		await harness.command("pause")
		harness.sendMessage.mockClear()
		harness.setActiveTools([...FERMENT_V2_TOOL_NAMES])

		await harness.command("resume")

		expect(harness.currentFermentV2()?.status).toBe("paused")
		expect(harness.sendMessage).not.toHaveBeenCalled()
		expect(harness.ui.notify).toHaveBeenCalledWith(
			"Ferment requires the Ferment and Todo tools to be enabled before it can run.",
			"warning",
		)
		expect(harness.ui.notify).not.toHaveBeenCalledWith("Ferment resumed.", "info")
	})

	it("starts a new objective when the tools are registered but were saved as inactive", async () => {
		harness.deactivateTools([...FERMENT_V2_TOOL_NAMES, ...TODO_TOOL_NAMES])

		await harness.command("ship it")

		expect(harness.currentFermentV2()).toMatchObject({ objective: "ship it", status: "active" })
		expect(harness.activeTools()).toEqual(expect.arrayContaining([...FERMENT_V2_TOOL_NAMES, ...TODO_TOOL_NAMES]))
		expect(harness.ui.notify).not.toHaveBeenCalledWith(
			"Ferment requires the Ferment and Todo tools to be enabled before it can run.",
			"warning",
		)
	})

	it("resumes when only the recovery getter is hidden", async () => {
		await harness.command("ship it")
		await harness.command("pause")
		harness.sendMessage.mockClear()
		harness.ui.notify.mockClear()
		harness.setActiveTools([UPDATE_FERMENT_V2_TOOL_NAME, ...TODO_TOOL_NAMES])

		await harness.command("resume")

		expect(harness.currentFermentV2()?.status).toBe("active")
		expect(harness.sendMessage).toHaveBeenCalledOnce()
		expect(harness.ui.notify).toHaveBeenCalledWith("Ferment resumed.", "info")
	})

	it("discards an evaluator result for a stale Ferment V2 revision", async () => {
		await harness.command("old objective")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const { release, settled, signal } = await holdEvaluation(harness)

		const edit = harness.command("edit new objective")
		await vi.waitFor(() => expect(signal?.aborted).toBe(true))
		release({
			verdict: "continue",
			reason: "old result",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await Promise.all([edit, settled])

		expect(harness.currentFermentV2()).toMatchObject({ revision: 2, objective: "new objective" })
		expect(harness.currentFermentV2()?.evaluationCount).toBeUndefined()
	})

	it("cancels an in-flight evaluation when the Ferment V2 is replaced", async () => {
		await harness.command("old objective")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const { release, settled, signal } = await holdEvaluation(harness)

		harness.ui.confirm.mockResolvedValueOnce(true)
		const replacement = harness.command("new objective")
		await vi.waitFor(() => expect(signal?.aborted).toBe(true))
		release({
			verdict: "continue",
			reason: "old result",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await Promise.all([replacement, settled])
		expect(
			harness.events.emit.mock.calls
				.map(([name]) => name)
				.filter((name) => name === FERMENT_V2_EVENTS.EVALUATED || name === FERMENT_V2_EVENTS.REPLACED),
		).toEqual([FERMENT_V2_EVENTS.EVALUATED, FERMENT_V2_EVENTS.REPLACED])
	})

	it("aborts an evaluation held across a session_tree rewind that lands on the same Ferment V2 revision", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.setBranch([
			...harness.branch,
			customEntry(TODO_CUSTOM_ENTRY_TYPE, {
				schemaVersion: TODO_TOOL_RESULT_SCHEMA_VERSION,
				scope: { kind: "global" },
				todos: [{ id: 1, content: "Finish the Ferment V2", status: "completed" }],
				updatedAt: "2026-08-03T00:00:01.000Z",
			}),
		])

		const { release, settled, signal } = await holdEvaluation(harness)

		await harness.fire("session_tree", { type: "session_tree", oldLeafId: "before", newLeafId: "after" })

		expect(signal?.aborted).toBe(true)

		release({
			verdict: "met",
			reason: "All requirements are evidenced.",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await settled

		expect(harness.currentFermentV2()?.status).not.toBe("complete")
	})

	it("aborts an in-flight evaluation when session_start switches to a different session", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const { release, settled, signal } = await holdEvaluation(harness)

		harness.setSession("session-b", [])
		await harness.fire("session_start", { type: "session_start", reason: "new" })

		expect(signal?.aborted).toBe(true)
		release({
			verdict: "continue",
			reason: "old result",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await settled
	})

	it("retains invocation identity when the session switches during evaluation", async () => {
		await harness.command("ship it")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const active = harness.currentFermentV2()
		const { release, settled } = await holdEvaluation(harness)
		harness.setSession("session-b", [])
		await harness.fire("session_start", { type: "session_start", reason: "new" })
		await harness.command("new objective")
		release({
			verdict: "continue",
			reason: "old result",
			model: "test/evaluator",
			usage: EVALUATOR_USAGE,
			diagnostics: EVALUATOR_DIAGNOSTICS,
		})
		await settled
		const events = harness.events.emit.mock.calls.filter(([name]) => name === FERMENT_V2_EVENTS.EVALUATED)
		expect(events).toHaveLength(1)
		expect(events[0]?.[1]).toMatchObject({
			sessionId: "session-a",
			fermentV2Id: active?.id,
			revision: active?.revision,
			verdict: "unavailable",
			failureType: "cancelled",
		})
		expect(harness.currentFermentV2()).toMatchObject({ objective: "new objective" })
		expect(harness.currentFermentV2()?.evaluationCount).toBeUndefined()
	})

	it("pauses after three continuation turns without recorded todo progress", async () => {
		await harness.command("keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() })
		const unchangedTodos: TodoItem[] = [
			{ id: 1, content: "Do the work", status: "in_progress", activeForm: "Working", note: "No progress" },
		]
		await modelTodoResult(harness, unchangedTodos, {
			toolName: "create_todos",
			updatedAt: "2026-08-03T00:00:01.000Z",
		})
		// Creating the list is recorded progress under the checkpoint-scoped stall
		// baseline: end the initial run so the stall window starts from the created list.
		await harness.fire("turn_end", terminalTurn())
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(harness.currentFermentV2()?.unchangedContinuationTurns).toBeUndefined()
		harness.sendMessage.mockClear()

		for (let turnIndex = 1; turnIndex <= 3; turnIndex += 1) {
			await harness.fire("turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() })
			await modelTodoResult(harness, unchangedTodos, {
				toolName: "mark_todo",
				updatedAt: `2026-08-03T00:00:0${turnIndex + 1}.000Z`,
			})
			await harness.fire("turn_end", terminalTurn())
			harness.appendEntry.mockClear()
			await harness.fire("agent_end", { type: "agent_end", messages: [] })
			await harness.fire("agent_settled", { type: "agent_settled" })
			expect(harness.appendEntry).toHaveBeenCalledOnce()
		}

		const continued = continuations(harness)
		expect(continued).toHaveLength(2)
		expect(continued[1]?.content).toContain("Reassess the current evidence and dead ends")
		expect(harness.currentFermentV2()?.status).toBe("paused")
		expect(harness.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.STALLED,
			expect.objectContaining({ reason: "no_progress", continuationCount: 3, status: "paused" }),
		)
		expect(harness.ui.notify).toHaveBeenCalledWith("Ferment paused after 3 stalled continuation turns.", "warning")
	})

	it("pauses after three repeated evaluation gaps despite substantive tool use", async () => {
		await harness.command("keep going")

		for (let turnIndex = 1; turnIndex <= 4; turnIndex += 1) {
			await harness.fire("turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() })
			await harness.fire("tool_execution_end", {
				type: "tool_execution_end",
				toolName: "read",
				toolCallId: `call-${turnIndex}`,
				isError: false,
				result: {},
			})
			await settleFermentV2(harness, "continue")
		}

		expect(harness.currentFermentV2()?.status).toBe("paused")
		expect(harness.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.STALLED,
			expect.objectContaining({ reason: "no_progress", continuationCount: 3, status: "paused" }),
		)
		expect(harness.ui.notify).toHaveBeenCalledWith("Ferment paused after 3 stalled continuation turns.", "warning")
	})

	it("resets repeated-gap progress when substantive work changes the evaluator gap", async () => {
		await harness.command("keep going")

		for (let turnIndex = 1; turnIndex <= 2; turnIndex += 1) {
			await harness.fire("turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() })
			await harness.fire("tool_execution_end", {
				type: "tool_execution_end",
				toolName: "read",
				toolCallId: `call-${turnIndex}`,
				isError: false,
				result: {},
			})
			await settleFermentV2(harness, "continue")
		}

		expect(harness.currentFermentV2()).toMatchObject({ status: "active", unchangedContinuationTurns: 1 })

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 3, timestamp: Date.now() })
		await harness.fire("tool_execution_end", {
			type: "tool_execution_end",
			toolName: "read",
			toolCallId: "call-3",
			isError: false,
			result: {},
		})
		await settleFermentV2(harness, "continue", true, "A different requirement remains.")

		expect(harness.currentFermentV2()).toMatchObject({ status: "active" })
		expect(harness.currentFermentV2()?.unchangedContinuationTurns).toBeUndefined()
	})

	it("pauses after three no-progress continuation turns split across a session restart", async () => {
		await harness.command("keep going")

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await settleFermentV2(harness, "continue")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await settleFermentV2(harness, "continue")

		expect(harness.currentFermentV2()).toMatchObject({ status: "active", unchangedContinuationTurns: 2 })

		const capturedBranch = [...harness.branch]
		const resumed = createHarness()
		resumed.setSession("session-a", capturedBranch)
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })
		resumed.sendMessage.mockClear()

		await resumed.fire("turn_start", { type: "turn_start", turnIndex: 3, timestamp: Date.now() })
		await settleFermentV2(resumed, "continue")

		expect(resumed.currentFermentV2()?.status).toBe("paused")
		expect(resumed.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.STALLED,
			expect.objectContaining({ reason: "no_progress", continuationCount: 3, status: "paused" }),
		)
	})

	it("pauses when every turn only appends a fresh not-yet-started todo", async () => {
		await harness.command("keep going")
		harness.sendMessage.mockClear()

		for (let turnIndex = 1; turnIndex <= 3; turnIndex += 1) {
			await harness.fire("turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() })
			await modelTodoResult(
				harness,
				Array.from({ length: turnIndex }, (_, index) => ({
					id: index + 1,
					content: `Discovered item ${index + 1}`,
					status: "pending" as const,
				})),
				{ toolName: "add_todo", updatedAt: `2026-08-03T00:00:0${turnIndex}.000Z` },
			)
			await harness.fire("turn_end", terminalTurn())
			await settleFermentV2(harness, "continue")
		}

		expect(harness.currentFermentV2()?.status).toBe("paused")
		expect(harness.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.STALLED,
			expect.objectContaining({ reason: "no_progress", continuationCount: 3, status: "paused" }),
		)
	})

	it("counts starting an added todo as progress and resets the no-progress counter", async () => {
		await harness.command("keep going")
		harness.sendMessage.mockClear()

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await modelTodoResult(harness, [{ id: 1, content: "Discovered item", status: "pending" }], {
			toolName: "add_todo",
			updatedAt: "2026-08-03T00:00:01.000Z",
		})
		await harness.fire("turn_end", terminalTurn())
		await settleFermentV2(harness, "continue")

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await modelTodoResult(
			harness,
			[
				{ id: 1, content: "Discovered item", status: "pending" },
				{ id: 2, content: "Another discovered item", status: "pending" },
			],
			{ toolName: "add_todo" },
		)
		await harness.fire("turn_end", terminalTurn())
		await settleFermentV2(harness, "continue")

		expect(harness.currentFermentV2()).toMatchObject({ status: "active", unchangedContinuationTurns: 2 })

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 3, timestamp: Date.now() })
		await modelTodoResult(
			harness,
			[
				{ id: 1, content: "Discovered item", status: "in_progress", activeForm: "Working on it" },
				{ id: 2, content: "Another discovered item", status: "pending" },
			],
			{ toolName: "mark_todo", updatedAt: "2026-08-03T00:00:03.000Z" },
		)
		await harness.fire("turn_end", terminalTurn())
		await settleFermentV2(harness, "continue")

		expect(harness.currentFermentV2()).toMatchObject({ status: "active" })
		expect(harness.currentFermentV2()?.unchangedContinuationTurns).toBeUndefined()
	})

	it("counts settling a todo as progress and resets the no-progress counter", async () => {
		await harness.command("keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() })
		await modelTodoResult(harness, [{ id: 1, content: "Do the work", status: "in_progress", activeForm: "Working" }], {
			toolName: "create_todos",
			updatedAt: "2026-08-03T00:00:00.000Z",
		})
		harness.sendMessage.mockClear()

		for (let turnIndex = 1; turnIndex <= 2; turnIndex += 1) {
			await harness.fire("turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() })
			await harness.fire("turn_end", terminalTurn())
			await settleFermentV2(harness, "continue")
		}

		expect(harness.currentFermentV2()).toMatchObject({ status: "active", unchangedContinuationTurns: 2 })

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 3, timestamp: Date.now() })
		await modelTodoResult(harness, [{ id: 1, content: "Do the work", status: "completed" }], {
			toolName: "mark_todo",
			updatedAt: "2026-08-03T00:00:03.000Z",
		})
		await harness.fire("turn_end", terminalTurn())
		await settleFermentV2(harness, "continue")

		expect(harness.currentFermentV2()).toMatchObject({ status: "active" })
		expect(harness.currentFermentV2()?.unchangedContinuationTurns).toBeUndefined()
	})

	it.each([
		{ field: "content", value: "Do the remaining work" },
		{ field: "activeForm", value: "Still working" },
		{ field: "note", value: "revised" },
	] as const)("counts active Todo $field revisions as progress", async ({ field, value }) => {
		await harness.command("keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() })
		await modelTodoResult(harness, [{ id: 1, content: "Do the work", status: "in_progress", activeForm: "Working" }], {
			toolName: "create_todos",
			updatedAt: "2026-08-03T00:00:00.000Z",
		})

		for (let turnIndex = 1; turnIndex <= 2; turnIndex += 1) {
			await harness.fire("turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() })
			await harness.fire("turn_end", terminalTurn())
			await settleFermentV2(harness, "continue")
		}
		expect(harness.currentFermentV2()).toMatchObject({ status: "active", unchangedContinuationTurns: 2 })

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 3, timestamp: Date.now() })
		await modelTodoResult(
			harness,
			[{ id: 1, content: "Do the work", status: "in_progress", activeForm: "Working", [field]: value }],
			{ updatedAt: "2026-08-03T00:00:03.000Z" },
		)
		await harness.fire("turn_end", terminalTurn())
		await settleFermentV2(harness, "continue")

		expect(harness.currentFermentV2()).toMatchObject({ status: "active" })
		expect(harness.currentFermentV2()?.unchangedContinuationTurns).toBeUndefined()
	})

	it("does not count reordering unchanged Todos or lessons as progress", async () => {
		await harness.command("keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() })
		await modelTodoResult(
			harness,
			[
				{ id: 1, content: "Active item", status: "in_progress", activeForm: "Working on active item" },
				{ id: 2, content: "First settled item", status: "completed", note: "Evidence: first check passed" },
				{ id: 3, content: "Second settled item", status: "completed", note: "Evidence: second check passed" },
			],
			{ toolName: "create_todos", updatedAt: "2026-08-03T00:00:00.000Z" },
		)

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await modelTodoResult(
			harness,
			[
				{ id: 3, content: "Second settled item", status: "completed", note: "Evidence: second check passed" },
				{ id: 2, content: "First settled item", status: "completed", note: "Evidence: first check passed" },
				{ id: 1, content: "Active item", status: "in_progress", activeForm: "Working on active item" },
			],
			{ updatedAt: "2026-08-03T00:00:01.000Z" },
		)
		await harness.fire("turn_end", terminalTurn())
		await settleFermentV2(harness, "continue")

		expect(harness.currentFermentV2()).toMatchObject({ status: "active" })
		expect(harness.currentFermentV2()?.unchangedContinuationTurns).toBe(1)
	})

	it("does not loop when Ferment V2 tools are hidden", async () => {
		await harness.command("keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.sendMessage.mockClear()

		harness.setActiveTools([])
		evaluateFermentV2Mock.mockClear()
		harness.appendEntry.mockClear()
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
		expect(harness.sendMessage).not.toHaveBeenCalled()
		expect(harness.appendEntry).not.toHaveBeenCalled()
		expect(harness.currentFermentV2()?.status).toBe("active")
		expect(harness.currentFermentV2()?.evaluationCount).toBeUndefined()
	})

	it("continues and completes when only the recovery tool is hidden", async () => {
		await harness.command("finish")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await completeVisibleTodo(harness)
		await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, {
			status: "complete",
			completion_confidence: "tested",
		})

		harness.setActiveTools([UPDATE_FERMENT_V2_TOOL_NAME, ...TODO_TOOL_NAMES])
		evaluateFermentV2Mock.mockClear()
		harness.sendMessage.mockClear()
		await settleFermentV2(harness, "continue")
		await vi.waitFor(() => expect(continuations(harness)).toHaveLength(1))

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, {
			status: "complete",
			completion_confidence: "tested",
		})
		await settleFermentV2(harness, "met")

		expect(evaluateFermentV2Mock).toHaveBeenCalledTimes(2)
		expect(harness.currentFermentV2()).toMatchObject({ status: "complete", completionConfidence: "tested" })
	})

	it("does not start when only part of the Todo toolset is visible", async () => {
		harness.setActiveTools([...FERMENT_V2_TOOL_NAMES, TODO_TOOL_NAMES[0]])
		await harness.command("keep going")

		expect(harness.sendMessage).not.toHaveBeenCalled()
		expect(harness.currentFermentV2()).toBeUndefined()
		expect(harness.ui.notify).toHaveBeenCalledWith(
			"Ferment requires the Ferment and Todo tools to be enabled before it can run.",
			"warning",
		)
	})

	it("pauses accounting when an agent turn is cancelled", async () => {
		const dateNow = vi.spyOn(Date, "now").mockReturnValue(1_000)
		await harness.command("keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: 1_000 })
		dateNow.mockReturnValue(61_000)
		harness.sendMessage.mockClear()

		await harness.fire("turn_end", terminalTurn("aborted"))

		expect(harness.currentFermentV2()).toMatchObject({ status: "paused", timeUsedMs: 60_000 })
		expect(harness.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.PAUSED,
			expect.objectContaining({ reason: "agent_aborted", status: "paused" }),
		)
		expect(harness.sendMessage).not.toHaveBeenCalled()
		dateNow.mockReturnValue(121_000)
		expect((await harness.tool(GET_FERMENT_V2_TOOL_NAME, {})).details.fermentV2).toMatchObject({ timeUsedMs: 60_000 })
	})

	it("continues after failures and pauses after three consecutive failures", async () => {
		await harness.command("keep going")
		harness.sendMessage.mockClear()
		evaluateFermentV2Mock.mockClear()

		for (let turnIndex = 1; turnIndex <= 3; turnIndex++) {
			await harness.fire("turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() })
			const failedTurn = terminalTurn("error")
			await harness.fire("turn_end", failedTurn)
			harness.appendEntry.mockClear()
			await harness.fire("agent_end", { type: "agent_end", messages: [] })
			await harness.fire("agent_settled", { type: "agent_settled" })
			if (turnIndex < 3) expect(harness.currentFermentV2()?.status).toBe("active")
			expect(harness.appendEntry).toHaveBeenCalledTimes(1)
		}

		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
		expect(harness.sendMessage).toHaveBeenCalledTimes(2)
		for (const [message] of harness.sendMessage.mock.calls) {
			expect(message.details).toMatchObject({ source: "agent_error", revision: 1 })
		}
		expect(harness.currentFermentV2()?.evaluationCount).toBeUndefined()
		expect(harness.currentFermentV2()?.status).toBe("paused")
		expect(harness.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.PAUSED,
			expect.objectContaining({ reason: "agent_errors", status: "paused" }),
		)
		expect(harness.ui.notify).toHaveBeenCalledWith("Ferment paused after 3 consecutive agent errors.", "warning")
	})

	it("counts retry attempts once at the settled run boundary", async () => {
		await harness.command("keep going")
		harness.sendMessage.mockClear()
		harness.appendEntry.mockClear()

		for (let turnIndex = 1; turnIndex <= 3; turnIndex++) {
			await harness.fire("turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() })
			await harness.fire("turn_end", terminalTurn("error"))
			await harness.fire("agent_end", { type: "agent_end", messages: [] })
		}

		expect(harness.currentFermentV2()).toMatchObject({ status: "active" })
		expect(harness.currentFermentV2()?.consecutiveErrorTurns).toBeUndefined()

		harness.appendEntry.mockClear()
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(harness.currentFermentV2()).toMatchObject({ status: "active", consecutiveErrorTurns: 1 })
		expect(harness.appendEntry).toHaveBeenCalledTimes(1)
		expect(harness.sendMessage).toHaveBeenCalledOnce()
		expect(harness.events.emit).not.toHaveBeenCalledWith(FERMENT_V2_EVENTS.PAUSED, expect.anything())
	})

	it("resolves a headless waiter when an agent-error continuation cannot be queued", async () => {
		const headless = createHarness({ hasUI: false })
		let resolved = false
		const command = headless.command("keep going").then(() => {
			resolved = true
		})
		await vi.waitFor(() => expect(headless.sendMessage).toHaveBeenCalledOnce())

		await headless.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await headless.fire("turn_end", terminalTurn("error"))
		await headless.fire("agent_end", { type: "agent_end", messages: [] })
		headless.sendMessage.mockImplementationOnce(() => {
			throw new Error("This extension ctx is stale: session torn down")
		})

		await headless.fire("agent_settled", { type: "agent_settled" })
		await command

		expect(resolved).toBe(true)
		expect(headless.currentFermentV2()).toMatchObject({ status: "active", consecutiveErrorTurns: 1 })
	})

	it("pauses after three consecutive agent-error turns split across a session restart", async () => {
		await harness.command("keep going")
		evaluateFermentV2Mock.mockClear()

		for (let turnIndex = 1; turnIndex <= 2; turnIndex++) {
			await harness.fire("turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() })
			await harness.fire("turn_end", terminalTurn("error"))
			await harness.fire("agent_end", { type: "agent_end", messages: [] })
			await harness.fire("agent_settled", { type: "agent_settled" })
		}

		expect(harness.currentFermentV2()).toMatchObject({ status: "active", consecutiveErrorTurns: 2 })
		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()

		const capturedBranch = [...harness.branch]
		const resumed = createHarness()
		resumed.setSession("session-a", capturedBranch)
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })
		resumed.sendMessage.mockClear()

		await resumed.fire("turn_start", { type: "turn_start", turnIndex: 3, timestamp: Date.now() })
		await resumed.fire("turn_end", terminalTurn("error"))
		await resumed.fire("agent_end", { type: "agent_end", messages: [] })
		await resumed.fire("agent_settled", { type: "agent_settled" })

		expect(resumed.currentFermentV2()?.status).toBe("paused")
		expect(resumed.events.emit).toHaveBeenLastCalledWith(
			FERMENT_V2_EVENTS.PAUSED,
			expect.objectContaining({ reason: "agent_errors", status: "paused" }),
		)
		expect(resumed.ui.notify).toHaveBeenCalledWith("Ferment paused after 3 consecutive agent errors.", "warning")
	})

	it("still resets the stall-guard counters on an explicit /ferment resume", async () => {
		await harness.command("keep going")

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await harness.fire("turn_end", terminalTurn("error"))
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(harness.currentFermentV2()).toMatchObject({ status: "active", consecutiveErrorTurns: 1 })

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await harness.fire("turn_end", terminalTurn("stop"))
		await settleFermentV2(harness, "continue")
		expect(harness.currentFermentV2()).toMatchObject({ status: "active", unchangedContinuationTurns: 1 })
		expect(harness.currentFermentV2()?.consecutiveErrorTurns).toBeUndefined()

		await harness.command("pause")
		await harness.command("resume")

		expect(harness.currentFermentV2()).toMatchObject({ status: "active" })
		expect(harness.currentFermentV2()?.consecutiveErrorTurns).toBeUndefined()
		expect(harness.currentFermentV2()?.unchangedContinuationTurns).toBeUndefined()

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 3, timestamp: Date.now() })
		await settleFermentV2(harness, "continue")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 4, timestamp: Date.now() })
		await settleFermentV2(harness, "continue")
		expect(harness.currentFermentV2()).toMatchObject({ status: "active", unchangedContinuationTurns: 2 })
	})

	it("persists a genuine progress reset across a session restart, not just increments", async () => {
		await harness.command("keep going")

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await harness.fire("turn_end", terminalTurn("error"))
		await harness.fire("agent_end", { type: "agent_end", messages: [] })
		await harness.fire("agent_settled", { type: "agent_settled" })
		expect(harness.currentFermentV2()).toMatchObject({ status: "active", consecutiveErrorTurns: 1 })

		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
		await harness.fire("turn_end", terminalTurn("stop"))
		await settleFermentV2(harness, "continue")
		expect(harness.currentFermentV2()?.consecutiveErrorTurns).toBeUndefined()

		const capturedBranch = [...harness.branch]
		const resumed = createHarness()
		resumed.setSession("session-a", capturedBranch)
		await resumed.fire("session_start", { type: "session_start", reason: "resume" })
		resumed.sendMessage.mockClear()

		await resumed.fire("turn_start", { type: "turn_start", turnIndex: 3, timestamp: Date.now() })
		await resumed.fire("turn_end", terminalTurn("error"))
		await resumed.fire("agent_end", { type: "agent_end", messages: [] })
		await resumed.fire("agent_settled", { type: "agent_settled" })
		expect(resumed.currentFermentV2()).toMatchObject({ status: "active", consecutiveErrorTurns: 1 })

		await resumed.fire("turn_start", { type: "turn_start", turnIndex: 4, timestamp: Date.now() })
		await resumed.fire("turn_end", terminalTurn("error"))
		await resumed.fire("agent_end", { type: "agent_end", messages: [] })
		await resumed.fire("agent_settled", { type: "agent_settled" })
		expect(resumed.currentFermentV2()).toMatchObject({ status: "active", consecutiveErrorTurns: 2 })

		await resumed.fire("turn_start", { type: "turn_start", turnIndex: 5, timestamp: Date.now() })
		await resumed.fire("turn_end", terminalTurn("error"))
		await resumed.fire("agent_end", { type: "agent_end", messages: [] })
		await resumed.fire("agent_settled", { type: "agent_settled" })
		expect(resumed.currentFermentV2()?.status).toBe("paused")
	})

	it("stops continuation when the token budget is reached", async () => {
		await harness.command("--tokens 100 keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.sendMessage.mockClear()

		const budgetTurn = terminalTurn("stop", { input: 80, output: 20 })
		await harness.fire("turn_end", budgetTurn)
		await harness.fire("agent_end", { type: "agent_end", messages: [budgetTurn.message] })
		harness.appendEntry.mockClear()
		evaluateFermentV2Mock.mockClear()
		await harness.fire("agent_settled", { type: "agent_settled" })

		expect(harness.currentFermentV2()).toMatchObject({ status: "budget_limited", tokenBudget: 100, tokensUsed: 100 })
		expect(harness.ui.notify).toHaveBeenCalledWith("Ferment stopped after reaching its 100 token budget.", "warning")
		expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
		expect(harness.appendEntry).not.toHaveBeenCalled()
		expect(harness.sendMessage).not.toHaveBeenCalled()
	})

	it("keeps a budget-limited headless command pending until the agent settles", async () => {
		const headless = createHarness({ hasUI: false })
		let resolved = false
		const command = headless.command("--tokens 100 keep going").then(() => {
			resolved = true
		})
		await vi.waitFor(() => expect(headless.sendMessage).toHaveBeenCalledOnce())

		await headless.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		const budgetTurn = terminalTurn("stop", { input: 80, output: 20 })
		await headless.fire("turn_end", budgetTurn)
		await Promise.resolve()

		expect(headless.currentFermentV2()?.status).toBe("budget_limited")
		expect(resolved).toBe(false)

		await headless.fire("agent_end", { type: "agent_end", messages: [budgetTurn.message] })
		expect(resolved).toBe(false)

		await headless.fire("agent_settled", { type: "agent_settled" })
		await command
		expect(resolved).toBe(true)
	})

	it("refuses to resume a Ferment V2 that is paused but still over its token budget", async () => {
		await harness.command("--tokens 100 keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await harness.fire("turn_end", terminalTurn("aborted", { input: 80, output: 20 }))
		expect(harness.currentFermentV2()).toMatchObject({ status: "paused", tokenBudget: 100, tokensUsed: 100 })

		harness.sendMessage.mockClear()
		harness.ui.notify.mockClear()
		harness.events.emit.mockClear()

		await harness.command("resume")

		expect(harness.currentFermentV2()).toMatchObject({ status: "budget_limited", tokenBudget: 100, tokensUsed: 100 })
		const budgetLimited = harness.events.emit.mock.calls.filter(([name]) => name === FERMENT_V2_EVENTS.BUDGET_LIMITED)
		expect(budgetLimited).toHaveLength(1)
		expect(budgetLimited[0]?.[1]).toMatchObject({ reason: "token_budget", status: "budget_limited" })
		expect(harness.ui.notify).toHaveBeenCalledWith(
			"Ferment token budget is exhausted. Start a replacement Ferment with a new budget.",
			"warning",
		)
		expect(harness.ui.notify).not.toHaveBeenCalledWith("Ferment resumed.", "info")
		expect(harness.sendMessage).not.toHaveBeenCalled()
	})

	it("settles a headless resume instead of hanging when the Ferment V2 is paused but over budget", async () => {
		await harness.command("--tokens 100 keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await harness.fire("turn_end", terminalTurn("aborted", { input: 80, output: 20 }))
		expect(harness.currentFermentV2()).toMatchObject({ status: "paused", tokenBudget: 100, tokensUsed: 100 })

		const capturedBranch = [...harness.branch]
		const headless = createHarness({ hasUI: false })
		headless.setSession("session-a", capturedBranch)
		await headless.fire("session_start", { type: "session_start", reason: "resume" })
		expect(headless.sendMessage).not.toHaveBeenCalled()

		let resolved = false
		const command = headless.command("resume").then(() => {
			resolved = true
		})
		const TIMED_OUT = Symbol("timed out")
		let timer: ReturnType<typeof setTimeout> | undefined
		const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
			timer = setTimeout(() => resolve(TIMED_OUT), 250)
		})
		const winner = await Promise.race([command, timeout])
		if (timer) clearTimeout(timer)

		expect(winner).not.toBe(TIMED_OUT)
		expect(resolved).toBe(true)
		expect(headless.currentFermentV2()).toMatchObject({ status: "budget_limited", tokenBudget: 100, tokensUsed: 100 })
		expect(headless.sendMessage).not.toHaveBeenCalled()
	})

	it("emits resumed once when manual compaction resumes a paused run", async () => {
		await harness.command("keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await harness.fire("turn_end", terminalTurn("aborted", { input: 8, output: 2 }))
		expect(harness.currentFermentV2()?.status).toBe("paused")
		harness.events.emit.mockClear()
		await harness.fire("session_compact", { type: "session_compact", reason: "manual" })
		await harness.fire("session_compact", { type: "session_compact", reason: "manual" })
		expect(harness.currentFermentV2()?.status).toBe("active")
		const resumed = harness.events.emit.mock.calls.filter(([name]) => name === FERMENT_V2_EVENTS.RESUMED)
		expect(resumed).toHaveLength(1)
		expect(resumed[0]?.[1]).toMatchObject({ status: "active", reason: "user" })
	})

	it("emits budget_limited when manual compaction resumes a paused over-budget run", async () => {
		await harness.command("--tokens 100 keep going")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		await harness.fire("turn_end", terminalTurn("aborted", { input: 80, output: 20 }))
		expect(harness.currentFermentV2()).toMatchObject({ status: "paused", tokenBudget: 100, tokensUsed: 100 })

		harness.events.emit.mockClear()
		await harness.fire("session_compact", { type: "session_compact", reason: "manual" })

		expect(harness.currentFermentV2()).toMatchObject({ status: "budget_limited", tokenBudget: 100, tokensUsed: 100 })
		const budgetLimited = harness.events.emit.mock.calls.filter(([name]) => name === FERMENT_V2_EVENTS.BUDGET_LIMITED)
		expect(budgetLimited).toHaveLength(1)
		expect(budgetLimited[0]?.[1]).toMatchObject({ reason: "token_budget", status: "budget_limited" })
	})

	it("serializes edit and agent-end so no old-revision continuation is scheduled", async () => {
		await harness.command("revision one")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		harness.sendMessage.mockClear()

		await Promise.all([
			harness.command("edit revision two"),
			harness.fire("agent_end", { type: "agent_end", messages: [] }),
		])

		expect(harness.currentFermentV2()?.revision).toBe(2)
		for (const [message] of harness.sendMessage.mock.calls) {
			expect(message.details).toMatchObject({ revision: 2 })
		}
	})

	it("replays rewind and fork branches independently", async () => {
		await harness.command("revision one")
		const revision1Entry = harness.branch.at(-1)
		await harness.command("edit revision two")
		expect(harness.currentFermentV2()?.revision).toBe(2)

		harness.setBranch(revision1Entry ? [revision1Entry] : [])
		await harness.fire("session_tree", { type: "session_tree", oldLeafId: "b", newLeafId: "a" })
		expect(harness.currentFermentV2()).toMatchObject({ objective: "revision one", revision: 1 })

		harness.setSession("fork-session", revision1Entry ? [revision1Entry] : [])
		await harness.fire("session_start", { type: "session_start", reason: "fork" })
		await harness.command("edit fork objective")
		expect(harness.currentFermentV2()).toMatchObject({ objective: "fork objective", revision: 2 })
	})

	it("accepts settled todos restored after the current Ferment V2 revision", async () => {
		await harness.command("restore the session")
		harness.setBranch([
			...harness.branch,
			customEntry(TODO_CUSTOM_ENTRY_TYPE, {
				schemaVersion: TODO_TOOL_RESULT_SCHEMA_VERSION,
				scope: { kind: "global" },
				todos: [{ id: 1, content: "Restore the session", status: "completed" }],
				updatedAt: "2026-08-03T00:00:01.000Z",
			}),
		])

		await harness.fire("session_tree", { type: "session_tree", oldLeafId: "before", newLeafId: "after" })
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })

		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete" },
			}),
		).toBeUndefined()
	})

	it("requires restored todos to be reconciled after editing the same Ferment V2", async () => {
		await harness.command("revision one")
		harness.setBranch([
			...harness.branch,
			customEntry(TODO_CUSTOM_ENTRY_TYPE, {
				schemaVersion: TODO_TOOL_RESULT_SCHEMA_VERSION,
				scope: { kind: "global" },
				todos: [{ id: 1, content: "Finish revision one", status: "completed" }],
				updatedAt: "2026-08-03T00:00:01.000Z",
			}),
		])
		await harness.command("edit revision two")

		await harness.fire("session_tree", { type: "session_tree", oldLeafId: "before", newLeafId: "after" })
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })

		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete" },
			}),
		).toMatchObject({ block: true, reason: expect.stringContaining("settle every item") })
	})

	it("restores the latest Ferment V2 and settled todos across repeated compactions", async () => {
		await harness.command("revision one")
		harness.setBranch([...harness.branch, compactionEntry("first summary")])
		await harness.command("edit revision two")
		harness.setBranch([
			...harness.branch,
			customEntry(TODO_CUSTOM_ENTRY_TYPE, {
				schemaVersion: TODO_TOOL_RESULT_SCHEMA_VERSION,
				scope: { kind: "global" },
				todos: [
					{
						id: 1,
						content: "Finish revision two",
						status: "in_progress",
						activeForm: "Verifying revision two",
						note: "Implementation is complete; focused verification remains",
					},
				],
				updatedAt: "2026-08-03T00:00:01.000Z",
			}),
			compactionEntry("second summary"),
		])

		await harness.fire("session_tree", { type: "session_tree", oldLeafId: "before", newLeafId: "after" })
		const context = (await harness.fire("context", {
			type: "context",
			messages: [{ role: "user", content: [{ type: "text", text: "second summary" }], timestamp: Date.now() }],
		})) as { messages: ContextEvent["messages"] }
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })

		expect(harness.currentFermentV2()).toMatchObject({ objective: "revision two", revision: 2 })
		expect(JSON.stringify(context.messages)).toContain("revision two")
		expect(JSON.stringify(context.messages)).not.toContain("Verifying revision two")
		expect(JSON.stringify(context.messages)).not.toContain("focused verification remains")

		harness.setBranch([
			...harness.branch,
			customEntry(TODO_CUSTOM_ENTRY_TYPE, {
				schemaVersion: TODO_TOOL_RESULT_SCHEMA_VERSION,
				scope: { kind: "global" },
				todos: [
					{
						id: 1,
						content: "Finish revision two",
						status: "completed",
						note: "Focused verification passed",
					},
				],
				updatedAt: "2026-08-03T00:00:02.000Z",
			}),
			compactionEntry("third summary"),
		])
		await harness.fire("session_tree", { type: "session_tree", oldLeafId: "after", newLeafId: "final" })
		const settledContext = (await harness.fire("context", {
			type: "context",
			messages: [{ role: "user", content: [{ type: "text", text: "third summary" }], timestamp: Date.now() }],
		})) as { messages: ContextEvent["messages"] }
		expect(JSON.stringify(settledContext.messages)).toContain("Focused verification passed")
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })

		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete" },
			}),
		).toBeUndefined()
	})

	it("retains bounded lessons after terminal todos leave the post-compaction snapshot", async () => {
		await harness.command("preserve durable findings")
		harness.setBranch([
			...harness.branch,
			customEntry(TODO_CUSTOM_ENTRY_TYPE, {
				schemaVersion: TODO_TOOL_RESULT_SCHEMA_VERSION,
				scope: { kind: "global" },
				todos: [
					{
						id: 1,
						content: "Choose the persistence path",
						status: "completed",
						note: "Decision: reuse the native session journal",
					},
				],
				updatedAt: "2026-08-03T00:00:01.000Z",
			}),
			customEntry(TODO_CUSTOM_ENTRY_TYPE, {
				schemaVersion: TODO_TOOL_RESULT_SCHEMA_VERSION,
				scope: { kind: "global" },
				todos: [],
				updatedAt: "2026-08-03T00:00:02.000Z",
			}),
			compactionEntry("durable handoff"),
		])

		await harness.fire("session_tree", { type: "session_tree", oldLeafId: "before", newLeafId: "after" })
		const context = (await harness.fire("context", {
			type: "context",
			messages: [{ role: "user", content: [{ type: "text", text: "continue" }], timestamp: Date.now() }],
		})) as { messages: ContextEvent["messages"] }
		const fermentV2Context = context.messages.find(
			(message) => message.role === "custom" && message.customType === FERMENT_V2_CONTEXT_MESSAGE_TYPE,
		)
		const fermentV2ContextText = JSON.stringify(fermentV2Context)

		expect(fermentV2ContextText).toContain("lessons")
		expect(fermentV2ContextText).toContain("decision")
		expect(fermentV2ContextText).toContain("reuse the native session journal")
		expect(fermentV2ContextText).not.toContain("Choose the persistence path")

		await harness.command("edit a replacement objective")
		await harness.fire("session_tree", { type: "session_tree", oldLeafId: "after", newLeafId: "edited" })
		const editedContext = (await harness.fire("context", {
			type: "context",
			messages: [{ role: "user", content: [{ type: "text", text: "continue" }], timestamp: Date.now() }],
		})) as { messages: ContextEvent["messages"] }

		expect(JSON.stringify(editedContext.messages)).toContain("reuse the native session journal")
	})

	it("keeps Ferment V2 instances and todo completion isolated while switching sessions", async () => {
		await harness.command("session A Ferment V2")
		harness.setBranch([
			...harness.branch,
			customEntry(TODO_CUSTOM_ENTRY_TYPE, {
				schemaVersion: TODO_TOOL_RESULT_SCHEMA_VERSION,
				scope: { kind: "global" },
				todos: [{ id: 1, content: "Finish session A", status: "completed" }],
				updatedAt: "2026-08-03T00:00:01.000Z",
			}),
		])
		const sessionABranch = [...harness.branch]

		harness.setSession("session-b", [])
		await harness.fire("session_start", { type: "session_start", reason: "new" })
		await harness.command("session B Ferment V2")
		const sessionBBranch = [...harness.branch]

		harness.setSession("session-a", sessionABranch)
		await harness.fire("session_start", { type: "session_start", reason: "resume" })
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		expect(harness.currentFermentV2()?.objective).toBe("session A Ferment V2")
		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete" },
			}),
		).toBeUndefined()

		harness.setSession("session-b", sessionBBranch)
		await harness.fire("session_start", { type: "session_start", reason: "resume" })
		await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
		expect(harness.currentFermentV2()?.objective).toBe("session B Ferment V2")
		expect(
			await harness.fire("tool_call", {
				type: "tool_call",
				toolName: UPDATE_FERMENT_V2_TOOL_NAME,
				input: { status: "complete" },
			}),
		).toMatchObject({ block: true, reason: expect.stringContaining("visible tactical todo") })
	})

	describe("stale ctx handling", () => {
		it("treats a stale ctx from the busy check as not busy, skipping the pause steer", async () => {
			await harness.command("ship it")
			harness.sendMessage.mockClear()
			harness.setIdle(false)
			harness.setIdleError(new Error("This extension ctx is stale: session torn down"))

			await harness.command("pause")

			expect(harness.currentFermentV2()?.status).toBe("paused")
			expect(harness.ui.notify).toHaveBeenCalledWith("Ferment paused.", "info")
			expect(harness.sendMessage).not.toHaveBeenCalled()
		})

		it("treats a stale ctx from the pending-message check as blocked, skipping the resume kick", async () => {
			await harness.command("ship it")
			const capturedBranch = [...harness.branch]

			const resumed = createHarness()
			resumed.setSession("session-a", capturedBranch)
			resumed.setPendingMessagesError(new Error("This extension ctx is stale: session torn down"))

			await resumed.fire("session_start", { type: "session_start", reason: "resume" })

			expect(resumed.currentFermentV2()?.status).toBe("active")
			expect(resumed.sendMessage).not.toHaveBeenCalled()
		})

		it("treats a stale ctx as pending at the settled boundary", async () => {
			await harness.command("ship it")
			await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
			await harness.fire("agent_end", { type: "agent_end", messages: [] })
			harness.setPendingMessagesError(new Error("This extension ctx is stale: session torn down"))
			harness.sendMessage.mockClear()
			evaluateFermentV2Mock.mockClear()

			await harness.fire("agent_settled", { type: "agent_settled" })

			expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
			expect(harness.sendMessage).not.toHaveBeenCalled()
		})

		it("treats a stale ctx from sendMessage as an unsent steer, not a thrown error", async () => {
			await harness.command("ship it")
			harness.setIdle(false)
			await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
			harness.sendMessage.mockImplementationOnce(() => {
				throw new Error("This extension ctx is stale: session torn down")
			})

			await harness.command("pause")

			expect(harness.currentFermentV2()?.status).toBe("paused")
			expect(harness.ui.notify).toHaveBeenCalledWith("Ferment paused.", "info")
		})
	})

	describe("configurable policy settings", () => {
		it("pauses at the configured maxUnchangedContinuations count, not the default", async () => {
			fermentV2SettingsMock.mockReturnValue({ ...DEFAULT_FERMENT_V2_SETTINGS, maxUnchangedContinuations: 2 })
			await harness.command("keep going")
			harness.sendMessage.mockClear()

			await harness.fire("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() })
			await settleFermentV2(harness, "continue")
			expect(harness.currentFermentV2()).toMatchObject({ status: "active", unchangedContinuationTurns: 1 })

			await harness.fire("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() })
			await settleFermentV2(harness, "continue")

			expect(harness.currentFermentV2()?.status).toBe("paused")
			expect(harness.events.emit).toHaveBeenLastCalledWith(
				FERMENT_V2_EVENTS.STALLED,
				expect.objectContaining({ reason: "no_progress", continuationCount: 2, status: "paused" }),
			)
			expect(harness.ui.notify).toHaveBeenCalledWith("Ferment paused after 2 stalled continuation turns.", "warning")
		})

		it("pauses at the configured maxConsecutiveErrors count, not the default", async () => {
			fermentV2SettingsMock.mockReturnValue({ ...DEFAULT_FERMENT_V2_SETTINGS, maxConsecutiveErrors: 2 })
			await harness.command("keep going")
			harness.sendMessage.mockClear()
			evaluateFermentV2Mock.mockClear()

			for (let turnIndex = 1; turnIndex <= 2; turnIndex++) {
				await harness.fire("turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() })
				await harness.fire("turn_end", terminalTurn("error"))
				harness.appendEntry.mockClear()
				await harness.fire("agent_end", { type: "agent_end", messages: [] })
				await harness.fire("agent_settled", { type: "agent_settled" })
				if (turnIndex < 2) expect(harness.currentFermentV2()?.status).toBe("active")
			}

			expect(evaluateFermentV2Mock).not.toHaveBeenCalled()
			expect(harness.currentFermentV2()?.status).toBe("paused")
			expect(harness.events.emit).toHaveBeenLastCalledWith(
				FERMENT_V2_EVENTS.PAUSED,
				expect.objectContaining({ reason: "agent_errors", status: "paused" }),
			)
			expect(harness.ui.notify).toHaveBeenCalledWith("Ferment paused after 2 consecutive agent errors.", "warning")
		})

		it("does not schedule a resume continuation on session_start when autoResume is disabled", async () => {
			await harness.command("ship it")
			const capturedBranch = [...harness.branch]

			fermentV2SettingsMock.mockReturnValue({ ...DEFAULT_FERMENT_V2_SETTINGS, autoResume: false })
			const resumed = createHarness()
			resumed.setSession("session-a", capturedBranch)
			await resumed.fire("session_start", { type: "session_start", reason: "resume" })

			expect(resumed.currentFermentV2()?.status).toBe("active")
			expect(resumed.sendMessage).not.toHaveBeenCalled()
		})

		it("applies the default token budget and lets an explicit replacement budget win", async () => {
			fermentV2SettingsMock.mockReturnValue({ ...DEFAULT_FERMENT_V2_SETTINGS, defaultTokenBudget: 500 })

			await harness.command("first")
			expect(harness.currentFermentV2()).toMatchObject({ tokenBudget: 500 })

			await harness.command("--tokens 250 second")
			expect(harness.currentFermentV2()).toMatchObject({ objective: "second", tokenBudget: 250 })
		})
	})
})

const execFileForGit = promisify(execFileCallback)

/** Real git for harness tests that need a repository (baseline capture). */
async function gitForTests(cwd: string, args: readonly string[]): Promise<string> {
	const { stdout } = await execFileForGit("git", args, { cwd, encoding: "utf-8" })
	return stdout
}

function createHarness(options: { hasUI?: boolean; cwd?: string } = {}) {
	const handlers = new Map<string, ExtensionHandler[]>()
	const commands = new Map<string, CommandConfig>()
	const tools = new Map<string, ToolConfig>()
	let sessionId = "session-a"
	let branch: SessionEntry[] = []
	let idle = true
	let pending = false
	let activeTools: string[] = [...FERMENT_V2_TOOL_NAMES, ...TODO_TOOL_NAMES]
	// Registered tools. `--tools` / `--exclude-tools` keep a tool from registering at all.
	let registeredTools: string[] = [...activeTools]

	let idleError: Error | undefined
	let pendingMessagesError: Error | undefined
	const ui = {
		notify: vi.fn(),
		confirm: vi.fn(async () => true),
		editor: vi.fn(async (_title: string, value: string): Promise<string | undefined> => value),
		setStatus: vi.fn(),
		setWorkingVisible: vi.fn(),
		setWidget: vi.fn(),
	}
	const appendEntry = vi.fn((customType: string, data: unknown) => {
		branch.push(customEntry(customType, data))
	})
	const sendMessage = vi.fn()
	const abort = vi.fn()
	const waitForIdle = vi.fn(async (): Promise<void> => undefined)
	const { events } = createMiniEventBus()
	const pi = {
		on: vi.fn((event: string, handler: ExtensionHandler) => {
			const list = handlers.get(event) ?? []
			list.push(handler)
			handlers.set(event, list)
		}),
		registerCommand: vi.fn((name: string, config: CommandConfig) => commands.set(name, config)),
		registerTool: vi.fn((tool: ToolConfig) => tools.set(tool.name, tool)),
		registerMessageRenderer: vi.fn(),
		appendEntry,
		sendMessage,
		events,
		getActiveTools: vi.fn(() => activeTools),
		getAllTools: vi.fn(() => registeredTools.map((name) => ({ name }))),
		// Like pi: names that are not registered are ignored.
		setActiveTools: vi.fn((names: string[]) => {
			activeTools = names.filter((name) => registeredTools.includes(name))
		}),
	} as unknown as ExtensionAPI
	const ctx = {
		cwd: options.cwd ?? process.cwd(),
		hasUI: options.hasUI ?? true,
		mode: "tui",
		ui,
		abort,
		waitForIdle,
		isIdle: () => {
			if (idleError) {
				const error = idleError
				idleError = undefined
				throw error
			}
			return idle
		},
		hasPendingMessages: () => {
			if (pendingMessagesError) {
				const error = pendingMessagesError
				pendingMessagesError = undefined
				throw error
			}
			return pending
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => branch,
			getEntries: () => branch,
		},
	} as unknown as ExtensionCommandContext

	fermentV2Extension(pi)

	return {
		pi,
		commands,
		tools,
		ui,
		ctx,
		appendEntry,
		sendMessage,
		abort,
		events,
		waitForIdle,
		get branch() {
			return branch
		},
		setBranch(entries: SessionEntry[]) {
			branch = [...entries]
		},
		setSession(nextSessionId: string, entries: SessionEntry[]) {
			sessionId = nextSessionId
			branch = [...entries]
		},
		setIdle(value: boolean) {
			idle = value
		},
		setIdleError(error: Error) {
			idleError = error
		},
		setPendingMessagesError(error: Error) {
			pendingMessagesError = error
		},
		setPending(value: boolean) {
			pending = value
		},
		/** Models a session filtered by `--tools` / `--exclude-tools`: only these tools exist. */
		setActiveTools(value: string[]) {
			activeTools = value
			registeredTools = [...value]
		},
		activeTools(): readonly string[] {
			return activeTools
		},
		/** Models a session restored from a transcript saved while these tools were off. */
		deactivateTools(names: readonly string[]) {
			activeTools = activeTools.filter((name) => !names.includes(name))
		},
		async fire(event: string, payload: unknown, eventSessionId = sessionId): Promise<unknown> {
			const eventContext =
				eventSessionId === sessionId
					? ctx
					: ({
							...ctx,
							sessionManager: { ...ctx.sessionManager, getSessionId: () => eventSessionId },
						} as ExtensionCommandContext)
			let result: unknown
			for (const handler of handlers.get(event) ?? []) {
				result = await handler(payload as never, eventContext)
			}
			if (event === "session_start" || event === "agent_settled") {
				await new Promise((resolve) => setTimeout(resolve, 0))
			}
			return result
		},
		async command(args: string): Promise<void> {
			await this.runCommand("ferment", args)
		},
		async runCommand(name: string, args: string): Promise<void> {
			const command = commands.get(name)
			if (!command) throw new Error(`${name} command not registered`)
			await command.handler(args, ctx)
		},
		async tool(name: string, params: Record<string, unknown>) {
			const tool = tools.get(name)
			if (!tool) throw new Error(`${name} tool not registered`)
			return tool.execute("call-1", params, new AbortController().signal, () => undefined, ctx)
		},
		currentFermentV2(): SessionFermentV2 | undefined {
			for (let index = branch.length - 1; index >= 0; index--) {
				const entry = branch[index]
				if (entry.type !== "custom" || entry.customType !== FERMENT_V2_CUSTOM_ENTRY_TYPE) continue
				const journal = entry.data as FermentV2JournalEntry
				if (journal.op === "clear") return undefined
				if (journal.op === "put") return journal.fermentV2
			}
			return undefined
		},
		latestJournal(): FermentV2JournalEntry | undefined {
			const entry = branch.findLast(
				(candidate) => candidate.type === "custom" && candidate.customType === FERMENT_V2_CUSTOM_ENTRY_TYPE,
			)
			return entry?.type === "custom" ? (entry.data as FermentV2JournalEntry) : undefined
		},
	}
}

function continuations(harness: ReturnType<typeof createHarness>): Array<{ content: string }> {
	return harness.sendMessage.mock.calls
		.map((call) => call[0])
		.filter((message) => message?.customType === FERMENT_V2_CONTROL_MESSAGE_TYPE)
}

async function settleFermentV2(
	harness: ReturnType<typeof createHarness>,
	verdict: "continue" | "met" | "impossible" | "unavailable" = "continue",
	deliverAcceptedAnswer = true,
	reason?: string,
	acceptedFinalAnswer?: string,
): Promise<void> {
	evaluateFermentV2Mock.mockResolvedValueOnce(
		verdict === "unavailable"
			? {
					verdict,
					reason: "No evaluator model is available.",
					diagnostics: { ...EVALUATOR_DIAGNOSTICS, failureType: "no_model" },
				}
			: {
					verdict,
					reason: reason ?? (verdict === "met" ? "All requirements are evidenced." : "More work is required."),
					model: "test/evaluator",
					usage: EVALUATOR_USAGE,
					diagnostics: EVALUATOR_DIAGNOSTICS,
					...(acceptedFinalAnswer ? { acceptedFinalAnswer } : {}),
				},
	)
	// Verification is claim-driven: make the explicit completion claim that
	// triggers the evaluator before the run settles.
	await claimCompletion(harness)
	await harness.fire("agent_end", { type: "agent_end", messages: [] })
	await harness.fire("agent_settled", { type: "agent_settled" })
	if (
		verdict === "met" &&
		deliverAcceptedAnswer &&
		harness.sendMessage.mock.calls.some(([message]) => message?.details?.source === "evaluation_accepted")
	) {
		await finishFinalAnswerTurn(harness, "Delivered final answer.")
	}
}

async function claimCompletion(harness: ReturnType<typeof createHarness>): Promise<void> {
	const result = await harness.tool(UPDATE_FERMENT_V2_TOOL_NAME, { status: "complete" })
	const error = result.content[0]?.text
	if (error?.includes("rejected")) throw new Error(`completion claim failed: ${error}`)
}

async function finishFinalAnswerTurn(
	harness: ReturnType<typeof createHarness>,
	text: string | readonly string[],
	stopReason: "stop" | "error" | "aborted" = "stop",
	usage: { input?: number; output?: number } = { input: 0, output: 0 },
): Promise<void> {
	await harness.fire("turn_start", { type: "turn_start", turnIndex: 99, timestamp: Date.now() })
	const textBlocks = typeof text === "string" ? [text] : text
	const message = {
		role: "assistant",
		content: textBlocks.map((blockText) => ({ type: "text", text: blockText })),
		stopReason,
		usage,
		timestamp: Date.now(),
	}
	await harness.fire("message_start", { type: "message_start", message })
	await harness.fire("message_end", { type: "message_end", message })
	await harness.fire("turn_end", { ...terminalTurn(stopReason, usage), message })
	await harness.fire("agent_end", { type: "agent_end", messages: [message] })
	await harness.fire("agent_settled", { type: "agent_settled" })
}

function assistantTextMessage(
	text: string | readonly string[],
	stopReason: "stop" | "toolUse" = "stop",
	usage: { input?: number; output?: number } = { input: 0, output: 0 },
) {
	const blocks = typeof text === "string" ? [text] : text
	return {
		role: "assistant" as const,
		content: blocks.map((blockText) => ({ type: "text" as const, text: blockText })),
		stopReason,
		usage,
		timestamp: Date.now(),
	}
}

/** A realistic completion-claim message: prose plus the terminating update_ferment_v2 call. */
function completionClaimTextMessage(text: string, completionConfidence: FermentV2CompletionConfidence = "proven") {
	return {
		role: "assistant" as const,
		content: [
			{ type: "text" as const, text },
			{
				type: "toolCall" as const,
				id: "claim-completion-candidate",
				name: UPDATE_FERMENT_V2_TOOL_NAME,
				arguments: { status: "complete", completion_confidence: completionConfidence },
			},
		],
		stopReason: "toolUse" as const,
		usage: { input: 0, output: 0 },
		timestamp: Date.now(),
	}
}

async function holdEvaluation(harness: ReturnType<typeof createHarness>): Promise<{
	release: (value: Awaited<ReturnType<typeof evaluateFermentV2>>) => void
	settled: Promise<unknown>
	signal: AbortSignal | undefined
}> {
	let release: (value: Awaited<ReturnType<typeof evaluateFermentV2>>) => void = () => undefined
	evaluateFermentV2Mock.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				release = resolve
			}),
	)
	await claimCompletion(harness)
	await harness.fire("agent_end", { type: "agent_end", messages: [] })
	const settled = harness.fire("agent_settled", { type: "agent_settled" })
	await vi.waitFor(() => expect(evaluateFermentV2Mock).toHaveBeenCalled())
	const signal = evaluateFermentV2Mock.mock.calls.at(-1)?.[0].signal

	return { release, settled, signal }
}

async function completeVisibleTodo(harness: ReturnType<typeof createHarness>): Promise<void> {
	await modelTodoResult(harness, [{ id: 1, content: "Finish the Ferment V2", status: "completed" }])
}

async function modelTodoResult(
	harness: ReturnType<typeof createHarness>,
	todos: TodoItem[],
	options: { toolName?: string; updatedAt?: string } = {},
): Promise<void> {
	await harness.fire("tool_execution_end", {
		type: "tool_execution_end",
		toolName: options.toolName ?? "update_todos",
		isError: false,
		result: {
			details: {
				schemaVersion: TODO_TOOL_RESULT_SCHEMA_VERSION,
				scope: { kind: "global" },
				todos,
				updatedAt: options.updatedAt ?? "2026-08-03T00:00:02.000Z",
			},
		},
	})
}

function terminalTurn(
	stopReason: "stop" | "error" | "aborted" = "stop",
	usage: { input?: number; output?: number } = { input: 0, output: 0 },
) {
	return {
		type: "turn_end",
		turnIndex: 1,
		message: {
			role: "assistant",
			content: [{ type: "text", text: "done for now" }],
			stopReason,
			usage,
			timestamp: Date.now(),
		},
		toolResults: [],
	}
}

function customEntry(customType: string, data: unknown): SessionEntry {
	return {
		type: "custom",
		id: randomUUID(),
		parentId: null,
		timestamp: new Date().toISOString(),
		customType,
		data,
	} as SessionEntry
}

function completedMetStateEntries(fermentV2: SessionFermentV2): SessionEntry[] {
	return [
		customEntry(FERMENT_V2_CUSTOM_ENTRY_TYPE, {
			schemaVersion: 1,
			op: "put",
			fermentV2: {
				...fermentV2,
				evaluationCount: 1,
				lastEvaluation: {
					verdict: "met",
					reason: "All requirements are evidenced.",
					evaluatedAt: "2026-08-03T00:00:03.000Z",
				},
			},
		}),
		customEntry(TODO_CUSTOM_ENTRY_TYPE, {
			schemaVersion: TODO_TOOL_RESULT_SCHEMA_VERSION,
			scope: { kind: "global" },
			todos: [{ id: 1, content: "Finish the Ferment V2", status: "completed" }],
			updatedAt: "2026-08-03T00:00:03.000Z",
		}),
	]
}

function acceptedFinalControlEntry(
	fermentV2: SessionFermentV2,
	content: string,
	display: false | undefined = false,
): SessionEntry {
	return customMessageEntry(
		FERMENT_V2_CONTROL_MESSAGE_TYPE,
		content,
		display,
		{ source: "evaluation_accepted", fermentV2Id: fermentV2.id, revision: fermentV2.revision },
		null,
	)
}

function acceptedFinalControlContent(acceptedDraft: string): string {
	return `The objective is complete and ready for user delivery.

Give the user only the final answer to the original objective. If the original objective requires exact output, return exactly that output with no preface or summary. Otherwise, start with the outcome. Do not narrate the completion check, control messages, evidence gathering, or your internal process unless directly required by the original objective. Do not call tools.

Return this evaluated draft verbatim: ${JSON.stringify(acceptedDraft)}`
}

function messageEntry(message: Record<string, unknown>, parentId: string | null): SessionEntry {
	return {
		type: "message",
		id: randomUUID(),
		parentId,
		timestamp: new Date().toISOString(),
		message,
	} as unknown as SessionEntry
}

function customMessageEntry(
	customType: string,
	content: string,
	display: boolean | undefined,
	details: Record<string, unknown> | undefined,
	parentId: string | null,
): SessionEntry {
	return {
		type: "custom_message",
		id: randomUUID(),
		parentId,
		timestamp: new Date().toISOString(),
		customType,
		content,
		...(display === undefined ? {} : { display }),
		...(details === undefined ? {} : { details }),
	} as unknown as SessionEntry
}

function compactionEntry(summary: string): SessionEntry {
	return {
		type: "compaction",
		id: randomUUID(),
		parentId: null,
		timestamp: new Date().toISOString(),
		summary,
		firstKeptEntryId: randomUUID(),
		tokensBefore: 100_000,
	}
}

function requireFermentV2(fermentV2: SessionFermentV2 | undefined): SessionFermentV2 {
	if (!fermentV2) throw new Error("expected current Ferment V2")
	return fermentV2
}
