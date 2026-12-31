import { isDeepStrictEqual } from "node:util"
import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import {
	type DefaultProjectTrust,
	getAgentDir,
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
	SettingsManager,
} from "@earendil-works/pi-coding-agent"
import type { McpConfig } from "pi-mcp-adapter/types"

const TRUST = "Trust"
const TRUST_ONCE = "Trust (this session only)"
const DO_NOT_TRUST = "Do not trust"

export const MCP_PROJECT_TRUST_WARNING =
	"Project MCP configuration is not trusted. Kimchi did not start project-defined MCP servers; user-level MCP configuration remains available. Use /trust and restart Kimchi to change this decision."

export function hasStoredMcpTrustDecline(cwd: string, agentDir: string = getAgentDir()): boolean {
	try {
		return new ProjectTrustStore(agentDir).get(cwd) === false
	} catch {
		return false
	}
}

interface McpProjectTrustOptions {
	projectConfig: McpConfig
	userConfig: McpConfig
	explicitTrust?: boolean
	agentDir?: string
	defaultProjectTrust?: DefaultProjectTrust
}

/**
 * Session-only trust decisions ("Trust (this session only)"), keyed by cwd.
 * The persisted store never sees these, but subagents spawned by the same
 * process re-run this resolver headlessly — without the cache every child
 * would fail closed and
 * silently drop the project MCP servers the parent is already using. A key
 * is only ever written after a real prompt in a TUI session, so the cache
 * cannot widen trust beyond an explicit interactive pick.
 */
const sessionTrustCache = new Map<string, boolean>()

function readDefaultProjectTrust(cwd: string, agentDir: string): DefaultProjectTrust | undefined {
	try {
		return SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getDefaultProjectTrust()
	} catch {
		return undefined
	}
}

/**
 * Resolve whether MCP may consume project-derived configuration.
 *
 * Pi's project-trust detector does not currently include standard `.mcp.json`
 * files, so a repository containing only MCP configuration is otherwise marked
 * trivially trusted. Reuse Pi's persisted trust store and defaults, and ask only
 * for this missing case. Existing Pi trust decisions remain authoritative.
 */
export async function resolveMcpProjectTrust(
	ctx: Pick<ExtensionContext, "cwd" | "hasUI" | "mode" | "isProjectTrusted" | "ui">,
	options: McpProjectTrustOptions,
): Promise<boolean> {
	if (isDeepStrictEqual(options.projectConfig, options.userConfig)) return true
	if (options.explicitTrust !== undefined) return options.explicitTrust
	if (!ctx.isProjectTrusted()) return false
	if (hasTrustRequiringProjectResources(ctx.cwd)) return true

	const agentDir = options.agentDir ?? getAgentDir()
	try {
		const trustStore = new ProjectTrustStore(agentDir)
		const storedDecision = trustStore.get(ctx.cwd)
		if (storedDecision !== null) return storedDecision
		const sessionDecision = sessionTrustCache.get(ctx.cwd)
		if (sessionDecision !== undefined) return sessionDecision

		const defaultProjectTrust = options.defaultProjectTrust ?? readDefaultProjectTrust(ctx.cwd, agentDir)
		if (defaultProjectTrust === "always") return true
		if (defaultProjectTrust === "never" || !ctx.hasUI || ctx.mode !== "tui") return false

		const selected = await ctx.ui.select(
			`Trust project MCP configuration?\n${ctx.cwd}\n\nThis allows Kimchi to start MCP servers defined by this project.`,
			[TRUST, TRUST_ONCE, DO_NOT_TRUST],
		)
		if (selected === TRUST) {
			trustStore.set(ctx.cwd, true)
			return true
		}
		if (selected === TRUST_ONCE) {
			sessionTrustCache.set(ctx.cwd, true)
			return true
		}
		if (selected === DO_NOT_TRUST) trustStore.set(ctx.cwd, false)
		return false
	} catch {
		// Trust resolution is a security boundary: unexpected failures fail closed.
		return false
	}
}
