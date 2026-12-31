import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { type AcpFixture, startAcpFixture } from "./support/acp-fixture.js"
import { newSession } from "./support/scenarios.js"

const CRASH_SEED = ["privateE2eCrashSeed", "23b815"].join("-")
const CRASH_EXTENSION_PATH = fileURLToPath(new URL("./support/test-crash-extension.js", import.meta.url))
const PENDING_DIRECTORY = ".config/kimchi/harness/pending-reports"

const fixtures: AcpFixture[] = []
const directories: string[] = []

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "kimchi-crash-reporting-e2e-"))
	directories.push(directory)
	return directory
}

function pendingPath(homeDir: string): string {
	return join(homeDir, PENDING_DIRECTORY)
}

function pendingReports(homeDir: string): Array<{ account: string; report: Record<string, unknown> }> {
	const path = pendingPath(homeDir)
	if (!existsSync(path)) return []
	return readdirSync(path).flatMap((file) => {
		const pending = JSON.parse(readFileSync(join(path, file), "utf8")) as {
			reports: Array<{ account: string; report: Record<string, unknown> }>
		}
		return pending.reports
	})
}

function sinkEvents(path: string): Array<Record<string, unknown>> {
	if (!existsSync(path)) return []
	const events: Array<Record<string, unknown>> = []
	for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) {
		const wrapper = JSON.parse(line) as { body: string }
		const envelope = wrapper.body
			.split("\n")
			.filter(Boolean)
			.map((part) => JSON.parse(part) as Record<string, unknown>)
		for (let index = 0; index < envelope.length - 1; index++) {
			if (envelope[index].type === "event") events.push(envelope[index + 1])
		}
	}
	return events
}

async function startCrashFixture(options: {
	artifactName: string
	homeDir: string
	workDir: string
	sinkPath: string
	mode: "throw" | "rejection" | "broken-pipe-rejection"
	policy: "USER_CHOICE" | "FORCE_OFF"
	sender?: "off"
}): Promise<AcpFixture> {
	const current = await startAcpFixture({
		artifactName: options.artifactName,
		responses: [],
		telemetry: true,
		policy: { modes: undefined, usageReporting: options.policy },
		providerId: "kimchi-dev",
		agentDirInHome: ".config/kimchi/harness",
		homeDirOverride: options.homeDir,
		workDirOverride: options.workDir,
		extensionPath: CRASH_EXTENSION_PATH,
		captureStderr: true,
		extraEnv: {
			KIMCHI_TEST_HARNESS: "1",
			KIMCHI_E2E_REPORT_SINK: options.sinkPath,
			KIMCHI_E2E_CRASH_MODE: options.mode,
			...(options.sender === "off" ? { KIMCHI_E2E_REPORT_SENDER: "off" } : {}),
		},
	})
	fixtures.push(current)
	return current
}

afterEach(async () => {
	for (const current of fixtures.splice(0)) await current.stop()
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("ACP integration — crash reporting", () => {
	it.each([
		"throw",
		"rejection",
	] as const)("persists a scrubbed %s crash and sends it on the next allowed start", async (mode) => {
		const homeDir = temporaryDirectory()
		const workDir = temporaryDirectory()
		const sinkPath = join(temporaryDirectory(), "reports.ndjson")
		const current = await startCrashFixture({
			artifactName: `crash-reporting-${mode}`,
			homeDir,
			workDir,
			sinkPath,
			mode,
			policy: "USER_CHOICE",
			sender: "off",
		})
		await newSession(current, workDir)

		expect(await current.waitForExit()).toEqual({ exitCode: 1, signal: null })
		expect(current.readStderr()).toContain(CRASH_SEED)
		expect(sinkEvents(sinkPath)).toHaveLength(0)
		const pending = pendingReports(homeDir)
		expect(pending).toHaveLength(1)
		const reason = mode === "rejection" ? "unhandled_rejection" : "uncaught_exception"
		expect(pending[0].report).toMatchObject({ v: 1, site: "crash", reason, class: "issue" })
		expect(readFileSync(join(pendingPath(homeDir), readdirSync(pendingPath(homeDir))[0]), "utf8")).not.toContain(
			CRASH_SEED,
		)
		const runCountsDir = join(homeDir, ".config", "kimchi", "harness", "report-runs")
		const runCountFiles = readdirSync(runCountsDir)
		expect(runCountFiles).toHaveLength(1)
		expect(JSON.parse(readFileSync(join(runCountsDir, runCountFiles[0]), "utf8"))).toMatchObject({
			outcome: "crashed",
		})

		const next = await startAcpFixture({
			artifactName: `crash-reporting-${mode}-next-start`,
			responses: [],
			telemetry: true,
			policy: { modes: undefined, usageReporting: "USER_CHOICE" },
			providerId: "kimchi-dev",
			agentDirInHome: ".config/kimchi/harness",
			homeDirOverride: homeDir,
			workDirOverride: workDir,
			extraEnv: {
				KIMCHI_TEST_HARNESS: "1",
				KIMCHI_E2E_REPORT_SINK: sinkPath,
				KIMCHI_REMOTE_ENDPOINT: current.fake.baseUrl,
			},
		})
		fixtures.push(next)
		await newSession(next, workDir)
		await expect.poll(() => sinkEvents(sinkPath), { timeout: 10_000 }).toHaveLength(1)
		expect(sinkEvents(sinkPath)[0]).toMatchObject({
			level: "fatal",
			user: { id: "org-e2e" },
			contexts: {
				os: expect.any(Object),
				device: expect.any(Object),
				runtime: expect.any(Object),
				app: expect.any(Object),
				harness: expect.any(Object),
			},
			tags: { scope: "crash", errorCode: reason },
			exception: {
				values: [
					{
						type: `crash: ${reason}`,
						value: "Error",
						mechanism: { type: "generic", handled: false },
					},
				],
			},
		})
		expect(readFileSync(sinkPath, "utf8")).not.toContain(CRASH_SEED)
		expect(pendingReports(homeDir)).toHaveLength(0)
		next.proc.stdin?.end()
		expect(await next.waitForExit()).toEqual({ exitCode: 0, signal: null })
	})

	it.each([
		"throw",
		"rejection",
	] as const)("sends a scrubbed %s crash from the background sender without another start", async (mode) => {
		const homeDir = temporaryDirectory()
		const workDir = temporaryDirectory()
		const sinkPath = join(temporaryDirectory(), "reports.ndjson")
		const current = await startCrashFixture({
			artifactName: `crash-reporting-${mode}-background`,
			homeDir,
			workDir,
			sinkPath,
			mode,
			policy: "USER_CHOICE",
		})
		await newSession(current, workDir)

		expect(await current.waitForExit()).toEqual({ exitCode: 1, signal: null })
		expect(current.readStderr()).toContain(CRASH_SEED)
		await expect.poll(() => sinkEvents(sinkPath), { timeout: 20_000 }).toHaveLength(1)
		const reason = mode === "rejection" ? "unhandled_rejection" : "uncaught_exception"
		expect(sinkEvents(sinkPath)[0]).toMatchObject({
			level: "fatal",
			user: { id: "org-e2e" },
			contexts: {
				os: expect.any(Object),
				device: expect.any(Object),
				runtime: expect.any(Object),
				app: expect.any(Object),
				harness: expect.any(Object),
			},
			tags: { scope: "crash", errorCode: reason },
			exception: {
				values: [
					{
						type: `crash: ${reason}`,
						value: "Error",
						mechanism: { type: "generic", handled: false },
					},
				],
			},
		})
		expect(readFileSync(sinkPath, "utf8")).not.toContain(CRASH_SEED)
		await expect.poll(() => pendingReports(homeDir), { timeout: 10_000 }).toHaveLength(0)
		const runCountsDir = join(homeDir, ".config", "kimchi", "harness", "report-runs")
		const runCountFiles = readdirSync(runCountsDir)
		expect(runCountFiles).toHaveLength(1)
		expect(JSON.parse(readFileSync(join(runCountsDir, runCountFiles[0]), "utf8"))).toMatchObject({
			outcome: "crashed",
		})
	})

	it("persists a rejected broken-pipe crash in ACP", async () => {
		const homeDir = temporaryDirectory()
		const workDir = temporaryDirectory()
		const current = await startCrashFixture({
			artifactName: "crash-reporting-broken-pipe-rejection",
			homeDir,
			workDir,
			sinkPath: join(temporaryDirectory(), "reports.ndjson"),
			mode: "broken-pipe-rejection",
			policy: "USER_CHOICE",
			sender: "off",
		})
		await newSession(current, workDir)

		expect(await current.waitForExit()).toEqual({ exitCode: 1, signal: null })
		const pending = pendingReports(homeDir)
		expect(pending).toHaveLength(1)
		expect(pending[0].report).toMatchObject({ site: "crash", reason: "unhandled_rejection" })
		const runCountsDir = join(homeDir, ".config", "kimchi", "harness", "report-runs")
		const runCountFiles = readdirSync(runCountsDir)
		expect(runCountFiles).toHaveLength(1)
		expect(JSON.parse(readFileSync(join(runCountsDir, runCountFiles[0]), "utf8"))).toMatchObject({
			outcome: "crashed",
		})
	})

	it("sends a crash made while signed out from a signed-in start, without an organization", async () => {
		const homeDir = temporaryDirectory()
		const workDir = temporaryDirectory()
		const sinkPath = join(temporaryDirectory(), "reports.ndjson")
		const current = await startCrashFixture({
			artifactName: "crash-reporting-signed-out",
			homeDir,
			workDir,
			sinkPath,
			mode: "throw",
			policy: "USER_CHOICE",
			sender: "off",
		})
		await newSession(current, workDir)
		expect(await current.waitForExit()).toEqual({ exitCode: 1, signal: null })
		expect(current.readStderr()).toContain(CRASH_SEED)

		const waitingFiles = readdirSync(pendingPath(homeDir))
		expect(waitingFiles).toHaveLength(1)
		const waitingPath = join(pendingPath(homeDir), waitingFiles[0])
		const waiting = JSON.parse(readFileSync(waitingPath, "utf8")) as {
			reports: Array<{ account: string }>
		}
		waiting.reports[0].account = ""
		writeFileSync(waitingPath, `${JSON.stringify(waiting, null, 2)}\n`)

		const next = await startAcpFixture({
			artifactName: "crash-reporting-signed-out-next-start",
			responses: [],
			telemetry: true,
			policy: { modes: undefined, usageReporting: "USER_CHOICE" },
			providerId: "kimchi-dev",
			agentDirInHome: ".config/kimchi/harness",
			homeDirOverride: homeDir,
			workDirOverride: workDir,
			extraEnv: {
				KIMCHI_TEST_HARNESS: "1",
				KIMCHI_E2E_REPORT_SINK: sinkPath,
				KIMCHI_REMOTE_ENDPOINT: current.fake.baseUrl,
			},
		})
		fixtures.push(next)
		await newSession(next, workDir)
		await expect.poll(() => sinkEvents(sinkPath), { timeout: 10_000 }).toHaveLength(1)
		const event = sinkEvents(sinkPath)[0]
		expect(event).toMatchObject({ tags: { scope: "crash" } })
		expect(event).not.toHaveProperty("user")
		expect(event.tags).not.toHaveProperty("organizationId")
		await expect.poll(() => pendingReports(homeDir), { timeout: 10_000 }).toHaveLength(0)
		next.proc.stdin?.end()
		expect(await next.waitForExit()).toEqual({ exitCode: 0, signal: null })
	})

	it.each(["throw", "rejection"] as const)("persists no %s crash when policy forces reporting off", async (mode) => {
		const homeDir = temporaryDirectory()
		const workDir = temporaryDirectory()
		const current = await startCrashFixture({
			artifactName: `crash-reporting-force-off-${mode}`,
			homeDir,
			workDir,
			sinkPath: join(temporaryDirectory(), "reports.ndjson"),
			mode,
			policy: "FORCE_OFF",
		})
		await newSession(current, workDir)

		expect(await current.waitForExit()).toEqual({ exitCode: 1, signal: null })
		expect(pendingReports(homeDir)).toHaveLength(0)
	})
})
