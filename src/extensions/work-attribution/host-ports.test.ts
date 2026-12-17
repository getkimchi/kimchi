import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { COST_PER_PR_RESOURCE_ID } from "@getkimchi/kimchi-bridge/reconcile"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fetchOrgPolicy } from "../../api/org-settings.js"
import { resolveGatewayCredentials } from "../../auth/gateway-credentials.js"
import { loadConfig, readGitToken, resolveEndpoints } from "../../config.js"
import { initOrgPolicy, resetOrgPolicyForTests } from "../../org-policy.js"
import { resetProjectScopeTrustForTests, setProjectScopeTrusted } from "../../project-scope-trust.js"
import { isResourceEnabled } from "../../resources/store.js"
import { testTempDir } from "../../temp-dir.test-utils.js"
import {
	enforceTelemetryPolicyForTests,
	resetTelemetryPolicyMock,
	telemetryPolicyMock,
} from "../__mocks__/telemetry-policy.js"
import { trackPRCostMetric } from "../telemetry/pr-cost.js"
import { installKimchiHostPorts, kimchiHostPorts } from "./host-ports.js"
import { captureWorkAccount } from "./scope.js"

vi.mock("../../api/org-settings.js", () => ({ fetchOrgPolicy: vi.fn() }))
vi.mock("../../telemetry-policy.js", () => telemetryPolicyMock)
vi.mock("../telemetry/pr-cost.js", () => ({ trackPRCostMetric: vi.fn() }))

const mockedFetchOrgPolicy = vi.mocked(fetchOrgPolicy)

const ORG = "30000000-0000-4000-8000-000000000003"
const USER = "40000000-0000-4000-8000-000000000004"
const mockedTrackPRCostMetric = vi.mocked(trackPRCostMetric)

/** The global config the isolated home gives every test (see tests/setup/isolated-home.ts). */
function globalConfigPath(): string {
	return join(homedir(), ".config", "kimchi", "config.json")
}

function writeGlobalConfig(value: Record<string, unknown>): void {
	mkdirSync(join(homedir(), ".config", "kimchi"), { recursive: true })
	writeFileSync(globalConfigPath(), JSON.stringify(value))
}

/** A project directory with a .kimchi/config.json the session cwd could resolve. */
function projectWithConfig(value: Record<string, unknown>): string {
	const cwd = mkdtempSync(join(tmpdir(), "kimchi-host-ports-"))
	mkdirSync(join(cwd, ".kimchi"), { recursive: true })
	writeFileSync(join(cwd, ".kimchi", "config.json"), JSON.stringify(value))
	return cwd
}

describe("kimchiHostPorts", () => {
	let projects: string[]

	beforeEach(() => {
		projects = []
		resetProjectScopeTrustForTests()
		resetTelemetryPolicyMock()
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
		for (const project of projects) rmSync(project, { recursive: true, force: true })
		resetProjectScopeTrustForTests()
		resetOrgPolicyForTests()
	})

	describe("credentials", () => {
		it("resolves the global API key when the project is untrusted", () => {
			writeGlobalConfig({ apiKey: "global-key" })
			const cwd = projectWithConfig({ apiKey: "project-key" })
			projects.push(cwd)
			const host = kimchiHostPorts()
			const credentials = host.credentials(cwd)
			// The old credentialOf read loadConfig({ cwd }): an untrusted project's
			// .kimchi/config.json is not read at all, so the global key answers.
			expect(credentials.token).toBe("global-key")
			expect(credentials.token).toBe(resolveGatewayCredentials(loadConfig({ cwd })).token)
			expect(credentials).toEqual({
				token: "global-key",
				organizationId: undefined,
				apiUrl: resolveEndpoints({ cwd }).platformApiUrl.replace(/\/+$/, ""),
			})
		})

		it("lets a trusted project .kimchi/config.json override the key", () => {
			writeGlobalConfig({ apiKey: "global-key" })
			const cwd = projectWithConfig({ apiKey: "project-key" })
			projects.push(cwd)
			setProjectScopeTrusted(cwd, true)
			const credentials = kimchiHostPorts().credentials(cwd)
			// The moved code resolved credentials with loadConfig({ cwd }); with the
			// folder trusted the project tier outranks the global config.
			expect(credentials.token).toBe("project-key")
			expect(credentials.token).toBe(resolveGatewayCredentials(loadConfig({ cwd })).token)
		})

		it("resolves no credential without any key", () => {
			writeGlobalConfig({})
			const host = kimchiHostPorts()
			const credentials = host.credentials(homedir())
			expect(credentials.token).toBe("")
			expect(credentials.organizationId).toBeUndefined()
			expect(credentials.token).toBe(resolveGatewayCredentials(loadConfig({ cwd: homedir() })).token)
		})

		it("routes an SSO login through the bridge's single verification with its organization header", async () => {
			// The SSO composition only the embedding process exercises end to end: auth.json
			// supplies the OAuth bearer and organization, the credentials port hands them to the
			// bridge's verification, and the verify request carries both headers.
			writeGlobalConfig({ apiKey: "" })
			const agentDir = mkdtempSync(join(tmpdir(), "kimchi-sso-agent-"))
			writeFileSync(
				join(agentDir, "auth.json"),
				JSON.stringify({ "kimchi-dev": { type: "oauth", access: "oauth-access", refresh: "r", orgId: ORG } }),
			)
			vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
			installKimchiHostPorts()
			const verifyRequests: { url: string; headers: Headers }[] = []
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
				if (url.includes("/ai-optimizer/v1beta/api-keys:verify")) {
					verifyRequests.push({ url, headers: new Headers(init?.headers) })
					return new Response(JSON.stringify({ organizationId: ORG, userId: USER }), {
						status: 200,
						headers: { "content-type": "application/json" },
					})
				}
				throw new Error(`unexpected fetch in test: ${url}`)
			})
			const account = await captureWorkAccount(homedir())
			expect(account?.account).toMatchObject({ organizationId: ORG, userId: USER })
			expect(verifyRequests).toHaveLength(1)
			expect(verifyRequests[0].headers.get("authorization")).toBe("Bearer oauth-access")
			expect(verifyRequests[0].headers.get("x-castai-organization-id")).toBe(ORG)
			rmSync(agentDir, { recursive: true, force: true })
		})
	})

	describe("endpoints", () => {
		it("returns the endpoints billing-source compared against", () => {
			const cwd = homedir()
			const endpoints = kimchiHostPorts().endpoints(cwd)
			const expected = resolveEndpoints({ cwd })
			expect(endpoints).toEqual(expected)
		})
	})

	describe("gitToken", () => {
		it("reads the saved gitTokens entry for a host", () => {
			writeGlobalConfig({ gitTokens: { "github.com": "ghp_saved" } })
			const host = kimchiHostPorts()
			// The moved provider-api read readGitToken(repository.host) at the same
			// call site; the port must answer with the same saved token.
			expect(host.gitToken("github.com")).toBe(readGitToken("github.com"))
			expect(host.gitToken("github.com")).toBe("ghp_saved")
			expect(host.gitToken("gitlab.com")).toBeUndefined()
		})
	})

	describe("orgPolicy", () => {
		it("answers resource enablement with isResourceEnabled", async () => {
			const host = kimchiHostPorts()
			expect(host.orgPolicy().resourceEnabled(COST_PER_PR_RESOURCE_ID)).toBe(isResourceEnabled(COST_PER_PR_RESOURCE_ID))

			mockedFetchOrgPolicy.mockResolvedValue({
				kind: "policy",
				orgId: "org-host-ports-test",
				policy: { resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_OFF" } },
			})
			await initOrgPolicy(
				{ source: "api-key", token: "key" },
				{
					endpoint: "https://policy.test",
					cachePath: join(testTempDir("org-policy-test-"), "org-policy.json"),
				},
			)
			// The org lock outranks every local choice in both the old call and the port.
			expect(host.orgPolicy().resourceEnabled(COST_PER_PR_RESOURCE_ID)).toBe(false)
			expect(isResourceEnabled(COST_PER_PR_RESOURCE_ID)).toBe(false)
		})
	})

	describe("telemetryConsent", () => {
		it("follows isTelemetryEnabled, including org enforcement", () => {
			const host = kimchiHostPorts()
			expect(host.telemetryConsent()).toBe(telemetryPolicyMock.isTelemetryEnabled())
			enforceTelemetryPolicyForTests("FORCE_OFF")
			expect(host.telemetryConsent()).toBe(false)
			expect(telemetryPolicyMock.isTelemetryEnabled()).toBe(false)
		})
	})

	describe("metric", () => {
		it("replays PR-cost metrics into trackPRCostMetric", () => {
			kimchiHostPorts().metric({ kind: "reconciliation" })
			expect(mockedTrackPRCostMetric).toHaveBeenCalledWith({ kind: "reconciliation" })
			kimchiHostPorts().metric({ kind: "delivery", outcome: "success" })
			expect(mockedTrackPRCostMetric).toHaveBeenCalledWith({ kind: "delivery", outcome: "success" })
		})
	})

	describe("host basics", () => {
		it("anchors the agent directory and the e2e seam", () => {
			const host = kimchiHostPorts()
			expect(host.agentDir).toContain("agent")
			// readE2eSeam returns undefined outside the test harness env the seam
			// variables gate on; inside vitest an exported variable is visible.
			// The port only forwards the seams the bridge reads (BRIDGE_E2E_SEAMS):
			// KIMCHI_E2E_COST_REPORT_REFRESH_MS reaches the bridge code, while a
			// Kimchi-only seam stays invisible to it.
			process.env.KIMCHI_E2E_COST_REPORT_REFRESH_MS = "1234"
			process.env.KIMCHI_E2E_RECONCILIATION_INTERVAL_MS = "5678"
			try {
				expect(host.e2eSeam("KIMCHI_E2E_COST_REPORT_REFRESH_MS")).toBe("1234")
				expect(host.e2eSeam("KIMCHI_E2E_RECONCILIATION_INTERVAL_MS")).toBeUndefined()
			} finally {
				delete process.env.KIMCHI_E2E_COST_REPORT_REFRESH_MS
				delete process.env.KIMCHI_E2E_RECONCILIATION_INTERVAL_MS
			}
			expect(typeof host.now()).toBe("number")
		})
	})
})
