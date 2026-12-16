import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { notifyUser } from "../../utils/notify-user.js"
import { appendToConfig, type LoadedConfig, projectConfigPath, userConfigPath } from "./config.js"
import { parseModeString } from "./mode.js"
import { createPermissionModePicker } from "./mode-picker.js"
import { getAllowedModes, isModeAllowed } from "./policy.js"
import { parseRule, stringifyRule } from "./rules.js"
import { numberedChoices, stripChoiceNumber } from "./select-utils.js"
import type { SessionMemory } from "./session-memory.js"
import type { PermissionMode, Rule } from "./types.js"

export interface CommandDeps {
	getSession: () => SessionMemory
	getLoaded: () => LoadedConfig
	getPermissionMode: (ctx: ExtensionContext) => PermissionMode
	/** The mode new sessions in this workspace start in per the config files (org-policy clamped). */
	getSavedDefaultMode: (ctx: ExtensionContext) => PermissionMode
	setPermissionMode: (ctx: ExtensionContext, mode: PermissionMode) => void
	rebuildConfigRules: () => void
	reloadConfig: (ctx: ExtensionContext) => void
	updateStatus: (ctx: ExtensionContext) => void
}

export function registerCommands(pi: ExtensionAPI, deps: CommandDeps): void {
	pi.registerCommand("permissions", {
		description: "View/change permission mode and rules",
		handler: async (args, ctx) => {
			const [sub, ...rest] = args.trim().split(/\s+/).filter(Boolean)

			if (!sub) {
				return openSelector(ctx, deps)
			}

			if (sub === "list" || sub === "status") {
				return showStatus(ctx, deps)
			}

			if (sub === "mode") {
				if (!rest[0]) return openModePicker(ctx, deps)
				return handleMode(ctx, deps, rest[0])
			}

			if (sub === "allow" || sub === "deny") {
				const rule = rest.join(" ")
				if (!rule) {
					ctx.ui.notify(`usage: /permissions ${sub} <rule>`, "warning")
					return
				}
				return addSessionRule(ctx, deps, rule, sub)
			}

			if (sub === "save") {
				const target = rest[0]
				if (target !== "user" && target !== "project") {
					ctx.ui.notify("usage: /permissions save user|project", "warning")
					return
				}
				return saveSessionRules(ctx, deps, target)
			}

			if (sub === "reload") {
				deps.reloadConfig(ctx)
				ctx.ui.notify("permissions: config reloaded", "info")
				return
			}

			if (sub === "help") {
				ctx.ui.notify(HELP_TEXT, "info")
				return
			}

			ctx.ui.notify(`permissions: unknown subcommand "${sub}". Try /permissions help.`, "warning")
		},
	})
}

async function openSelector(ctx: ExtensionCommandContext, deps: CommandDeps): Promise<void> {
	if (!ctx.hasUI) {
		return showStatus(ctx, deps)
	}

	const mode = deps.getPermissionMode(ctx)
	const sessionCount = deps.getSession().all().length

	const CHANGE_MODE = "Change mode"
	const LIST_RULES = "Show rules and config"
	const ADD_ALLOW = "Add session allow rule"
	const ADD_DENY = "Add session deny rule"
	const SAVE_USER = "Save session rules → user config"
	const SAVE_PROJECT = "Save session rules → project config"
	const RELOAD = "Reload config files"
	const CANCEL = "Cancel"

	const options = numberedChoices([
		CHANGE_MODE,
		LIST_RULES,
		ADD_ALLOW,
		ADD_DENY,
		...(sessionCount > 0 ? [SAVE_USER, SAVE_PROJECT] : []),
		RELOAD,
		CANCEL,
	])

	const title = `Permissions — mode: ${mode}${sessionCount ? ` · ${sessionCount} session rule(s)` : ""}`
	const choice = await ctx.ui.select(title, options)
	if (!choice) return
	const selected = stripChoiceNumber(choice)
	if (selected === CANCEL) return

	if (selected === CHANGE_MODE) return openModePicker(ctx, deps)
	if (selected === LIST_RULES) return showStatus(ctx as ExtensionCommandContext, deps)
	if (selected === ADD_ALLOW) return promptForRule(ctx, deps, "allow")
	if (selected === ADD_DENY) return promptForRule(ctx, deps, "deny")
	if (selected === SAVE_USER) return saveSessionRules(ctx, deps, "user")
	if (selected === SAVE_PROJECT) return saveSessionRules(ctx, deps, "project")
	if (selected === RELOAD) {
		deps.reloadConfig(ctx)
		ctx.ui.notify("permissions: config reloaded", "info")
	}
}

async function openModePicker(ctx: ExtensionContext, deps: CommandDeps): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify(`current mode: ${deps.getPermissionMode(ctx)}`, "info")
		return
	}
	// Only modes the org policy allows are offered.
	const modeOptions = MODE_OPTIONS.filter((o) => isModeAllowed(o.mode))

	if (ctx.mode === "tui") {
		const picked = await ctx.ui.custom<PermissionMode | undefined>((tui, theme, keybindings, done) =>
			createPermissionModePicker(tui, theme, keybindings, {
				modes: modeOptions,
				getCurrentMode: () => deps.getPermissionMode(ctx),
				getSavedDefaultMode: () => deps.getSavedDefaultMode(ctx),
				onSelect: (mode) => done(mode),
				onCancel: () => done(undefined),
			}),
		)
		if (picked) handleMode(ctx, deps, picked)
		return
	}

	// ACP/RPC: the generic select dialog every client can render.
	const current = deps.getPermissionMode(ctx)
	const marker = (m: PermissionMode) => (m === current ? "●" : "○")
	const CANCEL = "Cancel"
	const choice = await ctx.ui.select(
		"Select permission mode",
		numberedChoices([...modeOptions.map((o) => `${marker(o.mode)}  ${o.label}`), CANCEL]),
	)
	if (!choice) return
	const selected = stripChoiceNumber(choice)
	if (selected === CANCEL) return

	const picked = modeOptions.find((o) => selected.includes(o.label))?.mode
	if (picked) handleMode(ctx, deps, picked)
}

const MODE_OPTIONS: ReadonlyArray<{ mode: PermissionMode; label: string }> = [
	{ mode: "default", label: "default — ask before each tool call" },
	{ mode: "plan", label: "plan — read-only exploration" },
	{ mode: "auto", label: "auto — run freely, classifier guards the rest" },
	{
		mode: "yolo",
		label: "yolo — run freely, no classifier; deny rules enforced unless --dangerously-skip-permissions (DANGER)",
	},
]

async function promptForRule(ctx: ExtensionContext, deps: CommandDeps, behavior: "allow" | "deny"): Promise<void> {
	const input = await ctx.ui.input(`Add ${behavior} rule`, "e.g. bash(git:*) or write(src/**)")
	const text = input?.trim()
	if (!text) return
	addSessionRule(ctx, deps, text, behavior)
}

const HELP_TEXT = `/permissions — show current mode and rules
/permissions mode <default|plan|auto|yolo> — switch mode (kept as the default for new sessions)
/permissions allow <rule> — add a session allow rule
/permissions deny <rule> — add a session deny rule
/permissions save user|project — persist session rules to config
/permissions reload — re-read config files
/permissions help — show this help`

function showStatus(ctx: ExtensionCommandContext, deps: CommandDeps): void {
	const mode = deps.getPermissionMode(ctx)
	const loaded = deps.getLoaded()
	const session = deps.getSession()

	const lines: string[] = []
	lines.push(`Mode: ${mode}`)
	const paths = loaded.paths
	lines.push("Config:")
	if (paths.cliOverride) lines.push(`  cli-override: ${paths.cliOverride}`)
	if (paths.user) lines.push(`  user: ${paths.user}`)
	if (paths.project) lines.push(`  project: ${paths.project}`)
	if (paths.local) lines.push(`  local: ${paths.local}`)

	const sessionRules = session.all()
	if (sessionRules.length) {
		lines.push("Session rules:")
		for (const r of sessionRules) lines.push(`  ${formatRule(r)}`)
	}

	const file = loaded.config
	if (file.allow.length) {
		lines.push("File allow rules:")
		for (const s of file.allow) lines.push(`  ${s}`)
	}
	if (file.deny.length) {
		lines.push("File deny rules:")
		for (const s of file.deny) lines.push(`  ${s}`)
	}

	ctx.ui.notify(lines.join("\n"), "info")
}

function handleMode(ctx: ExtensionContext, deps: CommandDeps, arg: string): void {
	const mode = parseModeString(arg)
	if (!mode) {
		ctx.ui.notify(`unknown mode "${arg}". Valid: default, plan, auto, yolo`, "warning")
		return
	}
	if (!isModeAllowed(mode)) {
		ctx.ui.notify(
			`mode "${mode}" is not allowed by your organization's policy. Allowed: ${[...getAllowedModes()].join(", ")}`,
			"warning",
		)
		return
	}
	deps.setPermissionMode(ctx, mode)
}

function addSessionRule(
	ctx: ExtensionContext,
	deps: CommandDeps,
	ruleString: string,
	behavior: "allow" | "deny",
): void {
	const rule = parseRule(ruleString, behavior, "session")
	if (!rule) {
		ctx.ui.notify(`invalid rule: "${ruleString}"`, "warning")
		return
	}
	deps.getSession().add(rule)
	if (ctx.hasUI) ctx.ui.notify(`permissions: added ${behavior} ${formatRule(rule)}`, "info")
}

async function saveSessionRules(ctx: ExtensionContext, deps: CommandDeps, target: "user" | "project"): Promise<void> {
	const rules = deps.getSession().all()
	if (rules.length === 0) {
		ctx.ui.notify("no session rules to save", "info")
		return
	}
	const path = target === "user" ? userConfigPath() : projectConfigPath(ctx.cwd)
	const allow = rules.filter((r) => r.behavior === "allow").map((r) => stringifyRule(r))
	const deny = rules.filter((r) => r.behavior === "deny").map((r) => stringifyRule(r))
	try {
		await appendToConfig(path, { allow, deny })
	} catch (error) {
		// An invalid or unreadable file is refused, never replaced by just these rules.
		notifyUser(ctx, `permissions: couldn't save rules to ${path}: ${(error as Error).message}`, "error")
		return
	}
	deps.reloadConfig(ctx)
	if (ctx.hasUI) ctx.ui.notify(`permissions: saved ${rules.length} rule(s) to ${path}`, "info")
}

function formatRule(rule: Rule): string {
	return `${rule.behavior} ${stringifyRule(rule)} [${rule.source}]`
}
