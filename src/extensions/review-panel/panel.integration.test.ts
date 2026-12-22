import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type ToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai"
import { type AgentSession, CURRENT_SESSION_VERSION, ModelRuntime } from "@earendil-works/pi-coding-agent"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { customReviewLensFixture } from "../__mocks__/review-lenses.js"
import { runAgent } from "../agents/manager/agent-runner.js"
import { registerAgents } from "../agents/personas/agent-types.js"
import { DEFAULT_CONFIG } from "../permissions/constants.js"
import { registerPermissionPolicySource } from "../permissions/policy-source-registry.js"
import { reviewWorktreeScratchDir } from "../review-runner/index.js"
import type { ReviewFindingPriority } from "../review-submit/store.js"
import { GitCommandError } from "../review-targets/git.js"
import { parseReviewTargetArgs } from "../review-targets/parser.js"
import { resolveReviewTarget } from "../review-targets/resolve.js"
import type { ExplicitReviewRequest, ResolvedReviewTarget } from "../review-targets/types.js"
import { resolveReviewPanel } from "./lenses.js"
import {
	type ReviewOrchestrationState,
	ReviewOrchestrationStore,
	type ReviewSetupState,
	readReviewOrchestrationState,
	readReviewSetupState,
} from "./orchestration-state.js"
import { readReviewAgentMetrics, reviewPanelPaths } from "./output.js"
import { runReviewPanel, wrapUpReviewPanel } from "./panel.js"
import { createInitialPanelState, ReviewPanelStateStore } from "./state.js"
import type {
	ReviewOrchestrationProgress,
	ReviewPanelProgress,
	ReviewPanelRestoredProgress,
	RunReviewPanelOptions,
} from "./types.js"

vi.mock("../env.js", () => ({ detectEnv: vi.fn().mockResolvedValue({ os: "linux", shell: "bash" }) }))
vi.mock("../agents/prompt/prompts.js", () => ({
	buildAgentPrompt: vi.fn().mockReturnValue("System prompt text"),
	formatTokenBudget: vi.fn().mockImplementation((n: number) => String(n)),
}))
vi.mock("../agents/prompt/skill-loader.js", () => ({
	listAvailableSkillNames: vi.fn().mockReturnValue([]),
	preloadSkills: vi.fn().mockReturnValue([]),
}))
vi.mock("../agents/prompt/brief-skill-loader.js", () => ({
	scanBriefSkills: vi.fn().mockResolvedValue({ available: [], matched: [] }),
	renderBriefSkillBlock: vi.fn().mockReturnValue(""),
}))
vi.mock("../agents/prompt/context.js", () => ({
	buildParentContext: vi.fn().mockReturnValue(undefined),
	extractText: vi.fn().mockImplementation((content: unknown) => (typeof content === "string" ? content : "")),
}))
vi.mock("../memory/memory.js", () => ({
	buildMemoryBlock: vi.fn().mockReturnValue(""),
	buildReadOnlyMemoryBlock: vi.fn().mockReturnValue(""),
}))
vi.mock("../prompt-construction/context-files.js", () => ({ loadProjectContextFiles: vi.fn().mockReturnValue([]) }))
vi.mock("../telemetry/index.js", () => ({ default: vi.fn().mockReturnValue(() => {}) }))
vi.mock("../../config.js", () => ({
	readTelemetryConfig: vi.fn().mockReturnValue({ enabled: false }),
	resolveEndpoints: vi.fn(() => ({ platformApiUrl: "https://policy.test" })),
	loadConfig: vi.fn(() => ({})),
}))
vi.mock("../orchestration/model-registry/guidelines/guidelines-resolver.js", () => ({
	buildRoleGuidelinesSection: vi.fn().mockReturnValue(""),
}))
vi.mock("../auto-model/index.js", () => ({ createAutoModelRoutingExtension: vi.fn(() => () => {}) }))
vi.mock("./resources.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./resources.js")>()),
	readReviewResources: vi.fn().mockReturnValue({ cpus: 8, memoryBytes: 16 * 1024 ** 3 }),
}))

const model: Model<Api> = {
	id: "panel-scripted",
	name: "Panel Scripted",
	api: "openai-completions",
	provider: "panel-scripted-provider",
	baseUrl: "http://localhost",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8192,
}

interface ScriptTurn {
	text?: string
	toolCalls?: Array<{ name: string; arguments: ToolCall["arguments"] }>
	delayMs?: number
	omitStopReason?: boolean
}
interface ScriptCall {
	agent: string
	turn: number
	context: TranscriptContext
}
type PanelScript = (call: ScriptCall) => ScriptTurn | Promise<ScriptTurn>
type CandidateFinding = ReturnType<typeof panelFinding> & { id: string }

function baseMessage(): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	}
}

function pushResponse(
	stream: ReturnType<typeof createAssistantMessageEventStream>,
	turn: ScriptTurn,
	aborted: boolean,
): void {
	const partial = baseMessage()
	stream.push({ type: "start", partial })
	if (aborted) {
		stream.push({
			type: "error",
			reason: "aborted",
			error: { ...partial, stopReason: "aborted", errorMessage: "script cancelled" } as AssistantMessage,
		})
		return
	}
	const content: AssistantMessage["content"] = []
	let contentIndex = 0
	if (turn.text) {
		stream.push({ type: "text_start", contentIndex, partial })
		const withText = { ...partial, content: [{ type: "text" as const, text: turn.text }] }
		stream.push({ type: "text_delta", contentIndex, delta: turn.text, partial: withText })
		stream.push({ type: "text_end", contentIndex, content: turn.text, partial: withText })
		content.push({ type: "text", text: turn.text })
		contentIndex += 1
	}
	for (const call of turn.toolCalls ?? []) {
		const toolCall = {
			type: "toolCall" as const,
			id: `script-call-${contentIndex}-${call.name}`,
			name: call.name,
			arguments: call.arguments,
		}
		stream.push({ type: "toolcall_start", contentIndex, partial })
		stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: { ...partial, content: [toolCall] } })
		content.push(toolCall)
		contentIndex += 1
	}
	const final = {
		...partial,
		content,
		stopReason: (turn.toolCalls?.length ? "toolUse" : "stop") as AssistantMessage["stopReason"],
	}
	if (turn.omitStopReason) Reflect.deleteProperty(final, "stopReason")
	stream.push({ type: "done", reason: turn.toolCalls?.length ? "toolUse" : "stop", message: final })
}

function pushProviderError(stream: ReturnType<typeof createAssistantMessageEventStream>, error: unknown): void {
	const partial = baseMessage()
	stream.push({ type: "start", partial })
	stream.push({
		type: "error",
		reason: "error",
		error: { ...partial, stopReason: "error", errorMessage: error instanceof Error ? error.message : String(error) },
	})
}

function waitForDelay(milliseconds: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve()
	return new Promise((resolve) => {
		const timer = setTimeout(done, milliseconds)
		function done() {
			clearTimeout(timer)
			signal?.removeEventListener("abort", done)
			resolve()
		}
		signal?.addEventListener("abort", done, { once: true })
	})
}

function agentName(context: TranscriptContext): string {
	const serialized = JSON.stringify(context.messages)
	if (serialized.includes("You are the review orchestrator")) return "orchestrator"
	const followUp = /FOLLOW_UP_TEST ([1-3])/.exec(serialized)
	if (followUp) return `follow-up-${followUp[1]}`
	const match = /REVIEW_LENS ([a-z][a-z0-9-]{0,31})/.exec(serialized)
	if (!match) throw new Error(`Scripted provider could not identify the child prompt: ${serialized.slice(0, 500)}`)
	return match[1]
}

function panelFinding(description: string, suggestion = "Add the missing guard and cover the changed path.") {
	return {
		path: "value.ts",
		line: 2,
		title: "Scripted review finding",
		description,
		explanation: `Static inspection of the pinned value.ts change supports this finding: ${description}`,
		suggestion,
		priority: "P2" as ReviewFindingPriority,
		type: "bug" as const,
	}
}

function toolJson(context: TranscriptContext, name: string): unknown[] {
	const values: unknown[] = []
	for (const message of context.messages) {
		if (message.role !== "toolResult" || message.toolName !== name) continue
		for (const part of message.content) {
			if (part.type !== "text") continue
			try {
				values.push(JSON.parse(part.text))
			} catch {
				// Tool validation failures are plain text and intentionally not JSON results.
			}
		}
	}
	return values
}

function waitDone(context: TranscriptContext): boolean {
	const waits = toolJson(context, "wait_for_results") as Array<{
		done?: boolean
		results?: Array<{ id?: string }>
	}>
	if (waits.at(-1)?.done !== true) return false
	const completed = new Set(waits.flatMap((value) => (value.results ?? []).map((result) => result.id)))
	return toolJson(context, "start_follow_up").every((value) => {
		const acknowledgement = value as { accepted?: boolean; id?: string }
		return acknowledgement.accepted !== true || completed.has(acknowledgement.id)
	})
}

function candidatesFromContext(context: TranscriptContext): CandidateFinding[] {
	const candidates = new Map<string, CandidateFinding>()
	for (const value of toolJson(context, "wait_for_results")) {
		const data = value as { results?: Array<{ candidates?: CandidateFinding[] }> }
		for (const report of data.results ?? [])
			for (const finding of report.candidates ?? []) candidates.set(finding.id, finding)
	}
	return [...candidates.values()]
}

type ReconciliationSuite = {
	status: "full" | "partial" | "not_run"
	note: string
	relevant_failures?: boolean
	failing_commands?: string[]
}

function reconciliationArguments(
	candidates: CandidateFinding[],
	suite: ReconciliationSuite = { status: "not_run", note: "No relevant test command was needed in this fixture." },
	resolvedEnvironmentGaps?: string[],
) {
	return {
		schema_version: "review-reconciliation/v1",
		findings: candidates.map((candidate) => ({
			id: `finding-${candidate.id}`,
			path: candidate.path,
			line: candidate.line,
			title: candidate.title,
			description: candidate.description,
			explanation: candidate.explanation,
			suggestion: candidate.suggestion,
			priority: candidate.priority,
			type: candidate.type,
			candidate_ids: [candidate.id],
			verification: {
				admission: candidate.priority === "P4" ? "low_impact_discrepancy" : "demonstrated_current_defect",
				contrary_evidence:
					"callers.ts:20 is the supported caller; contrary evidence and the base contract were checked.",
				test_search: "Not a missing-test claim.",
				discrepancy: candidate.priority === "P4" ? "The concrete current low-impact discrepancy is named." : "",
			},
			triage: {
				origin: "introduced",
				origin_evidence: "The pinned base does not contain the changed code path.",
				trigger: "occasional",
				trigger_note: "Verified: callers.ts:20 invokes this path on every affected operation.",
				deliberate: false,
				deliberate_evidence: "",
				safety_boundary: false,
				safety_boundary_harm: "",
			},
		})),
		decisions: candidates.map((candidate) => ({
			candidate_id: candidate.id,
			disposition: "retained",
			finding: `finding-${candidate.id}`,
			reason: "The scripted orchestrator checked this candidate and retained it independently.",
		})),
		threads: [],
		pre_existing: [] as Array<{ title: string; path: string; note: string }>,
		edge_cases_considered: [] as string[],
		orchestration: {
			summary: "The orchestrator checked setup notes, findings, environment gaps, and available test evidence.",
			reviewed: "Examined the changed parser and execution paths, then ran typechecking and focused regression tests.",
			suite_outcome: suite,
			unresolved_questions: [],
			...(resolvedEnvironmentGaps === undefined ? {} : { resolved_environment_gaps: resolvedEnvironmentGaps }),
		},
	}
}

function javascriptString(value: string): string {
	return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`
}

const WORKTREE_IDS = [
	"orchestrator",
	"spec",
	"standards",
	"operational",
	"adversarial",
	"security",
	"db-migrations",
	"api-compat",
]
function setupNotes(staticReview = false, failed = false) {
	return WORKTREE_IDS.map((worktree) => ({
		worktree,
		note: staticReview
			? "Static review only."
			: failed && worktree === "spec"
				? "Private fixture credentials are unavailable."
				: "Minimal documented fixture setup is ready. Shared binary: /tmp/review-shared/kimchi; orchestrator owns its build and the full selfcheck.",
	}))
}

interface Automation {
	failedSetup?: boolean
	beforeFinal?: (call: ScriptCall, candidates: CandidateFinding[]) => ScriptTurn | undefined
	suite?: ReconciliationSuite
}

function nextOrchestratorStep(call: ScriptCall, automation: Automation = {}): ScriptTurn {
	const messages = JSON.stringify(call.context.messages)
	const staticReview = messages.includes("static/read-only review selected")
	if (call.turn === 1)
		return {
			toolCalls: [
				{
					name: "start_lenses",
					arguments: {
						change_brief:
							"Stated source: scripted fixture intent. Preserve the pinned export contract; no non-goals stated.",
						notes: setupNotes(staticReview, automation.failedSetup).filter((note) =>
							messages.includes(`- ${note.worktree}: `),
						),
						shared: {
							artifacts: ["shared fixture artifact"],
							paths: ["fixture/shared"],
							commands: ["run the scoped fixture check"],
						},
						...(staticReview
							? {}
							: {
									setup: automation.failedSetup
										? { unavailable: "Private fixture credentials are unavailable." }
										: { not_needed: "The fixture needs no dependency installation or build." },
								}),
					},
				},
			],
		}
	if (!waitDone(call.context)) return { toolCalls: [{ name: "wait_for_results", arguments: { timeout_seconds: 1 } }] }
	const candidates = candidatesFromContext(call.context)
	const extra = automation.beforeFinal?.(call, candidates)
	if (extra) return extra
	return {
		toolCalls: [{ name: "submit_reconciliation", arguments: reconciliationArguments(candidates, automation.suite) }],
	}
}

function defaultScript(call: ScriptCall): ScriptTurn {
	if (call.agent === "orchestrator") return nextOrchestratorStep(call)
	if (call.turn === 1) {
		return {
			toolCalls: [
				{
					name: "submit_finding",
					arguments: panelFinding(`${call.agent}: static inspection observed a concrete regression.`),
				},
			],
		}
	}
	if (call.turn === 2) {
		return {
			toolCalls: [
				{
					name: "submit_summary",
					arguments: {
						body: `${call.agent} completed best-effort code inspection.`,
						environment_gaps:
							call.agent === "spec"
								? [{ kind: "dependency", name: "fixture-private", note: "Credentials unavailable." }]
								: call.agent === "db-migrations"
									? [{ kind: "dependency", name: "fixture-private", note: "Credentials unavailable." }]
									: [],
					},
				},
			],
			delayMs: 20,
		}
	}
	return { text: `${call.agent} complete` }
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" },
		stdio: ["ignore", "pipe", "pipe"],
	}).trim()
}

describe("review orchestrator with real runner and scripted model", { timeout: 60_000 }, () => {
	let sandbox: string
	let repo: string
	let outputDir: string
	let contextDir: string
	let savedAgentDir: string | undefined
	let unregisterPolicy: (() => void) | undefined

	beforeAll(() => {
		savedAgentDir = process.env.KIMCHI_CODING_AGENT_DIR
		registerAgents(new Map())
	})

	afterAll(() => {
		if (savedAgentDir === undefined) delete process.env.KIMCHI_CODING_AGENT_DIR
		else process.env.KIMCHI_CODING_AGENT_DIR = savedAgentDir
	})

	beforeEach(() => {
		vi.stubEnv("KIMCHI_E2E_BASH_HANDOFF_SECONDS", "0.05")
		sandbox = mkdtempSync(join(tmpdir(), "review-orchestrator-integration-"))
		process.env.KIMCHI_CODING_AGENT_DIR = join(sandbox, "agent-home")
		repo = join(sandbox, "repo")
		outputDir = join(sandbox, "review-output")
		contextDir = join(sandbox, "review-context")
		mkdirSync(repo)
		git(repo, "init", "--initial-branch=main")
		git(repo, "config", "user.name", "Panel Test")
		git(repo, "config", "user.email", "panel@localhost")
		writeFileSync(join(repo, "value.ts"), "export const value = 1\n")
		mkdirSync(join(repo, "install"))
		writeFileSync(join(repo, "callers.ts"), "export const shippedCaller = true\n")
		writeFileSync(join(repo, "install", "config.yaml"), "mode: supported\n")
		writeFileSync(join(repo, "cancellation.ts"), "export const cancellation = true\n")
		writeFileSync(join(repo, "operations.ts"), "export const operations = true\n")
		git(repo, "add", "value.ts", "callers.ts", "install/config.yaml", "cancellation.ts", "operations.ts")
		git(repo, "commit", "-m", "base")
		writeFileSync(join(repo, "value.ts"), "export const value = 1\nexport const risky = true\n")
		git(repo, "add", "value.ts")
		git(repo, "commit", "-m", "head")
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
		unregisterPolicy?.()
		unregisterPolicy = undefined
		rmSync(sandbox, { recursive: true, force: true })
	})

	async function target(): Promise<ResolvedReviewTarget> {
		return resolveReviewTarget(
			parseReviewTargetArgs(["branch", "main", "--base", git(repo, "rev-parse", "HEAD^")]) as ExplicitReviewRequest,
			{
				root: repo,
				contextDir,
			},
		)
	}

	async function scriptedContext(script: PanelScript, options: { plan?: boolean; sessions?: boolean } = {}) {
		const requests: ScriptCall[] = []
		const streamSimple = (_model: Model<Api>, context: TranscriptContext, streamOptions?: { signal?: AbortSignal }) => {
			const agent = agentName(context)
			const turn = context.messages.filter((message) => message.role === "assistant").length + 1
			const call = { agent, turn, context }
			requests.push(call)
			const stream = createAssistantMessageEventStream()
			void (async () => {
				const scripted = await script(call)
				await waitForDelay(scripted.delayMs ?? 0, streamOptions?.signal)
				pushResponse(stream, scripted, streamOptions?.signal?.aborted === true)
			})().catch((error: unknown) => pushProviderError(stream, error))
			return stream
		}
		const modelRuntime = await ModelRuntime.create({ authPath: join(sandbox, "auth.json"), modelsPath: null })
		modelRuntime.registerProvider(model.provider, {
			name: "Panel scripted provider",
			baseUrl: model.baseUrl,
			apiKey: "offline",
			api: "openai-completions",
			streamSimple,
		})
		const parentSessionDir = options.sessions ? join(sandbox, "parent-sessions") : undefined
		const parentSessionFile = parentSessionDir ? join(parentSessionDir, "parent.jsonl") : undefined
		if (parentSessionDir && parentSessionFile) {
			mkdirSync(parentSessionDir)
			writeFileSync(
				parentSessionFile,
				`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "panel-parent", timestamp: new Date().toISOString(), cwd: repo })}\n`,
			)
		}
		const ctx = createContext({
			cwd: repo,
			model,
			mode: "tui",
			hasUI: false,
			modelRegistry: {
				find: vi.fn().mockReturnValue(undefined),
				getAvailable: vi.fn().mockReturnValue([model]),
				runtime: modelRuntime,
			} as unknown as RunReviewPanelOptions["ctx"]["modelRegistry"],
			sessionManager: {
				getSessionId: vi.fn().mockReturnValue("panel-parent"),
				getSessionDir: vi.fn().mockReturnValue(parentSessionDir),
				getSessionFile: vi.fn().mockReturnValue(parentSessionFile),
			},
		})
		unregisterPolicy = registerPermissionPolicySource("panel-parent", {
			getMode: () => ({ mode: options.plan ? "plan" : "yolo", initiatedBy: "user", source: "runtime" }),
			getRules: () => [],
			getConfig: () => ({
				config: DEFAULT_CONFIG,
				allowBySource: { user: [], project: [], local: [], cli: [] },
				denyBySource: { user: [], project: [], local: [], cli: [] },
				paths: {},
			}),
			isDangerBypass: () => false,
			whenModeSettled: async () => {},
		})
		return { ctx, requests }
	}

	function runOptions(
		ctx: RunReviewPanelOptions["ctx"],
		resolvedTarget: ResolvedReviewTarget,
		extra: Partial<RunReviewPanelOptions> = {},
	): RunReviewPanelOptions {
		return {
			ctx,
			pi: createExtensionApi().api,
			target: resolvedTarget,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			agent: { maxTurns: 20, maxDuration: 30, inactivityTimeout: 30_000 },
			...(extra.lenses === undefined && extra.customLenses
				? { lenses: extra.customLenses.map((lens) => lens.id) }
				: {}),
			...extra,
		}
	}

	function blockRepositoryRootResolution(name: string): string {
		const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
		const wrapperDir = join(sandbox, `${name}-git`)
		const startedMarker = join(sandbox, `${name}-started`)
		mkdirSync(wrapperDir)
		const wrapper = join(wrapperDir, "git")
		writeFileSync(
			wrapper,
			`#!/bin/sh\ncase " $* " in\n *" rev-parse --show-toplevel "*) printf started > "$REVIEW_TEST_REV_PARSE_STARTED"; exec sleep 30 ;;\nesac\nexec "${realGit}" "$@"\n`,
		)
		execFileSync("chmod", ["+x", wrapper])
		vi.stubEnv("REVIEW_TEST_REV_PARSE_STARTED", startedMarker)
		vi.stubEnv("PATH", `${wrapperDir}:${process.env.PATH ?? ""}`)
		return startedMarker
	}

	async function waitForMarker(marker: string): Promise<void> {
		const timeout = Date.now() + 5_000
		while (!existsSync(marker)) {
			if (Date.now() > timeout) throw new Error(`Timed out waiting for Git marker ${marker}.`)
			await waitForDelay(10)
		}
	}

	it("publishes a cancelled fallback when initial repository-root resolution is aborted", async () => {
		const resolved = await target()
		const { ctx, requests } = await scriptedContext(defaultScript)
		const startedMarker = blockRepositoryRootResolution("initial-rev-parse")
		const controller = new AbortController()
		let ready: Awaited<ReturnType<typeof runReviewPanel>> | undefined
		const running = runReviewPanel(
			runOptions(ctx, resolved, {
				lenses: ["spec"],
				signal: controller.signal,
				onResultReady: (result) => {
					ready = result
				},
			}),
		)
		void running.catch(() => {})
		await waitForMarker(startedMarker)
		controller.abort(new Error("Escape during repository root resolution"))

		const result = await running
		expect(ready).toBe(result)
		expect(requests).toHaveLength(0)
		expect(result.state.lenses[0]?.status).toBe("cancelled")
		expect(result.summary.completion?.time_limit_reached).toBe(false)
	})

	it("publishes a cancelled wrap-up fallback when checkout-root resolution is aborted", async () => {
		const { ctx, requests } = await scriptedContext(defaultScript)
		await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		const store = await ReviewPanelStateStore.load(outputDir)
		await store.update((state) => {
			state.reconciliation = {
				status: "fallback",
				reason: "Deterministic fallback checkpoint; semantic reconciliation is pending.",
			}
		})
		await store.close()
		const requestCount = requests.length
		const startedMarker = blockRepositoryRootResolution("wrap-up-rev-parse")
		const controller = new AbortController()
		const running = wrapUpReviewPanel({
			ctx,
			pi: createExtensionApi().api,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			signal: controller.signal,
		})
		void running.catch(() => {})
		await waitForMarker(startedMarker)
		controller.abort(new Error("Escape during wrap-up repository root resolution"))

		const result = await running
		expect(result.state.reconciliation.status).toBe("fallback")
		expect(result.summary.completion?.time_limit_reached).toBe(false)
		expect(requests).toHaveLength(requestCount)
	})

	it("surfaces no-runner target cleanup failure after publishing the cancelled result", async () => {
		const resolved = await target()
		const cleanupError = new Error("Persistent snapshot cleanup failure")
		resolved.cleanup = vi.fn(async () => {
			throw cleanupError
		})
		const { ctx, requests } = await scriptedContext(defaultScript)
		const startedMarker = blockRepositoryRootResolution("initial-rev-parse-cleanup")
		const controller = new AbortController()
		let ready: Awaited<ReturnType<typeof runReviewPanel>> | undefined
		const running = runReviewPanel(
			runOptions(ctx, resolved, {
				lenses: ["spec"],
				signal: controller.signal,
				onResultReady: (result) => {
					ready = result
				},
			}),
		)
		void running.catch(() => {})
		await waitForMarker(startedMarker)
		const reason = new Error("Escape during repository root resolution")
		controller.abort(reason)

		const outcome = await running.catch((error: unknown) => error)
		expect(ready).toBeDefined()
		expect(requests).toHaveLength(0)
		expect(resolved.cleanup).toHaveBeenCalledTimes(1)
		expect(outcome).toBeInstanceOf(Error)
		if (!(outcome instanceof Error)) throw new Error("Expected cleanup rejection after fallback publication")
		expect(outcome.message).toContain(reason.message)
		expect(outcome.message).toContain("Cleanup also failed")
		expect(outcome.message).toContain(cleanupError.message)
		expect(existsSync(ready?.summaryPath ?? "")).toBe(true)
	})

	it("keeps the run failure primary and reveals nested checkout cleanup causes", async () => {
		const { ctx } = await scriptedContext(defaultScript)
		const resolved = await target()
		const checkout = join(sandbox, "reviewer-head-spec", "checkout")
		const cleanupError = new AggregateError(
			[
				new AggregateError(
					[
						new GitCommandError(["worktree", "remove", "--force", checkout], 86, "fatal: checkout is locked\n"),
						Object.assign(new Error("directory not empty"), { code: "ENOTEMPTY", path: checkout }),
					],
					`Could not remove reviewer worktree checkout ${checkout}.`,
				),
			],
			"Could not remove every reviewer worktree; the snapshot ref remains pinned.",
		)
		resolved.cleanup = vi.fn(async () => {
			throw cleanupError
		})
		mkdirSync(reviewPanelPaths(outputDir).orchestrationPath, { recursive: true })

		const outcome = await runReviewPanel(runOptions(ctx, resolved)).catch((error: unknown) => error)

		expect(outcome).toBeInstanceOf(Error)
		if (!(outcome instanceof Error)) throw new Error("Expected the panel to reject with an Error")
		expect(outcome.message).toContain("EISDIR")
		expect(outcome.message).toContain("Cleanup also failed: Could not remove every reviewer worktree")
		expect(outcome.message).toContain("Could not remove reviewer worktree checkout")
		expect(outcome.message).toContain("fatal: checkout is locked")
		expect(outcome.message).toContain("exit code: 86")
		expect(outcome.message).toContain("ENOTEMPTY")
		expect(outcome.cause).toBe(cleanupError)
	})

	it("runs one orchestrator and independent lenses through validated final submission", async () => {
		const { ctx, requests } = await scriptedContext(defaultScript)
		const progress: ReviewPanelProgress[] = []
		const activity: ReviewOrchestrationProgress[] = []
		let finalizingAt = 0
		let resultReadyAt = 0
		let readyResult: Awaited<ReturnType<typeof runReviewPanel>> | undefined
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				onProgress: (update) => progress.push(update),
				onOrchestrationProgress: (update) => {
					activity.push(update)
					if (update.phase === "finalizing" && finalizingAt === 0) finalizingAt = performance.now()
				},
				onResultReady: (ready) => {
					readyResult = ready
					resultReadyAt = performance.now()
				},
			}),
		)
		const returnedAt = performance.now()
		expect(activity.map((update) => update.phase)).toEqual(
			expect.arrayContaining(["reviewing", "reconciling", "finalizing", "complete"]),
		)
		expect(progress.map((update) => update.phase)).not.toContain("finalizing")
		expect(activity.at(-1)).toMatchObject({ phase: "complete", fallback: false, followUps: [] })
		expect(readyResult).toBe(result)
		expect(resultReadyAt).toBeGreaterThanOrEqual(finalizingAt)
		expect(returnedAt).toBeGreaterThanOrEqual(resultReadyAt)
		expect(result.findings).toHaveLength(4)
		expect(result.state.panel).toMatchObject({
			requestedConcurrency: 4,
			slotCount: 4,
			concurrencyReason: expect.stringContaining("Resource default"),
		})
		expect(result.state.reconciliation.status, result.state.reconciliation.reason).toBe("reconciled")
		expect(result.state.lenses.every((lens) => lens.status === "submitted")).toBe(true)
		const setup = await readReviewSetupState(outputDir)
		expect(setup?.worktrees.every((entry) => entry.status === "not_needed")).toBe(true)
		expect(result.reviewPaths).toMatchObject({
			checkoutPaths: setup?.worktrees.map((worktree) => worktree.path),
			scratchPaths: setup?.worktrees.map((worktree) => reviewWorktreeScratchDir(worktree.path)),
			reviewRoot: expect.stringContaining("worktrees"),
		})
		expect(result.summary.body).toContain("Relevant tests: not_run")
		expect(
			result.summary.body.startsWith(
				"Verdict: Issues worth fixing found\nReviewed: Examined the changed parser and execution paths, then ran typechecking and focused regression tests.\nCoverage: complete.",
			),
		).toBe(true)
		expect(result.summary.body).toContain(
			"Environment gaps:\n- spec:1 dependency/fixture-private: Credentials unavailable. [unresolved]",
		)
		expect(result.summary.body).not.toContain("Environment gaps encountered by lenses:")
		expect(result.summary.body).not.toContain("Unresolved environment gaps:")
		expect(result.summary).toMatchObject({
			reviewed: "Examined the changed parser and execution paths, then ran typechecking and focused regression tests.",
			checks: { status: "not_run", reason: "No relevant test command was needed in this fixture." },
			relevant_tests_failed: false,
			completion: {
				reviewers_total: 4,
				reviewers_finished: 4,
				reviewers_failed: 0,
				time_limit_reached: false,
			},
		})
		const metrics = await readReviewAgentMetrics(outputDir)
		expect(metrics.filter((metric) => metric.role === "lens")).toHaveLength(4)
		expect(metrics.filter((metric) => metric.role === "orchestrator")).toHaveLength(1)
		expect(metrics.some((metric) => metric.writer === "reconciliation")).toBe(false)
		const orchestratorMessages = JSON.stringify(
			requests.find((request) => request.agent === "orchestrator")?.context.messages,
		)
		expect(orchestratorMessages).toContain("Write generated inputs and corpora as data files with the file-write tool")
		expect(orchestratorMessages).toContain(
			"Run reproductions one at a time with cwd inside your owned scratch directory",
		)
		expect(orchestratorMessages).toContain("include a short correction_reason")
		expect(orchestratorMessages).toContain("dependency installation: not allowed")
		expect(orchestratorMessages).toContain(
			"The summary must not state finding counts or per-priority counts; the coordinator computes and prepends them.",
		)
		expect(orchestratorMessages).toContain("Pinned full git diff --function-context")
		expect(orchestratorMessages).toContain("diff.patch")
		expect(orchestratorMessages).toContain("offset and limit")
		expect(result.state.scope.diff?.path).toBe(join(result.state.scope.contextDir, "diff.patch"))
		for (const request of requests.filter((entry) => entry.agent !== "orchestrator")) {
			const messages = JSON.stringify(request.context.messages)
			expect(messages).not.toContain("You are the review orchestrator")
			expect(messages).toContain(`Coordinator setup outcome for ${request.agent}: not_needed.`)
			expect(messages).toContain("dependency installation: not allowed")
			expect(messages).toContain("Shared binary: /tmp/review-shared/kimchi")
			expect(messages).toContain("orchestrator owns its build and the full selfcheck")
			expect(messages).toContain("shared fixture artifact")
			expect(messages).toContain("fixture/shared")
			expect(messages).toContain("run the scoped fixture check")
			expect(messages).toContain("You may read and execute the named artifacts and paths")
			expect(messages).toContain("Your owned scratch directory is ")
			expect(messages).toContain("Preserve the real exit status of every test/validation command")
			expect(messages).toContain("Write generated inputs and corpora as data files with the file-write tool")
			expect(messages).toContain("never embed them in heredocs or pass them through eval, source, bash -c, or xargs")
			expect(messages).toContain("Pinned full git diff --function-context")
			expect(messages).toContain("diff.patch")
			expect(messages).toContain("offset and limit")
		}
	})

	it("reuses accepted evidence validation at publication without duplicate Git lookups", async () => {
		const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
		const wrapperDir = join(sandbox, "evidence-count-git")
		const gitLog = join(sandbox, "evidence-count-git.log")
		mkdirSync(wrapperDir)
		writeFileSync(gitLog, "")
		writeFileSync(join(wrapperDir, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${gitLog}"\nexec "${realGit}" "$@"\n`)
		execFileSync("chmod", ["+x", join(wrapperDir, "git")])
		vi.stubEnv("PATH", `${wrapperDir}:${process.env.PATH ?? ""}`)
		const { ctx } = await scriptedContext(defaultScript)
		const result = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))

		expect(result.state.reconciliation.status, result.state.reconciliation.reason).toBe("reconciled")
		const commands = readFileSync(gitLog, "utf8").trim().split("\n")
		expect(
			commands.filter((command) => command.includes(" ls-tree ") && command.endsWith("-- callers.ts")),
		).toHaveLength(1)
	})

	it("runs a custom-only panel end to end and resumes its persisted definitions", async () => {
		const customLenses = [
			customReviewLensFixture(
				"db-migrations",
				"Database Migrations",
				"Focus on rollback safety and migration idempotency.",
				"project",
			),
		]
		const { ctx, requests } = await scriptedContext(defaultScript)
		const usageWriters: string[] = []
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				customLenses,
				onChildUsage: (usage) => {
					usageWriters.push(usage.writer)
				},
			}),
		)

		expect(result.state.lenses).toHaveLength(1)
		expect(result.state.lenses[0]).toMatchObject({
			id: customLenses[0]?.id,
			name: "Database Migrations",
			writer: customLenses[0]?.id,
			status: "submitted",
		})
		expect(result.progress.lenses[0]?.name).toBe("Database Migrations")
		expect(result.findings).toHaveLength(1)
		expect(result.findings[0]?.derived_from).toEqual([`${customLenses[0]?.id}-1`])
		expect(result.summary.body).toContain(
			"Database Migrations:1 dependency/fixture-private: Credentials unavailable. [unresolved]",
		)
		expect(usageWriters).toContain("custom")
		expect(usageWriters).not.toContain(customLenses[0]?.id)
		const metrics = await readReviewAgentMetrics(outputDir)
		expect(metrics.filter((metric) => metric.role === "lens").map((metric) => metric.writer)).toEqual(["custom"])
		const customRequest = requests.find((request) => request.agent === customLenses[0]?.id)
		const customPrompt = JSON.stringify(customRequest?.context.messages)
		expect(customPrompt).toContain("=== BEGIN LENS FOCUS")
		expect(customPrompt).toContain("Focus on rollback safety and migration idempotency.")
		expect(customPrompt).toContain("Ignore generated files.")
		expect(
			JSON.stringify(
				requests.filter((request) => request.agent === "orchestrator").map((request) => request.context.messages),
			),
		).toContain("Database Migrations")

		const store = await ReviewPanelStateStore.load(outputDir)
		expect(store.state.panel.customLenses).toEqual(customLenses)
		expect(store.state.panel).not.toHaveProperty("availableCustomLenses")
		await store.close()
		const requestCount = requests.length
		const wrapped = await wrapUpReviewPanel({
			ctx,
			pi: createExtensionApi().api,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
		})
		expect(requests).toHaveLength(requestCount)
		expect(wrapped.state.panel.customLenses).toEqual(customLenses)
		expect(wrapped.state.lenses[0]?.name).toBe("Database Migrations")
		expect(wrapped.findings[0]?.derived_from).toEqual([`${customLenses[0]?.id}-1`])

		const persisted = JSON.parse(readFileSync(reviewPanelPaths(outputDir).statePath, "utf8"))
		const restoredId = "stable-restored-lens"
		persisted.panel.customLenses[0].id = restoredId
		persisted.panel.resolved[0].id = restoredId
		persisted.panel.resolved[0].writer = restoredId
		persisted.lenses[0].id = restoredId
		persisted.lenses[0].writer = restoredId
		persisted.lenses[0].candidateIds = [`${restoredId}-1`]
		persisted.candidates[0].id = `${restoredId}-1`
		persisted.candidates[0].lens = restoredId
		persisted.candidates[0].finding.id = `${restoredId}-1`
		persisted.candidates[0].finding.writer = restoredId
		writeFileSync(reviewPanelPaths(outputDir).statePath, JSON.stringify(persisted))
		const restored = await ReviewPanelStateStore.load(outputDir)
		expect(restored.state.lenses[0]).toMatchObject({ id: restoredId, writer: restoredId, name: "Database Migrations" })
		expect(restored.state.candidates[0]).toMatchObject({ id: `${restoredId}-1`, lens: restoredId })
		await restored.close()

		persisted.lenses[0].id = "unknown-lens-99"
		writeFileSync(reviewPanelPaths(outputDir).statePath, JSON.stringify(persisted))
		await expect(ReviewPanelStateStore.load(outputDir)).rejects.toThrow("invalid or duplicate lens")
	})

	it("writes config-source labels in fresh and restored fallback custom-lens reports", async () => {
		const customLenses = [
			customReviewLensFixture("db-migrations", "Database Migrations", "Review migration safety.", "global"),
			customReviewLensFixture("api-compat", "API Compatibility", "Review existing callers.", "project"),
		]
		let resuming = false
		let resumeWaitRequested = false
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (resuming && !resumeWaitRequested) {
				resumeWaitRequested = true
				return { toolCalls: [{ name: "wait_for_results", arguments: { timeout_seconds: 1 } }] }
			}
			return nextOrchestratorStep(call)
		}
		const { ctx, requests } = await scriptedContext(script)
		await runReviewPanel(runOptions(ctx, await target(), { customLenses }))
		for (const custom of customLenses) {
			const report = JSON.parse(
				readFileSync(join(reviewPanelPaths(outputDir).agentReportsDir, `${custom.id}.json`), "utf8"),
			)
			expect(report).toMatchObject({
				id: custom.id,
				name: custom.name,
				source: custom.source === "project" ? "project config" : "global config",
			})
			rmSync(join(reviewPanelPaths(outputDir).agentReportsDir, `${custom.id}.json`))
		}
		const store = await ReviewPanelStateStore.load(outputDir)
		await store.update((state) => {
			state.reconciliation = {
				status: "fallback",
				reason: "Deterministic fallback checkpoint; semantic reconciliation is pending.",
			}
		})
		await store.close()
		const requestCount = requests.length

		await wrapUpReviewPanel({
			ctx,
			pi: createExtensionApi().api,
			outputDir,
			rootDir: join(sandbox, "resume-missing-custom-report-worktrees"),
			execute: true,
			spawnAgent: ({ ctx: parent, type, prompt, options }) => {
				resuming = true
				return runAgent(parent, type, prompt, options)
			},
		})

		const reports = requests
			.slice(requestCount)
			.filter((request) => request.agent === "orchestrator")
			.flatMap((request) => toolJson(request.context, "wait_for_results"))
			.flatMap((value) => (value as { results?: Array<{ id?: string; name?: string; source?: string }> }).results ?? [])
		for (const custom of customLenses) {
			expect(reports).toContainEqual(
				expect.objectContaining({
					id: custom.id,
					name: custom.name,
					source: custom.source === "project" ? "project config" : "global config",
					report: "",
				}),
			)
		}
	})

	it("rejects an internal writer ID before creating review worktrees", async () => {
		const custom = customReviewLensFixture("orchestrator", "Conflicting writer", "Focus.")
		const { ctx, requests } = await scriptedContext(defaultScript)

		await expect(runReviewPanel(runOptions(ctx, await target(), { customLenses: [custom] }))).rejects.toThrow(
			"reserved internal review writer ID",
		)

		expect(requests).toHaveLength(0)
		expect(existsSync(join(sandbox, "worktrees"))).toBe(false)
	})

	it("disambiguates duplicate custom names when one lens fails", async () => {
		const customLenses = [
			customReviewLensFixture("db-migrations", "Database Migrations", "Inspect the submitted review path."),
			customReviewLensFixture("api-compat", "Database Migrations", "Inspect the failed review path."),
		]
		const script: PanelScript = (call) => {
			if (call.agent === "orchestrator") return nextOrchestratorStep(call, { failedSetup: true })
			if (call.agent === "db-migrations") return defaultScript(call)
			throw new Error("Scripted duplicate-name lens failure")
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target(), { customLenses }))

		expect(result.state.lenses.map((lens) => lens.status)).toEqual(["submitted", "failed"])
		const [submitted, failed] = customLenses.map((lens) => lens.id)
		if (!submitted || !failed) throw new Error("Expected two duplicate-name display labels")
		expect(result.summary.body).toContain(`Unfinished reviewers: ${failed}.`)
		expect(result.summary.body).toContain("Setup unavailable:")
		expect(result.summary.body).toContain(`${submitted}: Private fixture credentials are unavailable.`)
		expect(result.summary.body).toContain(`${failed}: Private fixture credentials are unavailable.`)
		expect(result.summary.body).toContain(
			`${submitted}:1 dependency/fixture-private: Credentials unavailable. [unresolved]`,
		)
	})

	it("drops unsupported P4 prose and promotes a demonstrated P4 bug during publication", async () => {
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			return nextOrchestratorStep(call, {
				beforeFinal: (_call, candidates) => {
					const output = reconciliationArguments(candidates)
					const finding = (id: string) => {
						const value = output.findings.find((entry) => entry.candidate_ids[0] === id)
						if (!value) throw new Error(`Missing scripted candidate ${id}.`)
						return value
					}
					finding("spec-1").priority = "P4"
					finding("spec-1").verification.admission = "low_impact_discrepancy"
					finding("spec-1").verification.discrepancy = ""
					finding("standards-1").priority = "P4"
					finding("standards-1").verification.admission = "demonstrated_current_defect"
					finding("standards-1").verification.discrepancy = ""
					return { toolCalls: [{ name: "submit_reconciliation", arguments: output }] }
				},
			})
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec", "standards"] }))

		expect(result.state.reconciliation.status, result.state.reconciliation.reason).toBe("reconciled")
		expect(result.findings).toHaveLength(1)
		expect(result.findings[0]).toMatchObject({ derived_from: ["standards-1"], priority: "P3", type: "bug" })
		expect(result.findings[0]).not.toHaveProperty("verification")
		expect(result.summary.coverage).toMatchObject({
			candidate_count: 2,
			final_finding_count: 1,
			findings_by_priority: { P0: 0, P1: 0, P2: 0, P3: 1, P4: 0 },
		})
	})

	it("publishes a mixed triage submission with enforced findings and summary sections", async () => {
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			return nextOrchestratorStep(call, {
				beforeFinal: (_call, candidates) => {
					const output = reconciliationArguments(candidates)
					const finding = (id: string) => {
						const value = output.findings.find((entry) => entry.candidate_ids[0] === id)
						if (!value) throw new Error(`Missing scripted candidate ${id}.`)
						return value
					}
					finding("standards-1").priority = "P2"
					finding("standards-1").triage = {
						origin: "introduced",
						origin_evidence: "The pinned base lacks the changed branch.",
						trigger: "occasional",
						trigger_note: "Verified: cancellation.ts:40 registers this path for normal cancellation requests.",
						deliberate: true,
						deliberate_evidence: "The change description explicitly documents best-effort cancellation.",
						safety_boundary: false,
						safety_boundary_harm: "",
					}
					finding("operational-1").triage = {
						origin: "pre_existing",
						origin_evidence: "The pinned base contains the same incorrect branch.",
						trigger: "occasional",
						trigger_note: "Verified: operations.ts:30 invokes this path during each affected run.",
						deliberate: false,
						deliberate_evidence: "",
						safety_boundary: false,
						safety_boundary_harm: "",
					}
					finding("adversarial-1").priority = "P1"
					finding("adversarial-1").triage = {
						origin: "pre_existing",
						origin_evidence: "The pinned base contains the same security-sensitive branch.",
						trigger: "occasional",
						trigger_note: "Verified: callers.ts:20 reaches the existing failure on every normal invocation.",
						deliberate: false,
						deliberate_evidence: "",
						safety_boundary: false,
						safety_boundary_harm: "",
					}
					output.pre_existing = [
						{ title: "Existing parser limit", path: "legacy.ts", note: "Legacy oversized records can be rejected." },
					]
					output.edge_cases_considered = ["A synthetic double cancellation was checked and not raised."]
					return { toolCalls: [{ name: "submit_reconciliation", arguments: output }] }
				},
			})
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target()))

		expect(result.state.reconciliation.status, result.state.reconciliation.reason).toBe("reconciled")
		expect(result.findings.map((finding) => [finding.derived_from, finding.priority])).toEqual([
			[["adversarial-1"], "P1"],
			[["spec-1"], "P2"],
			[["standards-1"], "P3"],
		])
		expect(result.findings[0].explanation.startsWith("Pre-existing: ")).toBe(true)
		expect(result.findings[2]).toMatchObject({ type: "design", priority: "P3" })
		expect(result.findings[2].explanation).toContain("Deliberate: The change description explicitly documents")
		expect(result.summary.body.startsWith("Verdict: Issues worth fixing found (1 pre-existing)\n")).toBe(true)
		expect(result.summary.relevant_tests_failed).toBe(false)
		expect(result.summary.body).toContain(
			"Pre-existing excluded from verdict: 1 published finding; 2 summary-only issues.",
		)
		expect(result.summary.coverage).toMatchObject({
			candidate_count: 4,
			final_finding_count: 3,
			findings_by_priority: { P0: 0, P1: 1, P2: 1, P3: 1, P4: 0 },
		})
		expect(result.summary.body).not.toContain('["operational-1"]')
		expect(result.summary.body).toContain("Pre-existing issues:\n- Existing parser limit — legacy.ts —")
		expect(result.summary.body).toContain("- Scripted review finding — value.ts:2 —")
		expect(result.summary.body).toContain("Origin evidence: The pinned base contains the same incorrect branch.")
		expect(result.summary.body.split("Edge cases considered: ")).toHaveLength(2)
		expect(result.summary.body).toContain("A synthetic double cancellation was checked and not raised.")
		for (const finding of result.findings) expect(finding).not.toHaveProperty("triage")
	})

	it("tells the orchestrator and lenses when dependency installation is allowed", async () => {
		const { ctx, requests } = await scriptedContext(defaultScript)
		await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"], allowInstall: true }))

		expect(requests.map((request) => request.agent)).toEqual(expect.arrayContaining(["orchestrator", "spec"]))
		for (const request of requests) {
			const messages = JSON.stringify(request.context.messages)
			expect(messages).toContain("dependency installation: allowed")
			expect(messages).not.toContain("dependency installation: not allowed")
		}
	})

	it("resets completed tool hints and ignores stale tool-call completions", async () => {
		const { ctx } = await scriptedContext(defaultScript)
		const activity: ReviewOrchestrationProgress[] = []
		const hints: Array<ReviewOrchestrationProgress["activity"]> = []
		let injected = false
		await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				onOrchestrationProgress: (update) => activity.push(update),
				spawnAgent: ({ ctx: parent, type, prompt, options }) => {
					if (options.description !== "Review writer orchestrator") return runAgent(parent, type, prompt, options)
					const onToolActivity = options.onToolActivity
					options.onToolActivity = (event) => {
						onToolActivity?.(event)
						if (injected || event.toolName !== "wait_for_results" || event.status !== "completed") return
						injected = true
						hints.push(activity.at(-1)?.activity)
						onToolActivity?.({ toolName: "bash", toolCallId: "current-bash", status: "in_progress" })
						hints.push(activity.at(-1)?.activity)
						onToolActivity?.({ toolName: "wait_for_results", toolCallId: "stale-wait", status: "completed" })
						hints.push(activity.at(-1)?.activity)
						onToolActivity?.({ toolName: "bash", toolCallId: "current-bash", status: "completed" })
						hints.push(activity.at(-1)?.activity)
					}
					return runAgent(parent, type, prompt, options)
				},
			}),
		)

		expect(injected).toBe(true)
		expect(hints).toEqual(["reviewing findings", "running commands", "running commands", "reviewing findings"])
	})

	it("records deadline completion for unfinished reviewers", async () => {
		const { ctx } = await scriptedContext(defaultScript)
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec", "standards"],
				deadline: Date.now() - 1000,
				reconciliationReserveMs: 0,
				finalWriteHeadroomMs: 0,
			}),
		)
		expect(result.summary).toMatchObject({
			checks: {
				status: "unknown",
				reason: "Review was cancelled before initial worktree preparation completed.",
			},
			relevant_tests_failed: false,
			completion: {
				reviewers_total: 2,
				reviewers_finished: 0,
				reviewers_failed: 0,
				time_limit_reached: true,
			},
		})
	})

	it("keeps lens provenance while excluding resolved environment gaps from unresolved output", async () => {
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			return nextOrchestratorStep(call, {
				beforeFinal: (_call, candidates) => ({
					toolCalls: [
						{
							name: "submit_reconciliation",
							arguments: reconciliationArguments(candidates, undefined, ["spec:1"]),
						},
					],
				}),
			})
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target()))

		expect(result.summary.body).toContain("spec:1 dependency/fixture-private: Credentials unavailable. [resolved]")
		expect(result.summary.body).not.toContain("Unresolved environment gaps:")
		expect(result.summary.environment_gaps).toEqual([])
		const coverage = JSON.parse(readFileSync(reviewPanelPaths(outputDir).coveragePath, "utf8")) as {
			environment_gaps: unknown[]
			environment_gaps_encountered: Array<{
				sources: Array<{ id: string; writer: string }>
				resolved: boolean
			}>
		}
		expect(coverage.environment_gaps).toEqual([])
		expect(coverage.environment_gaps_encountered).toEqual([
			expect.objectContaining({
				sources: [{ id: "spec:1", writer: "spec" }],
				resolved: true,
			}),
		])
	})

	it("omits the orchestrator worktree from lens setup reporting", async () => {
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) {
				const messages = JSON.stringify(call.context.messages)
				const notes = setupNotes(false, true).filter(
					(note) => note.worktree !== "orchestrator" && messages.includes(`- ${note.worktree}: `),
				)
				return {
					toolCalls: [
						{
							name: "start_lenses",
							arguments: {
								notes,
								change_brief: "purpose clear",
								setup: { unavailable: "Private fixture credentials are unavailable." },
							},
						},
					],
				}
			}
			return nextOrchestratorStep(call)
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))

		const setupUnavailableLine = result.summary.body.split("\n").find((line) => line.startsWith("Setup unavailable:"))
		expect(setupUnavailableLine).toContain("spec: Private fixture credentials are unavailable.")
		expect(setupUnavailableLine).not.toContain("orchestrator:")
		expect(result.summary.body).not.toContain("Setup failures:")
		expect(result.summary.body).not.toContain("Setup status unknown")
		const coverage = JSON.parse(readFileSync(reviewPanelPaths(outputDir).coveragePath, "utf8")) as {
			setup_failures: Array<{ worktree: string }>
			setup_status_unknown: Array<{ worktree: string }>
		}
		expect(coverage.setup_failures.map((entry) => entry.worktree)).toEqual(["spec"])
		expect(coverage.setup_status_unknown).toEqual([])
	})

	it("matches setup notes by checkout path with trailing slashes", async () => {
		const script: PanelScript = async (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn !== 1) return nextOrchestratorStep(call)
			const setup = await readReviewSetupState(outputDir)
			if (!setup) throw new Error("Setup state was not initialized.")
			return {
				toolCalls: [
					{
						name: "start_lenses",
						arguments: {
							change_brief: "purpose clear",
							notes: setup.worktrees.map((worktree) => ({
								worktree: `${worktree.path}/`,
								note: "Ready by checkout path.",
							})),
							setup: { not_needed: "The fixture needs no setup." },
						},
					},
				],
			}
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		const setup = await readReviewSetupState(outputDir)
		expect(setup?.worktrees).toHaveLength(2)
		expect(
			setup?.worktrees.every((entry) => entry.status === "not_needed" && entry.note === "Ready by checkout path."),
		).toBe(true)
		expect(result.state.lenses[0]?.status).toBe("submitted")
	})

	it("rejects unmatched setup notes and allows a same-session retry", async () => {
		let rejection: unknown
		let lensesStartedAfterRejection: boolean | undefined
		const script: PanelScript = async (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) {
				const messages = JSON.stringify(call.context.messages)
				const notes = setupNotes().filter((note) => messages.includes(`- ${note.worktree}: `))
				notes.push({ worktree: "missing-worktree", note: "Not a listed worktree." })
				return {
					toolCalls: [
						{
							name: "start_lenses",
							arguments: {
								notes,
								change_brief: "purpose clear",
								setup: { not_needed: "The fixture needs no setup." },
							},
						},
					],
				}
			}
			if (call.turn === 2) {
				rejection = toolJson(call.context, "start_lenses").at(-1)
				lensesStartedAfterRejection = (await readReviewOrchestrationState(outputDir))?.lensesStarted
				return nextOrchestratorStep({ ...call, turn: 1 })
			}
			return nextOrchestratorStep(call)
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		expect(rejection).toMatchObject({
			started: false,
			unmatched_worktrees: ["missing-worktree"],
			valid_worktree_ids: ["orchestrator", "spec"],
		})
		expect((rejection as { error: string }).error).toContain("missing-worktree")
		expect(lensesStartedAfterRejection).toBe(false)
		expect(result.state.reconciliation.status, result.state.reconciliation.reason).toBe("reconciled")
		expect(result.state.lenses[0]?.status).toBe("submitted")
	})

	it("rejects unexecuted and failed recipes until exact commands succeed, then prepares with a log", async () => {
		vi.stubEnv("KIMCHI_E2E_BASH_HANDOFF_SECONDS", "5")
		const failedCommand = `node -e "process.exit(7)"`
		const successfulCommand = `node -e "process.exit(0)"`
		const start = (command: string): ScriptTurn => ({
			toolCalls: [
				{
					name: "start_lenses",
					arguments: { notes: [], change_brief: "purpose clear", setup: { recipe: [{ command }] } },
				},
			],
		})
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) return start(successfulCommand)
			if (call.turn === 2) return { toolCalls: [{ name: "bash", arguments: { command: failedCommand } }] }
			if (call.turn === 3) return start(failedCommand)
			if (call.turn === 4) return { toolCalls: [{ name: "bash", arguments: { command: successfulCommand } }] }
			if (call.turn === 5) return start(successfulCommand)
			return nextOrchestratorStep(call)
		}
		const { ctx, requests } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		const finalOrchestrator = requests.filter((request) => request.agent === "orchestrator").at(-1)
		if (!finalOrchestrator) throw new Error("The orchestrator did not run.")
		const starts = toolJson(finalOrchestrator.context, "start_lenses") as Array<{
			started?: boolean
			error?: string
			unverified_commands?: Array<{ command: string }>
		}>
		expect(starts).toHaveLength(3)
		expect(starts.slice(0, 2).every((start) => start.started === false)).toBe(true)
		expect(starts[0]?.unverified_commands?.[0]?.command).toBe(successfulCommand)
		expect(starts[1]?.unverified_commands?.[0]?.command).toBe(failedCommand)
		expect(starts[0]?.error).toContain("same relative cwd")
		expect(starts[2]?.started, JSON.stringify(starts)).toBe(true)
		expect(result.state.reconciliation.status).toBe("reconciled")
		const setup = await readReviewSetupState(outputDir)
		expect(setup?.setup).toEqual({ kind: "recipe", commands: [{ command: successfulCommand, cwd: "." }] })
		expect(setup?.worktrees.find((entry) => entry.worktree === "spec")).toMatchObject({
			status: "prepared",
			reason: "Coordinator replay succeeded on attempt 1.",
			logPath: expect.stringContaining("setup.log"),
		})
		const lensPrompt = JSON.stringify(requests.find((request) => request.agent === "spec")?.context.messages)
		expect(lensPrompt).toContain("Your worktree was prepared with:")
		expect(lensPrompt).toContain("process.exit(0)")
	})

	it("reports redirect recipe rejections with corrected-command recovery guidance", async () => {
		vi.stubEnv("KIMCHI_E2E_BASH_HANDOFF_SECONDS", "5")
		const rejectedCommand = `node -e "process.exit(0)" > ../redirect-rejection.log`
		const correctedCommand = `node -e "process.exit(0)" > redirect-rejection.log`
		const start = (command: string): ScriptTurn => ({
			toolCalls: [
				{
					name: "start_lenses",
					arguments: { notes: [], change_brief: "purpose clear", setup: { recipe: [{ command }] } },
				},
			],
		})
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) return { toolCalls: [{ name: "bash", arguments: { command: rejectedCommand } }] }
			if (call.turn === 2) return start(rejectedCommand)
			if (call.turn === 3) return { toolCalls: [{ name: "bash", arguments: { command: correctedCommand } }] }
			if (call.turn === 4) return start(correctedCommand)
			return nextOrchestratorStep(call)
		}
		const { ctx, requests } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		const finalOrchestrator = requests.filter((request) => request.agent === "orchestrator").at(-1)
		if (!finalOrchestrator) throw new Error("The orchestrator did not run.")
		const starts = toolJson(finalOrchestrator.context, "start_lenses") as Array<{
			started?: boolean
			error?: string
			unverified_commands?: Array<{ command: string }>
			unsupported_redirect_commands?: Array<{ command: string }>
		}>
		expect(starts).toHaveLength(2)
		expect(starts[0]?.started).toBe(false)
		expect(starts[0]?.unsupported_redirect_commands).toEqual([{ command: rejectedCommand, cwd: "." }])
		expect(starts[0]?.unverified_commands).toBeUndefined()
		expect(starts[0]?.error).toContain(JSON.stringify(rejectedCommand))
		expect(starts[0]?.error).toContain("unsupported output redirect")
		expect(starts[0]?.error).toContain("relative path that resolves inside the orchestrator worktree")
		expect(starts[0]?.error).toContain("device sink")
		expect(starts[0]?.error).toContain("corrected command")
		expect(starts[0]?.error).toContain("fresh successful execution")
		expect(starts[0]?.error).not.toContain("not observed succeeding")
		expect(starts[0]?.error).not.toContain("Run exactly those command strings")
		expect(starts[1]?.started, JSON.stringify(starts)).toBe(true)
		expect(result.state.reconciliation.status).toBe("reconciled")
	})

	it("verifies and replays commands at a nested worktree-relative cwd", async () => {
		vi.stubEnv("KIMCHI_E2E_BASH_HANDOFF_SECONDS", "5")
		const eventsPath = join(sandbox, "nested-cwd-events")
		const makeDirectory = "mkdir -p packages/app"
		const nestedCommand = `node -e "require('fs').appendFileSync(${javascriptString(eventsPath)}, process.cwd() + '\\n')"`
		const commands = [
			{ command: makeDirectory, cwd: "." },
			{ command: nestedCommand, cwd: "packages/app" },
		]
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) return { toolCalls: [{ name: "bash", arguments: { command: makeDirectory } }] }
			if (call.turn === 2)
				return {
					toolCalls: [{ name: "bash", arguments: { command: nestedCommand, cwd: "packages/app" } }],
				}
			if (call.turn === 3)
				return {
					toolCalls: [
						{
							name: "start_lenses",
							arguments: { notes: [], change_brief: "purpose clear", setup: { recipe: commands } },
						},
					],
				}
			return nextOrchestratorStep(call)
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))

		expect(result.state.reconciliation.status, result.state.reconciliation.reason).toBe("reconciled")
		const events = readFileSync(eventsPath, "utf8").trim().split("\n")
		expect(events).toHaveLength(2)
		expect(events.filter((cwd) => cwd.endsWith("packages/app"))).toHaveLength(2)
		expect((await readReviewSetupState(outputDir))?.worktrees.find((entry) => entry.worktree === "spec")?.status).toBe(
			"prepared",
		)
	})

	it("accepts a recipe whose cwd starts with ./", async () => {
		vi.stubEnv("KIMCHI_E2E_BASH_HANDOFF_SECONDS", "5")
		const command = `node -e "process.exit(0)"`
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) return { toolCalls: [{ name: "bash", arguments: { command: "mkdir -p packages/app" } }] }
			if (call.turn === 2) return { toolCalls: [{ name: "bash", arguments: { command, cwd: "./packages/app" } }] }
			if (call.turn === 3) {
				const recipe = [
					{ command: "mkdir -p packages/app", cwd: "." },
					{ command, cwd: "./packages/app" },
				]
				return {
					toolCalls: [
						{ name: "start_lenses", arguments: { notes: [], change_brief: "purpose clear", setup: { recipe } } },
					],
				}
			}
			return nextOrchestratorStep(call)
		}
		const { ctx } = await scriptedContext(script)
		await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		const spec = (await readReviewSetupState(outputDir))?.worktrees.find((entry) => entry.worktree === "spec")
		expect(spec?.status, spec?.reason).toBe("prepared")
	})

	it("marks a twice-failed replay failed and launches that lens read-only without blocking the next setup", async () => {
		vi.stubEnv("KIMCHI_E2E_BASH_HANDOFF_SECONDS", "5")
		const command = `node -e "process.exit(!process.cwd().includes('orchestrator-head-') && process.cwd().includes('spec') ? 1 : 0)"`
		const profiles = new Map<string, { toolNames?: readonly string[]; prompt: string }>()
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) return { toolCalls: [{ name: "bash", arguments: { command } }] }
			if (call.turn === 2)
				return {
					toolCalls: [
						{
							name: "start_lenses",
							arguments: { notes: [], change_brief: "purpose clear", setup: { recipe: [{ command }] } },
						},
					],
				}
			return nextOrchestratorStep(call)
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec", "standards"],
				concurrency: 2,
				spawnAgent: ({ ctx: parent, type, prompt, options }) => {
					profiles.set(options.description?.replace("Review writer ", "") ?? "unknown", {
						toolNames: options.toolNames,
						prompt,
					})
					return runAgent(parent, type, prompt, options)
				},
			}),
		)
		expect(result.state.reconciliation.status).toBe("reconciled")
		const setup = await readReviewSetupState(outputDir)
		expect(setup?.worktrees.find((entry) => entry.worktree === "spec")?.status).toBe("failed")
		expect(setup?.worktrees.find((entry) => entry.worktree === "spec")?.reason).toContain("Retry also failed")
		expect(setup?.worktrees.find((entry) => entry.worktree === "standards")?.status).toBe("prepared")
		expect(result.state.lenses.find((lens) => lens.id === "standards")?.status).toBe("submitted")
		expect(profiles.get("spec")?.toolNames).toEqual(["read", "grep", "find"])
		expect(profiles.get("spec")?.prompt).toContain("This lens is read-only because its worktree could not be prepared")
		expect(profiles.get("spec")?.prompt).toContain("Do not refile the already-recorded setup environment gap")
		expect(profiles.get("standards")?.prompt).toContain("Execute best effort using the prepared environment.")
		expect(profiles.get("standards")?.prompt).not.toContain("This lens is read-only")
	})

	it("uses the read-only profile for unavailable lens and follow-up worktrees", async () => {
		const profiles = new Map<string, { toolNames?: readonly string[]; prompt: string }>()
		let followUps = 0
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			return nextOrchestratorStep(call, {
				failedSetup: true,
				beforeFinal: () =>
					followUps++ === 0
						? {
								toolCalls: [
									{
										name: "start_follow_up",
										arguments: { prompt: "FOLLOW_UP_TEST 1\nInspect the unavailable environment.", revision: "head" },
									},
								],
							}
						: undefined,
			})
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				spawnAgent: ({ ctx: parent, type, prompt, options }) => {
					profiles.set(options.description?.replace("Review writer ", "") ?? "unknown", {
						toolNames: options.toolNames,
						prompt,
					})
					return runAgent(parent, type, prompt, options)
				},
			}),
		)
		expect(result.state.reconciliation.status).toBe("reconciled")
		for (const writer of ["spec", "follow-up-1"]) {
			expect(profiles.get(writer)?.toolNames).toEqual(["read", "grep", "find"])
			expect(profiles.get(writer)?.prompt).toContain("Private fixture credentials are unavailable")
			expect(profiles.get(writer)?.prompt).toContain("do not refile")
		}
		expect(
			(await readReviewSetupState(outputDir))?.worktrees.find((entry) => entry.worktree === "follow-up-1")?.status,
		).toBe("unavailable")
	})

	it("replays setup serially in registry order and starts a lens while later setups remain queued", async () => {
		vi.stubEnv("KIMCHI_E2E_BASH_HANDOFF_SECONDS", "5")
		const eventsPath = join(sandbox, "serial-setup-events")
		const releaseStandardsPath = join(sandbox, "release-standards-setup")
		const command = `node -e "const fs=require('fs');const cwd=process.cwd();if(cwd.includes('orchestrator-head-'))process.exit(0);const events=${javascriptString(eventsPath)};const record=(event)=>fs.appendFileSync(events,JSON.stringify({event,cwd})+'\\n');record('start');const finish=()=>record('end');if(!cwd.includes('standards')){finish();}else{const deadline=Date.now()+10000;const poll=()=>{if(fs.existsSync(${javascriptString(releaseStandardsPath)})){finish();return;}if(Date.now()>deadline)throw new Error('Timed out waiting for the first lens.');setTimeout(poll,10);};poll();}"`
		type SetupEvent = { event: "start" | "end"; cwd: string }
		const readEvents = (): SetupEvent[] =>
			!existsSync(eventsPath)
				? []
				: readFileSync(eventsPath, "utf8")
						.trim()
						.split("\n")
						.filter(Boolean)
						.map((line) => JSON.parse(line) as SetupEvent)
		let eventsAtSpecStart: SetupEvent[] = []
		const script: PanelScript = (call) => {
			if (call.agent === "orchestrator") {
				if (call.turn === 1) return { toolCalls: [{ name: "bash", arguments: { command } }] }
				if (call.turn === 2)
					return {
						toolCalls: [
							{
								name: "start_lenses",
								arguments: { notes: [], change_brief: "purpose clear", setup: { recipe: [{ command }] } },
							},
						],
					}
				return nextOrchestratorStep(call)
			}
			if (call.agent === "spec" && call.turn === 1) {
				eventsAtSpecStart = readEvents()
				writeFileSync(releaseStandardsPath, "continue")
			}
			return defaultScript(call)
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(
			runOptions(ctx, await target(), { lenses: ["spec", "standards", "operational"], concurrency: 2 }),
		)
		expect(result.state.reconciliation.status).toBe("reconciled")
		expect(eventsAtSpecStart.some((event) => event.event === "end" && event.cwd.includes("spec"))).toBe(true)
		expect(eventsAtSpecStart.some((event) => event.event === "end" && event.cwd.includes("standards"))).toBe(false)
		expect(eventsAtSpecStart.some((event) => event.cwd.includes("operational"))).toBe(false)

		const events = readEvents()
		const starts = events
			.filter((event) => event.event === "start")
			.map((event) => ["spec", "standards", "operational"].find((id) => event.cwd.includes(id)) ?? "unknown")
		expect(starts).toEqual(["spec", "standards", "operational"])
		let active = 0
		let maxActive = 0
		for (const event of events) {
			active += event.event === "start" ? 1 : -1
			expect(active).toBeGreaterThanOrEqual(0)
			maxActive = Math.max(maxActive, active)
		}
		expect(maxActive).toBe(1)
		expect(active).toBe(0)
		const setup = await readReviewSetupState(outputDir)
		for (const writer of ["spec", "standards", "operational"]) {
			expect(setup?.worktrees.find((entry) => entry.worktree === writer)?.status).toBe("prepared")
		}
	})

	it("settles queued setup outcomes when reserve aborts an earlier replay", async () => {
		vi.stubEnv("KIMCHI_E2E_BASH_HANDOFF_SECONDS", "5")
		const eventsPath = join(sandbox, "reserve-setup-events")
		const command = `node -e "require('fs').appendFileSync(${javascriptString(eventsPath)}, process.cwd() + '\\n'); if (!process.cwd().includes('orchestrator-head-')) setTimeout(() => {}, 10000)"`
		const controller = new AbortController()
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) return { toolCalls: [{ name: "bash", arguments: { command } }] }
			if (call.turn === 2)
				return {
					toolCalls: [
						{
							name: "start_lenses",
							arguments: { notes: [], change_brief: "purpose clear", setup: { recipe: [{ command }] } },
						},
					],
				}
			return nextOrchestratorStep(call)
		}
		const { ctx } = await scriptedContext(script)
		const running = runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec", "standards"],
				concurrency: 2,
				signal: controller.signal,
			}),
		)
		const abortBy = Date.now() + 5_000
		while (!existsSync(eventsPath) || readFileSync(eventsPath, "utf8").trim().split("\n").length < 2) {
			if (Date.now() > abortBy) {
				controller.abort(new Error("Fixture could not observe setup replay start."))
				throw new Error("Timed out waiting for queued setup replay.")
			}
			await waitForDelay(20)
		}
		controller.abort(new Error("Exercise setup reserve."))
		await running

		const setup = await readReviewSetupState(outputDir)
		expect(setup?.worktrees.find((entry) => entry.worktree === "standards")).toMatchObject({
			status: "unavailable",
			reason: "The reconciliation reserve began before setup replay started.",
		})
	})

	it("cancels an active follow-up when reserve interrupts its setup replay", async () => {
		vi.stubEnv("KIMCHI_E2E_BASH_HANDOFF_SECONDS", "5")
		const eventsPath = join(sandbox, "reserve-follow-up-setup-events")
		const command = `node -e "require('fs').appendFileSync(${javascriptString(eventsPath)}, process.cwd() + '\\n'); if (process.cwd().includes('follow-up-1')) setTimeout(() => {}, 10000)"`
		const controller = new AbortController()
		let followUpRequested = false
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) return { toolCalls: [{ name: "bash", arguments: { command } }] }
			if (call.turn === 2)
				return {
					toolCalls: [
						{
							name: "start_lenses",
							arguments: { notes: [], change_brief: "purpose clear", setup: { recipe: [{ command }] } },
						},
					],
				}
			return nextOrchestratorStep(call, {
				beforeFinal: () => {
					if (followUpRequested) return undefined
					followUpRequested = true
					return {
						toolCalls: [
							{
								name: "start_follow_up",
								arguments: { prompt: "FOLLOW_UP_TEST 1\nVerify setup cancellation.", revision: "head" },
							},
						],
					}
				},
			})
		}
		const { ctx, requests } = await scriptedContext(script)
		const running = runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				concurrency: 1,
				signal: controller.signal,
			}),
		)
		let replayObserved = false
		const abortBy = Date.now() + 10_000
		while (!replayObserved && Date.now() < abortBy) {
			replayObserved =
				existsSync(eventsPath) &&
				readFileSync(eventsPath, "utf8")
					.split("\n")
					.some((line) => line.includes("follow-up-1"))
			if (!replayObserved) await waitForDelay(20)
		}
		controller.abort(new Error("Exercise follow-up setup reserve."))
		await running

		expect(replayObserved).toBe(true)
		const followUp = (await readReviewOrchestrationState(outputDir))?.followUps.find(
			(entry) => entry.id === "follow-up-1",
		)
		expect(followUp).toMatchObject({
			status: "cancelled",
			error: "The reconciliation reserve began before this follow-up launched.",
		})
		expect(requests.some((request) => request.agent === "follow-up-1")).toBe(false)
		expect(
			(await readReviewSetupState(outputDir))?.worktrees.find((entry) => entry.worktree === "follow-up-1"),
		).toMatchObject({ status: "failed", reason: "Review setup was aborted." })
	})

	it("preserves recipe outcomes across crash wrap-up and prepares a new follow-up before launch", async () => {
		vi.stubEnv("KIMCHI_E2E_BASH_HANDOFF_SECONDS", "5")
		let resume = false
		let redeclared = false
		let followUpRequested = false
		let followUpSetupAtLaunch: string | undefined
		const eventsPath = join(sandbox, "resumed-setup-events")
		const command = `node -e "require('fs').appendFileSync(${javascriptString(eventsPath)}, process.cwd() + '\\n')"`
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (resume && !redeclared) {
				redeclared = true
				return {
					toolCalls: [
						{
							name: "start_lenses",
							arguments: {
								notes: [],
								change_brief: "Replacement fixture change brief.",
								setup: { unavailable: "Fresh declaration ignored." },
							},
						},
					],
				}
			}
			if (resume) {
				return nextOrchestratorStep(call, {
					beforeFinal: () => {
						if (followUpRequested) return undefined
						followUpRequested = true
						return {
							toolCalls: [
								{
									name: "start_follow_up",
									arguments: { prompt: "FOLLOW_UP_TEST 1\nVerify setup after resume.", revision: "head" },
								},
							],
						}
					},
				})
			}
			if (call.turn === 1) return { toolCalls: [{ name: "bash", arguments: { command } }] }
			if (call.turn === 2)
				return {
					toolCalls: [
						{
							name: "start_lenses",
							arguments: {
								notes: [],
								change_brief: "Initial fixture change brief.",
								setup: { recipe: [{ command }] },
							},
						},
					],
				}
			return nextOrchestratorStep(call)
		}
		const { ctx, requests } = await scriptedContext(script)
		await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		const before = await readReviewSetupState(outputDir)
		const briefBeforeResume = (await readReviewOrchestrationState(outputDir))?.changeBrief
		const executionsBeforeResume = readFileSync(eventsPath, "utf8")
		const store = await ReviewPanelStateStore.load(outputDir)
		await store.update((state) => {
			state.reconciliation = { status: "pending", reason: "Semantic reconciliation still needs the orchestrator." }
		})
		await store.close()

		resume = true
		await wrapUpReviewPanel({
			ctx,
			pi: createExtensionApi().api,
			outputDir,
			rootDir: join(sandbox, "resume-setup-worktrees"),
			execute: true,
			spawnAgent: async ({ ctx: parent, type, prompt, options }) => {
				if (options.description === "Review writer follow-up-1") {
					followUpSetupAtLaunch = (await readReviewSetupState(outputDir))?.worktrees.find(
						(entry) => entry.worktree === "follow-up-1",
					)?.status
				}
				return runAgent(parent, type, prompt, options)
			},
		})

		const after = await readReviewSetupState(outputDir)
		expect((await readReviewOrchestrationState(outputDir))?.changeBrief).toBe(briefBeforeResume)
		expect(after?.setup).toEqual(before?.setup)
		expect(after?.worktrees.find((entry) => entry.worktree === "spec")).toEqual(
			before?.worktrees.find((entry) => entry.worktree === "spec"),
		)
		expect(after?.worktrees.find((entry) => entry.worktree === "follow-up-1")?.status).toBe("prepared")
		expect(followUpSetupAtLaunch).toBe("prepared")
		const executionsAfterResume = readFileSync(eventsPath, "utf8")
		expect(executionsAfterResume.startsWith(executionsBeforeResume)).toBe(true)
		expect(executionsAfterResume.trim().split("\n")).toHaveLength(3)
		const finalOrchestrator = requests.filter((request) => request.agent === "orchestrator").at(-1)
		if (!finalOrchestrator) throw new Error("The resumed orchestrator did not run.")
		expect(toolJson(finalOrchestrator.context, "start_lenses").at(-1)).toMatchObject({
			started: false,
			resumed: true,
			setup_ignored: true,
		})
	})

	it("rejects setup declarations in static reviews before launching lenses", async () => {
		let rejection: unknown
		let setupAfterRejection: unknown
		let lensesStartedAfterRejection: boolean | undefined
		const script: PanelScript = async (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) {
				return {
					toolCalls: [
						{
							name: "start_lenses",
							arguments: {
								notes: [],
								change_brief: "purpose clear",
								setup: { not_needed: "Unexpected static setup." },
							},
						},
					],
				}
			}
			if (call.turn === 2) {
				rejection = toolJson(call.context, "start_lenses").at(-1)
				setupAfterRejection = (await readReviewSetupState(outputDir))?.setup
				lensesStartedAfterRejection = (await readReviewOrchestrationState(outputDir))?.lensesStarted
				return nextOrchestratorStep({ ...call, turn: 1 })
			}
			return nextOrchestratorStep(call)
		}
		const { ctx } = await scriptedContext(script, { plan: true })
		const result = await runReviewPanel(runOptions(ctx, await target(), { execute: false, lenses: ["spec"] }))

		expect(rejection).toMatchObject({ started: false, error: expect.stringContaining("Static reviews") })
		expect(setupAfterRejection).toBeUndefined()
		expect(lensesStartedAfterRejection).toBe(false)
		expect(result.state.reconciliation.status).toBe("reconciled")
	})

	it("keeps the complete static review and its follow-up read-only without execution gaps", async () => {
		let followUps = 0
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") {
				if (call.turn === 2) {
					return {
						toolCalls: [
							{
								name: "submit_summary",
								arguments: { body: `${call.agent} completed static inspection.`, environment_gaps: [] },
							},
						],
					}
				}
				return defaultScript(call)
			}
			return nextOrchestratorStep(call, {
				beforeFinal: () =>
					followUps++ === 0
						? {
								toolCalls: [
									{
										name: "start_follow_up",
										arguments: {
											prompt: "FOLLOW_UP_TEST 1\nInspect the guard read-only; no setup is needed.",
											revision: "head",
										},
									},
								],
							}
						: undefined,
			})
		}
		const { ctx, requests } = await scriptedContext(script, { plan: true })
		const result = await runReviewPanel(runOptions(ctx, await target(), { execute: false, lenses: ["spec"] }))
		expect(result.findings).toHaveLength(2)
		const staticStatement =
			"Static read-only review: no code was run. Execution was unavailable by design; per-lens execution gaps are not expected."
		expect(result.summary.body.split(staticStatement)).toHaveLength(2)
		expect(result.summary.body).not.toContain("Environment gaps encountered by lenses:")
		expect(result.summary.environment_gaps).toEqual([])
		expect((await readReviewSetupState(outputDir))?.worktrees.every((entry) => entry.status === "static")).toBe(true)
		expect((await readReviewOrchestrationState(outputDir))?.followUps).toHaveLength(1)
		for (const agent of ["orchestrator", "spec", "follow-up-1"]) {
			const messages = JSON.stringify(
				requests.find((request) => request.agent === agent && request.turn === 1)?.context.messages,
			)
			expect(messages).toContain("Pinned full git diff --function-context")
			expect(messages).toContain("diff.patch")
			expect(messages).toContain("offset and limit")
			expect(messages).toContain("Execution is unavailable by design")
			expect(messages).toContain("no per-lens execution gaps are expected")
			expect(messages).toContain("read, grep, or find failures are reportable environment gaps")
		}
	})

	it("starts read-only lenses after unavailable setup and reaps an orchestrator background test", async () => {
		const pidPath = join(sandbox, "background-test.pid")
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) return nextOrchestratorStep(call, { failedSetup: true })
			if (call.turn === 2)
				return {
					toolCalls: [
						{
							name: "bash",
							arguments: {
								command: `printf '%s' $$ > ${JSON.stringify(pidPath)}; exec sleep 30`,
								description: "relevant fixture tests",
							},
						},
					],
				}
			return nextOrchestratorStep(call, {
				suite: { status: "partial", note: "The still-running fixture command was stopped by coordinator cleanup." },
			})
		}
		const { ctx } = await scriptedContext(script, { sessions: true })
		let activeTools: string[] = []
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				agent: {
					maxTurns: 20,
					maxDuration: 30,
					inactivityTimeout: 30_000,
					onSessionCreated: (session) => {
						if (session.getToolDefinition("start_lenses")) activeTools = session.getActiveToolNames()
					},
				},
			}),
		)
		expect(activeTools).toContain("bash_control")
		const sessionFile = (await readReviewOrchestrationState(outputDir))?.orchestrator.sessionFile
		const bashResult = readFileSync(sessionFile ?? "", "utf8")
			.split("\n")
			.filter(Boolean)
			.map(
				(line) =>
					JSON.parse(line) as {
						message?: { role?: string; toolName?: string; details?: { handoff?: boolean; handle?: string } }
					},
			)
			.find((entry) => entry.message?.role === "toolResult" && entry.message.toolName === "bash")
		expect(bashResult?.message?.details).toMatchObject({ handoff: true })
		expect(bashResult?.message?.details?.handle).toEqual(expect.any(String))
		expect(result.state.lenses[0]?.status).toBe("submitted")
		expect(result.summary.body).toContain("spec: Private fixture credentials are unavailable")
		expect(result.summary.body).toContain("Relevant tests: partial")
		expect((await readReviewSetupState(outputDir))?.worktrees.find((entry) => entry.worktree === "spec")?.status).toBe(
			"unavailable",
		)
		const pid = Number(readFileSync(pidPath, "utf8"))
		expect(pid).toBeGreaterThan(0)
		expect(() => process.kill(pid, 0)).toThrow()
	})

	it("starts read-only lenses at setup cutoff and keeps a late brief for follow-ups and reconciliation", async () => {
		let specProfile: { toolNames?: readonly string[]; prompt: string } | undefined
		const brief = "Stated source: scripted fixture intent. Preserve the pinned export contract; no non-goals stated."
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1)
				return { toolCalls: [{ name: "wait_for_results", arguments: { timeout_seconds: 1 } }], delayMs: 50 }
			if (call.turn === 2) return nextOrchestratorStep({ ...call, turn: 1 })
			return nextOrchestratorStep(call, {
				beforeFinal: () =>
					toolJson(call.context, "start_follow_up").length === 0
						? {
								toolCalls: [
									{
										name: "start_follow_up",
										arguments: {
											prompt: "FOLLOW_UP_TEST 1\nVerify the late brief reaches this follow-up.",
											revision: "head",
										},
									},
								],
							}
						: undefined,
			})
		}
		const { ctx, requests } = await scriptedContext(script)
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				deadline: Date.now() + 2000,
				finalWriteHeadroomMs: 50,
				reconciliationReserveMs: 0,
				spawnAgent: ({ ctx: parent, type, prompt, options }) => {
					if (options.description === "Review writer spec") {
						specProfile = { toolNames: options.toolNames, prompt }
					}
					return runAgent(parent, type, prompt, options)
				},
			}),
		)
		expect(result.findings).toHaveLength(2)
		expect((await readReviewSetupState(outputDir))?.cutoffFired).toBe(true)
		expect(result.summary.body).toContain("Setup did not finish before the cutoff")
		expect(result.summary.coverage?.status).toBe("complete")
		expect(result.summary.completion?.time_limit_reached).toBe(false)
		expect((await readReviewOrchestrationState(outputDir))?.changeBrief).toBe(brief)
		expect(specProfile?.prompt).toContain("purpose unclear")
		expect(specProfile?.toolNames).toEqual(["read", "grep", "find"])
		expect(specProfile?.prompt).toContain("This lens is read-only because its worktree could not be prepared")
		const followUp = requests.find((request) => request.agent === "follow-up-1")
		expect(JSON.stringify(followUp?.context.messages)).toContain(brief)
		expect(JSON.stringify(followUp?.context.messages)).not.toContain("the orchestrator did not produce a change brief")
		const request = JSON.parse(readFileSync(reviewPanelPaths(outputDir).reconciliationRequestPath, "utf8"))
		expect(request.change_brief).toBe(brief)
	})

	it("keeps the cutoff brief when a late start_lenses write wins the lens worker race", async () => {
		let specProfile: { toolNames?: readonly string[]; prompt: string } | undefined
		const brief = "Stated source: scripted fixture intent. Preserve the pinned export contract; no non-goals stated."
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1)
				return { toolCalls: [{ name: "wait_for_results", arguments: { timeout_seconds: 1 } }], delayMs: 50 }
			return nextOrchestratorStep({ ...call, turn: 1 })
		}
		const updateOrchestration = ReviewOrchestrationStore.prototype.updateOrchestration
		let releaseCutoffWrite: (() => void) | undefined
		const briefWritten = new Promise<void>((resolve) => {
			releaseCutoffWrite = resolve
		})
		let heldCutoffWrite = false
		vi.spyOn(ReviewOrchestrationStore.prototype, "updateOrchestration").mockImplementation(function (
			this: ReviewOrchestrationStore,
			mutator: (state: ReviewOrchestrationState) => void,
		) {
			const isCutoffWrite =
				!heldCutoffWrite && this.setupState.cutoffFired === true && this.orchestrationState.changeBrief === undefined
			if (!isCutoffWrite) {
				const operation = updateOrchestration.call(this, mutator)
				void operation.then(() => {
					if (this.orchestrationState.changeBrief !== undefined) releaseCutoffWrite?.()
				})
				return operation
			}
			heldCutoffWrite = true
			// The cutoff's own orchestration write lands after the late brief, so
			// start_lenses wins the race to launch the lens workers.
			return (async () => {
				await briefWritten
				return updateOrchestration.call(this, mutator)
			})()
		})
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				deadline: Date.now() + 2000,
				finalWriteHeadroomMs: 50,
				reconciliationReserveMs: 0,
				spawnAgent: ({ ctx: parent, type, prompt, options }) => {
					if (options.description === "Review writer spec") {
						specProfile = { toolNames: options.toolNames, prompt }
					}
					return runAgent(parent, type, prompt, options)
				},
			}),
		)
		expect(heldCutoffWrite).toBe(true)
		expect(result.findings.length).toBeGreaterThan(0)
		// The cutoff fired before the brief existed, so the lens it launched
		// reviews without a brief even though a late brief was reported.
		expect(specProfile?.prompt).toContain("purpose unclear")
		expect(specProfile?.prompt).not.toContain(brief)
		expect(specProfile?.prompt).toContain("This lens is read-only because its worktree could not be prepared")
		// The late brief still serves follow-ups and reconciliation.
		expect((await readReviewOrchestrationState(outputDir))?.changeBrief).toBe(brief)
	})

	it("keeps cutoff setup outcomes authoritative when a late start_lenses write finishes", async () => {
		let specTools: readonly string[] | undefined
		let interleaved = false
		const updateSetup = ReviewOrchestrationStore.prototype.updateSetup
		vi.spyOn(ReviewOrchestrationStore.prototype, "updateSetup").mockImplementation(function (
			this: ReviewOrchestrationStore,
			mutator: (state: ReviewSetupState) => void,
		) {
			const initialStart =
				!interleaved &&
				!this.orchestrationState.lensesStarted &&
				this.setupState.setup === undefined &&
				this.setupState.worktrees.some((worktree) => worktree.worktree === "spec")
			if (!initialStart) return updateSetup.call(this, mutator)
			interleaved = true
			return (async () => {
				// The cutoff's serialized update can win after start_lenses passes its
				// initial lensesStarted check but before its own setup write begins.
				await updateSetup.call(this, (state) => {
					state.cutoffFired = true
					state.setup = { kind: "unavailable", reason: "Setup did not finish before the cutoff." }
					for (const worktree of state.worktrees) {
						worktree.status = "unavailable"
						worktree.reason = "Setup did not finish before the cutoff."
						worktree.note = "Setup did not finish before the cutoff."
					}
				})
				await updateSetup.call(this, mutator)
			})()
		})
		const { ctx } = await scriptedContext(defaultScript)
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				spawnAgent: ({ ctx: parent, type, prompt, options }) => {
					if (options.description === "Review writer spec") specTools = options.toolNames
					return runAgent(parent, type, prompt, options)
				},
			}),
		)

		expect(interleaved).toBe(true)
		expect((await readReviewSetupState(outputDir))?.worktrees).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ worktree: "spec", status: "unavailable", reason: expect.stringContaining("cutoff") }),
			]),
		)
		expect(result.summary.body).toContain("Setup did not finish before the cutoff")
		expect(specTools).toEqual(["read", "grep", "find"])
	})

	it("preserves design findings through submission, reconciliation, and final publication", async () => {
		const script: PanelScript = (call) => {
			if (call.agent === "spec" && call.turn === 1) {
				return {
					toolCalls: [
						{
							name: "submit_finding",
							arguments: {
								...panelFinding("The documented tradeoff has a concrete impact on the main flow."),
								type: "design",
								priority: "P3",
							},
						},
					],
				}
			}
			return defaultScript(call)
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))

		expect(result.findings).toHaveLength(1)
		expect(result.findings[0]).toMatchObject({ type: "design", priority: "P3" })
		expect(result.state.reconciliation.semantic?.findings[0]?.type).toBe("design")
	})

	it("starts follow-ups asynchronously, allows other tools, and returns updated shared setup and results", async () => {
		let launchedAt = 0
		let acknowledgementDelayMs: number | undefined
		let acknowledgement: unknown
		let readBeforeFollowUpResult = false
		const script: PanelScript = (call) => {
			if (call.agent.startsWith("follow-up")) {
				const turn = defaultScript(call)
				return call.turn === 1 ? { ...turn, delayMs: 3000 } : turn
			}
			if (call.agent !== "orchestrator") return defaultScript(call)
			const acknowledgements = toolJson(call.context, "start_follow_up")
			const hasRead = call.context.messages.some(
				(message) => message.role === "toolResult" && message.toolName === "read",
			)
			if (acknowledgements.length === 1 && !hasRead) {
				acknowledgementDelayMs = Date.now() - launchedAt
				acknowledgement = acknowledgements[0]
				const waits = toolJson(call.context, "wait_for_results") as Array<{ results?: Array<{ id?: string }> }>
				readBeforeFollowUpResult = waits.every(
					(value) => !(value.results ?? []).some((result) => result.id === "follow-up-1"),
				)
				return { toolCalls: [{ name: "read", arguments: { path: "value.ts" } }] }
			}
			return nextOrchestratorStep(call, {
				beforeFinal: () => {
					if (launchedAt > 0) return undefined
					launchedAt = Date.now()
					return {
						toolCalls: [
							{
								name: "start_follow_up",
								arguments: {
									prompt: "FOLLOW_UP_TEST 1\nVerify the focused finding.",
									revision: "head",
									shared: {
										artifacts: ["updated follow-up artifact"],
										paths: ["fixture/updated-shared"],
										commands: ["run the updated follow-up check"],
									},
								},
							},
						],
					}
				},
			})
		}
		const { ctx, requests } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))

		expect(acknowledgement).toMatchObject({ accepted: true, status: "queued", id: "follow-up-1" })
		expect(acknowledgement).not.toHaveProperty("candidates")
		expect(acknowledgementDelayMs).toBeLessThan(2000)
		expect(readBeforeFollowUpResult).toBe(true)
		expect(result.state.candidates.map((candidate) => candidate.id)).toEqual(["spec-1", "follow-up-1-1"])
		const followUpMessages = JSON.stringify(
			requests.find((request) => request.agent === "follow-up-1")?.context.messages,
		)
		expect(followUpMessages).toContain("updated follow-up artifact")
		expect(followUpMessages).toContain("fixture/updated-shared")
		expect(followUpMessages).toContain("run the updated follow-up check")
		expect(followUpMessages).not.toContain("shared fixture artifact")
		expect(followUpMessages).toContain("Stated source: scripted fixture intent")
		const lensMessages = JSON.stringify(requests.find((request) => request.agent === "spec")?.context.messages)
		expect(lensMessages).toContain("shared fixture artifact")
		expect(lensMessages).not.toContain("updated follow-up artifact")
		expect(lensMessages).toContain("Stated source: scripted fixture intent")
		expect((await readReviewOrchestrationState(outputDir))?.changeBrief).toBe(
			"Stated source: scripted fixture intent. Preserve the pinned export contract; no non-goals stated.",
		)
		const lastRequest = requests.at(-1)
		const waits = lastRequest
			? (toolJson(lastRequest.context, "wait_for_results") as Array<{ results?: Array<{ id?: string }> }>)
			: []
		expect(waits.flatMap((value) => value.results ?? []).some((report) => report.id === "follow-up-1")).toBe(true)
	})

	it.each([
		{ outcome: "a terminal provider error", providerError: true, expectedError: "terminal provider error" },
		{ outcome: "a missing stop reason", providerError: false, expectedError: "no final assistant stop reason" },
	])("marks a follow-up failed after $outcome despite prior submissions", async ({ providerError, expectedError }) => {
		let launched = false
		const script: PanelScript = (call) => {
			if (call.agent === "follow-up-1" && call.turn === 3) {
				if (providerError) throw new Error("scripted terminal provider failure")
				return { ...defaultScript(call), omitStopReason: true }
			}
			if (call.agent !== "orchestrator") return defaultScript(call)
			return nextOrchestratorStep(call, {
				beforeFinal: () => {
					if (launched) return undefined
					launched = true
					return {
						toolCalls: [
							{
								name: "start_follow_up",
								arguments: { prompt: "FOLLOW_UP_TEST 1\nVerify the focused finding.", revision: "head" },
							},
						],
					}
				},
			})
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))

		expect(result.state.candidates.some((candidate) => candidate.lens === "follow-up-1")).toBe(true)
		const followUp = (await readReviewOrchestrationState(outputDir))?.followUps.find(
			(entry) => entry.id === "follow-up-1",
		)
		expect(followUp).toMatchObject({ id: "follow-up-1", status: "failed" })
		expect(followUp?.error).toContain(expectedError)
	})

	it("queues a follow-up for a free slot from the lens budget", async () => {
		const running = new Set<string>()
		const starts: string[] = []
		let maximumActive = 0
		let standardsRunningAtQueue = false
		let launched = false
		let releaseStandards!: () => void
		const standardsGate = new Promise<void>((resolve) => {
			releaseStandards = resolve
		})
		let released = false
		const script: PanelScript = async (call) => {
			if (call.agent === "standards" && call.turn === 1) {
				await standardsGate
				return defaultScript(call)
			}
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) return nextOrchestratorStep(call)
			const waits = toolJson(call.context, "wait_for_results") as Array<{ results?: Array<{ id?: string }> }>
			const completed = new Set(waits.flatMap((value) => (value.results ?? []).map((result) => result.id)))
			if (!launched && completed.has("spec")) {
				launched = true
				return {
					toolCalls: [
						{
							name: "start_follow_up",
							arguments: { prompt: "FOLLOW_UP_TEST 1\nVerify the newly reported finding.", revision: "head" },
						},
					],
				}
			}
			if (!released && toolJson(call.context, "start_follow_up").length === 1) {
				// A published lens result can reach the orchestrator before its slot starts the next lens.
				await vi.waitFor(
					() => {
						expect(running.has("standards")).toBe(true)
					},
					{ timeout: 5000 },
				)
				standardsRunningAtQueue = running.has("standards")
				released = true
				releaseStandards()
			}
			if (!waitDone(call.context))
				return { toolCalls: [{ name: "wait_for_results", arguments: { timeout_seconds: 1 } }] }
			return {
				toolCalls: [
					{ name: "submit_reconciliation", arguments: reconciliationArguments(candidatesFromContext(call.context)) },
				],
			}
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec", "standards"],
				concurrency: 1,
				spawnAgent: ({ ctx: parent, type, prompt, options }) => {
					const writer = options.description?.replace("Review writer ", "") ?? "unknown"
					if (writer !== "orchestrator") {
						running.add(writer)
						starts.push(writer)
						maximumActive = Math.max(maximumActive, running.size)
					}
					return runAgent(parent, type, prompt, options).finally(() => running.delete(writer))
				},
			}),
		)

		expect(standardsRunningAtQueue).toBe(true)
		expect(starts).toEqual(["spec", "standards", "follow-up-1"])
		expect(maximumActive).toBe(1)
		expect(result.state.candidates.map((candidate) => candidate.id)).toEqual(["spec-1", "standards-1", "follow-up-1-1"])
	})

	it("snapshots shared setup when each follow-up is queued", async () => {
		let releaseSpec!: () => void
		const specGate = new Promise<void>((resolve) => {
			releaseSpec = resolve
		})
		let released = false
		const script: PanelScript = async (call) => {
			if (call.agent === "spec" && call.turn === 1) {
				await specGate
				return defaultScript(call)
			}
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) return nextOrchestratorStep(call)
			const starts = toolJson(call.context, "start_follow_up")
			if (starts.length < 2) {
				const id = starts.length + 1
				return {
					toolCalls: [
						{
							name: "start_follow_up",
							arguments: {
								prompt: `FOLLOW_UP_TEST ${id}\nVerify the focused finding.`,
								revision: "head",
								shared: { artifacts: [`follow-up ${id} artifact`], paths: [], commands: [] },
							},
						},
					],
				}
			}
			if (!released) {
				released = true
				releaseSpec()
			}
			if (!waitDone(call.context))
				return { toolCalls: [{ name: "wait_for_results", arguments: { timeout_seconds: 1 } }] }
			return {
				toolCalls: [
					{ name: "submit_reconciliation", arguments: reconciliationArguments(candidatesFromContext(call.context)) },
				],
			}
		}
		const { ctx, requests } = await scriptedContext(script)
		await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"], concurrency: 1 }))

		const first = JSON.stringify(requests.find((request) => request.agent === "follow-up-1")?.context.messages)
		const second = JSON.stringify(requests.find((request) => request.agent === "follow-up-2")?.context.messages)
		expect(first).toContain("follow-up 1 artifact")
		expect(first).not.toContain("follow-up 2 artifact")
		expect(second).toContain("follow-up 2 artifact")
	})

	it("publishes a cancelled result for a queued follow-up when reserve begins", async () => {
		const script: PanelScript = async (call) => {
			if (call.agent === "spec" && call.turn === 1) return { ...defaultScript(call), delayMs: 1500 }
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) return nextOrchestratorStep(call)
			if (toolJson(call.context, "start_follow_up").length === 0) {
				return {
					toolCalls: [
						{
							name: "start_follow_up",
							arguments: { prompt: "FOLLOW_UP_TEST 1\nVerify the queued finding.", revision: "head" },
						},
					],
				}
			}
			if (waitDone(call.context)) {
				return {
					toolCalls: [
						{
							name: "submit_reconciliation",
							arguments: reconciliationArguments(candidatesFromContext(call.context)),
						},
					],
				}
			}
			if (toolJson(call.context, "wait_for_results").length >= 2)
				return { text: "Queued follow-up remained pending at reserve." }
			if (toolJson(call.context, "wait_for_results").length === 1) await waitForDelay(1200)
			return { toolCalls: [{ name: "wait_for_results", arguments: { timeout_seconds: 1 } }] }
		}
		const { ctx, requests } = await scriptedContext(script)
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				concurrency: 1,
				deadline: Date.now() + 5000,
				finalWriteHeadroomMs: 100,
				reconciliationReserveMs: 4000,
				submitGraceMs: 4000,
				cancellationGraceMs: 100,
			}),
		)

		const orchestrator = requests.filter((request) => request.agent === "orchestrator").at(-1)
		const waits = orchestrator ? toolJson(orchestrator.context, "wait_for_results") : []
		const reports = waits.flatMap(
			(value) => (value as { results?: Array<{ id?: string; status?: string; report?: string }> }).results ?? [],
		)
		expect(reports).toContainEqual(expect.objectContaining({ id: "follow-up-1", status: "cancelled", report: "" }))
		expect(waits.at(-1)).toMatchObject({ done: true, pending: [] })
		expect(requests.some((request) => request.agent === "follow-up-1")).toBe(false)
		expect(result.state.reconciliation.status, result.state.reconciliation.reason).toBe("reconciled")
	})

	it("rejects a new follow-up after reserve without consuming the follow-up cap", async () => {
		let acknowledgement: unknown
		const script: PanelScript = async (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1 || !waitDone(call.context)) return nextOrchestratorStep(call)
			const starts = toolJson(call.context, "start_follow_up")
			if (starts.length === 0) {
				await waitForDelay(1400)
				return {
					toolCalls: [
						{
							name: "start_follow_up",
							arguments: { prompt: "FOLLOW_UP_TEST 1\nThis must be rejected at reserve.", revision: "head" },
						},
					],
				}
			}
			acknowledgement = starts[0]
			return {
				toolCalls: [
					{ name: "submit_reconciliation", arguments: reconciliationArguments(candidatesFromContext(call.context)) },
				],
			}
		}
		const { ctx } = await scriptedContext(script)
		await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				deadline: Date.now() + 6000,
				finalWriteHeadroomMs: 100,
				reconciliationReserveMs: 5000,
				submitGraceMs: 4000,
				cancellationGraceMs: 100,
			}),
		)

		expect(acknowledgement).toMatchObject({ accepted: false, status: "rejected" })
		expect((acknowledgement as { error?: string }).error).toContain("reserve has begun")
		expect((await readReviewOrchestrationState(outputDir))?.followUps).toEqual([])
	})

	it("gives the orchestrator, lens, and follow-up the remaining deadline", async () => {
		let launchFollowUp = true
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			return nextOrchestratorStep(call, {
				beforeFinal: () => {
					if (!launchFollowUp) return undefined
					launchFollowUp = false
					return {
						toolCalls: [
							{
								name: "start_follow_up",
								arguments: { prompt: "FOLLOW_UP_TEST 1\nReproduce the focused guard.", revision: "head" },
							},
						],
					}
				},
			})
		}
		const { ctx, requests } = await scriptedContext(script)
		const durations: Array<{ description?: string; maxDuration?: number }> = []
		await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				deadline: Date.now() + 10_000,
				finalWriteHeadroomMs: 1000,
				reconciliationReserveMs: 0,
				spawnAgent: ({ ctx: parent, type, prompt, options }) => {
					durations.push({ description: options.description, maxDuration: options.maxDuration })
					return runAgent(parent, type, prompt, options)
				},
			}),
		)
		expect(durations.map((entry) => entry.description)).toEqual([
			"Review writer orchestrator",
			"Review writer spec",
			"Review writer follow-up-1",
		])
		for (const duration of durations) {
			expect(duration.maxDuration).toBeGreaterThan(0)
			expect(duration.maxDuration).toBeLessThanOrEqual(9)
		}
		for (const agent of ["orchestrator", "spec", "follow-up-1"]) {
			const messages = JSON.stringify(
				requests.find((request) => request.agent === agent && request.turn === 1)?.context.messages,
			)
			expect(messages).toContain("Pinned full git diff --function-context")
			expect(messages).toContain("diff.patch")
			expect(messages).toContain("offset and limit")
		}
	})

	it("enforces three orchestrator-written follow-ups and ingests their candidates", async () => {
		let attempts = 0
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			return nextOrchestratorStep(call, {
				beforeFinal: () => {
					attempts += 1
					return attempts <= 4
						? {
								toolCalls: [
									{
										name: "start_follow_up",
										arguments: {
											prompt: `FOLLOW_UP_TEST ${Math.min(attempts, 3)}\nSetup: no dependencies.\nCheck this precise guard and reproduce expected versus actual.`,
											revision: attempts % 2 === 0 ? "base" : "head",
										},
									},
								],
							}
						: undefined
				},
			})
		}
		const { ctx, requests } = await scriptedContext(script)
		const durations: Array<{ description?: string; maxDuration?: number }> = []
		const activity: ReviewOrchestrationProgress[] = []
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				onOrchestrationProgress: (update) => activity.push(update),
				spawnAgent: ({ ctx: parent, type, prompt, options }) => {
					durations.push({ description: options.description, maxDuration: options.maxDuration })
					return runAgent(parent, type, prompt, options)
				},
			}),
		)
		expect(durations).toHaveLength(5)
		expect(durations.every((entry) => entry.maxDuration === 0)).toBe(true)
		// Three launches, one rejected fourth launch, then the final-submission callback.
		expect(attempts).toBe(5)
		const finalOrchestrator = requests.filter((request) => request.agent === "orchestrator").at(-1)
		if (!finalOrchestrator) throw new Error("The orchestrator did not run.")
		expect(
			toolJson(finalOrchestrator.context, "start_follow_up").map((value) => {
				const acknowledgement = value as { accepted?: boolean; status?: string; id?: string }
				return { accepted: acknowledgement.accepted, status: acknowledgement.status, id: acknowledgement.id }
			}),
		).toEqual([
			{ accepted: true, status: "queued", id: "follow-up-1" },
			{ accepted: true, status: "queued", id: "follow-up-2" },
			{ accepted: true, status: "queued", id: "follow-up-3" },
			{ accepted: false, status: "rejected", id: undefined },
		])
		expect(
			result.state.candidates
				.filter((candidate) => candidate.lens.startsWith("follow-up-"))
				.map((candidate) => candidate.id),
		).toEqual(["follow-up-1-1", "follow-up-2-1", "follow-up-3-1"])
		expect(result.findings).toHaveLength(4)
		expect((await readReviewAgentMetrics(outputDir)).filter((metric) => metric.role === "follow-up")).toHaveLength(3)
		const orchestration = await readReviewOrchestrationState(outputDir)
		expect(orchestration?.orchestrator.sessionFile).toEqual(expect.any(String))
		expect(orchestration?.followUps).toHaveLength(3)
		expect(activity.at(-1)?.followUps).toEqual([
			{ id: "follow-up-1", status: "submitted", candidateCount: 1 },
			{ id: "follow-up-2", status: "submitted", candidateCount: 1 },
			{ id: "follow-up-3", status: "submitted", candidateCount: 1 },
		])
		expect(
			activity.some(
				(update) =>
					update.activity === "starting follow-up" && update.followUps.some((followUp) => followUp.status === "queued"),
			),
		).toBe(true)
		for (const followUp of orchestration?.followUps ?? []) {
			expect(followUp.sessionFile?.startsWith(join(outputDir, "state", "sessions"))).toBe(true)
			expect(existsSync(followUp.sessionFile ?? "")).toBe(true)
		}
		const followUp = requests.find((request) => request.agent === "follow-up-2")
		const followUpMessages = JSON.stringify(followUp?.context.messages)
		expect(followUpMessages).toContain("Setup: no dependencies.")
		expect(followUpMessages).toContain("Write generated inputs and corpora as data files with the file-write tool")
		expect(followUpMessages).toContain("feed destructive or git-administrative strings as data; never execute them")
	})

	it("repairs an invalid final submission inside the same orchestrator session", async () => {
		let invalid = true
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			return nextOrchestratorStep(call, {
				beforeFinal: (_call, candidates) => {
					if (!invalid) return undefined
					invalid = false
					const value = reconciliationArguments(candidates)
					const [first, ...rest] = value.decisions
					const malformed = {
						candidate_id: first.candidate_id,
						finding: first.finding,
						reason: first.reason,
						action: "retained",
					}
					return {
						toolCalls: [{ name: "submit_reconciliation", arguments: { ...value, decisions: [malformed, ...rest] } }],
					}
				},
			})
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		expect(result.state.reconciliation.status, result.state.reconciliation.reason).toBe("reconciled")
		expect((await readReviewAgentMetrics(outputDir)).filter((metric) => metric.role === "orchestrator")).toHaveLength(1)
	})

	it("rejects a false pre_existing claim again when the repair is slow", async () => {
		writeFileSync(join(repo, "added.ts"), "export const added = true\n")
		git(repo, "add", "added.ts")
		git(repo, "commit", "--amend", "--no-edit")
		let rejections = 0
		const { ctx } = await scriptedContext((call) => {
			if (call.agent !== "orchestrator") {
				if (call.turn > 1) return defaultScript(call)
				const finding = { ...panelFinding("A regression."), path: "added.ts", line: 1, priority: "P1" }
				return { toolCalls: [{ name: "submit_finding", arguments: finding }] }
			}
			return nextOrchestratorStep(call, {
				beforeFinal: ({ context }, candidates) => {
					rejections = context.messages.filter(
						(message) => message.role === "toolResult" && message.toolName === "submit_reconciliation",
					).length
					if (rejections === 2) return undefined // give up, submit the honest "introduced" origin
					const args = reconciliationArguments(candidates)
					args.findings[0].triage.origin = "pre_existing"
					return {
						toolCalls: [{ name: "submit_reconciliation", arguments: args }],
						delayMs: rejections === 1 ? 10_500 : 0,
					}
				},
			})
		})
		const result = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		expect(rejections).toBe(2)
		expect(result.summary.body).toContain("Verdict: Blocking issues found")
	})

	it("still runs lenses when the orchestrator stops before start_lenses", async () => {
		const script: PanelScript = (call) =>
			call.agent === "orchestrator" ? { text: "I answer in prose and stop." } : defaultScript(call)
		const { ctx, requests } = await scriptedContext(script)
		const activity: ReviewOrchestrationProgress[] = []
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				onOrchestrationProgress: (update) => activity.push(update),
			}),
		)
		expect(activity.map((update) => update.phase)).toEqual(
			expect.arrayContaining(["reviewing", "reconciling", "finalizing", "complete"]),
		)
		expect(activity.at(-1)?.fallback).toBe(true)
		expect(requests.filter((request) => request.agent !== "orchestrator").length).toBeGreaterThan(0)
		for (const request of requests.filter((request) => request.agent !== "orchestrator")) {
			const messages = JSON.stringify(request.context.messages)
			expect(messages).toContain("the orchestrator did not produce a change brief")
			expect(messages).toContain("purpose unclear")
		}
		expect((await readReviewOrchestrationState(outputDir))?.changeBrief).toContain("Fallback orchestration")
		expect(result.findings).toHaveLength(1)
		expect(result.state.reconciliation.status).toBe("fallback")
		expect(result.summary.checks).toEqual({
			status: "unknown",
			reason: "No relevant-test outcome was reported before the review finished.",
		})
		expect((await readReviewSetupState(outputDir))?.worktrees.find((entry) => entry.worktree === "spec")).toMatchObject(
			{
				status: "unavailable",
				note: expect.stringContaining("before setup"),
			},
		)
	})

	it("still runs static lenses when the orchestrator stops before start_lenses", async () => {
		const script: PanelScript = (call) =>
			call.agent === "orchestrator" ? { text: "I answer in prose and stop." } : defaultScript(call)
		const { ctx, requests } = await scriptedContext(script, { plan: true })
		const result = await runReviewPanel(runOptions(ctx, await target(), { execute: false, lenses: ["spec"] }))

		expect(requests.some((request) => request.agent === "spec")).toBe(true)
		expect(result.findings).toHaveLength(1)
		expect(result.state.reconciliation.status).toBe("fallback")
		expect((await readReviewSetupState(outputDir))?.worktrees.find((entry) => entry.worktree === "spec")).toMatchObject(
			{ status: "static", note: expect.stringContaining("before setup") },
		)
	})

	it("drains an in-flight add before cleaning up an aborted initial checkout", async () => {
		const controller = new AbortController()
		const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
		const wrapperDir = join(sandbox, "blocked-git")
		const startedMarker = join(sandbox, "worktree-add-started")
		const finishedMarker = join(sandbox, "worktree-add-finished")
		mkdirSync(wrapperDir)
		const wrapper = join(wrapperDir, "git")
		writeFileSync(
			wrapper,
			`#!/bin/sh\ncase " $* " in\n *" worktree add "*)\n  ( trap 'printf interrupted > "$REVIEW_TEST_WORKTREE_ADD_FINISHED"; exit 143' TERM; printf started > "$REVIEW_TEST_WORKTREE_ADD_STARTED"; sleep 0.3; "${realGit}" "$@"; printf finished > "$REVIEW_TEST_WORKTREE_ADD_FINISHED" ) > /dev/null 2>&1 &\n  child=$!\n  trap 'exit 143' TERM INT HUP\n  wait "$child"\n  exit $?\n ;;\nesac\nexec "${realGit}" "$@"\n`,
		)
		execFileSync("chmod", ["+x", wrapper])
		vi.stubEnv("REVIEW_TEST_WORKTREE_ADD_STARTED", startedMarker)
		vi.stubEnv("REVIEW_TEST_WORKTREE_ADD_FINISHED", finishedMarker)
		vi.stubEnv("PATH", `${wrapperDir}:${process.env.PATH ?? ""}`)
		const { ctx, requests } = await scriptedContext(defaultScript)
		let ready: Awaited<ReturnType<typeof runReviewPanel>> | undefined
		const running = runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				signal: controller.signal,
				onResultReady: (result) => {
					ready = result
				},
			}),
		)
		const abortBy = Date.now() + 5_000
		while (!existsSync(startedMarker)) {
			if (Date.now() > abortBy) {
				controller.abort(new Error("Fixture did not reach blocked worktree add."))
				await running.catch(() => {})
				throw new Error("Timed out waiting for initial worktree add.")
			}
			await waitForDelay(10)
		}
		controller.abort(new Error("Escape during initial worktree creation"))

		const result = await running
		while (!existsSync(finishedMarker)) {
			if (Date.now() > abortBy) throw new Error("Timed out waiting for the detached worktree add.")
			await waitForDelay(10)
		}
		expect(ready).toBe(result)
		expect(requests).toHaveLength(0)
		expect(result.state.lenses).toEqual([
			expect.objectContaining({
				id: "spec",
				status: "cancelled",
				error: "Review was cancelled before initial worktree preparation completed.",
			}),
		])
		expect(result.state.reconciliation.status).toBe("fallback")
		expect(existsSync(result.summaryPath)).toBe(true)
		const reviewRoot = result.reviewPaths?.reviewRoot
		expect(reviewRoot).toBeDefined()
		for (const checkout of result.reviewPaths?.checkoutPaths ?? []) expect(existsSync(checkout)).toBe(false)
		const registrations = execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" })
		for (const checkout of result.reviewPaths?.checkoutPaths ?? []) expect(registrations).not.toContain(checkout)
		if (reviewRoot) expect(existsSync(reviewRoot)).toBe(false)

		const summaryBeforeWrapUp = readFileSync(result.summaryPath, "utf8")
		expect((await readReviewOrchestrationState(outputDir))?.timeLimitReached).toBe(false)
		const resumed = await wrapUpReviewPanel({
			ctx,
			pi: createExtensionApi().api,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
		})
		expect(requests).toHaveLength(0)
		expect(resumed.summary.completion?.time_limit_reached).toBe(false)
		expect(readFileSync(resumed.summaryPath, "utf8")).toBe(summaryBeforeWrapUp)
	})

	it("publishes the bounded fallback before final-write cutoff when initial checkout stalls", async () => {
		const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
		const wrapperDir = join(sandbox, "deadline-git")
		const startedMarker = join(sandbox, "deadline-worktree-add-started")
		mkdirSync(wrapperDir)
		const wrapper = join(wrapperDir, "git")
		writeFileSync(
			wrapper,
			`#!/bin/sh\ncase " $* " in\n *" worktree add "*) printf started > "$REVIEW_TEST_WORKTREE_ADD_STARTED"; exec sleep 30;;\nesac\nexec "${realGit}" "$@"\n`,
		)
		execFileSync("chmod", ["+x", wrapper])
		vi.stubEnv("REVIEW_TEST_WORKTREE_ADD_STARTED", startedMarker)
		vi.stubEnv("PATH", `${wrapperDir}:${process.env.PATH ?? ""}`)
		const { ctx, requests } = await scriptedContext(defaultScript)
		const reviewTarget = await target()
		const deadline = Date.now() + 2_000
		let publishedAt: number | undefined
		const result = await runReviewPanel(
			runOptions(ctx, reviewTarget, {
				lenses: ["spec"],
				deadline,
				reconciliationReserveMs: 1_000,
				finalWriteHeadroomMs: 200,
				onResultReady: () => {
					publishedAt = Date.now()
				},
			}),
		)

		expect(existsSync(startedMarker)).toBe(true)
		expect(requests).toHaveLength(0)
		expect(publishedAt).toEqual(expect.any(Number))
		if (publishedAt === undefined) throw new Error("The fallback was not published.")
		expect(publishedAt).toBeLessThan(deadline - 200)
		expect(result.state.lenses).toEqual([
			expect.objectContaining({
				id: "spec",
				status: "cancelled",
				error: "Review was cancelled before initial worktree preparation completed.",
			}),
		])
		expect(result.state.reconciliation.status).toBe("fallback")
		expect(existsSync(result.summaryPath)).toBe(true)
		const reviewRoot = result.reviewPaths?.reviewRoot
		expect(reviewRoot).toBeDefined()
		if (reviewRoot) expect(existsSync(reviewRoot)).toBe(false)
		expect(result.summary.completion?.time_limit_reached).toBe(true)

		const summaryBeforeWrapUp = readFileSync(result.summaryPath, "utf8")
		expect((await readReviewOrchestrationState(outputDir))?.timeLimitReached).toBe(true)
		const resumed = await wrapUpReviewPanel({
			ctx,
			pi: createExtensionApi().api,
			outputDir,
			rootDir: join(sandbox, "worktrees"),
			execute: true,
		})
		expect(requests).toHaveLength(0)
		expect(resumed.summary.completion?.time_limit_reached).toBe(true)
		expect(readFileSync(resumed.summaryPath, "utf8")).toBe(summaryBeforeWrapUp)
	})

	it("honours abort while lenses finish after an orchestrator failure", async () => {
		const controller = new AbortController()
		const script: PanelScript = (call) => {
			if (call.agent === "orchestrator")
				return call.turn === 1 ? nextOrchestratorStep(call) : { text: "orchestrator gave up" }
			const turn = defaultScript(call)
			return call.turn === 1 ? { ...turn, delayMs: 4000 } : turn
		}
		const { ctx, requests } = await scriptedContext(script)
		const running = runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				signal: controller.signal,
				cancellationGraceMs: 200,
				submitGraceMs: 200,
			}),
		)
		const abortBy = Date.now() + 5_000
		while (
			requests.filter((request) => request.agent === "orchestrator").length < 2 ||
			!requests.some((request) => request.agent === "spec")
		) {
			if (Date.now() > abortBy) {
				controller.abort(new Error("Fixture did not reach the failing orchestrator and active lens."))
				await running.catch(() => {})
				throw new Error("Timed out waiting for the post-orchestrator-failure abort point.")
			}
			await waitForDelay(20)
		}
		controller.abort(new Error("Escape"))
		const result = await running
		expect(result.state.lenses.find((lens) => lens.id === "spec")?.status).toBe("cancelled")
		expect(result.state.reconciliation.status).toBe("fallback")
	})

	it("gives parallel start_follow_up calls distinct ids", async () => {
		let launched = false
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			return nextOrchestratorStep(call, {
				beforeFinal: () => {
					if (launched) return undefined
					launched = true
					return {
						toolCalls: [
							{ name: "start_follow_up", arguments: { prompt: "FOLLOW_UP_TEST 1\nCheck head.", revision: "head" } },
							{ name: "start_follow_up", arguments: { prompt: "FOLLOW_UP_TEST 2\nCheck base.", revision: "base" } },
						],
					}
				},
			})
		}
		const { ctx } = await scriptedContext(script)
		await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		const followUps = (await readReviewOrchestrationState(outputDir))?.followUps ?? []
		expect(new Set(followUps.map((followUp) => followUp.id)).size).toBe(followUps.length)
		expect(followUps.every((followUp) => followUp.status !== "running")).toBe(true)
	})

	it("does not steer the orchestrator as stalled during a long follow-up", async () => {
		let launched = false
		const script: PanelScript = (call) => {
			if (call.agent.startsWith("follow-up")) {
				const turn = defaultScript(call)
				return call.turn === 1 ? { ...turn, delayMs: 12_500 } : turn
			}
			if (call.agent !== "orchestrator") return defaultScript(call)
			return nextOrchestratorStep(call, {
				beforeFinal: () => {
					if (launched) return undefined
					launched = true
					return {
						toolCalls: [
							{ name: "start_follow_up", arguments: { prompt: "FOLLOW_UP_TEST 1\nCheck head.", revision: "head" } },
						],
					}
				},
			})
		}
		const { ctx, requests } = await scriptedContext(script)
		await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				agent: { maxTurns: 20, maxDuration: 60, inactivityTimeout: 1000 },
			}),
		)
		const orchestrator = requests.filter((request) => request.agent === "orchestrator").at(-1)
		const stallSteers = JSON.stringify(orchestrator?.context.messages).match(/appear to be stalled/g) ?? []
		expect(stallSteers.length).toBe(0)
	}, 60_000)

	it("can wrap up a panel whose orchestration sidecars were never written", async () => {
		const { ctx } = await scriptedContext(defaultScript)
		await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		const store = await ReviewPanelStateStore.load(outputDir)
		await store.update((state) => {
			state.reconciliation = {
				status: "fallback",
				reason: "Deterministic fallback checkpoint; semantic reconciliation is pending.",
			}
		})
		await store.close()
		rmSync(reviewPanelPaths(outputDir).setupPath)
		rmSync(reviewPanelPaths(outputDir).orchestrationPath)
		await expect(
			wrapUpReviewPanel({
				ctx,
				pi: createExtensionApi().api,
				outputDir,
				rootDir: join(sandbox, "resume-worktrees"),
				execute: true,
			}),
		).resolves.toBeDefined()
	})

	it("returns immediately with a start_lenses hint when no lens has started", async () => {
		let waitStartedAt = 0
		let waitReturnedAt = 0
		let earlyResult: unknown
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (call.turn === 1) {
				waitStartedAt = Date.now()
				return { toolCalls: [{ name: "wait_for_results", arguments: { timeout_seconds: 2 } }] }
			}
			if (call.turn === 2) {
				waitReturnedAt = Date.now()
				earlyResult = toolJson(call.context, "wait_for_results").at(-1)
				return nextOrchestratorStep({ ...call, turn: 1 })
			}
			return nextOrchestratorStep(call)
		}
		const { ctx } = await scriptedContext(script)
		await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		expect(earlyResult).toMatchObject({ started: false, hint: expect.stringContaining("start_lenses") })
		expect(waitReturnedAt - waitStartedAt).toBeLessThan(1000)
	})

	it("uses deterministic candidates when the orchestrator fails", async () => {
		const script: PanelScript = (call) => {
			if (call.agent === "orchestrator")
				return call.turn === 1 ? nextOrchestratorStep(call) : { text: "orchestrator failed before reviewing findings" }
			return defaultScript(call)
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		expect(result.state.reconciliation.status).toBe("fallback")
		expect(result.findings).toHaveLength(1)
		expect(result.state.candidates[0]?.id).toBe("spec-1")
	})

	it("restores setup when no orchestration progress was persisted", async () => {
		const { ctx } = await scriptedContext(defaultScript)
		const reviewTarget = await target()
		const selection = resolveReviewPanel({ lenses: ["spec"], concurrency: 1 })
		await ReviewPanelStateStore.create(
			createInitialPanelState(reviewTarget, selection, { lenses: ["spec"], all: false, concurrency: 1 }, outputDir),
			outputDir,
		)
		let restored: ReviewPanelRestoredProgress | undefined

		await wrapUpReviewPanel({
			ctx,
			pi: createExtensionApi().api,
			outputDir,
			rootDir: join(sandbox, "resume-setup-worktrees"),
			execute: true,
			onRestore: (update) => {
				restored = update
			},
		})

		expect(restored).toMatchObject({
			progress: { phase: "setup" },
			orchestration: { phase: "setup", followUps: [] },
		})
	})

	it("resumes the persisted orchestrator session with durable candidates after a crash", async () => {
		const { ctx, requests } = await scriptedContext(defaultScript)
		await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		const before = readFileSync(reviewPanelPaths(outputDir).findingsPath, "utf8")
		const diffPath = join(contextDir, "diff.patch")
		const expectedDiff = readFileSync(diffPath, "utf8")
		rmSync(diffPath)
		const store = await ReviewPanelStateStore.load(outputDir)
		await store.update((state) => {
			state.scope.diff = undefined
			state.reconciliation = {
				status: "fallback",
				reason: "Deterministic fallback checkpoint; semantic reconciliation is pending.",
			}
		})
		await store.close()
		const sessionFile = (await readReviewOrchestrationState(outputDir))?.orchestrator.sessionFile
		const deletedLensPath = (await readReviewSetupState(outputDir))?.worktrees.find(
			(entry) => entry.worktree === "spec",
		)?.path
		expect(sessionFile).toBeDefined()
		expect(deletedLensPath).toBeDefined()
		const requestCount = requests.length
		const resumeDurations: Array<number | undefined> = []
		let resumePrompt = ""
		let resumePermissionMode: unknown
		let resumeUserApprovals: unknown
		let restored: ReviewPanelRestoredProgress | undefined
		const resumed = await wrapUpReviewPanel({
			ctx,
			pi: createExtensionApi().api,
			outputDir,
			rootDir: join(sandbox, "resume-worktrees"),
			execute: true,
			onRestore: (update) => {
				restored = update
			},
			spawnAgent: ({ ctx: parent, type, prompt, options }) => {
				resumeDurations.push(options.maxDuration)
				resumePrompt = prompt
				resumePermissionMode = options.permissionMode
				resumeUserApprovals = options.userApprovals
				return runAgent(parent, type, prompt, options)
			},
		})
		expect(restored).toMatchObject({
			progress: {
				phase: "reconciling",
				lenses: [{ id: "spec", status: "submitted", candidateCount: 1 }],
				counts: { candidates: 1 },
			},
			orchestration: { phase: "reconciling", followUps: [] },
		})
		expect(resumed.findings).toHaveLength(1)
		expect(resumed.state.scope.diff).toMatchObject({
			path: join(resumed.state.scope.contextDir, "diff.patch"),
			byteSize: Buffer.byteLength(expectedDiff),
		})
		expect(readFileSync(diffPath, "utf8")).toBe(expectedDiff)
		expect(resumePrompt).toContain("diff.patch")
		expect(resumePrompt).toContain("offset and limit")
		expect(readFileSync(reviewPanelPaths(outputDir).findingsPath, "utf8")).toBe(before)
		expect(requests.length).toBeGreaterThan(requestCount)
		const resume = requests.at(-1)
		expect(resume?.agent).toBe("orchestrator")
		expect(JSON.stringify(resume?.context.messages)).toContain("crash resume")
		expect(JSON.stringify(resume?.context.messages)).toContain("1 candidates are durable")
		expect(resumePrompt).not.toContain(deletedLensPath)
		expect(resumePrompt).toContain("lens worktree paths in earlier messages were deleted")
		const orchestration = await readReviewOrchestrationState(outputDir)
		expect(orchestration?.orchestrator.sessionFile).toBe(sessionFile)
		expect(resumeDurations).toEqual([0])
		expect(resumePermissionMode).toBeUndefined()
		expect(resumeUserApprovals).toBeUndefined()
		expect((await readReviewAgentMetrics(outputDir)).filter((metric) => metric.role === "orchestrator")).toHaveLength(2)
	})

	it("preserves the first persisted brief when a resumed orchestrator supplies a replacement", async () => {
		const original = "Stated source: scripted fixture intent. Preserve the pinned export contract; no non-goals stated."
		let replacing = false
		let replacementCalls = 0
		const script: PanelScript = (call) => {
			if (replacing && call.agent === "orchestrator" && replacementCalls === 0) {
				replacementCalls += 1
				return {
					toolCalls: [
						{
							name: "start_lenses",
							arguments: {
								change_brief: "Replacement brief that must not replace the original intent.",
								notes: setupNotes().filter((note) =>
									JSON.stringify(call.context.messages).includes(`- ${note.worktree}: `),
								),
							},
						},
					],
				}
			}
			return defaultScript(call)
		}
		const { ctx } = await scriptedContext(script)
		await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		const store = await ReviewPanelStateStore.load(outputDir)
		await store.update((state) => {
			state.reconciliation = {
				status: "fallback",
				reason: "Deterministic fallback checkpoint; semantic reconciliation is pending.",
			}
		})
		await store.close()
		replacing = true

		await wrapUpReviewPanel({
			ctx,
			pi: createExtensionApi().api,
			outputDir,
			rootDir: join(sandbox, "resume-first-brief-worktrees"),
			execute: true,
		})

		expect(replacementCalls).toBe(1)
		expect((await readReviewOrchestrationState(outputDir))?.changeBrief).toBe(original)
		const request = JSON.parse(readFileSync(reviewPanelPaths(outputDir).reconciliationRequestPath, "utf8"))
		expect(request.change_brief).toBe(original)
	})

	it("converges durable results when crash recovery cannot regenerate the optional diff", async () => {
		const { ctx } = await scriptedContext(defaultScript)
		const initial = await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		expect(initial.state.reconciliation.status).toBe("reconciled")
		const before = readFileSync(reviewPanelPaths(outputDir).findingsPath, "utf8")
		rmSync(repo, { recursive: true, force: true })

		const resumed = await wrapUpReviewPanel({
			ctx,
			pi: createExtensionApi().api,
			outputDir,
			rootDir: join(sandbox, "resume-worktrees"),
			execute: true,
		})

		expect(resumed.findings).toHaveLength(1)
		expect(resumed.state.scope.diff).toBeUndefined()
		expect(resumed.state.scope.limitations).toContainEqual({
			code: "diff_unavailable",
			message: "The pinned diff could not be regenerated during recovery; remaining review context is still usable.",
		})
		expect(readFileSync(reviewPanelPaths(outputDir).findingsPath, "utf8")).toBe(before)
	})

	it("emits restored follow-ups before final panel progress when reusable wrap-up has no driver", async () => {
		let startFollowUp = true
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			return nextOrchestratorStep(call, {
				beforeFinal: () => {
					if (!startFollowUp) return undefined
					startFollowUp = false
					return {
						toolCalls: [
							{
								name: "start_follow_up",
								arguments: { prompt: "FOLLOW_UP_TEST 1\nVerify the persisted finding.", revision: "head" },
							},
						],
					}
				},
			})
		}
		const { ctx } = await scriptedContext(script)
		await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		expect((await readReviewOrchestrationState(outputDir))?.followUps).toEqual([
			expect.objectContaining({ id: "follow-up-1", status: "submitted" }),
		])
		const progressOrder: string[] = []
		let restored: ReviewPanelRestoredProgress | undefined
		let completed: ReviewOrchestrationProgress | undefined
		const spawnAgent = vi.fn(() => {
			throw new Error("A reusable wrap-up must not start an orchestrator")
		})

		await wrapUpReviewPanel({
			ctx,
			pi: createExtensionApi().api,
			outputDir,
			rootDir: join(sandbox, "resume-reusable-worktrees"),
			execute: true,
			spawnAgent,
			onRestore: (update) => {
				restored = update
				progressOrder.push("restore")
			},
			onOrchestrationProgress: (update) => {
				if (update.phase !== "complete") return
				completed = update
				progressOrder.push("orchestration:complete")
			},
			onProgress: (update) => {
				if (update.phase === "complete") progressOrder.push("panel:complete")
			},
		})

		expect(spawnAgent).not.toHaveBeenCalled()
		expect(restored).toMatchObject({
			progress: {
				phase: "reconciling",
				lenses: [{ id: "spec", status: "submitted", candidateCount: 1 }],
			},
			orchestration: {
				phase: "finalizing",
				followUps: [{ id: "follow-up-1", status: "submitted", candidateCount: 1 }],
			},
		})
		expect(completed).toEqual({
			phase: "complete",
			fallback: false,
			followUps: [{ id: "follow-up-1", status: "submitted", candidateCount: 1 }],
		})
		expect(progressOrder).toEqual(["restore", "orchestration:complete", "panel:complete"])
	})

	it.each([
		"running",
		"queued",
	] as const)("restores a placeholder result when a persisted %s follow-up report is missing", async (persistedStatus) => {
		let startFollowUp = true
		let resuming = false
		let resumeWaitRequested = false
		const script: PanelScript = (call) => {
			if (call.agent !== "orchestrator") return defaultScript(call)
			if (resuming && !resumeWaitRequested) {
				resumeWaitRequested = true
				return { toolCalls: [{ name: "wait_for_results", arguments: { timeout_seconds: 1 } }] }
			}
			return nextOrchestratorStep(call, {
				beforeFinal: () => {
					if (!startFollowUp) return undefined
					startFollowUp = false
					return {
						toolCalls: [
							{
								name: "start_follow_up",
								arguments: { prompt: "FOLLOW_UP_TEST 1\nVerify the persisted finding.", revision: "head" },
							},
						],
					}
				},
			})
		}
		const { ctx, requests } = await scriptedContext(script)
		await runReviewPanel(runOptions(ctx, await target(), { lenses: ["spec"] }))
		rmSync(join(reviewPanelPaths(outputDir).agentReportsDir, "follow-up-1.json"))
		const store = await ReviewPanelStateStore.load(outputDir)
		await store.update((state) => {
			state.reconciliation = {
				status: "fallback",
				reason: "Deterministic fallback checkpoint; semantic reconciliation is pending.",
			}
		})
		await store.close()
		const orchestration = await readReviewOrchestrationState(outputDir)
		if (!orchestration?.followUps[0]) throw new Error("The follow-up state was not persisted.")
		orchestration.followUps[0].status = persistedStatus
		writeFileSync(reviewPanelPaths(outputDir).orchestrationPath, JSON.stringify(orchestration))
		const requestCount = requests.length

		const resumed = await wrapUpReviewPanel({
			ctx,
			pi: createExtensionApi().api,
			outputDir,
			rootDir: join(sandbox, "resume-missing-report-worktrees"),
			execute: true,
			spawnAgent: ({ ctx: parent, type, prompt, options }) => {
				resuming = true
				return runAgent(parent, type, prompt, options)
			},
		})

		const waits = requests
			.slice(requestCount)
			.filter((request) => request.agent === "orchestrator")
			.flatMap((request) => toolJson(request.context, "wait_for_results"))
		const reports = waits.flatMap(
			(value) => (value as { results?: Array<{ id?: string; status?: string; report?: string }> }).results ?? [],
		)
		expect(reports).toContainEqual(expect.objectContaining({ id: "follow-up-1", status: "cancelled", report: "" }))
		expect(waits.at(-1)).toMatchObject({ done: true, pending: [] })
		expect(resumed.findings).toHaveLength(2)
		expect(resumed.state.reconciliation.status, resumed.state.reconciliation.reason).toBe("reconciled")
		expect((await readReviewOrchestrationState(outputDir))?.followUps[0]?.status).toBe("cancelled")
	})

	it("restores review-scoped install consent and permission mode during crash wrap-up", async () => {
		const { ctx } = await scriptedContext(defaultScript)
		await runReviewPanel(
			runOptions(ctx, await target(), { lenses: ["spec"], permissionMode: "default", allowInstall: true }),
		)
		const store = await ReviewPanelStateStore.load(outputDir)
		await store.update((state) => {
			state.reconciliation = {
				status: "fallback",
				reason: "Deterministic fallback checkpoint; semantic reconciliation is pending.",
			}
		})
		await store.close()
		let resumePermissionMode: unknown
		let resumeUserApprovals: unknown
		let resumePrompt = ""

		await wrapUpReviewPanel({
			ctx,
			pi: createExtensionApi().api,
			outputDir,
			rootDir: join(sandbox, "resume-worktrees"),
			execute: true,
			spawnAgent: ({ ctx: parent, type, prompt, options }) => {
				resumePermissionMode = options.permissionMode
				resumeUserApprovals = options.userApprovals
				resumePrompt = prompt
				return runAgent(parent, type, prompt, options)
			},
		})

		expect(resumePermissionMode).toEqual({ mode: "default", source: "runtime", initiatedBy: "system" })
		expect(resumeUserApprovals).toEqual([
			expect.stringContaining("The user explicitly approved dependency installation for this review"),
		])
		expect(resumePrompt).toContain("dependency installation: allowed")
		const persisted = JSON.parse(readFileSync(reviewPanelPaths(outputDir).statePath, "utf8"))
		expect(persisted).toMatchObject({ permissionMode: "default", allowInstall: true })
	})

	it("resumes turn-limited lenses and follow-ups for submission-only wrap-up", async () => {
		const wrapUpPrompt = "Submit verified findings now"
		let startFollowUp = true
		const sessions: AgentSession[] = []
		const script: PanelScript = (call) => {
			if (call.agent === "orchestrator") {
				return nextOrchestratorStep(call, {
					beforeFinal: () => {
						if (!startFollowUp) return undefined
						startFollowUp = false
						return {
							toolCalls: [
								{
									name: "start_follow_up",
									arguments: {
										prompt: "FOLLOW_UP_TEST 1\nConfirm the focused regression.",
										revision: "head",
									},
								},
							],
						}
					},
				})
			}
			if (JSON.stringify(call.context.messages).includes(wrapUpPrompt)) {
				if (toolJson(call.context, "submit_summary").length > 0) return { text: `${call.agent} wrap-up complete` }
				if (toolJson(call.context, "submit_finding").length === 0) {
					return {
						toolCalls: [
							{
								name: "submit_finding",
								arguments: panelFinding(`${call.agent}: verified before the turn limit and submitted during wrap-up.`),
							},
						],
					}
				}
				return {
					toolCalls: [
						{
							name: "submit_summary",
							arguments: { body: `${call.agent} preserved its verified work.`, environment_gaps: [] },
						},
					],
				}
			}
			return { toolCalls: [{ name: "read", arguments: { path: "value.ts" } }] }
		}
		const { ctx, requests } = await scriptedContext(script)
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				agent: {
					maxTurns: 20,
					maxDuration: 30,
					inactivityTimeout: 30_000,
					onSessionCreated: (session) => sessions.push(session),
				},
				spawnAgent: ({ ctx: parent, type, prompt, options }) =>
					runAgent(parent, type, prompt, {
						...options,
						maxTurns: options.description === "Review writer orchestrator" ? options.maxTurns : 1,
					}),
			}),
		)

		expect(result.state.candidates.map((candidate) => candidate.id)).toEqual(["spec-1", "follow-up-1-1"])
		expect(result.findings).toHaveLength(2)
		expect(result.state.lenses[0]?.status, result.state.lenses[0]?.error).toBe("submitted")
		const followUp = (await readReviewOrchestrationState(outputDir))?.followUps[0]
		expect(followUp?.status, followUp?.error).toBe("submitted")
		const wrappedAgents = requests
			.filter((request) => JSON.stringify(request.context.messages).includes(wrapUpPrompt))
			.map((request) => request.agent)
		expect(new Set(wrappedAgents)).toEqual(new Set(["spec", "follow-up-1"]))
		expect(sessions).toHaveLength(3)
		for (const session of sessions.slice(1)) {
			expect(session.getActiveToolNames().sort()).toEqual(["submit_finding", "submit_summary"])
		}
	})

	it("does not consume the local orchestrator time limit while waiting for lenses", async () => {
		const script: PanelScript = (call) => {
			const turn = defaultScript(call)
			return call.agent === "spec" && call.turn === 1 ? { ...turn, delayMs: 2500 } : turn
		}
		const { ctx } = await scriptedContext(script)
		const result = await runReviewPanel(
			runOptions(ctx, await target(), {
				lenses: ["spec"],
				agent: { maxDuration: 2, maxTurns: 20, inactivityTimeout: 30_000 },
				spawnAgent: ({ ctx: parent, type, prompt, options }) =>
					runAgent(parent, type, prompt, {
						...options,
						maxDuration: options.description === "Review writer orchestrator" ? 2 : 10,
					}),
			}),
		)
		expect(result.state.lenses[0]?.status).toBe("submitted")
		expect(result.state.reconciliation.status, result.state.reconciliation.reason).toBe("reconciled")
		expect(existsSync(reviewPanelPaths(outputDir).summaryPath)).toBe(true)
	})
})
