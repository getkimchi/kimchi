/**
 * Aggregates every step's JSON in a run dir into one markdown evidence report — the body of the
 * upgrade PR. Missing steps are listed as "not run" rather than silently omitted, so a reviewer can
 * tell an unproven area from a passing one.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { BumpResult } from "./bump.ts"
import type { ClassifiedEntry } from "./changelog.ts"
import type { ClassifiedHook } from "./hooks.ts"
import type { LiveReport } from "./live/cli.ts"
import { renderLive } from "./live/render.ts"
import { compareParity, formatParityOutcome, type ParityPolicy } from "./parity.ts"
import { type ReviewRecord, reviewStatus } from "./review.ts"
import { changedSince, commitsBehindMaster, type SourceStamp, stampSource } from "./source.ts"
import type { ClassifiedChange } from "./surface.ts"
import {
	compareVerify,
	FULL_SUITES,
	parseFailingTests,
	readVerify,
	type SuiteName,
	type SuiteResult,
	type VerifyResult,
} from "./verify.ts"

function readOpt<T>(path: string): T | null {
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null
}

/**
 * Merges every `verify-<label>*.json` in the run dir (e.g. `candidate`, `candidate-e2e`), so
 * suites run in separate passes land in one table. A later file's result for a suite wins.
 */
export function readVerifyGroup(outDir: string, label: string): VerifyResult | null {
	if (!existsSync(outDir)) return null
	const files = readdirSync(outDir)
		.filter((f) => f === `verify-${label}.json` || (f.startsWith(`verify-${label}-`) && f.endsWith(".json")))
		// The base pass first, then the extra passes in name order.
		.sort((a, b) => (a === `verify-${label}.json` ? -1 : b === `verify-${label}.json` ? 1 : a.localeCompare(b)))
	if (files.length === 0) return null
	const bySuite = new Map<string, VerifyResult["results"][number]>()
	const parity = new Map<string, NonNullable<VerifyResult["parity"]>[number]>()
	let target: string | undefined
	for (const f of files) {
		const verified = readVerify(join(outDir, f))
		target = verified?.target ?? target
		for (const run of verified?.parity ?? []) parity.set(run.case, run)
		for (const r of verified?.results ?? []) {
			// Re-parse the log when it is still there, so every pass uses the current parser.
			const failingTests =
				!r.pass && existsSync(r.log) ? parseFailingTests(readFileSync(r.log, "utf8")) : r.failingTests
			bySuite.set(r.suite, { ...r, failingTests })
		}
	}
	return {
		label,
		results: [...bySuite.values()],
		...(target ? { target } : {}),
		...(parity.size > 0 ? { parity: [...parity.values()] } : {}),
	}
}

/** Suites an upgrade needs that have no candidate result. */
export function missingSuites(candidate: VerifyResult): SuiteName[] {
	const ran = new Set(candidate.results.map((r) => r.suite))
	return FULL_SUITES.filter((s) => !ran.has(s))
}

const short = (sha: string) => sha.slice(0, 9)

/** Why results no longer describe the branch; empty when everything tested what is there now. */
export function staleReasons(
	runs: { candidate: VerifyResult | null; baseline: VerifyResult | null; live: SourceStamp | null | undefined },
	current: SourceStamp,
	changed: (tested: SourceStamp) => string[],
): string[] {
	const reasons: string[] = []
	const check = (name: string, tested: SourceStamp | undefined) => {
		if (!tested) return reasons.push(`${name} does not record what it tested`)
		const files = changed(tested)
		if (files.length > 0)
			reasons.push(
				`${name} ran on ${short(tested.commit)}; ${files.length} file(s) changed since (${files[0]}${files.length > 1 ? ", …" : ""})`,
			)
		if (tested.base !== current.base)
			reasons.push(`${name} ran on master base ${short(tested.base)}, the branch is now on ${short(current.base)}`)
	}
	// Suites of one pass share a stamp: report them together.
	const passes = (results: SuiteResult[]) => {
		const byStamp = new Map<string, SuiteResult[]>()
		for (const r of results) {
			const key = r.source ? `${r.source.commit} ${r.source.tree} ${r.source.base}` : ""
			byStamp.set(key, [...(byStamp.get(key) ?? []), r])
		}
		return [...byStamp.values()].map((rs) => ({ name: rs.map((r) => r.suite).join(", "), source: rs[0].source }))
	}
	for (const p of passes(runs.candidate?.results ?? [])) check(p.name, p.source)
	for (const p of passes(runs.baseline?.results ?? [])) {
		if (!p.source) reasons.push(`baseline ${p.name} does not record what it tested`)
		else if (p.source.commit !== current.base)
			reasons.push(`baseline ${p.name} ran on ${short(p.source.commit)}, not on the master base ${short(current.base)}`)
	}
	if (runs.live !== null) check("live", runs.live)
	return reasons
}

const mark = (ok: boolean | null) => (ok === null ? "—" : ok ? "✅" : "❌")

export interface ManualCheck {
	area: string
	why: string
}

/**
 * Areas the automated flow does not cover; the upgrade PR lists them as an explicit checklist.
 * Taken from what past upgrades (#1206, #1440) had to verify by hand.
 */
export const MANUAL_CHECKS: ManualCheck[] = [
	{ area: "Interactive TUI smoke (fullscreen + regular)", why: "rendering patches; e2e-tui covers flows, not looks" },
	{ area: "IDE / ACP client (IntelliJ or Zed) one turn + resume", why: "ACP e2e uses a permissive reference client" },
	{ area: "`kimchi login` / SSO and model picker", why: "real auth flows are not scripted" },
	{ area: "MCP OAuth server (label `mcp-e2e-live`)", why: "credentialed renewal runs only on the labelled CI job" },
	{ area: "ferment / ferment-v2 one short run", why: "long-running orchestration, not in the live matrix" },
]

function rejectionFiles(dir: string): string[] {
	if (!existsSync(dir)) return []
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name)
		if (entry.isDirectory()) return rejectionFiles(path)
		return entry.name.endsWith(".rej") || entry.name.endsWith(".missing.patch") ? [path] : []
	})
}

function patchRebaseProblems(bump: BumpResult, repoRoot: string): string[] {
	return bump.patches.flatMap((p) => {
		const problems: string[] = []
		if (!p.written) problems.push(`${p.pkg}: target patch not written`)
		else if (!existsSync(join(repoRoot, p.written))) problems.push(`${p.pkg}: ${p.written} missing`)
		if (!existsSync(p.workDir)) problems.push(`${p.pkg}: rebase work dir missing`)
		else problems.push(...rejectionFiles(p.workDir).map((path) => `${p.pkg}: ${path}`))
		return problems
	})
}

export function renderEvidence(outDir: string, repoRoot: string): { markdown: string; pass: boolean } {
	const out: string[] = []
	const bump = readOpt<BumpResult>(join(outDir, "bump.json"))
	const surface = readOpt<{ from: string; to: string; changes: ClassifiedChange[]; pass: boolean }>(
		join(outDir, "surface.json"),
	)
	const changelog = readOpt<{ from: string; to: string; entries: ClassifiedEntry[]; pass: boolean }>(
		join(outDir, "changelog.json"),
	)
	const hooks = readOpt<{ from: string; to: string; hooks: ClassifiedHook[]; problems: string[]; pass: boolean }>(
		join(outDir, "hooks.json"),
	)
	const moved = hooks?.hooks.filter((h) => h.status !== "identical") ?? []
	const candidate = readVerifyGroup(outDir, "candidate")
	const baseline = readVerifyGroup(outDir, "baseline")
	const live = readOpt<LiveReport>(join(outDir, "live", "live.json"))
	const review = readOpt<ReviewRecord>(join(outDir, "review.json"))

	const verifyCmp = candidate ? compareVerify(candidate, baseline) : []
	const missing = candidate ? missingSuites(candidate) : []
	const ranAnything = candidate !== null || baseline !== null || live !== null
	const current = ranAnything || review ? stampSource(repoRoot) : null
	const changed = (tested: SourceStamp) => changedSince(repoRoot, tested)
	const stale = current ? staleReasons({ candidate, baseline, live: live ? live.source : null }, current, changed) : []
	const behind = ranAnything ? commitsBehindMaster(repoRoot) : 0
	const finalReview = current
		? reviewStatus(review, current, changed)
		: { state: "not-reviewed" as const, detail: "not reviewed", pass: false }
	const parityTarget = bump?.target ?? candidate?.target
	const parityPolicy = readOpt<ParityPolicy>(join(repoRoot, "scripts/pi-upgrade/parity-policy.json")) ?? {
		allowDifferences: [],
	}
	const parityDifferences =
		candidate?.parity && parityTarget ? compareParity(candidate.parity, parityPolicy, parityTarget) : []
	const unexplainedDifferences = parityDifferences.filter((difference) => !difference.intended)
	const paritySuite = candidate?.results.find((result) => result.suite === "parity")
	const parityPass = candidate
		? paritySuite?.pass === true &&
			candidate.parity !== undefined &&
			parityTarget !== undefined &&
			unexplainedDifferences.length === 0
		: null
	const parityDetail = !candidate
		? "not run"
		: !paritySuite
			? "parity suite missing"
			: !paritySuite.pass
				? `parity suite failed: ${paritySuite.tail.replaceAll("\n", "<br>")}`
				: !parityTarget
					? "target version missing"
					: `${candidate.parity?.length ?? 0} case(s); ${parityDifferences.length} difference(s); ${unexplainedDifferences.length} unexplained`
	const rebaseProblems = bump ? patchRebaseProblems(bump, repoRoot) : []
	const patchesResolved = bump !== null && rebaseProblems.length === 0
	const rebaseFiles = bump?.patches.reduce((n, p) => n + p.files.length, 0) ?? 0
	const rebaseConflicts = bump?.patches.reduce((n, p) => n + p.conflicts, 0) ?? 0
	const gates: [string, boolean | null, string][] = [
		[
			"Upstream surface classified",
			surface ? surface.pass : null,
			surface ? `${surface.changes.length} change(s) ${surface.from} → ${surface.to}` : "not run",
		],
		[
			"Pi changelog decided",
			changelog ? changelog.pass : null,
			changelog ? `${changelog.entries.length} entries ${changelog.from} → ${changelog.to}` : "not run",
		],
		[
			"Patched Pi members decided",
			hooks ? hooks.pass : null,
			hooks
				? `${moved.length} of ${hooks.hooks.length} changed ${hooks.from} → ${hooks.to}${hooks.problems.length > 0 ? `<br>${hooks.problems.join("<br>")}` : ""}`
				: "not run",
		],
		[
			"Patches rebased",
			bump ? patchesResolved : null,
			bump
				? patchesResolved
					? `${rebaseFiles} files; ${rebaseConflicts} initially conflicting hunk(s); no rejection files remain`
					: `${rebaseFiles} files; unresolved: ${rebaseProblems.slice(0, 3).join(", ")}${rebaseProblems.length > 3 ? ", …" : ""}`
				: "not run",
		],
		[
			"Deterministic suites",
			candidate ? missing.length === 0 && verifyCmp.every((c) => c.verdict !== "new-failure") : null,
			candidate
				? [
						...verifyCmp.map((c) => `${c.suite}:${c.verdict}`),
						...(missing.length > 0 ? [`**missing: ${missing.join(", ")}**`] : []),
					].join(", ")
				: "not run",
		],
		["REWORKED behaviour parity", parityPass, parityDetail],
		[
			"Evidence matches the branch",
			ranAnything ? stale.length === 0 : null,
			ranAnything
				? [
						...(stale.length > 0 ? stale : ["every run tested the current tree"]),
						...(behind > 0 ? [`master is ${behind} commit(s) ahead`] : []),
					].join("<br>")
				: "not run",
		],
		[
			"MCP matrix (probe)",
			live?.probe ? live.probe.comparison.every((c) => !c.gating || c.verdict === "pass") : null,
			live?.probe ? `${live.probe.comparison.length} servers` : "not run",
		],
		[
			"Real-model scenarios (A/B)",
			live?.ab ? live.ab.verdicts.every((v) => v.verdict !== "regression") : null,
			live?.ab ? `${live.ab.verdicts.length} scenarios` : "not run",
		],
		[
			"Upgrade continuity",
			live?.continuity ? live.continuity.pass : null,
			live?.continuity ? `${live.continuity.checks.length} checks` : "not run",
		],
		["Final code review", finalReview.pass, finalReview.detail],
	]
	out.push(`## Pi upgrade evidence${bump ? `: ${bump.baseline} → ${bump.target}` : ""}`)
	out.push("")
	out.push("| Gate | Result | Detail |")
	out.push("| --- | --- | --- |")
	for (const [name, ok, detail] of gates) out.push(`| ${name} | ${mark(ok)} | ${detail} |`)
	out.push("")

	if (surface) {
		out.push("### New upstream surface and decisions")
		out.push("")
		out.push("| Change | Item | Decision | Why | Enforced by |")
		out.push("| --- | --- | --- | --- | --- |")
		for (const c of surface.changes) {
			const detail = c.kind === "changed" ? ` (${c.before} → ${c.after})` : ""
			out.push(
				`| ${c.kind} | \`${c.category}:${c.id}\`${detail} | ${c.policy?.decision ?? (c.kind === "removed" ? "—" : "**UNDECIDED**")} | ${c.problem ?? c.policy?.reason ?? ""} | ${c.policy?.enforcedBy ? `\`${c.policy.enforcedBy}\`` : ""} |`,
			)
		}
		out.push("")
	}

	if (changelog) {
		out.push("### Announced changes and decisions")
		out.push("")
		out.push("| Version | Section | Entry | Decision | Why | Proven by |")
		out.push("| --- | --- | --- | --- | --- | --- |")
		for (const e of changelog.entries)
			out.push(
				`| ${e.version} | ${e.section} | ${e.text.replaceAll("|", "\\|")} | ${e.policy?.decision ?? "**UNDECIDED**"} | ${e.problem ?? e.policy?.reason ?? ""} | ${e.policy?.provenBy ? `\`${e.policy.provenBy}\`` : ""} |`,
			)
		out.push("")
	}

	if (moved.length > 0) {
		out.push("### Changed Pi members kimchi patches")
		out.push("")
		out.push("| Change | Member | Patched by | Decision | Why | Proven by |")
		out.push("| --- | --- | --- | --- | --- | --- |")
		for (const h of moved)
			out.push(
				`| ${h.status} | \`${h.className}.${h.member}\` | ${h.files.join("<br>")} | ${h.policy?.decision ?? "**UNDECIDED**"} | ${h.problem ?? h.policy?.reason ?? ""} | ${h.policy?.provenBy ? `\`${h.policy.provenBy}\`` : ""} |`,
			)
		out.push("")
	}

	if (bump) {
		out.push("### Patch rebase")
		out.push("")
		out.push("| Patch | Files | Exact | Fuzz (auto) | Conflict (hand) | Missing file |")
		out.push("| --- | --- | --- | --- | --- | --- |")
		for (const p of bump.patches) {
			const n = (r: string) => p.files.filter((f) => f.result === r).length
			out.push(
				`| ${p.pkg} ${p.from} → ${p.to} | ${p.files.length} | ${n("exact")} | ${n("fuzz")} | ${n("conflict")} | ${n("missing-file")} |`,
			)
		}
		const hand = bump.patches.flatMap((p) =>
			p.files
				.filter((f) => f.result === "conflict" || f.result === "missing-file")
				.map((f) => `${p.pkg}: \`${f.file}\``),
		)
		if (hand.length > 0) {
			out.push("")
			out.push(
				`${patchesResolved ? "Hand-resolved" : "Requires hand-resolution"}: ${hand.join(", ")} — decisions in \`patches/CHANGELOG.md\`.`,
			)
		}
		out.push("")
	}

	if (candidate) {
		out.push("### Deterministic suites (candidate vs master baseline)")
		out.push("")
		out.push("| Suite | Candidate | Baseline | Verdict | New failures |")
		out.push("| --- | --- | --- | --- | --- |")
		for (const c of verifyCmp) {
			const dur = candidate.results.find((r) => r.suite === c.suite)?.durationMs
			out.push(
				`| ${c.suite}${dur ? ` (${Math.round(dur / 1000)}s)` : ""} | ${mark(c.candidate)} | ${mark(c.baseline)} | ${c.verdict} | ${c.newFailures.slice(0, 5).join("<br>")} |`,
			)
		}
		out.push("")
	}

	if (candidate?.parity) {
		out.push("### REWORKED behaviour parity")
		out.push("")
		if (parityDifferences.length === 0) {
			out.push("No behaviour differences between the baseline and candidate package roots.")
		} else {
			out.push("| Case | Input | Baseline | Candidate | Decision | Why |")
			out.push("| --- | --- | --- | --- | --- | --- |")
			for (const difference of parityDifferences) {
				const cell = (value: string) => value.replaceAll("|", "\\|").replaceAll("\n", "<br>")
				out.push(
					`| ${difference.case} | ${difference.input} | \`${cell(formatParityOutcome(difference.baseline))}\` | \`${cell(formatParityOutcome(difference.candidate))}\` | ${difference.intended ? "intended" : "**UNEXPLAINED**"} | ${difference.reason ?? ""} |`,
				)
			}
		}
		out.push("")
	}

	if (live) {
		out.push(renderLive(live))
		out.push("")
	}

	// Free-form findings from the person or agent running the upgrade (e.g. why a failure is flaky).
	const notes = join(outDir, "notes.md")
	if (existsSync(notes)) {
		out.push(readFileSync(notes, "utf8").trim())
		out.push("")
	}

	out.push("### Manual checks before merge")
	out.push("")
	for (const m of MANUAL_CHECKS) out.push(`- [ ] ${m.area} — ${m.why}`)
	out.push("")
	// Only a gate that ran and is green passes the evidence; one that never ran (null) fails it.
	return { markdown: out.join("\n"), pass: gates.every(([, ok]) => ok === true) }
}
