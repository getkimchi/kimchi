/**
 * Changelog gate: Pi announces behaviour changes that no inventory can see (1.4's dialog stack,
 * 1.6's cached render arrays). Every entry between the reviewed and the target version that can
 * reach kimchi code needs a decision in `changelog-policy.json`.
 */
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { compareVersions } from "./surface.ts"

export interface ChangelogEntry {
	/** `<version>:<hash of the text>`; the key in changelog-policy.json. */
	id: string
	version: string
	section: string
	text: string
}

export function parseChangelog(markdown: string): ChangelogEntry[] {
	const raw: Omit<ChangelogEntry, "id">[] = []
	let version = ""
	let section = ""
	let open = false
	for (const line of markdown.split("\n")) {
		const v = /^## \[(.+?)\]/.exec(line)
		const s = /^### (.+)$/.exec(line)
		if (v) {
			version = v[1] ?? ""
			section = ""
			open = false
		} else if (s) {
			section = (s[1] ?? "").trim()
			open = false
		} else if (line.startsWith("- ") && version && section) {
			raw.push({ version, section, text: line.slice(2).trim() })
			open = true
		} else if (open && /^\s+\S/.test(line)) {
			const last = raw[raw.length - 1]
			if (last) last.text = `${last.text} ${line.trim()}`
		} else if (line.trim() === "") {
			open = false
		}
	}
	return raw.map((e) => ({
		id: `${e.version}:${createHash("sha256").update(e.text).digest("hex").slice(0, 8)}`,
		...e,
	}))
}

const ALWAYS = new Set(["Breaking Changes", "Removed"])
const WHEN_EXTENSION_FACING = new Set(["Changed", "Fixed"])
/** What kimchi builds on: the extension API and the TUI it renders into. */
const EXTENSION_FACING = /extension|dialog|ctx\.ui|overlay|component|\brender|\bfocus|\bTUI\b/i

/** Entries after `from` up to and including `to` that need a decision. */
export function entriesToDecide(entries: ChangelogEntry[], from: string, to: string): ChangelogEntry[] {
	if (from !== to && !entries.some((e) => e.version === to))
		throw new Error(`the Pi changelog has no ${to} section; the gate cannot tell what changed`)
	return entries.filter(
		(e) =>
			/^\d+\.\d+\.\d+$/.test(e.version) &&
			compareVersions(e.version, from) > 0 &&
			compareVersions(e.version, to) <= 0 &&
			(ALWAYS.has(e.section) || (WHEN_EXTENSION_FACING.has(e.section) && EXTENSION_FACING.test(e.text))),
	)
}

export interface ChangelogDecision {
	decision: "affects" | "no-impact"
	reason: string
	/** For `affects`: the test (path, optionally `path::name`) proving kimchi handles the change. */
	provenBy?: string
}

export type ChangelogPolicy = Record<string, ChangelogDecision>

export interface ClassifiedEntry extends ChangelogEntry {
	policy?: ChangelogDecision
	problem?: string
}

export function classifyChangelog(
	entries: ChangelogEntry[],
	policy: ChangelogPolicy,
	repoRoot: string,
): ClassifiedEntry[] {
	return entries.map((e) => {
		const d = policy[e.id]
		const problem = decisionProblem(d, "changelog-policy.json", repoRoot)
		return { ...e, ...(d ? { policy: d } : {}), ...(problem ? { problem } : {}) }
	})
}

/** What is wrong with a decision; undefined when it is complete. */
export function decisionProblem(
	d: ChangelogDecision | undefined,
	policyFile: string,
	repoRoot: string,
): string | undefined {
	if (!d) return `no decision in ${policyFile}`
	if (!d.reason?.trim()) return "decision without a reason"
	if (d.decision !== "affects") return undefined
	const file = d.provenBy?.split("::")[0]
	if (!file) return "affects kimchi but names no provenBy test"
	return existsSync(join(repoRoot, file)) ? undefined : `provenBy ${file} does not exist`
}
