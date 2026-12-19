/**
 * Behaviour parity for hand-reworked Pi patches. The candidate's case definitions run against
 * both package roots in one process, so the baseline checkout does not need this tooling.
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { validateToolArgumentsCase } from "./parity/validate-tool-arguments.ts"

export interface ParityInput {
	id: string
	tool: { name: string; parameters: Record<string, unknown> }
	args: unknown
}

export interface ParityCase {
	/** Package module path below a checkout's node_modules directory. */
	module: string
	exportName: string
	inputs: ParityInput[]
}

export type ParityOutcome = { kind: "value"; value: unknown } | { kind: "error"; errorClass: string; message: string }

export interface ParityInputResult {
	input: string
	candidate: ParityOutcome
	baseline: ParityOutcome
}

export interface ParityCaseResult {
	case: string
	results: ParityInputResult[]
}

export interface ParityPolicy {
	allowDifferences: {
		target: string
		case: string
		input: string
		reason: string
	}[]
}

export interface ParityDifference extends ParityInputResult {
	case: string
	intended: boolean
	reason?: string
}

export const PARITY_CASES: Record<string, ParityCase> = {
	"validate-tool-arguments": validateToolArgumentsCase,
}

type Validator = (tool: ParityInput["tool"], toolCall: { name: string; arguments: unknown }) => unknown

async function loadValidator(root: string, parityCase: ParityCase): Promise<Validator> {
	const modulePath = join(root, "node_modules", parityCase.module)
	if (!existsSync(modulePath)) throw new Error(`parity module does not exist: ${modulePath}`)
	const exports = (await import(pathToFileURL(modulePath).href)) as Record<string, unknown>
	const validator = exports[parityCase.exportName]
	if (typeof validator !== "function") {
		throw new Error(`${modulePath} does not export ${parityCase.exportName} as a function`)
	}
	return validator as Validator
}

function outcome(run: () => unknown): ParityOutcome {
	try {
		return { kind: "value", value: run() }
	} catch (error) {
		if (error instanceof Error) {
			return { kind: "error", errorClass: error.constructor.name, message: error.message.split("\n")[0] }
		}
		return { kind: "error", errorClass: "NonError", message: String(error).split("\n")[0] }
	}
}

/** Runs the same pristine tool/schema/arguments through the candidate and baseline exports. */
export async function executeParityCases(
	candidateRepoRoot: string,
	baselineRepoRoot: string,
	cases: Record<string, ParityCase>,
): Promise<ParityCaseResult[]> {
	const runs: ParityCaseResult[] = []
	for (const [name, parityCase] of Object.entries(cases)) {
		const candidate = await loadValidator(candidateRepoRoot, parityCase)
		const baseline = await loadValidator(baselineRepoRoot, parityCase)
		const results = parityCase.inputs.map((input) => ({
			input: input.id,
			candidate: outcome(() =>
				candidate(structuredClone(input.tool), {
					name: input.tool.name,
					arguments: structuredClone(input.args),
				}),
			),
			baseline: outcome(() =>
				baseline(structuredClone(input.tool), {
					name: input.tool.name,
					arguments: structuredClone(input.args),
				}),
			),
		}))
		runs.push({ case: name, results })
	}
	return runs
}

interface ReworkedEntry {
	title: string
	lines: string[]
}

/** All top-level REWORKED bullets in target-version sections, including their indented metadata. */
function reworkedEntries(markdown: string, target: string): ReworkedEntry[] {
	const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
	const targetHeading = new RegExp(`(?<![\\d.])${escaped}(?![\\d.])`)
	const entries: ReworkedEntry[] = []
	let inTarget = false
	let current: ReworkedEntry | undefined
	const finish = () => {
		if (current) entries.push(current)
		current = undefined
	}
	for (const line of markdown.split("\n")) {
		if (/^## /.test(line)) {
			finish()
			inTarget = targetHeading.test(line)
			continue
		}
		if (!inTarget) continue
		if (/^### /.test(line)) {
			finish()
			continue
		}
		if (/^- \*\*/.test(line)) {
			finish()
			if (/^- \*\*REWORKED(?:\*\*|\s|\+|-)/.test(line)) current = { title: line.slice(2), lines: [line] }
			continue
		}
		current?.lines.push(line)
	}
	finish()
	return entries
}

/** Missing or invalid Parity metadata on a target REWORKED entry is a hard gate failure. */
export function reworkedParityProblems(markdown: string, target: string, knownCases: string[]): string[] {
	const problems: string[] = []
	for (const entry of reworkedEntries(markdown, target)) {
		const annotations = entry.lines.flatMap((line) => {
			const match = /^\s+Parity:\s*(.*?)\s*$/.exec(line)
			return match ? [match[1]] : []
		})
		if (annotations.length === 0) {
			problems.push(`${entry.title} names no parity case or explicit exemption`)
			continue
		}
		if (annotations.length > 1) {
			problems.push(`${entry.title} has multiple Parity annotations`)
			continue
		}
		const annotation = annotations[0]
		if (/^none\b/.test(annotation)) {
			if (!/^none\s+(?:—|-)\s+\S/.test(annotation)) {
				problems.push(`${entry.title} has a parity exemption without a reason`)
			}
			continue
		}
		const names = [...annotation.matchAll(/`([^`]+)`/g)].map((match) => match[1])
		if (names.length === 0) {
			problems.push(`${entry.title} has an invalid Parity annotation: ${annotation}`)
			continue
		}
		const unknown = names.filter((name) => !knownCases.includes(name))
		if (unknown.length > 0) problems.push(`${entry.title} names unknown parity case(s): ${unknown.join(", ")}`)
	}
	return problems
}

function sameBehaviour(candidate: ParityOutcome, baseline: ParityOutcome): boolean {
	if (candidate.kind !== baseline.kind) return false
	// Error class and text are diagnostic detail, not the returned tool-argument behaviour.
	if (candidate.kind === "error") return true
	return baseline.kind === "value" && isDeepStrictEqual(candidate.value, baseline.value)
}

/** Compares behaviour only; target/case/input decisions can explicitly accept a difference. */
export function compareParity(runs: ParityCaseResult[], policy: ParityPolicy, target: string): ParityDifference[] {
	const differences: ParityDifference[] = []
	for (const run of runs) {
		for (const result of run.results) {
			if (sameBehaviour(result.candidate, result.baseline)) continue
			const decision = policy.allowDifferences.find(
				(item) =>
					item.target === target &&
					item.case === run.case &&
					item.input === result.input &&
					item.reason.trim().length > 0,
			)
			differences.push({
				case: run.case,
				...result,
				intended: decision !== undefined,
				...(decision ? { reason: decision.reason } : {}),
			})
		}
	}
	return differences
}

export async function runParity(opts: {
	repoRoot: string
	baselineRepoRoot?: string
	target: string
}): Promise<{ runs: ParityCaseResult[]; problems: string[] }> {
	const problems = reworkedParityProblems(
		readFileSync(join(opts.repoRoot, "patches/CHANGELOG.md"), "utf8"),
		opts.target,
		Object.keys(PARITY_CASES),
	)
	const baselineRepoRoot = opts.baselineRepoRoot
	if (!baselineRepoRoot) {
		problems.push("parity requires --baseline-repo pointing to the master worktree with baseline node_modules")
	}
	if (!baselineRepoRoot || problems.length > 0) return { runs: [], problems }
	try {
		const runs = await executeParityCases(opts.repoRoot, baselineRepoRoot, PARITY_CASES)
		return { runs, problems }
	} catch (error) {
		return { runs: [], problems: [error instanceof Error ? error.message : String(error)] }
	}
}

export function formatParityOutcome(outcome: ParityOutcome): string {
	if (outcome.kind === "error") return `${outcome.errorClass}: ${outcome.message}`
	const json = JSON.stringify(outcome.value)
	return json === undefined ? String(outcome.value) : json
}
