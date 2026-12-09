export interface CommandDefinition {
	name: string
	summary: string
	/**
	 * Run this command. Receives args after the subcommand name.
	 * Return a number to exit; `WORKSPACES_HANDOFF` (symbol) continues into the interactive harness.
	 */
	run: (args: string[]) => Promise<number | undefined | symbol>
	/** Intercepts an upstream Pi subcommand; dispatched but not listed in help. */
	hidden?: boolean
}

import { runAuth } from "./auth.js"
import { runBridge } from "./bridge.js"
import { runClaude } from "./claude.js"
import { runCodex } from "./codex.js"
import { runConfig } from "./config.js"
import { runCursor } from "./cursor.js"
import { runEnv } from "./env.js"
import { runGsd2 } from "./gsd2.js"
import { runLogin } from "./login.js"
import { runMcp } from "./mcp.js"
import { runMemory } from "./memory.js"
import { runOpenClaw } from "./openclaw.js"
import { runOpenCode } from "./opencode.js"
import { runResources } from "./resources.js"
import { runSetup } from "./setup.js"
import { runSetupTools } from "./setup-tools.js"
import { runUpdate } from "./update.js"
import { runVersion } from "./version.js"
import { runWorkspaces } from "./workspaces.js"

export const COMMANDS: CommandDefinition[] = [
	{ name: "setup", summary: "Run the interactive setup wizard", run: runSetup },
	{
		name: "login",
		summary: "Log in to Kimchi (SSO, account, or API key) — or to a self-hosted console URL",
		run: runLogin,
	},
	{ name: "setup-tools", summary: "Configure coding tools in one pass", run: runSetupTools },
	{ name: "claude", summary: "Configure Claude Code to use Kimchi (and launch it)", run: runClaude },
	{ name: "opencode", summary: "Configure OpenCode to use Kimchi (and launch it)", run: runOpenCode },
	{ name: "cursor", summary: "Configure Cursor to use Kimchi", run: runCursor },
	{ name: "openclaw", summary: "Configure OpenClaw to use Kimchi", run: runOpenClaw },
	{ name: "gsd2", summary: "Install / configure GSD2 with Kimchi", run: runGsd2 },
	{ name: "codex", summary: "Configure Codex to use Kimchi (and launch it)", run: runCodex },
	{
		name: "bridge",
		summary: "Manage the Kimchi work-reporting plugin (setup|enable|disable|remove|status)",
		run: runBridge,
	},
	{ name: "update", summary: "Check for and install Kimchi/package updates", run: runUpdate },
	{ name: "config", summary: "Inspect or change kimchi config (e.g. telemetry)", run: runConfig },
	{ name: "resources", summary: "Enable or disable Kimchi hooks, tools, extensions, and plugins", run: runResources },
	{ name: "mcp", summary: "MCP server utilities (probe and diagnostics)", run: runMcp },
	{ name: "memory", summary: "Manage persistent memory (list, search, delete, reset)", run: runMemory },
	{
		name: "workspaces",
		summary: "List Remote workspaces, or start a new Remote session",
		run: runWorkspaces,
	},
	{ name: "env", summary: "List environment variables recognised by kimchi", run: runEnv },
	{ name: "version", summary: "Print the kimchi version", run: runVersion },
	{ name: "auth", summary: "Pi provider auth CLI (not available; use `kimchi login`)", run: runAuth, hidden: true },
]

const COMMAND_NAMES = new Set(COMMANDS.map((c) => c.name))

export function isKnownCommand(name: string | undefined): boolean {
	return name !== undefined && COMMAND_NAMES.has(name)
}

export function findCommand(name: string): CommandDefinition | undefined {
	return COMMANDS.find((c) => c.name === name)
}
