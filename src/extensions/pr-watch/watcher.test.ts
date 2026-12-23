import type { WorkPullRequest } from "@getkimchi/kimchi-bridge/reconcile"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resolvePreMainProjectTrust } from "../../project-trust.js"
import { createContext, createToolContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { getPermissionMode } from "../permissions/mode-controller.js"
import { lookupBranchPullRequest } from "../pull-request-status/branch-status.js"
import {
	acquirePRLease,
	checkoutProblem,
	confirmCheckoutTrust,
	preparePRCheckout,
	syncManagedCheckout,
} from "./checkout.js"
import { readPRSnapshot, replyOnReviewThread, resolveReviewThread } from "./providers.js"
import { readPRWatchPreference, readPRWatchReplies } from "./settings.js"
import type { PRFeedback, PRSnapshot } from "./types.js"
import { PLAN_MODE_MESSAGE, PRWatcher, SETTLE_GRACE_MS } from "./watcher.js"

vi.mock("./providers.js", async (original) => ({
	...(await original()),
	readPRSnapshot: vi.fn(),
	replyOnReviewThread: vi.fn(async () => true),
	resolveReviewThread: vi.fn(async () => true),
}))
vi.mock("./checkout.js", () => ({
	checkoutProblem: vi.fn(),
	acquirePRLease: vi.fn(),
	preparePRCheckout: vi.fn(),
	confirmCheckoutTrust: vi.fn(),
	syncManagedCheckout: vi.fn(),
}))
vi.mock("./settings.js", () => ({ readPRWatchPreference: vi.fn(), readPRWatchReplies: vi.fn(() => true) }))
vi.mock("../permissions/mode-controller.js", () => ({ getPermissionMode: vi.fn() }))
vi.mock("../pull-request-status/branch-status.js", () => ({ lookupBranchPullRequest: vi.fn() }))
vi.mock("../../project-trust.js", () => ({ resolvePreMainProjectTrust: vi.fn() }))
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => {}) }))

const head = "a".repeat(40)
const URL7 = "https://github.com/owner/repo/pull/7"
const URL8 = "https://github.com/owner/repo/pull/8"
const HERE = "/work/repo"
const pr = (overrides: Partial<PRSnapshot> = {}): PRSnapshot => ({
	provider: "github",
	repository: "owner/repo",
	number: 7,
	title: "Parser fix",
	url: URL7,
	branch: "fix/parser",
	headSha: head,
	state: "open",
	checks: [{ id: "check:1", name: "Tests", state: "failed", url: null, summary: "Assertion failed" }],
	feedback: [],
	...overrides,
})
const review = (trusted: boolean, thread = "thread-1", comment = "comment-1", updated = "1"): PRFeedback => ({
	id: `review:${thread}:${comment}:${updated}`,
	author: "owner",
	body: "REVIEW_TEXT",
	path: null,
	line: null,
	url: URL7,
	trusted,
})

describe("PR watcher", () => {
	const watchers: PRWatcher[] = []
	const release = vi.fn(async () => {})
	beforeEach(() => {
		vi.resetAllMocks()
		vi.useFakeTimers({ toFake: ["Date"] })
		vi.mocked(readPRSnapshot).mockImplementation(async (url) => pr(url === URL8 ? { url, number: 8 } : {}))
		vi.mocked(checkoutProblem).mockResolvedValue(null)
		vi.mocked(acquirePRLease).mockResolvedValue(release)
		vi.mocked(resolvePreMainProjectTrust).mockReturnValue(true)
		vi.mocked(preparePRCheckout).mockImplementation(async (_ctx, url) => `/checkouts/${url.at(-1)}`)
	})
	afterEach(async () => {
		vi.useRealTimers()
		await Promise.all(watchers.splice(0).map((watcher) => watcher.dispose()))
	})
	function setup(entries: unknown[] = []) {
		const extension = createExtensionApi()
		const ctx = createContext({
			cwd: HERE,
			isIdle: vi.fn(() => true),
			isProjectTrusted: vi.fn(() => true),
			abort: vi.fn(),
			sessionManager: { getEntries: vi.fn(() => entries as never) },
		})
		const watcher = new PRWatcher(extension.api, ctx)
		watchers.push(watcher)
		const watchHere = (autoFix = true, mode?: "ci" | "reviews" | "all") =>
			watcher.add([{ url: URL7, cwd: HERE }], { autoFix, mode })
		return { watcher, ctx, extension, watchHere, repairs: () => extension.sendMessage.mock.calls.map(([m]) => m) }
	}

	it("watches without inference until fixes are granted, then repairs once", async () => {
		const { watcher, watchHere, repairs } = setup()
		expect((await watchHere(false)).targets[0]).toMatchObject({
			enabled: true,
			autoFix: false,
			pullRequest: { number: 7 },
		})
		expect(repairs()).toEqual([])
		await watchHere()
		expect(watcher.snapshot.targets[0].phase).toBe("fixing")
		expect(repairs()).toEqual([expect.objectContaining({ customType: "pr_autofix" })])
		expect(repairs()[0].content).toContain(`Work only in the checkout at "${HERE}"`)
		expect(syncManagedCheckout).toHaveBeenCalledWith(
			HERE,
			expect.objectContaining({ url: URL7 }),
			expect.any(AbortSignal),
		)
		const [synced] = vi.mocked(syncManagedCheckout).mock.invocationCallOrder
		expect(synced).toBeLessThan(vi.mocked(checkoutProblem).mock.invocationCallOrder[0])
		await watcher.refresh()
		expect(repairs()).toHaveLength(1)
	})

	it("prepares an existing checkout elsewhere without a tool call", async () => {
		const { watcher, ctx } = setup()
		const state = await watcher.add([{ url: URL8, cwd: "/work/other" }], { autoFix: true })
		expect(preparePRCheckout).toHaveBeenCalledWith(ctx, URL8, expect.any(AbortSignal), "/work/other", true)
		expect(state.targets).toEqual([
			expect.objectContaining({ url: URL8, cwd: "/checkouts/8", enabled: true, autoFix: true }),
		])
	})

	it("waits for an idle agent with no queued input", async () => {
		const { watcher, ctx, watchHere, repairs } = setup()
		vi.mocked(ctx.isIdle).mockReturnValue(false)
		await watchHere()
		vi.mocked(ctx.isIdle).mockReturnValue(true)
		vi.mocked(ctx.hasPendingMessages).mockReturnValue(true)
		await watcher.refresh()
		expect(repairs()).toEqual([])
		vi.mocked(ctx.hasPendingMessages).mockReturnValue(false)
		await watcher.settled(false)
		expect(repairs()).toHaveLength(1)
	})

	it("fixes CI only by default and keeps review text out of the repair", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ checks: [], feedback: [review(true)] }))
		const { watcher, watchHere, repairs } = setup()
		await watchHere()
		expect(repairs()).toEqual([])
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ feedback: [review(true)] }))
		await watcher.refresh()
		expect(repairs()[0].content).toContain("CI failures only")
		expect(repairs()[0].content).not.toContain("REVIEW_TEXT")
	})

	it("fixes only trusted review feedback in reviews mode", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ feedback: [review(false)] }))
		const { watcher, watchHere, repairs } = setup()
		await watchHere(true, "reviews")
		expect(watcher.snapshot.targets[0].pullRequest?.feedback).toHaveLength(1)
		expect(repairs()).toEqual([])
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ feedback: [review(true)] }))
		await watcher.refresh()
		expect(repairs()[0].content).toContain("<review-feedback>\nREVIEW_TEXT\n</review-feedback>")
		expect(repairs()[0].content).not.toContain("Assertion failed")
	})

	it("refuses fixes in an untrusted checkout and waits on a dirty one", async () => {
		const { watcher, ctx, watchHere, repairs } = setup()
		vi.mocked(ctx.isProjectTrusted).mockReturnValue(false)
		expect((await watchHere()).message).toContain(`Trust ${HERE} before enabling auto-fix.`)
		expect(watcher.snapshot.targets).toEqual([])
		vi.mocked(ctx.isProjectTrusted).mockReturnValue(true)
		vi.mocked(checkoutProblem).mockResolvedValue("Commit or stash local changes before auto-fixing this PR.")
		expect((await watchHere()).targets[0]).toMatchObject({
			phase: "attention",
			message: expect.stringContaining("stash"),
		})
		expect(repairs()).toEqual([])
	})

	it("leaves the PR to another session's lease and releases its own on a failed recheck", async () => {
		vi.mocked(acquirePRLease)
			.mockRejectedValueOnce(Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED" }))
			.mockRejectedValueOnce(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }))
		const { watcher, watchHere, repairs } = setup()
		expect((await watchHere()).targets[0].message).toContain("Another session is fixing this PR")
		await watcher.refresh()
		expect(watcher.snapshot.targets[0]).toMatchObject({ phase: "error", message: "EACCES: permission denied" })
		vi.mocked(checkoutProblem).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("Git unavailable"))
		await watcher.refresh()
		expect(watcher.snapshot.targets[0]).toMatchObject({ phase: "error", message: "Git unavailable" })
		expect(release).toHaveBeenCalledOnce()
		expect(repairs()).toEqual([])
	})

	it("tracks in Plan mode but repairs only after leaving it", async () => {
		vi.mocked(getPermissionMode).mockReturnValue({ mode: "plan", source: "runtime", initiatedBy: "user" })
		const { watcher, watchHere, repairs } = setup()
		expect((await watchHere()).targets[0].message).toBe(PLAN_MODE_MESSAGE)
		expect(repairs()).toEqual([])
		vi.mocked(getPermissionMode).mockReturnValue({ mode: "auto", source: "runtime", initiatedBy: "user" })
		await watcher.refresh()
		expect(repairs()).toHaveLength(1)
	})

	it("holds the lease until a delayed push shows, then marks the failures handled", async () => {
		const { watcher, watchHere, repairs } = setup()
		await watchHere()
		vi.mocked(readPRSnapshot)
			.mockImplementationOnce(async () => {
				expect(release).not.toHaveBeenCalled()
				return pr()
			})
			.mockResolvedValue(pr({ headSha: "b".repeat(40), checks: [] }))
		await watcher.settled(false)
		expect(watcher.snapshot.targets[0]).toMatchObject({ phase: "watching", autoFix: true })
		expect(release).toHaveBeenCalledOnce()
		expect(repairs()).toHaveLength(1)
	})

	it.each([
		["no new commit", undefined, "No new PR commit was detected"],
		["a failed check", new Error("GitHub login expired"), "Could not verify the pushed commit: GitHub login expired"],
	])("pauses fixes after %s and resumes when granted again", async (_case, failure, message) => {
		const { watcher, watchHere, repairs } = setup()
		await watchHere()
		if (failure) vi.mocked(readPRSnapshot).mockRejectedValue(failure)
		await watcher.settled(false)
		expect(watcher.snapshot.targets[0]).toMatchObject({ autoFix: false, phase: "attention" })
		expect(watcher.snapshot.targets[0].message).toContain(message)
		vi.mocked(readPRSnapshot).mockResolvedValue(pr())
		await watcher.refresh()
		expect(repairs()).toHaveLength(1)
		await watchHere()
		expect(repairs()).toHaveLength(2)
	})

	it("pauses after a cancelled repair", async () => {
		const { watcher, watchHere, repairs } = setup()
		await watchHere()
		await watcher.settled(true)
		await watcher.refresh()
		expect(watcher.snapshot.targets[0]).toMatchObject({ autoFix: false, message: expect.stringContaining("cancelled") })
		expect(repairs()).toHaveLength(1)
		expect(release).toHaveBeenCalledOnce()
	})

	it("stops after three attempts until granted again", async () => {
		const { watcher, watchHere, repairs } = setup()
		await watchHere()
		for (const char of ["b", "c", "d"]) {
			vi.mocked(readPRSnapshot).mockResolvedValue(pr({ headSha: char.repeat(40) }))
			await watcher.settled(false)
		}
		expect(repairs()).toHaveLength(3)
		expect(watcher.snapshot.targets[0]).toMatchObject({
			autoFix: false,
			message: "Auto-fix stopped after 3 attempts. Still failing: Tests. Review the result before enabling it again.",
		})
		await watchHere()
		expect(repairs()).toHaveLength(4)
	})

	it("resets the attempt budget when the failure changes", async () => {
		const { watcher, watchHere, repairs } = setup()
		await watchHere()
		const failing = (sha: string) =>
			pr({
				headSha: sha.repeat(40),
				checks: [{ id: "check:2", name: "Lint", state: "failed", url: null, summary: "Broken" }],
			})
		for (const sha of ["b", "c", "d", "e"]) {
			vi.mocked(readPRSnapshot).mockResolvedValue(failing(sha))
			await watcher.settled(false)
		}
		expect(repairs()).toHaveLength(4)
		expect(watcher.snapshot.targets[0]).toMatchObject({
			autoFix: false,
			message: "Auto-fix stopped after 3 attempts. Still failing: Lint. Review the result before enabling it again.",
		})
	})

	it("starts a fresh check budget after a fully green head", async () => {
		const { watcher, watchHere, repairs } = setup()
		await watchHere()
		const green = (sha: string) =>
			pr({
				headSha: sha.repeat(40),
				checks: [{ id: "check:1", name: "Tests", state: "passed", url: null, summary: "Passed" }],
			})
		vi.mocked(readPRSnapshot).mockResolvedValue(green("b"))
		await watcher.settled(false)
		// Passing checks end the failure episode instead of keeping its spent attempts around.
		expect(watcher.snapshot.targets[0].attempts).toBe(0)
		for (const char of ["c", "d", "e", "f"]) {
			vi.mocked(readPRSnapshot).mockResolvedValue(pr({ headSha: char.repeat(40) }))
			await watcher.settled(false)
		}
		// One initial repair, a full fresh budget of three, then the give-up.
		expect(repairs()).toHaveLength(4)
		expect(watcher.snapshot.targets[0]).toMatchObject({
			autoFix: false,
			message: "Auto-fix stopped after 3 attempts. Still failing: Tests. Review the result before enabling it again.",
		})
	})

	it("keeps a stored failure budget across a session restore", async () => {
		vi.mocked(readPRWatchPreference).mockReturnValue(true)
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({}))
		const target = {
			url: URL7,
			cwd: HERE,
			enabled: true,
			autoFix: true,
			attempts: 2,
			failure: JSON.stringify([["Tests"], []]),
		}
		const entry = { type: "custom", customType: "pr_watch", data: { targets: [target] } }
		const { watcher, repairs } = setup([entry])
		await watcher.refresh()
		// The restored grant keeps its spent attempts: the same failure gets exactly one more try.
		expect(watcher.snapshot.targets[0]).toMatchObject({ autoFix: true, failure: JSON.stringify([["Tests"], []]) })
		expect(repairs()).toHaveLength(1)
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ headSha: "b".repeat(40) }))
		await watcher.settled(false)
		expect(watcher.snapshot.targets[0]).toMatchObject({
			autoFix: false,
			message: "Auto-fix stopped after 3 attempts. Still failing: Tests. Review the result before enabling it again.",
		})
	})

	it("starts a fresh budget when a restored failure changed", async () => {
		vi.mocked(readPRWatchPreference).mockReturnValue(true)
		const target = {
			url: URL7,
			cwd: HERE,
			enabled: true,
			autoFix: true,
			attempts: 2,
			failure: JSON.stringify([["Lint"], []]),
		}
		const entry = { type: "custom", customType: "pr_watch", data: { targets: [target] } }
		const { watcher, repairs } = setup([entry])
		await watcher.refresh()
		expect(repairs()).toHaveLength(1)
		for (const char of ["b", "c", "d"]) {
			vi.mocked(readPRSnapshot).mockResolvedValue(pr({ headSha: char.repeat(40) }))
			await watcher.settled(false)
		}
		// Without the reset the restored two attempts would have allowed a single repair.
		expect(repairs()).toHaveLength(3)
		expect(watcher.snapshot.targets[0]).toMatchObject({
			autoFix: false,
			message: "Auto-fix stopped after 3 attempts. Still failing: Tests. Review the result before enabling it again.",
		})
	})

	it("spends one review budget per thread and names its author on give-up", async () => {
		const { watcher, watchHere, repairs } = setup()
		await watchHere(true, "reviews")
		for (const [char, updated] of [
			["b", "2"],
			["c", "3"],
			["d", "4"],
			["e", "5"],
		] as const) {
			vi.mocked(readPRSnapshot).mockResolvedValue(
				pr({ headSha: char.repeat(40), checks: [], feedback: [review(true, "thread-1", "comment-1", updated)] }),
			)
			await watcher.settled(false)
		}
		// Follow-up comments on the same thread keep spending one budget.
		expect(repairs()).toHaveLength(3)
		expect(watcher.snapshot.targets[0]).toMatchObject({
			autoFix: false,
			message:
				"Auto-fix stopped after 3 attempts. Unaddressed review feedback from owner. Review the result before enabling it again.",
		})
	})

	it("starts a fresh review budget for a different thread", async () => {
		const { watcher, watchHere, repairs } = setup()
		await watchHere(true, "reviews")
		for (const [char, thread, updated] of [
			["b", "thread-1", "2"],
			["c", "thread-1", "3"],
			["d", "thread-2", "1"],
		] as const) {
			vi.mocked(readPRSnapshot).mockResolvedValue(
				pr({ headSha: char.repeat(40), checks: [], feedback: [review(true, thread, `${thread}-comment`, updated)] }),
			)
			await watcher.settled(false)
		}
		expect(repairs()).toHaveLength(3)
		expect(watcher.snapshot.targets[0]).toMatchObject({ autoFix: true, attempts: 1 })
	})

	it("keeps one budget when a handled review still shadows a failing check", async () => {
		const { watcher, watchHere, repairs } = setup()
		// The first attempt fixes against a check and a review; both land in handled. Every later
		// head re-fails the check while the thread gains follow-up comments.
		const mixed = (char: string, comment: string, updated: string) =>
			pr({ headSha: char.repeat(40), feedback: [review(true, "thread-1", comment, updated)] })
		// The thread exists before the first attempt, so the surface is check+thread from the start.
		vi.mocked(readPRSnapshot).mockResolvedValue(mixed("a", "comment-1", "1"))
		await watchHere(true, "all")
		for (const [char, comment, updated] of [
			["b", "comment-2", "2"],
			["c", "comment-3", "3"],
			["d", "comment-4", "4"],
		] as const) {
			vi.mocked(readPRSnapshot).mockResolvedValue(mixed(char, comment, updated))
			await watcher.settled(false)
		}
		// The handled review and each follow-up comment are one failure, not fresh budgets.
		expect(repairs()).toHaveLength(3)
		expect(watcher.snapshot.targets[0]).toMatchObject({
			autoFix: false,
			message:
				"Auto-fix stopped after 3 attempts. Still failing: Tests. Unaddressed review feedback from owner. Review the result before enabling it again.",
		})
	})

	it("pauses a restored spent budget with the real failure instead of revoking the grant", async () => {
		vi.mocked(readPRWatchPreference).mockReturnValue(true)
		const target = {
			url: URL7,
			cwd: HERE,
			enabled: true,
			autoFix: true,
			attempts: 3,
			failure: JSON.stringify([["Tests"], []]),
		}
		const entry = { type: "custom", customType: "pr_watch", data: { targets: [target] } }
		const { watcher, repairs } = setup([entry])
		await watcher.refresh()
		// The same failure stays spent: the give-up names it instead of the generic revoke notice.
		expect(watcher.snapshot.targets[0]).toMatchObject({
			autoFix: false,
			message: "Auto-fix stopped after 3 attempts. Still failing: Tests. Review the result before enabling it again.",
		})
		expect(repairs()).toHaveLength(0)
	})

	it("resets a restored spent budget when the failure changed", async () => {
		vi.mocked(readPRWatchPreference).mockReturnValue(true)
		const target = {
			url: URL7,
			cwd: HERE,
			enabled: true,
			autoFix: true,
			attempts: 3,
			failure: JSON.stringify([["Lint"], []]),
		}
		const entry = { type: "custom", customType: "pr_watch", data: { targets: [target] } }
		const { watcher, repairs } = setup([entry])
		await watcher.refresh()
		// The stored failure no longer matches, so the restart does not strand the grant.
		expect(watcher.snapshot.targets[0]).toMatchObject({ autoFix: true, attempts: 1 })
		expect(repairs()).toHaveLength(1)
	})

	it("answers and resolves review threads once the fix lands green", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ checks: [], feedback: [review(true)] }))
		const { watcher, watchHere, repairs } = setup()
		await watchHere(true, "reviews")
		expect(repairs()).toHaveLength(1)
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ headSha: "b".repeat(40), checks: [], feedback: [review(true)] }))
		await watcher.settled(false)
		// An empty check list only arms the green-settle grace on the first poll.
		expect(replyOnReviewThread).not.toHaveBeenCalled()
		expect(watcher.snapshot.targets[0].pending).toMatchObject([
			{ thread: "thread-1", event: "review:thread-1:comment-1:1", url: URL7, sha: "b".repeat(40) },
		])
		vi.setSystemTime(Date.now() + SETTLE_GRACE_MS + 1000)
		await watcher.refresh()
		// The reply names the commit the repair pushed, not whatever head is current later.
		expect(replyOnReviewThread).toHaveBeenCalledWith(
			expect.objectContaining({ provider: "github" }),
			7,
			"review:thread-1:comment-1:1",
			expect.stringContaining("b".repeat(40)),
			HERE,
			expect.any(AbortSignal),
		)
		expect(resolveReviewThread).toHaveBeenCalledOnce()
		expect(watcher.snapshot.targets[0]).toMatchObject({
			phase: "watching",
			message: null,
			pending: [],
			quiet: ["thread-1"],
		})
		// The watcher's own reply must never start another repair turn.
		await watcher.refresh()
		expect(repairs()).toHaveLength(1)
	})

	it("waits for green checks before answering review threads", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ checks: [], feedback: [review(true)] }))
		const { watcher, watchHere } = setup()
		await watchHere(true, "reviews")
		vi.mocked(readPRSnapshot).mockResolvedValue(
			pr({
				headSha: "b".repeat(40),
				checks: [{ id: "check:1", name: "Tests", state: "pending", url: null, summary: "Running" }],
				feedback: [review(true)],
			}),
		)
		await watcher.settled(false)
		expect(replyOnReviewThread).not.toHaveBeenCalled()
		expect(watcher.snapshot.targets[0].pending).toEqual([
			{ thread: "thread-1", event: "review:thread-1:comment-1:1", url: URL7, sha: "b".repeat(40) },
		])
		vi.mocked(readPRSnapshot).mockResolvedValue(
			pr({
				headSha: "b".repeat(40),
				checks: [{ id: "check:1", name: "Tests", state: "passed", url: null, summary: "OK" }],
				feedback: [review(true)],
			}),
		)
		await watcher.refresh()
		expect(resolveReviewThread).toHaveBeenCalledOnce()
	})

	it("lets a newer comment on a green thread drive a repair before settling", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ checks: [], feedback: [review(true)] }))
		const { watcher, watchHere, repairs } = setup()
		await watchHere(true, "reviews")
		// The reviewer adds a follow-up while CI turns green: settling now would resolve it unanswered.
		vi.mocked(readPRSnapshot).mockResolvedValue(
			pr({
				headSha: "b".repeat(40),
				checks: [{ id: "check:1", name: "Tests", state: "passed", url: null, summary: "OK" }],
				feedback: [review(true, "thread-1", "comment-2", "2")],
			}),
		)
		await watcher.settled(false)
		expect(replyOnReviewThread).not.toHaveBeenCalled()
		expect(resolveReviewThread).not.toHaveBeenCalled()
		// The follow-up comment is a new failure on the same thread: it repairs first.
		expect(repairs()).toHaveLength(2)
		// Green again with no newer feedback: the thread settles, naming the newer fix.
		vi.mocked(readPRSnapshot).mockResolvedValue(
			pr({
				headSha: "c".repeat(40),
				checks: [{ id: "check:1", name: "Tests", state: "passed", url: null, summary: "OK" }],
				feedback: [review(true, "thread-1", "comment-2", "2")],
			}),
		)
		await watcher.settled(false)
		expect(replyOnReviewThread).toHaveBeenCalledOnce()
		expect(resolveReviewThread).toHaveBeenCalledOnce()
		expect(watcher.snapshot.targets[0].pending).toEqual([])
	})

	it("keeps the threads queued when answering is switched off", async () => {
		vi.mocked(readPRWatchReplies).mockReturnValue(false)
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ checks: [], feedback: [review(true)] }))
		const { watcher, watchHere } = setup()
		await watchHere(true, "reviews")
		vi.mocked(readPRSnapshot).mockResolvedValue(
			pr({
				headSha: "b".repeat(40),
				checks: [{ id: "check:1", name: "Tests", state: "passed", url: null, summary: "OK" }],
				feedback: [review(true)],
			}),
		)
		await watcher.settled(false)
		expect(replyOnReviewThread).not.toHaveBeenCalled()
		expect(resolveReviewThread).not.toHaveBeenCalled()
		// The queued thread stays for the user instead of silently wedging or writing anyway.
		expect(watcher.snapshot.targets[0].pending).toEqual([
			{ thread: "thread-1", event: "review:thread-1:comment-1:1", url: URL7, sha: "b".repeat(40) },
		])
	})

	it("keeps repaired review events handled for older sessions too", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ checks: [], feedback: [review(true)] }))
		const { watcher, watchHere } = setup()
		await watchHere(true, "reviews")
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ headSha: "b".repeat(40), checks: [], feedback: [review(true)] }))
		await watcher.settled(false)
		// Older builds deduplicate on handled alone, so the queued event must appear in both fields.
		expect(watcher.snapshot.targets[0].handled).toContain("review:thread-1:comment-1:1")
		expect(watcher.snapshot.targets[0].pending).toEqual([
			expect.objectContaining({ event: "review:thread-1:comment-1:1" }),
		])
	})

	it("makes a newer head earn its own empty-check grace", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ checks: [], feedback: [review(true)] }))
		const { watcher, watchHere } = setup()
		await watchHere(true, "reviews")
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ headSha: "b".repeat(40), checks: [], feedback: [review(true)] }))
		await watcher.settled(false)
		vi.setSystemTime(Date.now() + SETTLE_GRACE_MS + 1000)
		// A newer head lands after the grace expired: its checks have not registered yet, and the
		// old observation must not settle it before its own window passes.
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ headSha: "c".repeat(40), checks: [], feedback: [review(true)] }))
		await watcher.refresh()
		expect(replyOnReviewThread).not.toHaveBeenCalled()
		vi.setSystemTime(Date.now() + SETTLE_GRACE_MS + 1000)
		await watcher.refresh()
		expect(replyOnReviewThread).toHaveBeenCalledOnce()
		expect(resolveReviewThread).toHaveBeenCalledOnce()
	})

	it("stops resolving a thread when fixes are paused mid-reply", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ checks: [], feedback: [review(true)] }))
		const { watcher, watchHere } = setup()
		await watchHere(true, "reviews")
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ headSha: "b".repeat(40), checks: [], feedback: [review(true)] }))
		await watcher.settled(false)
		vi.setSystemTime(Date.now() + SETTLE_GRACE_MS + 1000)
		let release: (() => void) | undefined
		const gate = new Promise<void>((done) => {
			release = done
		})
		let started: (() => void) | undefined
		const inFlight = new Promise<void>((done) => {
			started = done
		})
		vi.mocked(replyOnReviewThread).mockImplementation(async () => {
			started?.()
			await gate
			return true
		})
		const settling = watcher.refresh()
		await inFlight
		// Pausing mid-write must cost the thread its resolution, not answer behind the user's back.
		watcher.pause()
		release?.()
		await settling
		expect(resolveReviewThread).not.toHaveBeenCalled()
		// The answer stands; the thread is quiet and left open for a manual resolve.
		expect(watcher.snapshot.targets[0]).toMatchObject({ pending: [], quiet: ["thread-1"] })
	})

	it("records a reply durably before resolving it", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ checks: [], feedback: [review(true)] }))
		const { watcher, watchHere } = setup()
		await watchHere(true, "reviews")
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ headSha: "b".repeat(40), checks: [], feedback: [review(true)] }))
		await watcher.settled(false)
		vi.setSystemTime(Date.now() + SETTLE_GRACE_MS + 1000)
		let release: (() => void) | undefined
		const gate = new Promise<void>((done) => {
			release = done
		})
		let started: (() => void) | undefined
		const inFlight = new Promise<void>((done) => {
			started = done
		})
		vi.mocked(resolveReviewThread).mockImplementationOnce(async (_remote, _number, _id, _cwd, signal) => {
			started?.()
			await gate
			if (signal.aborted) throw new Error("the write was aborted")
			return true
		})
		const settling = watcher.refresh()
		await inFlight
		// Stopping while the resolve is in flight: the already-posted reply must be recorded, so a
		// resume resolves the thread instead of posting the same reply twice.
		watcher.stop()
		release?.()
		await settling
		expect(replyOnReviewThread).toHaveBeenCalledOnce()
		const target = watcher.snapshot.targets[0]
		expect(target.pending).toEqual([])
		expect(target.handled).toContain("review:thread-1:comment-1:1")
		expect(target.quiet).toContain("thread-1")
	})

	it("leaves review threads alone while checks are cancelled", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ checks: [], feedback: [review(true)] }))
		const { watcher, watchHere } = setup()
		await watchHere(true, "reviews")
		vi.mocked(readPRSnapshot).mockResolvedValue(
			pr({
				headSha: "b".repeat(40),
				checks: [{ id: "check:1", name: "Tests", state: "cancelled", url: null, summary: "Cancelled" }],
				feedback: [review(true)],
			}),
		)
		await watcher.settled(false)
		vi.setSystemTime(Date.now() + SETTLE_GRACE_MS + 1000)
		await watcher.refresh()
		// A cancelled run is terminal, not green: the threads stay queued for the user.
		expect(replyOnReviewThread).not.toHaveBeenCalled()
		expect(resolveReviewThread).not.toHaveBeenCalled()
	})

	it("leaves the thread to the user when the reply write fails", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ checks: [], feedback: [review(true)] }))
		vi.mocked(replyOnReviewThread).mockResolvedValue(false)
		const { watcher, watchHere, repairs } = setup()
		await watchHere(true, "reviews")
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ headSha: "b".repeat(40), checks: [], feedback: [review(true)] }))
		await watcher.settled(false)
		vi.setSystemTime(Date.now() + SETTLE_GRACE_MS + 1000)
		await watcher.refresh()
		expect(resolveReviewThread).not.toHaveBeenCalled()
		expect(watcher.snapshot.targets[0]).toMatchObject({ message: expect.stringContaining("Could not resolve") })
		// The failed thread is quiet, so neither its text nor a retry can trigger repairs again.
		await watcher.refresh()
		expect(repairs()).toHaveLength(1)
	})

	it("keeps a stopped watcher from resolving threads it already replied to", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ checks: [], feedback: [review(true)] }))
		const { watcher, watchHere } = setup()
		await watchHere(true, "reviews")
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ headSha: "b".repeat(40), checks: [], feedback: [review(true)] }))
		await watcher.settled(false)
		vi.setSystemTime(Date.now() + SETTLE_GRACE_MS + 1000)
		vi.mocked(replyOnReviewThread).mockImplementation(async () => {
			watcher.stop()
			return true
		})
		await watcher.refresh()
		// The reply landed after the stop, so the thread is quiet but never resolved.
		expect(resolveReviewThread).not.toHaveBeenCalled()
		expect(watcher.snapshot.targets[0]).toMatchObject({ pending: [], quiet: ["thread-1"] })
	})

	it("answers a thread whose comment the new head made outdated", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ checks: [], feedback: [review(true)] }))
		const { watcher, watchHere } = setup()
		await watchHere(true, "reviews")
		// Providers drop outdated threads from the snapshot, but the queued reply must still settle.
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ headSha: "b".repeat(40), checks: [], feedback: [] }))
		await watcher.settled(false)
		vi.setSystemTime(Date.now() + SETTLE_GRACE_MS + 1000)
		await watcher.refresh()
		expect(replyOnReviewThread).toHaveBeenCalledOnce()
		expect(resolveReviewThread).toHaveBeenCalledOnce()
	})

	it("replaces a queued thread reply when a follow-up comment lands", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ checks: [], feedback: [review(true)] }))
		const { watcher, watchHere, repairs } = setup()
		await watchHere(true, "reviews")
		vi.mocked(readPRSnapshot).mockResolvedValue(
			pr({ headSha: "b".repeat(40), checks: [], feedback: [review(true, "thread-1", "comment-1", "2")] }),
		)
		await watcher.settled(false)
		// The fix landed and the follow-up comment started its own repair.
		expect(repairs()).toHaveLength(2)
		vi.mocked(readPRSnapshot).mockResolvedValue(
			pr({ headSha: "c".repeat(40), checks: [], feedback: [review(true, "thread-1", "comment-1", "3")] }),
		)
		await watcher.settled(false)
		// One reply per thread: the newer event replaced the queued one instead of stacking up.
		// The superseded event is no longer in the snapshot, so the queued reply loses its URL.
		expect(watcher.snapshot.targets[0].pending).toMatchObject([
			{ thread: "thread-1", event: "review:thread-1:comment-1:2", url: undefined, sha: "c".repeat(40) },
		])
	})

	it("keeps CI-mode repairs from touching review threads", async () => {
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ feedback: [review(true)] }))
		const { watcher, watchHere } = setup()
		await watchHere(true, "ci")
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ headSha: "b".repeat(40), checks: [], feedback: [review(true)] }))
		await watcher.settled(false)
		expect(replyOnReviewThread).not.toHaveBeenCalled()
		expect(resolveReviewThread).not.toHaveBeenCalled()
	})

	it("restores queued replies and quiet threads with the target", async () => {
		vi.mocked(readPRWatchPreference).mockReturnValue(true)
		const target = {
			url: URL7,
			cwd: HERE,
			enabled: true,
			autoFix: true,
			mode: "reviews",
			attempts: 0,
			handled: [],
			pending: [{ thread: "thread-1", event: "review:thread-1:comment-1:1", sha: head }],
			quiet: ["thread-2"],
		}
		const broken = {
			url: URL8,
			cwd: HERE,
			enabled: true,
			autoFix: false,
			pending: ["review:1", { thread: "thread-3" }],
			quiet: [42],
		}
		const entry = { type: "custom", customType: "pr_watch", data: { targets: [target, broken] } }
		const { watcher } = setup([entry])
		expect(watcher.snapshot.targets[0]).toMatchObject({
			pending: [{ thread: "thread-1", event: "review:thread-1:comment-1:1", sha: head }],
			quiet: ["thread-2"],
		})
		// Entries that no longer match the saved shape are dropped instead of restored.
		expect(watcher.snapshot.targets[1]).toMatchObject({ pending: [], quiet: [] })
	})

	it("pausing cancels the running repair and keeps watching", async () => {
		const { watcher, ctx, watchHere, repairs } = setup()
		await watchHere()
		await watcher.pause()
		expect(ctx.abort).toHaveBeenCalledOnce()
		expect(watcher.snapshot.targets[0]).toMatchObject({ enabled: true, autoFix: false })
		await watcher.settled(true)
		expect(repairs()).toHaveLength(1)
	})

	it("stopping cancels the repair and polls nothing more", async () => {
		const { watcher, ctx, watchHere } = setup()
		await watchHere()
		watcher.stop()
		expect(ctx.abort).toHaveBeenCalledOnce()
		expect(watcher.snapshot.targets[0]).toMatchObject({ enabled: false, autoFix: false })
		const reads = vi.mocked(readPRSnapshot).mock.calls.length
		await watcher.refresh()
		expect(readPRSnapshot).toHaveBeenCalledTimes(reads)
	})

	it.each(["merged", "closed"] as const)("stops watching a %s PR and cancels its repair", async (state) => {
		const { watcher, ctx, watchHere } = setup()
		await watchHere()
		vi.mocked(readPRSnapshot).mockResolvedValue(pr({ state }))
		await watcher.refresh()
		expect(ctx.abort).toHaveBeenCalledOnce()
		expect(watcher.snapshot.targets[0]).toMatchObject({ enabled: false, message: expect.stringContaining(state) })
	})

	it("keeps provider failures visible instead of reporting healthy CI", async () => {
		vi.mocked(readPRSnapshot).mockRejectedValue(new Error("GitHub rate limit"))
		const { watchHere, repairs } = setup()
		expect((await watchHere()).targets[0]).toMatchObject({ phase: "error", message: "GitHub rate limit" })
		expect(repairs()).toEqual([])
	})

	it("repairs one PR at a time and moves on after the first push", async () => {
		const { watcher, repairs } = setup()
		const toolCtx = createToolContext({ cwd: HERE })
		await watcher.add([{ url: URL7 }, { url: URL8 }], { autoFix: true }, toolCtx)
		expect(repairs().map((repair) => repair.details)).toEqual([expect.objectContaining({ pullRequest: URL7 })])
		vi.mocked(readPRSnapshot).mockImplementation(async (url) =>
			url === URL8 ? pr({ url, number: 8 }) : pr({ headSha: "b".repeat(40) }),
		)
		await watcher.settled(false)
		expect(repairs().map((repair) => repair.details)).toEqual([
			expect.objectContaining({ pullRequest: URL7 }),
			expect.objectContaining({ pullRequest: URL8, cwd: "/checkouts/8" }),
		])
	})

	it("uses this checkout for its own PR and prepares checkouts for the others", async () => {
		vi.mocked(lookupBranchPullRequest).mockResolvedValue({
			branch: "fix/parser",
			pullRequest: { url: URL7, state: "open" } as WorkPullRequest,
		})
		vi.mocked(preparePRCheckout).mockRejectedValueOnce(new Error("clone denied"))
		const { watcher } = setup()
		const toolCtx = createToolContext({ cwd: HERE })
		const state = await watcher.add(
			[{ url: `${URL7}/?tab=checks#top` }, { url: URL8 }, { url: "https://github.com/owner/repo/pull/9" }],
			{ autoFix: false },
			toolCtx,
		)
		expect(state.targets.map(({ url, cwd }) => [url, cwd])).toEqual([
			[URL7, HERE],
			["https://github.com/owner/repo/pull/9", "/checkouts/9"],
		])
		expect(state.message).toBe(`${URL8}: clone denied`)
		expect(watcher.snapshot.message).toBeNull()
		expect(watcher.has(URL7)).toBe(true)
	})

	it("grants every PR it can, reports the rest, and asks to trust a checkout added read-only", async () => {
		const { watcher, repairs } = setup()
		const toolCtx = createToolContext({ cwd: HERE })
		await watcher.add([{ url: URL7, cwd: HERE }, { url: URL8 }], { autoFix: false }, toolCtx)
		vi.mocked(resolvePreMainProjectTrust).mockReturnValue(false)
		const started = await watcher.start({ autoFix: true })
		expect(started.message).toBe(`${URL8}: Trust /checkouts/8 before enabling auto-fix.`)
		expect(started.targets.map(({ autoFix }) => autoFix)).toEqual([true, false])
		expect(repairs()).toHaveLength(1)
		vi.mocked(confirmCheckoutTrust).mockImplementation(async () => {
			vi.mocked(resolvePreMainProjectTrust).mockReturnValue(true)
		})
		const granted = await watcher.start({ autoFix: true }, toolCtx)
		expect(confirmCheckoutTrust).toHaveBeenCalledWith(toolCtx, "/checkouts/8", expect.any(AbortSignal))
		expect(granted.targets.map(({ autoFix }) => autoFix)).toEqual([true, true])
	})

	it("prepares one checkout for concurrent requests and drops it when stopped mid-preparation", async () => {
		const { watcher } = setup()
		const toolCtx = createToolContext({ cwd: HERE })
		await Promise.all([
			watcher.add([{ url: URL8 }], { autoFix: false }, toolCtx),
			watcher.add([{ url: URL8 }], { autoFix: false }, toolCtx),
		])
		expect(preparePRCheckout).toHaveBeenCalledOnce()
		let finish!: (cwd: string) => void
		vi.mocked(preparePRCheckout).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
		const adding = watcher.add([{ url: URL7 }], { autoFix: true }, toolCtx)
		await vi.waitFor(() => expect(preparePRCheckout).toHaveBeenCalledTimes(2))
		watcher.stop()
		finish("/checkouts/7")
		await expect(adding).rejects.toThrow("cancelled")
		expect(watcher.snapshot.targets.map(({ url }) => url)).toEqual([URL8])
	})

	it("pauses or stops one URL and leaves the others running", async () => {
		const { watcher } = setup()
		await watcher.add([{ url: URL7 }, { url: URL8 }], { autoFix: false }, createToolContext({ cwd: HERE }))
		watcher.stop([URL8])
		expect(() => watcher.pause(["https://github.com/owner/repo/pull/9"])).toThrow("not being watched")
		expect(watcher.snapshot.targets.map(({ enabled }) => enabled)).toEqual([true, false])
	})

	it("starts with this branch's PR when nothing is watched, then grants every watched PR", async () => {
		const { watcher, repairs } = setup()
		await expect(watcher.start({ autoFix: true })).rejects.toThrow("Open a pull request")
		vi.mocked(lookupBranchPullRequest).mockResolvedValue({
			branch: "fix/parser",
			pullRequest: { url: URL7, state: "open" } as WorkPullRequest,
		})
		expect((await watcher.start({ autoFix: false })).targets[0]).toMatchObject({ cwd: HERE, autoFix: false })
		await watcher.start({ autoFix: true, mode: "all", instructions: "only fix lint" })
		expect(repairs()[0].content).toContain("Additional instructions from the user: only fix lint")
	})

	it.each([
		{ autoFix: true, preference: true, attempts: 1, expected: true },
		{ autoFix: false, preference: true, attempts: 1, expected: false },
		{ autoFix: true, preference: undefined, attempts: 1, expected: false },
		{ autoFix: true, preference: true, attempts: 3, expected: false },
	])("restores a saved grant only while the general choice allows it: %j", async (saved) => {
		vi.mocked(readPRWatchPreference).mockReturnValue(saved.preference)
		const target = { url: URL7, cwd: HERE, enabled: true, autoFix: saved.autoFix, attempts: saved.attempts }
		const stopped = { url: URL8, cwd: HERE, enabled: false, autoFix: true }
		const invalid = [
			{ url: "https://example.com/x", cwd: HERE },
			{ url: URL7, cwd: "relative" },
		]
		const entry = { type: "custom", customType: "pr_watch", data: { targets: [target, stopped, ...invalid] } }
		const { watcher, repairs } = setup([entry])
		expect(watcher.snapshot.targets.map(({ url, enabled }) => [url, enabled])).toEqual([
			[URL7, true],
			[URL8, false],
		])
		await watcher.refresh()
		expect(repairs()).toHaveLength(saved.expected ? 1 : 0)
	})

	it("keeps a display failure from blocking a repair", async () => {
		const { watcher, watchHere, repairs } = setup()
		const observer = vi.fn()
		watcher.observe(() => {
			throw new Error("display unavailable")
		})
		watcher.observe(observer)
		await watchHere()
		expect(repairs()).toHaveLength(1)
		expect(observer).toHaveBeenCalled()
	})
})
