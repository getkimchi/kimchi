import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { CURRENT_SESSION_VERSION, createReadToolDefinition } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext, createToolContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import type { RunOptions, RunResult } from "../agents/manager/agent-runner.js"
import { readReviewAgentMetrics, reviewAgentMetricPath } from "../review-panel/output.js"
import { parseReviewTargetArgs } from "../review-targets/parser.js"
import { resolveReviewTarget } from "../review-targets/resolve.js"
import type { ExplicitReviewRequest } from "../review-targets/types.js"
import { ReviewRunner } from "./runner.js"
import { REVIEW_WORKTREE_TESTING } from "./worktrees.js"

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" },
		stdio: ["ignore", "pipe", "pipe"],
	}).trim()
}

function refExists(root: string, ref: string): boolean {
	try {
		git(root, "rev-parse", "--verify", "--quiet", ref)
		return true
	} catch {
		return false
	}
}

async function branchTarget(root: string, contextDir: string) {
	const base = git(root, "rev-parse", "HEAD^")
	return resolveReviewTarget(parseReviewTargetArgs(["branch", "main", "--base", base]) as ExplicitReviewRequest, {
		root,
		contextDir,
	})
}

function completedRun(responseText: string): RunResult {
	return { responseText, session: { messages: [] } as unknown as RunResult["session"], aborted: false, steered: false }
}

function blockMetricArtifacts(outputDir: string): void {
	mkdirSync(join(outputDir, "state"), { recursive: true })
	writeFileSync(join(outputDir, "state", "agent-metrics"), "not a directory")
}

describe("review runner writer and worktree isolation", () => {
	let sandbox: string
	let repo: string
	let outputDir: string
	let runner: ReviewRunner | undefined

	beforeEach(() => {
		sandbox = mkdtempSync(join(tmpdir(), "review-runner-panel-test-"))
		repo = join(sandbox, "repo")
		outputDir = join(sandbox, "review-output")
		mkdirSync(repo)
		git(repo, "init", "--initial-branch=main")
		git(repo, "config", "user.name", "Reviewer Test")
		git(repo, "config", "user.email", "review@localhost")
		writeFileSync(join(repo, "file.txt"), "base\n")
		git(repo, "add", "file.txt")
		git(repo, "commit", "-m", "base")
		writeFileSync(join(repo, "file.txt"), "head\n")
		git(repo, "add", "file.txt")
		git(repo, "commit", "-m", "head")
	})

	afterEach(async () => {
		await runner?.cleanup()
		vi.restoreAllMocks()
		rmSync(sandbox, { recursive: true, force: true })
	})

	it("runs same-path temporary tests concurrently and submits under each writer ID", async () => {
		const base = git(repo, "rev-parse", "HEAD^")
		const target = await resolveReviewTarget(
			parseReviewTargetArgs(["branch", "main", "--base", base]) as ExplicitReviewRequest,
			{
				root: repo,
				contextDir: join(sandbox, "review-context"),
			},
		)
		const spawns: Array<{
			cwd?: string
			isolated?: boolean
			isolatedConfig?: boolean
			signal?: AbortSignal
			writer: string
		}> = []
		runner = await ReviewRunner.create({
			ctx: createContext({ cwd: repo, hasUI: true }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			concurrency: 2,
			execute: true,
			spawnAgent: async ({ prompt, options }): Promise<RunResult> => {
				const writer = prompt
				expect(options).not.toHaveProperty("reviewExecution")
				expect(options.toolNames).toBeUndefined()
				spawns.push({
					cwd: options.cwd,
					isolated: options.isolated,
					isolatedConfig: options.isolateProjectConfiguration,
					signal: options.signal,
					writer,
				})
				const child = createExtensionApi()
				for (const extension of options.extensionFactories ?? []) {
					if (typeof extension === "function") extension(child.api)
					else extension.factory(child.api)
				}
				expect(child.api.getAllTools().map((tool) => tool.name)).not.toContain("run_review_command")
				expect(child.api.getAllTools().map((tool) => tool.name)).not.toContain("run_review_check")
				const testPath = join(options.cwd ?? "", "focused.test.cjs")
				writeFileSync(
					testPath,
					`if (process.env.HOME !== ${JSON.stringify(process.env.HOME)}) throw new Error("HOME was isolated")\n` +
						`if (process.env.PNPM_STORE_PATH !== ${JSON.stringify(process.env.PNPM_STORE_PATH)}) throw new Error("package cache was isolated")\n` +
						`console.log(${JSON.stringify(writer)})`,
				)
				// Make the two runs overlap after both have written the same relative path.
				await new Promise((resolve) => setTimeout(resolve, 30))
				const contexts = createToolContext({ cwd: options.cwd, hasUI: false })
				const bash = child.getRegisteredTool("bash")
				const bashResult = await bash.execute(
					`bash-${writer}`,
					{ command: "node focused.test.cjs" },
					options.signal,
					undefined,
					contexts,
				)
				expect(bashResult.isError).toBeUndefined()
				const summary = child.getRegisteredTool("submit_summary")
				const submitted = await summary.execute(
					`summary-${writer}`,
					{ body: `${writer} temporary test passed`, environment_gaps: [] },
					options.signal,
					undefined,
					contexts,
				)
				expect(submitted.details).toMatchObject({ accepted: true })
				return completedRun(writer)
			},
		})
		const [one, two] = await Promise.all([
			runner.spawnReviewer({ id: "spec", prompt: "spec", type: "General-Purpose" }),
			runner.spawnReviewer({ id: "security", prompt: "security", type: "General-Purpose" }),
		])
		expect(one.worktree.path).not.toBe(two.worktree.path)
		expect(readFileSync(join(one.worktree.path, "focused.test.cjs"), "utf8")).toContain("spec")
		expect(readFileSync(join(two.worktree.path, "focused.test.cjs"), "utf8")).toContain("security")
		expect(one).not.toHaveProperty("execution")
		expect(two).not.toHaveProperty("execution")
		expect(JSON.parse(readFileSync(join(outputDir, "summary", "spec.json"), "utf8"))).toMatchObject({
			writer: "spec",
			body: "spec temporary test passed",
		})
		expect(JSON.parse(readFileSync(join(outputDir, "summary", "security.json"), "utf8"))).toMatchObject({
			writer: "security",
			body: "security temporary test passed",
		})
		expect(existsSync(join(outputDir, "summary", "final.json"))).toBe(false)
		for (const spawn of spawns) {
			expect(spawn.isolated).toBe(true)
			expect(spawn.isolatedConfig).toBe(true)
			expect(spawn.signal).toBeDefined()
			expect(spawn.cwd).toBe(one.worktree.path === spawn.cwd ? one.worktree.path : two.worktree.path)
		}
	})

	it("gives static reviewers read/search and submission tools that can read the pinned diff", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		runner = await ReviewRunner.create({
			ctx: createContext({ cwd: repo }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: false,
			spawnAgent: async ({ options }): Promise<RunResult> => {
				expect(options).not.toHaveProperty("reviewExecution")
				expect(options.toolNames).toEqual(["read", "grep", "find"])
				expect(options.additionalToolNames).toEqual(["submit_finding", "submit_summary", "submit_reply"])
				const child = createExtensionApi()
				child.api.registerTool(createReadToolDefinition(options.cwd ?? repo))
				for (const extension of options.extensionFactories ?? []) {
					if (typeof extension === "function") extension(child.api)
					else extension.factory(child.api)
				}
				expect(
					child.api
						.getAllTools()
						.map((tool) => tool.name)
						.sort(),
				).toEqual(["read", "submit_finding", "submit_reply", "submit_summary"])
				if (!target.scope.diff) throw new Error("expected pinned diff metadata")
				const toolContext = createToolContext({ cwd: options.cwd, hasUI: false })
				const diffResult = await child
					.getRegisteredTool("read")
					.execute(
						"read-pinned-diff",
						{ path: target.scope.diff.path, offset: 1, limit: 200 },
						options.signal,
						undefined,
						toolContext,
					)
				expect(JSON.stringify(diffResult.content)).toContain("-base")
				expect(JSON.stringify(diffResult.content)).toContain("+head")
				const submitted = await child
					.getRegisteredTool("submit_summary")
					.execute(
						"static-summary",
						{ body: "Static review completed", environment_gaps: [] },
						options.signal,
						undefined,
						toolContext,
					)
				expect(submitted.details).toMatchObject({ accepted: true })
				return completedRun("static")
			},
		})

		await expect(runner.spawnReviewer({ id: "spec", prompt: "static" })).resolves.toMatchObject({
			responseText: "static",
		})
		expect(JSON.parse(readFileSync(join(outputDir, "summary", "spec.json"), "utf8"))).toMatchObject({
			body: "Static review completed",
		})
	})

	it("scopes implicit mode and install approval to the review worker and its worktree", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		let received: RunOptions | undefined
		runner = await ReviewRunner.create({
			ctx: createContext({ cwd: repo }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			permissionMode: "auto",
			allowInstall: true,
			spawnAgent: async ({ options }): Promise<RunResult> => {
				received = options
				return completedRun("done")
			},
		})

		const result = await runner.spawnReviewer({ id: "spec", prompt: "spec" })

		expect(received?.permissionMode).toEqual({ mode: "auto", source: "runtime", initiatedBy: "system" })
		expect(received?.workspaceRoots).toEqual({
			checkoutRoot: result.worktree.path,
			outputRoots: [result.worktree.scratchDir],
		})
		expect(received?.userApprovals).toHaveLength(1)
		expect(received?.userApprovals?.[0]).toContain("explicitly approved dependency installation")
		expect(received?.userApprovals?.[0]).toContain(received?.cwd)
	})

	it("narrows execution and install consent per worktree setup outcome", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		let received: RunOptions | undefined
		runner = await ReviewRunner.create({
			ctx: createContext({ cwd: repo }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			permissionMode: "auto",
			allowInstall: true,
			spawnAgent: async ({ options }): Promise<RunResult> => {
				received = options
				const child = createExtensionApi()
				for (const extension of options.extensionFactories ?? []) {
					if (typeof extension === "function") extension(child.api)
					else extension.factory(child.api)
				}
				expect(child.api.getAllTools().map((tool) => tool.name)).not.toContain("bash")
				return completedRun("read-only")
			},
		})

		await runner.spawnReviewer({ id: "spec", prompt: "read-only", execute: false })

		expect(received?.toolNames).toEqual(["read", "grep", "find"])
		expect(received?.permissionMode).toBeUndefined()
		expect(received?.userApprovals).toBeUndefined()
	})

	it("rejects escaping and non-replayable absolute setup redirects at capture", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		const escapingCommand = "printf captured > ../runner-capture-escaped.txt"
		const confinedCommand = "printf captured > runner-capture-inside.txt"
		const absoluteCommand = (cwd: string) => `printf captured > ${join(cwd, "runner-capture-absolute.txt")}`
		runner = await ReviewRunner.create({
			ctx: createContext({ cwd: repo }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			spawnAgent: async ({ options }): Promise<RunResult> => {
				const child = createExtensionApi()
				for (const extension of options.extensionFactories ?? []) {
					if (typeof extension === "function") extension(child.api)
					else extension.factory(child.api)
				}
				for (const tool of options.customTools ?? []) child.api.registerTool(tool)
				const bash = child.getRegisteredTool("bash")
				const context = createToolContext({ cwd: options.cwd, hasUI: false })
				if (!options.cwd) throw new Error("Orchestrator cwd is required for the absolute redirect probe.")
				for (const command of [escapingCommand, absoluteCommand(options.cwd), confinedCommand]) {
					const result = await bash.execute(`setup-${command}`, { command }, options.signal, undefined, context)
					expect(result.isError).toBeUndefined()
				}
				return completedRun("setup captured")
			},
		})

		const result = await runner.spawnOrchestrator({ id: "orchestrator", prompt: "orchestration" })
		const absolute = absoluteCommand(result.worktree.path)
		expect(
			runner.orchestratorRecipeRejections([
				{ command: escapingCommand, cwd: "." },
				{ command: absolute, cwd: "." },
				{ command: confinedCommand, cwd: "." },
			]),
		).toEqual([
			{ command: { command: escapingCommand, cwd: "." }, reason: "unsupported_redirect" },
			{ command: { command: absolute, cwd: "." }, reason: "unsupported_redirect" },
		])
		expect(readFileSync(join(result.worktree.path, "runner-capture-inside.txt"), "utf8")).toBe("captured")
		expect(readFileSync(join(result.worktree.path, "runner-capture-absolute.txt"), "utf8")).toBe("captured")
	})

	it("gives each review role an explicit turn cap", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		const received: RunOptions[] = []
		runner = await ReviewRunner.create({
			ctx: createContext({ cwd: repo }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			spawnAgent: async ({ options }): Promise<RunResult> => {
				received.push(options)
				return completedRun("done")
			},
		})

		await runner.spawnReviewer({ id: "spec", prompt: "spec" })
		await runner.spawnFollowUp({ id: "follow-up-1", revision: "head", prompt: "follow up" })
		await runner.spawnOrchestrator({ id: "orchestrator", prompt: "orchestration" })

		expect(received.map((options) => options.maxTurns)).toEqual([80, 80, 120])
	})

	it("writes durable session headers while every lens and verifier runs in its worktree", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		const parentSessionDir = join(sandbox, "parent-sessions")
		const parentSessionFile = join(parentSessionDir, "parent.jsonl")
		mkdirSync(parentSessionDir)
		writeFileSync(
			parentSessionFile,
			`${JSON.stringify({
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "01928374-5565-7abc-8def-123456789abc",
				timestamp: "2026-05-12T10:20:30.400Z",
				cwd: repo,
			})}\n`,
		)
		const ctx = createContext({
			cwd: repo,
			sessionManager: {
				getSessionDir: () => parentSessionDir,
				getSessionFile: () => parentSessionFile,
			},
		})
		const spawns: Array<{ writer: string; cwd?: string; sessionFile?: string; sessionDir?: string }> = []
		runner = await ReviewRunner.create({
			ctx,
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			concurrency: 2,
			execute: true,
			spawnAgent: async ({ ctx: parentContext, options }): Promise<RunResult> => {
				expect(parentContext).toBe(ctx)
				const writer = options.description?.replace("Review writer ", "") ?? ""
				spawns.push({ writer, cwd: options.cwd, sessionFile: options.sessionFile, sessionDir: options.sessionDir })
				options.onToolActivity?.({
					toolName: writer === "orchestrator" ? "submit_reconciliation" : "submit_summary",
					status: "completed",
					rawOutput: { details: { accepted: true } },
				})
				return {
					...completedRun(writer),
					session: {
						messages: [
							{
								role: "assistant",
								provider: "fixture-provider",
								model: "fixture-model-a",
								usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2 },
								stopReason: "stop",
							},
							{
								role: "assistant",
								provider: "fixture-provider",
								model: "fixture-model-b",
								usage: { input: 20, output: 10, cacheRead: 6, cacheWrite: 4 },
								stopReason: "stop",
							},
						],
					} as unknown as RunResult["session"],
					turnsUsed: 4,
					maxTurns: 9,
					steered: true,
					modelUsage: [
						{
							provider: "fixture-provider",
							model: "fixture-model-a",
							usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2 },
						},
						{
							provider: "fixture-provider",
							model: "fixture-model-b",
							usage: { input: 20, output: 10, cacheRead: 6, cacheWrite: 4 },
						},
					],
				}
			},
		})

		const runs = [
			await runner.spawnReviewer({ id: "spec", prompt: "spec" }),
			await runner.spawnReviewer({ id: "standards", prompt: "standards" }),
			await runner.spawnOrchestrator({ id: "orchestrator", prompt: "orchestration" }),
		]
		const worktreePaths = runs.map((run) => run.worktree.path)
		const metrics = (await readReviewAgentMetrics(outputDir)).sort((left, right) => left.sequence - right.sequence)

		expect(spawns.map((spawn) => spawn.writer)).toEqual(["spec", "standards", "orchestrator"])
		for (const [index, spawn] of spawns.entries()) {
			expect(spawn.cwd).toBe(worktreePaths[index])
			expect(spawn.sessionDir).toBe(parentSessionDir)
			expect(dirname(spawn.sessionFile ?? "")).toBe(parentSessionDir)
			const entries = readFileSync(spawn.sessionFile ?? "", "utf8")
				.trimEnd()
				.split("\n")
				.map(
					(line) =>
						JSON.parse(line) as {
							type?: string
							id?: string
							parentSession?: string
							cwd?: string
							customType?: string
							data?: { type?: string }
						},
				)
			expect(entries).toHaveLength(2)
			expect(entries[0]).toMatchObject({ type: "session", parentSession: parentSessionFile, cwd: repo })
			expect(entries[1]).toMatchObject({
				type: "custom",
				customType: "kimchi:subagent-session",
				data: { type: `review:${spawn.writer}` },
			})
			expect(metrics[index]).toMatchObject({
				sessionId: entries[0].id,
				sessionFile: spawn.sessionFile,
				turnsUsed: 4,
				maxTurns: 9,
				aborted: false,
				steered: true,
				stopReason: "stop",
				models: [
					{
						provider: "fixture-provider",
						model: "fixture-model-a",
						usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2 },
					},
					{
						provider: "fixture-provider",
						model: "fixture-model-b",
						usage: { input: 20, output: 10, cacheRead: 6, cacheWrite: 4 },
					},
				],
			})
			expect(metrics[index]?.firstSubmittedAt).toBeDefined()
			expect(metrics[index]?.sessionId).toBe(runs[index]?.sessionId)
			expect(Date.parse(metrics[index]?.endedAt ?? "")).toBeGreaterThanOrEqual(
				Date.parse(metrics[index]?.startedAt ?? ""),
			)
			expect(metrics[index]?.durationSeconds).toBe((metrics[index]?.durationMs ?? 0) / 1000)
		}
		expect(metrics.map((metric) => metric.role)).toEqual(["lens", "lens", "orchestrator"])
		expect(metrics.map((metric) => metric.sequence)).toEqual([1, 2, 3])
		expect(new Set(metrics.map((metric) => metric.runId)).size).toBe(1)
		expect(new Set(metrics.map((metric) => reviewAgentMetricPath(outputDir, metric))).size).toBe(3)
	})

	it("records only the first accepted submission", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		runner = await ReviewRunner.create({
			ctx: createContext({ cwd: repo }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			spawnAgent: async ({ options }): Promise<RunResult> => {
				options.onToolActivity?.({
					toolName: "submit_finding",
					status: "completed",
					rawOutput: { details: { accepted: false } },
				})
				submissionTime = 20_000
				options.onToolActivity?.({
					toolName: "submit_finding",
					status: "completed",
					rawOutput: { details: { accepted: true } },
				})
				submissionTime = 30_000
				options.onToolActivity?.({
					toolName: "submit_finding",
					status: "completed",
					rawOutput: { details: { accepted: true } },
				})
				return completedRun("done")
			},
		})
		let submissionTime = 10_000
		vi.spyOn(Date, "now").mockImplementation(() => submissionTime)

		const lens = await runner.spawnReviewer({ id: "spec", prompt: "spec" })

		expect(lens.metric.firstSubmittedAt).toBe("1970-01-01T00:00:20.000Z")
	})

	it("persists child sessions under the run directory when the parent has no session file", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		const parentSessionDir = join(sandbox, "in-memory-parent")
		mkdirSync(parentSessionDir)
		const received: RunOptions[] = []
		runner = await ReviewRunner.create({
			ctx: createContext({
				cwd: repo,
				sessionManager: { getSessionDir: () => parentSessionDir, getSessionFile: () => undefined },
			}),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			spawnAgent: async ({ options }): Promise<RunResult> => {
				received.push(options)
				return completedRun("done")
			},
		})

		const results = [
			await runner.spawnReviewer({ id: "spec", prompt: "spec" }),
			await runner.spawnOrchestrator({ id: "orchestrator", prompt: "orchestration" }),
		]

		const sessionDir = join(outputDir, "state", "sessions")
		expect(received).toHaveLength(2)
		for (const result of results) {
			expect(result.metric.sessionId).toEqual(expect.any(String))
			expect(result.metric.sessionFile).toEqual(expect.any(String))
			expect(result.sessionFile).toBe(result.metric.sessionFile)
			expect(existsSync(result.sessionFile ?? "")).toBe(true)
		}
		for (const options of received) {
			expect(options.sessionDir).toBe(sessionDir)
			expect(dirname(options.sessionFile ?? "")).toBe(sessionDir)
			const header = JSON.parse(readFileSync(options.sessionFile ?? "", "utf8").split("\n")[0])
			expect(header).toMatchObject({ type: "session", cwd: repo })
			expect(header).not.toHaveProperty("parentSession")
		}
		expect(readdirSync(parentSessionDir)).toEqual([])
	})

	it("uses the run session directory when a fresh parent's allocated file is not flushed yet", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		const parentSessionDir = join(sandbox, "fresh-parent")
		const parentSessionFile = join(parentSessionDir, "allocated.jsonl")
		mkdirSync(parentSessionDir)
		const received: RunOptions[] = []
		runner = await ReviewRunner.create({
			ctx: createContext({
				cwd: repo,
				sessionManager: { getSessionDir: () => parentSessionDir, getSessionFile: () => parentSessionFile },
			}),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			spawnAgent: async ({ options }): Promise<RunResult> => {
				received.push(options)
				return completedRun("done")
			},
		})

		await expect(runner.spawnReviewer({ id: "spec", prompt: "spec" })).resolves.toMatchObject({
			responseText: "done",
		})
		expect(received).toHaveLength(1)
		const sessionDir = join(outputDir, "state", "sessions")
		expect(received[0].sessionDir).toBe(sessionDir)
		expect(dirname(received[0].sessionFile ?? "")).toBe(sessionDir)
		expect(existsSync(received[0].sessionFile ?? "")).toBe(true)
		expect(existsSync(parentSessionFile)).toBe(false)
		expect(readdirSync(parentSessionDir)).toEqual([])
	})

	it("continues in memory and logs when child session preparation fails", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
		let received: RunOptions | undefined
		const missingSessionDir = join(sandbox, "missing", "sessions")
		const parentSessionFile = join(sandbox, "parent.jsonl")
		writeFileSync(parentSessionFile, '{"type":"session"}\n')
		runner = await ReviewRunner.create({
			ctx: createContext({
				cwd: repo,
				sessionManager: {
					getSessionDir: () => missingSessionDir,
					getSessionFile: () => parentSessionFile,
				},
			}),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			spawnAgent: async ({ options }): Promise<RunResult> => {
				received = options
				return completedRun("continued")
			},
		})

		await expect(runner.spawnReviewer({ id: "spec", prompt: "spec" })).resolves.toMatchObject({
			responseText: "continued",
		})
		expect(received).not.toHaveProperty("sessionFile")
		expect(received).not.toHaveProperty("sessionDir")
		expect(warning).toHaveBeenCalledOnce()
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("Continuing without a persisted transcript"))
	})

	it("returns a successful agent result when metric persistence fails", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
		runner = await ReviewRunner.create({
			ctx: createContext({ cwd: repo }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			spawnAgent: async () => completedRun("successful despite metrics"),
		})
		blockMetricArtifacts(outputDir)

		await expect(runner.spawnReviewer({ id: "spec", prompt: "spec" })).resolves.toMatchObject({
			responseText: "successful despite metrics",
		})
		expect(warning).toHaveBeenCalledOnce()
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("Could not save metrics for spec attempt 1"))
		expect(String(warning.mock.calls[0]?.[0]).length).toBeLessThan(240)
	})

	it("rethrows the original spawn error when metric persistence also fails", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
		const original = new Error("original spawn failure")
		runner = await ReviewRunner.create({
			ctx: createContext({ cwd: repo }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			spawnAgent: async () => {
				throw original
			},
		})
		blockMetricArtifacts(outputDir)

		await expect(runner.spawnReviewer({ id: "spec", prompt: "spec" })).rejects.toBe(original)
		expect(warning).toHaveBeenCalledOnce()
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("Could not save metrics for spec attempt 1"))
	})

	it("rejects duplicate writer runs and finishes cancellation before worktree cleanup", async () => {
		const base = git(repo, "rev-parse", "HEAD^")
		const target = await resolveReviewTarget(
			parseReviewTargetArgs(["branch", "main", "--base", base]) as ExplicitReviewRequest,
			{
				root: repo,
				contextDir: join(sandbox, "review-context"),
			},
		)
		let started = () => {}
		const spawnStarted = new Promise<void>((resolve) => {
			started = resolve
		})
		let agentFinished = false
		let worktreePath = ""
		runner = await ReviewRunner.create({
			ctx: createContext({ cwd: repo }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			spawnAgent: async ({ options }): Promise<RunResult> => {
				worktreePath = options.cwd ?? ""
				started()
				if (!options.signal) throw new Error("expected a cancellation signal")
				await new Promise<void>((_resolve, reject) => {
					options.signal?.addEventListener("abort", () => reject(options.signal?.reason ?? new Error("cancelled")), {
						once: true,
					})
				}).catch((error) => {
					agentFinished = true
					throw error
				})
				throw new Error("unreachable")
			},
		})
		const active = runner.spawnReviewer({ id: "spec", prompt: "spec" })
		await spawnStarted
		await expect(runner.spawnReviewer({ id: "spec", prompt: "duplicate" })).rejects.toThrow("already active")
		const cleanup = runner.cleanup()
		expect(runner.cleanup()).toBe(cleanup)
		await expect(active).rejects.toThrow()
		await cleanup
		expect(agentFinished).toBe(true)
		expect(existsSync(worktreePath)).toBe(false)
		const metrics = await readReviewAgentMetrics(outputDir)
		expect(metrics).toHaveLength(1)
		expect(metrics[0]).toMatchObject({
			writer: "spec",
			role: "lens",
			error: "Review runner cleanup requested",
		})
	})

	it("settles a writing lens process before external-abort worktree cleanup", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		const controller = new AbortController()
		const readyMarker = join(sandbox, "lens-ready")
		const outcomePath = join(sandbox, "lens-outcome.json")
		let lateFile = ""
		let runDir = ""
		runner = await ReviewRunner.create({
			ctx: createContext({ cwd: repo }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			signal: controller.signal,
			execute: true,
			spawnAgent: async ({ options }): Promise<RunResult> => {
				const checkout = options.cwd ?? ""
				lateFile = join(checkout, "late-write.txt")
				runDir = runner?.worktrees.runDir ?? ""
				const child = spawn(
					process.execPath,
					[
						"-e",
						`const fs = require("node:fs");
const [checkout, ready, outcome, manifest] = process.argv.slice(1);
const keepAlive = setInterval(() => {}, 1000);
process.on("SIGTERM", () => {
  const deadline = Date.now() + 500;
  const poll = setInterval(() => {
    if (fs.existsSync(manifest) && Date.now() < deadline) return;
    clearInterval(poll);
    const state = { checkoutPresent: fs.existsSync(checkout), manifestPresent: fs.existsSync(manifest) };
    fs.mkdirSync(checkout, { recursive: true });
    fs.writeFileSync(checkout + "/late-write.txt", "lens settled after abort");
    fs.writeFileSync(outcome, JSON.stringify(state));
    clearInterval(keepAlive);
    process.exit(0);
  }, 10);
});
fs.writeFileSync(ready, "ready");`,
						checkout,
						readyMarker,
						outcomePath,
						join(runDir, REVIEW_WORKTREE_TESTING.MANIFEST),
					],
					{ stdio: "ignore" },
				)
				return new Promise<RunResult>((_resolve, reject) => {
					const stop = () => child.kill("SIGTERM")
					options.signal?.addEventListener("abort", stop, { once: true })
					child.once("error", reject)
					child.once("close", () => {
						options.signal?.removeEventListener("abort", stop)
						reject(options.signal?.reason ?? new Error("Lens process exited before cancellation"))
					})
					if (options.signal?.aborted) stop()
				})
			},
		})
		const active = runner.spawnReviewer({ id: "spec", prompt: "spec" })
		void active.catch(() => {})
		const deadline = Date.now() + 5_000
		while (!existsSync(readyMarker)) {
			if (Date.now() > deadline) throw new Error("Timed out starting the lens process")
			await new Promise((resolve) => setTimeout(resolve, 10))
		}
		controller.abort(new Error("External review cancellation"))
		const cleanup = runner.cleanup()
		await expect(active).rejects.toThrow()
		await cleanup

		const outcome = JSON.parse(readFileSync(outcomePath, "utf8")) as {
			checkoutPresent: boolean
			manifestPresent: boolean
		}
		expect(outcome).toEqual({ checkoutPresent: true, manifestPresent: true })
		expect(existsSync(lateFile)).toBe(false)
		expect(existsSync(runDir)).toBe(false)
	})

	it("does not wrap up again when an accepted summary was projected away by compaction", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		const resumeAgent = vi.fn(async () => completedRun("unexpected wrap-up"))
		runner = await ReviewRunner.create({
			ctx: createContext({ cwd: repo }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			resumeAgent,
			spawnAgent: async ({ options }): Promise<RunResult> => {
				options.onToolActivity?.({
					toolName: "submit_summary",
					status: "completed",
					rawOutput: { details: { accepted: true } },
				})
				return { ...completedRun("done"), aborted: true, abortReason: "max_turns" }
			},
		})

		const result = await runner.spawnReviewer({ id: "spec", prompt: "spec" })

		expect(resumeAgent).not.toHaveBeenCalled()
		expect(result).toMatchObject({ aborted: true, abortReason: "max_turns" })
		expect(result.metric).toMatchObject({ aborted: true, abortReason: "max_turns" })
	})

	it("keeps static turn-limit continuations from requesting execution gaps", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		let continuationPrompt = ""
		runner = await ReviewRunner.create({
			ctx: createContext({ cwd: repo }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: false,
			resumeAgent: async (session, prompt) => {
				continuationPrompt = prompt
				return { ...completedRun("wrapped statically"), session }
			},
			spawnAgent: async (): Promise<RunResult> => ({
				...completedRun("turn limited"),
				aborted: true,
				abortReason: "max_turns",
			}),
		})

		await runner.spawnReviewer({ id: "spec", prompt: "spec" })

		expect(continuationPrompt).toContain("including only genuine static-review environment gaps")
		expect(continuationPrompt).toContain("Execution is unavailable by design")
		expect(continuationPrompt).toContain("no per-lens execution gaps are expected")
	})

	it("cleans both runtimes and preserves max-turn and usage data through wrap-up", async () => {
		const target = await branchTarget(repo, join(sandbox, "review-context"))
		const initialCleanup = vi.fn()
		const resumeCleanup = vi.fn()
		runner = await ReviewRunner.create({
			ctx: createContext({ cwd: repo }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			resumeAgent: async (session, _prompt, options) => {
				options?.onRuntimeCleanupRegistered?.(resumeCleanup)
				return {
					...completedRun("wrapped"),
					session,
					turnsUsed: 2,
					aborted: false,
					modelUsage: [
						{ provider: "fixture", model: "model-b", usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 } },
					],
				}
			},
			spawnAgent: async ({ options }): Promise<RunResult> => {
				options.onRuntimeCleanupRegistered?.(initialCleanup)
				return {
					...completedRun("turn limited"),
					aborted: true,
					abortReason: "max_turns",
					turnsUsed: 1,
					modelUsage: [
						{ provider: "fixture", model: "model-a", usage: { input: 5, output: 3, cacheRead: 0, cacheWrite: 0 } },
					],
				}
			},
		})

		const result = await runner.spawnReviewer({ id: "spec", prompt: "spec" })

		expect(result).toMatchObject({
			responseText: "wrapped",
			aborted: false,
			abortReason: "max_turns",
			wrappedUp: true,
			turnsUsed: 3,
		})
		expect(result.metric).toMatchObject({
			aborted: false,
			abortReason: "max_turns",
			wrappedUp: true,
			turnsUsed: 3,
		})
		expect(result.metric.models).toEqual([
			{ provider: "fixture", model: "model-a", usage: { input: 5, output: 3, cacheRead: 0, cacheWrite: 0 } },
			{ provider: "fixture", model: "model-b", usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 } },
		])
		expect(initialCleanup).toHaveBeenCalledOnce()
		expect(resumeCleanup).toHaveBeenCalledOnce()
	})

	it("releases the target when runner validation fails before pool creation", async () => {
		writeFileSync(join(repo, "file.txt"), "working tree\n")
		const target = await resolveReviewTarget(parseReviewTargetArgs(["working-tree"]) as ExplicitReviewRequest, {
			root: repo,
			contextDir: join(sandbox, "review-context"),
		})
		const snapshotRef = target.scope.pinned.snapshotRef ?? ""
		expect(snapshotRef).not.toBe("")
		try {
			await expect(
				ReviewRunner.create({
					ctx: createContext({ cwd: repo }),
					pi: createExtensionApi().api,
					target,
					outputDir,
					rootDir: join(sandbox, "worktrees"),
					writerLimit: 0,
				}),
			).rejects.toThrow("Review writer limit")
			expect(refExists(repo, snapshotRef)).toBe(false)
		} finally {
			await target.cleanup()
		}
	})
})
