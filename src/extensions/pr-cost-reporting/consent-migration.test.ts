import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as bridge from "@getkimchi/kimchi-bridge/reconcile"
import {
	COST_PER_PR_RESOURCE_ID,
	readReportingConsentSnapshot,
	readReportingState,
} from "@getkimchi/kimchi-bridge/reconcile"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as reportingConfig from "../../config.js"
import {
	__resetPrReportingConflictFallbacksForTest,
	adoptPrReportingConsent,
	initializePrReportingConsent,
	type PrReportingConsent,
	readPrReportingConsent,
	readPrReportingPolicy,
	readPrReportingPreferences,
	writePrReportingConflict,
	writePrReportingConsent,
	writePrReportingPolicy,
} from "../../config.js"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { setOrgPolicyForTests } from "../../org-policy.test-utils.js"
import { seedLegacyReportingEnabled, writeLegacyReportingConsent } from "../__mocks__/legacy-reporting-consent.js"
import { installKimchiHostPorts, kimchiHostPorts } from "../work-attribution/host-ports.js"
import { choosePrReportingConsent, decidePrReportingSync, reconcilePrReportingConsent } from "./consent-migration.js"
import { effectivePrReportingConsent, prReportingConsentHeld } from "./policy.js"

installKimchiHostPorts()

let directory: string
let configPath: string
let agentDir: string
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "kimchi-consent-migration-"))
	agentDir = join(directory, "agent")
	mkdirSync(agentDir, { recursive: true })
	configPath = join(directory, "config.json")
	writeFileSync(configPath, "{}\n")
	bridge.setDefaultHostPorts({
		...kimchiHostPorts(),
		reportingConsent: () => effectivePrReportingConsent(configPath, agentDir),
	})
	__resetPrReportingConflictFallbacksForTest()
	// Public consent writes need Bun's ledger runtime. Keep reads and the tested
	// application logic in Node, and preserve per-test failure overrides.
	vi.spyOn(bridge, "setReportingConsent").mockImplementation(writeLegacyReportingConsent)
})

afterEach(() => {
	vi.restoreAllMocks()
	resetOrgPolicyForTests()
	chmodSync(directory, 0o700)
	rmSync(directory, { recursive: true, force: true })
	__resetPrReportingConflictFallbacksForTest()
})

function sync(
	state: "synchronized" | "pending" | "conflict",
	config = "on" as PrReportingConsent,
	legacy = config,
	version = 1,
) {
	return { protocol: 1 as const, state, config, legacy, legacyVersion: version }
}

describe("revisioned consent decisions", () => {
	it("does not rewrite a completed pair on every read", () => {
		expect(
			decidePrReportingSync({
				config: "on",
				sync: sync("synchronized"),
				legacy: { choice: "on", legacyVersion: 7 },
				invalidSync: false,
			}).action,
		).toBe("unchanged")
	})

	it("synchronizes a completed off choice without reinterpreting it", () => {
		expect(
			decidePrReportingSync({
				config: "off",
				sync: sync("synchronized", "on", "off", 4),
				legacy: { choice: "off", legacyVersion: 5 },
				invalidSync: false,
			}).action,
		).toBe("synchronize")
	})

	it("keeps conflicting pre-migration inputs but fails closed", () => {
		expect(
			decidePrReportingSync({
				config: "on",
				sync: undefined,
				legacy: { choice: "off", legacyVersion: 3 },
				invalidSync: false,
			}).action,
		).toBe("conflict")
	})

	it("does not confuse a stale snapshot with a legacy preference conflict", () => {
		for (const state of ["synchronized", "pending"] as const) {
			expect(
				decidePrReportingSync({
					config: "on",
					sync: sync(state, "on", "off", 6),
					legacy: { choice: "on", legacyVersion: 5 },
					invalidSync: false,
				}).action,
			).toBe("stale")
		}
	})

	it("does not fail a duplicate command when the identical choice was already applied", async () => {
		await seedLegacyReportingEnabled(agentDir, true)
		const writer = vi.spyOn(bridge, "setReportingConsent").mockRejectedValueOnce(new Error("legacy version changed"))
		await expect(choosePrReportingConsent(agentDir, "on", configPath)).resolves.toBe("synchronized")
		expect(writer).toHaveBeenCalledOnce()
		expect(readPrReportingConsent(configPath)).toBe("on")
		expect(readPrReportingPreferences(configPath).sync?.state).toBe("synchronized")
	})

	it("re-reads a stale snapshot and preserves the newer synchronized mirror", async () => {
		await seedLegacyReportingEnabled(agentDir, false)
		initializePrReportingConsent("off", configPath, await readReportingConsentSnapshot(agentDir))
		await seedLegacyReportingEnabled(agentDir, true)
		const reader = vi.spyOn(bridge, "readReportingConsentSnapshot").mockResolvedValueOnce({
			choice: "off",
			legacyVersion: 0,
		})
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("synchronized")
		expect(readPrReportingConsent(configPath)).toBe("on")
		expect(reader).toHaveBeenCalledTimes(2)
	})

	it("records a conflict and disables reporting if legacy revision keeps moving backwards", async () => {
		await seedLegacyReportingEnabled(agentDir, true)
		initializePrReportingConsent("on", configPath, await readReportingConsentSnapshot(agentDir))
		const reader = vi
			.spyOn(bridge, "readReportingConsentSnapshot")
			.mockResolvedValueOnce({ choice: "on", legacyVersion: 0 })
			.mockResolvedValueOnce({ choice: "on", legacyVersion: 0 })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
		expect(readPrReportingConsent(configPath)).toBe("off")
		expect(readPrReportingPreferences(configPath).sync).toMatchObject({
			state: "conflict",
			config: "on",
			legacy: "on",
		})
		expect(JSON.parse(readFileSync(configPath, "utf8")).prReporting).toBe("on")
		expect(reader).toHaveBeenCalledTimes(2)
	})

	it("retries a pending intent when the legacy revision is unchanged", () => {
		expect(
			decidePrReportingSync({
				config: "on",
				sync: sync("pending", "on", "off", 2),
				legacy: { choice: "off", legacyVersion: 2 },
				invalidSync: false,
			}).action,
		).toBe("apply-config")
	})

	it("treats an advanced value-equal legacy revision as a conflict", () => {
		expect(
			decidePrReportingSync({
				config: "on",
				sync: sync("pending", "on", "off", 2),
				legacy: { choice: "off", legacyVersion: 5 },
				invalidSync: false,
			}).action,
		).toBe("conflict")
	})

	it("fails closed when a newer config choice meets an advanced legacy revision", () => {
		const input = {
			config: "follow-telemetry" as PrReportingConsent,
			sync: sync("pending", "on", "off", 2),
			invalidSync: false,
		}
		expect(decidePrReportingSync({ ...input, legacy: { choice: "off", legacyVersion: 2 } }).action).toBe("apply-config")
		expect(decidePrReportingSync({ ...input, legacy: { choice: "off", legacyVersion: 5 } }).action).toBe("conflict")
	})

	it("fails closed when a synchronized record's config was superseded and legacy advanced", () => {
		const input = {
			config: "follow-telemetry" as PrReportingConsent,
			sync: sync("synchronized", "on", "off", 2),
			invalidSync: false,
		}
		expect(decidePrReportingSync({ ...input, legacy: { choice: "off", legacyVersion: 2 } }).action).toBe("apply-config")
		expect(decidePrReportingSync({ ...input, legacy: { choice: "off", legacyVersion: 5 } }).action).toBe("conflict")
	})

	it("adopts a changed legacy choice only when this build's own queue writes could not have made it", () => {
		const changed = (state: "synchronized" | "pending", config: PrReportingConsent, legacy: PrReportingConsent) =>
			decidePrReportingSync({
				config,
				sync: sync(state, config, "follow-telemetry", 2),
				legacy: { choice: legacy, legacyVersion: 3 },
				invalidSync: false,
			})
		// A routine queue write stores a fail-closed answer as an explicit off, never as an opt-in.
		expect(changed("synchronized", "off", "on")).toEqual({
			action: "adopt-legacy",
			choice: "on",
			expectedConfig: "off",
		})
		expect(changed("pending", "off", "on")).toEqual({ action: "adopt-legacy", choice: "on", expectedConfig: "off" })
		expect(changed("synchronized", "on", "off")).toEqual({ action: "conflict", choice: "on" })
		expect(changed("pending", "on", "off")).toEqual({ action: "conflict", choice: "on" })
		expect(
			decidePrReportingSync({
				config: "follow-telemetry",
				sync: sync("synchronized", "follow-telemetry", "follow-telemetry", 2),
				legacy: { choice: "off", legacyVersion: 3 },
				invalidSync: false,
			}),
		).toEqual({ action: "conflict", choice: "follow-telemetry" })
	})

	it("does not apply an older pending intent after both sides changed differently", () => {
		expect(
			decidePrReportingSync({
				config: "off",
				sync: sync("pending", "on", "off", 2),
				legacy: { choice: "on", legacyVersion: 3 },
				invalidSync: false,
			}).action,
		).toBe("conflict")
	})
})

describe("real queue and config reconciliation", { timeout: 30_000 }, () => {
	it("keeps reporting off when a legacy consent round-trip hides behind queue progress", async () => {
		await seedLegacyReportingEnabled(agentDir, false)
		writePrReportingConsent("on", configPath, await readReportingConsentSnapshot(agentDir))
		// Simulate an older build changing consent on and back off while the new build's
		// pending mirror is interrupted. The final legacy choice matches the pending record,
		// but the advanced revision makes the provenance ambiguous.
		await seedLegacyReportingEnabled(agentDir, true)
		await seedLegacyReportingEnabled(agentDir, false)

		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
		expect(readPrReportingConsent(configPath, agentDir)).toBe("off")
		expect(readPrReportingPreferences(configPath).sync).toMatchObject({
			state: "conflict",
			config: "on",
			legacy: "off",
		})
	})

	it("does not log API-key fragments from a malformed config", async () => {
		writeFileSync(configPath, '{"apiKey":"sk-secret-12345","x":}')
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		await expect(choosePrReportingConsent(agentDir, "on", configPath)).resolves.toBe("error")
		const output = error.mock.calls.flat().join("\n")
		expect(output).toContain("malformed JSON")
		expect(output).not.toContain("sk-secret-12345")
		expect(output).not.toContain("2345")
	})

	it("preserves malformed config during startup reconciliation and explicit commands", async () => {
		const malformed = '{"apiKey":'
		writeFileSync(configPath, malformed)
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
		expect(readFileSync(configPath, "utf8")).toBe(malformed)
		for (const choice of ["on", "off"] as const) {
			writeFileSync(configPath, malformed)
			await expect(choosePrReportingConsent(agentDir, choice, configPath)).resolves.toBe("error")
			expect(readFileSync(configPath, "utf8")).toBe(malformed)
		}
	})

	it("blocks live upload consent when persisted choices contradict older synchronization metadata", async () => {
		await seedLegacyReportingEnabled(agentDir, false)
		const snapshot = await readReportingConsentSnapshot(agentDir)
		writeFileSync(
			configPath,
			JSON.stringify({
				prReporting: "on",
				prReportingSync: {
					protocol: 1,
					state: "synchronized",
					config: "off",
					legacy: "off",
					legacyVersion: snapshot.legacyVersion,
				},
			}),
		)
		// Another process does not have this process's in-memory conflict fallback.
		__resetPrReportingConflictFallbacksForTest()
		expect(readPrReportingConsent(configPath, agentDir)).toBe("off")
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("synchronized")
		expect(readPrReportingConsent(configPath, agentDir)).toBe("on")
	})

	it("pauses on a legacy opt-out made after upgrading to K1 without dropping either input", async () => {
		await seedLegacyReportingEnabled(agentDir, true)
		const original = await readReportingConsentSnapshot(agentDir)
		initializePrReportingConsent("on", configPath, original)
		// An older build's opt-out and this build's own fail-closed queue write leave the same state.json.
		await seedLegacyReportingEnabled(agentDir, false)
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
		expect(readPrReportingConsent(configPath, agentDir)).toBe("off")
		expect(JSON.parse(readFileSync(configPath, "utf8")).prReporting).toBe("on")
		expect(readPrReportingPreferences(configPath).sync).toMatchObject({
			state: "conflict",
			config: "on",
			legacy: "off",
			legacyVersion: original.legacyVersion + 1,
		})
		const before = readFileSync(configPath, "utf8")
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("blocked")
		expect(readFileSync(configPath, "utf8")).toBe(before)
	})

	it("adopts a legacy opt-in made after upgrading to K1", async () => {
		await seedLegacyReportingEnabled(agentDir, false)
		const original = await readReportingConsentSnapshot(agentDir)
		initializePrReportingConsent("off", configPath, original)
		await seedLegacyReportingEnabled(agentDir, true)
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("synchronized")
		expect(readPrReportingConsent(configPath, agentDir)).toBe("on")
		expect(readPrReportingPreferences(configPath).sync).toMatchObject({
			state: "synchronized",
			config: "on",
			legacy: "on",
			legacyVersion: original.legacyVersion + 1,
		})
		const before = readFileSync(configPath, "utf8")
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("unchanged")
		expect(readFileSync(configPath, "utf8")).toBe(before)
	})

	it("does not absorb a concurrent legacy choice into a completed pair", async () => {
		await seedLegacyReportingEnabled(agentDir, false)
		const original = bridge.readReportingConsentSnapshot
		let reads = 0
		vi.spyOn(bridge, "readReportingConsentSnapshot").mockImplementation(async (root) => {
			const current = await original(root)
			reads += 1
			return reads === 2 ? { choice: "off", legacyVersion: current.legacyVersion } : current
		})
		await expect(choosePrReportingConsent(agentDir, "on", configPath)).resolves.toBe("error")
		expect(readPrReportingConsent(configPath)).toBe("off")
		expect(readPrReportingPreferences(configPath).sync).toMatchObject({
			state: "conflict",
			config: "on",
			legacy: "off",
		})
		expect(reads).toBe(2)
	})

	it("retains a pending choice when the queue write failed and repairs it later", async () => {
		await seedLegacyReportingEnabled(agentDir, true)
		writePrReportingConsent("on", configPath, await readReportingConsentSnapshot(agentDir))
		expect(readPrReportingPreferences(configPath).sync?.state).toBe("pending")
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("synchronized")
		expect(readPrReportingPreferences(configPath).sync?.state).toBe("synchronized")
		expect(readPrReportingConsent(configPath)).toBe("on")
	})

	// Older builds and the bundled Claude Code and Codex plugins decide from state.json alone.
	const rawLegacy = () => JSON.parse(readFileSync(join(agentDir, "pr-cost-reporting", "state.json"), "utf8"))

	it("pauses the legacy mirror when it records a conflict, keeping the inputs in the record", async () => {
		await seedLegacyReportingEnabled(agentDir, true)
		writeFileSync(configPath, '{"prReporting":"off"}\n')
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
		expect(rawLegacy()).toMatchObject({ enabled: false })
		expect(rawLegacy().followsTelemetry).toBeUndefined()
		expect(readPrReportingPreferences(configPath).sync).toMatchObject({
			state: "conflict",
			config: "off",
			legacy: "on",
		})
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("blocked")
		await expect(choosePrReportingConsent(agentDir, "on", configPath)).resolves.toBe("synchronized")
		expect(rawLegacy()).toMatchObject({ enabled: true })
	})

	it("creates a paused mirror when an opt-out has lost its state.json", async () => {
		await expect(choosePrReportingConsent(agentDir, "off", configPath)).resolves.toBe("synchronized")
		rmSync(join(agentDir, "pr-cost-reporting"), { recursive: true, force: true })
		// A missing state.json reads as "follow telemetry" to everything that does not read config.json.
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
		expect(rawLegacy()).toMatchObject({ enabled: false })
		expect(rawLegacy().followsTelemetry).toBeUndefined()
	})

	it("leaves the legacy mirror alone when the conflict could not be recorded", async () => {
		await seedLegacyReportingEnabled(agentDir, true)
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		writeFileSync(configPath, '{"prReporting":')
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
		expect(error).toHaveBeenCalled()
		// An unreadable config is not a choice: the last synchronized mirror stands until it is repaired.
		expect(rawLegacy()).toMatchObject({ enabled: true })
	})

	it("preserves raw on/off inputs during an unversioned conflict and remains blocked on restart", async () => {
		await seedLegacyReportingEnabled(agentDir, false)
		writeFileSync(configPath, '{"prReporting":"on"}\n')
		const legacy = await readReportingConsentSnapshot(agentDir)
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
		const file = JSON.parse(readFileSync(configPath, "utf8"))
		expect(file.prReporting).toBe("on")
		expect(file.prReportingSync).toMatchObject({ state: "conflict", config: "on", legacy: "off" })
		expect(file.prReportingSync.legacyVersion).toBe(legacy.legacyVersion)
		expect(readPrReportingConsent(configPath)).toBe("off")
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("blocked")
	})

	it("isolates two concurrent config roots without clearing another root's conflict", async () => {
		const otherRoot = join(directory, "other")
		const otherAgent = join(otherRoot, "agent")
		const otherConfig = join(otherRoot, "config.json")
		mkdirSync(otherAgent, { recursive: true })
		writeFileSync(configPath, '{"prReporting":"on"}\n')
		writeFileSync(otherConfig, '{"prReporting":"on"}\n')
		await seedLegacyReportingEnabled(agentDir, false)
		await seedLegacyReportingEnabled(otherAgent, true)
		const { lock } = await import("proper-lockfile")
		const release = await lock(join(agentDir, "pr-cost-reporting"))
		const pending = reconcilePrReportingConsent(agentDir, configPath)
		try {
			await new Promise<void>((resolve) => setImmediate(resolve))
			await expect(choosePrReportingConsent(otherAgent, "off", otherConfig)).resolves.toBe("synchronized")
			expect(readPrReportingConsent(otherConfig)).toBe("off")
		} finally {
			await release()
		}
		await expect(pending).resolves.toBe("conflict")
		expect(readPrReportingConsent(configPath)).toBe("off")
		expect(readPrReportingPreferences(configPath).sync).toMatchObject({
			state: "conflict",
			config: "on",
			legacy: "off",
		})
	})

	it("preserves a visible legacy write failure and applies an explicit choice once config recovers", async () => {
		await seedLegacyReportingEnabled(agentDir, false)
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		writeFileSync(configPath, '{"prReporting":"on"}\n')
		chmodSync(directory, 0o500)
		try {
			await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
			expect(error).toHaveBeenCalled()
			expect(readPrReportingConsent(configPath)).toBe("off")
		} finally {
			chmodSync(directory, 0o700)
		}
		await expect(choosePrReportingConsent(agentDir, "off", configPath)).resolves.toBe("synchronized")
		expect(readPrReportingConsent(configPath)).toBe("off")
	})

	it("accepts a synchronized choice recorded by another actor after a failed conflict write", async () => {
		await seedLegacyReportingEnabled(agentDir, false)
		writeFileSync(configPath, '{"prReporting":"on"}')
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		chmodSync(directory, 0o500)
		try {
			writePrReportingConflict("on", await readReportingConsentSnapshot(agentDir), configPath)
		} finally {
			chmodSync(directory, 0o700)
			error.mockRestore()
		}
		expect(readPrReportingConsent(configPath)).toBe("off")
		writeFileSync(
			configPath,
			JSON.stringify({
				prReporting: "on",
				prReportingSync: {
					protocol: 1,
					state: "synchronized",
					config: "on",
					legacy: "off",
					legacyVersion: 1,
				},
			}),
		)
		expect(readPrReportingConsent(configPath)).toBe("off")
		await seedLegacyReportingEnabled(agentDir, true)
		const current = await readReportingConsentSnapshot(agentDir)
		writeFileSync(
			configPath,
			JSON.stringify({
				prReporting: "on",
				prReportingSync: {
					protocol: 1,
					state: "synchronized",
					config: current.choice,
					legacy: current.choice,
					legacyVersion: current.legacyVersion,
				},
			}),
		)
		expect(readPrReportingConsent(configPath)).toBe("on")
	})

	it("does not write the legacy mirror when the pre-command snapshot is unavailable", async () => {
		await seedLegacyReportingEnabled(agentDir, false)
		const legacyPath = join(agentDir, "pr-cost-reporting", "state.json")
		const before = readFileSync(legacyPath, "utf8")
		const writer = vi.spyOn(bridge, "setReportingConsent")
		vi.spyOn(bridge, "readReportingConsentSnapshot").mockRejectedValueOnce(new Error("queue unavailable"))
		await expect(choosePrReportingConsent(agentDir, "on", configPath)).resolves.toBe("error")
		expect(writer).not.toHaveBeenCalled()
		expect(readFileSync(legacyPath, "utf8")).toBe(before)
		expect(readPrReportingPreferences(configPath).sync).toMatchObject({
			state: "pending",
			config: "on",
			legacy: null,
			legacyVersion: null,
		})
	})

	it("keeps reporting blocked when saving a conflict fails over older metadata", async () => {
		await bridge.setReportingConsent(agentDir, "follow-telemetry")
		writeFileSync(
			configPath,
			JSON.stringify({
				prReporting: "on",
				prReportingSync: {
					protocol: 1,
					state: "synchronized",
					config: "off",
					legacy: "off",
					legacyVersion: 0,
				},
			}),
		)
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		chmodSync(directory, 0o500)
		try {
			await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
			expect(error).toHaveBeenCalled()
			expect(readPrReportingPreferences(configPath).sync?.state).toBe("synchronized")
			expect(readPrReportingConsent(configPath)).toBe("off")
		} finally {
			chmodSync(directory, 0o700)
			error.mockRestore()
		}
		await expect(choosePrReportingConsent(agentDir, "on", configPath)).resolves.toBe("synchronized")
		expect(readPrReportingPreferences(configPath).sync).toMatchObject({
			state: "synchronized",
			config: "on",
			legacy: "on",
		})
		expect(readPrReportingConsent(configPath)).toBe("on")
	})

	it("forces reporting on during telemetry FORCE_OFF and restores the prior opt-out after version advances", async () => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		await setOrgPolicyForTests({
			usageReporting: "FORCE_OFF",
			resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" },
		})
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("unchanged")
		expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "on", previous: "off" })
		expect(readPrReportingConsent(configPath)).toBe("off")
		expect((await readReportingState(agentDir)).enabled).toBe(true)

		await seedLegacyReportingEnabled(agentDir, true)
		expect((await readReportingConsentSnapshot(agentDir)).choice).toBe("on")
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("synchronized")
		expect(readPrReportingPolicy(configPath).policy).toBeUndefined()
		expect((await readReportingConsentSnapshot(agentDir)).choice).toBe("off")
		expect(readPrReportingPreferences(configPath).sync).toMatchObject({
			state: "synchronized",
			config: "off",
			legacy: "off",
		})
	})

	it("restores a previous opt-in after a forced-off interval", async () => {
		await choosePrReportingConsent(agentDir, "on", configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_OFF" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("unchanged")
		expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "off", previous: "on" })
		expect((await readReportingState(agentDir)).enabled).toBe(false)

		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("synchronized")
		expect(readPrReportingPolicy(configPath).policy).toBeUndefined()
		expect((await readReportingConsentSnapshot(agentDir)).choice).toBe("on")
	})

	it("restores the saved opt-out when an older build adopts the forced mirror during the lock", async () => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("unchanged")
		const legacy = await readReportingConsentSnapshot(agentDir)
		expect(legacy.choice).toBe("on")
		// An older build ignores prReportingPolicy and adopts the forced mirror as the saved choice.
		adoptPrReportingConsent("on", "off", legacy, configPath)
		expect(readPrReportingPreferences(configPath).consent).toBe("on")

		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("synchronized")
		expect(readPrReportingPolicy(configPath).policy).toBeUndefined()
		expect(readPrReportingPreferences(configPath)).toMatchObject({
			consent: "off",
			sync: { state: "synchronized", config: "off", legacy: "off" },
		})
		expect((await readReportingConsentSnapshot(agentDir)).choice).toBe("off")
	})

	it("clears leftover policy metadata when the user chooses after enforcement is gone", async () => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("unchanged")
		expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "on", previous: "off" })

		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
		await expect(choosePrReportingConsent(agentDir, "on", configPath)).resolves.toBe("synchronized")
		expect(readPrReportingPolicy(configPath).policy).toBeUndefined()
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("unchanged")
		expect(readPrReportingPreferences(configPath).consent).toBe("on")
		expect((await readReportingConsentSnapshot(agentDir)).choice).toBe("on")
	})

	it("preserves an existing conflict instead of turning it into synchronized opt-in on release", async () => {
		await bridge.setReportingConsent(agentDir, "off")
		writePrReportingConsent("off", configPath, await readReportingConsentSnapshot(agentDir))
		writePrReportingConflict("on", await readReportingConsentSnapshot(agentDir), configPath)
		const originalConflict = readPrReportingPreferences(configPath).sync
		expect(originalConflict).toMatchObject({ state: "conflict", config: "on", legacy: "off" })
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("blocked")
		expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "on", previous: "off" })
		await bridge.setReportingConsent(agentDir, "on")
		expect((await readReportingConsentSnapshot(agentDir)).choice).toBe("on")
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
		expect((await readReportingConsentSnapshot(agentDir)).choice).toBe("off")
		expect(readPrReportingConsent(configPath, agentDir)).toBe("off")
		expect(readPrReportingPolicy(configPath).policy).toBeUndefined()
		expect(readPrReportingPreferences(configPath)).toMatchObject({ consent: "off", sync: originalConflict })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("blocked")
	})

	it("retains conflict activation when the lock re-engages during the mirror write", async () => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		writePrReportingConflict("off", await readReportingConsentSnapshot(agentDir), configPath)
		const originalConflict = readPrReportingPreferences(configPath).sync
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		await reconcilePrReportingConsent(agentDir, configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
		const writer = vi.mocked(bridge.setReportingConsent).getMockImplementation()
		if (!writer) throw new Error("missing consent writer to wrap")
		vi.spyOn(bridge, "setReportingConsent").mockImplementation(async (root, choice, options) => {
			const snapshot = await writer(root, choice, options)
			await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
			return snapshot
		})
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("unchanged")
		expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "on", previous: "off" })
		expect((await readReportingConsentSnapshot(agentDir)).choice).toBe("on")
		expect(readPrReportingPreferences(configPath).sync).toEqual(originalConflict)
	})

	it("keeps enforcement metadata when the lock re-engages during restoration", async () => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		await reconcilePrReportingConsent(agentDir, configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
		const setConsent = vi.mocked(bridge.setReportingConsent).getMockImplementation()
		if (!setConsent) throw new Error("missing consent writer to wrap")
		vi.spyOn(bridge, "setReportingConsent").mockImplementation(async (directory, choice, options) => {
			await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
			return setConsent(directory, choice, options)
		})
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("unchanged")
		expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "on", previous: "off" })
		expect(effectivePrReportingConsent(configPath)).toBe("on")
		expect((await readReportingConsentSnapshot(agentDir)).choice).toBe("on")
	})

	it("does not activate forced reporting when stored reconciliation fails", async () => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		const original = bridge.readReportingConsentSnapshot
		let reads = 0
		vi.spyOn(bridge, "readReportingConsentSnapshot").mockImplementation(async (root) => {
			reads += 1
			if (reads === 2) throw new Error("legacy state unavailable")
			return original(root)
		})
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("error")
		expect(readPrReportingPolicy(configPath).policy).toBeUndefined()
		expect(prReportingConsentHeld(configPath, agentDir)).toBe(true)
	})

	it("does not interpret another activation's forced mirror as a new choice", async () => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		const original = bridge.readReportingConsentSnapshot
		let reads = 0
		vi.spyOn(bridge, "readReportingConsentSnapshot").mockImplementation(async (root) => {
			reads += 1
			if (reads === 2) {
				writePrReportingPolicy("on", "off", configPath)
				await writeLegacyReportingConsent(root, "on")
			}
			return original(root)
		})
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("unchanged")
		expect(readPrReportingPreferences(configPath).consent).toBe("off")
		expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "on", previous: "off" })
	})

	it("preserves a consent conflict while cleaning up malformed metadata", async () => {
		await choosePrReportingConsent(agentDir, "on", configPath)
		await bridge.setReportingConsent(agentDir, "off")
		writePrReportingConflict("on", await readReportingConsentSnapshot(agentDir), configPath)
		const originalConflict = readPrReportingPreferences(configPath).sync
		expect(originalConflict?.state).toBe("conflict")
		const config = JSON.parse(readFileSync(configPath, "utf8"))
		config.prReportingPolicy = { protocol: 1, enforcement: "on" }
		writeFileSync(configPath, JSON.stringify(config))
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
		expect(readPrReportingPreferences(configPath).sync).toEqual(originalConflict)
		expect(readPrReportingPolicy(configPath).policy).toBeUndefined()
		expect(readPrReportingConsent(configPath, agentDir)).toBe("off")
	})

	it("retains an in-memory conflict when releasing enforced reporting", async () => {
		await bridge.setReportingConsent(agentDir, "off")
		writeFileSync(configPath, '{"prReporting":"on"}')
		const originalWriter = reportingConfig.writePrReportingConflict
		vi.spyOn(reportingConfig, "writePrReportingConflict").mockImplementationOnce((choice, legacy, root) => {
			vi.spyOn(console, "error").mockImplementation(() => {})
			chmodSync(directory, 0o500)
			try {
				originalWriter(choice, legacy, root)
			} finally {
				chmodSync(directory, 0o700)
			}
		})
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
		expect(reportingConfig.hasPrReportingConflict(configPath)).toBe(true)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
		expect(reportingConfig.hasPrReportingConflict(configPath)).toBe(true)
		expect(readPrReportingConsent(configPath, agentDir)).toBe("off")
	})

	it("repairs stale invalid metadata back to the saved choice after enforcement is gone", async () => {
		await choosePrReportingConsent(agentDir, "on", configPath)
		const config = JSON.parse(readFileSync(configPath, "utf8"))
		config.prReportingPolicy = { protocol: 1, enforcement: "on" }
		writeFileSync(configPath, JSON.stringify(config))
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("synchronized")
		expect(readPrReportingPolicy(configPath).invalid).toBe(false)
		expect(readPrReportingPolicy(configPath).policy).toBeUndefined()
		expect(readPrReportingConsent(configPath)).toBe("on")
		expect(effectivePrReportingConsent(configPath)).toBe("on")
	})

	it("does not activate forced reporting when its restoration record cannot be saved", async () => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		chmodSync(directory, 0o500)
		try {
			await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
			await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("error")
			expect(effectivePrReportingConsent(configPath)).toBe("off")
			expect(readPrReportingPolicy(configPath).policy).toBeUndefined()
		} finally {
			chmodSync(directory, 0o700)
			await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
		}
	})
})
