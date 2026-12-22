import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import type { WorkSummaryView } from "@getkimchi/kimchi-bridge/ledger"
import { expect, vi } from "vitest"
import type { WorkRecord } from "../../../../src/extensions/work-attribution/summary.js"
import { readWorkRecords, readWorkSummary } from "../../tui/support/work-summary.js"
import { type AcpFixture, startAcpFixture } from "./acp-fixture.js"
import { newSession, prompt, type ScenarioResult } from "./scenarios.js"

// The variables `automation.ts` treats as CI. On a CI runner they would turn the reporting
// channel off, and each case waits for what that channel writes.
export const CI_VARIABLES = [
	"CI",
	"GITHUB_ACTIONS",
	"GITLAB_CI",
	"BUILDKITE",
	"JENKINS_URL",
	"TEAMCITY_VERSION",
	"CIRCLECI",
	"TF_BUILD",
]
export const PROVIDER_TOKEN_VARIABLES = ["GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN", "GL_TOKEN"]

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url))
export const PACKAGE_DIR = join(REPO_ROOT, "dist", "share", "kimchi")
export const BINARY_PATH = join(REPO_ROOT, "dist", "bin", "kimchi")
export const WORKER_SUFFIX = "bridge/lib/worker.mjs"
export const ATTEMPTING_WORKER = `import { writeFileSync } from "node:fs"
import { join } from "node:path"
writeFileSync(join(import.meta.dir, "ATTEMPTED"), "")
process.exit(3)
`
const fixtures = new Set<AcpFixture>()

export interface ReconciliationStatus {
	version: 1
	pid: number
	mode: "worker" | "inline" | "deferred"
	inlineReason?: string
	deferredReason?: string
	worker?: { pid: number; build: string }
	lastPassAt?: number
	lastPassOutcome: "completed" | "canceled" | "failed"
	recentCrashes: number
	updatedAt: number
}

export interface Outcome {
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

export interface ScenarioOptions {
	label: string
	inline?: boolean
	/** The packaged build cannot use its worker, so passes are deferred and no reconciliation outcome arrives. */
	expectDeferred?: boolean
	packageDir?: string
	seedAgentPreload?: boolean
	/** Wait until the ledger stops changing and return every record with run-specific values replaced. */
	settle?: boolean
	afterOutcome?: (context: { fixture: AcpFixture; sessionId: string; status: ReconciliationStatus }) => Promise<void>
}

export interface ScenarioRun {
	/** Absent when the scenario expects deferred passes. */
	outcome: Outcome | undefined
	/** Sorted canonical records once the ledger settled; present only with `settle`. */
	settledRecords?: string[]
	workerSamples: number[]
	workerChildrenAtEnd: number
	workerCommands: string[]
	workerChildPids: number[]
	status: ReconciliationStatus
	pid: number
	workerPath: string
	preloaded: boolean
}

export interface ProcessRow {
	pid: number
	parentPid: number
	command: string
}

export function processes(): ProcessRow[] {
	return execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" })
		.split("\n")
		.flatMap((line) => {
			const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
			return match ? [{ pid: Number(match[1]), parentPid: Number(match[2]), command: match[3] }] : []
		})
}

export function workerChildren(pid: number): ProcessRow[] {
	return processes().filter((process) => process.parentPid === pid && process.command.includes(WORKER_SUFFIX))
}

export function stubReconciliationEnvironment(options: { inline?: boolean; packageDir?: string } = {}): void {
	for (const name of PROVIDER_TOKEN_VARIABLES) vi.stubEnv(name, undefined)
	for (const name of CI_VARIABLES) vi.stubEnv(name, "")
	vi.stubEnv("KIMCHI_E2E_RECONCILIATION_INTERVAL_MS", "1000")
	vi.stubEnv("KIMCHI_E2E_RECONCILE_INLINE", options.inline ? "1" : undefined)
	vi.stubEnv("PI_PACKAGE_DIR", options.packageDir ?? PACKAGE_DIR)
}

/** Uses a non-provider remote by default so PR lookups fail deterministically offline
 *  instead of depending on live api.github.com responses and rate limits. */
export function seedGitRepository(workDir: string, remote = "file:///kimchi-lab.git"): void {
	const git = (...args: string[]) => execFileSync("git", args, { cwd: workDir, stdio: "pipe" })
	git("init", "--initial-branch=main")
	git("config", "user.name", "Fixture")
	git("config", "user.email", "fixture@example.invalid")
	git("config", "commit.gpgSign", "false")
	git("remote", "add", "origin", remote)
	git("commit", "--allow-empty", "-m", "Initial commit")
}

export function reportingOutcome(agentDir: string): Outcome["reporting"] | undefined {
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

export function outcomeFor(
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

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i
const EMBEDDED_UUID = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/gi
const LOOPBACK_PORT = /(127\.0\.0\.1|localhost):\d+/g
// Measured durations, and the fake credential each fixture generates.
const VOLATILE_KEYS = /(^|[a-z])(DurationMs|durationMs)$|^credentialHash$/
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/
const GIT_SHA = /^[\da-f]{40}$/

/**
 * Records with the values that differ between two otherwise identical runs replaced: ids, session ids, times, the
 * temporary home and work directories, the fake server's port, measured durations, the fixture's fake credential
 * hash, and commit SHAs (replaced by their subject). Everything else stays, so a
 * missing, extra or changed record shows up as a difference.
 */
export function canonicalRecords(records: WorkRecord[], dirs: { homeDir: string; workDir: string }): string[] {
	const prefixes = [dirs.workDir, dirs.homeDir].flatMap((dir, index) => {
		const label = index === 0 ? "<work>" : "<home>"
		const real = realpathSync(dir)
		return real === dir
			? [[dir, label]]
			: [
					[real, label],
					[dir, label],
				]
	})
	const subjects = new Map<string, string>()
	const subject = (sha: string) => {
		let value = subjects.get(sha)
		if (value === undefined) {
			try {
				value = `<commit:${execFileSync("git", ["log", "-1", "--format=%s", sha], { cwd: dirs.workDir, encoding: "utf8", stdio: "pipe" }).trim()}>`
			} catch {
				value = "<commit:unknown>"
			}
			subjects.set(sha, value)
		}
		return value
	}
	const canonical = (value: unknown, key = ""): unknown => {
		if (Array.isArray(value)) return value.map((item) => canonical(item, key))
		if (value !== null && typeof value === "object") {
			return Object.fromEntries(
				Object.keys(value)
					.sort()
					.map((name) => [name, canonical((value as Record<string, unknown>)[name], name)]),
			)
		}
		if (VOLATILE_KEYS.test(key)) return "<volatile>"
		if (typeof value === "number") return value > 1e12 && value < 1e14 ? "<time>" : value
		if (typeof value !== "string") return value
		if (/(Id|Ids)$/.test(key) || UUID.test(value)) return "<id>"
		if (ISO_TIME.test(value)) return "<time>"
		if (GIT_SHA.test(value)) return subject(value)
		let text = value
		for (const [prefix, label] of prefixes) text = text.split(prefix).join(label)
		return text.replace(EMBEDDED_UUID, "<id>").replace(LOOPBACK_PORT, "$1:<port>")
	}
	return records.map((record) => JSON.stringify(canonical(record))).sort()
}

/** Polls until the canonical records stay unchanged for three reconciliation intervals after a completed pass. */
async function settledRecords(agentDir: string, dirs: { homeDir: string; workDir: string }): Promise<string[]> {
	const deadline = Date.now() + 30_000
	let previous: string[] | undefined
	let stableSince = Date.now()
	while (Date.now() < deadline) {
		const current = canonicalRecords(readWorkRecords(agentDir), dirs)
		if (!previous || current.join("\n") !== previous.join("\n")) {
			previous = current
			stableSince = Date.now()
		} else if (
			Date.now() - stableSince >= 3_000 &&
			sampleReconciliationStatus(agentDir)?.lastPassOutcome === "completed"
		) {
			return current
		}
		await sleep(250)
	}
	throw new Error("work records kept changing for 30 s")
}

/** A single non-throwing sample: atomic replacement can briefly make a read or parse fail. */
export function sampleReconciliationStatus(agentDir: string): ReconciliationStatus | undefined {
	try {
		return JSON.parse(
			readFileSync(join(agentDir, "work-attribution", "worker-status.json"), "utf8"),
		) as ReconciliationStatus
	} catch {
		return undefined
	}
}

export async function readReconciliationStatus(agentDir: string): Promise<ReconciliationStatus> {
	const deadline = Date.now() + 5_000
	while (Date.now() < deadline) {
		const status = sampleReconciliationStatus(agentDir)
		if (status) {
			if (process.platform !== "win32") {
				expect(statSync(join(agentDir, "work-attribution", "worker-status.json")).mode & 0o777).toBe(0o600)
			}
			return status
		}
		await sleep(100)
	}
	throw new Error("no readable worker-status.json within 5 s")
}

export async function runScenario(options: ScenarioOptions): Promise<ScenarioRun> {
	stubReconciliationEnvironment(options)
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
			seedGitRepository(cwd)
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
			if (options.expectDeferred && promptResult && sampleReconciliationStatus(agentDir)?.mode === "deferred") break
			await sleep(100)
		}
		expect((await prompting).stopReason).toBe("end_turn")
		if (options.expectDeferred) {
			if (outcome) throw new Error("a deferred scenario must not reconcile in the session")
		} else {
			if (!outcome) throw new Error("no reconciliation pass reported within 30 s")
			expect(outcome.commits.map((commit) => commit.subject)).toContain("Add generated file")
			expect(outcome.requestCount).toBeGreaterThan(0)
		}
		const settled = options.settle
			? await settledRecords(agentDir, { homeDir: fixture.homeDir, workDir: fixture.workDir })
			: undefined
		const status = await readReconciliationStatus(agentDir)
		const children = workerChildren(pid)
		const workerCommands = children.map((child) => child.command)
		const workerChildrenAtEnd = children.length
		preloaded = existsSync(join(agentDir, "PRELOADED"))
		await options.afterOutcome?.({ fixture, sessionId, status })
		return {
			outcome,
			...(settled ? { settledRecords: settled } : {}),
			workerSamples,
			workerChildrenAtEnd,
			workerCommands,
			workerChildPids: children.map((child) => child.pid),
			status,
			pid,
			workerPath,
			preloaded,
		}
	} finally {
		fixtures.delete(fixture)
		await fixture.stop()
		const nonEmptySamples = workerSamples.filter((count) => count > 0).length
		process.stderr.write(
			`[reconcile-worker-e2e] ${options.label}: ${nonEmptySamples}/${workerSamples.length} worker-child samples\n`,
		)
	}
}

export async function stopReconciliationFixtures(): Promise<void> {
	for (const fixture of fixtures) await fixture.stop()
	fixtures.clear()
}
