import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import type { BumpResult } from "./bump.ts"
import { missingSuites, renderEvidence, staleReasons } from "./evidence.ts"
import type { ParityCaseResult, ParityPolicy } from "./parity.ts"
import { type SourceStamp, stampSource } from "./source.ts"
import { FULL_SUITES, type SuiteName, type SuiteResult, type VerifyResult } from "./verify.ts"

const stamp = (over: Partial<SourceStamp> = {}): SourceStamp => ({
	commit: "c".repeat(40),
	tree: "t".repeat(40),
	base: "b".repeat(40),
	...over,
})
const result = (suite: SuiteName, source?: SourceStamp): SuiteResult => ({
	suite,
	pass: true,
	exitCode: 0,
	durationMs: 1,
	log: "",
	tail: "",
	failingTests: [],
	source,
})
const group = (label: string, ...results: SuiteResult[]): VerifyResult => ({ label, results })
const noChange = () => []

describe("staleReasons", () => {
	it("is empty when every suite ran on the current tree, base and baseline", () => {
		const candidate = group("candidate", result("unit", stamp()), result("e2e-tui", stamp()))
		const baseline = group("baseline", result("unit", stamp({ commit: "b".repeat(40) })))
		expect(staleReasons({ candidate, baseline, live: stamp() }, stamp(), noChange)).toEqual([])
	})
})

describe("staleReasons problems", () => {
	it("names the suites that tested a different tree", () => {
		const candidate = group("candidate", result("unit", stamp()), result("e2e-tui", stamp({ tree: "o".repeat(40) })))
		const changed = (s: SourceStamp) => (s.tree.startsWith("o") ? ["src/a.ts", "src/b.ts"] : [])
		expect(staleReasons({ candidate, baseline: null, live: null }, stamp(), changed)).toEqual([
			"e2e-tui ran on ccccccccc; 2 file(s) changed since (src/a.ts, …)",
		])
	})

	it("reports a moved base, a baseline from another commit, and a stale live run", () => {
		const old = stamp({ base: "a".repeat(40) })
		const candidate = group("candidate", result("unit", old))
		const baseline = group("baseline", result("unit", stamp({ commit: "d".repeat(40) })))
		expect(
			staleReasons({ candidate, baseline, live: stamp({ tree: "o".repeat(40) }) }, stamp(), (s) =>
				s.tree.startsWith("o") ? ["src/a.ts"] : [],
			),
		).toEqual([
			"unit ran on master base aaaaaaaaa, the branch is now on bbbbbbbbb",
			"baseline unit ran on ddddddddd, not on the master base bbbbbbbbb",
			"live ran on ccccccccc; 1 file(s) changed since (src/a.ts)",
		])
	})

	it("reports results that do not say what they tested", () => {
		expect(
			staleReasons({ candidate: group("candidate", result("unit")), baseline: null, live: null }, stamp(), noChange),
		).toEqual(["unit does not record what it tested"])
	})
})

describe("missingSuites", () => {
	it("lists every full suite without a candidate result", () => {
		const ran = FULL_SUITES.filter((s) => !s.startsWith("e2e"))
		expect(missingSuites(group("candidate", ...ran.map((s) => result(s))))).toEqual([
			"e2e-acp",
			"e2e-mcp-acp",
			"e2e-tui",
			"e2e-mcp",
		])
		expect(missingSuites(group("candidate", ...FULL_SUITES.map((s) => result(s))))).toEqual([])
	})
})

function patchEvidence(opts: { target?: boolean; leftover?: ".rej" | ".missing.patch" } = {}): {
	outDir: string
	repoRoot: string
} {
	const repoRoot = mkdtempSync(join(tmpdir(), "evidence-repo-"))
	const outDir = mkdtempSync(join(tmpdir(), "evidence-out-"))
	const written = "patches/@earendil-works__pi-coding-agent@1.6.0.patch"
	if (opts.target !== false) {
		mkdirSync(dirname(join(repoRoot, written)), { recursive: true })
		writeFileSync(join(repoRoot, written), "target patch\n")
	}
	const workDir = join(outDir, "rebase", "@earendil-works__pi-coding-agent")
	mkdirSync(workDir, { recursive: true })
	if (opts.leftover) writeFileSync(join(workDir, `dist-a.js${opts.leftover}`), "unresolved\n")
	const bump: BumpResult = {
		baseline: "1.3.0",
		target: "1.6.0",
		packageJson: {},
		patches: [
			{
				pkg: "@earendil-works/pi-coding-agent",
				from: "1.3.0",
				to: "1.6.0",
				files: [],
				written,
				conflicts: 1,
				workDir,
			},
		],
		clean: false,
	}
	writeFileSync(join(outDir, "bump.json"), JSON.stringify(bump))
	return { outDir, repoRoot }
}

describe("patch rebase evidence gate", () => {
	it("fails while conflict rejection files remain", () => {
		const { outDir, repoRoot } = patchEvidence({ leftover: ".rej" })
		const { markdown, pass } = renderEvidence(outDir, repoRoot)
		expect(pass).toBe(false)
		expect(markdown).toContain("| Patches rebased | ❌ |")
		expect(markdown).not.toContain("conflicting hunk(s) resolved by hand")
	})

	it("fails while missing-file patch fragments remain", () => {
		const { outDir, repoRoot } = patchEvidence({ leftover: ".missing.patch" })
		expect(renderEvidence(outDir, repoRoot).markdown).toContain("| Patches rebased | ❌ |")
	})

	it("fails when the recorded target patch is absent", () => {
		const { outDir, repoRoot } = patchEvidence({ target: false })
		expect(renderEvidence(outDir, repoRoot).markdown).toContain("| Patches rebased | ❌ |")
	})

	it("passes when the target exists and no rejection artifacts remain", () => {
		const { outDir, repoRoot } = patchEvidence()
		const { markdown } = renderEvidence(outDir, repoRoot)
		expect(markdown).toContain("| Patches rebased | ✅ |")
		expect(markdown).toContain("no rejection files remain")
	})
})

const equalParity: ParityCaseResult[] = [
	{
		case: "validator",
		results: [
			{
				input: "nested",
				candidate: { kind: "value", value: { items: [1, 2] } },
				baseline: { kind: "value", value: { items: [1, 2] } },
			},
		],
	},
]

function fullEvidence(
	options: {
		parity?: ParityCaseResult[]
		policy?: ParityPolicy
		review?: "missing" | "fresh" | "stale-commit"
		editAfterReview?: boolean
	} = {},
) {
	const repoRoot = mkdtempSync(join(tmpdir(), "evidence-git-"))
	const outDir = mkdtempSync(join(tmpdir(), "evidence-full-out-"))
	const git = (args: string[]) => execFileSync("git", args, { cwd: repoRoot, stdio: "ignore" })
	git(["init", "--quiet"])
	writeFileSync(join(repoRoot, "tracked.txt"), "clean\n")
	const policy = options.policy ?? { allowDifferences: [] }
	mkdirSync(join(repoRoot, "scripts/pi-upgrade"), { recursive: true })
	writeFileSync(join(repoRoot, "scripts/pi-upgrade/parity-policy.json"), JSON.stringify(policy))
	git(["add", "tracked.txt", "scripts/pi-upgrade/parity-policy.json"])
	git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "fixture"])
	git(["update-ref", "refs/remotes/origin/master", "HEAD"])
	const source = stampSource(repoRoot)
	const candidate: VerifyResult = {
		label: "candidate",
		target: "1.6.0",
		results: FULL_SUITES.map((suite) => result(suite, source)),
		parity: options.parity ?? equalParity,
	}
	writeFileSync(join(outDir, "verify-candidate.json"), JSON.stringify(candidate))
	if (options.review === "fresh") {
		writeFileSync(join(outDir, "review.json"), JSON.stringify({ reviewedCommit: source.commit, source }))
	} else if (options.review === "stale-commit") {
		writeFileSync(join(outDir, "review.json"), JSON.stringify({ reviewedCommit: "d".repeat(40), source }))
	}
	if (options.editAfterReview) writeFileSync(join(repoRoot, "tracked.txt"), "edited after review\n")
	return renderEvidence(outDir, repoRoot)
}

describe("parity and final review evidence", () => {
	it("passes with equal parity outputs and a fresh review", () => {
		const { markdown, pass } = fullEvidence({ review: "fresh" })
		expect(pass).toBe(true)
		expect(markdown).toContain("| REWORKED behaviour parity | ✅ |")
		expect(markdown).toContain("No behaviour differences between the baseline and candidate package roots.")
		expect(markdown).toMatch(/\| Final code review \| ✅ \| reviewed at [0-9a-f]{40} \|/)
	})

	it("fails and renders both values for an unexplained parity difference", () => {
		const parity = structuredClone(equalParity)
		parity[0].results[0].candidate = { kind: "value", value: { items: ["[1,2]"] } }
		const { markdown, pass } = fullEvidence({ review: "fresh", parity })
		expect(pass).toBe(false)
		expect(markdown).toContain("| REWORKED behaviour parity | ❌ |")
		expect(markdown).toContain("**UNEXPLAINED**")
		expect(markdown).toContain('{"items":[1,2]}')
		expect(markdown).toContain('{"items":["[1,2]"]}')
	})

	it("keeps an intended parity difference visible with its recorded reason", () => {
		const parity = structuredClone(equalParity)
		parity[0].results[0].candidate = { kind: "value", value: { items: ["[1,2]"] } }
		const { markdown, pass } = fullEvidence({
			review: "fresh",
			parity,
			policy: {
				allowDifferences: [
					{ target: "1.6.0", case: "validator", input: "nested", reason: "intentional contract change" },
				],
			},
		})
		expect(pass).toBe(true)
		expect(markdown).toContain("| intended | intentional contract change |")
	})

	it("fails evidence when the final review was not recorded", () => {
		const { markdown, pass } = fullEvidence()
		expect(pass).toBe(false)
		expect(markdown).toContain("| Final code review | ❌ | not reviewed |")
	})

	it("fails evidence when a later commit makes the review stale", () => {
		const { markdown, pass } = fullEvidence({ review: "stale-commit" })
		expect(pass).toBe(false)
		expect(markdown).toContain("stale: reviewed at ddddddddd, HEAD is")
	})

	it("fails evidence when reviewed content changes without a new commit", () => {
		const { markdown, pass } = fullEvidence({ review: "fresh", editAfterReview: true })
		expect(pass).toBe(false)
		expect(markdown).toContain("1 file(s) changed since (tracked.txt)")
	})
})
