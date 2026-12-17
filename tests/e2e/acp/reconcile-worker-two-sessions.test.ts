import { realpathSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { afterEach, expect, it, vi } from "vitest"
import type { WorkRecord } from "../../../src/extensions/work-attribution/summary.js"
import { readWorkRecords } from "../tui/support/work-summary.js"
import { type AcpFixture, startAcpFixture } from "./support/acp-fixture.js"
import {
	type Outcome,
	outcomeFor,
	processes,
	type ReconciliationStatus,
	reportingOutcome,
	runScenario,
	sampleReconciliationStatus,
	seedGitRepository,
	stopReconciliationFixtures,
	stubReconciliationEnvironment,
	WORKER_SUFFIX,
	workerChildren,
} from "./support/reconcile-worker.js"
import { newSession, prompt, type ScenarioResult } from "./support/scenarios.js"

interface SessionRun {
	fixture: AcpFixture
	fileName: string
	subject: string
	promptResult?: ScenarioResult
	outcome?: Outcome
}

function commitFor(records: WorkRecord[], workDir: string): WorkRecord | undefined {
	const realWorkDir = realpathSync(workDir)
	return records.find(
		(record) =>
			record.type === "commit" && typeof record.worktree === "string" && realpathSync(record.worktree) === realWorkDir,
	)
}

afterEach(async () => {
	await stopReconciliationFixtures()
	vi.unstubAllEnvs()
})

it("reconciles both sessions' work when two sessions share an agent directory", async () => {
	stubReconciliationEnvironment()
	let first: AcpFixture | undefined
	let second: AcpFixture | undefined
	let firstPid = 0
	let secondPid = 0
	try {
		const reference = await runScenario({ label: "two-sessions-reference" })
		first = await startSession("one", "generated-one.txt", "Add first generated file")
		firstPid = fixturePid(first)
		// Bind the first fake model to its ACP session before the second fixture rewrites the
		// shared launch-time model configuration for its own fake server.
		const firstSessionId = await newSession(first, first.workDir)
		// The override means only the first fixture owns and removes the shared home.
		second = await startSession("two", "generated-two.txt", "Add second generated file", first.homeDir)
		secondPid = fixturePid(second)
		const secondSessionId = await newSession(second, second.workDir)
		const agentDir = join(first.homeDir, ".config", "kimchi", "harness")
		const runs: [SessionRun, SessionRun] = [
			{ fixture: first, fileName: "generated-one.txt", subject: "Add first generated file" },
			{ fixture: second, fileName: "generated-two.txt", subject: "Add second generated file" },
		]
		const sessionIds = [firstSessionId, secondSessionId]
		const prompting = runs.map((run, index) =>
			prompt(run.fixture, sessionIds[index], `Create ${run.fileName} and commit it.`).then((result) => {
				run.promptResult = result
				return result
			}),
		)
		const observedStatuses: ReconciliationStatus[] = []
		const workersSeen = new Set<number>()
		let records: WorkRecord[] = []
		const deadline = Date.now() + 60_000
		while (Date.now() < deadline) {
			const status = sampleReconciliationStatus(agentDir)
			if (status) observedStatuses.push(status)
			for (const run of runs) {
				const pid = fixturePid(run.fixture)
				if (workerChildren(pid).length > 0) workersSeen.add(pid)
			}
			records = readWorkRecords(agentDir)
			const reporting = reportingOutcome(agentDir)
			if (reporting) {
				for (const run of runs) {
					const commit = commitFor(records, run.fixture.workDir)
					if (run.promptResult && commit) {
						run.outcome = outcomeFor(agentDir, run.fixture.workDir, commit.workId, records, reporting)
					}
				}
			}
			if (runs.every((run) => run.outcome)) break
			await sleep(100)
		}
		const promptResults = await Promise.all(prompting)
		expect(promptResults.map((result) => result.stopReason)).toEqual(["end_turn", "end_turn"])
		if (!runs[0].outcome || !runs[1].outcome) {
			throw new Error("both commits were not reconciled within 60 s")
		}

		expect(runs.map((run) => run.outcome?.commits.map((commit) => commit.subject))).toEqual([
			[runs[0].subject],
			[runs[1].subject],
		])
		expect(runs[0].outcome.commitCount).toBe(1)
		expect(runs[1].outcome.commitCount).toBe(1)
		expect(runs[0].outcome.requestCount).toBeGreaterThan(0)
		expect(runs[1].outcome.requestCount).toBeGreaterThan(0)

		records = readWorkRecords(agentDir)
		const commits = records.filter((record) => record.type === "commit")
		const workIds = new Set(commits.map((record) => record.workId))
		expect(workIds.size).toBe(2)
		const linkedWorks = [
			...new Map(
				records
					.filter((record) => record.type === "work" && workIds.has(record.workId))
					.map((record) => [record.workId, record]),
			).values(),
		]
		expect(linkedWorks).toHaveLength(2)
		for (const run of runs) {
			const commit = commitFor(records, run.fixture.workDir)
			if (!commit) throw new Error(`no commit record for ${run.fileName}`)
			const work = linkedWorks.find((record) => record.workId === commit.workId)
			if (!work) throw new Error(`no work record for ${commit.workId}`)
			for (const record of records.filter((record) => record.sessionId === work.sessionId)) {
				expect(record.workId).toBe(commit.workId)
			}
		}

		expect(observedStatuses.length).toBeGreaterThan(0)
		const statusPids = new Set(observedStatuses.map((status) => status.pid))
		// A short window can end before the one-second lease alternates; across ten runs,
		// either one or both session pids appear. Never accept a writer outside this pair.
		expect([...statusPids].every((pid) => pid === firstPid || pid === secondPid)).toBe(true)
		expect(workersSeen.size).toBeGreaterThan(0)
		for (const status of observedStatuses) {
			expect(status.mode).toBe("worker")
			expect(["completed", "canceled"]).toContain(status.lastPassOutcome)
		}
		const reporting = reportingOutcome(agentDir)
		expect(reporting?.error).toBe(reference.outcome.reporting.error)
		expect(reporting?.enabled).toBe(reference.outcome.reporting.enabled)
	} finally {
		await second?.stop()
		second = undefined
		await first?.stop()
		first = undefined
	}

	await expect
		.poll(
			() =>
				processes().filter(
					(process) =>
						process.command.includes(WORKER_SUFFIX) &&
						(process.parentPid === firstPid || process.parentPid === secondPid),
				),
			{ timeout: 5_000 },
		)
		.toEqual([])
})

function fixturePid(fixture: AcpFixture): number {
	if (fixture.proc.pid === undefined) throw new Error("The ACP fixture process did not receive a pid")
	return fixture.proc.pid
}

async function startSession(
	label: string,
	fileName: string,
	subject: string,
	homeDirOverride?: string,
): Promise<AcpFixture> {
	return startAcpFixture({
		artifactName: `reconcile-worker-two-sessions-${label}`,
		homeDirOverride,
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
								command: `printf 'generated\\n' > ${fileName} && git add ${fileName} && git commit -m '${subject}'`,
							}),
						},
					},
				],
			},
			{ stream: [`Created ${fileName} and committed it.`] },
		],
		seedHome(_home, cwd) {
			seedGitRepository(
				cwd,
				label === "one" ? "https://github.com/example/kimchi-lab.git" : "https://github.com/example/kimchi-lab-two.git",
			)
		},
	})
}
