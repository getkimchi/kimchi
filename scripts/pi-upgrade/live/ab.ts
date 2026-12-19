/**
 * A/B scenario run: the same scenario catalog on the released build (A) and the candidate (B),
 * each attempt in a fresh HOME + project. Models are nondeterministic, so a scenario gets up to
 * `attempts` tries per build and counts as passing if any try passes; a regression is a scenario
 * that passes on the release and fails every candidate try.
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createLiveEnv, runPrint, sessionFiles } from "./env.ts"
import type { InstalledServers } from "./mcp-matrix.ts"
import { SCENARIOS, type Scenario } from "./scenarios.ts"
import { digestSession, type SessionDigest } from "./session.ts"

export interface Attempt {
	pass: boolean
	failures: string[]
	exitCode: number | null
	durationMs: number
	tools: string[]
	mcpServers: string[]
	skills: string[]
	toolErrors: number
	usage: { input: number; output: number }
	build: string | null
	sessionFile: string | null
}

export interface ScenarioRun {
	scenario: string
	label: "release" | "candidate"
	attempts: Attempt[]
	pass: boolean
}

export interface AbVerdict {
	scenario: string
	covers: string
	release: boolean
	candidate: boolean
	verdict: "pass" | "regression" | "fixed" | "both-fail"
	releaseAttempts: string
	candidateAttempts: string
}

async function runAttempt(
	binary: string,
	scenario: Scenario,
	root: string,
	installed: InstalledServers,
	ticketSecret: string,
	model: string | undefined,
): Promise<Attempt> {
	const env = createLiveEnv(root, installed, { ticketSecret, model })
	const res = await runPrint(binary, env, scenario.prompt)
	writeFileSync(join(root, "stdout.txt"), res.stdout)
	writeFileSync(join(root, "stderr.txt"), res.stderr)
	const files = sessionFiles(env)
	const sessionFile = files.at(-1) ?? null
	let digest: SessionDigest | null = null
	const failures: string[] = []
	if (res.exitCode !== 0) failures.push(`exit code ${res.exitCode}${res.timedOut ? " (timed out)" : ""}`)
	if (!sessionFile) failures.push("no session file written")
	else {
		digest = digestSession(sessionFile)
		writeFileSync(join(root, "digest.json"), JSON.stringify(digest, null, 2))
		const offModel = digest.models.filter((m) => m !== env.model)
		if (offModel.length > 0) failures.push(`answered by ${offModel.join(", ")} instead of ${env.model}`)
		const result = scenario.check(env, digest)
		failures.push(...result.failures)
	}
	return {
		pass: failures.length === 0,
		failures,
		exitCode: res.exitCode,
		durationMs: res.durationMs,
		tools: digest ? [...new Set(digest.toolCalls.map((c) => c.name))] : [],
		mcpServers: digest?.mcpServersCalled ?? [],
		skills: digest?.skillsLoaded ?? [],
		toolErrors: digest?.toolErrors ?? 0,
		usage: digest?.usage ?? { input: 0, output: 0 },
		build: digest?.builds[0] ?? null,
		sessionFile,
	}
}

async function runScenario(
	label: "release" | "candidate",
	binary: string,
	scenario: Scenario,
	outDir: string,
	installed: InstalledServers,
	opts: { ticketSecret: string; attempts: number; model?: string },
): Promise<ScenarioRun> {
	const attempts: Attempt[] = []
	for (let i = 1; i <= opts.attempts; i++) {
		const root = join(outDir, "ab", label, scenario.id, `attempt-${i}`)
		mkdirSync(root, { recursive: true })
		const a = await runAttempt(binary, scenario, root, installed, opts.ticketSecret, opts.model)
		attempts.push(a)
		console.error(`[ab] ${label} ${scenario.id} attempt ${i}: ${a.pass ? "pass" : `FAIL ${a.failures.join("; ")}`}`)
		if (a.pass) break
	}
	return { scenario: scenario.id, label, attempts, pass: attempts.some((a) => a.pass) }
}

/** Runs `jobs` with at most `limit` in flight. */
async function pool<T>(jobs: (() => Promise<T>)[], limit: number): Promise<T[]> {
	const results: T[] = new Array(jobs.length)
	let next = 0
	await Promise.all(
		Array.from({ length: Math.min(limit, jobs.length) }, async () => {
			while (next < jobs.length) {
				const i = next++
				results[i] = await jobs[i]()
			}
		}),
	)
	return results
}

export async function runAb(opts: {
	release: string
	candidate: string
	outDir: string
	installed: InstalledServers
	ticketSecret: string
	attempts?: number
	concurrency?: number
	model?: string
	only?: string[]
}): Promise<{ runs: ScenarioRun[]; verdicts: AbVerdict[] }> {
	const scenarios = opts.only?.length ? SCENARIOS.filter((s) => opts.only?.includes(s.id)) : SCENARIOS
	const common = { ticketSecret: opts.ticketSecret, attempts: opts.attempts ?? 2, model: opts.model }
	const jobs = scenarios.flatMap((s) => [
		() => runScenario("release", opts.release, s, opts.outDir, opts.installed, common),
		() => runScenario("candidate", opts.candidate, s, opts.outDir, opts.installed, common),
	])
	const runs = await pool(jobs, opts.concurrency ?? 3)
	const verdicts = scenarios.map((s): AbVerdict => {
		const r = runs.find((x) => x.scenario === s.id && x.label === "release") as ScenarioRun
		const c = runs.find((x) => x.scenario === s.id && x.label === "candidate") as ScenarioRun
		const fmt = (x: ScenarioRun) => `${x.attempts.filter((a) => a.pass).length}/${x.attempts.length}`
		let verdict: AbVerdict["verdict"] = "both-fail"
		if (r.pass && c.pass) verdict = "pass"
		else if (r.pass) verdict = "regression"
		else if (c.pass) verdict = "fixed"
		return {
			scenario: s.id,
			covers: s.covers,
			release: r.pass,
			candidate: c.pass,
			verdict,
			releaseAttempts: fmt(r),
			candidateAttempts: fmt(c),
		}
	})
	return { runs, verdicts }
}
