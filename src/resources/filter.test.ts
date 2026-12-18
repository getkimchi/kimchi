import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { OrgPolicy } from "../api/org-settings.js"
import { createContext } from "../extensions/__mocks__/context.js"
import { createExtensionApi } from "../extensions/__mocks__/extension-api.js"
import { getOrgReportingRevision, resetOrgPolicyForTests } from "../org-policy.js"
import { setOrgPolicyForTests } from "../org-policy.test-utils.js"
import { needsOrgPolicyRebind, orgPolicyBindingExtension, policyManagedExtensionFactories } from "./filter.js"
import { discoverPackageResources } from "./package-resources.js"

vi.mock("./package-resources.js", { spy: true })

let agentDir: string
beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "kimchi-resource-rebind-"))
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
	vi.stubEnv("KIMCHI_ENABLE_RESOURCES", undefined)
})
afterEach(() => {
	vi.restoreAllMocks()
	vi.clearAllMocks()
	vi.unstubAllEnvs()
	resetOrgPolicyForTests()
	rmSync(agentDir, { recursive: true, force: true })
})

it("re-evaluates a managed factory on each binding without replacing the factory list", async () => {
	const factory = vi.fn()
	const [managed] = policyManagedExtensionFactories([{ id: "tools.web_search", factory }])
	const { api: pi } = createExtensionApi()
	await setOrgPolicyForTests({ resources: { "tools.web_search": "FORCE_OFF" } })
	expect(managed.name).toBe("tools.web_search")
	await managed.factory(pi)
	expect(factory).not.toHaveBeenCalled()
	await setOrgPolicyForTests({ resources: { "tools.web_search": "FORCE_ON" } })
	await managed.factory(pi)
	expect(factory).toHaveBeenCalledExactlyOnceWith(pi)
	await setOrgPolicyForTests({ resources: { "tools.web_search": "FORCE_OFF" } })
	await managed.factory(pi)
	expect(factory).toHaveBeenCalledOnce()
})

const packageId = "plugins.package.npm-project-tool"

it.each<{
	label: string
	before: OrgPolicy
	after: OrgPolicy
	tui: boolean
	acp: boolean
}>([
	{
		label: "mode choices only",
		before: { allowedPermissionModes: { plan: true, default: true, auto: false, yolo: false } },
		after: { allowedPermissionModes: { plan: true, default: false, auto: false, yolo: false } },
		tui: false,
		acp: true,
	},
	{
		label: "restart-required tool only",
		before: { resources: { "tools.web_search": "FORCE_ON" } },
		after: { resources: { "tools.web_search": "FORCE_OFF" } },
		tui: true,
		acp: true,
	},
	{
		label: "configured package only",
		before: { resources: { [packageId]: "FORCE_ON" } },
		after: { resources: { [packageId]: "FORCE_OFF" } },
		tui: true,
		acp: true,
	},
	{
		label: "unchanged effective enablement",
		before: { resources: { [packageId]: "FORCE_ON" } },
		after: { resources: { [packageId]: "ON" } },
		tui: false,
		acp: false,
	},
	{
		label: "package not configured for this session",
		before: { resources: { "plugins.package.npm-other": "FORCE_ON" } },
		after: { resources: { "plugins.package.npm-other": "FORCE_OFF" } },
		tui: false,
		acp: false,
	},
	{
		label: "live resource only",
		before: { resources: { "hooks.bash": "FORCE_ON" } },
		after: { resources: { "hooks.bash": "FORCE_OFF" } },
		tui: false,
		acp: false,
	},
])("compares bound policy for $label without changing reporting identity", async ({ before, after, tui, acp }) => {
	const ctx = createContext({ cwd: "/project" })
	vi.mocked(discoverPackageResources).mockReturnValue([
		{
			id: packageId,
			kind: "plugins",
			label: "Project tool",
			description: "",
			defaultEnabled: true,
			restartRequired: true,
		},
	])
	await setOrgPolicyForTests(before)
	const revision = getOrgReportingRevision()
	const extension = createExtensionApi()
	await orgPolicyBindingExtension(extension.api)
	await extension.emit("session_start", { type: "session_start" }, ctx)
	expect(discoverPackageResources).toHaveBeenCalledExactlyOnceWith(ctx.cwd)
	await setOrgPolicyForTests(after)
	expect(getOrgReportingRevision()).toBe(revision)
	expect(needsOrgPolicyRebind(ctx.sessionManager)).toBe(tui)
	expect(needsOrgPolicyRebind(ctx.sessionManager, true)).toBe(acp)
})
