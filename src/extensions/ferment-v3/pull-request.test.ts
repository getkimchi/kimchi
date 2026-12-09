import { describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import type { PRWatchState, TargetState } from "../pr-watch/types.js"
import { buildPrTurnInstruction, findFermentPullRequest, watchFermentPR } from "./pull-request.js"
import type { FermentRun } from "./state.js"

const discovery = vi.hoisted(() => ({ anchor: vi.fn(), lookup: vi.fn() }))
vi.mock("../pull-request-status/command-anchor.js", () => ({ anchorDirectory: discovery.anchor }))
vi.mock("../pull-request-status/branch-status.js", () => ({ lookupBranchPullRequest: discovery.lookup }))

const run: FermentRun = {
	id: "run-1",
	objective: "Implement V3",
	trigger: "command",
	startedAt: "2026-12-09T10:00:00.000Z",
	baseline: { head: "abc", branch: "feat/ferment-v3", root: "/repo", fingerprint: "baseline" },
	phase: "opening_pr",
	switchedToAuto: true,
}

function target(overrides?: Partial<TargetState>): TargetState {
	return {
		url: "https://github.com/acme/widgets/pull/42",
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

describe("buildPrTurnInstruction", () => {
	it("requests self-review, a ready PR, and the URL without exposing the hidden turn", () => {
		const instruction = buildPrTurnInstruction(run, { prWatchAvailable: true })
		expect(instruction).toContain("Use the `open-pr` skill now")
		expect(instruction).toContain("review your own diff once")
		expect(instruction).toContain("ready for review")
		expect(instruction).toContain("Reply with the PR URL")
		expect(instruction).toContain(run.objective)
		expect(instruction).not.toContain("PR Watch isn't available")
	})

	it("tells ACP clients without PR monitoring that automatic repairs will not start", () => {
		expect(buildPrTurnInstruction(run, { prWatchAvailable: false })).toContain(
			"PR Watch isn't available in this client, so CI and review fixes won't start automatically",
		)
	})
})

describe("watchFermentPR", () => {
	it("adds the exact PR and checkout with auto-fix for CI and reviews", async () => {
		const add = vi.fn(async () => state(target()))
		const ctx = createContext()

		await expect(
			watchFermentPR(
				run,
				{ url: target().url, cwd: target().cwd },
				{
					watcher: { add },
					ctx,
					signal: new AbortController().signal,
				},
			),
		).resolves.toEqual({ ok: true })
		expect(add).toHaveBeenCalledExactlyOnceWith(
			[{ url: target().url, cwd: target().cwd }],
			{ autoFix: true, mode: "all", instructions: "" },
			ctx,
			expect.any(AbortSignal),
		)
	})

	it("reports an unavailable watcher", async () => {
		await expect(
			watchFermentPR(
				run,
				{ url: target().url, cwd: target().cwd },
				{
					watcher: undefined,
					ctx: createContext(),
					signal: new AbortController().signal,
				},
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
				run,
				{ url: target().url, cwd: target().cwd },
				{
					watcher: { add },
					ctx: createContext(),
					signal: new AbortController().signal,
				},
			),
		).resolves.toEqual({ ok: false, reason: "The requested grant was not applied." })
	})

	it("returns a grant error without throwing", async () => {
		const add = vi.fn(async () => {
			throw new Error("Trust the checkout first")
		})

		await expect(
			watchFermentPR(
				run,
				{ url: target().url, cwd: target().cwd },
				{
					watcher: { add },
					ctx: createContext(),
					signal: new AbortController().signal,
				},
			),
		).resolves.toEqual({ ok: false, reason: "Trust the checkout first" })
	})
})

describe("findFermentPullRequest", () => {
	it("uses the observed worktree directory for the settle fallback lookup", async () => {
		const signal = new AbortController().signal
		const pullRequest = {
			provider: "github" as const,
			url: target().url,
			number: 42,
			state: "open" as const,
			repository: "acme/widgets",
			host: "github.com",
			headSha: "def456",
			mergeCommitSha: null,
			mergedAt: null,
			closedAt: null,
			checkedAt: "2026-12-09T10:10:00.000Z",
		}
		discovery.anchor.mockResolvedValue("/linked/widgets")
		discovery.lookup.mockResolvedValue({ branch: "feat/ferment-v3", pullRequest })

		await expect(findFermentPullRequest("/main/widgets", "/linked/widgets/src", signal)).resolves.toEqual({
			url: pullRequest.url,
			cwd: "/linked/widgets",
			branch: "feat/ferment-v3",
			pullRequest,
		})
		expect(discovery.anchor).toHaveBeenCalledWith("/main/widgets", "/linked/widgets/src", signal, expect.any(Number))
		expect(discovery.lookup).toHaveBeenCalledExactlyOnceWith("/linked/widgets", signal)
	})
})
