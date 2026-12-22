import type { WorkPullRequest } from "@getkimchi/kimchi-bridge/reconcile"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import type { PRWatchState, TargetState } from "../pr-watch/types.js"
import { findRunPullRequest, watchFermentPR } from "./pull-request.js"
import type { FermentRun } from "./state.js"

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), head: vi.fn() }))
vi.mock("../pull-request-status/branch-status.js", () => ({ lookupBranchPullRequest: mocks.lookup }))
vi.mock("./git.js", () => ({ git: mocks.head }))

const run: FermentRun = {
	id: "run-1",
	objective: "Implement V3",
	trigger: "command",
	startedAt: "2026-12-09T10:00:00.000Z",
	startHead: "abc",
	switchedToAuto: true,
}
const url = "https://github.com/acme/widgets/pull/42"
function pullRequest(overrides?: Partial<WorkPullRequest>): WorkPullRequest {
	return {
		provider: "github",
		url,
		number: 42,
		state: "open",
		repository: "acme/widgets",
		host: "github.com",
		headSha: "def456",
		mergeCommitSha: null,
		mergedAt: null,
		closedAt: null,
		checkedAt: "2026-12-09T10:10:00.000Z",
		...overrides,
	}
}
function target(overrides?: Partial<TargetState>): TargetState {
	return {
		url,
		cwd: "/work/widgets",
		enabled: true,
		autoFix: true,
		mode: "all",
		instructions: "",
		attempts: 0,
		handled: [],
		phase: "watching",
		pullRequest: null,
		checkedAt: null,
		message: null,
		...overrides,
	}
}
function state(value: TargetState, message: string | null = null): PRWatchState {
	return { targets: [value], message }
}

describe("findRunPullRequest", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.lookup.mockResolvedValue({ pullRequest: pullRequest() })
		mocks.head.mockResolvedValue("/work/widgets\ndef456\n")
	})

	it("finds an open PR at local HEAD that moved past startHead", async () => {
		const signal = new AbortController().signal

		await expect(findRunPullRequest(run, "/work/widgets", signal)).resolves.toEqual({
			url,
			cwd: "/work/widgets",
			provider: "github",
		})
		expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith("/work/widgets", signal)
		expect(mocks.head).toHaveBeenCalledExactlyOnceWith(
			"/work/widgets",
			["rev-parse", "--show-toplevel", "HEAD"],
			signal,
		)
	})

	it("returns the checkout's root for a publish made in a subdirectory", async () => {
		await expect(
			findRunPullRequest(run, "/work/widgets/packages/app", new AbortController().signal),
		).resolves.toMatchObject({ url, cwd: "/work/widgets" })
	})

	it("does not adopt a PR still at startHead", async () => {
		mocks.lookup.mockResolvedValue({ pullRequest: pullRequest({ headSha: "abc" }) })
		await expect(findRunPullRequest(run, "/work/widgets", new AbortController().signal)).resolves.toBeUndefined()
		expect(mocks.head).not.toHaveBeenCalled()
	})

	it("does not adopt a PR whose head differs from local HEAD", async () => {
		mocks.head.mockResolvedValue("/work/widgets\ndifferent\n")
		await expect(findRunPullRequest(run, "/work/widgets", new AbortController().signal)).resolves.toBeUndefined()
	})

	it("accepts any open PR at local HEAD when startHead could not be read", async () => {
		await expect(
			findRunPullRequest({ ...run, startHead: null }, "/work/widgets", new AbortController().signal),
		).resolves.toMatchObject({ url, provider: "github" })
	})

	it.each([
		["closed", { pullRequest: pullRequest({ state: "closed" as const }) }],
		["missing", undefined],
	])("returns undefined for a %s PR", async (_name, result) => {
		mocks.lookup.mockResolvedValue(result)
		await expect(findRunPullRequest(run, "/work/widgets", new AbortController().signal)).resolves.toBeUndefined()
	})

	it.each([
		["lookup", () => mocks.lookup.mockRejectedValue(new Error("unsupported remote"))],
		["HEAD", () => mocks.head.mockRejectedValue(new Error("git failed"))],
	])("returns undefined without throwing when %s fails", async (_name, fail) => {
		fail()
		await expect(findRunPullRequest(run, "/work/widgets", new AbortController().signal)).resolves.toBeUndefined()
	})
})

describe("watchFermentPR", () => {
	it("adds the exact PR and checkout with auto-fix for CI and reviews", async () => {
		const add = vi.fn(async () => state(target()))
		const ctx = createContext()

		await expect(
			watchFermentPR({ url, cwd: "/work/widgets" }, { watcher: { add }, ctx, signal: new AbortController().signal }),
		).resolves.toEqual({ ok: true })
		expect(add).toHaveBeenCalledExactlyOnceWith(
			[{ url, cwd: "/work/widgets" }],
			{ autoFix: true, mode: "all", instructions: "", origin: "explicit" },
			ctx,
			expect.any(AbortSignal),
		)
	})

	it("reports an unavailable watcher without attempting any write", async () => {
		await expect(
			watchFermentPR(
				{ url, cwd: "/work/widgets" },
				{ watcher: undefined, ctx: createContext(), signal: new AbortController().signal },
			),
		).resolves.toEqual({
			ok: false,
			reason: "PR Watch isn't available in this client; CI and review fixes won't start automatically.",
		})
	})

	it.each([
		["disabled", { enabled: false }],
		["watch-only", { autoFix: false }],
		["CI-only", { mode: "ci" as const }],
	])("rejects a returned target that is %s", async (_name, overrides) => {
		const add = vi.fn(async () => state(target(overrides), "The requested grant was not applied."))

		await expect(
			watchFermentPR(
				{ url, cwd: "/work/widgets" },
				{ watcher: { add }, ctx: createContext(), signal: new AbortController().signal },
			),
		).resolves.toEqual({ ok: false, reason: "The requested grant was not applied." })
	})

	it("returns a grant error without throwing or writing a preference", async () => {
		const add = vi.fn(async () => {
			throw new Error("Trust the checkout first")
		})

		await expect(
			watchFermentPR(
				{ url, cwd: "/work/widgets" },
				{ watcher: { add }, ctx: createContext(), signal: new AbortController().signal },
			),
		).resolves.toEqual({ ok: false, reason: "Trust the checkout first" })
		expect(add).toHaveBeenCalledOnce()
	})
})
