import { describe, expect, it } from "vitest"
import { compareVerify, parseFailingTests, runVerify, type SuiteResult } from "./verify.ts"

const r = (suite: SuiteResult["suite"], pass: boolean, failingTests: string[] = []): SuiteResult => ({
	suite,
	pass,
	exitCode: pass ? 0 : 1,
	durationMs: 1,
	log: "",
	tail: "",
	failingTests,
})

describe("compareVerify", () => {
	it("blames only failures that are new on the candidate", () => {
		const cmp = compareVerify(
			{
				label: "candidate",
				results: [r("unit", false, ["a > x", "b > y"]), r("smoke", false, ["s"]), r("lint", true)],
			},
			{ label: "baseline", results: [r("unit", false, ["a > x"]), r("smoke", false, ["s"]), r("lint", false)] },
		)
		expect(cmp.map((c) => `${c.suite}:${c.verdict}`)).toEqual(["unit:new-failure", "smoke:pre-existing", "lint:fixed"])
		expect(cmp[0].newFailures).toEqual(["b > y"])
	})

	it("treats every failure as new without a baseline", () => {
		expect(compareVerify({ label: "c", results: [r("unit", false, ["a"])] }, null)[0].verdict).toBe("new-failure")
	})
})

describe("parseFailingTests", () => {
	it("matches a tui-test failure across runs and drops tests that passed on retry", () => {
		const log = [
			"  ✘  4 mcp-stdio.test.ts:151:97 › reads Jira after resume (14.1s)",
			"  ✘  5 mcp-stdio.test.ts:151:97 › reads Jira after resume (retry #1) (13.9s)",
			"  ✘  1 resume-explorer.test.ts:294:102 › page and cancel deletion (18.2s)",
			"  ✔  2 resume-explorer.test.ts:294:102 › page and cancel deletion (retry #1) (9.0s)",
		].join("\n")
		expect(parseFailingTests(log)).toEqual(["mcp-stdio.test.ts:151:97 › reads Jira after resume"])
	})

	it("reads vitest FAIL lines and tui-test crosses, stripping colour", () => {
		const log = [
			" FAIL  src/a.test.ts > suite > case",
			"  ✘ tests/e2e/tui/x.test.ts:3:1 › opens panel 1200ms",
			" \u001b[31m×\u001b[39m src/b.test.ts > other",
		].join("\n")
		expect(parseFailingTests(log)).toEqual([
			"src/a.test.ts > suite > case",
			"tests/e2e/tui/x.test.ts:3:1 › opens panel",
			"src/b.test.ts > other",
		])
	})
})

describe("readVerifyGroup", () => {
	it("merges suites from every pass of a label", async () => {
		const { mkdtempSync, writeFileSync } = await import("node:fs")
		const { tmpdir } = await import("node:os")
		const { join } = await import("node:path")
		const { readVerifyGroup } = await import("./evidence.ts")
		const dir = mkdtempSync(join(tmpdir(), "verify-group-"))
		writeFileSync(
			join(dir, "verify-candidate.json"),
			JSON.stringify({
				label: "candidate",
				target: "1.6.0",
				results: [r("unit", true)],
				parity: [{ case: "demo", results: [] }],
			}),
		)
		writeFileSync(
			join(dir, "verify-candidate-e2e.json"),
			JSON.stringify({ label: "candidate-e2e", results: [r("e2e-acp", false)] }),
		)
		writeFileSync(join(dir, "verify-baseline.json"), JSON.stringify({ label: "baseline", results: [r("lint", true)] }))
		expect(readVerifyGroup(dir, "candidate")?.results.map((x) => x.suite)).toEqual(["unit", "e2e-acp"])
		expect(readVerifyGroup(dir, "candidate")?.parity).toEqual([{ case: "demo", results: [] }])
		expect(readVerifyGroup(dir, "candidate")?.target).toBe("1.6.0")
		expect(readVerifyGroup(dir, "baseline")?.results.map((x) => x.suite)).toEqual(["lint"])
		expect(readVerifyGroup(dir, "nope")).toBeNull()
	})
})

describe("runVerify parity suite", () => {
	it("stores candidate and baseline outputs and a readable log in the verify run", async () => {
		const { mkdtempSync, readFileSync } = await import("node:fs")
		const { tmpdir } = await import("node:os")
		const { join } = await import("node:path")
		const repoRoot = process.cwd()
		const outDir = mkdtempSync(join(tmpdir(), "verify-parity-"))
		const verified = await runVerify({
			repoRoot,
			baselineRepoRoot: repoRoot,
			outDir,
			label: "candidate",
			suites: ["parity"],
			target: "1.3.0",
		})
		expect(verified.results).toHaveLength(1)
		expect(verified.results[0]).toMatchObject({ suite: "parity", pass: true })
		expect(verified.parity?.[0].case).toBe("validate-tool-arguments")
		expect(verified.parity?.[0].results).toHaveLength(9)
		expect(JSON.parse(readFileSync(join(outDir, "verify-candidate.json"), "utf8")).parity).toEqual(verified.parity)
		expect(readFileSync(verified.results[0].log, "utf8")).toContain("validate-tool-arguments / plain-property")
	})

	it("fails the suite when no baseline package root is provided", async () => {
		const { mkdtempSync, readFileSync } = await import("node:fs")
		const { tmpdir } = await import("node:os")
		const { join } = await import("node:path")
		const repoRoot = process.cwd()
		const outDir = mkdtempSync(join(tmpdir(), "verify-parity-missing-"))
		const verified = await runVerify({
			repoRoot,
			outDir,
			label: "candidate",
			suites: ["parity"],
			target: "1.3.0",
		})
		expect(verified.results[0]).toMatchObject({ suite: "parity", pass: false, exitCode: 1 })
		expect(readFileSync(verified.results[0].log, "utf8")).toContain("requires --baseline-repo")
	})
})
