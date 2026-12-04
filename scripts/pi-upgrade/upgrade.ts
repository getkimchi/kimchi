#!/usr/bin/env node
/**
 * Pi upgrade executor: the steps a cloud session runs to move kimchi to a new Pi version and
 * prove it. See docs/pi-upgrade.md.
 *
 *   node scripts/pi-upgrade/upgrade.ts settle                        # newest Pi version that is ready to move to
 *   node scripts/pi-upgrade/upgrade.ts surface   --target 1.6.0     # new upstream surface vs policy
 *   node scripts/pi-upgrade/upgrade.ts changelog --target 1.6.0     # announced behaviour changes vs policy
 *   node scripts/pi-upgrade/upgrade.ts hooks     --target 1.6.0     # Pi members kimchi patches at runtime vs policy
 *   node scripts/pi-upgrade/upgrade.ts bump      --target 1.6.0     # pins + mechanical patch rebase
 *   node scripts/pi-upgrade/upgrade.ts regen     --target 1.6.0     # rebuild patches after hand-resolving .rej
 *   node scripts/pi-upgrade/upgrade.ts verify    [--suites a,b|full] [--label candidate|baseline]
 *   node scripts/pi-upgrade/upgrade.ts review    --commit <sha>      # record the final whole-diff review
 *   node scripts/pi-upgrade/upgrade.ts lock                          # re-snapshot surface.lock.json
 *   node scripts/pi-upgrade/upgrade.ts evidence  --target 1.6.0     # aggregate → evidence.md
 *
 * Live checks (real model, MCP matrix, continuity) live in scripts/pi-upgrade/live/cli.ts.
 * Steps exchange JSON in --out (default .kimchi/pi-upgrade/run-<target>/).
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { PI_PACKAGES, patchFileName, readPinnedPi, regeneratePatch, runBump, unpackPackage } from "./bump.ts"
import { type ChangelogPolicy, classifyChangelog, entriesToDecide, parseChangelog } from "./changelog.ts"
import { renderEvidence } from "./evidence.ts"
import { classifyHooks, compareHooks, type HooksExtra, type HooksPolicy, scanHooks } from "./hooks.ts"
import { recordReview } from "./review.ts"
import { stampSource } from "./source.ts"
import { classify, diffSurface, inventory, type Surface, type SurfacePolicy } from "./surface.ts"
import { DEFAULT_SUITES, FULL_SUITES, runVerify, SUITE_NAMES, type SuiteName } from "./verify.ts"
import { behind, type NpmTimes, selectTarget } from "./versions.ts"

const HERE = import.meta.dirname
export const LOCK_PATH = join(HERE, "surface.lock.json")
export const POLICY_PATH = join(HERE, "surface-policy.json")
export const CHANGELOG_POLICY_PATH = join(HERE, "changelog-policy.json")
export const HOOKS_EXTRA_PATH = join(HERE, "hooks-extra.json")
export const HOOKS_POLICY_PATH = join(HERE, "hooks-policy.json")
/** Pi packages whose env reads count toward the surface (kimchi pins them, see bump.ts). */
const SURFACE_SIBLINGS = ["@earendil-works/pi-ai", "@earendil-works/pi-tui"]

function readJson<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8")) as T
}

function parseSuites(v: string | undefined): SuiteName[] {
	if (!v) return DEFAULT_SUITES
	if (v === "full") return FULL_SUITES
	const list = v.split(",").map((s) => s.trim()) as SuiteName[]
	for (const s of list)
		if (!SUITE_NAMES.includes(s)) throw new Error(`unknown suite ${s} (known: ${SUITE_NAMES.join(", ")})`)
	return list
}

function queryNpmTimes(): NpmTimes {
	const pkg = "@earendil-works/pi-coding-agent"
	try {
		const output = execFileSync("npm", ["view", pkg, "time", "--json"], { encoding: "utf8", timeout: 30_000 })
		return JSON.parse(output) as NpmTimes
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error)
		throw new Error(`settle: query npm time for ${pkg}: ${reason}`, { cause: error })
	}
}

export async function main(args = process.argv.slice(2)): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			repo: { type: "string" },
			target: { type: "string" },
			out: { type: "string" },
			cache: { type: "string" },
			suites: { type: "string" },
			label: { type: "string", default: "candidate" },
			"keep-going": { type: "boolean", default: true },
			"baseline-repo": { type: "string" },
			commit: { type: "string" },
		},
	})
	const step = positionals[0]
	const repoRoot = resolve(values.repo ?? process.cwd())
	const target = values.target ?? readPinnedPi(repoRoot)
	const outDir = resolve(values.out ?? join(repoRoot, ".kimchi/pi-upgrade", `run-${target}`))
	const cacheDir = resolve(values.cache ?? join(repoRoot, ".kimchi/pi-upgrade/cache/pkgs"))
	if (step !== "settle") mkdirSync(outDir, { recursive: true })

	switch (step) {
		case "settle": {
			const from = readPinnedPi(repoRoot)
			const times = queryNpmTimes()
			const now = new Date()
			console.log(
				JSON.stringify({ from, ...selectTarget(times, from, now), behind: behind(times, from, now) }, null, 2),
			)
			return
		}
		case "surface": {
			const lock = readJson<Surface>(LOCK_PATH)
			const policy = readJson<SurfacePolicy>(POLICY_PATH)
			const targetSurface = inventory(
				unpackPackage("@earendil-works/pi-coding-agent", target, cacheDir),
				SURFACE_SIBLINGS.map((name) => unpackPackage(name, target, cacheDir)),
			)
			const changes = classify(diffSurface(lock, targetSurface), policy, repoRoot, {
				from: lock.version,
				to: targetSurface.version,
			})
			const problems = changes.filter((c) => c.problem)
			const result = { from: lock.version, to: targetSurface.version, changes, pass: problems.length === 0 }
			writeFileSync(join(outDir, "surface.json"), JSON.stringify(result, null, 2))
			for (const c of changes) {
				console.log(
					`${c.problem ? "✗" : "✓"} ${c.kind.padEnd(7)} ${c.category}:${c.id} ${c.policy ? `→ ${c.policy.decision}` : ""} ${c.problem ?? ""}`,
				)
			}
			console.log(
				result.pass
					? "surface: every change has a decision"
					: `surface: ${problems.length} undecided change(s) — add them to surface-policy.json`,
			)
			process.exitCode = result.pass ? 0 : 1
			return
		}
		case "changelog": {
			const from = readJson<Surface>(LOCK_PATH).version
			const pkg = unpackPackage("@earendil-works/pi-coding-agent", target, cacheDir)
			const entries = classifyChangelog(
				entriesToDecide(parseChangelog(readFileSync(join(pkg, "CHANGELOG.md"), "utf8")), from, target),
				readJson<ChangelogPolicy>(CHANGELOG_POLICY_PATH),
				repoRoot,
			)
			const problems = entries.filter((e) => e.problem)
			const result = { from, to: target, entries, pass: problems.length === 0 }
			writeFileSync(join(outDir, "changelog.json"), JSON.stringify(result, null, 2))
			for (const e of entries)
				console.log(`${e.problem ? "✗" : "✓"} ${e.id} [${e.section}] ${e.text}${e.problem ? `\n    ${e.problem}` : ""}`)
			console.log(
				result.pass
					? "changelog: every relevant entry has a decision"
					: `changelog: ${problems.length} of ${entries.length} entries need a decision — add them to changelog-policy.json`,
			)
			process.exitCode = result.pass ? 0 : 1
			return
		}
		case "hooks": {
			const from = readJson<Surface>(LOCK_PATH).version
			const scan = scanHooks(repoRoot, readJson<HooksExtra>(HOOKS_EXTRA_PATH))
			const pkgs = [...new Set(scan.hooks.map((h) => h.pkg))]
			const unpack = (version: string) => pkgs.map((name) => unpackPackage(name, version, cacheDir))
			const hooks = classifyHooks(
				compareHooks(scan.hooks, unpack(from), unpack(target)),
				readJson<HooksPolicy>(HOOKS_POLICY_PATH),
				repoRoot,
				{ from, to: target },
			)
			const undecided = hooks.filter((h) => h.problem)
			const result = {
				from,
				to: target,
				hooks,
				problems: scan.problems,
				pass: !undecided.length && !scan.problems.length,
			}
			writeFileSync(join(outDir, "hooks.json"), JSON.stringify(result, null, 2))
			for (const p of scan.problems) console.log(`✗ ${p}`)
			for (const h of hooks)
				if (h.status !== "identical")
					console.log(
						`${h.problem ? "✗" : "✓"} ${h.status} ${h.className}.${h.member} (${h.files.join(", ")})${h.problem ? `\n    ${h.problem}` : ""}`,
					)
			console.log(
				result.pass
					? `hooks: all ${hooks.length} patched members are unchanged or decided`
					: `hooks: ${scan.problems.length} scan problem(s), ${undecided.length} of ${hooks.length} members need a decision — add them to hooks-policy.json`,
			)
			process.exitCode = result.pass ? 0 : 1
			return
		}
		case "lock": {
			const nm = join(repoRoot, "node_modules")
			const surface = inventory(
				join(nm, "@earendil-works", "pi-coding-agent"),
				SURFACE_SIBLINGS.map((name) => join(nm, name)),
			)
			writeFileSync(LOCK_PATH, `${JSON.stringify(surface, null, "\t")}\n`)
			console.log(`surface.lock.json → ${surface.version}`)
			return
		}
		case "bump": {
			if (!values.target) throw new Error("--target is required")
			const r = runBump({ repoRoot, target: values.target, outDir, cacheDir })
			for (const p of r.patches) {
				console.log(
					`${p.pkg}: ${p.files.length} files, ${p.conflicts} conflicting hunk(s)${p.conflicts ? ` — see ${p.workDir}` : ""}`,
				)
				for (const f of p.files) if (f.result !== "exact") console.log(`   ${f.result.padEnd(12)} ${f.file}`)
			}
			process.exitCode = r.clean ? 0 : 3
			return
		}
		case "regen": {
			// After resolving conflicts by hand in <out>/rebase/<pkg>/: rebuild patches/<pkg>@<target>.patch.
			for (const { name, patched } of PI_PACKAGES) {
				if (!patched) continue
				const workDir = join(outDir, "rebase", name.replace("/", "__"))
				if (!existsSync(workDir)) continue
				const { files } = regeneratePatch(workDir, join(repoRoot, "patches", patchFileName(name, target)))
				console.log(`${name}: patch regenerated (${files} files)`)
			}
			return
		}
		case "verify": {
			const r = await runVerify({
				repoRoot,
				outDir,
				label: values.label,
				suites: parseSuites(values.suites),
				target,
				baselineRepoRoot: values["baseline-repo"] ? resolve(values["baseline-repo"]) : undefined,
				keepGoing: values["keep-going"],
			})
			process.exitCode = r.results.every((x) => x.pass) ? 0 : 1
			return
		}
		case "review": {
			if (!values.commit) throw new Error("--commit is required (use the full HEAD SHA that was reviewed)")
			const review = recordReview(outDir, values.commit, stampSource(repoRoot))
			console.log(`final review recorded at ${review.reviewedCommit}`)
			return
		}
		case "evidence": {
			const { markdown, pass } = renderEvidence(outDir, repoRoot)
			writeFileSync(join(outDir, "evidence.md"), markdown)
			console.log(markdown)
			process.exitCode = pass ? 0 : 1
			return
		}
		default:
			console.error(
				"usage: node scripts/pi-upgrade/upgrade.ts <settle|surface|changelog|hooks|lock|bump|regen|verify|review|evidence> [--target X.Y.Z] [--out dir]",
			)
			process.exit(2)
	}
}

if (process.argv[1] === import.meta.filename) {
	main().catch((err) => {
		console.error(err instanceof Error ? (err.stack ?? err.message) : err)
		process.exit(2)
	})
}
