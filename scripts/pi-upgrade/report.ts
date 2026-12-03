import { execFileSync } from "node:child_process"
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type BumpResult, readPinnedPi, runBump } from "./bump.ts"
import {
	type ChangelogGateResult,
	type GateOptions,
	type HooksGateResult,
	runChangelogGate,
	runHooksGate,
	runSurfaceGate,
	type SurfaceGateResult,
} from "./gates.ts"
import { behind, type NpmTimes, selectTarget, versionsBetween } from "./versions.ts"

export interface Settlement {
	baseline: string
	target: string | null
	chain: string[]
	behind: ReturnType<typeof behind>
}

export interface ReportFile {
	v: 1
	generatedAt: string
	baseline: string
	target: string | null
	chain: string[]
	behind: Settlement["behind"]
	/** Explicit-target reports are for a job summary and must never mutate the rolling issue. */
	publishable: boolean
	gates?: { surface: SurfaceGateResult; changelog: ChangelogGateResult; hooks: HooksGateResult }
	/** Absent for a no-target report or when the target is already pinned. */
	bump?: BumpResult
}

export interface RenderedReport extends ReportFile {
	markdown: string
}

export interface ReportDependencies {
	settle: (repoRoot: string, explicitTarget: string | undefined, now: Date) => Settlement
	surface: (opts: GateOptions) => SurfaceGateResult
	changelog: (opts: GateOptions) => ChangelogGateResult
	hooks: (opts: GateOptions) => HooksGateResult
	dryRun: (opts: { repoRoot: string; target: string; cacheDir: string }) => BumpResult
}

/** Neutralises GitHub control syntax in npm-provided text while keeping it readable. */
export function sanitizeUpstreamText(text: string): string {
	// Preserve the safe decimal character references emitted by `cell` on the second pass.
	return text
		.replaceAll("<!--", "<\u200b!--")
		.replaceAll("-->", "-\u200b->")
		.replace(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)/g, "$1#\u200b$2")
		.replace(/(https?:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/)(issues|pull)\/(\d+)/gi, "$1$2\u200b/$3")
		.replace(/(^|[^\w/@])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\/[A-Za-z0-9_.-]+)?)\b/g, "$1@\u200b$2")
		.replace(
			/(&#(?:46|58|91|92|93|124);)|(^|[^\w])#(\d+)/g,
			(_match, entity: string | undefined, prefix: string | undefined, digits: string | undefined) =>
				entity ?? `${prefix}#\u200b${digits}`,
		)
}

function settle(repoRoot: string, explicitTarget: string | undefined, now: Date): Settlement {
	if (explicitTarget && !/^\d+\.\d+\.\d+$/.test(explicitTarget))
		throw new Error(`target must be a stable x.y.z version, got ${JSON.stringify(explicitTarget)}`)
	const baseline = readPinnedPi(repoRoot)
	const times = JSON.parse(
		execFileSync("npm", ["view", "@earendil-works/pi-coding-agent", "time", "--json"], { encoding: "utf8" }),
	) as NpmTimes
	const selected = explicitTarget
		? { target: explicitTarget, chain: versionsBetween(times, baseline, explicitTarget) }
		: selectTarget(times, baseline, now)
	return { baseline, ...selected, behind: behind(times, baseline, now) }
}

const defaultDependencies: ReportDependencies = {
	settle,
	surface: runSurfaceGate,
	changelog: runChangelogGate,
	hooks: runHooksGate,
	dryRun: dryRunBump,
}

function cell(value: unknown): string {
	// Entities keep upstream text readable without letting Markdown, raw HTML, or URL auto-linking
	// reinterpret it. Unlike backslash escaping, this is independent of upstream backslash runs.
	return sanitizeUpstreamText(String(value ?? ""))
		.replaceAll("&", "&amp;")
		.replaceAll("\\", "&#92;")
		.replaceAll("[", "&#91;")
		.replaceAll("]", "&#93;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replace(/\bhttps?:/gi, (scheme) => `${scheme.slice(0, -1)}&#58;`)
		.replace(/\bwww\./gi, (prefix) => `${prefix.slice(0, -1)}&#46;`)
		.replaceAll("|", "&#124;")
		.replace(/\s*(?:\r\n?|\n)\s*/g, " ")
}

function row(...values: unknown[]): string {
	return `| ${values.map(cell).join(" | ")} |`
}

/** Renders only the gate JSON's classifications; it does not recompute any gate. */
export function renderReport(report: ReportFile): string {
	const out: string[] = ["## Pi upgrade daily report", ""]
	out.push(`**Pinned:** ${report.baseline}  `, `**Latest:** ${report.behind.latest}  `)
	out.push(`**Target:** ${report.target ?? "none — no settled release"}`)
	if (report.target) out.push(`**Version chain:** ${[report.baseline, ...report.chain].join(" → ")}`)
	out.push("")

	if (!report.target) {
		out.push(
			report.behind.versions === 0
				? `The pinned Pi ${report.baseline} is up to date.`
				: "No settled Pi release is ready; a newer release is still in its two-day settling window.",
		)
		return out.join("\n")
	}

	const gates = report.gates
	if (!gates) throw new Error("a targeted report is missing its gate results")
	const undecidedSurface = gates.surface.changes.filter((change) => change.problem)
	out.push(
		"### Surface gate",
		"",
		gates.surface.pass ? "Every surface change has a decision." : `${undecidedSurface.length} undecided item(s).`,
		"",
	)
	if (undecidedSurface.length > 0) {
		out.push("| Change | Item | Problem |", "| --- | --- | --- |")
		for (const change of undecidedSurface) out.push(row(change.kind, `${change.category}:${change.id}`, change.problem))
		out.push("")
	}

	const undecidedChangelog = gates.changelog.entries.filter((entry) => entry.problem)
	out.push(
		"### Changelog gate",
		"",
		gates.changelog.pass ? "Every relevant entry has a decision." : `${undecidedChangelog.length} undecided item(s).`,
		"",
	)
	if (undecidedChangelog.length > 0) {
		out.push("| Version | Entry | Problem |", "| --- | --- | --- |")
		for (const entry of undecidedChangelog) out.push(row(entry.version, entry.text, entry.problem))
		out.push("")
	}

	const changedHooks = gates.hooks.hooks.filter((hook) => hook.status !== "identical")
	const undecidedHooks = changedHooks.filter((hook) => hook.problem)
	out.push(
		"### Runtime hooks gate",
		"",
		`${changedHooks.length} changed or missing member(s); ${undecidedHooks.length} undecided item(s).`,
		"",
	)
	if (changedHooks.length > 0) {
		out.push("| Change | Member | Patched by | Problem |", "| --- | --- | --- | --- |")
		for (const hook of changedHooks)
			out.push(row(hook.status, `${hook.className}.${hook.member}`, hook.files.join(", "), hook.problem ?? "—"))
		out.push("")
	}

	out.push("### Patch dry-run", "")
	if (!report.bump) {
		out.push("Already pinned; no patch dry-run is needed.", "")
	} else {
		out.push(
			report.bump.clean
				? "Every patch applies without conflicts."
				: `${report.bump.patches.reduce((sum, patch) => sum + patch.conflicts, 0)} conflicting hunk(s) need work.`,
			"",
			"| Package | File | Result | Rejected hunks |",
			"| --- | --- | --- | --- |",
		)
		for (const patch of report.bump.patches)
			for (const file of patch.files) out.push(row(patch.pkg, file.file, file.result, file.rejectedHunks))
		out.push("")
	}

	out.push("### Start the upgrade workflow", "", "```sh")
	out.push(`PI_UPGRADE_TARGET=${report.target} kimchi -p "/workflow run scripts/pi-upgrade/pi-upgrade.workflow.ts"`)
	out.push("```", "", "The report never changes pins or patches, runs an agent, or runs verification suites.")
	return out.join("\n")
}

export function runReport(
	opts: { repoRoot: string; outDir: string; cacheDir: string; target?: string; now?: Date },
	dependencies: ReportDependencies = defaultDependencies,
): RenderedReport {
	const now = opts.now ?? new Date()
	const settled = dependencies.settle(opts.repoRoot, opts.target, now)
	const base: ReportFile = {
		v: 1,
		generatedAt: now.toISOString(),
		...settled,
		publishable: opts.target === undefined,
	}
	const target = settled.target
	if (target) {
		const gateOpts = { repoRoot: opts.repoRoot, target, outDir: opts.outDir, cacheDir: opts.cacheDir }
		const surface = dependencies.surface(gateOpts)
		const changelog = dependencies.changelog(gateOpts)
		const hooks = dependencies.hooks(gateOpts)
		if (hooks.problems.length > 0) throw new Error(`hook scan failed: ${hooks.problems.join("; ")}`)
		base.gates = { surface, changelog, hooks }
		if (target !== settled.baseline)
			base.bump = dependencies.dryRun({ repoRoot: opts.repoRoot, target, cacheDir: opts.cacheDir })
	}
	const report = { ...base, markdown: renderReport(base) }
	mkdirSync(opts.outDir, { recursive: true })
	writeFileSync(join(opts.outDir, "report.md"), `${report.markdown}\n`)
	const { markdown: _, ...json } = report
	writeFileSync(join(opts.outDir, "report.json"), JSON.stringify(json, null, 2))
	return report
}

/**
 * Measures a patch rebase without touching the checkout. `runBump` reads and writes only these
 * manifests, patch files and its output directory, so a small temporary repository is sufficient.
 */
export function dryRunBump(opts: { repoRoot: string; target: string; cacheDir: string }): BumpResult {
	const temporary = mkdtempSync(join(tmpdir(), "pi-upgrade-daily-dry-run-"))
	try {
		for (const file of ["package.json", "pnpm-workspace.yaml"])
			copyFileSync(join(opts.repoRoot, file), join(temporary, file))
		cpSync(join(opts.repoRoot, "patches"), join(temporary, "patches"), { recursive: true })
		mkdirSync(join(temporary, "out"), { recursive: true })
		const result = runBump({
			repoRoot: temporary,
			target: opts.target,
			outDir: join(temporary, "out"),
			cacheDir: opts.cacheDir,
		})
		return {
			...result,
			patches: result.patches.map((patch) => ({ ...patch, workDir: "(removed temporary dry-run)" })),
		}
	} finally {
		rmSync(temporary, { recursive: true, force: true })
	}
}
