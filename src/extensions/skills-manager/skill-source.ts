import { resolve, sep } from "node:path"

/** Telemetry's skill-source vocabulary; discovery keeps its finer-grained kinds. */
export const SKILL_SOURCES = ["bundled", "harness", "external"] as const
export type SkillSource = (typeof SKILL_SOURCES)[number]

/** The roots a session's skills are classified against. */
export interface SkillSourceRoots {
	/** Skills shipped with kimchi, or null when the build has none. */
	readonly bundledDir: string | null
	/** Skills installed through kimchi (`~/.config/kimchi/harness/skills`). */
	readonly harnessDir: string
}

/**
 * Which source a loaded skill came from, decided from its entry file path
 * alone: string comparisons only, no file system access, so classifying a
 * large catalog costs nothing at session start. Kimchi's own roots take
 * precedence; every other location is external.
 */
export function classifySkillPath(filePath: string, roots: SkillSourceRoots): SkillSource {
	const path = resolve(filePath)
	if (roots.bundledDir && isUnder(path, roots.bundledDir)) return "bundled"
	if (isUnder(path, roots.harnessDir)) return "harness"
	return "external"
}

function isUnder(path: string, root: string): boolean {
	const resolvedRoot = resolve(root)
	return path === resolvedRoot || path.startsWith(`${resolvedRoot}${sep}`)
}
