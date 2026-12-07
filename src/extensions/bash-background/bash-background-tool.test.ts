/**
 * Unit tests for the background `bash` tool definition.
 *
 * Uses a fake BashOperations injected via `createBackgroundBashToolDefinition`
 * options plus an explicit session state (registry + coordinator with a
 * short handoff) so no real shell is spawned and timing is deterministic.
 *
 * Contract under test: commands always go through the registry; the tool
 * resolves at process exit OR at the one-time initial handoff (≤ 15s),
 * never on a model-controlled cadence or timeout. Legacy `timeout` /
 * `checkin_interval` input fields are accepted and ignored.
 */

import { readFileSync } from "node:fs"
import { Value } from "typebox/value"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createToolContext } from "../__mocks__/context.js"
import { createFakeOps, type FakeOps } from "./__mocks__/fake-bash-ops.js"
import { createBackgroundBashToolDefinition } from "./bash-background-tool.js"
import { createProcessRegistry, USER_STOP_REASON } from "./process-registry.js"
import { createReviewCoordinator } from "./review-coordinator.js"
import type { BashSessionState } from "./session-registry.js"
import { createTerminalDelivery } from "./terminal-delivery.js"

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeState(handoffSeconds: number): BashSessionState {
	const registry = createProcessRegistry()
	return {
		registry,
		coordinator: createReviewCoordinator({ registry, handoffSeconds }),
		delivery: createTerminalDelivery(),
		limitSeconds: 600,
		sessionKind: "unattended",
	}
}

function makeTool(ops: FakeOps, state: BashSessionState = makeState(60)) {
	return createBackgroundBashToolDefinition("/test/cwd", { operations: ops, state })
}

async function callExecute(
	tool: ReturnType<typeof makeTool>,
	params: { command: string; timeout?: number; checkin_interval?: number },
	signal?: AbortSignal,
) {
	return tool.execute("call-1", params as never, signal, undefined, undefined as never)
}

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllEnvs()
})

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("createBackgroundBashToolDefinition — shape", () => {
	it("keeps the tool name as 'bash' and advertises only the command intent", () => {
		const state = makeState(1)
		const tool = makeTool(createFakeOps(), state)
		expect(tool.name).toBe("bash")
		const schema = tool.parameters as unknown as {
			properties: Record<string, { description?: string }>
			required?: string[]
		}
		expect(schema.properties).toHaveProperty("command")
		expect(schema.properties).not.toHaveProperty("cwd")
		expect(schema.required).toEqual(["command"])
		// Legacy timing inputs are retained for compatibility but carry no
		// description that would teach the model to use them.
		expect(schema.properties.timeout?.description).toBeUndefined()
		expect(schema.properties.checkin_interval?.description).toBeUndefined()
	})

	it("adds and applies a cwd only through the host opt-in resolver", async () => {
		const state = makeState(5)
		const ops = createFakeOps()
		const tool = createBackgroundBashToolDefinition("/test/root", {
			operations: ops,
			state,
			resolveCwd: (cwd) => (cwd === undefined ? "/test/root" : `/test/root/${cwd}`),
		})
		expect(Value.Check(tool.parameters, { command: "pwd", cwd: "packages/app" })).toBe(true)

		const resultPromise = tool.execute(
			"call-cwd",
			{ command: "pwd", cwd: "packages/app" } as never,
			undefined,
			undefined,
			createToolContext({ cwd: "/test/root" }),
		)
		await Promise.resolve()
		expect(ops.started[0]?.cwd).toBe("/test/root/packages/app")
		await ops.exit(0)
		await resultPromise
	})

	it.each([
		{ execution: "background", controlAvailable: true },
		{ execution: "blocking", controlAvailable: false },
	])("rejects a cwd without the host resolver before $execution execution", async ({ controlAvailable }) => {
		const state = makeState(5)
		const ops = createFakeOps()
		const tool = createBackgroundBashToolDefinition("/test/root", {
			operations: ops,
			state,
			controlToolAvailable: () => controlAvailable,
		})

		await expect(
			tool.execute(
				"call-cwd-rejected",
				{ command: "pwd", cwd: "packages/app" } as never,
				undefined,
				undefined,
				createToolContext({ cwd: "/test/root" }),
			),
		).rejects.toThrow("A cwd parameter is not enabled for this Bash tool.")
		expect(ops.started).toHaveLength(0)
	})

	it("base description stays timeout-free; the production description is composed by bashBackgroundExtension", () => {
		const state = makeState(1)
		const tool = makeTool(createFakeOps(), state)
		expect(tool.description).toContain("Execute a bash command")
		// The model no longer sets runtime or cadence knobs; the cohort
		// contract itself is the description bashBackgroundExtension
		// registers (see bashToolDescription / index.test.ts).
		expect(tool.description).not.toContain("timeout")
		expect(tool.description).not.toContain("checkin_interval")
	})

	it("does not advertise upstream PI_* environment variables that background bash never injects", () => {
		const upstream = makeTool(createFakeOps())
		expect(upstream.promptGuidelines).toBeUndefined()
	})
})

describe("createBackgroundBashToolDefinition — exit before handoff", () => {
	it("returns the full final output with no live handle", async () => {
		const state = makeState(5)
		const ops = createFakeOps()
		const tool = makeTool(ops, state)
		const execPromise = callExecute(tool, { command: "echo hi" })
		await Promise.resolve()
		ops.emit("hi\n")
		await ops.exit(0)
		const result = await execPromise

		const text = (result.content[0] as { text: string }).text
		expect(text).toContain("hi")
		expect(text).toContain("Process exited")
		expect(text).not.toContain("bash_control")
		expect(result.details?.exited).toBe(true)
		expect(result.details?.exitCode).toBe(0)
		expect(result.details?.handoff).toBeFalsy()
	})

	it("throws on a non-zero exit (upstream error parity)", async () => {
		const state = makeState(5)
		const ops = createFakeOps()
		const tool = makeTool(ops, state)
		const execPromise = callExecute(tool, { command: "false" })
		await Promise.resolve()
		ops.emit("boom\n")
		await ops.exit(3)
		await expect(execPromise).rejects.toThrow("Command exited with code 3")
	})

	it("a failing command with long output names its log in the error", async () => {
		const state = makeState(5)
		const ops = createFakeOps()
		const tool = makeTool(ops, state)
		const execPromise = callExecute(tool, { command: "pnpm test" })
		await Promise.resolve()
		const lines = Array.from({ length: 400 }, (_, i) => `test ${i + 1} failed`)
		ops.emit(`${lines.join("\n")}\n`)
		await ops.exit(1)
		const error = await execPromise.then(
			() => undefined,
			(err: Error) => err,
		)
		expect(error?.message).toContain("test 400 failed")
		expect(error?.message).not.toContain("test 1 failed\n")
		expect(error?.message).toMatch(/Full output: \S*kimchi-bash-\S+\.log — grep it instead of re-running the command/)
		expect(error?.message).toContain("Command exited with code 1")
		await state.registry.shutdown()
	})

	it("does not pass an upstream timeout to ops.exec", async () => {
		const state = makeState(5)
		const ops = createFakeOps()
		const tool = makeTool(ops, state)
		const execPromise = callExecute(tool, { command: "true" })
		await Promise.resolve()
		await ops.exit(0)
		await execPromise
		expect(ops.started[0]?.timeout).toBeUndefined()
	})

	it("applies the session safety limit as the absolute deadline", async () => {
		vi.useFakeTimers()
		const state = makeState(60)
		state.limitSeconds = 10
		const ops = createFakeOps()
		const tool = makeTool(ops, state)
		const execPromise = callExecute(tool, { command: "sleep 100" })
		await Promise.resolve()
		const assertion = expect(execPromise).rejects.toThrow("Process killed by the harness safety limit (10s)")
		await vi.advanceTimersByTimeAsync(11_000) // past the 10s limit, before handoff
		await assertion
		expect(ops.aborted).toBe(true)
	})

	it("legacy timeout/checkin_interval fields are accepted and ignored", async () => {
		vi.useFakeTimers()
		const state = makeState(1)
		const ops = createFakeOps()
		const tool = makeTool(ops, state)
		// A legacy payload with an unrealistically small timeout must NOT
		// truncate the command: the harness limit governs, and the process
		// is still alive at the 1s handoff.
		const execPromise = callExecute(tool, { command: "sleep 100", timeout: 1, checkin_interval: 300 })
		await Promise.resolve()
		await vi.advanceTimersByTimeAsync(1000)
		const result = await execPromise
		expect(result.details?.exited).toBe(false)
		expect(result.details?.handoff).toBe(true)
		expect(ops.started[0]?.timeout).toBeUndefined()
		const handle = result.details?.handle ?? ""
		await state.registry.remove(handle)
	})
})

describe("createBackgroundBashToolDefinition — handoff", () => {
	it("returns the handle, facts, and unseen output at the one-time handoff", async () => {
		vi.useFakeTimers()
		const state = makeState(1)
		const ops = createFakeOps()
		const tool = makeTool(ops, state)
		const execPromise = callExecute(tool, { command: "pnpm run   test" })
		await Promise.resolve()
		ops.emit("first line\n")
		ops.emit("second line\n")
		await vi.advanceTimersByTimeAsync(1000)
		const result = await execPromise

		const details = result.details
		expect(details?.handle).toEqual(expect.any(String))
		expect(details?.exited).toBe(false)
		expect(details?.handoff).toBe(true)
		expect(details?.exitCode).toBeNull()
		const text = (result.content[0] as { text: string }).text
		expect(text).toContain("Background bash process")
		expect(text).toContain(` handle: ${details?.handle}`)
		expect(text).toContain(" command: pnpm run test") // summarized whitespace
		expect(text).toContain("first line")
		expect(text).toContain("second line")
		expect(text).toContain("continues by default")

		// The registry entry keeps running and joined the cohort clock.
		const handle = details?.handle ?? ""
		expect(state.registry.getEntry(handle)?.state).toBe("running")
		expect(state.coordinator.handles()).toContain(handle)

		await state.registry.remove(handle)
	})

	it("starts a complete live log at handoff and names it with the watch pattern", async () => {
		vi.useFakeTimers()
		const state = makeState(1)
		const ops = createFakeOps()
		const tool = makeTool(ops, state)
		const execPromise = callExecute(tool, { command: "pnpm dev" })
		await Promise.resolve()
		ops.emit("compiling\n")
		await vi.advanceTimersByTimeAsync(1000)
		const result = await execPromise
		const handle = result.details?.handle ?? ""
		const logPath = state.registry.snapshotSince(handle).logPath
		if (!logPath) throw new Error("expected a log at handoff")

		const text = (result.content[0] as { text: string }).text
		expect(text).toContain(` full log: ${logPath}`)
		expect(text).toContain(`until grep -qE "<success>|<failure>" ${logPath}`)

		ops.emit("ready\n")
		await ops.exit(0)
		await state.registry.remove(handle)
		expect(readFileSync(logPath, "utf-8")).toBe("compiling\nready\n")
		await state.registry.shutdown()
	})

	it("bounds the handoff output to the line budget and points at the log", async () => {
		vi.useFakeTimers()
		const state = makeState(1)
		const ops = createFakeOps()
		const tool = makeTool(ops, state)
		const execPromise = callExecute(tool, { command: "seq 1 1000; sleep 60" })
		await Promise.resolve()
		ops.emit(`${Array.from({ length: 1000 }, (_, i) => `row ${i + 1}`).join("\n")}\n`)
		await vi.advanceTimersByTimeAsync(1000)
		const result = await execPromise
		const text = (result.content[0] as { text: string }).text
		expect(text).toContain("row 1000")
		expect(text).toContain("row 801\n")
		expect(text).not.toContain("row 800\n")
		expect(text).toMatch(/omitted from this snapshot; the full log \S+ retains everything — grep it/)
		await state.registry.shutdown()
	})

	it("hands off early in a user-facing session when the user queues a message", async () => {
		vi.useFakeTimers()
		const state: BashSessionState = { ...makeState(60), sessionKind: "user-facing" }
		const ops = createFakeOps()
		const tool = makeTool(ops, state)
		let queued = false
		const ctx = createToolContext({ hasPendingMessages: () => queued })
		const execPromise = tool.execute("call-1", { command: "pnpm build" } as never, undefined, undefined, ctx)
		await vi.advanceTimersByTimeAsync(5_000)
		queued = true
		await vi.advanceTimersByTimeAsync(100)
		const result = await execPromise
		expect(result.details?.handoff).toBe(true)
		await state.registry.shutdown()
	})

	it("delivers the handoff output once (cursor advances)", async () => {
		vi.useFakeTimers()
		const state = makeState(1)
		const ops = createFakeOps()
		const tool = makeTool(ops, state)
		const execPromise = callExecute(tool, { command: "seq 2" })
		await Promise.resolve()
		ops.emit("one\n")
		await vi.advanceTimersByTimeAsync(1000)
		const result = await execPromise
		const handle = result.details?.handle ?? ""
		expect(state.registry.snapshotSince(handle).newBytes).toBe(0)

		await state.registry.remove(handle)
	})

	it("abort before the handoff kills the process and throws", async () => {
		vi.useFakeTimers()
		const state = makeState(60)
		const ops = createFakeOps()
		const tool = makeTool(ops, state)
		const controller = new AbortController()
		const execPromise = callExecute(tool, { command: "sleep 100" }, controller.signal)
		await Promise.resolve()
		const assertion = expect(execPromise).rejects.toThrow("Command aborted")
		controller.abort()
		await assertion
		expect(ops.aborted).toBe(true)
		expect(state.coordinator.size).toBe(0)
		expect(state.registry.size).toBe(0)
	})

	it("a user stop of a foreground command throws instead of looking like a clean exit", async () => {
		vi.useFakeTimers()
		const state = makeState(60)
		const ops = createFakeOps()
		const tool = makeTool(ops, state)
		const execPromise = callExecute(tool, { command: "npm test" })
		await Promise.resolve()
		const assertion = expect(execPromise).rejects.toThrow("Command stopped by user")
		const [snapshot] = state.registry.listDisplaySnapshots()
		await state.registry.kill(snapshot.handle, USER_STOP_REASON)
		await assertion
	})

	it("safety-limit kill before the handoff surfaces the distinct reason", async () => {
		vi.useFakeTimers()
		const state = makeState(60)
		state.limitSeconds = 5
		const ops = createFakeOps()
		const tool = makeTool(ops, state)
		const execPromise = callExecute(tool, { command: "sleep 100" })
		await Promise.resolve()
		const assertion = expect(execPromise).rejects.toThrow(/Process killed by the harness safety limit \(5s\)/)
		await vi.advanceTimersByTimeAsync(6_000)
		await assertion
	})
})

describe("background visibility", () => {
	it("validates an optional purpose bounded to 120 characters", () => {
		const schema = makeTool(createFakeOps()).parameters
		expect(Value.Check(schema, { command: "true" })).toBe(true)
		expect(Value.Check(schema, { command: "true", description: "x".repeat(120) })).toBe(true)
		expect(Value.Check(schema, { command: "true", description: "x".repeat(121) })).toBe(false)
		expect(Value.Check(schema, { command: "true", description: 42 })).toBe(false)
	})

	it.each(["safety-limit", "aborted"])("publishes %s before error and clears the wait timer", async (reason) => {
		vi.useFakeTimers()
		const ops = createFakeOps()
		const state = makeState(60)
		state.limitSeconds = 6
		const tool = makeTool(ops, state)
		const onUpdate = vi.fn()
		const abort = new AbortController()
		const execution = tool.execute(
			"origin",
			{ command: "sleep 30", timeout: 6 },
			abort.signal,
			onUpdate,
			undefined as never,
		)
		const failure = expect(execution).rejects.toThrow(
			reason === "safety-limit" ? "Process killed by the harness safety limit (6s)" : "Command aborted",
		)
		if (reason === "safety-limit") await vi.advanceTimersByTimeAsync(6_000)
		else abort.abort()
		await failure
		expect(onUpdate.mock.lastCall?.[0].details).toMatchObject({
			exited: true,
			display: { state: "stopped", reason, finishedAt: expect.any(Number) },
		})
		expect(vi.getTimerCount()).toBe(0)
	})

	it("streams identity and output before check-in and preserves terminal metadata before throwing", async () => {
		vi.useFakeTimers()
		const ops = createFakeOps()
		const tool = makeTool(ops)
		const onUpdate = vi.fn()
		const execution = tool.execute(
			"origin",
			{ command: "echo progress; exit 7", description: "Checking output", timeout: 60 },
			undefined,
			onUpdate,
			undefined as never,
		)
		const failure = expect(execution).rejects.toThrow("Command exited with code 7")
		ops.emit("progress\n")
		await vi.advanceTimersByTimeAsync(250)
		expect(onUpdate.mock.lastCall?.[0]).toMatchObject({
			content: [{ type: "text", text: "progress\n" }],
			details: {
				display: {
					command: "echo progress; exit 7",
					description: "Checking output",
					toolCallId: "origin",
					output: "progress\n",
					state: "running",
				},
			},
		})
		await ops.exit(7)
		await failure
		expect(onUpdate.mock.lastCall?.[0].details).toMatchObject({
			exited: true,
			display: { state: "exited", exitCode: 7, finishedAt: expect.any(Number) },
		})
		expect(vi.getTimerCount()).toBe(0)
	})
})

describe("createBackgroundBashToolDefinition — blocking fallback (bash_control unavailable)", () => {
	it("blocks to natural exit even past the handoff deadline: no handle, no handoff, no bash_control guidance", async () => {
		vi.useFakeTimers()
		const state = makeState(2)
		const ops = createFakeOps()
		const tool = createBackgroundBashToolDefinition("/test/cwd", {
			operations: ops,
			state,
			controlToolAvailable: () => false,
		})
		const execPromise = callExecute(tool, { command: "sleep 30" })
		await Promise.resolve()
		ops.emit("partial\n")
		// Past the handoff deadline the background mode would have resolved
		// with a live handle; blocking mode must still be waiting.
		await vi.advanceTimersByTimeAsync(3_000)
		let settled = false
		void execPromise.then(
			() => {
				settled = true
			},
			() => {
				settled = true
			},
		)
		expect(settled).toBe(false)
		await ops.exit(0)
		const result = await execPromise
		const text = (result.content[0] as { text: string }).text
		expect(text).toContain("partial")
		expect(text).toContain("Process exited")
		expect(text).not.toContain("bash_control")
		expect(result.details?.exited).toBe(true)
		expect(result.details?.handoff).toBeFalsy()
		expect(result.details?.handle).toBeUndefined()
		expect(state.registry.size).toBe(0)
		expect(state.coordinator.size).toBe(0)
	})

	it("kills at the deterministic timeout and reports the upstream timeout error", async () => {
		vi.stubEnv("KIMCHI_E2E_BASH_BLOCKING_TIMEOUT_SECONDS", "1")
		vi.useFakeTimers()
		const state = makeState(60)
		const ops = createFakeOps()
		const tool = createBackgroundBashToolDefinition("/test/cwd", {
			operations: ops,
			state,
			controlToolAvailable: () => false,
		})
		const execPromise = callExecute(tool, { command: "sleep 600" })
		await Promise.resolve()
		ops.emit("partial output\n")
		const failure = expect(execPromise).rejects.toThrow("Command timed out after 1 seconds")
		await vi.advanceTimersByTimeAsync(1_100)
		await failure
		// The timeout killed the process tree and removed the handle.
		expect(ops.execs[0].aborted).toBe(true)
		expect(state.registry.size).toBe(0)
		expect(state.coordinator.size).toBe(0)
	})

	it("throws on a non-zero blocking exit (upstream error parity)", async () => {
		vi.useFakeTimers()
		const state = makeState(60)
		const ops = createFakeOps()
		const tool = createBackgroundBashToolDefinition("/test/cwd", {
			operations: ops,
			state,
			controlToolAvailable: () => false,
		})
		const execPromise = callExecute(tool, { command: "false" })
		await Promise.resolve()
		ops.emit("boom\n")
		await ops.exit(3)
		await expect(execPromise).rejects.toThrow("Command exited with code 3")
	})

	it("abort during blocking kills the process and throws", async () => {
		vi.useFakeTimers()
		const state = makeState(60)
		const ops = createFakeOps()
		const tool = createBackgroundBashToolDefinition("/test/cwd", {
			operations: ops,
			state,
			controlToolAvailable: () => false,
		})
		const controller = new AbortController()
		const execPromise = callExecute(tool, { command: "sleep 600" }, controller.signal)
		await Promise.resolve()
		const failure = expect(execPromise).rejects.toThrow("Command aborted")
		controller.abort()
		await failure
		expect(ops.execs[0].aborted).toBe(true)
		expect(state.registry.size).toBe(0)
	})

	it("degrades to blocking when the availability check itself throws", async () => {
		vi.useFakeTimers()
		const state = makeState(2)
		const ops = createFakeOps()
		const tool = createBackgroundBashToolDefinition("/test/cwd", {
			operations: ops,
			state,
			controlToolAvailable: () => {
				throw new Error("boom")
			},
		})
		const execPromise = callExecute(tool, { command: "sleep 30" })
		await Promise.resolve()
		// Past the handoff deadline: a throwing check must fail safe into
		// blocking mode, never hand off an undispositionable process.
		await vi.advanceTimersByTimeAsync(3_000)
		let settled = false
		void execPromise.then(
			() => {
				settled = true
			},
			() => {
				settled = true
			},
		)
		expect(settled).toBe(false)
		await ops.exit(0)
		const result = await execPromise
		expect(result.details?.handoff).toBeFalsy()
		expect(result.details?.handle).toBeUndefined()
	})

	it("a timeout kill that fails keeps the live process registered instead of fabricating a terminal result", async () => {
		vi.stubEnv("KIMCHI_E2E_BASH_BLOCKING_TIMEOUT_SECONDS", "1")
		vi.useFakeTimers()
		const state = makeState(60)
		const ops = createFakeOps()
		const tool = createBackgroundBashToolDefinition("/test/cwd", {
			operations: ops,
			state,
			controlToolAvailable: () => false,
		})
		// Simulate a kill that fails outright: the process stays alive.
		state.registry.kill = async () => {
			throw new Error("kill boom")
		}
		const execPromise = callExecute(tool, { command: "sleep 600" })
		await Promise.resolve()
		const failure = expect(execPromise).rejects.toThrow("Command timed out after 1 seconds but could not be stopped")
		await vi.advanceTimersByTimeAsync(1_100)
		await failure
		// The live process stays registered — the harness safety limit and
		// the shutdown drain own its lifecycle; nothing is silently untracked.
		expect(state.registry.size).toBe(1)
	})

	it("re-checks availability on every execution (tool-set changes apply immediately)", async () => {
		vi.useFakeTimers()
		const state = makeState(2)
		const ops = createFakeOps()
		let available = true
		const tool = createBackgroundBashToolDefinition("/test/cwd", {
			operations: ops,
			state,
			controlToolAvailable: () => available,
		})
		// Background mode: resolves at the handoff deadline with a live handle.
		const first = callExecute(tool, { command: "sleep 30" })
		await Promise.resolve()
		await vi.advanceTimersByTimeAsync(2_500)
		const firstResult = await first
		expect(firstResult.details?.handoff).toBe(true)
		expect(firstResult.details?.handle).toBeDefined()

		// The same session later drops bash_control: the next execution
		// blocks instead of handing off a process the model cannot disposition.
		available = false
		const second = callExecute(tool, { command: "sleep 30" })
		await Promise.resolve()
		await vi.advanceTimersByTimeAsync(2_500)
		let settled = false
		void second.then(
			() => {
				settled = true
			},
			() => {
				settled = true
			},
		)
		expect(settled).toBe(false)
		await ops.exit(0)
		const secondResult = await second
		expect(secondResult.details?.handoff).toBeFalsy()
		expect(secondResult.details?.handle).toBeUndefined()
	})
})
