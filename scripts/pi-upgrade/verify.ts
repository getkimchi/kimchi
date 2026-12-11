/**
 * Deterministic verification suites for an upgrade candidate. Each suite is a repo script; the
 * result records pass/fail, duration and a log path. When a baseline result (the same suites run
 * on master) is given, only failures new on the candidate count against the gate — a suite that
 * already fails on master is reported as pre-existing, not blamed on the upgrade.
 */
import { spawn } from "node:child_process"
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { formatParityOutcome, type ParityCaseResult, runParity } from "./parity.ts"
import { type SourceStamp, stampSource } from "./source.ts"

export const SUITES = {
	install: ["pnpm", ["install", "--frozen-lockfile=false"]],
	lint: ["pnpm", ["run", "lint"]],
	typecheck: ["pnpm", ["run", "typecheck"]],
	unit: ["pnpm", ["run", "test"]],
	"pi-upgrade": ["pnpm", ["run", "test:pi-upgrade"]],
	// Go helper the binary bundles; build:binary fails without it.
	"proxy-helper": ["pnpm", ["run", "build:proxy-helper"]],
	binary: ["pnpm", ["run", "build:binary"]],
	smoke: ["pnpm", ["run", "test:smoke"]],
	"acp-wire": ["pnpm", ["run", "check:acp-wire"]],
	"e2e-acp": ["pnpm", ["exec", "vitest", "run", "--config", "tests/e2e/acp/vitest.config.ts"]],
	"e2e-tui": ["node", ["scripts/run-tui-e2e.js"]],
	"e2e-mcp": ["pnpm", ["run", "test:e2e:mcp:tui"]],
	"e2e-mcp-acp": ["pnpm", ["run", "test:e2e:mcp:acp"]],
} as const satisfies Record<string, readonly [string, readonly string[]]>

export type SuiteName = keyof typeof SUITES | "parity"
export const SUITE_NAMES: SuiteName[] = [...(Object.keys(SUITES) as (keyof typeof SUITES)[]), "parity"]

/** Order matters: later suites need the binary built by `binary`. */
export const DEFAULT_SUITES: SuiteName[] = [
	"install",
	"lint",
	"typecheck",
	"parity",
	"unit",
	"pi-upgrade",
	"proxy-helper",
	"binary",
	"smoke",
	"acp-wire",
]
export const FULL_SUITES: SuiteName[] = [...DEFAULT_SUITES, "e2e-acp", "e2e-mcp-acp", "e2e-tui", "e2e-mcp"]

export interface SuiteResult {
	suite: SuiteName
	pass: boolean
	exitCode: number | null
	durationMs: number
	log: string
	/** Last lines of the log, for the report. */
	tail: string
	/** Failing test names parsed from vitest / tui-test output, when available. */
	failingTests: string[]
	/** What was tested; absent in results from before this was recorded. */
	source?: SourceStamp
}

export interface VerifyResult {
	label: string
	results: SuiteResult[]
	target?: string
	/** Candidate and baseline outcomes produced in this one candidate-side run. */
	parity?: ParityCaseResult[]
}

const ESC = String.fromCharCode(27)
const stripAnsi = (s: string) =>
	s
		.split(ESC)
		.map((part, i) => (i === 0 ? part : part.replace(/^\[[0-9;]*m/, "")))
		.join("")

/** Extracts failing test identifiers from vitest (`FAIL file > name`) and tui-test (`✘ … name`) logs. */
/**
 * Normalises a reported test name so the same test matches across runs: drops tui-test's run
 * index ("✘  4 file.test.ts…"), its duration ("(14.2s)") and retry marker ("(retry #1)"), and
 * vitest's duration ("123ms").
 */
function normaliseTestName(raw: string): string {
	return stripAnsi(raw)
		.trim()
		.replace(/^\d+\s+(?=\S+\.test\.)/, "")
		.replace(/\s+\(retry #\d+\)/, "")
		.replace(/\s+\(\d+(?:\.\d+)?m?s\)$/, "")
		.replace(/\s+\d+ms$/, "")
		.trim()
}

/**
 * Failing tests in a vitest / tui-test log. A test that failed and then passed on a retry
 * (tui-test's ✔ after ✘) is flaky, not failing, and is left out.
 */
export function parseFailingTests(log: string): string[] {
	const failed = new Set<string>()
	const passed = new Set<string>()
	for (const m of stripAnsi(log).matchAll(/^\s*(FAIL|×|✗|✘|✔|✓)\s+(.+?)$/gm)) {
		const name = normaliseTestName(m[2])
		if (!name || /^\d+ (failed|tests?)/.test(name)) continue
		if (m[1] === "✔" || m[1] === "✓") passed.add(name)
		else failed.add(name)
	}
	return [...failed].filter((name) => !passed.has(name)).slice(0, 200)
}

function runSuite(suite: keyof typeof SUITES, repoRoot: string, logDir: string): Promise<SuiteResult> {
	const [cmd, args] = SUITES[suite]
	const log = join(logDir, `${suite}.log`)
	const stream = createWriteStream(log)
	const started = Date.now()
	const tail: string[] = []
	let all = ""
	return new Promise((resolve) => {
		const child = spawn(cmd, [...args], { cwd: repoRoot, env: { ...process.env, CI: "1", FORCE_COLOR: "0" } })
		const onData = (d: Buffer) => {
			const s = String(d)
			stream.write(s)
			all += s
			if (all.length > 4_000_000) all = all.slice(-2_000_000)
		}
		child.stdout.on("data", onData)
		child.stderr.on("data", onData)
		child.on("close", (code) => {
			stream.end()
			tail.push(...all.trimEnd().split("\n").slice(-25))
			resolve({
				suite,
				pass: code === 0,
				exitCode: code,
				durationMs: Date.now() - started,
				log,
				tail: tail.join("\n"),
				failingTests: code === 0 ? [] : parseFailingTests(all),
			})
		})
	})
}

async function runParitySuite(
	opts: { repoRoot: string; baselineRepoRoot?: string; target: string },
	logDir: string,
): Promise<{ result: SuiteResult; runs: ParityCaseResult[] }> {
	const started = Date.now()
	const { runs, problems } = await runParity(opts)
	const lines = runs.flatMap((run) =>
		run.results.flatMap((result) => [
			`${run.case} / ${result.input}`,
			`  baseline:  ${formatParityOutcome(result.baseline)}`,
			`  candidate: ${formatParityOutcome(result.candidate)}`,
		]),
	)
	lines.push(...problems.map((problem) => `FAIL: ${problem}`))
	if (problems.length === 0) lines.push("PASS: parity cases executed against both package roots")
	const log = join(logDir, "parity.log")
	writeFileSync(log, `${lines.join("\n")}\n`)
	return {
		result: {
			suite: "parity",
			pass: problems.length === 0,
			exitCode: problems.length === 0 ? 0 : 1,
			durationMs: Date.now() - started,
			log,
			tail: lines.slice(-25).join("\n"),
			failingTests: [],
		},
		runs,
	}
}

export async function runVerify(opts: {
	repoRoot: string
	outDir: string
	label: string
	suites: SuiteName[]
	target: string
	/** Master checkout whose node_modules supplies the baseline; used by parity in the candidate run. */
	baselineRepoRoot?: string
	/** Keep running after a failed suite (except install/binary, which later suites need). */
	keepGoing?: boolean
}): Promise<VerifyResult> {
	const logDir = join(opts.outDir, `verify-${opts.label}`)
	mkdirSync(logDir, { recursive: true })
	const results: SuiteResult[] = []
	let parity: ParityCaseResult[] | undefined
	// Before the first suite: what changes while they run makes the results stale.
	const source = stampSource(opts.repoRoot)
	for (const suite of opts.suites) {
		console.error(`[verify:${opts.label}] ${suite} …`)
		const r =
			suite === "parity"
				? await runParitySuite(opts, logDir)
				: { result: await runSuite(suite, opts.repoRoot, logDir), runs: undefined }
		if (r.runs) parity = r.runs
		console.error(
			`[verify:${opts.label}] ${suite}: ${r.result.pass ? "pass" : `FAIL (exit ${r.result.exitCode})`} in ${Math.round(r.result.durationMs / 1000)}s`,
		)
		results.push({ ...r.result, source })
		if (!r.result.pass && (suite === "install" || suite === "proxy-helper" || suite === "binary" || !opts.keepGoing))
			break
	}
	const result: VerifyResult = { label: opts.label, results, target: opts.target, ...(parity ? { parity } : {}) }
	writeFileSync(join(opts.outDir, `verify-${opts.label}.json`), JSON.stringify(result, null, 2))
	return result
}

export interface SuiteComparison {
	suite: SuiteName
	candidate: boolean | null
	baseline: boolean | null
	/** Failing tests on the candidate that do not fail on the baseline. */
	newFailures: string[]
	verdict: "pass" | "new-failure" | "pre-existing" | "fixed" | "not-run"
}

export function compareVerify(candidate: VerifyResult, baseline: VerifyResult | null): SuiteComparison[] {
	const suites = [
		...new Set([...candidate.results.map((r) => r.suite), ...(baseline?.results.map((r) => r.suite) ?? [])]),
	]
	return suites.map((suite) => {
		const c = candidate.results.find((r) => r.suite === suite)
		const b = baseline?.results.find((r) => r.suite === suite)
		const newFailures = c && !c.pass ? c.failingTests.filter((t) => !(b?.failingTests ?? []).includes(t)) : []
		let verdict: SuiteComparison["verdict"]
		if (!c) verdict = "not-run"
		else if (c.pass) verdict = b && !b.pass ? "fixed" : "pass"
		else if (b && !b.pass && newFailures.length === 0) verdict = "pre-existing"
		else verdict = "new-failure"
		return { suite, candidate: c?.pass ?? null, baseline: b?.pass ?? null, newFailures, verdict }
	})
}

export function readVerify(path: string): VerifyResult | null {
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as VerifyResult) : null
}
