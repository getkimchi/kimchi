import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	formatReconciliationDuration,
	RECONCILIATION_STALE_MS,
	type ReconciliationStatus,
	readReconciliationStatus,
	reconciliationHealth,
	reconciliationStaleWarning,
	reconciliationStatusPath,
	writeReconciliationStatus,
} from "./reconcile-status.js"

const status = (fields: Partial<ReconciliationStatus> = {}): ReconciliationStatus => ({
	version: 1,
	pid: process.pid,
	mode: "worker",
	worker: { pid: process.pid, build: "a".repeat(40) },
	lastPassAt: 100_000,
	lastPassOutcome: "completed",
	recentCrashes: 0,
	updatedAt: 101_000,
	...fields,
})

let directory: string
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "kimchi-reconcile-status-"))
})

afterEach(() => {
	vi.restoreAllMocks()
	rmSync(directory, { recursive: true, force: true })
})

describe("reconciliation status file", () => {
	it("reads back a written status", () => {
		const expected = status({ mode: "inline", worker: undefined, inlineReason: "source-run" })
		writeReconciliationStatus(directory, expected)
		expect(readReconciliationStatus(directory)).toEqual(expected)
	})

	it("reads back a deferred status with its reason", () => {
		const expected = status({
			mode: "deferred",
			worker: undefined,
			deferredReason: "crashes",
			lastPassOutcome: "canceled",
		})
		writeReconciliationStatus(directory, expected)
		expect(readReconciliationStatus(directory)).toEqual(expected)
	})

	it.each([
		["an inline-only reason", { mode: "deferred", deferredReason: "source-run" }],
		["a deferred reason outside deferred mode", { mode: "worker", deferredReason: "spawn" }],
	])("reads %s as undefined", (_name, fields) => {
		mkdirSync(join(directory, "work-attribution"))
		writeFileSync(reconciliationStatusPath(directory), JSON.stringify({ ...status(), worker: undefined, ...fields }))
		expect(readReconciliationStatus(directory)).toBeUndefined()
	})

	it("reads a missing file as undefined", () => {
		expect(readReconciliationStatus(directory)).toBeUndefined()
	})

	it.each([
		["broken JSON", "{"],
		["another version", JSON.stringify({ ...status(), version: 2 })],
		["a wrong field type", JSON.stringify({ ...status(), recentCrashes: "0" })],
	])("reads %s as undefined", (_name, contents) => {
		mkdirSync(join(directory, "work-attribution"))
		writeFileSync(reconciliationStatusPath(directory), contents)
		expect(readReconciliationStatus(directory)).toBeUndefined()
	})

	it("reads a status whose writer is no longer running as undefined", () => {
		writeReconciliationStatus(directory, status())
		vi.spyOn(process, "kill").mockImplementation(() => {
			throw Object.assign(new Error("no process"), { code: "ESRCH" })
		})
		expect(readReconciliationStatus(directory)).toBeUndefined()
	})

	it("treats EPERM as a running process", () => {
		writeReconciliationStatus(directory, status())
		vi.spyOn(process, "kill").mockImplementation(() => {
			throw Object.assign(new Error("not permitted"), { code: "EPERM" })
		})
		expect(readReconciliationStatus(directory)).toEqual(status())
	})

	it("omits a worker whose process is no longer running", () => {
		writeReconciliationStatus(directory, status())
		vi.spyOn(process, "kill").mockImplementation((pid) => {
			if (pid === process.pid + 1) throw Object.assign(new Error("no process"), { code: "ESRCH" })
			return true
		})
		writeReconciliationStatus(directory, status({ worker: { pid: process.pid + 1, build: "b".repeat(40) } }))
		expect(readReconciliationStatus(directory)).toEqual(status({ worker: undefined }))
	})

	it("does not throw when the status path cannot be written", () => {
		writeFileSync(join(directory, "work-attribution"), "not a directory")
		expect(() => writeReconciliationStatus(directory, status())).not.toThrow()
	})
})

describe("reconciliation health", () => {
	const now = 1_000_000
	it("is never stale without a supervisor", () => {
		expect(reconciliationHealth(undefined, undefined, now)).toEqual({ stale: false })
	})

	it("does not let an old file make a fresh supervisor stale", () => {
		expect(reconciliationHealth(status({ lastPassAt: 0 }), now - 1000, now)).toEqual({ stale: false })
	})

	it("is stale when an old supervisor has no finished pass", () => {
		const startedAt = now - RECONCILIATION_STALE_MS - 1
		expect(reconciliationHealth(undefined, startedAt, now)).toEqual({
			stale: true,
			staleForMs: RECONCILIATION_STALE_MS + 1,
		})
	})

	it("is fresh after a recent completed pass", () => {
		expect(reconciliationHealth(status({ lastPassAt: now - 1000 }), now - RECONCILIATION_STALE_MS * 2, now)).toEqual({
			stale: false,
		})
	})

	it("is not stale exactly at the limit", () => {
		expect(reconciliationHealth(undefined, now - RECONCILIATION_STALE_MS, now)).toEqual({ stale: false })
	})
})

describe("stale warning", () => {
	it("uses seconds below one minute and minutes afterwards", () => {
		expect(formatReconciliationDuration(1000)).toBe("1 second")
		expect(formatReconciliationDuration(59_999)).toBe("59 seconds")
		expect(formatReconciliationDuration(60_000)).toBe("1 minute")
		expect(formatReconciliationDuration(180_000)).toBe("3 minutes")
	})

	it("shares one user-facing sentence", () => {
		expect(reconciliationStaleWarning(180_000)).toBe(
			"Work and PR data may be out of date: no reconciliation pass has completed successfully for 3 minutes.",
		)
	})
})
