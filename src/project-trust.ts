import {
	type DefaultProjectTrust,
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
	SettingsManager,
} from "@earendil-works/pi-coding-agent"

export interface ProjectTrustResolution {
	/** Existing .kimchi/.claude/Pi project-resource behavior. */
	projectScopeAllowed: boolean

	/** Permission to execute workspace-provided TypeScript. */
	workspaceCodeAllowed: boolean
}

/**
 * Resolve project-resource and workspace-code trust for a headless session.
 * A persisted decision takes precedence over resource detection so a denial
 * also covers code introduced after that decision. Without a decision, an
 * intentional "always" grant covers both capabilities. Automatic no-resource
 * trust covers project resources only.
 *
 * `defaultProjectTrust` must come from a global-scope read (a manager created
 * with projectTrusted: false): a project must not be able to grant itself
 * trust through its own .pi/settings.json.
 */
export function resolveHeadlessProjectTrustResolution(
	cwd: string,
	agentDir: string,
	defaultProjectTrust: DefaultProjectTrust | undefined,
): ProjectTrustResolution {
	try {
		const decision = new ProjectTrustStore(agentDir).get(cwd)
		if (decision !== null) {
			return { projectScopeAllowed: decision, workspaceCodeAllowed: decision }
		}
		if (!hasTrustRequiringProjectResources(cwd)) {
			return {
				projectScopeAllowed: true,
				workspaceCodeAllowed: defaultProjectTrust === "always",
			}
		}
		const allowed = defaultProjectTrust === "always"
		return { projectScopeAllowed: allowed, workspaceCodeAllowed: allowed }
	} catch {
		// Trust resolution must never take a session down; fail closed.
		return { projectScopeAllowed: false, workspaceCodeAllowed: false }
	}
}

/** Resolve project-resource trust for existing boolean-only callers. */
export function resolveHeadlessProjectTrust(
	cwd: string,
	agentDir: string,
	defaultProjectTrust: DefaultProjectTrust | undefined,
): boolean {
	return resolveHeadlessProjectTrustResolution(cwd, agentDir, defaultProjectTrust).projectScopeAllowed
}

/**
 * Resolve project trust for the pre-main startup path — before pi's main()
 * resolves or prompts for it. Honors any persisted decision and the global
 * `defaultProjectTrust` setting (read from a global-scope manager so a
 * project cannot grant itself trust). With neither, resolves untrusted: the
 * interactive prompt inside pi's main() makes the real decision, and
 * settingsTrustSyncExtension syncs it onto the kimchi project-scope gate at
 * session_start.
 *
 * This exists because kimchi reads project-scoped config (endpoint, API key,
 * skill paths) before delegating to pi's main(); without this call a
 * previously trusted project's .kimchi/config.json would stay inert at every
 * startup, not just the first one.
 */
export function resolvePreMainProjectTrustResolution(cwd: string, agentDir: string): ProjectTrustResolution {
	try {
		const globalScope = SettingsManager.create(cwd, agentDir, { projectTrusted: false })
		return resolveHeadlessProjectTrustResolution(cwd, agentDir, globalScope.getDefaultProjectTrust())
	} catch {
		// Trust resolution must never take a session down; fail closed.
		return { projectScopeAllowed: false, workspaceCodeAllowed: false }
	}
}

/** Resolve pre-main project-resource trust for existing boolean-only callers. */
export function resolvePreMainProjectTrust(cwd: string, agentDir: string): boolean {
	return resolvePreMainProjectTrustResolution(cwd, agentDir).projectScopeAllowed
}

/**
 * Pre-main trust resolution honoring pi's run-scoped trust overrides:
 * --no-approve forces untrusted (a persisted trust decision must not leak
 * project config into this run), --approve forces trusted, and otherwise the
 * persisted decision / defaultProjectTrust decides. Mirrors the explicitTrust
 * precedence in the MCP facade (src/extensions/mcp/index.ts).
 */
export function resolvePreMainProjectTrustResolutionWithOverrides(
	cwd: string,
	agentDir: string,
	trustOverride: boolean | undefined,
): ProjectTrustResolution {
	if (trustOverride !== undefined) {
		return { projectScopeAllowed: trustOverride, workspaceCodeAllowed: trustOverride }
	}
	return resolvePreMainProjectTrustResolution(cwd, agentDir)
}

/** Resolve overridden pre-main project-resource trust for existing callers. */
export function resolvePreMainProjectTrustWithOverrides(
	cwd: string,
	agentDir: string,
	trustOverride: boolean | undefined,
): boolean {
	return resolvePreMainProjectTrustResolutionWithOverrides(cwd, agentDir, trustOverride).projectScopeAllowed
}
