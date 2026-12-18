import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { expect, test } from "@microsoft/tui-test"
import { viewText, waitForText } from "./support/assertions.js"
import { readLaunchedKimchiPid, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { resetPrReportingForMixedVersion } from "./support/pr-consent-fixtures.js"

test.use(TUI_TEST_CONFIG)

// Keep interactive reporting available when this runs on a CI host.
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
const PROVIDER_TOKEN_VARIABLES = ["GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN", "GL_TOKEN"]
const EXIT_MARKER = "RECONCILE_WORKER_TUI_EXIT"
const WORKER_SUFFIX = "bridge/lib/worker.mjs"

interface ProcessRow {
	pid: number
	parentPid: number
}

function processes(): ProcessRow[] {
	return execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" })
		.split("\n")
		.flatMap((line) => {
			const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
			return match ? [{ pid: Number(match[1]), parentPid: Number(match[2]), command: match[3] }] : []
		})
		.filter((process) => process.command.includes(WORKER_SUFFIX))
		.map(({ pid, parentPid }) => ({ pid, parentPid }))
}

function workerStatusWritten(path: string): boolean {
	try {
		return JSON.parse(readFileSync(path, "utf8")).mode === "worker"
	} catch {
		return false
	}
}

function processExists(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

test("runs reconciliation in a worker and shows it in the reporting status", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "reconcile-worker",
			exitMarker: EXIT_MARKER,
			gitInit: true,
			responses: [],
			env: {
				KIMCHI_E2E_RECONCILIATION_INTERVAL_MS: "1000",
				KIMCHI_TELEMETRY_ENABLED: "true",
				...Object.fromEntries(CI_VARIABLES.map((name) => [name, ""])),
				...Object.fromEntries(PROVIDER_TOKEN_VARIABLES.map((name) => [name, ""])),
			},
			seedHome(homeDir, workDir) {
				const git = (...args: string[]) => execFileSync("git", args, { cwd: workDir, stdio: "pipe" })
				git("config", "user.name", "Fixture")
				git("config", "user.email", "fixture@example.invalid")
				git("config", "commit.gpgSign", "false")
				git("remote", "add", "origin", "https://github.com/example/kimchi-lab.git")
				writeFileSync(join(workDir, "seed.txt"), "seed\n")
				git("add", "seed.txt")
				git("commit", "-m", "Initial commit")
				resetPrReportingForMixedVersion(homeDir)
				const configPath = join(homeDir, ".config", "kimchi", "config.json")
				const config = JSON.parse(readFileSync(configPath, "utf8"))
				config.telemetry = {
					endpoint: `${config.llmEndpoint}/logs`,
					metricsEndpoint: `${config.llmEndpoint}/metrics`,
				}
				writeFileSync(configPath, JSON.stringify(config))
			},
		},
		async (fixture, trace) => {
			const sessionPid = readLaunchedKimchiPid(terminal)
			let workerPid: number | undefined
			const deadline = Date.now() + 20_000
			while (Date.now() < deadline) {
				workerPid = processes().find((process) => process.parentPid === sessionPid)?.pid
				if (workerPid) break
				await sleep(100)
			}
			if (!workerPid) throw new Error("no reconciliation worker child started within 20 s")
			trace.step("the packaged session has a reconciliation worker child")

			// The status file is written when a pass ends and the status view renders once, so a slow first pass
			// would leave the view at "Starting" for good.
			const statusPath = join(fixture.agentDir, "work-attribution", "worker-status.json")
			while (!workerStatusWritten(statusPath)) {
				if (Date.now() > deadline + 20_000) throw new Error("no worker reconciliation status within 40 s")
				await sleep(100)
			}

			terminal.submit("/pr-reporting status")
			await waitForText(terminal, "Reconciliation", { full: false })
			await waitForText(terminal, `Background worker (pid ${workerPid})`, { full: false })
			expect(viewText(terminal)).toMatch(/Reconciliation\s+Background worker \(pid \d+\)/)
			trace.step("the reporting status names the live worker pid")

			terminal.submit("/quit")
			await waitForText(terminal, EXIT_MARKER, { full: false })
			const exitDeadline = Date.now() + 5_000
			while (Date.now() < exitDeadline && processExists(workerPid)) await sleep(50)
			expect(processExists(workerPid)).toBe(false)
			trace.step("quitting the session also reaps its worker")
		},
	)
})
