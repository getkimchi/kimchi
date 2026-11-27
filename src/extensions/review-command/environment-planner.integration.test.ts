import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { SettingsManager } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import * as agentManager from "../agents/manager/agent-runner.js"
import {
	cleanupReviewCommandEnvironment,
	REVIEW_COMMAND_ENVIRONMENT_TESTING,
	wrapReviewCommandEnvironment,
} from "../review-runner/boundary-environment.js"
import type { ReviewExecutionController } from "../review-runner/execution.js"
import {
	createReviewWorktreePool,
	DEFAULT_REVIEW_ENVIRONMENT_PLANNING,
	type ReviewEnvironmentCandidate,
	type ReviewNetworkBoundary,
} from "../review-runner/index.js"
import { parseReviewTargetArgs } from "../review-targets/parser.js"
import { resolveReviewTarget } from "../review-targets/resolve.js"
import type { ExplicitReviewRequest, ResolvedReviewTarget } from "../review-targets/types.js"
import {
	createReviewEnvironmentPlanner,
	REVIEW_ENVIRONMENT_PLANNER_TESTING,
	type ReviewEnvironmentPlannerRequest,
} from "./environment-planner.js"
import { readTrustedReviewSettings } from "./settings.js"

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" },
		stdio: ["ignore", "pipe", "pipe"],
	}).trim()
}

function detection(cacheProbe = true) {
	const candidate: ReviewEnvironmentCandidate = {
		id: "store",
		locateCommand: ["fixture-locate", "--print-store"],
		purpose: "Offline immutable dependency objects.",
		evidence: { file: "dependency.lock", reason: "The lockfile identifies reusable dependency objects." },
		env: { DEPENDENCY_STORE: "${cache:store}" },
		...(cacheProbe
			? {
					probe: {
						id: "cache-readable",
						argv: [process.execPath, "-e", "require('node:fs').accessSync(process.env.DEPENDENCY_STORE)"],
						cwd: ".",
						timeoutMs: 5000,
						required: true,
					},
				}
			: {}),
	}
	return { schema_version: "review-environment-detection/v2", candidates: [candidate] }
}

describe("review environment planner integration", () => {
	let sandbox: string
	let repo: string
	let contextDir: string
	let agentDir: string
	let projectSettings: string
	let cache: string
	let worktreeRoot: string
	let baseSha: string
	const boundary: ReviewNetworkBoundary = {
		kind: "sandbox-exec",
		wrap: (command, _worktree, options) => {
			if (!options?.environment) return command
			const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
			const assignments = Object.entries(options.environment)
				.filter((entry): entry is [string, string] => entry[1] !== undefined)
				.map(([name, value]) => quote(`${name}=${value}`))
				.join(" ")
			return `/usr/bin/env -i ${assignments}${assignments ? " " : ""}/bin/sh -c ${quote(command)}`
		},
		wrapArgv: (_worktree, argv) => ({ executable: "/usr/bin/env", args: [...argv] }),
	}

	beforeEach(() => {
		sandbox = realpathSync(mkdtempSync(join(tmpdir(), "review-environment-planner-integration-")))
		repo = join(sandbox, "repo")
		contextDir = join(sandbox, "review-context")
		agentDir = join(sandbox, "user-agent")
		projectSettings = join(repo, ".pi", "settings.json")
		cache = join(sandbox, "shared-cache")
		worktreeRoot = join(sandbox, "worktrees")
		for (const path of [repo, agentDir, cache, join(repo, ".pi")]) mkdirSync(path, { recursive: true })
		git(repo, "init", "--initial-branch=main")
		git(repo, "config", "user.name", "Planner Test")
		git(repo, "config", "user.email", "planner@localhost")
		writeFileSync(join(repo, "dependency.lock"), "base\n")
		writeFileSync(
			projectSettings,
			`${JSON.stringify({ review: { checks: [{ id: "project-check", kind: "test", command: "true" }] } }, null, 2)}\n`,
		)
		git(repo, "add", "dependency.lock", ".pi/settings.json")
		git(repo, "commit", "-m", "base")
		baseSha = git(repo, "rev-parse", "HEAD")
		writeFileSync(join(repo, "dependency.lock"), "head\n")
		git(repo, "add", "dependency.lock")
		git(repo, "commit", "-m", "head")
		writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify({ theme: "unchanged" }, null, 2)}\n`)
	})

	afterEach(() => {
		vi.restoreAllMocks()
		for (const [command, path] of REVIEW_COMMAND_ENVIRONMENT_TESTING.pendingTransports) {
			if (path.startsWith(sandbox)) cleanupReviewCommandEnvironment(command)
		}
		rmSync(sandbox, { recursive: true, force: true })
	})

	async function target(): Promise<ResolvedReviewTarget> {
		return resolveReviewTarget(parseReviewTargetArgs(["branch", "main", "--base", baseSha]) as ExplicitReviewRequest, {
			root: repo,
			contextDir,
		})
	}

	function request(
		resolvedTarget: ResolvedReviewTarget,
		outputDir: string,
		manager: SettingsManager,
		ctx: ExtensionContext,
		mode: "local" | "headless" = "local",
	): ReviewEnvironmentPlannerRequest {
		const { api } = createExtensionApi()
		api.getSettings = () => manager.getSettings()
		const settings = readTrustedReviewSettings(api, manager)
		return {
			ctx,
			pi: api,
			target: resolvedTarget,
			outputDir,
			rootDir: worktreeRoot,
			environment: settings.environment,
			environmentPlanning: settings.environmentPlanning,
			environmentValidationGaps: settings.environmentGaps,
			executionPolicy: { mode, networkBoundary: boundary },
		}
	}

	function locator(cachePath: string) {
		return vi.fn(async () => ({
			path: cachePath,
			executable: { path: "/trusted/locator", mtimeMs: 1, size: 10 },
		}))
	}

	function identity() {
		return vi.fn(async () => ({ path: "/trusted/locator", mtimeMs: 1, size: 10 }))
	}

	const selectFiles = async () => ({ schema_version: "review-environment-evidence/v2", files: ["dependency.lock"] })

	it("owns and cleans detector transports inside the planning run", async () => {
		const outputDir = join(sandbox, "planning-run")
		const transportRoot = join(outputDir, "state", "environment-detection", "coordinator-env")
		let command: string | undefined
		vi.spyOn(agentManager, "runAgent").mockImplementation(async (...args) => {
			const execution = args[3].reviewExecution
			if (!execution) throw new Error("The detector did not provide an execution-boundary worktree")
			// This spy observes the richer controller passed by detectWithAgent, while
			// the generic agent interface deliberately exposes only permission policy.
			const { worktree } = execution as ReviewExecutionController
			expect(worktree.transportDir).toBe(transportRoot)
			command = wrapReviewCommandEnvironment(worktree, "true", { DETECTOR_VALUE: "temporary" })
			const path = [...REVIEW_COMMAND_ENVIRONMENT_TESTING.pendingTransports.values()].at(-1)
			expect(path).toBeDefined()
			expect(dirname(path ?? "")).toBe(transportRoot)
			expect(existsSync(transportRoot)).toBe(true)
			return { aborted: false, responseText: "{}" } as Awaited<ReturnType<typeof agentManager.runAgent>>
		})
		const ctx = createContext({ cwd: repo })
		const { api } = createExtensionApi()
		try {
			const response = await REVIEW_ENVIRONMENT_PLANNER_TESTING.detectWithAgent(
				{ repository: repo, files: ["dependency.lock"], baseSha, sources: [], signal: new AbortController().signal },
				{ ctx, pi: api, outputDir, planning: DEFAULT_REVIEW_ENVIRONMENT_PLANNING, phase: "evidence" },
			)
			expect(response).toEqual({})
			if (!command) throw new Error("The detector did not create its transport")
			cleanupReviewCommandEnvironment(command)
			expect(existsSync(transportRoot)).toBe(false)
		} finally {
			if (command) cleanupReviewCommandEnvironment(command)
		}
	})

	it("asks once, persists allow globally, proves a real trial and reviewer worktree, then asks nothing", async () => {
		const projectBefore = readFileSync(projectSettings, "utf8")
		const select = vi.fn(async (_title: string, options: string[]) => options[0])
		const ctx = createContext({ cwd: repo, hasUI: true, ui: { select } })
		const resolvedTarget = await target()
		const outputDir = join(sandbox, "review-output-first")
		const first = await createReviewEnvironmentPlanner(SettingsManager.create(repo, agentDir), agentDir, {
			selectFiles,
			detect: vi.fn(async () => detection()),
			locate: locator(cache),
			identify: identity(),
		})(request(resolvedTarget, outputDir, SettingsManager.create(repo, agentDir), ctx))
		expect(select, readFileSync(join(outputDir, "state", "environment-plan.json"), "utf8")).toHaveBeenCalledTimes(1)
		expect(select.mock.calls[0][0]).toContain(JSON.stringify(["fixture-locate", "--print-store"]))
		expect(select.mock.calls[0][0]).toContain(cache)
		expect(first.environment.caches[0]).toMatchObject({ id: "auto-store", path: cache })
		expect(readFileSync(projectSettings, "utf8")).toBe(projectBefore)
		const persisted = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))
		expect(persisted.review.environment.caches).toHaveLength(1)
		expect(persisted.theme).toBe("unchanged")
		const plan = JSON.parse(readFileSync(join(outputDir, "state", "environment-plan.json"), "utf8"))
		expect(plan.candidates[0]).toMatchObject({ status: "approved-now", probeStatus: "passed" })

		const reviewPool = await createReviewWorktreePool({
			target: resolvedTarget,
			outputDir,
			rootDir: worktreeRoot,
			environment: first.environment,
			executionPolicy: { mode: "local", networkBoundary: boundary },
		})
		try {
			const reviewer = await reviewPool.getWorktree("spec")
			expect(reviewer.environment?.resolvedCaches).toContainEqual(
				expect.objectContaining({ id: "auto-store", path: cache }),
			)
			expect(reviewer.environment?.probes).toContainEqual(
				expect.objectContaining({ id: "cache-readable", status: "passed" }),
			)
			expect(reviewer.env.DEPENDENCY_STORE).toBe(cache)
			expect(reviewer.readOnlyCachePaths).toEqual([cache])
		} finally {
			await reviewPool.cleanup()
		}

		const outputSecond = join(sandbox, "review-output-second")
		const secondTarget = await target()
		try {
			const manager = SettingsManager.create(repo, agentDir)
			const second = await createReviewEnvironmentPlanner(manager, agentDir, {
				selectFiles,
				detect: vi.fn(async () => detection()),
				locate: locator(cache),
				identify: identity(),
			})(request(secondTarget, outputSecond, manager, ctx))
			expect(select).toHaveBeenCalledTimes(1)
			const secondPlan = JSON.parse(readFileSync(join(outputSecond, "state", "environment-plan.json"), "utf8"))
			expect(secondPlan.detectionCache).toBe("hit")
			expect(secondPlan.candidates[0].status).toBe("already-approved")
			expect(second.environment.caches).toHaveLength(1)
		} finally {
			await secondTarget.cleanup()
		}
	}, 30_000)

	it("persists no as a decline and does not ask again", async () => {
		const select = vi.fn(async (_title: string, options: string[]) => options[2])
		const ctx = createContext({ cwd: repo, hasUI: true, ui: { select } })
		const resolvedTarget = await target()
		const manager = SettingsManager.create(repo, agentDir)
		const overrides = {
			selectFiles,
			detect: vi.fn(async () => detection(false)),
			locate: locator(cache),
			identify: identity(),
			trial: vi.fn(async () => ({ passed: true, note: "validation only" })),
		}
		await createReviewEnvironmentPlanner(
			manager,
			agentDir,
			overrides,
		)(request(resolvedTarget, join(sandbox, "declined-first"), manager, ctx))
		expect(select).toHaveBeenCalledTimes(1)
		const declinedManager = SettingsManager.create(repo, agentDir)
		await createReviewEnvironmentPlanner(
			declinedManager,
			agentDir,
			overrides,
		)(request(resolvedTarget, join(sandbox, "declined-second"), declinedManager, ctx))
		expect(select).toHaveBeenCalledTimes(1)
		const global = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))
		expect(global.review.environment.declines).toEqual([{ repository: repo, path: cache }])
		const receipt = JSON.parse(readFileSync(join(sandbox, "declined-second", "state", "environment-plan.json"), "utf8"))
		expect(receipt.candidates[0].status).toBe("declined")
		await resolvedTarget.cleanup()
	})

	it("turns an unanswered question into a timeout gap without writing settings", async () => {
		const before = readFileSync(join(agentDir, "settings.json"), "utf8")
		const select = vi.fn(
			(_title: string, _options: string[], opts?: { signal?: AbortSignal }) =>
				new Promise<string | undefined>((_resolve, reject) => {
					const signal = opts?.signal
					if (!signal) return
					signal.addEventListener("abort", () => reject(signal.reason), { once: true })
				}),
		)
		const ctx = createContext({ cwd: repo, hasUI: true, ui: { select } })
		const resolvedTarget = await target()
		const manager = SettingsManager.create(repo, agentDir)
		const plannedRequest = request(resolvedTarget, join(sandbox, "timed-out"), manager, ctx)
		plannedRequest.environmentPlanning = { ...DEFAULT_REVIEW_ENVIRONMENT_PLANNING, questionTimeoutMs: 5 }
		const result = await createReviewEnvironmentPlanner(manager, agentDir, {
			selectFiles,
			detect: vi.fn(async () => detection(false)),
			locate: locator(cache),
			identify: identity(),
			trial: vi.fn(async () => ({ passed: true, note: "validation only" })),
		})(plannedRequest)
		expect(select).toHaveBeenCalledTimes(1)
		expect(result.environment.caches).toEqual([])
		expect(result.gaps).toContainEqual(expect.objectContaining({ kind: "environment_approval_timeout" }))
		expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toBe(before)
		await resolvedTarget.cleanup()
	})

	it("never prompts non-interactively and gives a one-step approval hint", async () => {
		const select = vi.fn()
		const ctx = createContext({ cwd: repo, hasUI: false, ui: { select } })
		const resolvedTarget = await target()
		const manager = SettingsManager.create(repo, agentDir)
		const detect = vi.fn(async () => detection(false))
		const locate = locator(cache)
		const result = await createReviewEnvironmentPlanner(manager, agentDir, {
			detect,
			locate,
			identify: identity(),
		})(request(resolvedTarget, join(sandbox, "headless"), manager, ctx, "headless"))
		expect(select).not.toHaveBeenCalled()
		expect(detect).not.toHaveBeenCalled()
		expect(locate).not.toHaveBeenCalled()
		expect(result.gaps).toContainEqual(
			expect.objectContaining({
				kind: "environment_planning_unavailable",
				note: expect.stringContaining("Run /review interactively once"),
			}),
		)
		expect(result.environment.caches).toEqual([])
		await resolvedTarget.cleanup()
	})
})
