import type { AgentBeforeSettleEvent, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { LookupError } from "@getkimchi/kimchi-bridge/reconcile"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { createAssistantEntry } from "../__mocks__/session-entries.js"
import fermentV3Extension from "./index.js"
import { FERMENT_RUN_ENTRY, type FermentRun, setCurrentFermentRun } from "./state.js"

const mocks = vi.hoisted(() => ({
	readPublishState: vi.fn(),
	findPullRequest: vi.fn(),
	watch: vi.fn(),
	watcher: vi.fn(),
	branch: vi.fn(),
	verify: vi.fn(),
}))

vi.mock("./completion.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./completion.js")>()),
	readPublishState: mocks.readPublishState,
}))
vi.mock("./pull-request.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./pull-request.js")>()),
	findFermentPullRequest: mocks.findPullRequest,
	verifyFermentRunPullRequest: mocks.verify,
	watchFermentPR: mocks.watch,
}))
vi.mock("../pr-watch/index.js", () => ({ getPRWatcher: mocks.watcher }))
vi.mock("../pull-request-status/branch-status.js", () => ({ currentBranch: mocks.branch }))
vi.mock("../agent-worker-context.js", () => ({ isAgentWorker: () => false }))

function run(overrides?: Partial<FermentRun>): FermentRun {
	return {
		id: "run-1",
		objective: "Implement V3",
		trigger: "command",
		startedAt: "2026-12-09T10:00:00.000Z",
		baseline: { head: "abc", branch: "feat/ferment-v3", root: "/repo" },
		phase: "working",
		switchedToAuto: true,
		...overrides,
	}
}

function settleEvent(text = "Implemented the requested change."): AgentBeforeSettleEvent {
	return {
		type: "agent_before_settle",
		entries: [],
		continue: false,
		outcome: "completed",
		context: { contextMessages: [createAssistantEntry([{ type: "text", text }]).message] },
	} as unknown as AgentBeforeSettleEvent
}

function openPullRequest(url = "https://github.com/acme/widgets/pull/42", headSha = "def456", number = 42) {
	return {
		provider: "github" as const,
		url,
		number,
		state: "open" as const,
		repository: "acme/widgets",
		host: "github.com",
		headSha,
		mergeCommitSha: null,
		mergedAt: null,
		closedAt: null,
		checkedAt: "2026-12-09T10:10:00.000Z",
	}
}

function foundPullRequest(overrides?: {
	cwd?: string
	branch?: string
	pullRequest?: ReturnType<typeof openPullRequest>
}) {
	const pullRequest = overrides?.pullRequest ?? openPullRequest()
	return {
		url: pullRequest.url,
		cwd: overrides?.cwd ?? "/work/widgets",
		branch: overrides?.branch ?? "feat/ferment-v3",
		pullRequest,
	}
}

function setup(ctx: ExtensionContext) {
	if (ctx.cwd === "/tmp") ctx.cwd = "/work/widgets"
	const harness = createExtensionApi()
	fermentV3Extension(harness.api)
	return harness
}

describe("Ferment V3 lifecycle wiring", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.readPublishState.mockResolvedValue({ kind: "publish" })
		mocks.findPullRequest.mockResolvedValue(undefined)
		mocks.watch.mockResolvedValue({ ok: true })
		mocks.watcher.mockReturnValue({ add: vi.fn() })
		mocks.branch.mockResolvedValue("feat/ferment-v3")
		mocks.verify.mockResolvedValue(true)
		setCurrentFermentRun("test-session", undefined)
	})

	it("registers a dynamic prompt block and the regular /ferment command", () => {
		const ctx = createContext()
		const harness = setup(ctx)

		expect(harness.getRegisteredCommand("ferment").description).toBe("Build or fix with /ferment <objective>")
		expect(harness.getHandler("agent_before_settle")).toBeTypeOf("function")
		expect(harness.getHandler("agent_settled")).toBeTypeOf("function")
	})

	it("requests one hidden PR continuation and persists opening_pr", async () => {
		const ctx = createContext()
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run())

		const [result] = await harness.emit("agent_before_settle", settleEvent(), ctx)
		expect(result).toMatchObject({ continue: true })
		const entries = (result as { entries: Array<Record<string, unknown>> }).entries
		expect(entries).toHaveLength(2)
		expect(entries[0]).toMatchObject({ type: "custom", customType: FERMENT_RUN_ENTRY, data: { phase: "opening_pr" } })
		expect(entries[1]).toMatchObject({ type: "custom_message", display: false })
		expect(entries[1].content).toContain("Use the `open-pr` skill now")
	})

	it("ends no-change runs and only notices at settlement", async () => {
		mocks.readPublishState.mockResolvedValue({ kind: "nothing" })
		const ctx = createContext()
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run())

		const [result] = await harness.emit("agent_before_settle", settleEvent(), ctx)
		expect(result).toMatchObject({ entries: [{ data: { outcome: "no_changes", phase: "ended" } }] })
		expect(ctx.ui.notify).not.toHaveBeenCalled()

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(ctx.ui.notify).toHaveBeenCalledWith("Finished without changes; no PR opened", "info")
		expect(harness.emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment.run.ended",
			attributes: expect.objectContaining({ outcome: "no_changes", run_id: "run-1" }),
		})
	})

	it("allows one subsequent settle to retry the awaiting-user heuristic", async () => {
		const ctx = createContext()
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run())
		const question = settleEvent("Implemented it. Does this look right?")

		expect(await harness.emit("agent_before_settle", question, ctx)).toEqual([undefined])
		const [retry] = await harness.emit("agent_before_settle", question, ctx)
		expect(retry).toMatchObject({ continue: true })
	})

	it("does not complete work or consume retries for custom repair turns", async () => {
		const ctx = createContext()
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run())
		expect(await harness.emit("agent_before_settle", settleEvent("Should I use option A?"), ctx)).toEqual([undefined])

		await harness.emit(
			"message_start",
			{
				message: { role: "custom", customType: "pr_autofix", content: "Repair CI" },
			},
			ctx,
		)
		expect(await harness.emit("agent_before_settle", settleEvent(), ctx)).toEqual([undefined])
		expect(await harness.emit("agent_before_settle", settleEvent(), ctx)).toEqual([undefined])
	})

	it("does not let a parked opening_pr adopt an unrelated later checkout", async () => {
		let last = createAssistantEntry([{ type: "text", text: "Should I proceed?" }])
		const ctx = createContext({ sessionManager: { getBranch: () => [last] } })
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))
		mocks.findPullRequest.mockResolvedValue(
			foundPullRequest({
				cwd: "/work/unrelated",
				branch: "feat/other-work",
				pullRequest: openPullRequest("https://github.com/acme/widgets/pull/10", "def456", 10),
			}),
		)

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(mocks.watch).not.toHaveBeenCalled()
		last = createAssistantEntry([{ type: "text", text: "Proceeding as asked." }])
		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(mocks.watch).not.toHaveBeenCalled()
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY).at(-1)).toMatchObject({
			phase: "ended",
			outcome: "pr_failed",
		})
	})

	it("keeps opening_pr while the PR turn waits on the user, then opens the PR after the answer", async () => {
		let last = createAssistantEntry([
			{
				type: "text",
				text: "The branch is pushed. Please approve this evidence scenario so I can record it and finish opening the PR.",
			},
		])
		const ctx = createContext({ sessionManager: { getBranch: () => [last] } })
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)).toEqual([])
		expect(ctx.ui.notify).not.toHaveBeenCalled()

		await harness.emit("message_start", { message: { role: "user", content: "Approved." } }, ctx)
		last = createAssistantEntry([{ type: "text", text: "Do you want the `enhancement` label too?" }])
		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)).toEqual([])

		await harness.emit("message_start", { message: { role: "user", content: "Yes." } }, ctx)
		last = createAssistantEntry([{ type: "text", text: "Opened https://github.com/acme/widgets/pull/42" }])
		mocks.findPullRequest.mockResolvedValue({
			url: openPullRequest().url,
			cwd: "/work/widgets",
			branch: "feat/ferment-v3",
			pullRequest: openPullRequest(),
		})
		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(mocks.findPullRequest).toHaveBeenCalledTimes(3)
		expect(mocks.watch).toHaveBeenCalledOnce()
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY).at(-1)).toMatchObject({
			phase: "ended",
			outcome: "pr_opened",
		})
	})

	it("lets a PR-turn false positive through once, like the working phase", async () => {
		const last = createAssistantEntry([{ type: "text", text: "Committed. Is the branch pushed? It seems so." }])
		const ctx = createContext({ sessionManager: { getBranch: () => [last] } })
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)).toEqual([])

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY).at(-1)).toMatchObject({
			phase: "ended",
			outcome: "pr_failed",
		})
	})

	it("ends the PR phase when the final message only has a URL or a question mark inside code", async () => {
		const last = createAssistantEntry([
			{ type: "text", text: "Pushed to https://github.com/acme/widgets/tree/feat?x=1, checked with `git status?`." },
		])
		const ctx = createContext({ sessionManager: { getBranch: () => [last] } })
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY).at(-1)).toMatchObject({
			phase: "ended",
			outcome: "pr_failed",
		})
	})

	it("parks a real approval request again after the user's reply resets the escape", async () => {
		const approval = createAssistantEntry([
			{
				type: "text",
				text: "Please approve this evidence scenario so I can record it and finish opening the PR.",
			},
		])
		const ctx = createContext({ sessionManager: { getBranch: () => [approval] } })
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))

		await harness.emit("agent_settled", { aborted: false }, ctx)
		await harness.emit("message_start", { message: { role: "user", content: "Use the second scenario." } }, ctx)
		await harness.emit("agent_settled", { aborted: false }, ctx)

		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY)).toEqual([])
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})

	it("ends pr_failed when the PR turn ends without a PR and without asking", async () => {
		const last = createAssistantEntry([{ type: "text", text: "Committed the change locally.\nNothing else to do." }])
		const ctx = createContext({ sessionManager: { getBranch: () => [last] } })
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY).at(-1)).toMatchObject({
			phase: "ended",
			outcome: "pr_failed",
		})
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"Ferment couldn't open a PR: pushing failed: no remote branch has the commits on `feat/ferment-v3`. Open the PR yourself, then /pr-watch.",
			"error",
		)
	})

	it("uses the first observed PR, emits telemetry, and starts PR Watch for all repairs", async () => {
		const ctx = createContext()
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))
		mocks.findPullRequest.mockResolvedValue(foundPullRequest())

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(mocks.watch).toHaveBeenCalledExactlyOnceWith(
			{
				url: openPullRequest().url,
				cwd: "/work/widgets",
				branch: "feat/ferment-v3",
				pullRequest: openPullRequest(),
			},
			expect.objectContaining({ ctx }),
		)
		expect(harness.emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment.run.pr_opened",
			attributes: { run_id: "run-1", provider: "github", reused_existing: true },
		})
		expect(harness.emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment.run.pr_watch_started",
			attributes: { run_id: "run-1", ok: true },
		})
		expect(harness.emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment.run.ended",
			attributes: expect.objectContaining({ outcome: "pr_opened" }),
		})
	})

	it("starts PR Watch for an already-observed PR even when the PR turn was aborted", async () => {
		const ctx = createContext()
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))
		mocks.findPullRequest.mockResolvedValue(foundPullRequest())

		await harness.emit("agent_settled", { aborted: true }, ctx)
		expect(mocks.watch).toHaveBeenCalledOnce()
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY).at(-1)).toMatchObject({
			phase: "ended",
			outcome: "pr_opened",
		})
	})

	it("starts PR Watch for an open PR before checking a prose question", async () => {
		const question = createAssistantEntry([{ type: "text", text: "The PR is open. Shall I request another review?" }])
		const ctx = createContext({ sessionManager: { getBranch: () => [question] } })
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))
		mocks.findPullRequest.mockResolvedValue(foundPullRequest())

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(mocks.watch).toHaveBeenCalledOnce()
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY).at(-1)).toMatchObject({
			phase: "ended",
			outcome: "pr_opened",
		})
	})

	it("clears the awaiting-user retry when a real user turn arrives", async () => {
		const ctx = createContext()
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run())

		expect(await harness.emit("agent_before_settle", settleEvent("Should I use option A?"), ctx)).toEqual([undefined])
		await harness.emit("message_start", { message: { role: "user", content: "Which database should I use?" } }, ctx)
		expect(await harness.emit("agent_before_settle", settleEvent("Which database should I use?"), ctx)).toEqual([
			undefined,
		])
	})

	it("ends pr_failed instead of accepting a baseline PR through the no-publish fallback", async () => {
		const ctx = createContext()
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))
		mocks.verify.mockResolvedValue(false)
		mocks.findPullRequest.mockResolvedValue({
			url: "https://github.com/acme/widgets/pull/10",
			cwd: "/work/widgets",
			branch: "feat/ferment-v3",
			pullRequest: openPullRequest("https://github.com/acme/widgets/pull/10", "abc", 10),
		})

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(mocks.watch).not.toHaveBeenCalled()
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY).at(-1)).toMatchObject({
			phase: "ended",
			outcome: "pr_failed",
		})
	})

	it("preserves an intended existing PR after new work moves its head", async () => {
		const ctx = createContext()
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))
		mocks.findPullRequest.mockResolvedValue(foundPullRequest())

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(mocks.watch).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ url: "https://github.com/acme/widgets/pull/42" }),
			expect.objectContaining({ ctx }),
		)
		expect(harness.emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment.run.pr_opened",
			attributes: { run_id: "run-1", provider: "github", reused_existing: true },
		})
	})

	it("returns to working when an aborted PR turn finds no PR", async () => {
		const ctx = createContext()
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))

		await harness.emit("agent_settled", { aborted: true }, ctx)
		expect(mocks.watch).not.toHaveBeenCalled()
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY).at(-1)).toMatchObject({ phase: "working" })
	})

	it("looks up the tracked anchor after the PR turn and reports a missing PR", async () => {
		const ctx = createContext()
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(mocks.findPullRequest).toHaveBeenCalledExactlyOnceWith(ctx.cwd, undefined, expect.any(AbortSignal))
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Open the PR yourself, then /pr-watch"), "error")
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY).at(-1)).toMatchObject({
			phase: "ended",
			outcome: "pr_failed",
		})
	})

	it("names an unsupported remote without duplicating its punctuation", async () => {
		mocks.findPullRequest.mockRejectedValueOnce(
			new LookupError("This repository has no unambiguous GitHub or GitLab remote.", "unsupported"),
		)
		const ctx = createContext()
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))

		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"Ferment couldn't open a PR: unsupported remote: This repository has no unambiguous GitHub or GitLab remote. Open the PR yourself, then /pr-watch.",
			"error",
		)
	})

	it("emits session_ended and clears active state on shutdown", async () => {
		const { isFermentRunActive } = await import("./state.js")
		const ctx = createContext()
		const harness = setup(ctx)
		setCurrentFermentRun("test-session", run({ phase: "opening_pr" }))

		await harness.emit("session_shutdown", {}, ctx)
		expect(harness.emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment.run.ended",
			attributes: expect.objectContaining({ outcome: "session_ended", run_id: "run-1" }),
		})
		expect(isFermentRunActive("test-session")).toBe(false)
		expect(harness.getAppendedEntries<FermentRun>(FERMENT_RUN_ENTRY).at(-1)).toMatchObject({
			phase: "ended",
			outcome: "session_ended",
		})
	})

	it("restores state without injecting the hidden PR instruction on session_start", async () => {
		const ctx = createContext()
		const harness = setup(ctx)

		const [result] = await harness.emit("session_start", {}, ctx)
		expect(result).toBeUndefined()
		expect(harness.sendMessage).not.toHaveBeenCalled()
		expect(harness.sendUserMessage).not.toHaveBeenCalled()
	})
})

describe("Ferment V3 completion by repository state", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.branch.mockResolvedValue("feat/ferment-v3")
		setCurrentFermentRun("test-session", undefined)
	})

	async function settle(ctx: ExtensionContext, baseline: FermentRun["baseline"] = null, text?: string) {
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ baseline }))
		const [result] = await harness.emit("agent_before_settle", settleEvent(text), ctx)
		return { harness, result }
	}

	it("passes the run's baseline to the repository check and opens the PR turn on publish", async () => {
		mocks.readPublishState.mockResolvedValue({ kind: "publish" })
		const baseline = { head: "abc", branch: "main", root: "/repo" }
		const { result } = await settle(createContext(), baseline)

		expect(mocks.readPublishState).toHaveBeenCalledWith(expect.any(String), baseline, expect.anything())
		expect(result).toMatchObject({ continue: true })
		expect((result as { entries: Array<Record<string, unknown>> }).entries[0]).toMatchObject({
			data: { phase: "opening_pr" },
		})
	})

	it("opens the PR turn for a run with a null baseline too", async () => {
		mocks.readPublishState.mockResolvedValue({ kind: "publish" })
		const { result } = await settle(createContext(), null)

		expect(mocks.readPublishState).toHaveBeenCalledWith(expect.any(String), null, expect.anything())
		expect(result).toMatchObject({ continue: true })
	})

	it("ends as no_changes with the plain notice when there is nothing to publish", async () => {
		mocks.readPublishState.mockResolvedValue({ kind: "nothing" })
		const ctx = createContext()
		const { harness, result } = await settle(ctx)

		expect(result).toMatchObject({ entries: [{ data: { outcome: "no_changes", phase: "ended" } }] })
		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith("Finished without changes; no PR opened", "info")
		expect(harness.emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment.run.ended",
			attributes: expect.objectContaining({ outcome: "no_changes" }),
		})
	})

	it("keeps the run open while the agent still waits on the user", async () => {
		mocks.readPublishState.mockResolvedValue({ kind: "no_repository" })
		const ctx = createContext()
		const { result } = await settle(ctx, null, "Which directory should I use?")

		expect(result).toBeUndefined()
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})
})

describe("Ferment V3 completion without a usable repository or a finished check", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.branch.mockResolvedValue("feat/ferment-v3")
		setCurrentFermentRun("test-session", undefined)
	})

	it.each([
		["no_repository", "no_repository", "No git repository, so /ferment didn't open a PR."],
		["status_timeout", "no_changes", "/ferment couldn't check for uncommitted changes, so it didn't open a PR."],
		["unreadable", "no_changes", "/ferment couldn't read the git repository, so it didn't open a PR."],
	])("ends a %s run as %s with one notice at settlement", async (kind, outcome, notice) => {
		mocks.readPublishState.mockResolvedValue({ kind })
		const ctx = createContext()
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run({ baseline: null }))

		const [result] = await harness.emit("agent_before_settle", settleEvent(), ctx)
		expect(result).toMatchObject({ entries: [{ data: { outcome, phase: "ended" } }] })
		expect(result).not.toMatchObject({ continue: true })
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(notice, "info")
		expect(harness.emitEvent).toHaveBeenCalledWith("ferment-v3:telemetry", {
			name: "ferment.run.ended",
			attributes: expect.objectContaining({ outcome, run_id: "run-1" }),
		})
	})

	it("ends with the unreadable notice instead of hanging when the check throws", async () => {
		mocks.readPublishState.mockRejectedValue(new Error("The operation was aborted"))
		const ctx = createContext()
		const harness = setup(ctx)
		await harness.emit("session_start", {}, ctx)
		setCurrentFermentRun("test-session", run())

		const [result] = await harness.emit("agent_before_settle", settleEvent(), ctx)
		expect(result).toMatchObject({ entries: [{ data: { outcome: "no_changes", phase: "ended" } }] })
		await harness.emit("agent_settled", { aborted: false }, ctx)
		expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
			"/ferment couldn't read the git repository, so it didn't open a PR.",
			"info",
		)
	})
})
