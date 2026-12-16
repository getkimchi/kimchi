import { arch, platform, release } from "node:os"
import type { ExtensionContext, ToolInfo } from "@earendil-works/pi-coding-agent"
import { ENV_VARS } from "../../env-vars.js"
import { isKimchiGatewayBlock } from "../../kimchi-provider.js"
import { getOrgPolicyStatus } from "../../org-policy.js"
import { getLastTraceId, getSessionReports } from "../../reporting/report.js"
import type { DiagnosticLine, DiagnosticValue } from "../../reporting/user-report.js"
import { getDetectedVersion } from "../../utils.js"
import { resolveEffectiveModel } from "../auto-model/state.js"
import { classifyVersion } from "../build-info.js"
import { getPermissionMode } from "../permissions/mode-controller.js"
import type { McpCounts } from "../status/index.js"
import { getKittyKeyboardSupport } from "../terminal-compat/keyboard-capability.js"

const KNOWN_TERMINALS = new Set([
	"Apple_Terminal",
	"iTerm.app",
	"vscode",
	"WezTerm",
	"ghostty",
	"WarpTerminal",
	"Hyper",
	"kitty",
	"tmux",
])

/** Every source is optional: a broken or empty fact must not hide the others. */
export function collectDiagnostics(
	ctx: ExtensionContext,
	sources: { mcp?: McpCounts; tools: readonly ToolInfo[] },
): DiagnosticLine[] {
	const lines: DiagnosticLine[] = []
	const add = (key: string, label: string, read: () => DiagnosticValue | undefined): void => {
		try {
			const value = read()
			if (value !== undefined && value !== "") lines.push({ key, label, value })
		} catch {
			// Diagnostics are best-effort and must never prevent a user report.
		}
	}

	add("version", "Kimchi version", () => getDetectedVersion())
	add("channel", "Build", () => {
		const version = getDetectedVersion()
		return version === "0.0.0" ? "dev" : classifyVersion(version).channel
	})
	add("os", "System", () => platform())
	add("osRelease", "System release", () => release())
	add("arch", "Architecture", () => arch())
	add("terminal", "Terminal", () => {
		const terminal = process.env.TERM_PROGRAM
		if (terminal === undefined) return undefined
		return KNOWN_TERMINALS.has(terminal) ? terminal : "other"
	})
	add("terminalSize", "Terminal size", () => {
		const { columns, rows } = process.stdout
		return columns !== undefined && rows !== undefined ? `${columns}x${rows}` : undefined
	})
	add("kittyKeyboard", "Extended keyboard", () => getKittyKeyboardSupport())
	add("provider", "Provider", () => {
		const model = ctx.model
		if (!model) return undefined
		return isKimchiGatewayBlock(model.provider) ? model.provider : "third party"
	})
	add("model", "Model", () => {
		const model = ctx.model
		return model && isKimchiGatewayBlock(model.provider) ? model.id : undefined
	})
	add("routedModel", "Routed model", () => {
		const model = ctx.model
		if (!model || !isKimchiGatewayBlock(model.provider)) return undefined
		const effective = resolveEffectiveModel(model, ctx.sessionManager.getSessionId())
		return effective && effective.id !== model.id ? effective.id : undefined
	})
	add("thinkingLevel", "Thinking level", () => ctx.thinkingLevel)
	add("permissionMode", "Permission mode", () => getPermissionMode(ctx.sessionManager.getSessionId())?.mode)
	add("policyStatus", "Organization policy", () => getOrgPolicyStatus().kind)
	add("contextPercent", "Context used", () => {
		const percent = ctx.getContextUsage()?.percent
		return typeof percent === "number" && Number.isFinite(percent) ? `${Math.round(percent)}%` : undefined
	})
	add("mcpConnected", "MCP connected", () => sources.mcp?.connected)
	add("mcpFailed", "MCP failed", () => sources.mcp?.failed)
	add("mcpDisabled", "MCP disabled", () => sources.mcp?.disabled)
	add("otherExtensions", "Other extensions", () => {
		if (sources.tools.length === 0) return undefined
		const extensions = new Set(
			sources.tools
				.filter((tool) => !tool.sourceInfo.path.startsWith("builtin:") && !tool.sourceInfo.path.startsWith("<inline:"))
				.map((tool) => tool.sourceInfo.source),
		)
		return extensions.size
	})
	add("settingsFromEnv", "Environment settings", () => {
		const names = ENV_VARS.filter(({ name }) => process.env[name] !== undefined).map(({ name }) => name)
		return names.length > 0 ? names.join(", ") : undefined
	})
	add("automaticReports", "Reported automatically", () => {
		const reports = getSessionReports(ctx.sessionManager.getSessionId())
		return reports.length === 0
			? "none"
			: reports.map((report) => `${report.site}: ${report.reason} ×${report.count}`).join(", ")
	})
	add("lastTraceId", "Last trace id", () => getLastTraceId(ctx.sessionManager.getSessionId()))

	return lines
}
