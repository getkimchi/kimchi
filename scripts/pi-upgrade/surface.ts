/**
 * Upstream surface inventory: everything a Pi release can add or change that reaches kimchi
 * users without a line of kimchi code changing — built-in extensions, slash commands, CLI
 * subcommands and flags, settings (and their defaults), env vars, built-in tools, extension
 * events and API methods, keybinding actions.
 *
 * `surface.lock.json` is the inventory of the Pi version kimchi currently pins: the surface that
 * has been reviewed. On upgrade, `diffSurface(lock, target)` lists every added / removed / changed
 * item, and `surface-policy.json` must carry a decision for each (adopt, disable, defer, ignore).
 * Anything unclassified fails the gate, so a new upstream feature can never ship silently — the
 * class of problem behind built-in MCP (pi 1.3), which kimchi has to keep off in favour of
 * pi-mcp-adapter.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

export const SURFACE_CATEGORIES = [
	"builtinExtension",
	"slashCommand",
	"cliSubcommand",
	"cliFlag",
	"setting",
	"envVar",
	"tool",
	"extensionEvent",
	"extensionApi",
	"keybinding",
] as const
export type SurfaceCategory = (typeof SURFACE_CATEGORIES)[number]

/** category → item id → fingerprint (a setting's default+type; "" when only presence matters). */
export type Surface = { version: string } & Record<SurfaceCategory, Record<string, string>>

function read(path: string): string {
	return existsSync(path) ? readFileSync(path, "utf8") : ""
}

function matches(text: string, re: RegExp, group = 1): string[] {
	return [...text.matchAll(re)].map((m) => m[group]).filter((s): s is string => s !== undefined)
}

function walkJs(dir: string, skip: (rel: string) => boolean, rel = ""): string[] {
	const out: string[] = []
	if (!existsSync(dir)) return out
	for (const name of readdirSync(dir)) {
		const r = rel ? `${rel}/${name}` : name
		if (skip(r)) continue
		const p = join(dir, name)
		if (statSync(p).isDirectory()) out.push(...walkJs(p, skip, r))
		else if (name.endsWith(".js")) out.push(p)
	}
	return out
}

function toRecord(ids: Iterable<string>): Record<string, string> {
	return Object.fromEntries([...new Set(ids)].sort().map((id) => [id, ""]))
}

interface JsonSchema {
	type?: string | string[]
	default?: unknown
	properties?: Record<string, JsonSchema>
	enum?: unknown[]
	$ref?: string
	anyOf?: JsonSchema[]
	oneOf?: JsonSchema[]
}

/** Flattens a settings JSON schema to `a.b.c → "type=…;default=…;enum=…"`. */
export function flattenSchema(
	schema: JsonSchema,
	prefix = "",
	out: Record<string, string> = {},
): Record<string, string> {
	for (const [key, prop] of Object.entries(schema.properties ?? {})) {
		const path = prefix ? `${prefix}.${key}` : key
		if (prop.properties && Object.keys(prop.properties).length > 0) {
			flattenSchema(prop, path, out)
			continue
		}
		const parts = [`type=${JSON.stringify(prop.type ?? (prop.anyOf || prop.oneOf ? "union" : (prop.$ref ?? "?")))}`]
		if (prop.default !== undefined) parts.push(`default=${JSON.stringify(prop.default)}`)
		if (prop.enum) parts.push(`enum=${JSON.stringify(prop.enum)}`)
		out[path] = parts.join(";")
	}
	return out
}

/**
 * Inventory of an installed / unpacked `@earendil-works/pi-coding-agent` package directory.
 * `siblingDirs` (pi-ai, pi-tui, … of the same version) only contribute env vars: settings, commands
 * and the extension API all live in the coding agent, but env reads move between packages.
 */
export function inventory(pkgDir: string, siblingDirs: string[] = []): Surface {
	const dist = join(pkgDir, "dist")
	const version = JSON.parse(read(join(pkgDir, "package.json")) || "{}").version ?? "unknown"
	const extIndex = read(join(dist, "extensions", "index.js"))
	const slash = read(join(dist, "core", "slash-commands.js"))
	const mainJs = read(join(dist, "main.js")) + read(join(dist, "cli.js"))
	const args = read(join(dist, "cli", "args.js"))
	const types = read(join(dist, "core", "extensions", "types.d.ts"))
	const toolsDir = join(dist, "core", "tools")
	const tools = existsSync(toolsDir)
		? readdirSync(toolsDir)
				.filter((f) => f.endsWith(".js"))
				.map((f) => read(join(toolsDir, f)))
				.join("\n")
		: ""

	const subcommands = new Set<string>()
	for (const m of mainJs.matchAll(/args\[0\] === "([a-z][a-z-]*)"(?: && args\[1\] === "([a-z][a-z-]*)")?/g)) {
		const first = m[1]
		const second = m[2]
		if (!first) continue
		subcommands.add(second ? `${first} ${second}` : first)
	}

	const env = new Set<string>()
	const envFiles = [dist, ...siblingDirs.map((d) => join(d, "dist"))].flatMap((d) =>
		walkJs(d, (r) => r.startsWith("bundle") || r.endsWith(".map")),
	)
	for (const file of envFiles) {
		// Env reads (`process.env.PI_X`, `env.PI_X`, `env["PI_X"]`) and string literals naming one
		// (`flag("PI_X")`); bare identifiers such as the PI_ATTRIBUTION constant are not env vars.
		const text = read(file)
		for (const v of matches(text, /(?:process\.env\.|\benv\.|env\[["'])(PI_[A-Z0-9_]{2,})\b/g)) env.add(v)
		for (const v of matches(text, /["'](PI_[A-Z0-9_]{2,})["']/g)) env.add(v)
	}

	const apiBlock = /export interface ExtensionAPI \{([\s\S]*?)\n\}/.exec(types)?.[1] ?? ""
	const keybindingSchema = JSON.parse(read(join(pkgDir, "schemas", "keybindings.schema.json")) || "{}") as JsonSchema
	const settingsSchema = JSON.parse(read(join(pkgDir, "schemas", "settings.schema.json")) || "{}") as JsonSchema

	return {
		version,
		builtinExtension: toRecord(matches(extIndex, /\{\s*name:\s*"([^"]+)",\s*factory:/g)),
		slashCommand: toRecord(matches(slash, /\{\s*name:\s*"([a-z][a-z0-9:-]*)",\s*description:/g)),
		cliSubcommand: toRecord(subcommands),
		cliFlag: toRecord(matches(args, /"--([a-z][a-z0-9-]+)"/g)),
		setting: flattenSchema(settingsSchema),
		envVar: toRecord(env),
		tool: toRecord(matches(tools, /\bname:\s*"([a-z_]+)"/g)),
		extensionEvent: toRecord(matches(types, /on\(event: "([a-z_]+)"/g)),
		extensionApi: toRecord(matches(apiBlock, /^\s{4}([a-zA-Z]+)[(<?:]/gm)),
		keybinding: toRecord(Object.keys(keybindingSchema.properties ?? {})),
	}
}

export interface SurfaceChange {
	category: SurfaceCategory
	id: string
	kind: "added" | "removed" | "changed"
	before?: string
	after?: string
}

export function diffSurface(before: Surface, after: Surface): SurfaceChange[] {
	const changes: SurfaceChange[] = []
	for (const category of SURFACE_CATEGORIES) {
		const a = before[category] ?? {}
		const b = after[category] ?? {}
		for (const id of Object.keys(b)) {
			if (!(id in a)) changes.push({ category, id, kind: "added", after: b[id] || undefined })
			else if (a[id] !== b[id]) changes.push({ category, id, kind: "changed", before: a[id], after: b[id] })
		}
		for (const id of Object.keys(a))
			if (!(id in b)) changes.push({ category, id, kind: "removed", before: a[id] || undefined })
	}
	return changes
}

export type Decision = "adopt" | "disable" | "defer" | "ignore"

export interface PolicyEntry {
	decision: Decision
	/** Why — read by reviewers of the upgrade PR. */
	reason: string
	/** For `disable` or `ignore`: the test (path, optionally `path::name`) proving it stays off or unreachable. */
	enforcedBy?: string
	/** Target Pi version this decision was made for. */
	since?: string
}

export type SurfacePolicy = Record<string, PolicyEntry>

export const policyKey = (c: Pick<SurfaceChange, "category" | "id">) => `${c.category}:${c.id}`

export interface ClassifiedChange extends SurfaceChange {
	policy?: PolicyEntry
	problem?: string
}

/** Numeric order of plain `x.y.z` versions. */
export function compareVersions(a: string, b: string): number {
	const x = a.split(".").map(Number)
	const y = b.split(".").map(Number)
	for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0)
	return 0
}

/**
 * A decision covers the change it was made for. An added item may be decided anywhere between the
 * reviewed and the target version; a changed one must be decided for this target, because the
 * value may have moved again since.
 */
function staleDecision(c: SurfaceChange, entry: PolicyEntry, range: { from: string; to: string }): string | undefined {
	if (!entry.since) return "decision has no `since` version"
	const current =
		c.kind === "changed"
			? entry.since === range.to
			: compareVersions(entry.since, range.from) > 0 && compareVersions(entry.since, range.to) <= 0
	return current ? undefined : `decided for ${entry.since}, decide again for ${range.to}`
}

/**
 * The gate checks only that the referenced test file exists. Reviewers judge whether the test
 * actually proves that a disabled feature stays off or an ignored surface is unreachable.
 */
function enforcementProblem(entry: PolicyEntry, repoRoot: string): string | undefined {
	const file = entry.enforcedBy?.split("::")[0]
	if (!file) return `${entry.decision === "disable" ? "disabled" : "ignored"} without enforcedBy test`
	if (!existsSync(join(repoRoot, file))) return `enforcedBy ${file} does not exist`
}

/**
 * Pairs every change with its policy entry. A change is a problem when it has no decision, when
 * the decision was made for an earlier change of the item, or when a `disable` or `ignore`
 * decision lacks an existing enforcement test. Removals are informational unless kimchi
 * references the removed id (checked by typecheck/tests, not here), so they need no decision.
 */
export function classify(
	changes: SurfaceChange[],
	policy: SurfacePolicy,
	repoRoot: string,
	range: { from: string; to: string },
): ClassifiedChange[] {
	return changes.map((c) => {
		const entry = policy[policyKey(c)]
		if (c.kind === "removed") return { ...c, policy: entry }
		if (!entry) return { ...c, problem: "no decision in surface-policy.json" }
		if (!(["adopt", "disable", "defer", "ignore"] as const).includes(entry.decision))
			return { ...c, policy: entry, problem: `unknown decision ${String(entry.decision)}` }
		if (!entry.reason?.trim()) return { ...c, policy: entry, problem: "decision without a reason" }
		const stale = staleDecision(c, entry, range)
		if (stale) return { ...c, policy: entry, problem: stale }
		if (entry.decision === "disable" || entry.decision === "ignore") {
			const problem = enforcementProblem(entry, repoRoot)
			if (problem) return { ...c, policy: entry, problem }
		}
		return { ...c, policy: entry }
	})
}
