import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import {
	ATTEMPTING_WORKER,
	BINARY_PATH,
	type Outcome,
	PACKAGE_DIR,
	processes,
	runScenario,
	stopReconciliationFixtures,
} from "./support/reconcile-worker.js"
import { prompt, waitFor } from "./support/scenarios.js"

let referenceOutcome: Outcome | undefined

async function reference(): Promise<Outcome> {
	if (!referenceOutcome) {
		const inline = await runScenario({ label: "reference-inline", inline: true })
		referenceOutcome = inline.outcome
	}
	return referenceOutcome
}

afterEach(async () => {
	await stopReconciliationFixtures()
	vi.unstubAllEnvs()
})

it("runs the reconciliation pass in a worker process", async () => {
	const run = await runScenario({ label: "worker" })
	expect(run.workerSamples.some((count) => count > 0)).toBe(true)
	expect(run.workerChildrenAtEnd).toBeGreaterThanOrEqual(1)
	expect(run.status).toMatchObject({
		version: 1,
		pid: run.pid,
		mode: "worker",
		lastPassOutcome: "completed",
	})
	expect(run.status.inlineReason).toBeUndefined()
	expect(run.status.worker).toBeDefined()
	const worker = run.status.worker
	if (!worker) throw new Error("worker status has no worker details")
	expect(run.workerChildPids).toContain(worker.pid)
	expect(worker.build).toMatch(/^[0-9a-f]{40}$/)
	expect(worker.build).toBe(readFileSync(join(PACKAGE_DIR, "bridge", "lib", "worker.build"), "utf8").trim())
	expect(run.status.lastPassAt).toEqual(expect.any(Number))
	expect(run.status.lastPassAt).toBeGreaterThanOrEqual(Date.now() - 60_000)
	expect(run.status.lastPassAt).toBeLessThanOrEqual(Date.now())
	expect(run.workerCommands.length).toBeGreaterThan(0)
	for (const command of run.workerCommands) {
		expect(command.endsWith(` --no-env-file ${run.workerPath}`)).toBe(true)
		expect(command).toContain(`${BINARY_PATH} --no-env-file ${run.workerPath}`)
	}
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
	expect(inline.status).toMatchObject({ mode: "inline", inlineReason: "seam" })
	expect(inline.status.worker).toBeUndefined()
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
		expect(run.status).toMatchObject({ mode: "inline", inlineReason: "build-mismatch" })
		expect(run.status.worker).toBeUndefined()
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
		// The replacement exits before writing its readiness message, so the launch fails at handshake.
		expect(run.status).toMatchObject({ mode: "inline", inlineReason: "handshake" })
		expect(run.status.worker).toBeUndefined()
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

it("shows the worker in the reporting status", async () => {
	await runScenario({
		label: "reporting-status",
		afterOutcome: async ({ fixture, sessionId, status }) => {
			expect((await prompt(fixture, sessionId, "/pr-reporting status")).stopReason).toBe("end_turn")
			const printed = await waitFor(
				() => JSON.stringify(fixture.client.extNotifications),
				(text) => text.includes("Reconciliation"),
			)
			expect(printed).toContain("Reconciliation")
			expect(status.worker).toBeDefined()
			expect(printed).toContain(`Background worker (pid ${status.worker?.pid})`)
		},
	})
})
