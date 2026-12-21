import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import type { AgentSessionEventListener } from "@earendil-works/pi-coding-agent"
import { createContext } from "../../../src/extensions/__mocks__/context.js"
import { createExtensionApi } from "../../../src/extensions/__mocks__/extension-api.js"
import type { RunResult } from "../../../src/extensions/agents/manager/agent-runner.js"
import { runReviewPanel } from "../../../src/extensions/review-panel/panel.js"
import { REVIEW_RECONCILIATION_TOOL } from "../../../src/extensions/review-panel/reconciliation-tool.js"
import { submitFinding, submitSummary } from "../../../src/extensions/review-submit/store.js"
import { parseReviewTargetArgs } from "../../../src/extensions/review-targets/parser.js"
import { resolveReviewTarget } from "../../../src/extensions/review-targets/resolve.js"
import type { ExplicitReviewRequest } from "../../../src/extensions/review-targets/types.js"
import { START_LENSES_TOOL, WAIT_FOR_RESULTS_TOOL } from "../../../src/shared/review-orchestration-tools.js"

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" },
		stdio: ["ignore", "pipe", "pipe"],
	}).trim()
}

function completed(responseText: string): RunResult {
	return {
		responseText,
		session: { messages: [{ role: "assistant", stopReason: "stop" }] } as unknown as RunResult["session"],
		aborted: false,
		steered: false,
	}
}

function zeroUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	}
}

function createUsageSession() {
	const listeners = new Set<AgentSessionEventListener>()
	const session = {
		messages: [{ role: "assistant", stopReason: "stop" }],
		subscribe(listener: AgentSessionEventListener) {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
	} as unknown as RunResult["session"]
	return {
		session,
		emit(input: number, output: number) {
			const message: AssistantMessage = {
				role: "assistant",
				api: "openai-completions",
				provider: "natural-exit-provider",
				model: "natural-exit-model",
				content: [],
				usage: { ...zeroUsage(), input, output, totalTokens: input + output },
				stopReason: "stop",
				timestamp: Date.now(),
			}
			for (const listener of [...listeners]) listener({ type: "message_end", message })
		},
	}
}

async function main(): Promise<void> {
	const sandbox = mkdtempSync(join(tmpdir(), "review-panel-natural-exit-"))
	const repo = join(sandbox, "repo")
	const outputDir = join(sandbox, "review-output")
	const contextDir = join(sandbox, "review-context")
	const abortBlockedUsage = process.env.REVIEW_USAGE_ABORT === "1"
	const usageAborted = { value: false }
	const childUsage = createUsageSession()
	try {
		execFileSync("mkdir", ["-p", repo])
		git(repo, "init", "--initial-branch=main")
		git(repo, "config", "user.name", "Natural Exit Fixture")
		git(repo, "config", "user.email", "exit@localhost")
		writeFileSync(join(repo, "value.ts"), "export const value = 1\n")
		writeFileSync(join(repo, "callers.ts"), "export const shippedCaller = true\n")
		git(repo, "add", "value.ts", "callers.ts")
		git(repo, "commit", "-m", "base")
		writeFileSync(join(repo, "value.ts"), "export const value = 1\nexport const risky = true\n")
		git(repo, "add", "value.ts")
		git(repo, "commit", "-m", "head")
		const baseSha = git(repo, "rev-parse", "HEAD^")
		const target = await resolveReviewTarget(
			parseReviewTargetArgs(["branch", "main", "--base", baseSha]) as ExplicitReviewRequest,
			{ root: repo, contextDir },
		)
		const result = await runReviewPanel({
			ctx: createContext({ cwd: repo, hasUI: false }),
			pi: createExtensionApi().api,
			target,
			outputDir,
			lenses: ["spec"],
			rootDir: join(sandbox, "worktrees"),
			execute: true,
			...(abortBlockedUsage
				? {
						// Preserve the phase ratios at 16x so even cold one-CPU
						// startup can launch and attach child usage before the reserve closes.
						deadline: Date.now() + 8_000,
						finalWriteHeadroomMs: 3_200,
						reconciliationReserveMs: 4_800,
						submitGraceMs: 4_000,
						cancellationGraceMs: 4_000,
					}
				: {}),
			onProgress: (update) => {
				if (abortBlockedUsage && update.phase === "complete") childUsage.emit(40, 60)
			},
			onChildUsage: abortBlockedUsage
				? (_usage, signal) =>
						new Promise<void>((resolve) => {
							const timer = setTimeout(resolve, 120_000)
							signal.addEventListener(
								"abort",
								() => {
									usageAborted.value = true
									clearTimeout(timer)
									resolve()
								},
								{ once: true },
							)
						})
				: undefined,
			spawnAgent: async ({ prompt, options }) => {
				options.onSessionCreated?.(childUsage.session)
				if (prompt.startsWith("REVIEW_LENS")) {
					await submitFinding(
						{
							path: "value.ts",
							line: 2,
							title: "Natural-exit fixture finding",
							description: "Natural-exit fixture finding.",
							explanation: "Static inspection supports this natural-exit fixture finding.",
							suggestion: "Apply this valid candidate and exit without an explicit process.exit.",
							priority: "P2",
							type: "bug",
						},
						{ writer: "spec", contextDir, outputDir },
					)
					await submitSummary(
						{ body: "Fast natural-exit review.", environment_gaps: [] },
						{ writer: "spec", contextDir, outputDir },
					)
					return completed("review complete")
				}
				const reconciliation = {
					schema_version: "review-reconciliation/v1",
					findings: [
						{
							id: "natural-exit-finding",
							path: "value.ts",
							line: 2,
							title: "Natural-exit fixture finding",
							description: "Natural-exit fixture finding.",
							explanation: "Static inspection supports this natural-exit fixture finding.",
							suggestion: "Apply this valid candidate and exit without an explicit process.exit.",
							priority: "P2",
							type: "bug",
							candidate_ids: ["spec-1"],
							verification: {
								admission: "demonstrated_current_defect",
								contrary_evidence:
									"callers.ts:1 is the supported caller surface; checked it and the pinned-base value.ts for a contrary guard and found none.",
								test_search: "Not a missing-test claim.",
								discrepancy: "",
							},
							triage: {
								origin: "introduced",
								origin_evidence: "The pinned base lacks the changed path.",
								trigger: "occasional",
								trigger_note: "Verified: callers.ts:20 reaches the changed path on every ordinary call.",
								deliberate: false,
								deliberate_evidence: "",
								safety_boundary: false,
								safety_boundary_harm: "",
							},
						},
					],
					decisions: [
						{
							candidate_id: "spec-1",
							disposition: "retained",
							finding: "natural-exit-finding",
							reason: "Independent candidate.",
						},
					],
					threads: [],
					orchestration: {
						summary: "Checked the natural-exit fixture finding and its supported caller.",
						reviewed: "Examined the changed export and caller, then validated the natural-exit reconciliation.",
						suite_outcome: { status: "not_run", note: "No test command was needed for this fixture." },
						unresolved_questions: [],
					},
				}
				const { api, getRegisteredTool } = createExtensionApi()
				for (const extension of options.extensionFactories ?? []) {
					const factory = typeof extension === "function" ? extension : extension.factory
					factory(api)
				}
				const started = await getRegisteredTool(START_LENSES_TOOL).execute(
					"natural-exit-start",
					{
						notes: [],
						change_brief: "Review the natural-exit fixture finding.",
						setup: { not_needed: "The natural-exit fixture does not require setup." },
					},
					undefined,
					undefined,
					{} as never,
				)
				const startText = started.content.find((part) => part.type === "text")?.text
				const startResult = startText === undefined ? {} : (JSON.parse(startText) as { started?: boolean })
				if (startResult.started !== true) throw new Error(`Natural-exit lenses did not start: ${startText ?? ""}`)
				let resultsComplete = false
				for (let attempt = 0; attempt < 3 && !resultsComplete; attempt += 1) {
					const waited = await getRegisteredTool(WAIT_FOR_RESULTS_TOOL).execute(
						`natural-exit-wait-${attempt}`,
						{},
						undefined,
						undefined,
						{} as never,
					)
					const text = waited.content.find((part) => part.type === "text")?.text
					const progress = text === undefined ? {} : (JSON.parse(text) as { done?: boolean })
					resultsComplete = progress.done === true
				}
				if (!resultsComplete) throw new Error("Natural-exit review results did not complete.")
				await getRegisteredTool(REVIEW_RECONCILIATION_TOOL).execute(
					"natural-exit-reconciliation",
					reconciliation,
					undefined,
					undefined,
					{} as never,
				)
				return completed("reconciliation complete")
			},
		})
		console.log(
			JSON.stringify({
				outcome: "completion",
				findingCount: result.findings.length,
				reconciliation: {
					status: result.state.reconciliation.status,
					reason: result.state.reconciliation.reason,
				},
				usageAborted: usageAborted.value,
			}),
		)
	} finally {
		rmSync(sandbox, { recursive: true, force: true })
	}
}

void main().catch((error: unknown) => {
	console.error(error)
	process.exitCode = 1
})
