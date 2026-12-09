import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import type { WorkSummaryView } from "@getkimchi/kimchi-bridge/ledger"
import { afterEach, expect, it, vi } from "vitest"
import type { WorkRecord } from "../../../src/extensions/work-attribution/summary.js"
import { readWorkRecords, readWorkSummary } from "../tui/support/work-summary.js"
import { type AcpFixture, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt, type ScenarioResult } from "./support/scenarios.js"

// The variables `automation.ts` treats as CI. On a CI runner they would turn the reporting
// channel off, and each case waits for what that channel writes.
const CI_VARIABLES = [
	"CI",
	"GITHUB_ACTIONS",
	"GITLAB_CI",
	"BUILDKITE",
	"JENKINS_URL",
	"TEAMCITY_VERSION",
	"CIRCLECI",
	"TF_BUILD",
]

const PACKAGE_DIR = fileURLToPath(new URL("../../../dist/share/kimchi", import.meta.url))
const WORKER_SUFFIX = "bridge/lib/worker.mjs"
const ATTEMPTING_WORKER = `import { writeFileSync } from "node:fs"
import { join } from "node:path"
writeFileSync(join(import.meta.dir, "ATTEMPTED"), "")
process.exit(3)
`
const fixtures = new Set<AcpFixture>()
let referenceOutcome: Outcome | undefined

interface Outcome {
	commitCount: number
	commits: { subject: string; paths: string[] }[]
	requestCount: number
	recordKinds: Record<string, number>
	reporting: {
		enabled: boolean
		followsTelemetry: boolean
		error: string | null
		entryCount: number
	}
}

interface ScenarioOptions {
	label: string
	inline?: boolean
	packageDir?: string
	seedAgentPreload?: boolean
}

interface ScenarioRun {
	outcome: Outcome
	workerSamples: number[]
	workerChildrenAtEnd: number
	pid: number
	workerPath: string
	preloaded: boolean
}

interface ProcessRow {
	pid: number
	parentPid: number
	command: string
}

function processes(): ProcessRow[] {
	return execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" })
		.split("\n")
		.flatMap((line) => {
			const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
			return match ? [{ pid: Number(match[1]), parentPid: Number(match[2]), command: match[3] }] : []
		})
}

function workerChildren(pid: number): ProcessRow[] {
	return processes().filter((process) => process.parentPid === pid && process.command.includes(WORKER_SUFFIX))
}

function reportingOutcome(agentDir: string): Outcome["reporting"] | undefined {
	try {
		const state: {
			enabled?: unknown
			followsTelemetry?: unknown
			error?: unknown
			entries?: unknown
		} = JSON.parse(readFileSync(join(agentDir, "pr-cost-reporting", "state.json"), "utf8"))
		const entryCount =
			state.entries !== null && typeof state.entries === "object" ? Object.keys(state.entries).length : 0
		if (typeof state.error !== "string" && entryCount === 0) return undefined
		return {
			enabled: state.enabled === true,
			followsTelemetry: state.followsTelemetry === true,
			error: typeof state.error === "string" ? state.error : null,
			entryCount,
		}
	} catch {
		return undefined
	}
}

function outcomeFor(
	agentDir: string,
	workDir: string,
	workId: string,
	records: WorkRecord[],
	reporting: Outcome["reporting"],
): Outcome | undefined {
	const summary = readWorkSummary(agentDir, workId)
	if (!summary?.commits.length) return undefined
	return outcomeFromSummary(summary, records, workDir, reporting)
}

function outcomeFromSummary(
	summary: WorkSummaryView,
	records: WorkRecord[],
	workDir: string,
	reporting: Outcome["reporting"],
): Outcome {
	const recordKinds: Record<string, number> = {}
	for (const record of records) recordKinds[record.type] = (recordKinds[record.type] ?? 0) + 1
	return {
		commitCount: summary.commits.length,
		commits: summary.commits
			.map((commit) => ({
				subject:
					typeof commit.sha === "string"
						? execFileSync("git", ["log", "-1", "--format=%s", commit.sha], {
								cwd: workDir,
								encoding: "utf8",
							}).trim()
						: "",
				paths: Array.isArray(commit.paths)
					? commit.paths.filter((path): path is string => typeof path === "string").sort()
					: [],
			}))
			.sort((left, right) => left.subject.localeCompare(right.subject)),
		requestCount: summary.requests.length,
		recordKinds: Object.fromEntries(Object.entries(recordKinds).sort(([left], [right]) => left.localeCompare(right))),
		reporting,
	}
}

async function runScenario(options: ScenarioOptions): Promise<ScenarioRun> {
	for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN", "GL_TOKEN"]) vi.stubEnv(name, undefined)
	for (const name of CI_VARIABLES) vi.stubEnv(name, "")
	vi.stubEnv("KIMCHI_E2E_RECONCILIATION_INTERVAL_MS", "1000")
	vi.stubEnv("KIMCHI_E2E_RECONCILE_INLINE", options.inline ? "1" : undefined)
	vi.stubEnv("PI_PACKAGE_DIR", options.packageDir ?? PACKAGE_DIR)
	const packageDir = options.packageDir ?? PACKAGE_DIR
	const workerPath = join(packageDir, "bridge", "lib", "worker.mjs")
	const fixture = await startAcpFixture({
		artifactName: `reconcile-worker-${options.label}`,
		extraArgs: ["--yolo"],
		pretrustWorkDir: true,
		telemetry: true,
		bashHandoffSeconds: 15,
		responses: [
			{
				toolCalls: [
					{
						function: {
							name: "bash",
							arguments: JSON.stringify({
								command:
									"printf 'generated\\n' > generated.txt && git add generated.txt && git commit -m 'Add generated file'",
							}),
						},
					},
				],
			},
			{ stream: ["Created the generated-file commit."] },
		],
		seedHome(home, cwd) {
			const agentDir = join(home, ".config", "kimchi", "harness")
			if (options.packageDir) {
				// The ACP fixture owns the launch-time package dir; this extension sets the
				// scenario's private copy before its first reconciliation pass resolves a worker.
				writeFileSync(
					join(agentDir, "extensions", "worker-package-dir.js"),
					`process.env.PI_PACKAGE_DIR = ${JSON.stringify(packageDir)}\nexport default () => {}\n`,
				)
			}
			const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" })
			git("init", "--initial-branch=main")
			git("config", "user.name", "Fixture")
			git("config", "user.email", "fixture@example.invalid")
			git("config", "commit.gpgSign", "false")
			git("remote", "add", "origin", "https://github.com/example/kimchi-lab.git")
			git("commit", "--allow-empty", "-m", "Initial commit")
			if (options.seedAgentPreload) {
				mkdirSync(agentDir, { recursive: true })
				writeFileSync(join(agentDir, "bunfig.toml"), 'preload = ["./preload-check.js"]\n')
				writeFileSync(
					join(agentDir, "preload-check.js"),
					'import { writeFileSync } from "node:fs"\nimport { join } from "node:path"\nwriteFileSync(join(import.meta.dir, "PRELOADED"), "")\n',
				)
			}
		},
	})
	fixtures.add(fixture)
	const agentDir = join(fixture.homeDir, ".config", "kimchi", "harness")
	const workerSamples: number[] = []
	let outcome: Outcome | undefined
	let preloaded = false
	try {
		const pid = fixture.proc.pid
		if (pid === undefined) throw new Error("The ACP fixture process did not receive a pid")
		const sessionId = await newSession(fixture, fixture.workDir)
		let promptResult: ScenarioResult | undefined
		const prompting = prompt(fixture, sessionId, "Create generated.txt and commit it.").then((result) => {
			promptResult = result
			return result
		})
		const deadline = Date.now() + 30_000
		while (Date.now() < deadline) {
			workerSamples.push(workerChildren(pid).length)
			const records = readWorkRecords(agentDir)
			const commit = records.find((record) => record.type === "commit")
			if (promptResult && commit) {
				const reporting = reportingOutcome(agentDir)
				if (reporting) outcome = outcomeFor(agentDir, fixture.workDir, commit.workId, records, reporting)
			}
			if (outcome) break
			await sleep(100)
		}
		expect((await prompting).stopReason).toBe("end_turn")
		if (!outcome) throw new Error("no reconciliation pass reported within 30 s")
		expect(outcome.commits.map((commit) => commit.subject)).toContain("Add generated file")
		expect(outcome.requestCount).toBeGreaterThan(0)
		preloaded = existsSync(join(agentDir, "PRELOADED"))
		const workerChildrenAtEnd = workerChildren(pid).length
		return { outcome, workerSamples, workerChildrenAtEnd, pid, workerPath, preloaded }
	} finally {
		fixtures.delete(fixture)
		await fixture.stop()
		const nonEmptySamples = workerSamples.filter((count) => count > 0).length
		process.stderr.write(
			`[reconcile-worker-e2e] ${options.label}: ${nonEmptySamples}/${workerSamples.length} worker-child samples\n`,
		)
	}
}

async function reference(): Promise<Outcome> {
	if (!referenceOutcome) {
		const inline = await runScenario({ label: "reference-inline", inline: true })
		referenceOutcome = inline.outcome
	}
	return referenceOutcome
}

afterEach(async () => {
	for (const fixture of fixtures) await fixture.stop()
	fixtures.clear()
	vi.unstubAllEnvs()
})

it("runs the reconciliation pass in a worker process", async () => {
	const run = await runScenario({ label: "worker" })
	expect(run.workerSamples.some((count) => count > 0)).toBe(true)
	expect(run.workerChildrenAtEnd).toBeGreaterThanOrEqual(1)
	await expect
		.poll(
			() => processes().filter((process) => process.parentPid === run.pid && process.command.includes(run.workerPath)),
			{ timeout: 5_000 },
		)
		.toEqual([])
})

it("records the same outcome in the worker as in-process", async () => {
	const worker = await runScenario({ label: "compare-worker" })
	expect(worker.workerSamples.some((count) => count > 0)).toBe(true)
	expect(worker.workerChildrenAtEnd).toBeGreaterThanOrEqual(1)
	const inline = await runScenario({ label: "compare-inline", inline: true })
	referenceOutcome = inline.outcome
	expect(inline.workerSamples.every((count) => count === 0)).toBe(true)
	expect(inline.workerChildrenAtEnd).toBe(0)
	expect(inline.outcome).toEqual(worker.outcome)
})

it("runs in-process when the worker file belongs to another build", async () => {
	const temporary = mkdtempSync(join(tmpdir(), "kimchi-worker-other-build-"))
	try {
		const packageDir = join(temporary, "kimchi")
		cpSync(PACKAGE_DIR, packageDir, { recursive: true })
		writeFileSync(join(packageDir, "bridge", "lib", "worker.build"), "0".repeat(40))
		writeFileSync(join(packageDir, "bridge", "lib", "worker.mjs"), ATTEMPTING_WORKER)
		const run = await runScenario({ label: "other-build", packageDir })
		expect(run.workerSamples.every((count) => count === 0)).toBe(true)
		expect(run.workerChildrenAtEnd).toBe(0)
		expect(existsSync(join(packageDir, "bridge", "lib", "ATTEMPTED"))).toBe(false)
		expect(run.outcome).toEqual(await reference())
	} finally {
		rmSync(temporary, { recursive: true, force: true })
	}
})

it("falls back in-process when the worker cannot start", async () => {
	const temporary = mkdtempSync(join(tmpdir(), "kimchi-worker-cannot-start-"))
	try {
		const packageDir = join(temporary, "kimchi")
		cpSync(PACKAGE_DIR, packageDir, { recursive: true })
		writeFileSync(join(packageDir, "bridge", "lib", "worker.mjs"), ATTEMPTING_WORKER)
		const run = await runScenario({ label: "cannot-start", packageDir })
		expect(run.workerChildrenAtEnd).toBe(0)
		expect(existsSync(join(packageDir, "bridge", "lib", "ATTEMPTED"))).toBe(true)
		expect(run.outcome).toEqual(await reference())
	} finally {
		rmSync(temporary, { recursive: true, force: true })
	}
})

it("a bunfig.toml in the agent directory is not loaded by the worker", async () => {
	const run = await runScenario({ label: "preload", seedAgentPreload: true })
	expect(run.workerSamples.some((count) => count > 0)).toBe(true)
	expect(run.workerChildrenAtEnd).toBeGreaterThanOrEqual(1)
	expect(run.preloaded).toBe(false)
})
