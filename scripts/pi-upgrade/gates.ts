import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { unpackPackage } from "./bump.ts"
import {
	type ChangelogPolicy,
	type ClassifiedEntry,
	classifyChangelog,
	entriesToDecide,
	parseChangelog,
} from "./changelog.ts"
import {
	type ClassifiedHook,
	classifyHooks,
	compareHooks,
	type HooksExtra,
	type HooksPolicy,
	scanHooks,
} from "./hooks.ts"
import { type ClassifiedChange, classify, diffSurface, inventory, type Surface, type SurfacePolicy } from "./surface.ts"

const DEFAULT_SCRIPTS_DIR = import.meta.dirname
export const LOCK_PATH = join(DEFAULT_SCRIPTS_DIR, "surface.lock.json")
export const POLICY_PATH = join(DEFAULT_SCRIPTS_DIR, "surface-policy.json")
export const CHANGELOG_POLICY_PATH = join(DEFAULT_SCRIPTS_DIR, "changelog-policy.json")
export const HOOKS_EXTRA_PATH = join(DEFAULT_SCRIPTS_DIR, "hooks-extra.json")
export const HOOKS_POLICY_PATH = join(DEFAULT_SCRIPTS_DIR, "hooks-policy.json")

/** Pi packages whose env reads count toward the surface (kimchi pins them, see bump.ts). */
const SURFACE_SIBLINGS = ["@earendil-works/pi-ai", "@earendil-works/pi-tui"]

export interface GateOptions {
	repoRoot: string
	target: string
	outDir: string
	cacheDir: string
	/** Test fixtures can supply their own lock and policy files; production uses scripts/pi-upgrade. */
	scriptsDir?: string
}

export interface SurfaceGateResult {
	from: string
	to: string
	changes: ClassifiedChange[]
	pass: boolean
}

export interface ChangelogGateResult {
	from: string
	to: string
	entries: ClassifiedEntry[]
	pass: boolean
}

export interface HooksGateResult {
	from: string
	to: string
	hooks: ClassifiedHook[]
	/** Scanner failures are fatal to a daily report, unlike undecided member entries. */
	problems: string[]
	pass: boolean
}

function readJson<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8")) as T
}

function writeResult(outDir: string, name: string, result: unknown): void {
	mkdirSync(outDir, { recursive: true })
	writeFileSync(join(outDir, name), JSON.stringify(result, null, 2))
}

export function runSurfaceGate(opts: GateOptions): SurfaceGateResult {
	const scriptsDir = opts.scriptsDir ?? DEFAULT_SCRIPTS_DIR
	const lock = readJson<Surface>(join(scriptsDir, "surface.lock.json"))
	const policy = readJson<SurfacePolicy>(join(scriptsDir, "surface-policy.json"))
	const targetSurface = inventory(
		unpackPackage("@earendil-works/pi-coding-agent", opts.target, opts.cacheDir),
		SURFACE_SIBLINGS.map((name) => unpackPackage(name, opts.target, opts.cacheDir)),
	)
	const changes = classify(diffSurface(lock, targetSurface), policy, opts.repoRoot, {
		from: lock.version,
		to: targetSurface.version,
	})
	const problems = changes.filter((change) => change.problem)
	const result = { from: lock.version, to: targetSurface.version, changes, pass: problems.length === 0 }
	writeResult(opts.outDir, "surface.json", result)
	return result
}

export function runChangelogGate(opts: GateOptions): ChangelogGateResult {
	const scriptsDir = opts.scriptsDir ?? DEFAULT_SCRIPTS_DIR
	const from = readJson<Surface>(join(scriptsDir, "surface.lock.json")).version
	const pkg = unpackPackage("@earendil-works/pi-coding-agent", opts.target, opts.cacheDir)
	const entries = classifyChangelog(
		entriesToDecide(parseChangelog(readFileSync(join(pkg, "CHANGELOG.md"), "utf8")), from, opts.target),
		readJson<ChangelogPolicy>(join(scriptsDir, "changelog-policy.json")),
		opts.repoRoot,
	)
	const problems = entries.filter((entry) => entry.problem)
	const result = { from, to: opts.target, entries, pass: problems.length === 0 }
	writeResult(opts.outDir, "changelog.json", result)
	return result
}

export function runHooksGate(opts: GateOptions): HooksGateResult {
	const scriptsDir = opts.scriptsDir ?? DEFAULT_SCRIPTS_DIR
	const from = readJson<Surface>(join(scriptsDir, "surface.lock.json")).version
	const scan = scanHooks(opts.repoRoot, readJson<HooksExtra>(join(scriptsDir, "hooks-extra.json")))
	const pkgs = [...new Set(scan.hooks.map((hook) => hook.pkg))]
	const unpack = (version: string) => pkgs.map((name) => unpackPackage(name, version, opts.cacheDir))
	const hooks = classifyHooks(
		compareHooks(scan.hooks, unpack(from), unpack(opts.target)),
		readJson<HooksPolicy>(join(scriptsDir, "hooks-policy.json")),
		opts.repoRoot,
		{ from, to: opts.target },
	)
	const undecided = hooks.filter((hook) => hook.problem)
	const result = {
		from,
		to: opts.target,
		hooks,
		problems: scan.problems,
		pass: !undecided.length && !scan.problems.length,
	}
	writeResult(opts.outDir, "hooks.json", result)
	return result
}
