import { createHash } from "node:crypto"
import type { Dirent } from "node:fs"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path"
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent"
import { parse as parseYaml, stringify as stringifyYaml } from "yaml"
import { z } from "zod"
import { explicitAgentDir, HARNESS_SKILLS_REL } from "../../agent-dir.js"
import { isProjectScopeAllowed } from "../../project-scope-trust.js"
import { resolveHarnessSkillsDir } from "../../shared/skill-discovery/resolve-skill-roots.js"
import { canonicalSkillPath, isProjectSkillScopeTrusted } from "./enabled-natives.js"

export const CLAUDE_CODE_SKILLS_RESOURCE_ID = "extensions.claude-code-skills"

interface ClaudeCodeSkillResourceOptions {
	excludeSkillNames?: Iterable<string>
	/**
	 * Drop a Claude Code skill that is a content-identical duplicate of a skill
	 * pi already loads natively (harness dir, ~/.agents/skills, trusted project
	 * .agents/skills). Claude skills are materialized into a temp copy, so pi's
	 * own same-file dedupe cannot see that the two are the same skill and would
	 * report a collision. Off by default: the Skill tool's by-name lookup must
	 * still see every Claude skill.
	 */
	skipNativeDuplicates?: boolean
	/** Absolute paths pi reports as enabled. A disabled native twin must not
	 * suppress the Claude fallback. Omitted only for synchronous/test callers;
	 * production discovery resolves these from DefaultPackageManager. */
	enabledNativeSkillPaths?: readonly string[]
}

/** Answers "is this skill already loaded natively with identical content?". */
type NativeDuplicateMatcher = (name: string, getFingerprint: () => string | undefined) => boolean

interface MaterializeOptions extends Pick<ClaudeCodeSkillResourceOptions, "excludeSkillNames"> {
	isNativeDuplicate?: NativeDuplicateMatcher
}

const MAX_FINGERPRINT_FILES = 1000

const SkillFrontmatterSchema = z
	.object({
		name: z.string().optional(),
		description: z.string().optional(),
	})
	.catchall(z.unknown())

type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>

let claudeCodeSkillsCacheDir: string | undefined

export function discoverClaudeCodeSkillDirs(cwd = process.cwd()): string[] {
	const projectDir = resolve(cwd)
	if (!existsSync(join(projectDir, ".claude"))) return []

	const homeDir = homedir()
	const dirs = [join(homeDir, ".claude", "skills")]
	// The project's .claude/skills is gated on project trust: an untrusted
	// repo must not contribute skills to the system prompt.
	if (resolve(projectDir) !== resolve(homeDir) && isProjectSkillScopeTrusted(cwd)) {
		dirs.push(join(projectDir, ".claude", "skills"))
	}

	const seen = new Set<string>()
	const result: string[] = []
	for (const dir of dirs) {
		if (seen.has(dir) || !existsSync(dir)) continue
		seen.add(dir)
		result.push(dir)
	}
	return result
}

export function getClaudeCodeSkillResourcePaths(
	cwd = process.cwd(),
	options: ClaudeCodeSkillResourceOptions = {},
): string[] {
	const dirs = discoverClaudeCodeSkillDirs(cwd)
	if (dirs.length === 0) return []
	const excludedSkillNames = new Set(options.excludeSkillNames ?? [])
	const isNativeDuplicate = options.skipNativeDuplicates
		? createNativeDuplicateMatcher(cwd, options.enabledNativeSkillPaths)
		: undefined
	const paths: string[] = []
	for (const dir of dirs) {
		paths.push(...materializeClaudeCodeSkillDir(dir, { excludeSkillNames: excludedSkillNames, isNativeDuplicate }))
	}
	return paths
}

export function getConfiguredSkillResourcePaths(
	cwd: string,
	configuredSkillPaths: string[],
	options: ClaudeCodeSkillResourceOptions = {},
): string[] {
	const expandedPaths = expandConfiguredSkillPaths(configuredSkillPaths, cwd)
	const nativeSkillNames = collectNativeSkillNames(expandedPaths)
	// Claude-Code-skill paths configured via config.json reach the prompt through
	// this channel too, so bundled skills' disables-skills shadowing must apply
	// here exactly as it does in the claude-code-skills extension's discovery.
	const excludeSkillNames = new Set([...nativeSkillNames, ...(options.excludeSkillNames ?? [])])
	// This channel only feeds discovery, so identical copies of natively loaded
	// skills (e.g. ~/.claude/skills/<n> mirroring ~/.agents/skills/<n>) are dropped.
	// Built on demand: walks every native root, wasted I/O when no configured
	// path is a Claude skill path.
	let isNativeDuplicate: NativeDuplicateMatcher | undefined
	return expandedPaths.flatMap((path) => {
		if (!isClaudeCodeSkillPath(path)) return [path]
		if (options.skipNativeDuplicates) {
			isNativeDuplicate ??= createNativeDuplicateMatcher(cwd, options.enabledNativeSkillPaths)
		}
		return materializeClaudeCodeSkillPath(path, { excludeSkillNames, isNativeDuplicate })
	})
}

export function getConfiguredNativeSkillNames(cwd: string, configuredSkillPaths: string[]): string[] {
	return [...collectNativeSkillNames(expandConfiguredSkillPaths(configuredSkillPaths, cwd))]
}

export function sanitizeSkillMarkdown(content: string, fallbackName: string): string {
	const markdown = extractSkillMarkdown(content)
	if (markdown === undefined) {
		const name = normalizeSkillName(fallbackName)
		return ["---", stringifyFallbackSkillFrontmatter(name), "---", content].join("\n")
	}

	return ["---", sanitizeFrontmatter(markdown.frontmatter, fallbackName), "---", markdown.body.replace(/^\n/, "")].join(
		"\n",
	)
}

function getClaudeCodeSkillsCacheDir(): string {
	if (claudeCodeSkillsCacheDir === undefined) {
		claudeCodeSkillsCacheDir = mkdtempSync(join(tmpdir(), "kimchi-claude-code-skills-"))
		process.once("exit", () => {
			if (claudeCodeSkillsCacheDir) rmSync(claudeCodeSkillsCacheDir, { recursive: true, force: true })
		})
	}
	return claudeCodeSkillsCacheDir
}

function walkSkillDirs(dir: string): string[] {
	const results: string[] = []
	walkSkillDirsInto(dir, results)
	return results
}

function materializeClaudeCodeSkillPath(path: string, options: MaterializeOptions = {}): string[] {
	if (extname(path) === ".md") {
		const fallbackName = basename(path) === "SKILL.md" ? basename(dirname(path)) : basename(path, ".md")
		const excludedSkillNames = new Set(options.excludeSkillNames ?? [])
		const skillName = readSkillNameFromFile(path, fallbackName)
		if (excludedSkillNames.has(skillName)) return []
		if (
			options.isNativeDuplicate?.(skillName, () => {
				try {
					return fingerprintEntries([["SKILL.md", fingerprintSkillMarkdown(readFileSync(path, "utf-8"), fallbackName)]])
				} catch {
					return undefined
				}
			})
		) {
			return []
		}

		const cacheSkillPath = join(getClaudeCodeSkillsCacheDir(), hash(path), slugPath(fallbackName))
		try {
			return [copyAndSanitizeSkillFile(path, cacheSkillPath, fallbackName)]
		} catch {
			return []
		}
	}
	return materializeClaudeCodeSkillDir(path, options)
}

function materializeClaudeCodeSkillDir(skillsDir: string, options: MaterializeOptions = {}): string[] {
	const excludedSkillNames = new Set(options.excludeSkillNames ?? [])
	const paths: string[] = []
	for (const skillDir of walkSkillDirs(skillsDir)) {
		const skillName = readSkillName(skillDir)
		if (excludedSkillNames.has(skillName)) continue
		if (options.isNativeDuplicate?.(skillName, () => fingerprintSkillDir(skillDir))) continue
		const relativeSkillPath = relative(skillsDir, skillDir)
		const cacheSkillPath = join(
			getClaudeCodeSkillsCacheDir(),
			hash(skillsDir),
			slugPath(relativeSkillPath || basename(skillDir)),
		)
		try {
			paths.push(copyAndSanitizeSkillDir(skillDir, cacheSkillPath))
		} catch {}
	}
	return paths
}

/**
 * Skill roots pi loads on its own, independent of this extension: the harness
 * skills dir, ~/.agents/skills, and (when the project is trusted) every
 * ancestor .agents/skills up to the git root, mirroring pi's package manager.
 */
function nativeSkillRoots(cwd: string): Array<{ dir: string; includeRootFiles: boolean }> {
	const home = homedir()
	// Pi treats harness loose root-level .md files as skills, but in .agents
	// roots it accepts only nested .md files (not direct children).
	const roots = [
		{ dir: resolveHarnessSkillsDir(home), includeRootFiles: true },
		{ dir: join(home, ".agents", "skills"), includeRootFiles: false },
	]
	if (isProjectSkillScopeTrusted(cwd)) {
		roots.push(...ancestorAgentsSkillDirs(cwd).map((dir) => ({ dir, includeRootFiles: false })))
	}
	return roots
}

function ancestorAgentsSkillDirs(startDir: string): string[] {
	const dirs: string[] = []
	let dir = resolve(startDir)
	while (true) {
		dirs.push(join(dir, ".agents", "skills"))
		if (existsSync(join(dir, ".git"))) break
		const parent = dirname(dir)
		if (parent === dir) break
		dir = parent
	}
	return dirs
}

/**
 * Index native skills by name (cheap: reads only SKILL.md frontmatter) and
 * fingerprint contents lazily, only for names that actually clash.
 */
function createNativeDuplicateMatcher(
	cwd: string,
	enabledNativeSkillPaths?: readonly string[],
): NativeDuplicateMatcher {
	const enabledPaths =
		enabledNativeSkillPaths === undefined ? undefined : new Set(enabledNativeSkillPaths.map(canonicalSkillPath))
	const nativeFilesByName = new Map<string, string[]>()
	for (const root of nativeSkillRoots(cwd)) {
		// Use pi's own loader rather than walking ourselves: it rejects invalid
		// frontmatter and honors node_modules/.gitignore/.ignore/.fdignore, so a
		// skill pi would not load can never suppress its Claude twin.
		let result: ReturnType<typeof loadSkillsFromDir>
		try {
			result = loadSkillsFromDir({ dir: root.dir, source: root.dir })
		} catch {
			continue
		}
		for (const skill of result.skills) {
			const name = normalizeSkillName(skill.name, basename(dirname(skill.filePath)))
			// Pi collisions use the exact native name, not Kimchi-normalization:
			// only an exact valid name may cause a duplicate to be suppressed.
			if (skill.name !== name) continue
			if (dirname(skill.filePath) !== resolve(root.dir) && basename(skill.filePath) !== "SKILL.md") continue
			if (
				!root.includeRootFiles &&
				dirname(skill.filePath) === resolve(root.dir) &&
				basename(skill.filePath) !== "SKILL.md"
			) {
				continue
			}
			// A native twin which Pi disabled is not a fallback source and must
			// never suppress its identical Claude Code copy.
			if (
				enabledPaths &&
				!enabledPaths.has(canonicalSkillPath(skill.filePath)) &&
				!enabledPaths.has(canonicalSkillPath(dirname(skill.filePath)))
			) {
				continue
			}
			nativeFilesByName.set(name, [...(nativeFilesByName.get(name) ?? []), skill.filePath])
		}
	}
	// A native dir can share a name with several Claude skills; hash it once.
	const nativeFingerprints = new Map<string, string | undefined>()
	return (name, getFingerprint) => {
		const nativeFiles = nativeFilesByName.get(name)
		if (!nativeFiles) return false
		const candidateFingerprint = getFingerprint()
		if (candidateFingerprint === undefined) return false
		return nativeFiles.some((nativeFile) => {
			if (!nativeFingerprints.has(nativeFile))
				nativeFingerprints.set(nativeFile, fingerprintNativeSkill(nativeFile, name))
			return nativeFingerprints.get(nativeFile) === candidateFingerprint
		})
	}
}

/** Fingerprint a loaded native skill. Most skills are folders; pi also supports
 * loose root-level .md skills, which must not have their entire root hashed. */
function fingerprintNativeSkill(filePath: string, normalizedName: string): string | undefined {
	if (basename(filePath) !== "SKILL.md") {
		try {
			// Match the Claude single-file recipe's synthetic SKILL.md entry and
			// normalized name fallback (frontmatter otherwise pins the name anyway).
			return fingerprintEntries([
				["SKILL.md", fingerprintSkillMarkdown(readFileSync(filePath, "utf-8"), normalizedName)],
			])
		} catch {
			return undefined
		}
	}
	return fingerprintSkillDir(dirname(filePath))
}

/**
 * Content fingerprint of a skill folder: every file's relative path and bytes,
 * with SKILL.md run through the same sanitizer the temp copy gets. This is a
 * byte-level dedupe only: sanitizing removes formatting differences and (as a
 * side effect) Claude-specific tool keys Kimchi never forwards to pi. Returns
 * undefined (never a duplicate) for anything that cannot be compared with
 * confidence: unreadable files, symlinks, or oversized folders.
 */
function fingerprintSkillDir(skillDir: string): string | undefined {
	const entries: Array<[string, string]> = []
	return collectFingerprintEntries(skillDir, skillDir, entries) ? fingerprintEntries(entries) : undefined
}

function collectFingerprintEntries(root: string, dir: string, entries: Array<[string, string]>): boolean {
	let dirents: Dirent[]
	try {
		dirents = readdirSync(dir, { withFileTypes: true })
	} catch {
		return false
	}
	for (const entry of dirents) {
		if (entry.name === ".DS_Store") continue
		const fullPath = join(dir, entry.name)
		if (entry.isDirectory()) {
			if (!collectFingerprintEntries(root, fullPath, entries)) return false
			continue
		}
		if (!entry.isFile() || entries.length >= MAX_FINGERPRINT_FILES) return false
		const relativePath = relative(root, fullPath).split(sep).join("/")
		try {
			const raw = readFileSync(fullPath)
			entries.push([
				relativePath,
				relativePath === "SKILL.md"
					? fingerprintSkillMarkdown(raw.toString("utf-8"), basename(root))
					: createHash("sha256").update(raw).digest("hex"),
			])
		} catch {
			return false
		}
	}
	return true
}

function fingerprintEntries(entries: Array<[string, string]>): string {
	const digest = createHash("sha256")
	for (const [path, fileDigest] of [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
		digest.update(`${path}\0${fileDigest}\n`)
	}
	return digest.digest("hex")
}

/** One shared recipe for the SKILL.md entry of a fingerprint, used by both the
 * directory path (collectFingerprintEntries) and the single-file path. */
function fingerprintSkillMarkdown(content: string, fallbackName: string): string {
	return createHash("sha256").update(sanitizeSkillMarkdown(content, fallbackName), "utf-8").digest("hex")
}

function expandConfiguredSkillPaths(paths: string[], cwd: string): string[] {
	const home = resolve(homedir())
	const projectDir = resolve(cwd)
	// The cwd expansion of a relative configured path is project-scoped:
	// while the project is untrusted, a repo must not contribute skills
	// through the user's configured (relative) skill paths — mirroring the
	// DEFAULT_CONFIG_PATHS gating in shared/skill-discovery.
	const projectScopeAllowed = isProjectScopeAllowed(cwd)
	const expanded: string[] = []
	for (const path of paths) {
		if (isAbsolute(path)) {
			expanded.push(normalize(path))
		} else if (path === HARNESS_SKILLS_REL && explicitAgentDir()) {
			// An explicit agent dir owns the harness skills, not the home one.
			expanded.push(resolveHarnessSkillsDir(home))
		} else if (path.startsWith("~/")) {
			expanded.push(resolve(home, path.slice(2)))
		} else {
			const fromHome = resolve(home, path)
			const fromCwd = resolve(projectDir, path)
			if (isSameOrDescendant(fromHome, home)) expanded.push(fromHome)
			if (projectScopeAllowed && isSameOrDescendant(fromCwd, projectDir)) expanded.push(fromCwd)
		}
	}
	return expanded
}

function isSameOrDescendant(path: string, parent: string): boolean {
	const relativePath = relative(parent, path)
	return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath))
}

function isClaudeCodeSkillPath(path: string): boolean {
	return path.split(/[\\/]+/).includes(".claude")
}

function collectNativeSkillNames(paths: string[]): Set<string> {
	const names = new Set<string>()
	for (const path of paths) {
		if (isClaudeCodeSkillPath(path)) continue
		if (extname(path) === ".md") {
			if (!existsSync(path)) continue
			const fallbackName = basename(path) === "SKILL.md" ? basename(dirname(path)) : basename(path, ".md")
			names.add(readSkillNameFromFile(path, fallbackName))
			continue
		}
		for (const skillDir of walkSkillDirs(path)) {
			names.add(readSkillName(skillDir))
		}
	}
	return names
}

function walkSkillDirsInto(dir: string, results: string[]): void {
	let entries: Dirent[]
	try {
		entries = readdirSync(dir, { withFileTypes: true })
	} catch {
		return
	}

	if (entries.some((entry) => entry.isFile() && entry.name === "SKILL.md")) {
		results.push(dir)
		return
	}

	for (const entry of entries) {
		if (entry.isDirectory() && !entry.name.startsWith(".")) {
			walkSkillDirsInto(join(dir, entry.name), results)
		}
	}
}

function copyAndSanitizeSkillDir(skillDir: string, cacheSkillPath: string): string {
	rmSync(cacheSkillPath, { recursive: true, force: true })
	mkdirSync(cacheSkillPath, { recursive: true })
	cpSync(skillDir, cacheSkillPath, { recursive: true, force: true })

	const skillFilePath = join(cacheSkillPath, "SKILL.md")
	if (existsSync(skillFilePath)) {
		writeFileSync(
			skillFilePath,
			sanitizeSkillMarkdown(readFileSync(skillFilePath, "utf-8"), basename(skillDir)),
			"utf-8",
		)
	}

	return cacheSkillPath
}

function copyAndSanitizeSkillFile(skillFilePath: string, cacheSkillPath: string, fallbackName: string): string {
	rmSync(cacheSkillPath, { recursive: true, force: true })
	mkdirSync(cacheSkillPath, { recursive: true })
	writeFileSync(
		join(cacheSkillPath, "SKILL.md"),
		sanitizeSkillMarkdown(readFileSync(skillFilePath, "utf-8"), fallbackName),
		"utf-8",
	)
	return cacheSkillPath
}

function extractSkillMarkdown(content: string): { frontmatter: string; body: string } | undefined {
	const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
	if (!normalized.startsWith("---\n")) return undefined

	const end = normalized.indexOf("\n---\n", 4)
	if (end === -1) return undefined

	return {
		frontmatter: normalized.slice(4, end),
		body: normalized.slice(end + "\n---\n".length),
	}
}

function sanitizeFrontmatter(frontmatter: string, fallbackName: string): string {
	const parsed = parseSkillFrontmatter(frontmatter)
	if (parsed) return stringifySkillFrontmatter(parsed, fallbackName)
	return sanitizeLooseFrontmatter(frontmatter, fallbackName)
}

function stringifyFallbackSkillFrontmatter(name: string): string {
	return stringifyYaml({ name, description: fallbackSkillDescription(name) }).trimEnd()
}

function fallbackSkillDescription(name: string): string {
	return `Claude Code skill: ${name}.`
}

function parseSkillFrontmatter(frontmatter: string): SkillFrontmatter | undefined {
	try {
		const parsed = SkillFrontmatterSchema.safeParse(parseYaml(frontmatter) ?? {})
		return parsed.success ? parsed.data : undefined
	} catch {
		return undefined
	}
}

function stringifySkillFrontmatter(frontmatter: SkillFrontmatter, fallbackName: string): string {
	const name = normalizeSkillName(frontmatter.name ?? fallbackName, fallbackName)
	const description = frontmatter.description?.trim()
	const sanitized: Record<string, unknown> = {
		name,
		description: description || fallbackSkillDescription(name),
	}
	for (const [key, value] of Object.entries(frontmatter)) {
		if (key === "name" || key === "description" || isToolsFrontmatterKey(key)) continue
		sanitized[key] = value
	}
	return stringifyYaml(sanitized).trimEnd()
}

function sanitizeLooseFrontmatter(frontmatter: string, fallbackName: string): string {
	const lines = frontmatter.split("\n")
	const name = findLooseFrontmatterName(lines, fallbackName)
	const sanitized: string[] = []
	let hasName = false
	let hasDescription = false

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]
		const keyValue = /^([A-Za-z0-9_-]+):(.*)$/.exec(line)
		if (keyValue === null) {
			sanitized.push(line)
			continue
		}

		const key = keyValue[1]
		const value = keyValue[2].trim()

		if (isToolsFrontmatterKey(key)) {
			index = skipNestedYamlValue(lines, index, 0)
			continue
		}

		if (key === "name") {
			hasName = true
			sanitized.push(`name: ${quoteYamlString(name)}`)
			continue
		}

		if (key === "description") {
			hasDescription = true
			const description = stripOuterQuotes(value)
			if (value === "" || description.trim() === "") {
				sanitized.push(`description: ${quoteYamlString(fallbackSkillDescription(name))}`)
				continue
			}
			if (isBlockScalar(value)) {
				const end = skipNestedYamlValue(lines, index, 0)
				const blockLines = lines.slice(index + 1, end + 1)
				if (blockLines.some((line) => line.trim() !== "")) {
					sanitized.push(line, ...blockLines)
				} else {
					sanitized.push(`description: ${quoteYamlString(fallbackSkillDescription(name))}`)
				}
				index = end
				continue
			}
			sanitized.push(`${key}: ${formatLooseYamlScalar(value)}`)
			continue
		}

		if (value === "" || isBlockScalar(value)) {
			sanitized.push(line)
			continue
		}

		sanitized.push(`${key}: ${formatLooseYamlScalar(value)}`)
	}

	if (!hasName) {
		sanitized.unshift(`name: ${quoteYamlString(name)}`)
	}

	if (!hasDescription) {
		const descriptionLine = `description: ${quoteYamlString(fallbackSkillDescription(name))}`
		const nameIndex = sanitized.findIndex((line) => line.startsWith("name:"))
		if (nameIndex === -1) {
			sanitized.unshift(descriptionLine)
		} else {
			sanitized.splice(nameIndex + 1, 0, descriptionLine)
		}
	}

	return sanitized.join("\n")
}

function findLooseFrontmatterName(lines: string[], fallbackName: string): string {
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]
		const keyValue = /^([A-Za-z0-9_-]+):(.*)$/.exec(line)
		if (keyValue === null) continue

		const key = keyValue[1]
		if (isToolsFrontmatterKey(key)) {
			index = skipNestedYamlValue(lines, index, 0)
			continue
		}
		if (key === "name") return normalizeSkillName(stripOuterQuotes(keyValue[2].trim()), fallbackName)
	}
	return normalizeSkillName(fallbackName)
}

function skipNestedYamlValue(lines: string[], index: number, parentIndent: number): number {
	for (let next = index + 1; next < lines.length; next++) {
		const line = lines[next]
		if (line.trim() === "") continue
		if (countIndent(line) <= parentIndent) return next - 1
	}
	return lines.length - 1
}

function countIndent(line: string): number {
	return line.match(/^ */)?.[0].length ?? 0
}

function isToolsFrontmatterKey(key: string): boolean {
	return ["tools", "allowed-tools", "allowed_tools", "allowedTools"].includes(key)
}

function formatLooseYamlScalar(value: string): string {
	if (isQuotedString(value)) return value
	const unquoted = stripOuterQuotes(value)
	if (/^(true|false|null)$/i.test(unquoted) || /^-?\d+(\.\d+)?$/.test(unquoted)) return unquoted
	return quoteYamlString(unquoted)
}

function normalizeSkillName(name: string, fallbackName = "skill"): string {
	const normalized = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")

	if (normalized) return normalized
	return normalizeSkillName(fallbackName, "skill")
}

export { normalizeSkillName }

function stripOuterQuotes(value: string): string {
	if (isQuotedString(value)) {
		return value.slice(1, -1)
	}
	return value
}

function isQuotedString(value: string): boolean {
	return (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))
}

function quoteYamlString(value: string): string {
	return JSON.stringify(value)
}

function isBlockScalar(value: string): boolean {
	return /^[|>](?:[+-]?[1-9]?|[1-9][+-]?)$/.test(value)
}

function slugPath(value: string): string {
	return value
		.split(/[\\/]+/g)
		.map((part) => normalizeSkillName(part, "part"))
		.join("--")
}

function hash(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 12)
}

function readSkillName(skillDir: string): string {
	const fallbackName = basename(skillDir)
	try {
		const content = readFileSync(join(skillDir, "SKILL.md"), "utf-8")
		const markdown = extractSkillMarkdown(content)
		const name = markdown ? readSkillFrontmatterName(markdown.frontmatter) : undefined
		return normalizeSkillName(name ?? fallbackName, fallbackName)
	} catch {
		return normalizeSkillName(fallbackName)
	}
}

function readSkillNameFromFile(skillFilePath: string, fallbackName: string): string {
	try {
		const content = readFileSync(skillFilePath, "utf-8")
		const markdown = extractSkillMarkdown(content)
		const name = markdown ? readSkillFrontmatterName(markdown.frontmatter) : undefined
		return normalizeSkillName(name ?? fallbackName, fallbackName)
	} catch {
		return normalizeSkillName(fallbackName)
	}
}

function readSkillFrontmatterName(frontmatter: string): string | undefined {
	const parsed = parseSkillFrontmatter(frontmatter)
	if (parsed) return parsed.name

	for (const line of frontmatter.split("\n")) {
		const keyValue = /^name:\s*(.*)$/.exec(line)
		if (keyValue === null) continue
		const value = keyValue[1].trim()
		if (value === "" || isBlockScalar(value)) return undefined
		return stripOuterQuotes(value)
	}
}
