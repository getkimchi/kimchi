/**
 * Logic shared by scripts/pi-upgrade/pi-upgrade.workflow.ts and its test: reading gate outputs,
 * validating drafted decisions (by reusing the gates' own classifiers — never a reimplementation),
 * batching, the decisions.json contract, applying approved drafts to the policy files, and spawning
 * the existing pi-upgrade commands. Pure where possible so the workflow's tests can run the real
 * logic against temp directories.
 */
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isUnresolvedLeftover, readPinnedPi } from "./bump.ts"
import { type ChangelogEntry, decisionProblem } from "./changelog.ts"
import { type ClassifiedHook, classifyHooks } from "./hooks.ts"
import { type ClassifiedChange, classify, type Decision, type PolicyEntry, policyKey } from "./surface.ts"

/** Gate outputs as upgrade.ts writes them into --out (see the surface/changelog/hooks cases). */
export interface SurfaceGate {
	from: string
	to: string
	changes: ClassifiedChange[]
	pass: boolean
}
export interface ChangelogGate {
	from: string
	to: string
	entries: (ChangelogEntry & { policy?: unknown; problem?: string })[]
	pass: boolean
}
export interface HooksGate {
	from: string
	to: string
	hooks: ClassifiedHook[]
	problems: string[]
	pass: boolean
}

export type GateName = "surface" | "changelog" | "hooks"
export const GATE_NAMES: readonly GateName[] = ["surface", "changelog", "hooks"]

/** One item a gate left undecided, normalized across the three gates. */
export interface Undecided {
	gate: GateName
	/** surface `category:id` · changelog `<version>:<hash>` · hooks `Class.member`. */
	key: string
	/** One line for prompts and the approval listing. */
	summary: string
}

/** The three gate results, parsed and cross-checked, with every undecided item collected. */
export interface GatesSnapshot {
	pass: boolean
	undecided: Undecided[]
	/** hooks scan problems (hooks-extra.json / source shape) — a person must fix these, not a draft. */
	scanProblems: string[]
	surface: SurfaceGate
	changelog: ChangelogGate
	hooks: HooksGate
}

function readGateJson<T extends { to: string }>(path: string, target: string): T {
	if (!existsSync(path)) throw new Error(`missing ${path}: the gate did not run (or crashed before writing its result)`)
	const parsed = JSON.parse(readFileSync(path, "utf8")) as T
	// Freshness: a file left over from an earlier run with another target must not read as this run's.
	if (parsed.to !== target) throw new Error(`${path} reports target ${parsed.to}, not ${target} — stale or wrong`)
	return parsed
}

const clip = (text: string, max = 200): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/** Read the three gate JSONs from outDir and collect every undecided item. */
export function parseGates(outDir: string, target: string): GatesSnapshot {
	const surface = readGateJson<SurfaceGate>(join(outDir, "surface.json"), target)
	const changelog = readGateJson<ChangelogGate>(join(outDir, "changelog.json"), target)
	const hooks = readGateJson<HooksGate>(join(outDir, "hooks.json"), target)
	const undecided: Undecided[] = [
		...surface.changes
			.filter((c) => c.problem)
			.map((c) => ({
				gate: "surface" as const,
				key: policyKey(c),
				summary: `${c.kind} ${c.category}:${c.id}${c.after ? ` (now: ${clip(c.after)})` : ""}`,
			})),
		...changelog.entries
			.filter((e) => e.problem)
			.map((e) => ({
				gate: "changelog" as const,
				key: e.id,
				summary: `[${e.version}/${e.section}] ${clip(e.text)}`,
			})),
		...hooks.hooks
			.filter((h) => h.problem)
			.map((h) => ({
				gate: "hooks" as const,
				key: `${h.className}.${h.member}`,
				summary: `${h.status} ${h.className}.${h.member} (${h.files.join(", ")})`,
			})),
	]
	return {
		pass: surface.pass && changelog.pass && hooks.pass,
		undecided,
		scanProblems: hooks.problems ?? [],
		surface,
		changelog,
		hooks,
	}
}

/** A decision an agent drafted for one undecided item — the shape the policy files need. */
export interface Draft {
	gate: GateName
	key: string
	decision: string
	/** One or two sentences citing what was read (changelog section, surface fingerprint, repo path). */
	reason: string
	since: string
	/** surface `disable` only: the test proving the feature stays off. */
	enforcedBy?: string
	/** changelog/hooks `affects` only: the test exercising the changed behaviour. */
	provenBy?: string
}

/** A draft as it lives in decisions.json: validated, and awaiting the person's approval. */
export interface RecordedDraft extends Draft {
	summary: string
	valid: boolean
	problem?: string
	approved: boolean
}

/** The decisions.json contract: what the person reviews between a blocked run and its resume. */
export interface DecisionsFile {
	target: string
	generatedAt: string
	drafts: RecordedDraft[]
}

export const DECISIONS_FILE = "decisions.json"

export function decisionsPath(outDir: string): string {
	return join(outDir, DECISIONS_FILE)
}

export function readDecisions(path: string): DecisionsFile | undefined {
	if (!existsSync(path)) return undefined
	return JSON.parse(readFileSync(path, "utf8")) as DecisionsFile
}

export function writeDecisions(path: string, file: DecisionsFile): void {
	writeFileSync(path, `${JSON.stringify(file, null, "\t")}\n`)
}

const SURFACE_DECISIONS: readonly Decision[] = ["adopt", "disable", "defer", "ignore"]
const TEXT_DECISIONS: readonly string[] = ["affects", "no-impact"]

/**
 * What is wrong with a draft; undefined when it would clear its gate. Deliberately reuses the
 * gates' own classifiers (classify / decisionProblem / classifyHooks), so a draft that passes here
 * is a draft the gate will accept once applied — the check can never drift from the gate.
 */
export function draftProblem(draft: Draft, gates: GatesSnapshot, target: string, repoRoot: string): string | undefined {
	if (draft.since !== target) return `since must be ${target}, not ${draft.since || "(none)"}`
	if (!draft.reason?.trim()) return "decision without a reason"
	switch (draft.gate) {
		case "surface": {
			if (!SURFACE_DECISIONS.includes(draft.decision as Decision))
				return `decision must be one of ${SURFACE_DECISIONS.join(", ")}`
			const found = gates.surface.changes.find((c) => policyKey(c) === draft.key)
			if (!found) return `no undecided surface change ${draft.key}`
			// The gate's change carries its own `problem`; classify spreads it through, so strip it —
			// only a problem classify derives from the DRAFT may fail the draft.
			const { problem: _stale, ...change } = found
			const entry: PolicyEntry = {
				decision: draft.decision as Decision,
				reason: draft.reason,
				...(draft.enforcedBy ? { enforcedBy: draft.enforcedBy } : {}),
				since: draft.since,
			}
			return classify([change], { [draft.key]: entry }, repoRoot, {
				from: gates.surface.from,
				to: target,
			})[0]?.problem
		}
		case "changelog": {
			if (!TEXT_DECISIONS.includes(draft.decision)) return `decision must be one of ${TEXT_DECISIONS.join(", ")}`
			if (!gates.changelog.entries.some((e) => e.id === draft.key)) return `no undecided changelog entry ${draft.key}`
			return decisionProblem(
				{ decision: draft.decision as "affects" | "no-impact", reason: draft.reason, provenBy: draft.provenBy },
				"changelog-policy.json",
				repoRoot,
			)
		}
		case "hooks": {
			if (!TEXT_DECISIONS.includes(draft.decision)) return `decision must be one of ${TEXT_DECISIONS.join(", ")}`
			const found = gates.hooks.hooks.find((h) => `${h.className}.${h.member}` === draft.key)
			if (!found) return `no undecided patched member ${draft.key}`
			// Same stale-`problem` strip as the surface arm: only a problem the DRAFT causes counts.
			const { problem: _stale, ...hook } = found
			return classifyHooks(
				[hook],
				{
					[draft.key]: {
						decision: draft.decision as "affects" | "no-impact",
						reason: draft.reason,
						...(draft.provenBy ? { provenBy: draft.provenBy } : {}),
						since: draft.since,
					},
				},
				repoRoot,
				{ from: gates.hooks.from, to: target },
			)[0]?.problem
		}
	}
}

/**
 * Validate drafts in code — the agent is never trusted to check its own output. A VALID existing
 * draft is kept verbatim: a person must be able to approve in several passes without an agent
 * rewriting what they were reading; only invalid or missing drafts are (re)made.
 */
export function recordDrafts(
	existing: DecisionsFile | undefined,
	drafts: Draft[],
	undecided: readonly Undecided[],
	gates: GatesSnapshot,
	target: string,
	repoRoot: string,
	now = new Date(),
): DecisionsFile {
	const fresh = new Map<string, Draft>(drafts.map((d) => [`${d.gate}:${d.key}`, d]))
	const previous = new Map<string, RecordedDraft>(
		(existing?.target === target ? existing.drafts : []).map((d) => [`${d.gate}:${d.key}`, d]),
	)
	const merged: RecordedDraft[] = []
	for (const u of undecided) {
		const key = `${u.gate}:${u.key}`
		const kept = previous.get(key)
		if (kept?.valid) {
			merged.push(kept)
			continue
		}
		const d = fresh.get(key)
		if (d) {
			const problem = draftProblem(d, gates, target, repoRoot)
			merged.push({
				...d,
				summary: u.summary,
				valid: !problem,
				...(problem ? { problem } : {}),
				approved: false,
			})
		} else if (kept) merged.push(kept)
	}
	return { target, generatedAt: now.toISOString(), drafts: merged }
}

/** The undecided items that need a draft: those without a valid one in decisions.json. */
export function itemsNeedingDraft(
	undecided: readonly Undecided[],
	existing: DecisionsFile | undefined,
	target: string,
): Undecided[] {
	const hasValid = new Set(
		(existing?.target === target ? existing.drafts : []).filter((d) => d.valid).map((d) => `${d.gate}:${d.key}`),
	)
	return undecided.filter((u) => !hasValid.has(`${u.gate}:${u.key}`))
}

/** Split items into batches: one agent call drafts a batch, keeping each prompt to a reviewable size. */
export function batchItems<T>(items: readonly T[], size: number): T[][] {
	const batches: T[][] = []
	for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size))
	return batches
}

/** Write approved (and valid) drafts into the policy files, preserving every other entry. */
export function applyDrafts(
	drafts: readonly RecordedDraft[],
	policyDir: string,
): { surface: number; changelog: number; hooks: number } {
	const read = (name: string): Record<string, unknown> => {
		const path = join(policyDir, name)
		return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : {}
	}
	const surfacePolicy = read("surface-policy.json")
	const changelogPolicy = read("changelog-policy.json")
	const hooksPolicy = read("hooks-policy.json")
	const counts = { surface: 0, changelog: 0, hooks: 0 }
	for (const d of drafts) {
		if (!d.approved || !d.valid) continue
		if (d.gate === "surface") {
			surfacePolicy[d.key] = {
				decision: d.decision,
				reason: d.reason,
				...(d.enforcedBy ? { enforcedBy: d.enforcedBy } : {}),
				since: d.since,
			}
			counts.surface++
		} else if (d.gate === "changelog") {
			changelogPolicy[d.key] = {
				decision: d.decision,
				reason: d.reason,
				...(d.provenBy ? { provenBy: d.provenBy } : {}),
			}
			counts.changelog++
		} else {
			hooksPolicy[d.key] = {
				decision: d.decision,
				reason: d.reason,
				...(d.provenBy ? { provenBy: d.provenBy } : {}),
				since: d.since,
			}
			counts.hooks++
		}
	}
	for (const [name, policy] of [
		["surface-policy.json", surfacePolicy],
		["changelog-policy.json", changelogPolicy],
		["hooks-policy.json", hooksPolicy],
	] as const)
		writeFileSync(join(policyDir, name), `${JSON.stringify(policy, null, "\t")}\n`)
	return counts
}

/**
 * Every unresolved leftover under <outDir>/rebase/, relative to it — `.rej` rejected hunks and
 * `.missing.patch` markers (a patched file the target Pi removed or moved). One shared definition
 * of "unresolved" with `regeneratePatch`, via `isUnresolvedLeftover`, so the two cannot drift.
 */
export function countUnresolved(outDir: string): string[] {
	const root = join(outDir, "rebase")
	const found: string[] = []
	const walk = (dir: string): void => {
		if (!existsSync(dir)) return
		for (const name of readdirSync(dir)) {
			const path = join(dir, name)
			if (statSync(path).isDirectory()) walk(path)
			else if (isUnresolvedLeftover(name)) found.push(path.slice(root.length + 1))
		}
	}
	walk(root)
	return found.sort()
}

export interface BumpOutcome {
	clean: boolean
	conflicts: number
}

/**
 * A finished bump for this target, recorded by the bump command itself as <outDir>/bump.json.
 * Present means the pins moved and the rebase dirs were created — re-running bump would redo the
 * rebase and wipe any hand-resolved work in rebase/, so a resume must skip it instead.
 */
export function recordedBump(outDir: string, target: string): BumpOutcome | undefined {
	const path = join(outDir, "bump.json")
	if (!existsSync(path)) return undefined
	const r = JSON.parse(readFileSync(path, "utf8")) as {
		target: string
		patches?: { conflicts?: number }[]
	}
	if (r.target !== target)
		throw new Error(`bump.json in ${outDir} reports target ${r.target}, not ${target} — wrong run dir?`)
	const conflicts = (r.patches ?? []).reduce((n, p) => n + (p.conflicts ?? 0), 0)
	return { clean: conflicts === 0, conflicts }
}

/**
 * What to log before verify runs: without a `verify-baseline*.json` in the run dir every failing
 * suite counts as NEW. The workflow never runs the master baseline itself — a person (or CI) must
 * put it there; evidence is what finally decides which failures are pre-existing.
 */
export function baselineWarning(outDir: string): string | undefined {
	if (existsSync(outDir) && readdirSync(outDir).some((f) => /^verify-baseline.*\.json$/.test(f))) return undefined
	return [
		`no baseline results in ${outDir} (verify-baseline*.json): every failing suite will count as NEW.`,
		"Run the same suites on master (node scripts/pi-upgrade/upgrade.ts verify --label baseline --suites full",
		`--out ${outDir} from a master checkout of the merge base), then re-run this workflow's verify;`,
		"evidence decides which failures are pre-existing.",
	].join(" ")
}

/** The version kimchi currently pins — the `from` of an upgrade when PI_UPGRADE_TARGET names the to. */
export function pinnedFrom(repoRoot: string): string {
	return readPinnedPi(repoRoot)
}

export interface CommandResult {
	code: number
	stdout: string
	stderr: string
}

/** Run one of the existing pi-upgrade commands (never new logic beside it). */
export function runCommand(cmd: string, args: readonly string[], opts: { cwd: string; label: string }): CommandResult {
	const r = spawnSync(cmd, args, {
		cwd: opts.cwd,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
		env: process.env,
	})
	if (r.error) throw new Error(`${opts.label}: could not run ${cmd}: ${r.error.message}`)
	return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
}

const tail = (text: string): string => {
	const lines = text.trimEnd().split("\n")
	return lines.slice(-20).join("\n")
}

/** Fail a step on any exit code the step does not tolerate, with the command's own words. */
export function expectExit(label: string, r: CommandResult, ok: readonly number[]): void {
	if (ok.includes(r.code)) return
	const output = [r.stdout, r.stderr].filter(Boolean).join("\n")
	throw new Error(`${label} failed with exit ${r.code}:\n${tail(output) || "(no output)"}`)
}
