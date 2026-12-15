import { execFileSync } from "node:child_process"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { FakeResponseScript } from "./tui/support/fake-openai-server.js"

export const REVIEW_VALUE_FILE = "value.ts"

export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" },
		stdio: ["ignore", "pipe", "pipe"],
	}).trim()
}

export function seedReviewRepository(workDir: string): { baseSha: string; headSha: string; root: string } {
	git(workDir, "init", "--initial-branch=main")
	git(workDir, "config", "user.name", "Review E2E")
	git(workDir, "config", "user.email", "review@example.invalid")
	writeFileSync(join(workDir, REVIEW_VALUE_FILE), "export const value = 1\n")
	writeFileSync(join(workDir, "consumers.ts"), "export const consumer = true\n")
	writeFileSync(join(workDir, "routes.ts"), "export const route = true\n")
	git(workDir, "add", REVIEW_VALUE_FILE, "consumers.ts", "routes.ts")
	git(workDir, "commit", "-m", "base")
	writeFileSync(join(workDir, REVIEW_VALUE_FILE), "export const value = 1\nexport const changed = true\n")
	git(workDir, "add", REVIEW_VALUE_FILE)
	git(workDir, "commit", "-m", "head")
	const baseSha = git(workDir, "rev-parse", "HEAD^")
	const headSha = git(workDir, "rev-parse", "HEAD")
	return { baseSha, headSha, root: realpathSync(workDir) }
}

export function writeReviewManifest(options: {
	contextDir: string
	outputDir: string
	baseSha: string
	headSha: string
	checkoutPath: string
	deadline?: string
}): string {
	mkdirSync(options.contextDir, { recursive: true })
	writeFileSync(
		join(options.contextDir, "commentable-lines.json"),
		JSON.stringify({
			schema_version: "commentable-lines/v1",
			merge_base_sha: options.baseSha,
			commit_sha: options.headSha,
			files: { [REVIEW_VALUE_FILE]: { ranges: [{ start_line: 1, end_line: 20 }] } },
		}),
	)
	const path = join(options.contextDir, "manifest.json")
	writeFileSync(
		path,
		JSON.stringify(
			{
				schema_version: "review-manifest/v1",
				base_sha: options.baseSha,
				head_sha: options.headSha,
				checkout_path: options.checkoutPath,
				context_dir: options.contextDir,
				output_dir: options.outputDir,
				deadline: options.deadline ?? new Date(Date.now() + 10 * 60_000).toISOString(),
			},
			null,
			2,
		),
	)
	return path
}

function requestText(request: { body: unknown }): string {
	return JSON.stringify(request.body)
}

function lensResponse(lens: string, partial: boolean): FakeResponseScript[] {
	const matchesLens = (request: { body: unknown }) => requestText(request).includes(`REVIEW_LENS ${lens}`)
	const usage = { prompt_tokens: 11, completion_tokens: 5 }
	if (partial) return [{ match: matchesLens, stream: [`${lens} has no submission.`], usage }]
	return [
		{
			match: (request) => matchesLens(request) && !requestText(request).includes('"role":"tool"'),
			toolCalls: [
				{
					id: `call_${lens}_summary`,
					function: {
						name: "submit_summary",
						arguments: JSON.stringify({ body: `${lens} completed with no findings.`, environment_gaps: [] }),
					},
				},
			],
			usage,
		},
		{ match: matchesLens, stream: [`${lens} completed.`], usage },
	]
}

const FIXTURE_FINDING = {
	path: REVIEW_VALUE_FILE,
	line: 2,
	title: "New export changes behavior without a guard",
	description: "Consumers of the changed export can observe unintended behavior on the main path.",
	explanation: "Static inspection of value.ts:2 at the head revision confirmed that the new export has no guard.",
	suggestion: "Guard the changed behavior and add a focused regression test.",
	priority: "P1",
	type: "bug",
} as const

const CRITICAL_FINDING = {
	path: REVIEW_VALUE_FILE,
	line: 2,
	title: "Additional exported flag bypasses authorization",
	description:
		"The additional exported flag creates a critical authorization bypass because every caller now enables the privileged path without checking the current principal or preserving the previous deny-by-default behavior.",
	explanation:
		"Static inspection of the head revision confirmed that every caller enables the privileged path without an authorization check.",
	suggestion:
		"Remove the unsafe export, restore deny-by-default authorization, and add a regression test proving an unauthenticated principal cannot enter the privileged path.",
	priority: "P0",
	type: "security",
} as const

export function reviewResponseScripts(
	options: { partial?: boolean; finding?: boolean; critical?: boolean; outsideScope?: boolean } = {},
): FakeResponseScript[] {
	const scripts = options.finding ? [] : lensResponse("spec", options.partial === true)
	if (options.finding) {
		const usage = { prompt_tokens: 13, completion_tokens: 7 }
		scripts.push(
			{
				match: (request) =>
					requestText(request).includes("REVIEW_LENS spec") && !requestText(request).includes('"role":"tool"'),
				toolCalls: [
					{
						id: "call_spec_finding",
						function: {
							name: "submit_finding",
							arguments: JSON.stringify(
								options.outsideScope ? { ...FIXTURE_FINDING, type: "security" } : FIXTURE_FINDING,
							),
						},
					},
				],
				usage,
			},
			{
				match: (request) =>
					requestText(request).includes("REVIEW_LENS spec") && requestText(request).includes('"role":"tool"'),
				toolCalls: [
					{
						id: "call_spec_summary_after_finding",
						function: {
							name: "submit_summary",
							arguments: JSON.stringify({ body: "One candidate found.", environment_gaps: [] }),
						},
					},
				],
				usage,
			},
			{ match: (request) => requestText(request).includes("REVIEW_LENS spec"), stream: ["Spec submitted."], usage },
		)
		if (options.critical) {
			scripts.splice(1, 0, {
				match: (request) =>
					requestText(request).includes("REVIEW_LENS spec") && requestText(request).includes('"role":"tool"'),
				toolCalls: [
					{
						id: "call_spec_critical",
						function: {
							name: "submit_finding",
							arguments: JSON.stringify(CRITICAL_FINDING),
						},
					},
				],
				usage,
			})
		}
	}
	return [
		...scripts,
		...reviewOrchestratorResponseScripts(
			options.finding === true,
			options.critical === true,
			options.outsideScope === true,
		),
	]
}

export function reviewOrchestratorResponseScripts(
	withFinding: boolean,
	withCritical = false,
	outsideScope = false,
): FakeResponseScript[] {
	const matchesOrchestrator = (request: { body: unknown }) =>
		requestText(request).includes("You are the review orchestrator")
	const usage = { prompt_tokens: 17, completion_tokens: 3 }
	const hasDone = (request: { body: unknown }) =>
		requestText(request).includes('"done":true') || requestText(request).includes('done\\":true')
	const startLensesResponse = (staticReview: boolean): FakeResponseScript => ({
		match: (request) =>
			matchesOrchestrator(request) &&
			!requestText(request).includes('"role":"tool"') &&
			requestText(request).includes("static/read-only review selected") === staticReview,
		toolCalls: [
			{
				id: "call_orchestrator_start_lenses",
				function: {
					name: "start_lenses",
					arguments: JSON.stringify({
						notes: [],
						change_brief: "Fixture change brief: preserve existing behavior.",
						...(staticReview ? {} : { setup: { not_needed: "The smoke fixture needs no setup." } }),
					}),
				},
			},
		],
		usage,
	})
	return [
		startLensesResponse(true),
		startLensesResponse(false),
		{
			match: (request) => matchesOrchestrator(request) && !hasDone(request),
			toolCalls: [
				{
					id: "call_orchestrator_wait_for_results",
					function: { name: "wait_for_results", arguments: JSON.stringify({ timeout_seconds: 1 }) },
				},
			],
			usage,
		},
		{
			match: (request) => matchesOrchestrator(request) && hasDone(request),
			toolCalls: [
				{
					id: "call_orchestrator_submit_reconciliation",
					function: {
						name: "submit_reconciliation",
						arguments: JSON.stringify(reconciliation(withFinding, withCritical, outsideScope)),
					},
				},
			],
			usage,
		},
	]
}

function reconciliation(withFinding: boolean, withCritical = false, outsideScope = false): Record<string, unknown> {
	const orchestration = {
		summary: "Fixture orchestration complete.",
		suite_outcome: { status: "not_run", note: "No relevant fixture tests were requested." },
		unresolved_questions: [],
	}
	if (!withFinding) {
		return { schema_version: "review-reconciliation/v1", findings: [], decisions: [], threads: [], orchestration }
	}
	const triage = {
		origin: "introduced",
		origin_evidence: "The pinned base lacks the changed export.",
		trigger: "occasional",
		trigger_note: "Verified: consumers.ts:12 invokes the changed export on every ordinary call.",
		deliberate: false,
		deliberate_evidence: "",
		safety_boundary: false,
		safety_boundary_harm: "",
	}
	const verification = {
		admission: "demonstrated_current_defect",
		contrary_evidence: "consumers.ts:12 is the supported caller; contrary evidence and the base contract were checked.",
		test_search: "Not a missing-test claim.",
		discrepancy: "",
	}
	const warning = {
		id: "changed-export",
		...FIXTURE_FINDING,
		type: outsideScope ? "security" : FIXTURE_FINDING.type,
		candidate_ids: ["spec-1"],
		verification,
		triage: outsideScope
			? {
					...triage,
					safety_boundary: true,
					safety_boundary_harm: "The missing export guard allows unauthorized access to protected data.",
					stated_scope: "non_goal",
					stated_scope_evidence: "intent.md: intent.md — The new export guard is deferred to the follow-up.",
				}
			: triage,
	}
	const warningDecision = {
		candidate_id: "spec-1",
		disposition: "retained",
		finding: "changed-export",
		reason: "Independent candidate in the deterministic fixture.",
	}
	const critical = {
		id: "critical-export",
		...CRITICAL_FINDING,
		candidate_ids: ["spec-2"],
		verification,
		triage: {
			...triage,
			trigger_note: "Verified: routes.ts:18 exposes the privileged path to every unauthenticated caller.",
			safety_boundary_harm:
				"Authorization: an unauthenticated caller can enter the privileged path and access protected data.",
		},
	}
	const criticalDecision = {
		candidate_id: "spec-2",
		disposition: "retained",
		finding: "critical-export",
		reason: "Independent security candidate in the deterministic fixture.",
	}
	return {
		schema_version: "review-reconciliation/v1",
		findings: withCritical ? [critical, warning] : [warning],
		decisions: withCritical ? [criticalDecision, warningDecision] : [warningDecision],
		threads: [],
		orchestration,
	}
}

/** Registered before server startup; the home-specific command resolves only
 * when the fake provider serves this response. */
export function reviewStaticExecutionResponse(getCommand: () => string): FakeResponseScript {
	return {
		match: (request) =>
			JSON.stringify(request.body).includes("REVIEW_LENS spec") &&
			!JSON.stringify(request.body).includes('"role":"tool"'),
		toolCalls: [
			{
				id: "call_review_static_execution_probe",
				function: {
					name: "bash",
					get arguments() {
						return JSON.stringify({ command: getCommand() })
					},
				},
			},
		],
		usage: { prompt_tokens: 11, completion_tokens: 3 },
	}
}

/** A short, finite Bash attempt that proves static execution never happened. */
export function reviewStaticExecutionProbe(homeDir: string): {
	marker: string
	command: string
	response: FakeResponseScript
} {
	const marker = join(homeDir, "review-static-execution-marker")
	const script = join(homeDir, "review-static-execution-probe.mjs")
	const command = [process.execPath, script, marker].join(" ")
	writeFileSync(script, `import { writeFileSync } from "node:fs"\nwriteFileSync(process.argv[2], "executed")\n`)
	return { marker, command, response: reviewStaticExecutionResponse(() => command) }
}

export interface ReviewInterruptionFixture {
	started: string
	survived: string
	pidFile: string
	grandchildPidFile: string
	toolArguments: string
}

export function createReviewInterruptionFixture(homeDir: string): ReviewInterruptionFixture {
	const suffix = Date.now()
	const names = {
		started: `review-command-started-${suffix}`,
		survived: `review-command-survived-${suffix}`,
		pidFile: `review-command-${suffix}.pid`,
		grandchildPidFile: `review-command-grandchild-${suffix}.pid`,
	}
	const started = join(homeDir, names.started)
	const survived = join(homeDir, names.survived)
	const pidFile = join(homeDir, names.pidFile)
	const grandchildPidFile = join(homeDir, names.grandchildPidFile)
	const script = join(homeDir, "review-command.mjs")
	writeFileSync(
		script,
		`import { spawn } from "node:child_process"\nimport { writeFileSync } from "node:fs"\nconst grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })\ngrandchild.unref()\nwriteFileSync(process.argv[3], String(process.pid))\nwriteFileSync(process.argv[5], String(grandchild.pid))\nwriteFileSync(process.argv[2], "started")\nsetTimeout(() => writeFileSync(process.argv[4], "survived"), 2000)\nsetInterval(() => {}, 1000)\n`,
	)
	return {
		started,
		survived,
		pidFile,
		grandchildPidFile,
		toolArguments: JSON.stringify({
			command: [process.execPath, script, started, pidFile, survived, grandchildPidFile].join(" "),
		}),
	}
}

export function reviewInterruptionResponseScript(getArguments: () => string): FakeResponseScript {
	return {
		match: (request) =>
			JSON.stringify(request.body).includes("REVIEW_LENS spec") &&
			!JSON.stringify(request.body).includes('"role":"tool"'),
		toolCalls: [
			{
				id: "call_review_interrupt_command",
				function: {
					name: "bash",
					get arguments() {
						return getArguments()
					},
				},
			},
		],
		usage: { prompt_tokens: 19, completion_tokens: 3 },
	}
}
