import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

const PACKAGE_SOURCE = "./policy-fixture-package.js"
const PACKAGE_RESOURCE_ID = "plugins.package.policy-fixture-package-js"
export const POLICY_PACKAGE_TOOL = "org_policy_package_marker"

/** Configure a local extension through the package loader, not auto-discovery. */
export function seedPolicyPackage(settingsPath: string): void {
	writeFileSync(
		join(dirname(settingsPath), PACKAGE_SOURCE),
		`export default function (pi) {
			pi.registerTool({
				name: "${POLICY_PACKAGE_TOOL}", label: "Package marker", description: "Marks the fixture package as loaded",
				parameters: { type: "object", properties: {} },
				execute: async () => ({ content: [{ type: "text", text: "loaded" }], details: {} }),
			});
		}`,
	)
	const settings = JSON.parse(readFileSync(settingsPath, "utf8"))
	writeFileSync(settingsPath, JSON.stringify({ ...settings, packages: [PACKAGE_SOURCE] }))
}

export function packageLockSettings(locked: boolean): { settings: { kimchiResources: Record<string, string> } } {
	return {
		settings: {
			kimchiResources: {
				[PACKAGE_RESOURCE_ID]: locked ? "KIMCHI_RESOURCE_POLICY_FORCE_OFF" : "KIMCHI_RESOURCE_POLICY_FORCE_ON",
			},
		},
	}
}

export function policyPackageToolLists(
	requests: ReadonlyArray<{ url: string; body: unknown }>,
): Array<Array<string | undefined>> {
	// Session captions also hit chat completions, but only foreground turns offer tools.
	return requests.flatMap(({ url, body }) => {
		if (!url.includes("/chat/completions")) return []
		const tools = (body as { tools?: Array<{ function?: { name?: string } }> }).tools
		return tools?.length ? [tools.map((tool) => tool.function?.name)] : []
	})
}
