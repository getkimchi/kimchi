import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { createCommandContext as commandContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import type { PermissionModeState } from "../permissions/types.js"
import { cancelPendingFermentRun, pendingFermentRun, startFermentRun } from "./command.js"
import { git } from "./git.js"
import {
	currentFermentRun,
	FERMENT_RUN_ENTRY,
	type FermentRun,
	isFermentRunActive,
	setCurrentFermentRun,
} from "./state.js"

const mocks = vi.hoisted(() => ({
	permission: { mode: "default", initiatedBy: "user", source: "config" } as PermissionModeState,
	autoAllowed: true,
	runnable: true,
	worker: false,
	headError: undefined as Error | undefined,
	announce: vi.fn(),
}))
vi.mock("./git.js", () => ({
	git: vi.fn(() => (mocks.headError ? Promise.reject(mocks.headError) : Promise.resolve("abc123\n"))),
}))
vi.mock("../../shared/command-turn-tracker.js", () => ({ announceQueuedTurn: mocks.announce }))
vi.mock("../permissions/mode-controller.js", () => ({
	getPermissionMode: vi.fn(() => mocks.permission),
	setPermissionMode: vi.fn(),
}))
vi.mock("../permissions/policy.js", () => ({
	isModeAllowed: vi.fn(() => mocks.autoAllowed),
	isFermentRunnable: vi.fn(() => mocks.runnable),
}))
vi.mock("../agent-worker-context.js", () => ({ isAgentWorker: vi.fn(() => mocks.worker) }))

import { setPermissionMode } from "../permissions/mode-controller.js"

const createCommandContext = (...args: Parameters<typeof commandContext>) => {
	const options = args[0]
	return commandContext({ ...options, isIdle: options?.isIdle ?? vi.fn(() => true) })
}

const cwd = "/work/widgets"
const prompt = { promptForObjective: true }
function activeRun(overrides?: Partial<FermentRun>): FermentRun {
	return {
		id: "old-run",
		objective: "Old objective",
		trigger: "command",
		startedAt: "2026-12-09T09:00:00.000Z",
		startHead: "old",
		switchedToAuto: false,
		...overrides,
	}
}
describe("startFermentRun", () => {
	beforeEach(() => {
		mocks.permission = { mode: "default", initiatedBy: "user", source: "config" }
		mocks.autoAllowed = true
		mocks.runnable = true
		mocks.worker = false
		mocks.headError = undefined
		setCurrentFermentRun("test-session", undefined)
		cancelPendingFermentRun("test-session")
		vi.clearAllMocks()
	})

	it("sends the objective verbatim, records one HEAD, and switches default to runtime auto", async () => {
		const { api, sendUserMessage, getAppendedEntries, emitEvent } = createExtensionApi()
		const ctx = createCommandContext({ cwd, isIdle: vi.fn(() => true) })

		await expect(startFermentRun(api, ctx, " list pause ", "command")).resolves.toEqual({ started: true })

		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(" list pause ")
		expect(git).toHaveBeenCalledExactlyOnceWith(cwd, ["rev-parse", "HEAD"], undefined)
		expect(setPermissionMode).toHaveBeenCalledExactlyOnceWith("test-session", {
			mode: "auto",
			initiatedBy: "system",
			source: "runtime",
		})
		const run = getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)[0]
		expect(run).toMatchObject({ objective: " list pause ", startHead: "abc123", switchedToAuto: true })
		expect(emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment_v3.started",
			attributes: expect.objectContaining({ run_id: run.id, replaced_previous: false, switched_to_auto: true }),
		})
		expect(mocks.announce).toHaveBeenCalledExactlyOnceWith("test-session")
	})

	it("stores a busy objective without sending it or starting a run", async () => {
		const { api, sendUserMessage, getAppendedEntries, emitEvent } = createExtensionApi()
		const ctx = createCommandContext({ cwd, isIdle: vi.fn(() => false) })

		await startFermentRun(api, ctx, "Implement the pending fix", "command")

		expect(sendUserMessage).not.toHaveBeenCalled()
		expect(pendingFermentRun("test-session")).toMatchObject({ objective: "Implement the pending fix" })
		expect(mocks.announce).toHaveBeenCalledExactlyOnceWith("test-session")
		expect(git).not.toHaveBeenCalled()
		expect(setPermissionMode).not.toHaveBeenCalled()
		expect(getAppendedEntries(FERMENT_RUN_ENTRY)).toEqual([])
		expect(emitEvent).not.toHaveBeenCalled()
	})

	it("stops a pending objective without started or ended telemetry", async () => {
		const { api, sendUserMessage, getAppendedEntries, emitEvent } = createExtensionApi()
		const ctx = createCommandContext({ cwd, isIdle: vi.fn(() => false) })
		await startFermentRun(api, ctx, "Pending objective", "command")

		await expect(startFermentRun(api, ctx, "stop", "command")).resolves.toEqual({
			started: false,
			reason: "stopped",
		})

		expect(pendingFermentRun("test-session")).toBeUndefined()
		expect(sendUserMessage).not.toHaveBeenCalled()
		expect(getAppendedEntries(FERMENT_RUN_ENTRY)).toEqual([])
		expect(emitEvent).not.toHaveBeenCalled()
	})

	it("replaces a pending objective without telemetry for either pending run", async () => {
		const { api, sendUserMessage, getAppendedEntries, emitEvent } = createExtensionApi()
		const ctx = createCommandContext({
			cwd,
			isIdle: vi.fn(() => false),
			ui: { confirm: vi.fn(async () => true) },
		})
		await startFermentRun(api, ctx, "First pending objective", "command")

		await startFermentRun(api, ctx, "Replacement pending objective", "command")

		expect(ctx.ui.confirm).toHaveBeenCalledWith("Replace the pending /ferment run?", expect.any(String))
		expect(pendingFermentRun("test-session")).toMatchObject({
			objective: "Replacement pending objective",
			replacedPrevious: true,
		})
		expect(sendUserMessage).not.toHaveBeenCalled()
		expect(getAppendedEntries(FERMENT_RUN_ENTRY)).toEqual([])
		expect(emitEvent).not.toHaveBeenCalled()
	})

	it.each([
		["Plan mode", { permission: { mode: "plan" } as PermissionModeState }, "Leave Plan mode to start a /ferment run."],
		["org policy", { runnable: false }, "Your organization's policy only allows plan mode — ferment cannot run."],
	])("refuses %s", async (_name, setup, reason) => {
		Object.assign(mocks, setup)
		const { api, sendUserMessage } = createExtensionApi()
		const ctx = createCommandContext({ cwd })

		await expect(startFermentRun(api, ctx, "Do work", "command")).resolves.toEqual({ started: false, reason })
		expect(ctx.ui.notify).toHaveBeenCalledWith(reason, "error")
		expect(sendUserMessage).not.toHaveBeenCalled()
	})

	it("refuses print mode on stderr", async () => {
		const { api, sendUserMessage } = createExtensionApi()
		const ctx = createCommandContext({ cwd, mode: "print", hasUI: false })
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {})
		onTestFinished(() => stderr.mockRestore())
		const reason = "Ferment runs in the interactive terminal UI or an IDE client."

		await expect(startFermentRun(api, ctx, "Do work", "command")).resolves.toEqual({ started: false, reason })
		expect(stderr).toHaveBeenCalledWith(reason)
		expect(sendUserMessage).not.toHaveBeenCalled()
	})

	it("starts with a null startHead and no notice when rev-parse fails or times out", async () => {
		mocks.headError = new Error("The operation was aborted")
		const { api, sendUserMessage, getAppendedEntries } = createExtensionApi()
		const ctx = createCommandContext({ cwd, isIdle: vi.fn(() => true) })

		await expect(startFermentRun(api, ctx, "Do work", "command")).resolves.toEqual({ started: true })
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith("Do work")
		expect(getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)[0].startHead).toBeNull()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it.each(["stop now", "Stop the flaky test"])("treats %s as an objective", async (objective) => {
		const { api, sendUserMessage } = createExtensionApi()
		await startFermentRun(api, createCommandContext({ cwd, isIdle: vi.fn(() => true) }), objective, "command")
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(objective)
	})

	it.each(["stop", " STOP "])("ends an active run for %s without aborting work or changing mode", async (input) => {
		mocks.permission = { mode: "plan", initiatedBy: "user", source: "runtime" }
		setCurrentFermentRun("test-session", activeRun())
		const { api, sendUserMessage, getAppendedEntries, emitEvent } = createExtensionApi()
		const ctx = createCommandContext({ cwd })

		await expect(startFermentRun(api, ctx, input, "command")).resolves.toEqual({ started: false, reason: "stopped" })
		expect(getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)[0].outcome).toBe("stopped")
		expect(emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment_v3.ended",
			attributes: expect.objectContaining({ run_id: "old-run", outcome: "stopped" }),
		})
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"Stopped the /ferment run. The session continues as normal; nothing was undone.",
			"info",
		)
		expect(sendUserMessage).not.toHaveBeenCalled()
		expect(setPermissionMode).not.toHaveBeenCalled()
	})

	it("reports the end while the run is still active, so telemetry tags it as a ferment session", async () => {
		setCurrentFermentRun("test-session", activeRun())
		const { api, emitEvent } = createExtensionApi()
		const activeAtEnd: boolean[] = []
		emitEvent.mockImplementation((_channel, data) => {
			if ((data as { name?: string }).name === "ferment_v3.ended") activeAtEnd.push(isFermentRunActive("test-session"))
		})

		await startFermentRun(api, createCommandContext({ cwd }), "stop", "command")
		expect(activeAtEnd).toEqual([true])
		expect(isFermentRunActive("test-session")).toBe(false)
	})

	it("reports stop with no active run", async () => {
		const { api } = createExtensionApi()
		const ctx = createCommandContext({ cwd })
		await startFermentRun(api, ctx, "stop", "command")
		expect(ctx.ui.notify).toHaveBeenCalledWith("No /ferment run is active.", "info")
	})

	it("shows status for a bare command with an active run", async () => {
		setCurrentFermentRun("test-session", activeRun({ startedAt: new Date(Date.now() - 12 * 60_000).toISOString() }))
		const { api, sendUserMessage } = createExtensionApi()
		const ctx = createCommandContext({ cwd, ui: { editor: vi.fn() } })

		await startFermentRun(api, ctx, "", "command", prompt)
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"/ferment run active for 12 min: Old objective. /ferment stop to end it.",
			"info",
		)
		expect(ctx.ui.editor).not.toHaveBeenCalled()
		expect(sendUserMessage).not.toHaveBeenCalled()
	})

	it("keeps the active run silently when replacement is declined", async () => {
		const previous = activeRun()
		setCurrentFermentRun("test-session", previous)
		const { api, sendUserMessage, getAppendedEntries } = createExtensionApi()
		const ctx = createCommandContext({ cwd, ui: { confirm: vi.fn(async () => false) } })

		await expect(startFermentRun(api, ctx, "Replacement", "command")).resolves.toEqual({
			started: false,
			reason: "Active /ferment run kept.",
		})
		expect(ctx.ui.confirm).toHaveBeenCalledWith("Replace the active /ferment run?", expect.any(String))
		expect(currentFermentRun("test-session")).toEqual(previous)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(sendUserMessage).not.toHaveBeenCalled()
		expect(getAppendedEntries(FERMENT_RUN_ENTRY)).toHaveLength(0)
	})

	it("ends the previous run as replaced when replacement is confirmed", async () => {
		setCurrentFermentRun("test-session", activeRun())
		const { api, getAppendedEntries, emitEvent } = createExtensionApi()
		const ctx = createCommandContext({ cwd, ui: { confirm: vi.fn(async () => true) } })

		await startFermentRun(api, ctx, "Replacement", "command")
		const runs = getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)
		expect(runs[0]).toMatchObject({ id: "old-run", outcome: "replaced" })
		expect(runs[1]).toMatchObject({ objective: "Replacement", startHead: "abc123" })
		expect(emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment_v3.started",
			attributes: expect.objectContaining({ replaced_previous: true }),
		})
	})

	it("falls back to default and explains when policy disallows auto", async () => {
		mocks.autoAllowed = false
		const { api } = createExtensionApi()
		const ctx = createCommandContext({ cwd })

		await startFermentRun(api, ctx, "Do work", "command")
		expect(setPermissionMode).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"Your organization's policy doesn't allow auto mode; /ferment will ask before pushing.",
			"info",
		)
		expect(currentFermentRun("test-session")?.switchedToAuto).toBe(false)
	})

	it("keeps the auto-policy notice off stdout without a UI", async () => {
		mocks.autoAllowed = false
		const { api } = createExtensionApi()
		const ctx = createCommandContext({ cwd, mode: "rpc", hasUI: false })
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
		const log = vi.spyOn(console, "log").mockImplementation(() => {})

		await startFermentRun(api, ctx, "Do work", "command")

		expect(warning).toHaveBeenCalledWith(
			"Your organization's policy doesn't allow auto mode; /ferment will ask before pushing.",
		)
		expect(log).not.toHaveBeenCalled()
	})

	it.each(["auto", "yolo"] as const)("leaves %s mode unchanged", async (mode) => {
		mocks.permission = { mode, initiatedBy: "user", source: "runtime" }
		const { api } = createExtensionApi()

		await startFermentRun(api, createCommandContext({ cwd }), "Do work", "command")
		expect(setPermissionMode).not.toHaveBeenCalled()
		expect(currentFermentRun("test-session")?.switchedToAuto).toBe(false)
	})

	it("is a no-op in an agent worker", async () => {
		mocks.worker = true
		const { api, sendUserMessage } = createExtensionApi()

		await startFermentRun(api, createCommandContext({ cwd }), "Do work", "command")
		expect(sendUserMessage).not.toHaveBeenCalled()
	})
})

describe("startFermentRun with a bare /ferment", () => {
	beforeEach(() => {
		mocks.permission = { mode: "default", initiatedBy: "user", source: "config" }
		mocks.autoAllowed = true
		mocks.runnable = true
		mocks.worker = false
		setCurrentFermentRun("test-session", undefined)
		cancelPendingFermentRun("test-session")
		vi.clearAllMocks()
	})

	it("asks in the editor and sends the typed objective", async () => {
		const { api, sendUserMessage } = createExtensionApi()
		const editor = vi.fn(async () => "Add OAuth support")
		const ctx = createCommandContext({ cwd, isIdle: vi.fn(() => true), ui: { editor } })

		await expect(startFermentRun(api, ctx, "  ", "command", prompt)).resolves.toEqual({ started: true })
		expect(editor).toHaveBeenCalledExactlyOnceWith(
			"🍺  What would you like to ferment?\ne.g. 'Rewrite login flow' or 'Add OAuth support'",
			"",
		)
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith("Add OAuth support")
	})

	it.each([
		["cancel", undefined],
		["empty", ""],
		["blank", "   "],
	])("starts nothing and shows nothing on %s", async (_name, typed) => {
		const { api, sendUserMessage } = createExtensionApi()
		const ctx = createCommandContext({ cwd, ui: { editor: vi.fn(async () => typed) } })

		await expect(startFermentRun(api, ctx, "", "command", prompt)).resolves.toMatchObject({ started: false })
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(sendUserMessage).not.toHaveBeenCalled()
	})

	it("shows usage outside the terminal UI instead of probing an input dialog", async () => {
		const { api, sendUserMessage } = createExtensionApi()
		const input = vi.fn(async () => "Fix the build")
		const ctx = createCommandContext({ cwd, mode: "rpc", ui: { input } })
		const reason = "Usage: /ferment <what to build or fix>"

		await expect(startFermentRun(api, ctx, "", "command", prompt)).resolves.toEqual({ started: false, reason })
		expect(ctx.ui.notify).toHaveBeenCalledWith(reason, "info")
		expect(input).not.toHaveBeenCalled()
		expect(sendUserMessage).not.toHaveBeenCalled()
	})
})
