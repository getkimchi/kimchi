import type { CustomEntry, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createCommandContext, createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { followCheckoutPR } from "../pr-watch/offer.js"
import type { PRWatcher } from "../pr-watch/watcher.js"
import { renderSystemPromptBlocks } from "../prompt-construction/system-prompt-blocks.js"
import fermentV3Extension from "./index.js"
import {
	currentFermentRun,
	FERMENT_RUN_ENTRY,
	type FermentRun,
	isFermentRunActive,
	setCurrentFermentRun,
} from "./state.js"

const mocks = vi.hoisted(() => ({
	findPullRequest: vi.fn(),
	watch: vi.fn(),
	watcher: vi.fn(),
	anchor: vi.fn(),
}))
vi.mock("./pull-request.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./pull-request.js")>()),
	findRunPullRequest: mocks.findPullRequest,
	watchFermentPR: mocks.watch,
}))
vi.mock("../pr-watch/index.js", () => ({ getPRWatcher: mocks.watcher }))
vi.mock("../pull-request-status/command-anchor.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../pull-request-status/command-anchor.js")>()),
	anchorDirectory: mocks.anchor,
}))
vi.mock("../agent-worker-context.js", () => ({ isAgentWorker: () => false }))
vi.mock("../pr-watch/settings.js", () => ({
	readPRWatchPreference: () => undefined,
	writePRWatchPreference: vi.fn(),
}))

function run(overrides?: Partial<FermentRun>): FermentRun {
	return {
		id: "run-1",
		objective: "Implement V3",
		trigger: "command",
		startedAt: "2026-12-09T10:00:00.000Z",
		startHead: "abc",
		switchedToAuto: true,
		...overrides,
	}
}
function entry(value: FermentRun, id: string): SessionEntry {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: value.startedAt,
		customType: FERMENT_RUN_ENTRY,
		data: value,
	} satisfies CustomEntry<FermentRun>
}
async function setup(ctx: ExtensionContext) {
	const harness = createExtensionApi()
	fermentV3Extension(harness.api)
	await harness.emit("session_start", {}, ctx)
	return harness
}
async function publish(
	harness: ReturnType<typeof createExtensionApi>,
	ctx: ExtensionContext,
	command = "git push -u origin feat/v3",
) {
	await harness.emit("tool_execution_start", { toolName: "bash", toolCallId: "tool-1", args: { command } }, ctx)
}

describe("Ferment V3 lifecycle wiring", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.findPullRequest.mockResolvedValue(undefined)
		mocks.watch.mockResolvedValue({ ok: true })
		mocks.watcher.mockReturnValue({ add: vi.fn() })
		mocks.anchor.mockImplementation((cwd: string) => Promise.resolve(cwd))
		setCurrentFermentRun("test-session", undefined)
	})

	it("registers only the command, dynamic prompt block and settled observer", async () => {
		const harness = await setup(createContext({ cwd: "/work/widgets" }))
		expect(harness.getRegisteredCommand("ferment").description).toBe("Build or fix with /ferment <objective>")
		expect(harness.getHandler("agent_settled")).toBeTypeOf("function")
	})

	it("resolves PR Watch availability at render time after later watcher registration", async () => {
		const sessionId = "late-watcher-session"
		mocks.watcher.mockReturnValue(undefined)
		const ctx = createContext({ sessionManager: { getSessionId: () => sessionId } })
		await setup(ctx)
		setCurrentFermentRun(sessionId, run())

		mocks.watcher.mockReturnValue({ add: vi.fn() })
		let text = renderSystemPromptBlocks(sessionId, { mode: "single" })
			.map((block) => block.content)
			.join("\n")
		expect(text).toContain("## /ferment run")
		expect(text).not.toContain("PR Watch isn't available")

		mocks.watcher.mockReturnValue(undefined)
		text = renderSystemPromptBlocks(sessionId, { mode: "single" })
			.map((block) => block.content)
			.join("\n")
		expect(text).toContain("PR Watch isn't available")
	})

	it("does no lookup at settle without a publish command", async () => {
		const ctx = createContext({ cwd: "/work/widgets" })
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(mocks.findPullRequest).not.toHaveBeenCalled()
		expect(isFermentRunActive("test-session")).toBe(true)
	})

	it("retains the publish observation across settles until a PR is found", async () => {
		const ctx = createContext({ cwd: "/work/widgets" })
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())
		await publish(harness, ctx)

		await harness.emit("agent_settled", { aborted: false }, ctx)
		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(mocks.findPullRequest).toHaveBeenCalledTimes(2)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(isFermentRunActive("test-session")).toBe(true)
	})

	it("checks after an aborted settle when a publish command ran", async () => {
		const ctx = createContext({ cwd: "/work/widgets" })
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())
		await publish(harness, ctx)

		await harness.emit("agent_settled", { aborted: true }, ctx)
		expect(mocks.findPullRequest).toHaveBeenCalledOnce()
	})

	it("ends a found run, watches it, and emits events in order", async () => {
		const ctx = createContext({ cwd: "/work/widgets" })
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())
		mocks.findPullRequest.mockResolvedValue({
			url: "https://github.com/acme/widgets/pull/42",
			cwd: "/work/widgets",
			provider: "github",
		})
		await publish(harness, ctx)

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(mocks.watch).toHaveBeenCalledExactlyOnceWith(
			{ url: "https://github.com/acme/widgets/pull/42", cwd: "/work/widgets", provider: "github" },
			expect.objectContaining({ ctx }),
		)
		const names = harness.emitEvent.mock.calls
			.map(([, event]) => (event as { name?: string }).name)
			.filter((name) => name?.startsWith("ferment_v3."))
		expect(names).toEqual(["ferment_v3.pr_opened", "ferment_v3.pr_watch_started", "ferment_v3.ended"])
		expect(harness.emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment_v3.pr_opened",
			attributes: { run_id: "run-1", provider: "github", reused_existing: true },
		})
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY).at(-1)).toMatchObject({
			outcome: "pr_opened",
			pullRequestUrl: "https://github.com/acme/widgets/pull/42",
		})
		expect(isFermentRunActive("test-session")).toBe(false)
	})

	it("marks a PR created during the run as new", async () => {
		const ctx = createContext({ cwd: "/work/widgets" })
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())
		mocks.findPullRequest.mockResolvedValue({
			url: "https://gitlab.com/acme/widgets/-/merge_requests/42",
			cwd: "/work/widgets",
			provider: "gitlab",
		})
		await publish(harness, ctx, "glab mr create --fill")

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(harness.emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment_v3.pr_opened",
			attributes: { run_id: "run-1", provider: "gitlab", reused_existing: false },
		})
	})

	it("uses the anchored worktree for the run's PR lookup", async () => {
		const ctx = createContext({ cwd: "/work/widgets" })
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())
		mocks.anchor.mockResolvedValue("/work/widgets-linked")
		await publish(harness, ctx, "cd /work/widgets-linked && git push origin feat/v3")

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(mocks.anchor).toHaveBeenCalledWith(
			"/work/widgets",
			"/work/widgets-linked",
			expect.any(AbortSignal),
			expect.any(Number),
		)
		expect(mocks.findPullRequest).toHaveBeenCalledWith(run(), "/work/widgets-linked", expect.any(AbortSignal))
	})

	it("warns once with the exact retry text when an available watcher rejects the grant", async () => {
		const ctx = createContext({ cwd: "/work/widgets" })
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())
		mocks.findPullRequest.mockResolvedValue({
			url: "https://github.com/acme/widgets/pull/42",
			cwd: "/work/widgets",
			provider: "github",
		})
		mocks.watch.mockResolvedValue({ ok: false, reason: "Trust the checkout first" })
		await publish(harness, ctx)

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
			"PR Watch couldn't start for https://github.com/acme/widgets/pull/42: Trust the checkout first. Run /pr-watch to retry.",
			"warning",
		)
		expect(isFermentRunActive("test-session")).toBe(false)
	})

	it("stays silent when no watcher is available", async () => {
		const ctx = createContext({ cwd: "/work/widgets" })
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())
		mocks.watcher.mockReturnValue(undefined)
		mocks.findPullRequest.mockResolvedValue({
			url: "https://github.com/acme/widgets/pull/42",
			cwd: "/work/widgets",
			provider: "github",
		})
		mocks.watch.mockResolvedValue({ ok: false, reason: "PR Watch isn't available in this client" })
		await publish(harness, ctx)

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("does not adopt a lookup that finishes after the run was replaced", async () => {
		let finish!: (value: unknown) => void
		mocks.findPullRequest.mockReturnValue(
			new Promise((resolve) => {
				finish = resolve
			}),
		)
		const ctx = createContext({ cwd: "/work/widgets" })
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())
		await publish(harness, ctx)

		const settling = harness.emit("agent_settled", { aborted: false }, ctx)
		setCurrentFermentRun("test-session", run({ id: "run-2", objective: "Replacement" }))
		finish({ url: "https://github.com/acme/widgets/pull/42", cwd: "/work/widgets", provider: "github" })
		await settling

		expect(mocks.watch).not.toHaveBeenCalled()
		expect(currentFermentRun("test-session")?.id).toBe("run-2")
		expect(harness.getAppendedEntries(FERMENT_RUN_ENTRY)).toEqual([])
	})

	it("emits session_ended on normal quit without finalizing the persisted entry", async () => {
		const ctx = createContext()
		const harness = await setup(ctx)
		const active = run()
		harness.api.appendEntry(FERMENT_RUN_ENTRY, active)
		setCurrentFermentRun("test-session", active)
		ctx.sessionManager.getBranch = () => [entry(active, "one")]

		await harness.emit("session_shutdown", { reason: "quit" }, ctx)
		expect(harness.emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment_v3.ended",
			attributes: expect.objectContaining({ outcome: "session_ended", run_id: "run-1" }),
		})
		expect(isFermentRunActive("test-session")).toBe(false)
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)).toEqual([active])

		await harness.emit("session_start", {}, ctx)
		expect(isFermentRunActive("test-session")).toBe(true)
	})

	it("clears only in-memory state on reload and restores the active run", async () => {
		const ctx = createContext()
		const harness = await setup(ctx)
		const active = run()
		harness.api.appendEntry(FERMENT_RUN_ENTRY, active)
		setCurrentFermentRun("test-session", active)
		ctx.sessionManager.getBranch = () => [entry(active, "one")]

		await harness.emit("session_shutdown", { reason: "reload" }, ctx)
		expect(isFermentRunActive("test-session")).toBe(false)
		expect(harness.emitEvent).not.toHaveBeenCalled()
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)).toEqual([active])

		await harness.emit("session_start", { reason: "reload" }, ctx)
		expect(isFermentRunActive("test-session")).toBe(true)
	})

	it("replays active and ended run entries without sending a message", async () => {
		const active = run()
		const ctx = createContext({ sessionManager: { getBranch: () => [entry(active, "one")] } })
		const harness = await setup(ctx)
		expect(isFermentRunActive("test-session")).toBe(true)

		const ended = run({ outcome: "stopped" })
		ctx.sessionManager.getBranch = () => [entry(active, "one"), entry(ended, "two")]
		await harness.emit("session_tree", {}, ctx)
		expect(isFermentRunActive("test-session")).toBe(false)
		expect(harness.sendUserMessage).not.toHaveBeenCalled()
		expect(harness.sendMessage).not.toHaveBeenCalled()
	})
})

describe("Ferment V3 review hardening", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.findPullRequest.mockResolvedValue(undefined)
		mocks.watch.mockResolvedValue({ ok: true })
		mocks.watcher.mockReturnValue({ add: vi.fn() })
		mocks.anchor.mockImplementation((cwd: string) => Promise.resolve(cwd))
		setCurrentFermentRun("test-session", undefined)
	})

	it("ignores a preceding turn's publish before a queued objective starts", async () => {
		const ctx = createCommandContext({ cwd: "/work/widgets", isIdle: vi.fn(() => false) })
		const harness = await setup(ctx)
		mocks.findPullRequest.mockResolvedValue({
			url: "https://github.com/acme/widgets/pull/40",
			cwd: "/work/widgets",
			provider: "github",
		})

		await harness.getRegisteredCommand("ferment").handler("new queued objective", ctx)
		await publish(harness, ctx, "git -C /work/widgets push origin previous-run")
		await harness.emit("agent_settled", { aborted: false }, ctx)

		expect(mocks.findPullRequest).not.toHaveBeenCalled()
		expect(mocks.watch).not.toHaveBeenCalled()
		expect(currentFermentRun("test-session")).toBeUndefined()

		await harness.emit("message_start", { message: { role: "user", content: "new queued objective" } }, ctx)
		expect(currentFermentRun("test-session")?.startHead).toBeNull()
		expect(harness.emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment_v3.started",
			attributes: expect.objectContaining({ trigger: "command" }),
		})
		expect(mocks.findPullRequest).not.toHaveBeenCalled()
		expect(mocks.watch).not.toHaveBeenCalled()
	})

	it("keeps looking after a slow publish until the PR appears at the next settle", async () => {
		const ctx = createContext({ cwd: "/work/widgets" })
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())
		mocks.findPullRequest.mockResolvedValueOnce(undefined).mockResolvedValueOnce({
			url: "https://github.com/acme/widgets/pull/42",
			cwd: "/work/widgets",
			provider: "github",
		})
		await publish(harness, ctx, "git --no-pager -C /work/widgets push origin feature")

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(isFermentRunActive("test-session")).toBe(true)
		expect(mocks.watch).not.toHaveBeenCalled()
		await harness.emit("agent_settled", { aborted: false }, ctx)

		expect(mocks.findPullRequest).toHaveBeenCalledTimes(2)
		expect(mocks.watch).toHaveBeenCalledOnce()
	})

	it("uses the publish-time directory even after cleanup changes the observed directory", async () => {
		const ctx = createContext({ cwd: "/work/widgets" })
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())
		mocks.anchor.mockImplementation((cwd: string, observed: string | undefined) => Promise.resolve(observed ?? cwd))
		await publish(harness, ctx, "cd /work/widgets-linked && git push origin feature")
		await publish(harness, ctx, "cd /work/cleanup")

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(mocks.anchor).toHaveBeenCalledWith(
			"/work/widgets",
			"/work/widgets-linked",
			expect.any(AbortSignal),
			expect.any(Number),
		)
		expect(mocks.findPullRequest).toHaveBeenCalledWith(run(), "/work/widgets-linked", expect.any(AbortSignal))
	})

	it("logs an anchor failure only at debug level and retains the active run", async () => {
		const debug = vi.spyOn(console, "debug").mockImplementation(() => {})
		const ctx = createContext({ cwd: "/work/widgets" })
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())
		mocks.anchor.mockRejectedValue(new Error("worktree listing failed"))
		await publish(harness, ctx)

		await harness.emit("agent_settled", { aborted: false }, ctx)
		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(debug).toHaveBeenCalledWith("ferment-v3: checkout anchor failed", expect.any(Error))
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(isFermentRunActive("test-session")).toBe(true)
		expect(mocks.anchor).toHaveBeenCalledTimes(2)
	})

	it("aborts an awaited lookup when the run is replaced", async () => {
		let aborted = false
		mocks.findPullRequest.mockImplementation(
			(_run, _cwd, signal: AbortSignal) =>
				new Promise<undefined>((resolve) => {
					signal.addEventListener("abort", () => {
						aborted = true
						resolve(undefined)
					})
				}),
		)
		const ctx = createCommandContext({
			cwd: "/work/widgets",
			isIdle: vi.fn(() => true),
			ui: { confirm: vi.fn(async () => true) },
		})
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())
		await publish(harness, ctx)

		const settling = harness.emit("agent_settled", { aborted: false }, ctx)
		await vi.waitFor(() => expect(mocks.findPullRequest).toHaveBeenCalledOnce())
		await harness.getRegisteredCommand("ferment").handler("replacement objective", ctx)
		await settling

		expect(aborted).toBe(true)
		expect(mocks.watch).not.toHaveBeenCalled()
		expect(currentFermentRun("test-session")?.objective).toBe("replacement objective")
	})

	it("aborts an awaited lookup on session shutdown", async () => {
		let aborted = false
		mocks.findPullRequest.mockImplementation(
			(_run, _cwd, signal: AbortSignal) =>
				new Promise<undefined>((resolve) => {
					signal.addEventListener("abort", () => {
						aborted = true
						resolve(undefined)
					})
				}),
		)
		const ctx = createContext({ cwd: "/work/widgets" })
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())
		await publish(harness, ctx)

		const settling = harness.emit("agent_settled", { aborted: false }, ctx)
		await vi.waitFor(() => expect(mocks.findPullRequest).toHaveBeenCalledOnce())
		await harness.emit("session_shutdown", { reason: "quit" }, ctx)
		await settling

		expect(aborted).toBe(true)
		expect(mocks.watch).not.toHaveBeenCalled()
		expect(isFermentRunActive("test-session")).toBe(false)
	})

	it("does not offer the V3-watched URL again when PR Watch settles after V3", async () => {
		const watched = new Set<string>()
		const watcher = {
			has: vi.fn((url: string) => watched.has(url)),
			add: vi.fn(),
		}
		mocks.watcher.mockReturnValue(watcher)
		mocks.watch.mockImplementation(async (pr: { url: string }) => {
			watched.add(pr.url)
			return { ok: true }
		})
		mocks.findPullRequest.mockResolvedValue({
			url: "https://github.com/acme/widgets/pull/42",
			cwd: "/work/widgets",
			provider: "github",
		})
		const ctx = createContext({ cwd: "/work/widgets" })
		const harness = await setup(ctx)
		setCurrentFermentRun("test-session", run())
		const offer = followCheckoutPR(harness.api, ctx, watcher as unknown as PRWatcher, false)
		harness.api.on("agent_settled", () => offer.show())
		await publish(harness, ctx)

		await harness.emit("agent_settled", { aborted: false }, ctx)

		expect(watched.has("https://github.com/acme/widgets/pull/42")).toBe(true)
		expect(watcher.add).not.toHaveBeenCalled()
		expect(ctx.ui.confirm).not.toHaveBeenCalled()
		offer.dispose()
	})
})
