import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, resolve, sep } from "node:path"
import type { ExtensionAPI, Skill, SlashCommandInfo } from "@earendil-works/pi-coding-agent"
import { Text } from "@earendil-works/pi-tui"
import { getParsedCliArgs } from "../../cli-args.js"
import { resolveBundledSkillsDir, resolveHarnessSkillsDir } from "../../shared/skill-discovery/resolve-skill-roots.js"
import { createSkillAutoLoader, SKILL_AUTOLOAD_LOADED_TYPE, type SkillAutoLoadData } from "./auto-load.js"
import { SkillManager } from "./skill-manager.js"
import { createSkillManageTool, createSkillViewTool } from "./tool.js"
import { UsageTracker } from "./usage.js"

export interface SkillsManagerOptions {
	skillsDir?: string
	/** Register the skill_manage (write-side) tool. The view-side skill_view
	 *  is always registered. skill_manage has been disabled at the CLI wiring
	 *  point since #235 ("temporarily", May 2026) — its autonomous
	 *  skill-creation guidance proved noisy in practice. Re-enable here only
	 *  with a deliberate decision. */
	registerSkillManageTool?: boolean
}

export default function skillsManagerExtension(pi: ExtensionAPI, options?: SkillsManagerOptions): void {
	// --no-skills: the harness and bundled skills it manages must not load or
	// auto-trigger. Skills from an explicit --skill stay in Pi's catalog, read
	// with the read tool.
	if (getParsedCliArgs().options["no-skills"]) return
	const skillsDir = options?.skillsDir ?? resolveHarnessSkillsDir(homedir())
	// Bundled skills ship with the harness (resources/skills in dev, staged share
	// dir in binaries) and are discoverable read-only — no home-dir deploy needed.
	const bundled = resolveBundledSkillsDir()
	const manager = new SkillManager(skillsDir, bundled ? { bundledRoots: [bundled] } : undefined)
	const tracker = new UsageTracker(skillsDir)

	// Feed pi's resolved skill inventory (project .kimchi/skills, npm packages,
	// .cursor/skills, configured skillPaths — everything behind the prompt's
	// skills catalog) into the manager as the last resolution
	// tier, so skill_view can load any advertised skill, not just harness/
	// bundled ones. Updated on every agent start; the closure lives with this
	// pi instance, so in-process subagents keep their own inventories.
	//
	// The `input` event (skill auto-load's trigger surface) fires BEFORE the
	// first before_agent_start, so pi's authoritative list is not populated
	// yet on a session's first prompt — seed from pi's skill commands, which
	// list every loaded skill with its source info. before_agent_start
	// replaces the seed with the authoritative list (which carries the real
	// disableModelInvocation flags) before the model can call skill_view.
	// Managed roots (the harness dir and the bundled roots) are excluded:
	// those tiers are enumerated by listInventory() under their directory
	// names, and re-admitting one here under its frontmatter name would give
	// it the wrong tier label and a duplicate registry entry.
	let discoveredSkills: readonly Skill[] = []
	// The command-derived seed is memoized while the first-prompt registry
	// build resolves every discovered skill through this provider (one view()
	// per skill), so recomputing the seed per call would make the
	// first-prompt cost O(skills × commands) realpath syscalls — measured
	// ~1.1 s with ~170 skills on every session's first prompt. It serves only
	// the window before the first before_agent_start. Every before_agent_start
	// drops it when the authoritative list arrives, so an empty list falls back
	// to a fresh command read rather than stale seeded skills. Also dropped at
	// session_shutdown together with discoveredSkills.
	let commandSeed: readonly Skill[] | undefined
	const managedRoots = [skillsDir, ...(bundled ? [bundled] : [])]
	const discoveredProvider = () => {
		if (discoveredSkills.length > 0) return discoveredSkills
		commandSeed ??= skillsFromCommands(pi.getCommands(), managedRoots)
		return commandSeed
	}
	pi.on("before_agent_start", (event) => {
		commandSeed = undefined
		discoveredSkills = event.systemPromptOptions?.skills ?? []
	})
	pi.on("session_shutdown", () => {
		discoveredSkills = []
		commandSeed = undefined
	})
	manager.setDiscoveredSkillsProvider(discoveredProvider)

	createSkillAutoLoader(pi, manager, { tracker, listDiscovered: discoveredProvider })

	// The auto-load itself is invisible by design (the steer body is far
	// too large to render); its persisted entry carries the one-line notice
	// instead — in the live transcript and again on session reload.
	pi.registerEntryRenderer<SkillAutoLoadData>(SKILL_AUTOLOAD_LOADED_TYPE, (entry, _options, theme) =>
		typeof entry.data?.name === "string"
			? new Text(theme.fg("dim", `⚙ ${entry.data.name} skill auto-loaded`), 1, 0)
			: undefined,
	)

	pi.registerTool(createSkillViewTool(manager, tracker))
	if (options?.registerSkillManageTool !== false) {
		pi.registerTool(createSkillManageTool(manager, tracker))
	}
}

/** Reconstruct pi `Skill` records from the skill slash-commands so the
 *  manager can resolve discovered-tier skills before the first
 *  before_agent_start. `disableModelInvocation` is not derivable from
 *  commands (pi lists hidden skills there too) — it defaults to false and
 *  is corrected by the authoritative before_agent_start list; the
 *  auto-load registry re-checks the flag from the skill file itself.
 *
 *  Hardening: pi loads skills even when the frontmatter name fails its
 *  validation (warnings only), so names are re-checked here against pi's
 *  own rule — a malformed name never enters the discovered tier (it would
 *  land in steer headers and the manager's resolution). Entries under the
 *  managed roots are skipped: those tiers are enumerated by listInventory()
 *  keyed by directory name. */
function skillsFromCommands(commands: readonly SlashCommandInfo[], managedRoots: readonly string[]): Skill[] {
	const out: Skill[] = []
	// Canonicalize each managed root once per seed build, not once per
	// command × root: a realpathSync per comparison made the seed O(commands ×
	// roots) syscalls. Command paths still canonicalize once each — they are
	// all distinct, so there is nothing to hoist there.
	const canonicalRoots = managedRoots.map(canonicalize)
	for (const command of commands) {
		if (command.source !== "skill" || !command.name.startsWith("skill:")) continue
		const path = command.sourceInfo.path
		if (!path || !/^[a-z0-9-]+$/.test(command.name.slice("skill:".length))) continue
		const resolvedPath = canonicalize(path)
		if (canonicalRoots.some((root) => resolvedPath === root || resolvedPath.startsWith(`${root}${sep}`))) continue
		out.push({
			name: command.name.slice("skill:".length),
			description: command.description ?? "",
			filePath: path,
			baseDir: command.sourceInfo.baseDir ?? dirname(path),
			sourceInfo: command.sourceInfo,
			disableModelInvocation: false,
		})
	}
	return out
}

/** Canonicalize a path with real symlinks where the path exists, falling
 *  back to lexical resolution. Both sides of the managed-root containment
 *  check go through this, so a `/var` vs `/private/var` spelling difference
 *  on macOS cannot fail the check open. */
function canonicalize(path: string): string {
	try {
		return realpathSync(path)
	} catch {
		return resolve(path)
	}
}
