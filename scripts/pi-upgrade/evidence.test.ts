import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { BumpResult } from "./bump.ts"
import { missingSuites, renderEvidence, staleReasons } from "./evidence.ts"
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

// A throwaway real git repo, so `renderEvidence`'s staleness checks (stampSource, changedSince,
// commitsBehindMaster) run against a repo whose current stamp the fixture's runs claim to have tested.
let repo = ""
let green: SourceStamp
const dirs: string[] = []
const runDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-upgrade-evidence-run-"))
	dirs.push(dir)
	return dir
}

/** Writes every gate's file in a passing state; `without` drops files so that gate reads "not run". */
function writeGreenRun(dir: string, without: string[] = []) {
	const w = (file: string, value: unknown) => {
		if (without.includes(file)) return
		const path = join(dir, file)
		mkdirSync(dirname(path), { recursive: true })
		writeFileSync(path, JSON.stringify(value, null, 2))
	}
	w("bump.json", { baseline: "1.0.0", target: "1.1.0", packageJson: {}, patches: [], clean: true })
	w("surface.json", { from: "1.0.0", to: "1.1.0", changes: [], pass: true })
	w("changelog.json", { from: "1.0.0", to: "1.1.0", entries: [], pass: true })
	w("hooks.json", { from: "1.0.0", to: "1.1.0", hooks: [], problems: [], pass: true })
	w("verify-candidate.json", {
		label: "candidate",
		results: FULL_SUITES.map((suite) => ({ ...result(suite, green), exitCode: 0 })),
	})
	w("live/live.json", {
		startedAt: "2026-01-01T00:00:00.000Z",
		model: "test-model",
		release: { binary: "release-bin", version: "1.0.0" },
		candidate: { binary: "candidate-bin", version: "1.1.0" },
		source: green,
		probe: {
			release: [],
			candidate: [],
			comparison: [
				{
					server: "stdio",
					gating: true,
					release: true,
					candidate: true,
					sameTools: true,
					sameSchemas: true,
					verdict: "pass",
				},
			],
		},
		ab: {
			verdicts: [
				{
					scenario: "s",
					covers: "c",
					release: true,
					candidate: true,
					verdict: "pass",
					releaseAttempts: "1/1",
					candidateAttempts: "1/1",
				},
			],
			usage: { input: 0, output: 0 },
		},
		continuity: {
			pass: true,
			checks: [{ step: "resume", name: "session resumes", pass: true, gating: true }],
			sessionFile: null,
			builds: [],
			configDiff: [],
			steps: [],
		},
	})
	return dir
}

beforeAll(() => {
	repo = mkdtempSync(join(tmpdir(), "pi-upgrade-evidence-repo-"))
	dirs.push(repo)
	const git = (args: string[]) =>
		execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
	git(["init", "-q"])
	git(["config", "user.email", "test@example.com"])
	git(["config", "user.name", "test"])
	writeFileSync(join(repo, "file.txt"), "content\n")
	git(["add", "-A"])
	git(["commit", "-qm", "init"])
	git(["update-ref", "refs/remotes/origin/master", "HEAD"])
	green = stampSource(repo)
})

afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe("renderEvidence when a gate was not run", () => {
	it("fails on an empty run dir", () => {
		expect(renderEvidence(runDir(), repo).pass).toBe(false)
	})

	it("fails when one gate's file is missing and the rest pass, keeping the not-run row", () => {
		const { markdown, pass } = renderEvidence(writeGreenRun(runDir(), ["surface.json"]), repo)
		expect(pass).toBe(false)
		expect(markdown).toContain("| Upstream surface classified | — | not run |")
	})
})

describe("renderEvidence with every gate green", () => {
	it("passes", () => {
		expect(renderEvidence(writeGreenRun(runDir()), repo).pass).toBe(true)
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
		// Only the patch row: the other gates did not run in this fixture, so the overall verdict fails.
		const { markdown } = renderEvidence(outDir, repoRoot)
		expect(markdown).toContain("| Patches rebased | ✅ |")
		expect(markdown).toContain("no rejection files remain")
	})
})
