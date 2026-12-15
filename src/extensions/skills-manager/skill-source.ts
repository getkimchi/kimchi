import { join, resolve, sep } from "node:path"
import type { SkillRootKind } from "../../shared/skill-discovery/resolve-skill-roots.js"

/** The roots a session's skills are classified against. */
export interface SkillSourceRoots {
	/** Skills shipped with kimchi, or null when the build has none. */
	readonly bundledDir: string | null
	/** Skills installed through kimchi (`~/.config/kimchi/harness/skills`). */
	readonly harnessDir: string
	/** The session's working directory (the trusted project). */
	readonly cwd: string
	readonly homeDir: string
}

/** Folder prefix of the temporary copies kimchi makes of Claude Code skills
 *  (`~/.claude/skills`, project `.claude/skills`) before pi loads them; see
 *  claude-code-skills/definition.ts. */
const CLAUDE_CODE_SKILLS_CACHE_PREFIX = "kimchi-claude-code-skills-"

/** Other agents' skill folders under the home directory. */
const HOME_AGENT_SKILL_DIRS = [join(".agents", "skills"), join(".claude", "skills"), join(".pi", "agent", "skills")]

/**
 * Which source a loaded skill came from, decided from its entry file path
 * alone: string comparisons only, no file system access, so classifying a
 * large catalog costs nothing at session start.
 *
 * Order matters: kimchi's own roots first, then other agents' folders (also
 * when the project is the home directory), then the project, and anything
 * else was reached through a configured `skillPaths` entry.
 */
export function classifySkillPath(filePath: string, roots: SkillSourceRoots): SkillRootKind {
	const path = resolve(filePath)
	if (roots.bundledDir && isUnder(path, roots.bundledDir)) return "bundled"
	if (isUnder(path, roots.harnessDir)) return "harness"
	if (path.split(sep).some((segment) => segment.startsWith(CLAUDE_CODE_SKILLS_CACHE_PREFIX))) return "agent"
	if (HOME_AGENT_SKILL_DIRS.some((dir) => isUnder(path, join(roots.homeDir, dir)))) return "agent"
	if (isUnder(path, roots.cwd)) return "project"
	return "config"
}

function isUnder(path: string, root: string): boolean {
	const resolvedRoot = resolve(root)
	return path === resolvedRoot || path.startsWith(`${resolvedRoot}${sep}`)
}
