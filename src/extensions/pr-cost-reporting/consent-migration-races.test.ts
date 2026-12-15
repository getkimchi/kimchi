import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as bridge from "@getkimchi/kimchi-bridge/reconcile"
import { COST_PER_PR_RESOURCE_ID } from "@getkimchi/kimchi-bridge/reconcile"
import { lock } from "proper-lockfile"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as reportingConfig from "../../config.js"
import {
	readPrReportingPolicy,
	readPrReportingPreferences,
	writePrReportingConflict,
	writePrReportingConsent,
	writePrReportingPolicy,
} from "../../config.js"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { setOrgPolicyForTests } from "../../org-policy.test-utils.js"
import { writeLegacyReportingConsent } from "../__mocks__/legacy-reporting-consent.js"
import { installKimchiHostPorts, kimchiHostPorts } from "../work-attribution/host-ports.js"
import { choosePrReportingConsent, reconcilePrReportingConsent } from "./consent-migration.js"
import { effectivePrReportingConsent, prReportingConsentHeld } from "./policy.js"

installKimchiHostPorts()

vi.mock("proper-lockfile", async (importActual) => {
	const actual = await importActual<typeof import("proper-lockfile")>()
	return { ...actual, lock: vi.fn(actual.lock) }
})

function deferredSignal() {
	let signal = () => {}
	const wait = new Promise<void>((resolve) => {
		signal = resolve
	})
	return { wait, signal }
}

async function waitForHook(happened: () => boolean): Promise<void> {
	const deadline = Date.now() + 5_000
	while (!happened() && Date.now() < deadline) {
		await new Promise<void>((resolve) => setImmediate(resolve))
	}
	expect(happened()).toBe(true)
}

// Bun-backed SDK writes can exceed the default timeout on loaded CI runners.
describe("PR reporting policy concurrency", { timeout: 30_000 }, () => {
	let directory: string
	let configPath: string
	let agentDir: string

	beforeEach(async () => {
		const { lock: realLock } = await vi.importActual<typeof import("proper-lockfile")>("proper-lockfile")
		vi.mocked(lock).mockImplementation(realLock)
		directory = mkdtempSync(join(tmpdir(), "kimchi-policy-races-"))
		agentDir = join(directory, "agent")
		mkdirSync(agentDir, { recursive: true })
		configPath = join(directory, "config.json")
		writeFileSync(configPath, "{}\n")
		bridge.setDefaultHostPorts({
			...kimchiHostPorts(),
			reportingConsent: () => effectivePrReportingConsent(configPath, agentDir),
		})
		vi.spyOn(bridge, "setReportingConsent").mockImplementation(writeLegacyReportingConsent)
	})

	afterEach(() => {
		vi.restoreAllMocks()
		resetOrgPolicyForTests()
		rmSync(directory, { recursive: true, force: true })
	})

	it("does not adopt a forced mirror when an ordinary reconciliation started before FORCE_ON", async () => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		const original = bridge.readReportingConsentSnapshot
		const gate = deferredSignal()
		let reading = false
		vi.spyOn(bridge, "readReportingConsentSnapshot").mockImplementation(async (root) => {
			if (!reading) {
				reading = true
				await gate.wait
			}
			return original(root)
		})
		const ordinary = reconcilePrReportingConsent(agentDir, configPath)
		await waitForHook(() => reading)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		const activation = reconcilePrReportingConsent(agentDir, configPath)
		gate.signal()
		await Promise.all([ordinary, activation])
		expect(readPrReportingPreferences(configPath).consent).toBe("off")
		expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "on", previous: "off" })
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
		await reconcilePrReportingConsent(agentDir, configPath)
		expect(readPrReportingPreferences(configPath).consent).toBe("off")
		expect((await bridge.readReportingConsentSnapshot(agentDir)).choice).toBe("off")
	})

	it("does not let a delayed forced mirror land after restoring the saved opt-out", async () => {
		await expect(choosePrReportingConsent(agentDir, "off", configPath)).resolves.toBe("synchronized")
		expect((await bridge.readReportingConsentSnapshot(agentDir)).choice).toBe("off")
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		const original = vi.mocked(bridge.setReportingConsent).getMockImplementation()
		if (!original) throw new Error("missing consent writer to wrap")
		const gate = deferredSignal()
		let writing = false
		vi.spyOn(bridge, "setReportingConsent").mockImplementation(async (root, choice, options) => {
			if (!writing) {
				writing = true
				await gate.wait
			}
			return original(root, choice, options)
		})
		const activation = reconcilePrReportingConsent(agentDir, configPath)
		await waitForHook(() => writing)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
		const release = reconcilePrReportingConsent(agentDir, configPath)
		gate.signal()
		await Promise.all([activation, release])
		expect(readPrReportingPolicy(configPath).policy).toBeUndefined()
		expect(readPrReportingPreferences(configPath).consent).toBe("off")
		expect((await bridge.readReportingConsentSnapshot(agentDir)).choice).toBe("off")
	})

	it("retries a failed forced mirror write on the next reconciliation", async () => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		vi.spyOn(bridge, "setReportingConsent").mockRejectedValueOnce(new Error("queue locked"))
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("error")
		expect((await bridge.readReportingConsentSnapshot(agentDir)).choice).toBe("off")
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("unchanged")
		expect((await bridge.readReportingConsentSnapshot(agentDir)).choice).toBe("on")
		expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "on", previous: "off" })
	})

	it("retries an enforcement flip whose first mirror write failed", async () => {
		await choosePrReportingConsent(agentDir, "on", configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		await reconcilePrReportingConsent(agentDir, configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_OFF" } })
		vi.spyOn(bridge, "setReportingConsent").mockRejectedValueOnce(new Error("queue locked"))
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("error")
		expect(readPrReportingPolicy(configPath).policy?.enforcement).toBe("on")
		expect((await bridge.readReportingConsentSnapshot(agentDir)).choice).toBe("on")
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("unchanged")
		expect(readPrReportingPolicy(configPath).policy?.enforcement).toBe("off")
		expect((await bridge.readReportingConsentSnapshot(agentDir)).choice).toBe("off")
	})

	it("preserves a pending in-memory conflict across forced activation and release", async () => {
		await bridge.setReportingConsent(agentDir, "off")
		const legacy = await bridge.readReportingConsentSnapshot(agentDir)
		writePrReportingConsent("on", configPath, legacy)
		const originalPending = readPrReportingPreferences(configPath).sync
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		mkdirSync(agentDir, { recursive: true })
		chmodSync(directory, 0o500)
		try {
			writePrReportingConflict("on", legacy, configPath)
		} finally {
			chmodSync(directory, 0o700)
			error.mockRestore()
		}
		await bridge.setReportingConsent(agentDir, "on")
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("blocked")
		expect(readPrReportingPreferences(configPath).sync).toEqual(originalPending)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("conflict")
		expect(readPrReportingPreferences(configPath).sync).toEqual(originalPending)
		expect((await bridge.readReportingConsentSnapshot(agentDir)).choice).toBe("off")
		expect(effectivePrReportingConsent(configPath, agentDir)).toBe("off")
	})

	it("restores the choice initialized on its first forced activation", async () => {
		await bridge.setReportingConsent(agentDir, "on")
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("synchronized")
		expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "on", previous: "on" })
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("synchronized")
		expect(readPrReportingPreferences(configPath).consent).toBe("on")
		expect((await bridge.readReportingConsentSnapshot(agentDir)).choice).toBe("on")
	})

	it("does not adopt a policy mirror installed during a read-only fallback", async () => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		const original = bridge.readReportingConsentSnapshot
		const gate = deferredSignal()
		let reading = false
		vi.spyOn(bridge, "readReportingConsentSnapshot").mockImplementation(async (root) => {
			if (!reading) {
				reading = true
				await gate.wait
			}
			return original(root)
		})
		vi.mocked(lock).mockRejectedValueOnce(Object.assign(new Error("policy lock denied"), { code: "EACCES" }))
		const policyReads = vi.spyOn(reportingConfig, "readPrReportingPolicy")
		const pending = reconcilePrReportingConsent(agentDir, configPath)
		await waitForHook(() => reading)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		writePrReportingPolicy("on", "off", configPath)
		await bridge.setReportingConsent(agentDir, "on")
		gate.signal()
		await expect(pending).resolves.toBe("error")
		expect(policyReads.mock.calls.length).toBeGreaterThanOrEqual(2)
		expect(readPrReportingPreferences(configPath).consent).toBe("off")
		expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "on", previous: "off" })
		expect((await bridge.readReportingConsentSnapshot(agentDir)).choice).toBe("on")
	})

	it("preserves a command choice completed before forced activation", async () => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		const events: string[] = []
		const policyLockPath = join(agentDir, ".pr-reporting-consent.lock")
		const realLock = vi.mocked(lock).getMockImplementation()
		if (!realLock) throw new Error("missing consent lock to wrap")
		vi.mocked(lock).mockImplementation(async (file, options) => {
			const release = await realLock(file, options)
			return async () => {
				const result = await release()
				if (options?.lockfilePath === policyLockPath) events.push("policy-lock-release")
				return result
			}
		})
		const writePolicy = reportingConfig.writePrReportingPolicy
		vi.spyOn(reportingConfig, "writePrReportingPolicy").mockImplementation((enforcement, previous, path) => {
			events.push("policy-write")
			writePolicy(enforcement, previous, path)
		})
		const writer = vi.mocked(bridge.setReportingConsent).getMockImplementation()
		if (!writer) throw new Error("missing consent writer to wrap")
		const gate = deferredSignal()
		let writing = false
		vi.spyOn(bridge, "setReportingConsent").mockImplementation(async (root, choice, options) => {
			if (!writing) {
				writing = true
				await gate.wait
			}
			return writer(root, choice, options)
		})
		const command = choosePrReportingConsent(agentDir, "on", configPath)
		await waitForHook(() => writing)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		const activation = reconcilePrReportingConsent(agentDir, configPath)
		gate.signal()
		await expect(command).resolves.toBe("synchronized")
		await activation
		expect(events.indexOf("policy-lock-release")).toBeGreaterThanOrEqual(0)
		expect(events.indexOf("policy-lock-release")).toBeLessThan(events.indexOf("policy-write"))
		expect(readPrReportingPreferences(configPath).consent).toBe("on")
		expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "on", previous: "on" })
		expect((await bridge.readReportingConsentSnapshot(agentDir)).choice).toBe("on")
	})

	it("repairs an overtaken mirror while enforcement remains active", async () => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		await reconcilePrReportingConsent(agentDir, configPath)
		await bridge.setReportingConsent(agentDir, "off")
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("unchanged")
		expect(readPrReportingPreferences(configPath).consent).toBe("off")
		expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "on", previous: "off" })
		expect((await bridge.readReportingConsentSnapshot(agentDir)).choice).toBe("on")
	})

	it("does not activate FORCE_ON without metadata or its consent lock", async () => {
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		vi.mocked(lock).mockRejectedValueOnce(Object.assign(new Error("policy lock denied"), { code: "EACCES" }))
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("error")
		expect(readPrReportingPolicy(configPath).policy).toBeUndefined()
		expect(readPrReportingPreferences(configPath).consent).toBeUndefined()
		expect(prReportingConsentHeld(configPath, agentDir)).toBe(true)
	})

	it.each([false, true])("does not repair policy without its consent lock (malformed: %s)", async (malformed) => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		await reconcilePrReportingConsent(agentDir, configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
		if (malformed) {
			const config = JSON.parse(readFileSync(configPath, "utf8"))
			config.prReportingPolicy = { protocol: 1, enforcement: "on" }
			writeFileSync(configPath, JSON.stringify(config))
		}
		vi.mocked(lock).mockRejectedValueOnce(Object.assign(new Error("policy lock denied"), { code: "EACCES" }))
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("error")
		expect(readPrReportingPreferences(configPath).consent).toBe("off")
		expect(readPrReportingPolicy(configPath).invalid).toBe(malformed)
		expect((await bridge.readReportingConsentSnapshot(agentDir)).choice).toBe("on")
	})

	it.each([
		false,
		true,
	])("resolves error instead of rejecting an unwritable conflict cleanup (malformed: %s)", async (malformed) => {
		await choosePrReportingConsent(agentDir, "off", configPath)
		writePrReportingConflict("off", await bridge.readReportingConsentSnapshot(agentDir), configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		await reconcilePrReportingConsent(agentDir, configPath)
		const originalConflict = readPrReportingPreferences(configPath).sync
		const configDirectory = join(directory, "unwritable-config")
		const heldConfigPath = join(configDirectory, "config.json")
		mkdirSync(configDirectory)
		const config = JSON.parse(readFileSync(configPath, "utf8"))
		if (malformed) config.prReportingPolicy = { protocol: 1, enforcement: "on" }
		writeFileSync(heldConfigPath, JSON.stringify(config))
		chmodSync(configDirectory, 0o500)
		try {
			await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "ON" } })
			await expect(reconcilePrReportingConsent(agentDir, heldConfigPath)).resolves.toBe("error")
			expect(readPrReportingPreferences(heldConfigPath).sync).toEqual(originalConflict)
			expect(readPrReportingPolicy(heldConfigPath).invalid).toBe(malformed)
			expect(readPrReportingPolicy(heldConfigPath).policy?.enforcement).toBe(malformed ? undefined : "on")
			expect(readPrReportingPolicy(heldConfigPath).policy?.previous).toBe(malformed ? undefined : "off")
		} finally {
			chmodSync(configDirectory, 0o700)
		}
	})
})
