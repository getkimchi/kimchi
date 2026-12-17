import { dirname, resolve } from "node:path"
import type { ProjectTrustResolution } from "./project-trust.js"

/**
 * Project-local entries (relative to a directory) whose presence makes a
 * folder trust-requiring for the Kimchi harness: config, permissions, hooks
 * (bash, kimchi-native, claude), skills, agents, memory, MCP servers, tags,
 * plans, historical-state trust markers, and agent rules (`.agents/rules`).
 *
 * This is the single source of truth for kimchi-side detection. The pi patch
 * (patches/@earendil-works__pi-coding-agent@1.3.0.patch) embeds the same
 * list in KIMCHI_TRUST_REQUIRING_PROJECT_RESOURCES inside pi's
 * hasTrustRequiringProjectResources (checked in cwd and ancestors, with the
 * user's home excluded); a unit test in project-scope-trust.test.ts
 * cross-checks the two so a newly gated reader cannot silently miss the scan.
 */
export const TRUST_REQUIRING_PROJECT_RESOURCES: readonly string[] = [
	".kimchi/config.json",
	".kimchi/permissions.json",
	".kimchi/permissions.local.json",
	".kimchi/hooks.json",
	".kimchi/hooks.local.json",
	".kimchi/hooks",
	".kimchi/skills",
	".kimchi/agents",
	".kimchi/agents.json",
	".kimchi/agent-memory",
	".kimchi/agent-memory-local",
	".kimchi/mcp.json",
	".kimchi/tags.json",
	".kimchi/plans",
	// Untouched historical files still require trust; the runtime does not load them.
	".kimchi/ferments",
	".pi/agent/skills",
	".claude/skills",
	".claude/settings.json",
	".claude/settings.local.json",
	".agents/rules",
	"package.json",
	"tsconfig.json",
	"node_modules/typescript",
	".vscode/pnpify/typescript",
	".yarn/sdks/typescript",
	".pnpm/sdks/typescript",
]

/**
 * Process-wide gate for project-scoped Kimchi and Claude Code resources
 * (`.kimchi/`, `.claude/`).
 *
 * Detection lives upstream of this module: the trust-scan extension in
 * `patches/@earendil-works__pi-coding-agent@0.85.1.patch` makes pi's
 * `hasTrustRequiringProjectResources` treat those folders as trust-requiring,
 * so pi prompts (or fail-closes headlessly) before loading anything. This
 * gate is the enforcement side: every kimchi-side reader of project-local
 * resources — `loadConfig()`, permissions, bash hooks, skill roots, agents
 * settings/personas/memory, and tags — must consult
 * `isProjectScopeAllowed()` and skip project/local scope while it is closed.
 *
 * Fails closed: a cwd with no recorded decision is untrusted, so a cloned
 * repo's project-local config (endpoint, API key, skill paths), permissions,
 * hooks, skills, agents, memory, tags, and plans stay inert until trust is
 * established.
 *
 * Decisions are keyed by cwd and resolved ancestor-first (nearest recorded
 * cwd-or-ancestor wins), mirroring pi's `ProjectTrustStore` lookup: one
 * decision covers a whole working tree, and ancestor-walking readers
 * (`.kimchi/skills`, `.kimchi/tags.json`) are gated by the session cwd's
 * decision. Cwd-keying isolates concurrent ACP sessions on DIFFERENT cwds;
 * sessions sharing a cwd share one entry — including in-memory-only
 * `trust_session`/`deny` decisions, which are therefore cwd-scoped (not
 * connection-scoped) and can be stomped by a later session's fail-closed
 * start pin at the same cwd.
 *
 * The gate is set from two places, both after trust has been settled:
 * - `settingsTrustSyncExtension` on every session_start (pi resolves project
 *   trust before extensions load), and
 * - the ACP server's `createSessionSettings` after its headless resolution.
 */
const projectScopeTrustByCwd = new Map<string, boolean>()
const projectWorkspaceCodeAllowedByCwd = new Map<string, boolean>()
/** Exact cwds whose workspace-code denial came from automatic no-resource trust. */
const automaticWorkspaceCodeDenials = new Set<string>()
const projectScopeTrustListeners = new Set<() => void>()
let projectScopeTrustNotificationPending = false

function scheduleProjectScopeTrustNotification(): void {
	if (projectScopeTrustNotificationPending) return
	projectScopeTrustNotificationPending = true
	queueMicrotask(() => {
		projectScopeTrustNotificationPending = false
		for (const listener of [...projectScopeTrustListeners]) {
			try {
				listener()
			} catch {
				// A listener failure must not block trust updates for other listeners.
			}
		}
	})
}

/** Subscribe to batched project-trust changes. Returns an idempotent unsubscribe function. */
export function subscribeProjectScopeTrustChanged(listener: () => void): () => void {
	projectScopeTrustListeners.add(listener)
	return () => {
		projectScopeTrustListeners.delete(listener)
	}
}

/** Record the project-trust decision for a session cwd. */
export function setProjectScopeTrusted(cwd: string, trusted: boolean): void {
	projectScopeTrustByCwd.set(resolve(cwd), trusted)
	scheduleProjectScopeTrustNotification()
}

/**
 * Remove a session cwd's recorded decision (the in-memory mirror of pi's
 * `decision: null` clearing write). Used when an ancestor's trust grant must
 * become the nearest decision for cws pinned fail-closed at session start.
 */
export function clearProjectScopeTrust(cwd: string): void {
	const resolvedCwd = resolve(cwd)
	projectScopeTrustByCwd.delete(resolvedCwd)
	projectWorkspaceCodeAllowedByCwd.delete(resolvedCwd)
	automaticWorkspaceCodeDenials.delete(resolvedCwd)
	scheduleProjectScopeTrustNotification()
}

/** Record an intentional workspace-code decision for a session cwd. */
export function setProjectWorkspaceCodeAllowed(cwd: string, allowed: boolean): void {
	const resolvedCwd = resolve(cwd)
	projectWorkspaceCodeAllowedByCwd.set(resolvedCwd, allowed)
	automaticWorkspaceCodeDenials.delete(resolvedCwd)
}

/**
 * Pin both gates from a startup trust resolution. Only automatic no-resource
 * trust allows project resources but denies workspace code, so that split is
 * remembered: the generic session trust flag must not later turn it into
 * permission to run TypeScript that appeared after startup.
 */
export function pinProjectTrustResolution(cwd: string, resolution: ProjectTrustResolution): void {
	setProjectScopeTrusted(cwd, resolution.projectScopeAllowed)
	setProjectWorkspaceCodeAllowed(cwd, resolution.workspaceCodeAllowed)
	if (resolution.projectScopeAllowed && !resolution.workspaceCodeAllowed) {
		automaticWorkspaceCodeDenials.add(resolve(cwd))
	}
}

/** Whether the cwd's workspace-code denial came from automatic no-resource trust. */
export function isWorkspaceCodeDenialAutomatic(cwd: string): boolean {
	return automaticWorkspaceCodeDenials.has(resolve(cwd))
}

/** Return the nearest recorded decision, or `undefined` when none exists. */
function findNearestDecision(decisions: ReadonlyMap<string, boolean>, cwd: string): boolean | undefined {
	let current = resolve(cwd)
	while (true) {
		const decision = decisions.get(current)
		if (decision !== undefined) return decision
		const parent = dirname(current)
		if (parent === current) return undefined
		current = parent
	}
}

/**
 * Nearest recorded in-memory project-trust decision for `cwd` (default: the
 * process cwd) or one of its ancestors, or `undefined` when no decision has
 * been recorded yet.
 */
export function getProjectScopeTrustDecision(cwd: string = process.cwd()): boolean | undefined {
	return findNearestDecision(projectScopeTrustByCwd, cwd)
}

/**
 * Whether project-scoped resources under `cwd` (default: the process cwd) may
 * take effect. Returns the nearest recorded decision for cwd or one of its
 * ancestors; no recorded decision means untrusted.
 */
export function isProjectScopeAllowed(cwd: string = process.cwd()): boolean {
	return getProjectScopeTrustDecision(cwd) === true
}

/** Whether workspace-provided code under the explicit cwd may execute. */
export function isProjectWorkspaceCodeAllowed(cwd: string): boolean {
	if (!cwd) return false
	return findNearestDecision(projectWorkspaceCodeAllowedByCwd, cwd) === true
}

/** Test hook: forget every recorded decision. */
export function resetProjectScopeTrustForTests(): void {
	projectScopeTrustByCwd.clear()
	projectWorkspaceCodeAllowedByCwd.clear()
	automaticWorkspaceCodeDenials.clear()
}
