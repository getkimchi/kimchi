import type { ExtensionContext, ExtensionUIDialogOptions } from "@earendil-works/pi-coding-agent"
import { visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { AfterEscape } from "../../components/editor.js"
import {
	type BackgroundAgentItem,
	type BackgroundProcessItem,
	type BackgroundWorkItemOf,
	type BackgroundWorkKind,
	type BackgroundWorkProvider,
	registerBackgroundWorkProvider,
	stopBackgroundWork,
} from "../../shared/background-work.js"
import { createContext, createLiveContext } from "../__mocks__/context.js"
import { isRawInputCaptureActive } from "../shared-input.js"
import {
	createStopBackgroundPrompt,
	formatStopNotice,
	formatStopped,
	formatTitle,
	KEEP_RUNNING,
	STOP_ALL,
	STOPPING_NOTICE,
} from "./prompt.js"

const SESSION = "test-session"
const PLAIN_ESC: AfterEscape = { editorWasEmpty: true }
const TEXT_ESC: AfterEscape = { editorWasEmpty: false }
// Whether a `!` command runs, as the prompt's probe reports it.
let userBashRunning = false

const processItem = (label: string, id = label): BackgroundProcessItem => ({ kind: "process", id, label })
const agentItem = (label: string, id = label): BackgroundAgentItem => ({ kind: "agent", id, label })

function registerWork<K extends BackgroundWorkKind>(kind: K, items: BackgroundWorkItemOf<NoInfer<K>>[]) {
	const state = { items: [...items] }
	const provider: BackgroundWorkProvider<BackgroundWorkItemOf<K>> = {
		list: () => state.items,
		stop: vi.fn(async (ids: readonly string[]) => {
			const stopped = state.items.filter((item) => ids.includes(item.id))
			state.items = state.items.filter((item) => !ids.includes(item.id))
			return { stopped: stopped.map((item) => item.id), stillStopping: [] }
		}),
	}
	const unregister = registerBackgroundWorkProvider(SESSION, kind, provider)
	return { state, provider, unregister }
}

function makeCtx(options: { idle?: boolean; choice?: string | undefined } = {}) {
	let idle = options.idle ?? true
	const select = vi.fn(async (_title: string, _options: string[], _opts?: ExtensionUIDialogOptions) => options.choice)
	const ctx = createContext({ isIdle: vi.fn(() => idle), ui: { select } })
	return {
		ctx,
		select,
		setIdle: (value: boolean) => {
			idle = value
		},
	}
}

async function flush() {
	for (let i = 0; i < 20; i++) await Promise.resolve()
}

describe("formatTitle", () => {
	it("lists commands and agents on their own lines", () => {
		expect(formatTitle([processItem("npm run build"), processItem("sleep 300"), agentItem("long sleeper")])).toBe(
			"Background work is still running\n2 commands   npm run build · sleep 300\n1 agent   long sleeper",
		)
	})

	it("shows at most three labels per kind, then a count", () => {
		const title = formatTitle(["a", "b", "c", "d", "e"].map((label) => processItem(label)))
		expect(title.split("\n")[1]).toBe("5 commands   a · b · c +2 more")
	})

	it("keeps each line within 100 characters", () => {
		const long = "x".repeat(80)
		const title = formatTitle([
			processItem(long, "1"),
			processItem(long, "2"),
			processItem(long, "3"),
			processItem("d"),
		])
		const line = title.split("\n")[1]
		expect(line.length).toBeLessThanOrEqual(100)
		expect(line.endsWith("… +1 more")).toBe(true)
	})

	it("keeps each line within 100 columns when labels hold wide characters", () => {
		const emojiLine = formatTitle([processItem("😀".repeat(50))]).split("\n")[1]
		expect(emojiLine).toBe(`1 command   ${"😀".repeat(43)}…`)
		const cjkLine = formatTitle([agentItem("中".repeat(40), "1"), agentItem("中".repeat(40), "2")]).split("\n")[1]
		expect(visibleWidth(cjkLine)).toBeLessThanOrEqual(100)
		expect(cjkLine.endsWith("…")).toBe(true)
	})
})

const counts = (process = 0, agent = 0) => ({ process, agent })

describe("formatStopped", () => {
	it("names both kinds", () => {
		expect(formatStopped(counts(2, 1))).toBe("Stopped 2 commands and 1 agent")
	})

	it("names one kind", () => {
		expect(formatStopped(counts(1, 0))).toBe("Stopped 1 command")
		expect(formatStopped(counts(0, 1))).toBe("Stopped 1 agent")
	})

	it("says the work had already ended when both are zero", () => {
		expect(formatStopped(counts(0, 0))).toBe("The work had already ended")
	})
})

describe("formatStopNotice", () => {
	const result = (processes: number, agents: number, failedProcesses = 0, failedAgents = 0) => ({
		stopped: counts(processes, agents),
		failed: counts(failedProcesses, failedAgents),
		stillStopping: counts(),
		unconfirmed: counts(),
	})

	it("warns with both parts when some work could not be stopped", () => {
		expect(formatStopNotice(result(0, 1, 1, 0))).toEqual({
			message: "Stopped 1 agent. Could not stop 1 command.",
			severity: "warning",
		})
	})

	it("never says the work had already ended when a stop failed", () => {
		expect(formatStopNotice(result(0, 0, 2, 1))).toEqual({
			message: "Could not stop 2 commands and 1 agent.",
			severity: "warning",
		})
	})

	it("warns when a stop could not be confirmed", () => {
		expect(formatStopNotice({ ...result(0, 0), unconfirmed: counts(1, 0) })).toEqual({
			message: "Could not confirm that 1 command stopped.",
			severity: "warning",
		})
	})

	it("says an agent is still stopping next to a stopped one", () => {
		expect(formatStopNotice({ ...result(0, 1), stillStopping: counts(0, 1) })).toEqual({
			message: "Stopped 1 agent. 1 agent is still stopping.",
			severity: "warning",
		})
	})

	it("uses are for several still-stopping agents", () => {
		expect(formatStopNotice({ ...result(0, 0), stillStopping: counts(0, 2) })).toEqual({
			message: "2 agents are still stopping.",
			severity: "warning",
		})
	})

	it("uses are when the total is more than one across kinds", () => {
		expect(formatStopNotice({ ...result(0, 0), stillStopping: counts(1, 1) })).toEqual({
			message: "1 command and 1 agent are still stopping.",
			severity: "warning",
		})
	})

	it("orders stopped, failed, still stopping and unconfirmed sentences", () => {
		expect(
			formatStopNotice({
				...result(1, 0, 0, 1),
				stillStopping: counts(0, 1),
				unconfirmed: counts(1, 0),
			}),
		).toEqual({
			message:
				"Stopped 1 command. Could not stop 1 agent. 1 agent is still stopping. Could not confirm that 1 command stopped.",
			severity: "warning",
		})
	})

	it("joins stopped, failed and unconfirmed", () => {
		expect(formatStopNotice({ ...result(1, 0, 0, 1), unconfirmed: counts(1, 0) })).toEqual({
			message: "Stopped 1 command. Could not stop 1 agent. Could not confirm that 1 command stopped.",
			severity: "warning",
		})
	})

	it("keeps the info notice when everything stopped", () => {
		expect(formatStopNotice(result(2, 1))).toEqual({ message: "Stopped 2 commands and 1 agent", severity: "info" })
	})

	it("says the work had already ended when nothing stopped and nothing failed", () => {
		expect(formatStopNotice(result(0, 0))).toEqual({ message: "The work had already ended", severity: "info" })
	})
})

describe("stopBackgroundWork into formatStopNotice", () => {
	const cleanups: Array<() => void> = []

	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup()
	})

	// A failed stop plus a failed re-list must not read as "The work had already ended".
	it("warns that a stop could not be confirmed when the stop rejects and the re-list throws", async () => {
		const bash = registerWork("process", [processItem("sleep 300")])
		cleanups.push(bash.unregister)
		bash.provider.stop = vi.fn(async () => {
			throw new Error("kill failed")
		})
		bash.provider.list = () => {
			throw new Error("list failed")
		}
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		cleanups.push(() => error.mockRestore())

		const result = await stopBackgroundWork(SESSION, [processItem("sleep 300")])

		expect(formatStopNotice(result)).toEqual({
			message: "Could not confirm that 1 command stopped.",
			severity: "warning",
		})
	})
})

describe("createStopBackgroundPrompt", () => {
	const cleanups: Array<() => void> = []

	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup()
		userBashRunning = false
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	// A process provider whose stop resolves only when the test calls finish().
	function registerSlowWork() {
		const work = registerWork("process", [processItem("sleep 300")])
		let finish: () => void = () => {}
		work.provider.stop = vi.fn(
			(ids: readonly string[]) =>
				new Promise<{ stopped: string[]; stillStopping: string[] }>((resolve) => {
					finish = () => {
						work.state.items = work.state.items.filter((item) => !ids.includes(item.id))
						resolve({ stopped: [...ids], stillStopping: [] })
					}
				}),
		)
		cleanups.push(work.unregister)
		return { ...work, finish: () => finish() }
	}

	function setup(ctx: ExtensionContext | null) {
		const prompt = createStopBackgroundPrompt(
			() => ctx,
			() => userBashRunning,
		)
		cleanups.push(() => prompt.dispose())
		return prompt
	}

	it("Stop all shows a warning when some work could not be stopped", async () => {
		const bash = registerWork("process", [processItem("sleep 300")])
		// The command stays listed, so it counts as not stopped.
		bash.provider.stop = vi.fn(async () => {
			throw new Error("kill failed")
		})
		const agents = registerWork("agent", [agentItem("long sleeper")])
		cleanups.push(bash.unregister, agents.unregister)
		vi.spyOn(console, "error").mockImplementation(() => {})
		const { ctx } = makeCtx({ choice: STOP_ALL })
		setup(ctx).onEscape(PLAIN_ESC)
		await flush()
		expect(ctx.ui.notify).toHaveBeenCalledWith("Stopped 1 agent. Could not stop 1 command.", "warning")
	})

	it("opens no dialog for an idle Esc with text in the editor", async () => {
		cleanups.push(registerWork("process", [processItem("sleep 300")]).unregister)
		const { ctx, select } = makeCtx()
		setup(ctx).onEscape(TEXT_ESC)
		await flush()
		expect(select).not.toHaveBeenCalled()
	})

	it("opens no dialog for an idle Esc that aborts a ! command", async () => {
		cleanups.push(registerWork("process", [processItem("sleep 300")]).unregister)
		const { ctx, select } = makeCtx()
		userBashRunning = true
		setup(ctx).onEscape(PLAIN_ESC)
		await flush()
		expect(select).not.toHaveBeenCalled()
	})

	it("still asks after the run for an Esc during a run with text in the editor", async () => {
		cleanups.push(registerWork("process", [processItem("sleep 300")]).unregister)
		const { ctx, select, setIdle } = makeCtx({ idle: false, choice: KEEP_RUNNING })
		const prompt = setup(ctx)
		prompt.onRunStart()
		prompt.onEscape(TEXT_ESC)
		setIdle(true)
		prompt.onRunSettled(ctx)
		await flush()
		expect(select).toHaveBeenCalledTimes(1)
	})

	it("an idle Esc with text does not cancel an Esc remembered from the run", async () => {
		cleanups.push(registerWork("process", [processItem("sleep 300")]).unregister)
		const { ctx, select, setIdle } = makeCtx({ idle: false, choice: KEEP_RUNNING })
		const prompt = setup(ctx)
		prompt.onRunStart()
		prompt.onEscape(PLAIN_ESC)
		setIdle(true)
		prompt.onEscape(TEXT_ESC)
		prompt.onRunSettled(ctx)
		await flush()
		expect(select).toHaveBeenCalledTimes(1)
	})

	it("says the work had already ended when it ended while the dialog was open", async () => {
		const work = registerWork("process", [processItem("sleep 300")])
		cleanups.push(work.unregister)
		const { ctx, select } = makeCtx()
		select.mockImplementation(async () => {
			work.state.items = []
			return STOP_ALL
		})
		setup(ctx).onEscape(PLAIN_ESC)
		await flush()
		expect(vi.mocked(ctx.ui.notify).mock.calls).toEqual([["The work had already ended", "info"]])
	})

	it("opens no dialog when nothing runs and the run is idle", async () => {
		const { ctx, select } = makeCtx()
		setup(ctx).onEscape(PLAIN_ESC)
		await flush()
		expect(select).not.toHaveBeenCalled()
	})

	it("opens no dialog without a UI", async () => {
		cleanups.push(registerWork("process", [processItem("sleep 300")]).unregister)
		const select = vi.fn()
		const ctx = createContext({ hasUI: false, isIdle: vi.fn(() => true), ui: { select } })
		setup(ctx).onEscape(PLAIN_ESC)
		await flush()
		expect(select).not.toHaveBeenCalled()
	})

	it("Stop all stops the work and shows one notice with the counts", async () => {
		const bash = registerWork("process", [processItem("npm run build"), processItem("sleep 300")])
		const agents = registerWork("agent", [agentItem("long sleeper")])
		cleanups.push(bash.unregister, agents.unregister)
		const { ctx, select } = makeCtx({ choice: STOP_ALL })
		let capturedDuringDialog = false
		select.mockImplementation(async () => {
			capturedDuringDialog = isRawInputCaptureActive()
			return STOP_ALL
		})
		setup(ctx).onEscape(PLAIN_ESC)
		await flush()
		expect(select).toHaveBeenCalledWith(
			"Background work is still running\n2 commands   npm run build · sleep 300\n1 agent   long sleeper",
			[KEEP_RUNNING, STOP_ALL],
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		)
		expect(capturedDuringDialog).toBe(true)
		expect(bash.provider.stop).toHaveBeenCalledTimes(1)
		expect(agents.provider.stop).toHaveBeenCalledTimes(1)
		expect(ctx.ui.notify).toHaveBeenCalledTimes(1)
		expect(ctx.ui.notify).toHaveBeenCalledWith("Stopped 2 commands and 1 agent", "info")
	})

	it("Stop all stops only the work the dialog listed", async () => {
		const bash = registerWork("process", [processItem("npm run dev", "p1")])
		const agents = registerWork("agent", [])
		cleanups.push(bash.unregister, agents.unregister)
		const { ctx, select } = makeCtx()
		select.mockImplementation(async () => {
			// A new turn starts while the dialog is open and runs more work.
			bash.state.items.push(processItem("npm test", "p2"))
			agents.state.items.push(agentItem("new agent", "a1"))
			return STOP_ALL
		})
		setup(ctx).onEscape(PLAIN_ESC)
		await flush()
		expect(bash.provider.stop).toHaveBeenCalledWith(["p1"])
		expect(agents.provider.stop).not.toHaveBeenCalled()
		expect(bash.state.items.map((item) => item.id)).toEqual(["p2"])
		expect(agents.state.items.map((item) => item.id)).toEqual(["a1"])
		expect(ctx.ui.notify).toHaveBeenCalledWith("Stopped 1 command", "info")
	})

	it.each([
		["Keep running", KEEP_RUNNING],
		["Esc", undefined],
	])("%s keeps the work running", async (_name, choice) => {
		const bash = registerWork("process", [processItem("sleep 300")])
		cleanups.push(bash.unregister)
		const { ctx, select } = makeCtx({ choice })
		setup(ctx).onEscape(PLAIN_ESC)
		await flush()
		expect(select).toHaveBeenCalledTimes(1)
		expect(bash.provider.stop).not.toHaveBeenCalled()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("Esc during a run asks once the run has settled", async () => {
		cleanups.push(registerWork("process", [processItem("sleep 300")]).unregister)
		const { ctx, select, setIdle } = makeCtx({ idle: false, choice: KEEP_RUNNING })
		const prompt = setup(ctx)
		prompt.onRunStart()
		prompt.onEscape(PLAIN_ESC)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		expect(select).not.toHaveBeenCalled()
		setIdle(true)
		prompt.onRunSettled(ctx)
		await flush()
		expect(select).toHaveBeenCalledTimes(1)
	})

	it("Esc while busy outside a run does not ask after a later run", async () => {
		cleanups.push(registerWork("process", [processItem("npm run dev")]).unregister)
		// Compaction or a branch summary: busy, but no run and no agent_settled.
		const { ctx, select, setIdle } = makeCtx({ idle: false })
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		setIdle(true)
		await flush()
		prompt.onRunStart()
		prompt.onRunSettled(ctx)
		await flush()
		expect(select).not.toHaveBeenCalled()
	})

	it("opens no dialog when the work ended with the run", async () => {
		const bash = registerWork("process", [processItem("sleep 300")])
		cleanups.push(bash.unregister)
		const { ctx, select, setIdle } = makeCtx({ idle: false })
		const prompt = setup(ctx)
		prompt.onRunStart()
		prompt.onEscape(PLAIN_ESC)
		bash.state.items = []
		setIdle(true)
		prompt.onRunSettled(ctx)
		await flush()
		expect(select).not.toHaveBeenCalled()
	})

	it("a run that settles without an Esc opens no dialog", async () => {
		cleanups.push(registerWork("process", [processItem("sleep 300")]).unregister)
		const { ctx, select } = makeCtx()
		const prompt = setup(ctx)
		prompt.onRunSettled(ctx)
		await flush()
		expect(select).not.toHaveBeenCalled()
	})

	it("asks only after the first settled run", async () => {
		cleanups.push(registerWork("process", [processItem("sleep 300")]).unregister)
		const { ctx, select, setIdle } = makeCtx({ idle: false, choice: KEEP_RUNNING })
		const prompt = setup(ctx)
		prompt.onRunStart()
		prompt.onEscape(PLAIN_ESC)
		setIdle(true)
		prompt.onRunSettled(ctx)
		await flush()
		prompt.onRunSettled(ctx)
		await flush()
		expect(select).toHaveBeenCalledTimes(1)
	})

	it("does not open a second dialog while one is open", async () => {
		cleanups.push(registerWork("process", [processItem("sleep 300")]).unregister)
		const { ctx, select } = makeCtx()
		let resolve: (value: string | undefined) => void = () => {}
		select.mockImplementation(
			() =>
				new Promise<string | undefined>((r) => {
					resolve = r
				}),
		)
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		expect(select).toHaveBeenCalledTimes(1)
		resolve(KEEP_RUNNING)
		await flush()
		prompt.onEscape(PLAIN_ESC)
		await flush()
		expect(select).toHaveBeenCalledTimes(2)
	})

	it("dispose closes an open dialog and stops nothing", async () => {
		const bash = registerWork("process", [processItem("sleep 300")])
		cleanups.push(bash.unregister)
		const { ctx, select } = makeCtx()
		let signal: AbortSignal | undefined
		let resolve: (value: string | undefined) => void = () => {}
		select.mockImplementation((_title, _options, opts) => {
			signal = opts?.signal
			return new Promise<string | undefined>((r) => {
				resolve = r
			})
		})
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		prompt.dispose()
		expect(signal?.aborted).toBe(true)
		resolve(STOP_ALL)
		await flush()
		expect(bash.provider.stop).not.toHaveBeenCalled()
	})

	it("dispose drops an Esc that waits for the run to settle", async () => {
		cleanups.push(registerWork("process", [processItem("sleep 300")]).unregister)
		const { ctx, select, setIdle } = makeCtx({ idle: false })
		const prompt = setup(ctx)
		prompt.onRunStart()
		prompt.onEscape(PLAIN_ESC)
		prompt.dispose()
		setIdle(true)
		prompt.onRunSettled(ctx)
		await flush()
		expect(select).not.toHaveBeenCalled()
	})

	it("says the stop is running when it takes longer than 500 ms", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		const work = registerSlowWork()
		const { ctx } = makeCtx({ choice: STOP_ALL })
		setup(ctx).onEscape(PLAIN_ESC)
		await vi.advanceTimersByTimeAsync(499)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(1)
		expect(ctx.ui.notify).toHaveBeenCalledWith(STOPPING_NOTICE, "info")
		work.finish()
		await flush()
		expect(vi.mocked(ctx.ui.notify).mock.calls).toEqual([
			[STOPPING_NOTICE, "info"],
			["Stopped 1 command", "info"],
		])
	})

	it("says nothing extra when the stop is quick", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		cleanups.push(registerWork("process", [processItem("sleep 300")]).unregister)
		const { ctx } = makeCtx({ choice: STOP_ALL })
		setup(ctx).onEscape(PLAIN_ESC)
		await flush()
		await vi.advanceTimersByTimeAsync(1_000)
		expect(vi.mocked(ctx.ui.notify).mock.calls).toEqual([["Stopped 1 command", "info"]])
	})

	it("shows no stopping notice after dispose during a slow stop", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		const work = registerSlowWork()
		const { ctx } = makeCtx({ choice: STOP_ALL })
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		prompt.dispose()
		await vi.advanceTimersByTimeAsync(1_000)
		work.finish()
		await flush()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("opens no second dialog for an Esc while idle during a slow stop", async () => {
		const work = registerSlowWork()
		const { ctx, select } = makeCtx({ choice: STOP_ALL })
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		prompt.onEscape(PLAIN_ESC)
		await flush()
		expect(select).toHaveBeenCalledTimes(1)
		work.finish()
		await flush()
		expect(select).toHaveBeenCalledTimes(1)
	})

	it("shows the stopping notice at once for an idle Esc during a slow stop", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		const work = registerSlowWork()
		const { ctx } = makeCtx({ choice: STOP_ALL })
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		prompt.onEscape(PLAIN_ESC)
		expect(vi.mocked(ctx.ui.notify).mock.calls).toEqual([[STOPPING_NOTICE, "info"]])
		// The 500 ms timer must not show it a second time.
		await vi.advanceTimersByTimeAsync(1_000)
		work.finish()
		await flush()
		expect(vi.mocked(ctx.ui.notify).mock.calls).toEqual([
			[STOPPING_NOTICE, "info"],
			["Stopped 1 command", "info"],
		])
	})

	it("does not repeat the stopping notice for an Esc after it was shown", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		const work = registerSlowWork()
		const { ctx } = makeCtx({ choice: STOP_ALL })
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		await vi.advanceTimersByTimeAsync(500)
		prompt.onEscape(PLAIN_ESC)
		prompt.onEscape(PLAIN_ESC)
		expect(vi.mocked(ctx.ui.notify).mock.calls).toEqual([[STOPPING_NOTICE, "info"]])
		work.finish()
		await flush()
	})

	it("an old stop that ends after dispose leaves the new stop's notice in place", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		const oldWork = registerSlowWork()
		const { ctx } = makeCtx({ choice: STOP_ALL })
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		prompt.dispose()
		const newWork = registerSlowWork()
		prompt.onEscape(PLAIN_ESC)
		await flush()
		oldWork.finish()
		await flush()
		prompt.onEscape(PLAIN_ESC)
		expect(vi.mocked(ctx.ui.notify).mock.calls).toEqual([[STOPPING_NOTICE, "info"]])
		newWork.finish()
		await flush()
	})

	it("shows no stopping notice for an idle Esc that did something else", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		const work = registerSlowWork()
		const { ctx } = makeCtx({ choice: STOP_ALL })
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		prompt.onEscape(TEXT_ESC)
		userBashRunning = true
		prompt.onEscape(PLAIN_ESC)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		work.finish()
		await flush()
	})

	it("shows no stopping notice for an Esc while the dialog is open", async () => {
		cleanups.push(registerWork("process", [processItem("sleep 300")]).unregister)
		const { ctx, select } = makeCtx()
		select.mockImplementation(() => new Promise(() => {}))
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		prompt.onEscape(PLAIN_ESC)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("Esc in a turn that ends during a slow stop asks once the stop is done", async () => {
		const work = registerSlowWork()
		// Work the stop did not list: it started in the new turn and keeps running.
		cleanups.push(registerWork("agent", []).unregister)
		const { ctx, select, setIdle } = makeCtx({ choice: STOP_ALL })
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		setIdle(false)
		prompt.onRunStart()
		work.state.items.push(processItem("npm test", "p2"))
		prompt.onEscape(PLAIN_ESC)
		setIdle(true)
		prompt.onRunSettled(ctx)
		await flush()
		expect(select).toHaveBeenCalledTimes(1)
		select.mockResolvedValue(KEEP_RUNNING)
		work.finish()
		await flush()
		expect(select).toHaveBeenCalledTimes(2)
		expect(select.mock.calls[1][0]).toBe("Background work is still running\n1 command   npm test")
	})

	it("Esc in a turn that outlasts a slow stop asks when the turn settles", async () => {
		const work = registerSlowWork()
		const { ctx, select, setIdle } = makeCtx({ choice: STOP_ALL })
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		setIdle(false)
		prompt.onRunStart()
		work.state.items.push(processItem("npm test", "p2"))
		prompt.onEscape(PLAIN_ESC)
		work.finish()
		await flush()
		expect(select).toHaveBeenCalledTimes(1)
		select.mockResolvedValue(KEEP_RUNNING)
		setIdle(true)
		prompt.onRunSettled(ctx)
		await flush()
		expect(select).toHaveBeenCalledTimes(2)
	})

	it("Esc in a turn that settles just after the stop ends asks once the stop is done", async () => {
		const work = registerSlowWork()
		const { ctx, select, setIdle } = makeCtx({ choice: STOP_ALL })
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		setIdle(false)
		prompt.onRunStart()
		work.state.items.push(processItem("npm test", "p2"))
		prompt.onEscape(PLAIN_ESC)
		// The stop notice is shown after the stop ended but before the dialog
		// has fully closed. The turn settles in exactly that gap.
		vi.mocked(ctx.ui.notify).mockImplementationOnce(() => {
			setIdle(true)
			prompt.onRunSettled(ctx)
		})
		select.mockResolvedValue(KEEP_RUNNING)
		work.finish()
		await flush()
		expect(select).toHaveBeenCalledTimes(2)
		expect(select.mock.calls[1][0]).toBe("Background work is still running\n1 command   npm test")
	})

	it("a remembered Esc opens no dialog when nothing runs after the stop", async () => {
		const work = registerSlowWork()
		const { ctx, select, setIdle } = makeCtx({ choice: STOP_ALL })
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		setIdle(false)
		prompt.onRunStart()
		prompt.onEscape(PLAIN_ESC)
		setIdle(true)
		prompt.onRunSettled(ctx)
		work.finish()
		await flush()
		expect(select).toHaveBeenCalledTimes(1)
	})

	it("a remembered Esc waits for a turn that started before the stop ended", async () => {
		const work = registerSlowWork()
		const { ctx, select, setIdle } = makeCtx({ choice: STOP_ALL })
		const prompt = setup(ctx)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		setIdle(false)
		prompt.onRunStart()
		work.state.items.push(processItem("npm test", "p2"))
		prompt.onEscape(PLAIN_ESC)
		prompt.onRunSettled(ctx)
		// A follow-up turn starts before the stop finishes.
		prompt.onRunStart()
		work.finish()
		await flush()
		expect(select).toHaveBeenCalledTimes(1)
		select.mockResolvedValue(KEEP_RUNNING)
		setIdle(true)
		prompt.onRunSettled(ctx)
		await flush()
		expect(select).toHaveBeenCalledTimes(2)
	})

	it("Keep running is final when an Esc from the run opened the dialog early", async () => {
		cleanups.push(registerWork("process", [processItem("sleep 300")]).unregister)
		const { ctx, select, setIdle } = makeCtx({ idle: false, choice: KEEP_RUNNING })
		const prompt = setup(ctx)
		prompt.onRunStart()
		prompt.onEscape(PLAIN_ESC)
		// Idle again, but agent_settled has not fired yet.
		setIdle(true)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		prompt.onRunSettled(ctx)
		await flush()
		expect(select).toHaveBeenCalledTimes(1)
	})

	it("Keep running is final when the run settles while the dialog is open", async () => {
		cleanups.push(registerWork("process", [processItem("sleep 300")]).unregister)
		const { ctx, select, setIdle } = makeCtx({ idle: false })
		let answer: (value: string | undefined) => void = () => {}
		select.mockImplementation(
			() =>
				new Promise<string | undefined>((resolve) => {
					answer = resolve
				}),
		)
		const prompt = setup(ctx)
		prompt.onRunStart()
		prompt.onEscape(PLAIN_ESC)
		setIdle(true)
		prompt.onEscape(PLAIN_ESC)
		await flush()
		prompt.onRunSettled(ctx)
		answer(KEEP_RUNNING)
		await flush()
		expect(select).toHaveBeenCalledTimes(1)
	})

	it("returns quietly when the context is stale", async () => {
		const live = createLiveContext()
		live.invalidate()
		const prompt = setup(live.ctx)
		expect(() => prompt.onEscape(PLAIN_ESC)).not.toThrow()
	})
})
