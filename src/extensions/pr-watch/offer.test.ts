import { LookupError } from "@getkimchi/kimchi-bridge/reconcile"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { BRANCH_PR_OBSERVED_EVENT, WORK_PR_OBSERVED_EVENT } from "../pull-request-status/events.js"
import { followCheckoutPR } from "./offer.js"
import { authoredBySignedInUser } from "./providers.js"
import { readPRWatchPreference, writePRWatchPreference } from "./settings.js"
import type { PRWatchState } from "./types.js"
import type { PRWatcher } from "./watcher.js"

vi.mock("./settings.js", () => ({ readPRWatchPreference: vi.fn(), writePRWatchPreference: vi.fn() }))
vi.mock("./providers.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./providers.js")>()),
	authoredBySignedInUser: vi.fn(),
}))

const url = "https://github.com/example/repo/pull/7"
const pr = { url, number: 7, state: "open", provider: "github", author: "me" }

function fakeWatcher() {
	const watched = new Set<string>()
	const watcher = {
		revision: 0,
		has: (target: string) => watched.has(target),
		add: vi.fn(async (requests: { url: string }[], grant: { autoFix: boolean }): Promise<PRWatchState> => {
			for (const request of requests) watched.add(request.url)
			return {
				targets: requests.map((request) => ({ ...request, enabled: true, autoFix: grant.autoFix })),
				message: null,
			} as PRWatchState
		}),
	}
	return watcher
}

describe("following the checkout's PR", () => {
	const offers: ReturnType<typeof followCheckoutPR>[] = []
	beforeEach(() => {
		vi.mocked(authoredBySignedInUser)
			.mockReset()
			.mockImplementation(async (_url, author) => author === "me")
		vi.mocked(readPRWatchPreference).mockReset()
		vi.mocked(writePRWatchPreference)
			.mockReset()
			.mockImplementation((enabled) => vi.mocked(readPRWatchPreference).mockReturnValue(enabled))
	})
	afterEach(() => {
		for (const offer of offers.splice(0)) offer.dispose()
	})
	function setup({ readOnly = false, sessionId = "test-session" } = {}) {
		const extension = createExtensionApi()
		const ctx = createContext({
			cwd: "/work/repo",
			isIdle: vi.fn(() => true),
			sessionManager: { getSessionId: () => sessionId },
		})
		const watcher = fakeWatcher()
		const offer = followCheckoutPR(extension.api, ctx, watcher as unknown as PRWatcher, readOnly)
		offers.push(offer)
		const detect = (pullRequest: unknown = pr, overrides = {}) =>
			extension.api.events.emit(BRANCH_PR_OBSERVED_EVENT, { sessionId, cwd: ctx.cwd, pullRequest, ...overrides })
		/** A commit this session made in another checkout, as PR discovery reports it. */
		const commit = (pullRequests: unknown[] = [pr], overrides = {}) =>
			extension.api.events.emit(WORK_PR_OBSERVED_EVENT, {
				sessionId,
				worktree: "/work/other",
				recordedAt: new Date().toISOString(),
				pullRequests,
				...overrides,
			})
		return { ctx, watcher, offer, detect, commit }
	}

	it("asks once when an open PR appears and remembers a decline", async () => {
		const { ctx, watcher, detect } = setup()
		vi.mocked(ctx.ui.confirm).mockResolvedValue(false)
		detect(null)
		detect({ ...pr, state: "closed" })
		expect(ctx.ui.confirm).not.toHaveBeenCalled()
		detect()
		await vi.waitFor(() => expect(writePRWatchPreference).toHaveBeenCalledWith(false))
		detect()
		expect(ctx.ui.confirm).toHaveBeenCalledOnce()
		expect(watcher.add).not.toHaveBeenCalled()
	})

	it("starts CI fixes in this checkout when accepted", async () => {
		const { ctx, watcher, detect } = setup()
		vi.mocked(ctx.ui.confirm).mockResolvedValue(true)
		detect()
		await vi.waitFor(() =>
			expect(watcher.add).toHaveBeenCalledWith([{ url, cwd: "/work/repo" }], {
				autoFix: true,
				mode: "ci",
				instructions: "",
				origin: "automatic",
			}),
		)
		expect(writePRWatchPreference).toHaveBeenCalledWith(true)
		await vi.waitFor(() =>
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Watching PR #7 with auto-fix"), "info"),
		)
	})

	it.each([
		{ readOnly: false, preference: true, autoFix: true },
		{ readOnly: true, preference: true, autoFix: false },
		{ readOnly: true, preference: undefined, autoFix: false },
		{ readOnly: false, preference: false, autoFix: undefined },
	])("follows the saved choice without asking: %j", async ({ readOnly, preference, autoFix }) => {
		vi.mocked(readPRWatchPreference).mockReturnValue(preference)
		const { ctx, watcher, detect } = setup({ readOnly })
		detect()
		await vi.waitFor(() => {
			expect(ctx.ui.confirm).not.toHaveBeenCalled()
			if (autoFix === undefined) expect(watcher.add).not.toHaveBeenCalled()
			else expect(watcher.add).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ autoFix }))
		})
	})

	it("never restarts a PR this session already watched or stopped", () => {
		vi.mocked(readPRWatchPreference).mockReturnValue(true)
		const { watcher, detect } = setup()
		watcher.has = () => true
		detect()
		expect(watcher.add).not.toHaveBeenCalled()
	})

	it("ignores other sessions and other checkouts", () => {
		const { ctx, detect } = setup()
		detect(pr, { sessionId: "other" })
		detect(pr, { cwd: "/work/other" })
		expect(ctx.ui.confirm).not.toHaveBeenCalled()
	})

	it("asks about the open PR of this session's commit in another checkout and watches it there", async () => {
		const { ctx, watcher, commit } = setup()
		vi.mocked(ctx.ui.confirm).mockResolvedValue(true)
		commit([{ ...pr, state: "merged" }])
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(ctx.ui.confirm).not.toHaveBeenCalled()
		commit()
		await vi.waitFor(() =>
			expect(watcher.add).toHaveBeenCalledWith([{ url, cwd: "/work/other" }], {
				autoFix: true,
				mode: "ci",
				instructions: "",
				origin: "automatic",
			}),
		)
		commit()
		expect(ctx.ui.confirm).toHaveBeenCalledOnce()
	})

	it("ignores other sessions' commits and commits recorded before this session started", () => {
		const { ctx, commit } = setup()
		commit([pr], { sessionId: "other" })
		commit([pr], { recordedAt: new Date(Date.now() - 60_000).toISOString() })
		commit([pr], { recordedAt: undefined })
		expect(ctx.ui.confirm).not.toHaveBeenCalled()
	})

	it("applies a saved yes to another checkout only when the session is free for its trust question", async () => {
		vi.mocked(readPRWatchPreference).mockReturnValue(true)
		const { ctx, watcher, offer, commit } = setup()
		vi.mocked(ctx.isIdle).mockReturnValue(false)
		commit()
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(watcher.add).not.toHaveBeenCalled()
		vi.mocked(ctx.isIdle).mockReturnValue(true)
		offer.show()
		await vi.waitFor(() =>
			expect(watcher.add).toHaveBeenCalledWith(
				[{ url, cwd: "/work/other" }],
				expect.objectContaining({ autoFix: true }),
			),
		)
	})

	it("asks only when idle with an empty editor and no queued input", async () => {
		const { ctx, offer, detect } = setup()
		vi.mocked(ctx.ui.confirm).mockResolvedValue(false)
		vi.mocked(ctx.isIdle).mockReturnValue(false)
		detect()
		vi.mocked(ctx.isIdle).mockReturnValue(true)
		vi.mocked(ctx.ui.getEditorText).mockReturnValue("draft")
		offer.show()
		vi.mocked(ctx.ui.getEditorText).mockReturnValue("")
		vi.mocked(ctx.hasPendingMessages).mockReturnValue(true)
		offer.show()
		expect(ctx.ui.confirm).not.toHaveBeenCalled()
		vi.mocked(ctx.hasPendingMessages).mockReturnValue(false)
		offer.show()
		await vi.waitFor(() => expect(ctx.ui.confirm).toHaveBeenCalledOnce())
	})

	it.each([
		["a checkout change", (_watcher: ReturnType<typeof fakeWatcher>, detect: (pr?: unknown) => void) => detect(null)],
		["an explicit user change", (watcher: ReturnType<typeof fakeWatcher>) => watcher.revision++],
	])("ignores a late answer after %s", async (_case, change) => {
		const { ctx, watcher, detect } = setup()
		let answer!: (accepted: boolean) => void
		vi.mocked(ctx.ui.confirm).mockReturnValue(new Promise((resolve) => (answer = resolve)))
		detect()
		await vi.waitFor(() => expect(ctx.ui.confirm).toHaveBeenCalledOnce())
		change(watcher, detect)
		answer(true)
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(writePRWatchPreference).not.toHaveBeenCalled()
		expect(watcher.add).not.toHaveBeenCalled()
	})

	it("shares one question between sessions and keeps a choice saved elsewhere", async () => {
		const first = setup({ sessionId: "one" })
		const second = setup({ sessionId: "two" })
		let answer!: (accepted: boolean) => void
		vi.mocked(first.ctx.ui.confirm).mockReturnValue(new Promise((resolve) => (answer = resolve)))
		first.detect()
		second.detect()
		await vi.waitFor(() => expect(first.ctx.ui.confirm).toHaveBeenCalledOnce())
		vi.mocked(readPRWatchPreference).mockReturnValue(false)
		answer(true)
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(second.ctx.ui.confirm).not.toHaveBeenCalled()
		expect(writePRWatchPreference).not.toHaveBeenCalled()
		expect(first.watcher.add).not.toHaveBeenCalled()
		expect(second.watcher.add).not.toHaveBeenCalled()
	})

	it("reports why automatic watching could not start", async () => {
		vi.mocked(readPRWatchPreference).mockReturnValue(true)
		const { ctx, watcher, detect } = setup()
		watcher.add.mockResolvedValue({ targets: [], message: `${url}: Trust this project before enabling auto-fix.` })
		detect()
		await vi.waitFor(() =>
			expect(ctx.ui.notify).toHaveBeenCalledWith(`${url}: Trust this project before enabling auto-fix.`, "error"),
		)
	})

	it("reports a failed save and starts nothing", async () => {
		const { ctx, watcher, detect } = setup()
		vi.mocked(ctx.ui.confirm).mockResolvedValue(true)
		vi.mocked(writePRWatchPreference).mockImplementation(() => {
			throw new Error("pr-watch.json is corrupt")
		})
		detect()
		await vi.waitFor(() => expect(ctx.ui.notify).toHaveBeenCalledWith("pr-watch.json is corrupt", "error"))
		expect(watcher.add).not.toHaveBeenCalled()
	})

	it("does not ask about or watch a PR authored by someone else", async () => {
		const { ctx, watcher, detect } = setup()
		vi.mocked(ctx.ui.confirm).mockResolvedValue(true)
		detect({ ...pr, author: "someone-else" })
		await vi.waitFor(() =>
			expect(authoredBySignedInUser).toHaveBeenCalledWith(url, "someone-else", expect.any(AbortSignal)),
		)
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(ctx.ui.confirm).not.toHaveBeenCalled()
		expect(watcher.add).not.toHaveBeenCalled()
		detect({ ...pr, author: "someone-else" })
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(authoredBySignedInUser).toHaveBeenCalledOnce()
	})

	it("does not auto-fix a saved yes for a PR authored by someone else", async () => {
		vi.mocked(readPRWatchPreference).mockReturnValue(true)
		const { ctx, watcher, detect } = setup()
		detect({ ...pr, author: "someone-else" })
		await vi.waitFor(() =>
			expect(authoredBySignedInUser).toHaveBeenCalledWith(url, "someone-else", expect.any(AbortSignal)),
		)
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(watcher.add).not.toHaveBeenCalled()
		expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("auto-fix"), "info")
	})

	it("ignores a PR without an author", async () => {
		const { ctx, watcher, detect } = setup()
		detect({ ...pr, author: undefined })
		await vi.waitFor(() => expect(authoredBySignedInUser).toHaveBeenCalledWith(url, undefined, expect.any(AbortSignal)))
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(ctx.ui.confirm).not.toHaveBeenCalled()
		expect(watcher.add).not.toHaveBeenCalled()
	})

	it("retries a retryable authorship failure after a delay without another event", async () => {
		vi.useFakeTimers()
		try {
			vi.mocked(readPRWatchPreference).mockReturnValue(true)
			vi.mocked(authoredBySignedInUser)
				.mockRejectedValueOnce(new LookupError("GitHub lookup timed out. Kimchi will retry.", "retry"))
				.mockResolvedValueOnce(true)
			const { ctx, watcher, detect } = setup()
			detect()
			await vi.advanceTimersByTimeAsync(0)
			expect(authoredBySignedInUser).toHaveBeenCalledTimes(1)
			expect(ctx.ui.notify).not.toHaveBeenCalled()
			expect(watcher.add).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(30_000)
			await vi.advanceTimersByTimeAsync(0)
			expect(authoredBySignedInUser).toHaveBeenCalledTimes(2)
			expect(watcher.add).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ autoFix: true, origin: "automatic" }),
			)
		} finally {
			vi.useRealTimers()
		}
	})

	it("stops retrying a retryable authorship failure once the backoff budget is exhausted", async () => {
		vi.useFakeTimers()
		try {
			vi.mocked(readPRWatchPreference).mockReturnValue(true)
			vi.mocked(authoredBySignedInUser).mockRejectedValue(
				new LookupError("GitHub lookup timed out. Kimchi will retry.", "retry"),
			)
			const { watcher, detect } = setup()
			detect()
			await vi.advanceTimersByTimeAsync(0)
			expect(authoredBySignedInUser).toHaveBeenCalledTimes(1)
			await vi.advanceTimersByTimeAsync(30_000)
			await vi.advanceTimersByTimeAsync(0)
			expect(authoredBySignedInUser).toHaveBeenCalledTimes(2)
			await vi.advanceTimersByTimeAsync(60_000)
			await vi.advanceTimersByTimeAsync(0)
			expect(authoredBySignedInUser).toHaveBeenCalledTimes(3)
			await vi.advanceTimersByTimeAsync(120_000)
			await vi.advanceTimersByTimeAsync(0)
			expect(authoredBySignedInUser).toHaveBeenCalledTimes(4)
			await vi.advanceTimersByTimeAsync(600_000)
			expect(authoredBySignedInUser).toHaveBeenCalledTimes(4)
			expect(watcher.add).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	it("still watches someone else's PR read-only with --pr-watch", async () => {
		const { watcher, detect } = setup({ readOnly: true })
		detect({ ...pr, author: "someone-else" })
		await vi.waitFor(() =>
			expect(watcher.add).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ autoFix: false })),
		)
		expect(authoredBySignedInUser).not.toHaveBeenCalled()
	})

	it("reports an authorship check failure and starts nothing", async () => {
		const { ctx, watcher, detect } = setup()
		vi.mocked(authoredBySignedInUser).mockRejectedValue(new Error("GitHub authentication failed"))
		detect()
		await vi.waitFor(() => expect(ctx.ui.notify).toHaveBeenCalledWith("GitHub authentication failed", "error"))
		expect(ctx.ui.confirm).not.toHaveBeenCalled()
		expect(watcher.add).not.toHaveBeenCalled()
	})
})
