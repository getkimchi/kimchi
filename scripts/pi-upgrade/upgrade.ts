#!/usr/bin/env node
/**
 * Pi upgrade executor: the steps a cloud session runs to move kimchi to a new Pi version and
 * prove it. See docs/pi-upgrade.md.
 *
 *   node scripts/pi-upgrade/upgrade.ts settle                        # newest Pi version that is ready to move to
 *   node scripts/pi-upgrade/upgrade.ts report    [--target 1.6.0]    # daily readiness report, never upgrades
 *   node scripts/pi-upgrade/upgrade.ts publish   [--apply]           # rolling-issue dry-run / mutation
 *   node scripts/pi-upgrade/upgrade.ts surface   --target 1.6.0     # new upstream surface vs policy
 *   node scripts/pi-upgrade/upgrade.ts changelog --target 1.6.0     # announced behaviour changes vs policy
 *   node scripts/pi-upgrade/upgrade.ts hooks     --target 1.6.0     # Pi members kimchi patches at runtime vs policy
 *   node scripts/pi-upgrade/upgrade.ts bump      --target 1.6.0     # pins + mechanical patch rebase
 *   node scripts/pi-upgrade/upgrade.ts regen     --target 1.6.0     # rebuild patches after hand-resolving .rej
 *   node scripts/pi-upgrade/upgrade.ts verify    [--suites a,b|full] [--label candidate|baseline]
 *   node scripts/pi-upgrade/upgrade.ts lock                          # re-snapshot surface.lock.json
 *   node scripts/pi-upgrade/upgrade.ts evidence  --target 1.6.0     # aggregate → evidence.md
 *
 * Live checks (real model, MCP matrix, continuity) live in scripts/pi-upgrade/live/cli.ts.
 * Steps exchange JSON in --out (default .kimchi/pi-upgrade/run-<target>/).
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { PI_PACKAGES, patchFileName, readPinnedPi, regeneratePatch, runBump } from "./bump.ts"
import { renderEvidence } from "./evidence.ts"
import { LOCK_PATH, runChangelogGate, runHooksGate, runSurfaceGate } from "./gates.ts"
import { runPublish } from "./publish.ts"
import { runReport } from "./report.ts"
import { inventory } from "./surface.ts"
import { DEFAULT_SUITES, FULL_SUITES, runVerify, SUITES, type SuiteName } from "./verify.ts"
import { behind, type NpmTimes, selectTarget } from "./versions.ts"

/** Pi packages whose env reads count toward the lock's surface inventory. */
const SURFACE_SIBLINGS = ["@earendil-works/pi-ai", "@earendil-works/pi-tui"]

function parseSuites(v: string | undefined): SuiteName[] {
	if (!v) return DEFAULT_SUITES
	if (v === "full") return FULL_SUITES
	const list = v.split(",").map((s) => s.trim()) as SuiteName[]
	for (const s of list)
		if (!(s in SUITES)) throw new Error(`unknown suite ${s} (known: ${Object.keys(SUITES).join(", ")})`)
	return list
}

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			repo: { type: "string" },
			target: { type: "string" },
			out: { type: "string" },
			cache: { type: "string" },
			suites: { type: "string" },
			label: { type: "string", default: "candidate" },
			apply: { type: "boolean", default: false },
			"keep-going": { type: "boolean", default: true },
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
			const times = JSON.parse(
				execFileSync("npm", ["view", "@earendil-works/pi-coding-agent", "time", "--json"], { encoding: "utf8" }),
			) as NpmTimes
			const now = new Date()
			console.log(
				JSON.stringify({ from, ...selectTarget(times, from, now), behind: behind(times, from, now) }, null, 2),
			)
			return
		}
		case "report": {
			const report = runReport({ repoRoot, outDir, cacheDir, target: values.target })
			console.log(report.markdown)
			return
		}
		case "publish": {
			const { result } = runPublish({ outDir, apply: values.apply })
			console.log(result)
			return
		}
		case "surface": {
			const result = runSurfaceGate({ repoRoot, target, outDir, cacheDir })
			const { changes } = result
			const problems = changes.filter((c) => c.problem)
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
			const result = runChangelogGate({ repoRoot, target, outDir, cacheDir })
			const { entries } = result
			const problems = entries.filter((e) => e.problem)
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
			const result = runHooksGate({ repoRoot, target, outDir, cacheDir })
			const { hooks } = result
			const undecided = hooks.filter((h) => h.problem)
			for (const p of result.problems) console.log(`✗ ${p}`)
			for (const h of hooks)
				if (h.status !== "identical")
					console.log(
						`${h.problem ? "✗" : "✓"} ${h.status} ${h.className}.${h.member} (${h.files.join(", ")})${h.problem ? `\n    ${h.problem}` : ""}`,
					)
			console.log(
				result.pass
					? `hooks: all ${hooks.length} patched members are unchanged or decided`
					: `hooks: ${result.problems.length} scan problem(s), ${undecided.length} of ${hooks.length} members need a decision — add them to hooks-policy.json`,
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
				keepGoing: values["keep-going"],
			})
			process.exitCode = r.results.every((x) => x.pass) ? 0 : 1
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
				"usage: node scripts/pi-upgrade/upgrade.ts <settle|report|publish|surface|changelog|hooks|lock|bump|regen|verify|evidence> [--target X.Y.Z] [--out dir] [--apply]",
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
