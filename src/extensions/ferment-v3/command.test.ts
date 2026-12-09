import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import type { PermissionModeState } from "../permissions/types.js"
import { startFermentRun } from "./command.js"
import { readGitDelta } from "./completion.js"
import { currentFermentRun, FERMENT_RUN_ENTRY, type FermentRun, setCurrentFermentRun } from "./state.js"

const mocks = vi.hoisted(() => ({
	permission: { mode: "default", initiatedBy: "user", source: "config" } as PermissionModeState,
	autoAllowed: true,
	runnable: true,
	worker: false,
	baselineError: undefined as Error | undefined,
}))
vi.mock("./completion.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./completion.js")>()
	return {
		...actual,
		readBaseline: vi.fn((cwd: string) =>
			mocks.baselineError ? Promise.reject(mocks.baselineError) : actual.readBaseline(cwd),
		),
	}
})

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

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
}

async function repository(): Promise<string> {
	const cwd = await mkdtemp(join(tmpdir(), "ferment-v3-command-"))
	git(cwd, "init", "-q")
	git(cwd, "config", "user.email", "test@example.com")
	git(cwd, "config", "user.name", "Test")
	await writeFile(join(cwd, "README.md"), "test\n")
	git(cwd, "add", "README.md")
	git(cwd, "commit", "-qm", "initial")
	return cwd
}

function activeRun(overrides?: Partial<FermentRun>): FermentRun {
	return {
		id: "old-run",
		objective: "Old objective",
		trigger: "command",
		startedAt: "2026-12-09T09:00:00.000Z",
		baseline: { head: "old", branch: "old", root: "/repo", fingerprint: "baseline" },
		phase: "working",
		switchedToAuto: false,
		...overrides,
	}
}

describe("startFermentRun", () => {
	let cwd: string

	beforeEach(async () => {
		cwd = await repository()
		mocks.permission = { mode: "default", initiatedBy: "user", source: "config" }
		mocks.autoAllowed = true
		mocks.runnable = true
		mocks.worker = false
		mocks.baselineError = undefined
		vi.clearAllMocks()
	})

	afterEach(async () => {
		setCurrentFermentRun("test-session", undefined)
		await rm(cwd, { recursive: true, force: true })
		vi.restoreAllMocks()
	})

	it("sends the objective as an ordinary user message and switches default to runtime auto", async () => {
		const { api, sendUserMessage, getAppendedEntries, emitEvent: events } = createExtensionApi()
		const ctx = createCommandContext({ cwd, isIdle: vi.fn(() => true) })

		await expect(startFermentRun(api, ctx, " list pause ", "command")).resolves.toEqual({ started: true })
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(" list pause ")
		expect(setPermissionMode).toHaveBeenCalledExactlyOnceWith("test-session", {
			mode: "auto",
			initiatedBy: "system",
			source: "runtime",
		})
		const runs = getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)
		expect(runs).toHaveLength(1)
		expect(runs[0]).toMatchObject({ objective: " list pause ", phase: "working", switchedToAuto: true })
		expect(runs[0].baseline?.head).toBe(git(cwd, "rev-parse", "HEAD"))
		expect(events).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment.run.started",
			attributes: expect.objectContaining({ run_id: runs[0].id, replaced_previous: false, switched_to_auto: true }),
		})
	})

	it("ignores pre-existing tracked and untracked changes when detecting run output", async () => {
		await writeFile(join(cwd, "README.md"), "pre-existing tracked edit\n")
		await writeFile(join(cwd, "notes.txt"), "pre-existing untracked edit\n")
		const { api, getAppendedEntries } = createExtensionApi()
		const ctx = createCommandContext({ cwd })

		await startFermentRun(api, ctx, "Do not edit anything", "command")
		const baseline = getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)[0].baseline
		if (!baseline) throw new Error("expected a baseline")
		await expect(readGitDelta(cwd, baseline, new AbortController().signal)).resolves.toEqual({
			headMoved: false,
			dirty: false,
		})

		await writeFile(join(cwd, "notes.txt"), "content changed by the run\n")
		await expect(readGitDelta(cwd, baseline, new AbortController().signal)).resolves.toEqual({
			headMoved: false,
			dirty: true,
		})
	})

	it("queues the objective while busy without an already-processing send", async () => {
		const { api, sendUserMessage } = createExtensionApi()
		const ctx = createCommandContext({ cwd, isIdle: vi.fn(() => false) })

		await startFermentRun(api, ctx, "Implement the queue fix", "command")
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith("Implement the queue fix", { deliverAs: "followUp" })
	})

	it.each([
		[
			"Plan mode",
			{ permission: { mode: "plan", initiatedBy: "user", source: "runtime" } as PermissionModeState },
			"Leave Plan mode to start a /ferment run.",
		],
		["org policy", { runnable: false }, "Your organization's policy only allows plan mode — ferment cannot run."],
	])("refuses %s", async (_name, setup, reason) => {
		Object.assign(mocks, setup)
		const { api, sendUserMessage } = createExtensionApi()
		const ctx = createCommandContext({ cwd })

		await expect(startFermentRun(api, ctx, "Do work", "command")).resolves.toEqual({ started: false, reason })
		expect(ctx.ui.notify).toHaveBeenCalledWith(reason, "error")
		expect(sendUserMessage).not.toHaveBeenCalled()
	})

	it("shows usage for an empty objective when the caller does not prompt", async () => {
		const { api, sendUserMessage } = createExtensionApi()
		const ctx = createCommandContext({ cwd })
		const reason = "Usage: /ferment <what to build or fix>"

		await expect(startFermentRun(api, ctx, "  ", "command")).resolves.toEqual({ started: false, reason })
		expect(ctx.ui.notify).toHaveBeenCalledWith(reason, "info")
		expect(sendUserMessage).not.toHaveBeenCalled()
	})

	it("refuses print mode on stderr", async () => {
		const { api, sendUserMessage } = createExtensionApi()
		const ctx = createCommandContext({ cwd, mode: "print", hasUI: false })
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {})
		const reason = "Ferment runs in the interactive terminal UI or an IDE client."

		await expect(startFermentRun(api, ctx, "Do work", "command")).resolves.toEqual({ started: false, reason })
		expect(stderr).toHaveBeenCalledWith(reason)
		expect(sendUserMessage).not.toHaveBeenCalled()
	})

	it("starts a run with no baseline outside a git repository", async () => {
		const outside = await mkdtemp(join(tmpdir(), "ferment-v3-not-git-"))
		onTestFinished(() => rm(outside, { recursive: true, force: true }))
		const { api, sendUserMessage, getAppendedEntries } = createExtensionApi()
		const ctx = createCommandContext({ cwd: outside, isIdle: vi.fn(() => true) })

		await expect(startFermentRun(api, ctx, "Do work", "command")).resolves.toEqual({ started: true })
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith("Do work")
		expect(getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)[0]).toMatchObject({ baseline: null, phase: "working" })
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("starts a run with no baseline in a repository without commits", async () => {
		const unborn = await mkdtemp(join(tmpdir(), "ferment-v3-unborn-"))
		onTestFinished(() => rm(unborn, { recursive: true, force: true }))
		git(unborn, "init", "-q")
		const { api, sendUserMessage, getAppendedEntries } = createExtensionApi()
		const ctx = createCommandContext({ cwd: unborn, isIdle: vi.fn(() => true) })

		await expect(startFermentRun(api, ctx, "Do work", "command")).resolves.toEqual({ started: true })
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith("Do work")
		expect(getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)[0].baseline).toBeNull()
	})

	it("starts a run with no baseline when reading the checkout times out", async () => {
		mocks.baselineError = new Error("The operation was aborted")
		const { api, sendUserMessage, getAppendedEntries } = createExtensionApi()
		const ctx = createCommandContext({ cwd, isIdle: vi.fn(() => true) })

		await expect(startFermentRun(api, ctx, "Do work", "command")).resolves.toEqual({ started: true })
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith("Do work")
		expect(getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)[0].baseline).toBeNull()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("keeps an active run when replacement is declined", async () => {
		const previous = activeRun()
		setCurrentFermentRun("test-session", previous)
		const { api, sendUserMessage, getAppendedEntries } = createExtensionApi()
		const ctx = createCommandContext({ cwd, ui: { confirm: vi.fn(async () => false) } })

		await expect(startFermentRun(api, ctx, "Replacement", "command")).resolves.toEqual({
			started: false,
			reason: "Active /ferment run kept.",
		})
		expect(currentFermentRun("test-session")).toEqual(previous)
		expect(sendUserMessage).not.toHaveBeenCalled()
		expect(getAppendedEntries(FERMENT_RUN_ENTRY)).toHaveLength(0)
	})

	it("ends the previous run as replaced when replacement is confirmed", async () => {
		setCurrentFermentRun("test-session", activeRun({ phase: "opening_pr" }))
		const { api, sendUserMessage, getAppendedEntries, emitEvent: events } = createExtensionApi()
		const ctx = createCommandContext({ cwd, ui: { confirm: vi.fn(async () => true) } })

		await startFermentRun(api, ctx, "Replacement", "command")
		const runs = getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)
		expect(runs[0]).toMatchObject({ id: "old-run", phase: "ended", outcome: "replaced" })
		expect(runs[1]).toMatchObject({ objective: "Replacement", phase: "working" })
		expect(events).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment.run.started",
			attributes: expect.objectContaining({ replaced_previous: true }),
		})
		expect(sendUserMessage).toHaveBeenCalled()
	})

	it("does not end a run that finishes while replacement is confirmed", async () => {
		let confirm!: () => void
		const confirmation = new Promise<boolean>((resolve) => {
			confirm = () => resolve(true)
		})
		const previous = activeRun()
		setCurrentFermentRun("test-session", previous)
		const { api, getAppendedEntries, emitEvent, sendUserMessage } = createExtensionApi()
		const ctx = createCommandContext({ cwd })
		ctx.ui.confirm = vi.fn(async () => confirmation)
		const starting = startFermentRun(api, ctx, "Replacement", "command")
		await vi.waitFor(() => expect(ctx.ui.confirm).toHaveBeenCalledOnce())

		setCurrentFermentRun("test-session", undefined)
		confirm()
		await expect(starting).resolves.toEqual({
			started: false,
			reason: "The active /ferment run changed while replacement was confirmed.",
		})
		expect(getAppendedEntries(FERMENT_RUN_ENTRY)).toHaveLength(0)
		expect(emitEvent).not.toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment.run.ended",
			attributes: expect.objectContaining({ outcome: "replaced" }),
		})
		expect(sendUserMessage).not.toHaveBeenCalled()
	})

	it("does not replace a different run started during confirmation", async () => {
		let confirm!: () => void
		const confirmation = new Promise<boolean>((resolve) => {
			confirm = () => resolve(true)
		})
		const previous = activeRun()
		setCurrentFermentRun("test-session", previous)
		const { api, getAppendedEntries, sendUserMessage } = createExtensionApi()
		const ctx = createCommandContext({ cwd })
		ctx.ui.confirm = vi.fn(async () => confirmation)
		const starting = startFermentRun(api, ctx, "Replacement", "command")
		await vi.waitFor(() => expect(ctx.ui.confirm).toHaveBeenCalledOnce())

		const latest = activeRun({ id: "new-run" })
		setCurrentFermentRun("test-session", latest)
		confirm()
		await expect(starting).resolves.toEqual({
			started: false,
			reason: "The active /ferment run changed while replacement was confirmed.",
		})
		expect(currentFermentRun("test-session")).toEqual(latest)
		expect(getAppendedEntries(FERMENT_RUN_ENTRY)).toHaveLength(0)
		expect(sendUserMessage).not.toHaveBeenCalled()
	})

	it("falls back to default and explains when policy disallows auto", async () => {
		mocks.autoAllowed = false
		const { api } = createExtensionApi()
		const ctx = createCommandContext({ cwd })

		await startFermentRun(api, ctx, "Do work", "command")
		expect(setPermissionMode).not.toHaveBeenCalled()
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"Your organization's policy doesn't allow auto mode; /ferment will ask before pushing.",
			"warning",
		)
		expect(currentFermentRun("test-session")?.switchedToAuto).toBe(false)
	})

	it.each(["auto", "yolo"] as const)("leaves %s mode unchanged", async (mode) => {
		mocks.permission = { mode, initiatedBy: "user", source: "runtime" }
		const { api } = createExtensionApi()
		const ctx = createCommandContext({ cwd })

		await startFermentRun(api, ctx, "Do work", "command")
		expect(setPermissionMode).not.toHaveBeenCalled()
		expect(currentFermentRun("test-session")?.switchedToAuto).toBe(false)
	})

	it("is a no-op in an agent worker", async () => {
		mocks.worker = true
		const { api, sendUserMessage } = createExtensionApi()
		const ctx = createCommandContext({ cwd })

		await startFermentRun(api, ctx, "Do work", "command")
		expect(sendUserMessage).not.toHaveBeenCalled()
	})
})

describe("startFermentRun with a bare /ferment", () => {
	const prompt = { promptForObjective: true }
	const title = "🍺  What would you like to ferment?"
	const placeholder = "e.g. 'Rewrite login flow' or 'Add OAuth support'"
	let cwd: string

	beforeEach(async () => {
		cwd = await repository()
		mocks.permission = { mode: "default", initiatedBy: "user", source: "config" }
		mocks.autoAllowed = true
		mocks.runnable = true
		mocks.worker = false
		mocks.baselineError = undefined
		vi.clearAllMocks()
		onTestFinished(async () => {
			setCurrentFermentRun("test-session", undefined)
			await rm(cwd, { recursive: true, force: true })
		})
	})

	it("asks in the editor and runs the typed text as the objective", async () => {
		const { api, sendUserMessage, getAppendedEntries } = createExtensionApi()
		const editor = vi.fn(async () => "Add OAuth support")
		const ctx = createCommandContext({ cwd, isIdle: vi.fn(() => true), ui: { editor } })

		await expect(startFermentRun(api, ctx, "  ", "command", prompt)).resolves.toEqual({ started: true })
		expect(editor).toHaveBeenCalledExactlyOnceWith(`${title}\n${placeholder}`, "")
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith("Add OAuth support")
		expect(getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)[0]).toMatchObject({
			objective: "Add OAuth support",
			trigger: "command",
		})
	})

	it("keeps the usage text outside the terminal UI even when the client has an input dialog", async () => {
		const { api, sendUserMessage } = createExtensionApi()
		const input = vi.fn(async () => "Fix the build")
		const ctx = createCommandContext({ cwd, mode: "rpc", ui: { input } })
		const reason = "Usage: /ferment <what to build or fix>"

		await expect(startFermentRun(api, ctx, "", "command", prompt)).resolves.toEqual({ started: false, reason })
		expect(ctx.ui.notify).toHaveBeenCalledWith(reason, "info")
		expect(input).not.toHaveBeenCalled()
		expect(sendUserMessage).not.toHaveBeenCalled()
	})

	it("ignores the prompt when an objective is given", async () => {
		const { api, sendUserMessage } = createExtensionApi()
		const editor = vi.fn(async () => "unused")
		const ctx = createCommandContext({ cwd, isIdle: vi.fn(() => true), ui: { editor } })

		await startFermentRun(api, ctx, "Do work", "command", prompt)
		expect(editor).not.toHaveBeenCalled()
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith("Do work")
	})

	it.each([
		["cancel", undefined],
		["empty input", ""],
		["blank input", "   "],
	])("starts nothing and shows nothing on %s", async (_name, typed) => {
		const { api, sendUserMessage, getAppendedEntries } = createExtensionApi()
		const ctx = createCommandContext({ cwd, ui: { editor: vi.fn(async () => typed) } })

		await expect(startFermentRun(api, ctx, "", "command", prompt)).resolves.toMatchObject({ started: false })
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(sendUserMessage).not.toHaveBeenCalled()
		expect(getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)).toHaveLength(0)
		expect(setPermissionMode).not.toHaveBeenCalled()
	})

	it("keeps the usage text without a UI", async () => {
		const { api, sendUserMessage } = createExtensionApi()
		const ctx = createCommandContext({ cwd, hasUI: false, mode: "rpc" })
		const stdout = vi.spyOn(console, "log").mockImplementation(() => {})
		const reason = "Usage: /ferment <what to build or fix>"

		await expect(startFermentRun(api, ctx, "", "command", prompt)).resolves.toEqual({ started: false, reason })
		expect(stdout).toHaveBeenCalledWith(reason)
		expect(sendUserMessage).not.toHaveBeenCalled()
	})

	it("keeps the usage text when the client has no editor or input", async () => {
		const { api } = createExtensionApi()
		const ctx = createCommandContext({ cwd, ui: { editor: undefined } })
		const reason = "Usage: /ferment <what to build or fix>"

		await expect(startFermentRun(api, ctx, "", "command", prompt)).resolves.toEqual({ started: false, reason })
	})

	it.each([
		[
			"Plan mode",
			{ permission: { mode: "plan", initiatedBy: "user", source: "runtime" } as PermissionModeState },
			"Leave Plan mode to start a /ferment run.",
		],
		["org policy", { runnable: false }, "Your organization's policy only allows plan mode — ferment cannot run."],
		["agent worker", { worker: true }, "Ferment is unavailable in agent workers."],
	])("opens no prompt when %s refuses", async (_name, setup, reason) => {
		Object.assign(mocks, setup)
		const { api, sendUserMessage } = createExtensionApi()
		const editor = vi.fn(async () => "Do work")
		const ctx = createCommandContext({ cwd, ui: { editor } })

		await expect(startFermentRun(api, ctx, "", "command", prompt)).resolves.toEqual({ started: false, reason })
		expect(editor).not.toHaveBeenCalled()
		expect(sendUserMessage).not.toHaveBeenCalled()
	})

	it("opens no prompt in print mode", async () => {
		const { api } = createExtensionApi()
		const input = vi.fn(async () => "Do work")
		const ctx = createCommandContext({ cwd, mode: "print", ui: { input } })
		vi.spyOn(console, "error").mockImplementation(() => {})

		await expect(startFermentRun(api, ctx, "", "command", prompt)).resolves.toMatchObject({ started: false })
		expect(input).not.toHaveBeenCalled()
	})
})
