import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fetchOrgPolicy } from "../api/org-settings.js"
import { initOrgPolicy, resetOrgPolicyForTests } from "../org-policy.js"
import { createReportingGate } from "./gate.js"

vi.mock("../api/org-settings.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../api/org-settings.js")>()),
	fetchOrgPolicy: vi.fn(),
}))

const mockedFetch = vi.mocked(fetchOrgPolicy)
const directories: string[] = []
const endpoint = "https://policy.test"
const credential = { source: "api-key", token: "policy-key" } as const

type UsagePolicy = "USER_CHOICE" | "FORCE_ON" | "FORCE_OFF"

function cachePath(): string {
	const directory = mkdtempSync(join(tmpdir(), "reporting-gate-"))
	directories.push(directory)
	return join(directory, "org-policy.json")
}

async function seedPolicy(usageReporting: UsagePolicy): Promise<void> {
	mockedFetch.mockResolvedValue({ kind: "policy", orgId: "test-org", policy: { usageReporting } })
	await initOrgPolicy(credential, { endpoint, cachePath: cachePath() })
}

function gate(env: NodeJS.ProcessEnv = {}) {
	return createReportingGate({ clientName: () => "test-client", env })
}

afterEach(() => {
	resetOrgPolicyForTests()
	mockedFetch.mockReset()
	vi.unstubAllEnvs()
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("reporting gate environment and client switches", () => {
	it.each(["0", "false", " OFF ", "No"])("denies the user choice when the environment switch is %s", async (value) => {
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "true")
		await seedPolicy("USER_CHOICE")
		expect(gate({ KIMCHI_ERROR_REPORTING: value }).state()).toBe("denied")
	})

	it("denies a disabled ACP client", () => {
		const subject = createReportingGate({
			clientName: () => "disabled-editor",
			env: {},
			disabledClients: new Set(["disabled-editor"]),
		})
		expect(subject.state()).toBe("denied")
	})

	it("fails closed when reading the client throws", () => {
		expect(
			createReportingGate({
				clientName: () => {
					throw new Error("hostile")
				},
				env: {},
			}).state(),
		).toBe("denied")
	})
})

describe("confirmed user report gate", () => {
	it.each([
		["FORCE_ON", true, "allowed"],
		["FORCE_ON", false, "allowed"],
		["FORCE_OFF", true, "denied"],
		["FORCE_OFF", false, "denied"],
		["USER_CHOICE", true, "allowed"],
		["USER_CHOICE", false, "allowed"],
		["no-credential", true, "allowed"],
		["no-credential", false, "allowed"],
		["unavailable", true, "unknown"],
		["unavailable", false, "unknown"],
	] as const)("%s with telemetry %s is %s for a confirmed report", async (policy, telemetry, expected) => {
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", String(telemetry))
		if (policy === "unavailable") {
			await initOrgPolicy(credential, { endpoint, cachePath: cachePath(), preflightFailure: "oauth-refresh" })
		} else if (policy !== "no-credential") {
			await seedPolicy(policy)
		}
		expect(gate().userReportState()).toBe(expected)
	})

	it("ignores the automatic-report environment opt-out under USER_CHOICE", async () => {
		await seedPolicy("USER_CHOICE")
		expect(gate({ KIMCHI_ERROR_REPORTING: "off" }).userReportState()).toBe("allowed")
	})

	it.each([true, false])("is unknown during an account change with telemetry %s", async (telemetry) => {
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", String(telemetry))
		await seedPolicy("USER_CHOICE")
		const subject = gate()
		let resolveFetch!: (result: Awaited<ReturnType<typeof fetchOrgPolicy>>) => void
		mockedFetch.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveFetch = resolve
			}),
		)
		const refreshing = initOrgPolicy(
			{ source: "api-key", token: "a-different-account" },
			{ endpoint, cachePath: cachePath() },
		)
		expect(subject.userReportState()).toBe("unknown")
		resolveFetch({ kind: "policy", orgId: "other-org", policy: { usageReporting: "USER_CHOICE" } })
		await refreshing
		expect(subject.userReportState()).toBe("allowed")
	})
})

describe("reporting gate policy state", () => {
	it("exposes the hashed account even while policy is unavailable", async () => {
		await initOrgPolicy(credential, {
			endpoint,
			cachePath: cachePath(),
			preflightFailure: "oauth-refresh",
			reportingIdentity: "AccountHash123",
		})
		expect(gate().account()).toBe("AccountHash123")
	})

	it("dispose stops policy notifications", async () => {
		const subject = gate()
		const listener = vi.fn()
		subject.onChange(listener)
		subject.dispose()
		await seedPolicy("FORCE_ON")
		expect(listener).not.toHaveBeenCalled()
	})

	it("uses the user choice when there is no credential", () => {
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "true")
		expect(gate().state()).toBe("allowed")
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "false")
		expect(gate().state()).toBe("denied")
	})

	it("denies an opted-out user while policy is unknown", async () => {
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "false")
		await initOrgPolicy(credential, { endpoint, cachePath: cachePath(), preflightFailure: "oauth-refresh" })
		expect(gate().state()).toBe("denied")
	})

	it("is unknown, not denied, when policy is unavailable and the user allows reporting", async () => {
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "true")
		await initOrgPolicy(credential, { endpoint, cachePath: cachePath(), preflightFailure: "oauth-refresh" })
		expect(gate().state()).toBe("unknown")
	})

	it("uses a cached policy as a known result", async () => {
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "true")
		const path = cachePath()
		mockedFetch.mockResolvedValue({ kind: "policy", orgId: "test-org", policy: { usageReporting: "FORCE_ON" } })
		await initOrgPolicy(credential, { endpoint, cachePath: path })
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "false")
		mockedFetch.mockResolvedValue({ kind: "unavailable", stage: "verify", reason: "network" })
		await initOrgPolicy(credential, { endpoint, cachePath: path })
		expect(gate().state()).toBe("allowed")
	})

	it.each([
		["FORCE_ON", undefined, true, "allowed"],
		["FORCE_ON", undefined, false, "allowed"],
		["FORCE_ON", "off", true, "allowed"],
		["FORCE_ON", "off", false, "allowed"],
		["FORCE_OFF", undefined, true, "denied"],
		["FORCE_OFF", undefined, false, "denied"],
		["FORCE_OFF", "off", true, "denied"],
		["FORCE_OFF", "off", false, "denied"],
		["USER_CHOICE", undefined, true, "allowed"],
		["USER_CHOICE", undefined, false, "denied"],
		["USER_CHOICE", "off", true, "denied"],
		["USER_CHOICE", "off", false, "denied"],
		["unavailable", undefined, true, "unknown"],
		["unavailable", undefined, false, "denied"],
		["unavailable", "off", true, "denied"],
		["unavailable", "off", false, "denied"],
	] as const)("%s, switch %s, telemetry %s is %s", async (policy, environment, telemetry, expected) => {
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", String(telemetry))
		if (policy === "unavailable") {
			await initOrgPolicy(credential, { endpoint, cachePath: cachePath(), preflightFailure: "oauth-refresh" })
		} else {
			await seedPolicy(policy)
		}
		const subject = gate(environment === undefined ? {} : { KIMCHI_ERROR_REPORTING: environment })
		expect(subject.state()).toBe(expected)
		expect(subject.policyKnown()).toBe(policy !== "unavailable")
	})

	it("is unknown after a revision bump until the corresponding result publishes", async () => {
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "true")
		await seedPolicy("USER_CHOICE")
		const subject = gate()
		expect(subject.state()).toBe("allowed")

		let resolveFetch!: (result: Awaited<ReturnType<typeof fetchOrgPolicy>>) => void
		mockedFetch.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveFetch = resolve
			}),
		)
		const refreshing = initOrgPolicy(
			{ source: "api-key", token: "a-different-account" },
			{ endpoint, cachePath: cachePath() },
		)
		expect(subject.state()).toBe("unknown")
		expect(subject.policyKnown()).toBe(false)
		resolveFetch({ kind: "policy", orgId: "other-org", policy: { usageReporting: "FORCE_OFF" } })
		await refreshing
		expect(subject.state()).toBe("denied")
		expect(subject.policyKnown()).toBe(true)
	})

	it("updates its remembered revision before notifying listeners", async () => {
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "false")
		const subject = gate()
		const states: string[] = []
		subject.onChange(() => states.push(subject.state()))
		await seedPolicy("FORCE_ON")
		expect(states).toEqual(["allowed"])
	})
})
