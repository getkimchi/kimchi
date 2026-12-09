import { realpathSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import {
	DefaultPackageManager,
	getAgentDir,
	ProjectTrustStore,
	type ResolvedResource,
	SettingsManager,
} from "@earendil-works/pi-coding-agent"
import { isProjectScopeAllowed } from "../../project-scope-trust.js"

/**
 * Ask pi which native skill entries are enabled for this project's effective
 * global/project settings. Merged settings lose scope, so they cannot tell us
 * whether a particular on-disk native twin will actually load. This uses pi's
 * own resolver rather than reimplementing its path/glob/override semantics.
 *
 * Missing configured packages are skipped, never installed as a side effect
 * of skill discovery. On failure there are no enabled candidates to match,
 * so the Claude copy stays visible instead of being suppressed on bad data.
 */
/** Startup discovery can precede settingsTrustSyncExtension. Honor pi's
 * persisted decision even before Kimchi's in-memory mirror is populated.
 * No record in either source means fail-closed, as before. */
export function isProjectSkillScopeTrusted(cwd: string): boolean {
	return isProjectScopeAllowed(cwd) || new ProjectTrustStore(getAgentDir()).get(cwd) === true
}

export async function loadEnabledNativeSkillPaths(cwd: string): Promise<readonly string[]> {
	try {
		const agentDir = getAgentDir()
		const settingsManager = SettingsManager.create(cwd, agentDir, {
			// Startup discovery can precede settingsTrustSyncExtension. Pi
			// has already settled trust, so use its persisted decision too.
			projectTrusted: isProjectSkillScopeTrusted(cwd),
		})
		const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager })
		const { skills } = await manager.resolve(async () => "skip")
		const paths = new Set<string>()
		for (const entry of skills.filter((resource) => resource.enabled)) {
			const path = resolveNativeResourcePath(entry)
			if (path !== undefined) paths.add(path)
		}
		return [...paths]
	} catch (error) {
		console.warn("[enabled-natives] native skill inventory failed", error)
		return []
	}
}

function resolveNativeResourcePath(resource: ResolvedResource): string | undefined {
	if (isAbsolute(resource.path)) return canonicalSkillPath(resource.path)
	if (resource.metadata.baseDir) return canonicalSkillPath(resolve(resource.metadata.baseDir, resource.path))
	// Ambiguous relative values must not suppress a candidate.
	return undefined
}

/** Align macOS /private/var real paths with paths returned by pi's loader. */
export function canonicalSkillPath(path: string): string {
	try {
		return realpathSync(path)
	} catch {
		return resolve(path)
	}
}
